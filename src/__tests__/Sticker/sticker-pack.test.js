import { jest } from '@jest/globals'
import fs from 'node:fs/promises'
import sharp from 'sharp'
import { readStickerMetadata } from '../../sticker/metadata.js'
import { createStickerPack, importStickerPack, StickerPack } from '../../sticker/pack.js'
import { inspectWebpBuffer, STICKER_DIMENSION } from '../../sticker/utils.js'

/**
 * Builds a minimal valid animated WebP container for silent video sticker tests.
 *
 * @returns {Buffer}
 */
function makeSyntheticAnimatedWebp() {
	const vp8xPayload = Buffer.alloc(10, 0)
	vp8xPayload[0] = 0x02
	vp8xPayload.writeUIntLE(STICKER_DIMENSION - 1, 4, 3)
	vp8xPayload.writeUIntLE(STICKER_DIMENSION - 1, 7, 3)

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
		makeChunk('ANMF', Buffer.alloc(512, 0x2a))
	])
	const riff = Buffer.alloc(8)
	riff.write('RIFF', 0, 4, 'ascii')
	riff.writeUInt32LE(body.length, 4)
	return Buffer.concat([riff, body])
}

/**
 * Mock `execFile` emulating ffprobe + ffmpeg for silent video sticker pack entries.
 *
 * @param {Buffer} outputWebp Buffer that ffmpeg should "produce".
 */
function makeExecFileMock(outputWebp) {
	return /** @type {any} */ (
		jest.fn((binary, args, _opts, cb) => {
			if (binary === 'ffprobe' || binary.endsWith('ffprobe')) {
				cb(
					null,
					JSON.stringify({
						streams: [{ codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, duration: '3.5' }],
						format: { duration: '3.5' }
					}),
					''
				)
				return
			}

			const outFile = args[args.length - 1]
			fs.writeFile(outFile, outputWebp).then(
				() => cb(null, '', ''),
				err => cb(err, '', String(err))
			)
		})
	)
}

/**
 * @returns {{ sock: any, sendMessage: any }}
 */
function makeMockSock() {
	const sendMessage = jest.fn(async (jid, content, options) => ({
		key: { remoteJid: jid, id: `MOCK-${Math.random().toString(16).slice(2)}`, fromMe: true },
		message: content,
		options
	}))

	return { sock: { sendMessage }, sendMessage }
}

describe('Sticker Pack Suite', () => {
	/** @type {Buffer} */
	let redPng
	/** @type {Buffer} */
	let blueJpeg
	/** @type {Buffer} */
	let animatedWebp
	/** @type {Buffer} */
	let fakeMp4

	beforeAll(async () => {
		redPng = await sharp({
			create: { width: 300, height: 300, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } }
		})
			.png()
			.toBuffer()

		blueJpeg = await sharp({
			create: { width: 640, height: 480, channels: 3, background: { r: 0, g: 0, b: 255 } }
		})
			.jpeg()
			.toBuffer()

		animatedWebp = makeSyntheticAnimatedWebp()
		fakeMp4 = Buffer.concat([
			Buffer.from([0x00, 0x00, 0x00, 0x18]),
			Buffer.from('ftypmp42', 'ascii'),
			Buffer.alloc(2048, 0)
		])
	})

	it('1. creates a pack with name, author, and generated pack id', async () => {
		const pack = await createStickerPack({ packName: 'My Pack', packAuthor: 'My Author' })
		const info = pack.getInfo()

		expect(pack).toBeInstanceOf(StickerPack)
		expect(info.packName).toBe('My Pack')
		expect(info.packAuthor).toBe('My Author')
		expect(info.publisher).toBe('My Author')
		expect(info.packId).toMatch(/^com\.bailyes2k26\.pack\./)
		expect(info.stickerCount).toBe(0)
		expect(pack.size).toBe(0)
	})

	it('2. requires a pack name and validates options', async () => {
		await expect(createStickerPack({ packAuthor: 'x' })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		await expect(createStickerPack({ packName: 'Valid', maxStickers: 0 })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		await expect(createStickerPack({ packName: 'Valid', deduplicate: 'nonsense' })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})

	it('3. adds multiple photo stickers and exposes them via getStickers()', async () => {
		const pack = await createStickerPack({ packName: 'Multi Pack', packAuthor: 'Dev' })

		const first = await pack.addSticker(redPng, { emojis: ['🔴'] })
		const second = await pack.addSticker(blueJpeg, { emojis: ['🔵'] })

		expect(first.added).toBe(true)
		expect(second.added).toBe(true)
		expect(pack.size).toBe(2)

		const stickers = await pack.getStickers()
		expect(stickers).toHaveLength(2)
		for (const sticker of stickers) {
			const info = inspectWebpBuffer(sticker.buffer)
			expect(info.valid).toBe(true)
			expect(info.width).toBe(512)
			expect(info.height).toBe(512)
			expect(sticker.metadata.packName).toBe('Multi Pack')
			expect(sticker.metadata.isAudio).toBe(false)
			expect(sticker.fileName).toMatch(/\.webp$/)
		}

		expect(stickers[0].metadata.emojis).toEqual(['🔴'])
		expect(stickers[1].metadata.emojis).toEqual(['🔵'])
		expect(stickers[0].stickerId).not.toBe(stickers[1].stickerId)
	})

	it('4. adds silent video stickers into the same pack as photo stickers', async () => {
		const execFileFn = makeExecFileMock(animatedWebp)
		const pack = await createStickerPack({ packName: 'Mixed Pack', packAuthor: 'Dev' })

		const photo = await pack.addSticker(redPng, { type: 'image' })
		const video = await pack.addSticker(fakeMp4, { type: 'video', execFileFn })

		expect(photo.added).toBe(true)
		expect(video.added).toBe(true)
		expect(video.sticker.isVideo).toBe(true)
		expect(video.sticker.isAnimated).toBe(true)
		expect(photo.sticker.isVideo).toBe(false)

		const built = await pack.build()
		expect(built.totalStickers).toBe(2)
		expect(built.animatedCount).toBe(1)
		expect(built.staticCount).toBe(1)
		for (const item of built.stickers) {
			expect(readStickerMetadata(item.buffer).isAudio).toBe(false)
		}
	})

	it('5. detects duplicates and honors skip/error/replace/allow policies', async () => {
		const pack = await createStickerPack({ packName: 'Dup Pack', packAuthor: 'Dev' })

		const first = await pack.addSticker(redPng)
		expect(first.added).toBe(true)

		// default: skip
		const skipped = await pack.addSticker(redPng)
		expect(skipped.duplicate).toBe(true)
		expect(skipped.added).toBe(false)
		expect(pack.size).toBe(1)

		// error
		await expect(pack.addSticker(redPng, { onDuplicate: 'error' })).rejects.toMatchObject({
			output: { statusCode: 409 }
		})

		// replace
		const replaced = await pack.addSticker(redPng, { onDuplicate: 'replace', emojis: ['♻️'] })
		expect(replaced.replaced).toBe(true)
		expect(pack.size).toBe(1)
		const [entry] = await pack.getStickers()
		expect(entry.metadata.emojis).toEqual(['♻️'])

		// allow
		const allowed = await pack.addSticker(redPng, { onDuplicate: 'allow' })
		expect(allowed.added).toBe(true)
		expect(pack.size).toBe(2)
	})

	it('5b. does not treat visually different stickers as duplicates', async () => {
		const pack = await createStickerPack({ packName: 'NoDup Pack', packAuthor: 'Dev' })
		await pack.addSticker(redPng)
		const second = await pack.addSticker(blueJpeg)
		expect(second.duplicate).toBe(false)
		expect(pack.size).toBe(2)
	})

	it('6. enforces pack capacity', async () => {
		const pack = await createStickerPack({ packName: 'Tiny Pack', packAuthor: 'Dev', maxStickers: 1 })
		await pack.addSticker(redPng)
		await expect(pack.addSticker(blueJpeg)).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('7. validates sticker buffers and rejects unsupported/audio inputs', async () => {
		const pack = await createStickerPack({ packName: 'Strict Pack', packAuthor: 'Dev' })

		await expect(pack.addSticker(Buffer.from('garbage-bytes', 'ascii'))).rejects.toMatchObject({
			output: { statusCode: 415 }
		})

		const ogg = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(128, 0x11)])
		await expect(pack.addSticker(ogg)).rejects.toMatchObject({ output: { statusCode: 415 } })

		const corruptWebp = Buffer.concat([
			Buffer.from('RIFF', 'ascii'),
			Buffer.from([0xff, 0xff, 0xff, 0x0f]),
			Buffer.from('WEBP', 'ascii'),
			Buffer.from('junkjunk', 'ascii')
		])
		await expect(pack.addSticker(corruptWebp)).rejects.toMatchObject({ output: { statusCode: 400 } })

		await expect(pack.addSticker(null)).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('8. preserves per-sticker metadata when the pack is updated and rebuilt', async () => {
		const pack = await createStickerPack({ packName: 'Preserve Pack', packAuthor: 'Original Author' })
		await pack.addSticker(redPng, { emojis: ['🍎'], categories: ['fruit'], stickerId: 'apple-1' })
		await pack.addSticker(blueJpeg, { emojis: ['🫐'], categories: ['berry'], stickerId: 'berry-1' })

		await pack.updateMetadata({ packName: 'Renamed Pack', packAuthor: 'New Author' })

		const stickers = await pack.getStickers()
		expect(stickers.map(s => s.stickerId)).toEqual(['apple-1', 'berry-1'])
		expect(stickers[0].metadata.emojis).toEqual(['🍎'])
		expect(stickers[1].metadata.emojis).toEqual(['🫐'])
		expect(stickers[0].metadata.categories).toEqual(['fruit'])
		expect(stickers[1].metadata.categories).toEqual(['berry'])
		for (const s of stickers) {
			expect(s.metadata.packName).toBe('Renamed Pack')
			expect(s.metadata.packAuthor).toBe('New Author')
		}

		const built = await pack.build()
		expect(built.manifest.map(m => m.stickerId)).toEqual(['apple-1', 'berry-1'])
		expect(built.manifest[0].emojis).toEqual(['🍎'])
	})

	it('9. build() returns a complete, honest bundle with manifest and protocol note', async () => {
		const pack = await createStickerPack({ packName: 'Build Pack', packAuthor: 'Dev', description: 'desc' })
		await pack.addSticker(redPng)
		const built = await pack.build()

		expect(built.totalStickers).toBe(1)
		expect(built.packName).toBe('Build Pack')
		expect(built.description).toBe('desc')
		expect(built.imageDataHash).toMatch(/^[a-f0-9]{64}$/)
		expect(built.manifest).toHaveLength(1)
		expect(built.trayIcon).toBeInstanceOf(Buffer)

		const trayMeta = await sharp(/** @type {Buffer} */ (built.trayIcon)).metadata()
		expect(trayMeta.format).toBe('png')
		expect(trayMeta.width).toBe(96)
		expect(trayMeta.height).toBe(96)

		expect(built.protocolNote).toMatch(/does NOT automatically register/i)
	})

	it('10. build() rejects an empty pack', async () => {
		const pack = await createStickerPack({ packName: 'Empty Pack', packAuthor: 'Dev' })
		await expect(pack.build()).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('11. exports and imports a pack losslessly (metadata + binaries)', async () => {
		const execFileFn = makeExecFileMock(animatedWebp)
		const pack = await createStickerPack({
			packName: 'Roundtrip Pack',
			packAuthor: 'Dev',
			description: 'roundtrip'
		})
		await pack.addSticker(redPng, { emojis: ['🍎'], stickerId: 'one' })
		await pack.addSticker(fakeMp4, { type: 'video', execFileFn, stickerId: 'two', emojis: ['🎬'] })

		const exported = await pack.exportPack()
		expect(exported.version).toBe(1)
		expect(exported.stickers).toHaveLength(2)
		expect(typeof exported.stickers[0].webpBase64).toBe('string')

		const jsonString = await pack.exportPack({ asJsonString: true })
		expect(typeof jsonString).toBe('string')

		const imported = await importStickerPack(jsonString)
		expect(imported.packName).toBe('Roundtrip Pack')
		expect(imported.packAuthor).toBe('Dev')
		expect(imported.size).toBe(2)

		const stickers = await imported.getStickers()
		expect(stickers.map(s => s.stickerId)).toEqual(['one', 'two'])
		expect(stickers[0].metadata.emojis).toEqual(['🍎'])
		expect(stickers[1].metadata.emojis).toEqual(['🎬'])
		expect(stickers[1].isVideo).toBe(true)

		for (let i = 0; i < stickers.length; i++) {
			expect(
				stickers[i].buffer.equals(
					exported.stickers[i] ? Buffer.from(exported.stickers[i].webpBase64, 'base64') : Buffer.alloc(0)
				)
			).toBe(true)
			expect(inspectWebpBuffer(stickers[i].buffer).valid).toBe(true)
		}
	})

	it('12. rejects malformed imported data', async () => {
		await expect(importStickerPack('{not json')).rejects.toMatchObject({ output: { statusCode: 400 } })
		await expect(importStickerPack({ version: 99 })).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
		await expect(
			importStickerPack({
				version: 1,
				packName: 'X',
				packAuthor: 'Y',
				stickers: [{ stickerId: 'a' }]
			})
		).rejects.toMatchObject({ output: { statusCode: 400 } })
		await expect(
			importStickerPack({
				version: 1,
				packName: 'X',
				packAuthor: 'Y',
				stickers: [{ stickerId: 'a', webpBase64: Buffer.from('junk').toString('base64') }]
			})
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('13. returns defensive copies so callers cannot mutate pack internals', async () => {
		const pack = await createStickerPack({ packName: 'Safe Pack', packAuthor: 'Dev' })
		const added = await pack.addSticker(redPng, { emojis: ['🔴'] })
		added.sticker.metadata.emojis.push('💥')
		added.sticker.buffer.fill(0)

		const [internal] = await pack.getStickers()
		expect(internal.metadata.emojis).toEqual(['🔴'])
		expect(inspectWebpBuffer(internal.buffer).valid).toBe(true)
	})

	it('14. pack.send() delivers every sticker through sock.sendMessage', async () => {
		const { sock, sendMessage } = makeMockSock()
		const pack = await createStickerPack({ packName: 'Send Pack', packAuthor: 'Dev', client: sock })
		await pack.addSticker(redPng)
		await pack.addSticker(blueJpeg)

		const result = await pack.send('628999888777@s.whatsapp.net')

		expect(result.mode).toBe('individual-stickers')
		expect(result.sentCount).toBe(2)
		expect(sendMessage).toHaveBeenCalledTimes(2)
		for (const call of sendMessage.mock.calls) {
			expect(inspectWebpBuffer(call[1].sticker).valid).toBe(true)
			expect(call[1].isAnimated).toBe(false)
		}
	})

	it('15. pack.send() fails clearly without a socket', async () => {
		const pack = await createStickerPack({ packName: 'NoSock Pack', packAuthor: 'Dev' })
		await pack.addSticker(redPng)
		await expect(pack.send('628@s.whatsapp.net')).rejects.toMatchObject({
			output: { statusCode: 400 }
		})
	})

	it('16. removeSticker/getSticker work by id and index', async () => {
		const pack = await createStickerPack({ packName: 'CRUD Pack', packAuthor: 'Dev' })
		const a = await pack.addSticker(redPng, { stickerId: 'a' })
		await pack.addSticker(blueJpeg, { stickerId: 'b' })

		expect(pack.getSticker('a')?.stickerId).toBe('a')
		expect(pack.getSticker(1)?.stickerId).toBe('b')
		expect(pack.getSticker('missing')).toBeNull()

		expect(pack.removeSticker('a')).toBe(true)
		expect(pack.removeSticker('a')).toBe(false)
		expect(pack.size).toBe(1)
		expect(pack.getSticker(a.sticker.stickerId)).toBeNull()
	})
})
