import sharp from 'sharp'
import {
	applyStickerMetadata,
	buildStickerExif,
	createStickerMetadata,
	MAX_METADATA_TEXT_LENGTH,
	readStickerMetadata,
	WHATSAPP_SUPPORTED_EXIF_FIELDS
} from '../../sticker/metadata.js'
import { computeStickerHash, inspectWebpBuffer } from '../../sticker/utils.js'

/**
 * Builds a minimal valid animated WebP container (`VP8X` + `ANIM` + `ANMF`) for EXIF safety tests.
 *
 * @returns {Buffer}
 */
function makeSyntheticAnimatedWebp() {
	const vp8xPayload = Buffer.alloc(10, 0)
	vp8xPayload[0] = 0x02 // animation flag
	vp8xPayload.writeUIntLE(511, 4, 3)
	vp8xPayload.writeUIntLE(511, 7, 3)

	const makeChunk = (/** @type {string} */ fourcc, /** @type {Buffer} */ data) => {
		const pad = data.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0)
		const hdr = Buffer.alloc(8)
		hdr.write(fourcc, 0, 4, 'ascii')
		hdr.writeUInt32LE(data.length, 4)
		return Buffer.concat([hdr, data, pad])
	}

	const body = Buffer.concat([
		Buffer.from('WEBP', 'ascii'),
		makeChunk('VP8X', vp8xPayload),
		makeChunk('ANIM', Buffer.alloc(6, 0)),
		makeChunk('ANMF', Buffer.alloc(64, 0x2a))
	])
	const riff = Buffer.alloc(8)
	riff.write('RIFF', 0, 4, 'ascii')
	riff.writeUInt32LE(body.length, 4)
	return Buffer.concat([riff, body])
}

describe('Sticker Metadata Suite (validation + EXIF)', () => {
	/** @type {Buffer} */
	let staticWebp
	/** @type {Buffer} */
	let animatedWebp

	beforeAll(async () => {
		staticWebp = await sharp({
			create: { width: 512, height: 512, channels: 4, background: { r: 40, g: 90, b: 160, alpha: 1 } }
		})
			.webp({ quality: 70 })
			.toBuffer()

		animatedWebp = makeSyntheticAnimatedWebp()
	})

	it('1. creates normalized metadata with author-based publisher fallback', () => {
		const meta = createStickerMetadata({
			packName: '  My Pack  ',
			packAuthor: 'Author A',
			emojis: ['😀', '😀', '🔥'],
			categories: ['cool']
		})

		expect(meta.packName).toBe('My Pack')
		expect(meta.packAuthor).toBe('Author A')
		expect(meta.publisher).toBe('Author A')
		expect(meta.emojis).toEqual(['😀', '🔥'])
		expect(meta.mimeType).toBe('image/webp')
		expect(meta.isAnimated).toBe(false)
		expect(meta.isAudio).toBe(false)
	})

	it('2. supports legacy packname/author aliases', () => {
		const meta = createStickerMetadata({ packname: 'Legacy', author: 'Legacy Author' })
		expect(meta.packName).toBe('Legacy')
		expect(meta.packAuthor).toBe('Legacy Author')
	})

	it('3. rejects empty packName when required and auto-generates IDs on request', () => {
		expect(() => createStickerMetadata({ packAuthor: 'x' }, { requirePackName: true })).toThrow(/packName/)

		const withIds = createStickerMetadata({ packName: 'auto' }, { autoGenerateIds: true })
		expect(withIds.packId).toMatch(/^com\.bailyes2k26\.pack\./)
		expect(withIds.stickerId).toMatch(/^sticker-/)
	})

	it('4. rejects over-long, malformed, and control-character metadata', () => {
		expect(() => createStickerMetadata({ packName: 'x'.repeat(MAX_METADATA_TEXT_LENGTH + 1) })).toThrow(/maximum limit/)

		expect(() => createStickerMetadata({ packName: 123 })).toThrow(/expected a string/)
		expect(() => createStickerMetadata({ packName: 'bad\u0000name' })).toThrow(/control characters/)
		expect(() => createStickerMetadata({ emojis: 'not-an-array' })).toThrow(/expected an array/)
		expect(() => createStickerMetadata({ emojis: Array.from({ length: 40 }, (_, i) => `e${i}`) })).toThrow(
			/exceeds maximum/
		)
		expect(() => createStickerMetadata({ mimeType: 'image/png' })).toThrow(/image\/webp/)
		expect(() => createStickerMetadata({ width: -1 })).toThrow(/expected an integer/)
		expect(() => createStickerMetadata({ isAnimated: 'yes' })).toThrow(/expected a boolean/)
		expect(() => createStickerMetadata({ androidAppStoreLink: 'ftp://x' })).toThrow(/http\(s\) URL/)
		expect(() => createStickerMetadata(null)).toThrow(/plain metadata object/)
	})

	it('5. builds a valid WhatsApp TIFF/EXIF binary payload', () => {
		const exif = buildStickerExif({
			packName: 'Exif Pack',
			packAuthor: 'Exif Author',
			emojis: ['🔥'],
			packId: 'pack-123',
			stickerId: 'stk-1'
		})

		// Little-endian TIFF magic + "AW" WhatsApp marker at offset 10
		expect(exif.subarray(0, 4).toString('hex')).toBe('49492a00')
		expect(exif.toString('ascii', 10, 12)).toBe('AW')
		const declaredLen = exif.readUInt32LE(14)
		expect(declaredLen).toBe(exif.length - 22)

		const json = JSON.parse(exif.subarray(22).toString('utf-8'))
		expect(json['sticker-pack-name']).toBe('Exif Pack')
		expect(json['sticker-pack-publisher']).toBe('Exif Author')
		expect(json['sticker-pack-author']).toBe('Exif Author')
		expect(json['sticker-pack-id']).toBe('pack-123')
		expect(json['sticker-id']).toBe('stk-1')
		expect(json.emojis).toEqual(['🔥'])
	})

	it('6. documents which EXIF fields are actually read by official WhatsApp clients', () => {
		expect(WHATSAPP_SUPPORTED_EXIF_FIELDS).toContain('sticker-pack-name')
		expect(WHATSAPP_SUPPORTED_EXIF_FIELDS).toContain('sticker-pack-publisher')
		expect(WHATSAPP_SUPPORTED_EXIF_FIELDS).toContain('emojis')
		expect(WHATSAPP_SUPPORTED_EXIF_FIELDS).not.toContain('sticker-pack-author')
		expect(WHATSAPP_SUPPORTED_EXIF_FIELDS).not.toContain('is-audio')
	})

	it('7. reads metadata back from binary properties and EXIF', async () => {
		const tagged = await applyStickerMetadata(staticWebp, {
			packName: 'Read Pack',
			packAuthor: 'Read Author',
			publisher: 'Publisher Co',
			emojis: ['🎉'],
			categories: ['party']
		})

		const meta = readStickerMetadata(tagged)
		expect(meta.packName).toBe('Read Pack')
		expect(meta.packAuthor).toBe('Read Author')
		expect(meta.publisher).toBe('Publisher Co')
		expect(meta.emojis).toEqual(['🎉'])
		expect(meta.categories).toEqual(['party'])
		expect(meta.width).toBe(512)
		expect(meta.height).toBe(512)
		expect(meta.fileLength).toBe(tagged.length)
		expect(meta.mimeType).toBe('image/webp')
		expect(meta.hasExif).toBe(true)
	})

	it('8. reports no EXIF on untouched WebP buffers without throwing', () => {
		const meta = readStickerMetadata(staticWebp)
		expect(meta.hasExif).toBe(false)
		expect(meta.packName).toBe('')
		expect(meta.width).toBe(512)
	})

	it('9. rejects invalid buffers in read/apply instead of corrupting output', async () => {
		const junk = Buffer.from('not a webp at all', 'ascii')

		expect(() => readStickerMetadata(junk)).toThrow(/Invalid/)
		await expect(applyStickerMetadata(junk, { packName: 'x' })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})

	it('10. updates metadata in place while leaving image bits byte-identical', async () => {
		const first = await applyStickerMetadata(staticWebp, { packName: 'Before', packAuthor: 'A1' })
		const second = await applyStickerMetadata(first, { packName: 'After' }, { preserveExisting: true })

		const meta = readStickerMetadata(second)
		expect(meta.packName).toBe('After')
		expect(meta.packAuthor).toBe('A1') // preserved when not overridden

		expect(computeStickerHash(second).visualHash).toBe(computeStickerHash(first).visualHash)
		expect(inspectWebpBuffer(second).valid).toBe(true)
	})

	it('11. drops prior EXIF fields when preserveExisting is false', async () => {
		const first = await applyStickerMetadata(staticWebp, { packName: 'Old', packAuthor: 'Old Author' })
		const second = await applyStickerMetadata(
			first,
			{ packName: 'New', packAuthor: 'New Author' },
			{
				preserveExisting: false
			}
		)

		const meta = readStickerMetadata(second)
		expect(meta.packName).toBe('New')
		expect(meta.packAuthor).toBe('New Author')
		expect(meta.publisher).toBe('New Author')
	})

	it('12. falls back to safe RIFF EXIF injection when node-webpmux is unavailable', async () => {
		const fallingLoader = async () => {
			throw new Error('cannot find module node-webpmux')
		}

		const tagged = await applyStickerMetadata(
			staticWebp,
			{ packName: 'Fallback Pack', packAuthor: 'FB' },
			{ webpMuxLoader: /** @type {any} */ (fallingLoader) }
		)

		expect(inspectWebpBuffer(tagged).valid).toBe(true)
		expect(readStickerMetadata(tagged).packName).toBe('Fallback Pack')
		// Image payload preserved through fallback (EXIF chunk is appended, never replacing image chunks)
		expect(tagged.includes(Buffer.from('VP8 ', 'ascii')) || tagged.includes(Buffer.from('VP8L', 'ascii'))).toBe(true)
	})

	it('13. raises a clear error when EXIF writing fails and fallback is disabled', async () => {
		const fallingLoader = async () => {
			throw new Error('broken webpmux')
		}

		const error = await applyStickerMetadata(
			staticWebp,
			{ packName: 'X' },
			{ webpMuxLoader: /** @type {any} */ (fallingLoader), allowRiffFallback: false }
		).catch(err => err)

		expect(error.output.statusCode).toBe(500)
		expect(error.message).toMatch(/webpmux/)
	})

	it('14. rejects empty or malformed metadata input objects', async () => {
		await expect(applyStickerMetadata(staticWebp, null)).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		await expect(applyStickerMetadata(staticWebp, [])).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		await expect(applyStickerMetadata(staticWebp, { packName: 'x'.repeat(400) })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})

	it('15. preserves animated WebP frames while writing EXIF', async () => {
		expect(inspectWebpBuffer(animatedWebp).isAnimated).toBe(true)

		const tagged = await applyStickerMetadata(animatedWebp, { packName: 'Anim Pack', isVideo: true })
		const info = inspectWebpBuffer(tagged)

		expect(info.valid).toBe(true)
		expect(info.isAnimated).toBe(true)
		expect(info.chunkIds).toContain('ANMF')
		expect(readStickerMetadata(tagged).isVideo).toBe(true)
		expect(readStickerMetadata(tagged).packName).toBe('Anim Pack')
	})
})
