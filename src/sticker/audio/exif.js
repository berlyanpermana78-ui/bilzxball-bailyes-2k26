// @ts-check
import { Boom } from '@hapi/boom'

/**
 * Checks whether a Buffer starts with a valid RIFF....WEBP container header.
 *
 * @param {Buffer} buf
 * @returns {boolean}
 */
export function isWebpBuffer(buf) {
	return (
		Buffer.isBuffer(buf) &&
		buf.length >= 16 &&
		buf.toString('ascii', 0, 4) === 'RIFF' &&
		buf.toString('ascii', 8, 12) === 'WEBP'
	)
}

/**
 * Walks RIFF chunks to reliably detect whether a WebP buffer is animated
 * (`VP8X` animation bit `0x02` or presence of `ANIM`/`ANMF` chunks).
 *
 * @param {Buffer} buf
 * @returns {boolean}
 */
export function isWebpAnimated(buf) {
	if (!isWebpBuffer(buf)) return false

	let offset = 12
	while (offset + 8 <= buf.length) {
		const id = buf.toString('ascii', offset, offset + 4)
		const size = buf.readUInt32LE(offset + 4)
		if (id === 'VP8X' && offset + 9 <= buf.length && ((buf[offset + 8] ?? 0) & 0x02) !== 0) {
			return true
		}

		if (id === 'ANIM' || id === 'ANMF') {
			return true
		}

		const padded = size + (size % 2)
		const next = offset + 8 + padded
		if (next <= offset) break
		offset = next
	}

	return false
}

/**
 * Builds WhatsApp's little-endian TIFF/EXIF sticker metadata payload.
 *
 * @param {string} [packname]
 * @param {string} [author]
 * @param {{ packId?: string, emojis?: string[] }} [options]
 * @returns {Buffer}
 */
export function buildExifPayload(packname = 'Bailyes 2K26', author = '@bilzxdev2k26', options = {}) {
	const json = {
		'sticker-pack-id': options.packId || 'com.bailyes2k26.stickeraudio',
		'sticker-pack-name': String(packname ?? ''),
		'sticker-pack-publisher': String(author ?? ''),
		emojis: Array.isArray(options.emojis) && options.emojis.length > 0 ? options.emojis : ['🔊']
	}

	const exifAttr = Buffer.from([
		0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16,
		0x00, 0x00, 0x00
	])
	const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8')
	const exif = Buffer.concat([exifAttr, jsonBuff])
	exif.writeUIntLE(jsonBuff.length, 14, 4)
	return exif
}

/**
 * Injects an EXIF chunk directly into a RIFF WebP container while preserving
 * `VP8X` flags and animated `ANIM`/`ANMF` frames.
 *
 * @param {Buffer} webpBuffer
 * @param {Buffer} exifData
 * @returns {Buffer}
 */
export function injectExifRiffFallback(webpBuffer, exifData) {
	if (!isWebpBuffer(webpBuffer)) {
		throw new Boom('Cannot inject EXIF: input buffer is not a valid WebP container', {
			statusCode: 400
		})
	}

	/** @type {Array<{ id: string, rawChunk: Buffer }>} */
	const chunks = []
	let offset = 12
	let hasVp8x = false
	let isAnim = false

	while (offset + 8 <= webpBuffer.length) {
		const id = webpBuffer.toString('ascii', offset, offset + 4)
		const size = webpBuffer.readUInt32LE(offset + 4)
		const padded = size + (size % 2)
		const end = Math.min(webpBuffer.length, offset + 8 + padded)
		const rawChunk = Buffer.from(webpBuffer.subarray(offset, end))

		if (id === 'VP8X') hasVp8x = true
		if (id === 'ANIM' || id === 'ANMF') isAnim = true
		if (id !== 'EXIF') chunks.push({ id, rawChunk })

		if (end <= offset) break
		offset = end
	}

	if (!hasVp8x) {
		const vp8x = Buffer.alloc(18)
		vp8x.write('VP8X', 0, 4, 'ascii')
		vp8x.writeUInt32LE(10, 4)
		vp8x[8] = 0x08 | (isAnim ? 0x02 : 0x00)
		vp8x.writeUIntLE(511, 12, 3)
		vp8x.writeUIntLE(511, 15, 3)
		chunks.unshift({ id: 'VP8X', rawChunk: vp8x })
	} else {
		const vp8xEntry = chunks.find(c => c.id === 'VP8X')
		if (vp8xEntry && vp8xEntry.rawChunk.length >= 18) {
			const prevFlags = vp8xEntry.rawChunk[8] ?? 0
			vp8xEntry.rawChunk[8] = prevFlags | 0x08 | (isAnim ? 0x02 : 0x00)
		}
	}

	const padByte = exifData.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0)
	const exifHeader = Buffer.alloc(8)
	exifHeader.write('EXIF', 0, 4, 'ascii')
	exifHeader.writeUInt32LE(exifData.length, 4)
	chunks.push({ id: 'EXIF', rawChunk: Buffer.concat([exifHeader, exifData, padByte]) })

	const body = Buffer.concat(chunks.map(c => c.rawChunk))
	const header = Buffer.alloc(12)
	header.write('RIFF', 0, 4, 'ascii')
	header.writeUInt32LE(body.length + 4, 4)
	header.write('WEBP', 8, 4, 'ascii')

	return Buffer.concat([header, body])
}

/**
 * Embeds WhatsApp sticker EXIF metadata (`packname`, `author`, `emojis`) into a static or animated WebP buffer.
 * Uses `node-webpmux` when available and falls back to spec-compliant RIFF chunk injection.
 *
 * @param {Buffer} webpBuffer
 * @param {string} [packname]
 * @param {string} [author]
 * @param {{
 *   packId?: string,
 *   emojis?: string[],
 *   webpMuxLoader?: () => Promise<any>
 * }} [options]
 * @returns {Promise<Buffer>}
 */
export async function addStickerExif(webpBuffer, packname = 'Bailyes 2K26', author = '@bilzxdev2k26', options = {}) {
	if (!isWebpBuffer(webpBuffer)) {
		throw new Boom('Invalid WebP buffer provided for EXIF injection', { statusCode: 400 })
	}

	const exifData = buildExifPayload(packname, author, options)
	const loadWebpMux =
		options.webpMuxLoader ||
		(() => {
			const spec = 'node-webpmux'
			return import(spec)
		})

	try {
		const webpMod = await loadWebpMux()
		const WebpImage = webpMod?.default?.Image || webpMod?.Image || webpMod?.default
		if (typeof WebpImage === 'function') {
			const img = new WebpImage()
			await img.load(webpBuffer)
			img.exif = exifData
			const saved = await img.save(null)
			if (Buffer.isBuffer(saved) && saved.length > 0) {
				return saved
			}
		}
	} catch {}

	return injectExifRiffFallback(webpBuffer, exifData)
}

/**
 * Reads and parses WhatsApp JSON EXIF metadata from a WebP sticker buffer.
 *
 * @param {Buffer} webpBuffer
 * @returns {Record<string, any> | null}
 */
export function extractStickerExif(webpBuffer) {
	if (!isWebpBuffer(webpBuffer)) return null

	let offset = 12
	while (offset + 8 <= webpBuffer.length) {
		const id = webpBuffer.toString('ascii', offset, offset + 4)
		const size = webpBuffer.readUInt32LE(offset + 4)
		const dataStart = offset + 8
		const dataEnd = Math.min(webpBuffer.length, dataStart + size)

		if (id === 'EXIF' && dataEnd > dataStart) {
			const raw = webpBuffer.subarray(dataStart, dataEnd)
			const jsonStart = raw.indexOf(0x7b) // '{'
			if (jsonStart !== -1) {
				try {
					return JSON.parse(raw.subarray(jsonStart).toString('utf-8'))
				} catch {
					return null
				}
			}
		}

		const padded = size + (size % 2)
		const next = offset + 8 + padded
		if (next <= offset) break
		offset = next
	}

	return null
}
