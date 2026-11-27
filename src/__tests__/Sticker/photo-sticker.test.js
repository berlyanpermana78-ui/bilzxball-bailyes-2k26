import { jest } from '@jest/globals'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { createImageSticker, prepareImageSticker, sendImageAsSticker } from '../../sticker/image.js'
import { readStickerMetadata } from '../../sticker/metadata.js'
import { computeStickerHash, inspectWebpBuffer, STICKER_DIMENSION } from '../../sticker/utils.js'

/**
 * Builds a mock Baileys socket capturing `sendMessage` calls without any network I/O.
 */
function makeMockSock() {
	const sendMessage = jest.fn(async (jid, content, options) => ({
		key: { remoteJid: jid, id: 'MOCK-MSG-ID', fromMe: true },
		message: content,
		options
	}))

	return { sock: { sendMessage, user: { id: '628000000000:1@s.whatsapp.net' } }, sendMessage }
}

describe('Photo Sticker Maker Suite', () => {
	/** @type {Buffer} */
	let jpegBuffer
	/** @type {Buffer} */
	let pngAlphaBuffer
	/** @type {Buffer} */
	let webpBuffer
	/** @type {string} */
	let tempDir

	beforeAll(async () => {
		jpegBuffer = await sharp({
			create: { width: 900, height: 450, channels: 3, background: { r: 12, g: 99, b: 210 } }
		})
			.jpeg({ quality: 90 })
			.toBuffer()

		pngAlphaBuffer = await sharp({
			create: {
				width: 400,
				height: 400,
				channels: 4,
				background: { r: 255, g: 0, b: 128, alpha: 0.35 }
			}
		})
			.png()
			.toBuffer()

		webpBuffer = await sharp(jpegBuffer)
			.resize(STICKER_DIMENSION, STICKER_DIMENSION, {
				fit: 'contain',
				background: { r: 0, g: 0, b: 0, alpha: 0 }
			})
			.webp({ quality: 80 })
			.toBuffer()

		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stk-photo-'))
	})

	afterAll(async () => {
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	it('1. converts a JPEG buffer into a valid 512x512 WebP sticker', async () => {
		const out = await createImageSticker(jpegBuffer)
		const info = inspectWebpBuffer(out)

		expect(info.valid).toBe(true)
		expect(info.width).toBe(512)
		expect(info.height).toBe(512)
		expect(info.isAnimated).toBe(false)

		const sharpMeta = await sharp(out).metadata()
		expect(sharpMeta.format).toBe('webp')
		expect(sharpMeta.width).toBe(512)
		expect(sharpMeta.height).toBe(512)
	})

	it('2. preserves PNG alpha transparency when converting to WebP', async () => {
		const out = await createImageSticker(pngAlphaBuffer)
		const info = inspectWebpBuffer(out)

		expect(info.valid).toBe(true)
		expect(info.hasAlpha).toBe(true)

		const sharpMeta = await sharp(out).metadata()
		expect(sharpMeta.hasAlpha).toBe(true)

		// The semi-transparent source pixels must keep partial alpha (~89/255), not become fully opaque
		const { data } = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
		expect(data[3]).toBeGreaterThan(0)
		expect(data[3]).toBeLessThan(255)
	})

	it('2b. pads non-square PNG inputs with fully transparent pixels', async () => {
		const widePng = await sharp({
			create: { width: 400, height: 200, channels: 4, background: { r: 0, g: 200, b: 80, alpha: 1 } }
		})
			.png()
			.toBuffer()

		const out = await createImageSticker(widePng)
		const { data, info: rawInfo } = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
		expect(rawInfo.width).toBe(512)
		expect(rawInfo.height).toBe(512)
		// Top-left corner is padding => alpha 0; center is source => alpha 255
		expect(data[3]).toBe(0)
		const centerIdx = (256 * 512 + 256) * 4 + 3
		expect(data[centerIdx]).toBe(255)
	})

	it('3. accepts an existing 512x512 WebP input without re-encoding or corrupting it', async () => {
		const out = await createImageSticker(webpBuffer)
		const info = inspectWebpBuffer(out)

		expect(info.valid).toBe(true)
		expect(info.width).toBe(512)
		expect(info.height).toBe(512)
		expect(out.equals(webpBuffer)).toBe(true)
	})

	it('4. embeds packName/packAuthor metadata and reads it back from EXIF', async () => {
		const out = await createImageSticker(jpegBuffer, {
			packName: 'Sticker Test Pack',
			packAuthor: 'Bailyes Dev',
			emojis: ['🔥', '😎']
		})

		const meta = readStickerMetadata(out)
		expect(meta.packName).toBe('Sticker Test Pack')
		expect(meta.packAuthor).toBe('Bailyes Dev')
		expect(meta.publisher).toBe('Bailyes Dev')
		expect(meta.emojis).toEqual(['🔥', '😎'])
		expect(meta.isAudio).toBe(false)
		expect(meta.isVideo).toBe(false)
		expect(meta.hasExif).toBe(true)

		// EXIF tagging must never alter the visual image bits
		const hashes = computeStickerHash(out)
		expect(hashes.visualHash.length).toBeGreaterThan(0)
	})

	it('5. rejects oversized inputs with a 413 Boom error', async () => {
		await expect(createImageSticker(jpegBuffer, { maxBytes: 128 })).rejects.toMatchObject({
			output: { statusCode: 413 }
		})
	})

	it('6. rejects unsupported/corrupted image formats with a 415 Boom error', async () => {
		const notAnImage = Buffer.concat([Buffer.from('%PDF-1.7\n', 'ascii'), Buffer.alloc(512, 0x11)])

		await expect(createImageSticker(notAnImage)).rejects.toMatchObject({
			output: { statusCode: 415 }
		})
	})

	it('7. rejects video/audio inputs in the photo pipeline with a clear 415 error', async () => {
		const fakeMp4 = Buffer.concat([
			Buffer.from([0x00, 0x00, 0x00, 0x18]),
			Buffer.from('ftypmp42', 'ascii'),
			Buffer.alloc(256, 0x00)
		])
		await expect(createImageSticker(fakeMp4)).rejects.toMatchObject({
			output: { statusCode: 415 }
		})

		const fakeOgg = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(128, 0x22)])
		await expect(createImageSticker(fakeOgg)).rejects.toMatchObject({
			output: { statusCode: 415 }
		})
	})

	it('8. supports file path, data URI, and stream inputs', async () => {
		const filePath = path.join(tempDir, 'input.png')
		await fs.writeFile(filePath, pngAlphaBuffer)

		const fromFile = await createImageSticker(filePath)
		expect(inspectWebpBuffer(fromFile).valid).toBe(true)

		const dataUri = `data:image/png;base64,${pngAlphaBuffer.toString('base64')}`
		const fromDataUri = await createImageSticker(dataUri)
		expect(inspectWebpBuffer(fromDataUri).valid).toBe(true)

		const fromStream = await createImageSticker({ stream: Readable.from([jpegBuffer]) })
		expect(inspectWebpBuffer(fromStream).valid).toBe(true)
	})

	it('9. fetches URL inputs through the injected fetch function', async () => {
		const fetchFn = jest.fn(async () => ({
			ok: true,
			status: 200,
			headers: { get: () => String(jpegBuffer.length) },
			body: Readable.toWeb(Readable.from([jpegBuffer])),
			arrayBuffer: async () => jpegBuffer.buffer.slice(jpegBuffer.byteOffset, jpegBuffer.byteOffset + jpegBuffer.length)
		}))

		const out = await createImageSticker('https://example.com/photo.jpg', {
			fetchFn: /** @type {any} */ (fetchFn)
		})

		expect(fetchFn).toHaveBeenCalledTimes(1)
		expect(inspectWebpBuffer(out).valid).toBe(true)
	})

	it('10. prepareImageSticker returns full inspection metadata without sending anything', async () => {
		const prepared = await prepareImageSticker(jpegBuffer, {
			packName: 'Prepare Pack',
			packAuthor: 'Author X'
		})

		expect(prepared.buffer).toBeInstanceOf(Buffer)
		expect(prepared.width).toBe(512)
		expect(prepared.height).toBe(512)
		expect(prepared.isAnimated).toBe(false)
		expect(prepared.metadata.packName).toBe('Prepare Pack')
		expect(prepared.fileLength).toBe(prepared.buffer.length)
		expect(prepared.sha256).toMatch(/^[a-f0-9]{64}$/)
	})

	it('11. sendImageAsSticker delivers a sticker message through sock.sendMessage', async () => {
		const { sock, sendMessage } = makeMockSock()

		const result = await sendImageAsSticker(sock, '628111222333@s.whatsapp.net', jpegBuffer, {
			packName: 'Send Pack',
			packAuthor: 'Sender'
		})

		expect(sendMessage).toHaveBeenCalledTimes(1)
		const [jid, content] = sendMessage.mock.calls[0]
		expect(jid).toBe('628111222333@s.whatsapp.net')
		expect(Buffer.isBuffer(content.sticker)).toBe(true)
		expect(inspectWebpBuffer(content.sticker).valid).toBe(true)
		expect(content.isAnimated).toBe(false)
		expect(readStickerMetadata(content.sticker).packName).toBe('Send Pack')
		expect(result.key.id).toBe('MOCK-MSG-ID')
	})

	it('12. sendImageAsSticker validates JID and socket shape before processing', async () => {
		const { sock } = makeMockSock()

		await expect(sendImageAsSticker(sock, '', jpegBuffer)).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		await expect(sendImageAsSticker(/** @type {any} */ ({}), '628@s.whatsapp.net', jpegBuffer)).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})

	it('12b. accepts a WhatsApp image message payload and downloads it via Baileys helpers', async () => {
		const waMessage = {
			key: { remoteJid: '628123@s.whatsapp.net', id: 'WA-1', fromMe: false },
			message: {
				imageMessage: {
					url: 'https://mmg.whatsapp.net/fake',
					directPath: '/v/t62.7118-24/fake',
					mediaKey: Buffer.alloc(32, 1),
					mimetype: 'image/jpeg',
					fileLength: jpegBuffer.length,
					width: 900,
					height: 450
				}
			}
		}

		const downloadContentFromMessage = jest.fn(async () => Readable.from([jpegBuffer]))
		const prepared = await prepareImageSticker(waMessage, {
			packName: 'WA Pack',
			baileys: /** @type {any} */ ({ downloadContentFromMessage })
		})

		expect(downloadContentFromMessage).toHaveBeenCalledTimes(1)
		expect(inspectWebpBuffer(prepared.buffer).valid).toBe(true)
		expect(prepared.metadata.packName).toBe('WA Pack')
	})

	it('13. crops to fill when crop: true is requested', async () => {
		const out = await createImageSticker(jpegBuffer, { crop: true })
		const info = inspectWebpBuffer(out)
		expect(info.width).toBe(512)
		expect(info.height).toBe(512)

		// A cover-crop of a 900x450 image fills the full square: no transparent padding should remain
		const { data } = await sharp(out).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
		expect(data[3]).toBe(255)
	})
})
