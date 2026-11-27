import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import fs from 'node:fs/promises'
import sharp from 'sharp'

const mockWsSend = jest.fn((_data, cb) => {
	if (typeof cb === 'function') {
		cb()
	}
})

jest.unstable_mockModule('../../Socket/Client/websocket', () => {
	class MockWebSocketClient extends EventEmitter {
		constructor() {
			super()
			this.isOpen = true
			this.isClosing = false
			this.isClosed = false
			this.isConnecting = false
			this.connect = jest.fn(async () => undefined)
			this.close = jest.fn(async () => {
				this.isOpen = false
				this.isClosed = true
			})
			this.send = mockWsSend
		}
	}

	return { WebSocketClient: MockWebSocketClient }
})

const packageRoot = await import('../../index')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')
const { withSticker, createStickerApi } = await import('../../sticker/index.js')
const { inspectWebpBuffer, STICKER_DIMENSION } = await import('../../sticker/utils.js')
const { readStickerMetadata } = await import('../../sticker/metadata.js')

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
		makeChunk('ANMF', Buffer.alloc(256, 0x2a))
	])
	const riff = Buffer.alloc(8)
	riff.write('RIFF', 0, 4, 'ascii')
	riff.writeUInt32LE(body.length, 4)
	return Buffer.concat([riff, body])
}

/**
 * Mock `execFile` emulating ffprobe + ffmpeg for silent video sticker conversion.
 *
 * @param {Buffer} outputWebp
 */
function makeExecFileMock(outputWebp) {
	return /** @type {any} */ (
		jest.fn((binary, args, _opts, cb) => {
			if (binary === 'ffprobe' || binary.endsWith('ffprobe')) {
				cb(
					null,
					JSON.stringify({
						streams: [{ codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920, duration: '4.2' }],
						format: { duration: '4.2' }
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
 * Simple fake socket capturing `sendMessage` calls, standing in for a live Baileys socket.
 */
function makeFakeSock() {
	const sendMessage = jest.fn(async (jid, content, options) => ({
		key: { remoteJid: jid, id: 'FAKE', fromMe: true },
		message: content,
		options
	}))

	return { sock: { sendMessage }, sendMessage }
}

describe('Unified Sticker System — Integration & Regression Suite', () => {
	/** @type {Buffer} */
	let pngBuffer
	/** @type {Buffer} */
	let staticWebp
	/** @type {Buffer} */
	let animatedWebp
	/** @type {Buffer} */
	let fakeMp4

	beforeAll(async () => {
		pngBuffer = await sharp({
			create: { width: 500, height: 500, channels: 4, background: { r: 250, g: 180, b: 20, alpha: 1 } }
		})
			.png()
			.toBuffer()

		staticWebp = await sharp(pngBuffer)
			.resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
			.webp({ quality: 75 })
			.toBuffer()

		animatedWebp = makeSyntheticAnimatedWebp()
		fakeMp4 = Buffer.concat([
			Buffer.from([0x00, 0x00, 0x00, 0x18]),
			Buffer.from('ftypmp42', 'ascii'),
			Buffer.alloc(2048, 0)
		])
	})

	beforeEach(() => {
		mockWsSend.mockClear()
	})

	it('1. withSticker attaches the full sticker namespace without touching other socket APIs', async () => {
		const { sock } = makeFakeSock()
		const extraApi = jest.fn()
		const withExtra = Object.assign(sock, { relayMessage: extraApi })

		const returned = withSticker(withExtra, { defaultPackName: 'Default Pack', defaultAuthor: 'Default Author' })

		expect(returned).toBe(withExtra)
		expect(typeof sock.sticker).toBe('object')
		expect(typeof sock.sticker.image).toBe('function')
		expect(typeof sock.sticker.image.create).toBe('function')
		expect(typeof sock.sticker.image.prepare).toBe('function')
		expect(typeof sock.sticker.image.send).toBe('function')
		expect(typeof sock.sticker.video).toBe('function')
		expect(typeof sock.sticker.video.create).toBe('function')
		expect(typeof sock.sticker.video.send).toBe('function')
		expect(typeof sock.sticker.pack.create).toBe('function')
		expect(typeof sock.sticker.pack.import).toBe('function')
		expect(typeof sock.sticker.metadata.create).toBe('function')
		expect(typeof sock.sticker.metadata.buildExif).toBe('function')
		expect(typeof sock.sticker.metadata.read).toBe('function')
		expect(typeof sock.sticker.metadata.apply).toBe('function')
		expect(typeof sock.sticker.audio).toBe('function')

		expect(typeof sock.sendImageAsSticker).toBe('function')
		expect(typeof sock.sendVideoAsSticker).toBe('function')
		expect(typeof sock.createStickerPack).toBe('function')
		expect(typeof sock.sendSticker).toBe('function')

		// Unrelated APIs remain untouched
		expect(sock.relayMessage).toBe(extraApi)
		expect(sock.sticker.image.limits.dimension).toBe(512)
	})

	it('2. preserves a pre-existing sock.sticker.audio instance untouched', async () => {
		const { sock } = makeFakeSock()
		const marker = Object.assign(() => {}, { prepare: jest.fn(), fromMessage: jest.fn() })
		sock.sticker = { audio: marker }

		withSticker(sock)

		expect(sock.sticker.audio).toBe(marker)
		expect(typeof sock.sticker.image).toBe('function')
	})

	it('3. is idempotent: calling withSticker twice does not double-normalize sendMessage', async () => {
		const { sock, sendMessage } = makeFakeSock()

		withSticker(sock)
		const afterFirst = sock.sendMessage
		withSticker(sock)

		expect(sock.sendMessage).toBe(afterFirst)

		await sock.sendMessage('628@s.whatsapp.net', { sticker: pngBuffer })
		expect(sendMessage).toHaveBeenCalledTimes(1)
		const [, content] = sendMessage.mock.calls[0]
		expect(inspectWebpBuffer(content.sticker).valid).toBe(true)
	})

	it('4. sock.sendMessage({ sticker: pngBuffer }) converts the image to WebP before sending', async () => {
		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock, { defaultPackName: 'Send Wrapper Pack', defaultAuthor: 'Wrapper' })

		await sock.sendMessage('628111@s.whatsapp.net', { sticker: pngBuffer, caption: 'keep-me' })

		const [jid, content, options] = sendMessage.mock.calls[0]
		expect(jid).toBe('628111@s.whatsapp.net')
		const info = inspectWebpBuffer(content.sticker)
		expect(info.valid).toBe(true)
		expect(info.width).toBe(512)
		expect(info.height).toBe(512)
		expect(content.isAnimated).toBe(false)
		expect(content.caption).toBe('keep-me') // unrelated fields preserved
		expect(options).toBeUndefined()
	})

	it('4b. sock.sendMessage({ sticker: jpegBuffer }) also converts, and forwards send options', async () => {
		const jpeg = await sharp({
			create: { width: 300, height: 200, channels: 3, background: { r: 0, g: 128, b: 0 } }
		})
			.jpeg()
			.toBuffer()

		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock)

		const quoted = { key: { id: 'QUOTED' } }
		await sock.sendMessage('628222@s.whatsapp.net', { sticker: jpeg }, { quoted })

		const [, content, options] = sendMessage.mock.calls[0]
		expect(inspectWebpBuffer(content.sticker).valid).toBe(true)
		expect(options).toEqual({ quoted })
	})

	it('5. sock.sendMessage({ sticker: validWebp }) passes through byte-identical (no re-encode)', async () => {
		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock)

		await sock.sendMessage('628333@s.whatsapp.net', { sticker: staticWebp })

		const [, content] = sendMessage.mock.calls[0]
		expect(content.sticker.equals(staticWebp)).toBe(true)
	})

	it('6. sock.sendMessage({ image }) and ({ video }) are never converted or touched', async () => {
		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock)

		await sock.sendMessage('628444@s.whatsapp.net', { image: pngBuffer, caption: 'photo' })
		await sock.sendMessage('628444@s.whatsapp.net', { video: fakeMp4, caption: 'clip' })
		await sock.sendMessage('628444@s.whatsapp.net', { text: 'hello' })

		expect(sendMessage).toHaveBeenCalledTimes(3)
		expect(sendMessage.mock.calls[0][1].image).toBe(pngBuffer)
		expect(sendMessage.mock.calls[1][1].video).toBe(fakeMp4)
		expect(sendMessage.mock.calls[2][1]).toEqual({ text: 'hello' })
	})

	it('7. sock.sendMessage({ sticker: mp4Buffer }) produces a silent animated sticker', async () => {
		const execFileFn = makeExecFileMock(animatedWebp)
		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock, { execFileFn })

		await sock.sendMessage('628555@s.whatsapp.net', { sticker: fakeMp4 })

		const [, content] = sendMessage.mock.calls[0]
		const info = inspectWebpBuffer(content.sticker)
		expect(info.valid).toBe(true)
		expect(info.isAnimated).toBe(true)
		expect(content.isAnimated).toBe(true)
		expect(readStickerMetadata(content.sticker).isAudio).toBe(false)
	})

	it('7b. sock.sendMessage({ sticker: oggAudio }) is never turned into a sticker', async () => {
		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock)

		const ogg = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(200, 7)])
		await sock.sendMessage('628555@s.whatsapp.net', { sticker: /** @type {any} */ (ogg) })

		const [, content] = sendMessage.mock.calls[0]
		expect(content.sticker).toBe(ogg)
	})

	it('8. sock.sendImageAsSticker applies configured defaults and sends once', async () => {
		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock, { defaultPackName: 'Instance Pack', defaultAuthor: 'Instance Author' })

		await sock.sendImageAsSticker('628666@s.whatsapp.net', pngBuffer, { emojis: ['⭐'] })

		expect(sendMessage).toHaveBeenCalledTimes(1)
		const [, content] = sendMessage.mock.calls[0]
		const meta = readStickerMetadata(content.sticker)
		expect(meta.packName).toBe('Instance Pack')
		expect(meta.packAuthor).toBe('Instance Author')
		expect(meta.emojis).toEqual(['⭐'])
	})

	it('8b. explicit options override instance defaults', async () => {
		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock, { defaultPackName: 'Instance Pack', defaultAuthor: 'Instance Author' })

		await sock.sticker.image.send('628666@s.whatsapp.net', pngBuffer, {
			packName: 'Override Pack',
			packAuthor: 'Override Author'
		})

		const [, content] = sendMessage.mock.calls[0]
		const meta = readStickerMetadata(content.sticker)
		expect(meta.packName).toBe('Override Pack')
		expect(meta.packAuthor).toBe('Override Author')
	})

	it('9. sock.sendVideoAsSticker strips audio and sends an animated sticker', async () => {
		const execFileFn = makeExecFileMock(animatedWebp)
		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock, { execFileFn, defaultPackName: 'Video Default' })

		await sock.sendVideoAsSticker('628777@s.whatsapp.net', fakeMp4)

		const [, content] = sendMessage.mock.calls[0]
		expect(content.isAnimated).toBe(true)
		expect(readStickerMetadata(content.sticker).isAudio).toBe(false)
		expect(readStickerMetadata(content.sticker).packName).toBe('Video Default')

		const ffmpegCall = execFileFn.mock.calls.find(c => c[0] === 'ffmpeg')
		expect(ffmpegCall[1]).toContain('-an')
	})

	it('10. sock.sticker.create / prepare helpers work without sending', async () => {
		const { sock, sendMessage } = makeFakeSock()
		withSticker(sock)

		const buffer = await sock.sticker.image.create(pngBuffer)
		expect(inspectWebpBuffer(buffer).valid).toBe(true)

		const prepared = await sock.sticker.image.prepare(pngBuffer, { packName: 'Prep' })
		expect(prepared.metadata.packName).toBe('Prep')

		expect(sendMessage).not.toHaveBeenCalled()
	})

	it('11. sock.createStickerPack + pack.build() works end-to-end', async () => {
		const { sock } = makeFakeSock()
		withSticker(sock, { defaultPackName: 'Socket Pack', defaultAuthor: 'Socket Author' })

		const pack = await sock.createStickerPack({ description: 'from socket' })
		await pack.addSticker(pngBuffer, { emojis: ['🟡'] })

		const built = await pack.build()
		expect(built.packName).toBe('Socket Pack')
		expect(built.packAuthor).toBe('Socket Author')
		expect(built.description).toBe('from socket')
		expect(built.totalStickers).toBe(1)
	})

	it('12. every sticker helper is also exported from the package root', () => {
		const expectedExports = [
			'withSticker',
			'createStickerApi',
			'createImageSticker',
			'prepareImageSticker',
			'sendImageAsSticker',
			'createVideoSticker',
			'prepareVideoSticker',
			'sendVideoAsSticker',
			'createStickerPack',
			'importStickerPack',
			'StickerPack',
			'createStickerMetadata',
			'buildStickerExif',
			'readStickerMetadata',
			'applyStickerMetadata',
			'WHATSAPP_SUPPORTED_EXIF_FIELDS',
			'inspectWebpBuffer',
			'assertValidWebpBuffer',
			'withAudioSticker'
		]

		for (const key of expectedExports) {
			expect(packageRoot).toHaveProperty(key)
		}
	})

	it('13. makeWASocket installs the unified sticker system and keeps legacy APIs intact', async () => {
		const { state } = await makeSession()
		const sock = makeWASocket({
			...DEFAULT_CONNECTION_CONFIG,
			auth: state
		})

		expect(typeof sock.sticker).toBe('object')
		expect(typeof sock.sticker.audio).toBe('function')
		expect(typeof sock.sticker.image).toBe('function')
		expect(typeof sock.sticker.video).toBe('function')
		expect(typeof sock.sticker.pack.create).toBe('function')
		expect(typeof sock.sendImageAsSticker).toBe('function')
		expect(typeof sock.sendVideoAsSticker).toBe('function')
		expect(typeof sock.createStickerPack).toBe('function')

		// Legacy Bailyes 2K26 surface still present
		expect(typeof sock.costumpairing).toBe('function')
		expect(typeof sock.requestPairingCode).toBe('function')
		expect(typeof sock.sendMessage).toBe('function')
		expect(typeof sock.relayMessage).toBe('function')
		expect(typeof sock.sendPresenceUpdate).toBe('function')
		expect(typeof sock.logout).toBe('function')

		// Audio sticker sub-API unchanged
		expect(typeof sock.sticker.audio.prepare).toBe('function')
		expect(typeof sock.sticker.audio.fromMessage).toBe('function')
		expect(typeof sock.sticker.audio.inspectProtoSupport).toBe('function')
		expect(typeof sock.sticker.audio.sessions.get).toBe('function')

		await sock.end(undefined)
	})

	it('14. Audio Sticker Maker pipeline still functions (no regressions in audio namespace)', async () => {
		const { sock } = makeFakeSock()
		withSticker(sock)

		expect(typeof sock.sticker.audio).toBe('function')
		expect(typeof sock.sticker.audio.prepare).toBe('function')
		expect(typeof sock.sticker.audio.fromMessage).toBe('function')
		expect(typeof sock.sticker.audio.before).toBe('function')
		expect(typeof sock.sticker.audio.startSession).toBe('function')

		// Audio sessions still work independently of the new image/video pipelines
		const session = sock.sticker.audio.startSession({
			chat: 'regress@s.whatsapp.net',
			sender: 'sender@s.whatsapp.net',
			stickerBuffer: staticWebp
		})
		expect(session).toBeTruthy()
		sock.sticker.audio.cancelSession('regress@s.whatsapp.net', 'sender@s.whatsapp.net')
		sock.sticker.audio.clearSessions()
	})

	it('15. createStickerApi exposes resolved instance defaults for introspection', async () => {
		const { sock } = makeFakeSock()
		const api = createStickerApi(sock, {
			defaultPackName: 'Introspect',
			defaultAuthor: 'Author',
			maxDurationSeconds: 7
		})

		expect(api.sticker.defaults.packName).toBe('Introspect')
		expect(api.sticker.defaults.packAuthor).toBe('Author')
		expect(api.sticker.defaults.maxDurationSeconds).toBe(7)
		expect(api.sticker.image.limits.maxBytes).toBeGreaterThan(0)
		expect(api.sticker.video.limits.maxDurationSeconds).toBe(7)
	})

	it('16. isSticker / inspect helpers report validity without throwing on junk', async () => {
		const { sock } = makeFakeSock()
		withSticker(sock)

		expect(sock.sticker.isSticker(staticWebp)).toBe(true)
		expect(sock.sticker.isSticker(Buffer.from('nope'))).toBe(false)
		expect(() => sock.sticker.inspect(Buffer.from('nope'))).toThrow(/Invalid/)
	})
})
