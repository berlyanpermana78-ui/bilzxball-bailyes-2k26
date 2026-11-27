import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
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
const { proto } = await import('../../../WAProto/index.js')
const { makeSession } = await import('../TestUtils/session')

const {
	BAILEYS_CANDIDATES,
	addStickerExif,
	buildAudioMessageFromBuffer,
	buildExifPayload,
	clearBaileysResolutionCache,
	convertToOggOpus,
	createAudioStickerApi,
	createAudioStickerSessionManager,
	detectMediaInfo,
	downloadMediaBuffer,
	extractQuotedNode,
	extractStickerExif,
	generateWaveform,
	imageBufferToWebp,
	injectExifRiffFallback,
	inspectAudioStickerProtoSupport,
	isWebpAnimated,
	isWebpBuffer,
	resolveBaileysPackage,
	sendAudioStickerPayload,
	unwrapMessageContainer,
	validateBaileysExports,
	videoBufferToAnimatedWebp,
	withAudioSticker
} = await import('../../sticker/audio/index.js')

/**
 * Builds a minimal valid animated WebP container (`VP8X` + `ANIM` + `ANMF`) for unit tests.
 *
 * @param {number} [extraPaddingBytes]
 * @returns {Buffer}
 */
function makeSyntheticAnimatedWebp(extraPaddingBytes = 0) {
	const vp8xPayload = Buffer.alloc(10, 0)
	vp8xPayload[0] = 0x02 // animation flag bit
	vp8xPayload.writeUIntLE(511, 4, 3)
	vp8xPayload.writeUIntLE(511, 7, 3)

	const animPayload = Buffer.alloc(6, 0)
	const anmfPayload = Buffer.alloc(16 + extraPaddingBytes, 0x2a)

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
		makeChunk('ANIM', animPayload),
		makeChunk('ANMF', anmfPayload)
	])
	const riff = Buffer.alloc(8)
	riff.write('RIFF', 0, 4, 'ascii')
	riff.writeUInt32LE(body.length + 4, 4)
	return Buffer.concat([riff, body])
}

/**
 * Builds a synthetic OGG Opus header buffer (`OggS`, >= 100 bytes).
 *
 * @returns {Buffer}
 */
function makeSyntheticOggBuffer() {
	return Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(160, 0x25)])
}

describe('Audio Sticker Maker Integration Suite (14 Scenarios)', () => {
	/** @type {Buffer} */
	let samplePngBuffer
	/** @type {Buffer} */
	let sampleStaticWebpBuffer

	beforeAll(async () => {
		samplePngBuffer = await sharp({
			create: {
				width: 320,
				height: 180,
				channels: 4,
				background: { r: 30, g: 144, b: 255, alpha: 1 }
			}
		})
			.png()
			.toBuffer()

		sampleStaticWebpBuffer = await sharp(samplePngBuffer)
			.resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
			.webp({ quality: 80 })
			.toBuffer()
	})

	beforeEach(() => {
		mockWsSend.mockClear()
		clearBaileysResolutionCache()
	})

	describe('1. Image conversion (imageBufferToWebp)', () => {
		it('converts static PNG buffer to a 512x512 transparent-padded WebP using sharp', async () => {
			const webp = await imageBufferToWebp(samplePngBuffer)

			expect(isWebpBuffer(webp)).toBe(true)
			expect(isWebpAnimated(webp)).toBe(false)

			const meta = await sharp(webp).metadata()
			expect(meta.format).toBe('webp')
			expect(meta.width).toBe(512)
			expect(meta.height).toBe(512)
		})

		it('preserves already-animated WebP buffers without stripping animation frames', async () => {
			const animatedInput = makeSyntheticAnimatedWebp()
			const output = await imageBufferToWebp(animatedInput)

			expect(isWebpBuffer(output)).toBe(true)
			expect(isWebpAnimated(output)).toBe(true)
			expect(output.equals(animatedInput)).toBe(true)
		})

		it('falls back to ffmpeg execFile with safe argument arrays when sharp is unavailable and cleans temp files', async () => {
			/** @type {string[]} */
			const seenPaths = []
			const mockExecFile = jest.fn((binary, args, _opts, cb) => {
				expect(binary).toBe('ffmpeg')
				expect(Array.isArray(args)).toBe(true)
				const inputPath = args[args.indexOf('-i') + 1]
				const outputPath = args[args.length - 1]
				seenPaths.push(inputPath, outputPath)
				fs.writeFile(outputPath, sampleStaticWebpBuffer).then(
					() => cb(null, '', ''),
					err => cb(err, '', '')
				)
			})

			const out = await imageBufferToWebp(samplePngBuffer, {
				sharpLoader: async () => {
					throw new Error('Cannot find package sharp')
				},
				execFileFn: /** @type {any} */ (mockExecFile)
			})

			expect(mockExecFile).toHaveBeenCalledTimes(1)
			expect(isWebpBuffer(out)).toBe(true)
			for (const p of seenPaths) {
				await expect(fs.access(p)).rejects.toThrow()
			}
		})
	})

	describe('2. Video conversion (videoBufferToAnimatedWebp)', () => {
		it('iterates compression profiles until output fits <= 880 KiB, enforces <= 25s, and cleans temp files', async () => {
			const fakeMp4 = Buffer.alloc(1024, 0x55)
			const oversizedAnimatedWebp = makeSyntheticAnimatedWebp(900 * 1024)
			const compactAnimatedWebp = makeSyntheticAnimatedWebp(1024)
			/** @type {string[]} */
			const tempArtifacts = []
			let ffmpegAttempt = 0

			const mockExecFile = jest.fn((binary, args, _opts, cb) => {
				if (binary === 'ffprobe') {
					cb(null, '6.4\n', '')
					return
				}

				expect(binary).toBe('ffmpeg')
				expect(args).toContain('libwebp')
				const inFile = args[args.indexOf('-i') + 1]
				const outFile = args[args.length - 1]
				tempArtifacts.push(inFile, outFile)

				ffmpegAttempt += 1
				const payload = ffmpegAttempt === 1 ? oversizedAnimatedWebp : compactAnimatedWebp
				fs.writeFile(outFile, payload).then(
					() => cb(null, '', ''),
					err => cb(err, '', '')
				)
			})

			const result = await videoBufferToAnimatedWebp(fakeMp4, {
				execFileFn: /** @type {any} */ (mockExecFile)
			})

			expect(ffmpegAttempt).toBe(2)
			expect(isWebpBuffer(result)).toBe(true)
			expect(isWebpAnimated(result)).toBe(true)
			expect(result.length).toBeLessThanOrEqual(880 * 1024)

			for (const p of tempArtifacts) {
				await expect(fs.access(p)).rejects.toThrow()
			}
		})

		it('rejects videos exceeding 25 seconds before encoding and cleans temp files', async () => {
			const fakeMp4 = Buffer.alloc(512, 0x33)
			const mockExecFile = jest.fn((binary, _args, _opts, cb) => {
				if (binary === 'ffprobe') {
					cb(null, '31.2\n', '')
					return
				}

				cb(new Error('ffmpeg should not have been called'), '', '')
			})

			await expect(
				videoBufferToAnimatedWebp(fakeMp4, {
					execFileFn: /** @type {any} */ (mockExecFile)
				})
			).rejects.toThrow(/exceeds maximum allowed duration/i)

			expect(mockExecFile).toHaveBeenCalledTimes(1)
		})
	})

	describe('3. Audio conversion (convertToOggOpus & buildAudioMessageFromBuffer)', () => {
		it('converts input audio to 48kHz mono libopus OGG, parses duration, and prepares PTT audioMessage', async () => {
			const fakeMp3 = Buffer.alloc(600, 0x77)
			const mockExecFile = jest.fn((binary, args, _opts, cb) => {
				if (binary === 'ffprobe') {
					cb(null, '8.2\n', '')
					return
				}

				expect(binary).toBe('ffmpeg')
				expect(args).toEqual(expect.arrayContaining(['-c:a', 'libopus', '-ar', '48000', '-ac', '1', '-vn']))
				const outPath = args[args.length - 1]
				fs.writeFile(outPath, makeSyntheticOggBuffer()).then(
					() => cb(null, '', 'size=      12kB time=00:00:08.20 bitrate=  12.0kbits/s speed=10.0x'),
					err => cb(err, '', '')
				)
			})

			const converted = await convertToOggOpus(fakeMp3, 'mp3', {
				execFileFn: /** @type {any} */ (mockExecFile)
			})
			expect(converted.realSeconds).toBeCloseTo(8.2, 1)
			expect(converted.oggBuffer.subarray(0, 4).toString('ascii')).toBe('OggS')

			const prepareWAMessageMedia = jest.fn(async () => ({
				audioMessage: {
					url: 'https://mmg.whatsapp.net/d/f/mock-audio.enc',
					directPath: '/v/t62.7114-24/mock-audio'
				}
			}))

			const prepared = await buildAudioMessageFromBuffer({ waUploadToServer: jest.fn() }, fakeMp3, 'mp3', {
				execFileFn: /** @type {any} */ (mockExecFile),
				baileys: {
					pkg: '@bilzxball/bailyes-2k26',
					prepareWAMessageMedia,
					proto,
					downloadMediaMessage: jest.fn(),
					downloadContentFromMessage: jest.fn()
				}
			})

			expect(prepared.seconds).toBe(8)
			expect(prepared.waveform).toHaveLength(64)
			expect(prepared.audioMessage).toMatchObject({
				ptt: true,
				seconds: 8,
				mimetype: 'audio/ogg; codecs=opus'
			})
		})

		it('rejects audio longer than 25 seconds', async () => {
			const mockExecFile = jest.fn((binary, args, _opts, cb) => {
				if (binary === 'ffprobe') {
					cb(null, '42.0\n', '')
					return
				}

				const outPath = args[args.length - 1]
				fs.writeFile(outPath, makeSyntheticOggBuffer()).then(
					() => cb(null, '', 'time=00:00:42.00'),
					err => cb(err, '', '')
				)
			})

			await expect(
				convertToOggOpus(Buffer.alloc(256, 1), 'mp3', {
					execFileFn: /** @type {any} */ (mockExecFile)
				})
			).rejects.toThrow(/exceeds maximum allowed duration/i)
		})
	})

	describe('4. EXIF metadata (addStickerExif & injectExifRiffFallback)', () => {
		it('embeds packname and author via real node-webpmux and reads them back intact', async () => {
			const tagged = await addStickerExif(sampleStaticWebpBuffer, 'Bailyes Pack', '@bilzxdev2k26')
			expect(isWebpBuffer(tagged)).toBe(true)

			const metadata = extractStickerExif(tagged)
			expect(metadata).toMatchObject({
				'sticker-pack-name': 'Bailyes Pack',
				'sticker-pack-publisher': '@bilzxdev2k26'
			})
		})

		it('preserves animated WebP VP8X/ANIM/ANMF chunks when using RIFF EXIF fallback', async () => {
			const animated = makeSyntheticAnimatedWebp(64)
			const fallbackTagged = await addStickerExif(animated, 'Anim Pack', 'Author X', {
				webpMuxLoader: async () => {
					throw new Error('node-webpmux unavailable')
				}
			})

			expect(isWebpBuffer(fallbackTagged)).toBe(true)
			expect(isWebpAnimated(fallbackTagged)).toBe(true)

			const exifPayload = buildExifPayload('Direct Pack', 'Direct Author')
			const directTagged = injectExifRiffFallback(animated, exifPayload)
			expect(isWebpAnimated(directTagged)).toBe(true)
			expect(extractStickerExif(directTagged)).toMatchObject({
				'sticker-pack-name': 'Direct Pack',
				'sticker-pack-publisher': 'Direct Author'
			})
		})
	})

	describe('5. Waveform generation (generateWaveform)', () => {
		it('produces a deterministic 64-byte Buffer (0..100 scale) for audio buffers and empty/null seeds', () => {
			const waveform = generateWaveform(makeSyntheticOggBuffer(), 64)
			expect(Buffer.isBuffer(waveform)).toBe(true)
			expect(waveform.length).toBe(64)
			expect([...waveform].every(v => v >= 0 && v <= 100)).toBe(true)

			const waveformRepeat = generateWaveform(makeSyntheticOggBuffer(), 64)
			expect(waveform.equals(waveformRepeat)).toBe(true)

			const fallbackWaveform = generateWaveform(null, 64)
			expect(Buffer.isBuffer(fallbackWaveform)).toBe(true)
			expect(fallbackWaveform.length).toBe(64)
			expect([...fallbackWaveform].every(v => v >= 0 && v <= 100)).toBe(true)
		})
	})

	describe('6. Media detection & download (unwrapMessageContainer, detectMediaInfo, downloadMediaBuffer)', () => {
		it('unwraps ephemeral/viewOnce containers, resolves quoted media, and streams content via fallback strategies', async () => {
			const wrappedMessage = {
				key: { remoteJid: '628111111111@s.whatsapp.net', id: 'MSG-1' },
				message: {
					ephemeralMessage: {
						message: {
							extendedTextMessage: {
								text: '.stikeraudio MyPack|MyAuthor',
								contextInfo: {
									stanzaId: 'QUOTED-1',
									participant: '628222222222@s.whatsapp.net',
									quotedMessage: {
										viewOnceMessageV2: {
											message: {
												imageMessage: {
													mimetype: 'image/png',
													url: 'https://mmg.whatsapp.net/v/mock-img',
													mediaKey: Buffer.alloc(32, 7),
													fileLength: samplePngBuffer.length
												}
											}
										}
									}
								}
							}
						}
					}
				}
			}

			const unwrapped = unwrapMessageContainer(wrappedMessage.message)
			expect(unwrapped?.extendedTextMessage?.text).toBe('.stikeraudio MyPack|MyAuthor')

			const quotedNode = extractQuotedNode(wrappedMessage)
			expect(quotedNode).not.toBeNull()

			const detected = detectMediaInfo(quotedNode)
			expect(detected.kind).toBe('image')
			expect(detected.dlType).toBe('image')

			const mockBaileysStream = {
				pkg: '@whiskeysockets/baileys',
				proto,
				prepareWAMessageMedia: jest.fn(),
				downloadMediaMessage: jest.fn(),
				downloadContentFromMessage: jest.fn(async () => {
					const stream = new PassThrough()
					process.nextTick(() => {
						stream.write(samplePngBuffer.subarray(0, 64))
						stream.end(samplePngBuffer.subarray(64))
					})
					return stream
				})
			}

			const downloaded = await downloadMediaBuffer(
				quotedNode,
				detected,
				{},
				{ baileys: /** @type {any} */ (mockBaileysStream) }
			)

			expect(mockBaileysStream.downloadContentFromMessage).toHaveBeenCalledWith(detected.mediaObj, 'image')
			expect(mockBaileysStream.downloadMediaMessage).not.toHaveBeenCalled()
			expect(downloaded.equals(samplePngBuffer)).toBe(true)

			// Also verify fallback to downloadMediaMessage when downloadContentFromMessage fails
			const mockBaileysFallback = {
				pkg: '@whiskeysockets/baileys',
				proto,
				prepareWAMessageMedia: jest.fn(),
				downloadContentFromMessage: jest.fn(async () => {
					throw new Error('stream CDN error')
				}),
				downloadMediaMessage: jest.fn(async () => samplePngBuffer)
			}

			const fallbackDownloaded = await downloadMediaBuffer(
				quotedNode,
				detected,
				{},
				{ baileys: /** @type {any} */ (mockBaileysFallback) }
			)
			expect(mockBaileysFallback.downloadContentFromMessage).toHaveBeenCalledTimes(1)
			expect(mockBaileysFallback.downloadMediaMessage).toHaveBeenCalledTimes(1)
			expect(fallbackDownloaded.equals(samplePngBuffer)).toBe(true)

			// Verify 413 size enforcement
			await expect(
				downloadMediaBuffer(quotedNode, detected, {}, { baileys: /** @type {any} */ (mockBaileysStream), maxBytes: 32 })
			).rejects.toThrow(/exceeds maximum allowed download limit/i)
		})
	})

	describe('7. Session timeout', () => {
		beforeEach(() => {
			jest.useFakeTimers()
		})

		afterEach(() => {
			jest.useRealTimers()
		})

		it('expires pending sticker sessions after 60s, invokes onExpire, and leaves zero active sessions', async () => {
			const expiredKeys = /** @type {string[]} */ ([])
			const manager = createAudioStickerSessionManager({
				sessionSeconds: 60
			})

			manager.start({
				chat: 'chat1@s.whatsapp.net',
				sender: 'user1@s.whatsapp.net',
				stickerBuffer: sampleStaticWebpBuffer,
				isAnimated: false,
				packname: 'Pack',
				author: 'Author',
				onExpire: snapshot => {
					expiredKeys.push(snapshot.key)
				}
			})

			expect(manager.size()).toBe(1)

			await jest.advanceTimersByTimeAsync(60_001)

			expect(manager.size()).toBe(0)
			expect(expiredKeys).toEqual(['chat1@s.whatsapp.net:user1@s.whatsapp.net'])
		})
	})

	describe('8. Session cancellation & double-processing lock', () => {
		it('cancels active interactive session via "batal" message in before() and prevents concurrent double-processing', async () => {
			const sendMessage = jest.fn(async (_jid, content) => ({
				key: { remoteJid: '1203630@g.us', id: 'SENT-' + Math.random() },
				message: content
			}))

			const api = createAudioStickerApi({
				sendMessage,
				ev: new EventEmitter()
			})

			const step1Msg = {
				key: {
					remoteJid: '1203630@g.us',
					participant: '62812345@s.whatsapp.net',
					id: 'STEP1'
				},
				message: {
					imageMessage: {
						mimetype: 'image/png',
						url: 'https://mmg.whatsapp.net/v/step1'
					}
				}
			}

			const step1Res = await api.fromMessage(step1Msg, {
				text: 'MyPack|MyAuthor',
				runtimeOptions: {
					baileys: {
						pkg: '@bilzxball/bailyes-2k26',
						proto,
						prepareWAMessageMedia: jest.fn(),
						downloadMediaMessage: jest.fn(async () => samplePngBuffer),
						downloadContentFromMessage: jest.fn()
					}
				}
			})

			expect(step1Res.status).toBe('session-started')
			expect(api.sessions.size()).toBe(1)

			// Verify double-processing lock works cleanly on the active session
			expect(api.sessions.tryBeginProcessing('1203630@g.us', '62812345@s.whatsapp.net')).not.toBeNull()
			expect(api.sessions.tryBeginProcessing('1203630@g.us', '62812345@s.whatsapp.net')).toBeNull()
			api.sessions.finishProcessing('1203630@g.us', '62812345@s.whatsapp.net')

			// Cancel via user sending "batal"
			const cancelMsg = {
				key: {
					remoteJid: '1203630@g.us',
					participant: '62812345@s.whatsapp.net',
					id: 'CANCEL1'
				},
				message: {
					conversation: 'batal'
				}
			}

			const handled = await api.before(cancelMsg)
			expect(handled).toBe(true)
			expect(api.sessions.size()).toBe(0)
			expect(sendMessage).toHaveBeenLastCalledWith(
				'1203630@g.us',
				expect.objectContaining({ text: expect.stringMatching(/dibatalkan/i) }),
				expect.anything()
			)
		})
	})

	describe('9. Native audio sticker protobuf compatibility (inspectAudioStickerProtoSupport)', () => {
		it('confirms official WAProto lacks field 134 (tag 1074) without monkeypatching global proto encoders', () => {
			const originalMessageEncode = proto.Message.encode
			const originalStickerEncode = proto.Message.StickerMessage.encode

			const report = inspectAudioStickerProtoSupport(proto)

			expect(report.supported).toBe(false)
			expect(report.hasMessage).toBe(true)
			expect(report.hasStickerMessage).toBe(true)
			expect(report.hasAudioMessage).toBe(true)
			expect(report.hasFutureProofMessage).toBe(true)
			expect(report.hasNativeAudioStickerField).toBe(false)
			expect(report.hasStickerAudioField).toBe(false)
			expect(report.field134WireTag1074Verified).toBe(false)

			// Verify global WAProto encoders are 100% untouched
			expect(proto.Message.encode).toBe(originalMessageEncode)
			expect(proto.Message.StickerMessage.encode).toBe(originalStickerEncode)
		})

		it('detects and relays native audioStickerMessage when a custom proto schema natively supports wire tag 1074', async () => {
			function CustomStickerMessage() {}

			CustomStickerMessage.prototype = { audioMessage: null }
			CustomStickerMessage.encode = () => ({ finish: () => Buffer.from([0x0a, 0x02, 0x08, 0x01]) })

			function CustomAudioMessage() {}

			CustomAudioMessage.encode = () => ({ finish: () => Buffer.from([0x08, 0x01]) })

			function CustomFutureProofMessage() {}

			CustomFutureProofMessage.encode = () => ({ finish: () => Buffer.from([0x0a, 0x00]) })

			function CustomMessage() {}

			CustomMessage.prototype = { audioStickerMessage: null }
			CustomMessage.StickerMessage = CustomStickerMessage
			CustomMessage.AudioMessage = CustomAudioMessage
			CustomMessage.FutureProofMessage = CustomFutureProofMessage
			CustomMessage.encode = (/** @type {any} */ msg) => ({
				finish: () =>
					msg?.audioStickerMessage ? Uint8Array.from([0xb2, 0x08, 0x04, 0x0a, 0x02, 0x08, 0x01]) : Uint8Array.from([])
			})

			const customProto = { Message: CustomMessage }
			const support = inspectAudioStickerProtoSupport(customProto)
			expect(support.supported).toBe(true)
			expect(support.field134WireTag1074Verified).toBe(true)

			const relayMessage = jest.fn(async () => 'NATIVE-STANZA-ID-1')
			const sendMessage = jest.fn()

			const delivery = await sendAudioStickerPayload(
				{
					relayMessage,
					sendMessage,
					waUploadToServer: jest.fn()
				},
				'6281234567890@s.whatsapp.net',
				{
					stickerBuffer: sampleStaticWebpBuffer,
					isAnimated: false,
					oggBuffer: makeSyntheticOggBuffer(),
					seconds: 5,
					waveform: Buffer.alloc(64, 40)
				},
				{
					baileys: {
						pkg: 'custom-fork',
						proto: customProto,
						prepareWAMessageMedia: jest.fn(async content =>
							content.sticker
								? { stickerMessage: { url: 'https://mmg.whatsapp.net/s' } }
								: { audioMessage: { url: 'https://mmg.whatsapp.net/a' } }
						),
						downloadMediaMessage: jest.fn(),
						downloadContentFromMessage: jest.fn()
					}
				}
			)

			expect(delivery.mode).toBe('native')
			expect(delivery.nativeSupported).toBe(true)
			expect(delivery.stickerResult).toBe('NATIVE-STANZA-ID-1')
			expect(delivery.audioResult).toBeNull()
			expect(relayMessage).toHaveBeenCalledTimes(1)
			expect(sendMessage).not.toHaveBeenCalled()
		})
	})

	describe('10. Transparent fallback delivery', () => {
		it('delivers WebP sticker + quoted PTT OGG Opus voice note via sendMessage and reports fallback-separate-messages honestly', async () => {
			const sendMessage = jest
				.fn()
				.mockResolvedValueOnce({
					key: { remoteJid: '6281234567890@s.whatsapp.net', id: 'STICKER-MSG-ID', fromMe: true }
				})
				.mockResolvedValueOnce({
					key: { remoteJid: '6281234567890@s.whatsapp.net', id: 'AUDIO-MSG-ID', fromMe: true }
				})

			const mockSock = withAudioSticker({
				sendMessage,
				relayMessage: jest.fn(),
				waUploadToServer: jest.fn(),
				ev: new EventEmitter()
			})

			const mockExecFile = jest.fn((binary, args, _opts, cb) => {
				if (binary === 'ffprobe') {
					cb(null, '4.0\n', '')
					return
				}

				const outPath = args[args.length - 1]
				fs.writeFile(outPath, makeSyntheticOggBuffer()).then(
					() => cb(null, '', 'time=00:00:04.00'),
					err => cb(err, '', '')
				)
			})

			const result = await mockSock.sticker.audio(
				'6281234567890@s.whatsapp.net',
				{
					image: samplePngBuffer,
					audio: Buffer.alloc(512, 0x44),
					packname: 'Fallback Pack',
					author: '@bilzxdev2k26'
				},
				{
					execFileFn: /** @type {any} */ (mockExecFile)
				}
			)

			expect(result.mode).toBe('fallback-separate-messages')
			expect(result.nativeSupported).toBe(false)
			expect(result.fallbackReason).toMatch(/WAProto schema does not define/i)
			expect(sendMessage).toHaveBeenCalledTimes(2)

			const [firstCall, secondCall] = sendMessage.mock.calls
			expect(firstCall[0]).toBe('6281234567890@s.whatsapp.net')
			expect(isWebpBuffer(firstCall[1].sticker)).toBe(true)
			expect(extractStickerExif(firstCall[1].sticker)).toMatchObject({
				'sticker-pack-name': 'Fallback Pack',
				'sticker-pack-publisher': '@bilzxdev2k26'
			})

			expect(secondCall[0]).toBe('6281234567890@s.whatsapp.net')
			expect(secondCall[1]).toMatchObject({
				mimetype: 'audio/ogg; codecs=opus',
				ptt: true,
				seconds: 4
			})
			expect(secondCall[1].waveform).toHaveLength(64)
			expect(secondCall[2]).toEqual({
				quoted: {
					key: { remoteJid: '6281234567890@s.whatsapp.net', id: 'STICKER-MSG-ID', fromMe: true }
				}
			})
		})
	})

	describe('11. Dependency unavailable & dynamic Baileys candidate loader', () => {
		it('tries BAILEYS_CANDIDATES in exact priority order, caches valid module, and throws clear error when none match', async () => {
			expect(BAILEYS_CANDIDATES).toEqual([
				'@whiskeysockets/baileys',
				'baileys',
				'@itsliaaa/baileys',
				'ourin-baileys',
				'baileys-mbuilder'
			])

			/** @type {string[]} */
			const tried = []
			const fakeValidModule = {
				prepareWAMessageMedia: jest.fn(),
				proto,
				downloadMediaMessage: jest.fn(),
				downloadContentFromMessage: jest.fn()
			}

			const resolved = await resolveBaileysPackage({
				useCache: true,
				allowFallback: false,
				importer: async spec => {
					tried.push(spec)
					if (spec === 'ourin-baileys') {
						return fakeValidModule
					}

					throw new Error(`Cannot find package '${spec}'`)
				}
			})

			expect(tried).toEqual(['@whiskeysockets/baileys', 'baileys', '@itsliaaa/baileys', 'ourin-baileys'])
			expect(resolved.pkg).toBe('ourin-baileys')
			expect(validateBaileysExports(resolved).valid).toBe(true)

			// Verify result is cached on subsequent call
			const cached = await resolveBaileysPackage()
			expect(cached.pkg).toBe('ourin-baileys')

			clearBaileysResolutionCache()

			// Verify informative error when all candidates fail and fallback is disabled
			await expect(
				resolveBaileysPackage({
					useCache: false,
					allowFallback: false,
					importer: async spec => {
						throw new Error(`Module not found: ${spec}`)
					}
				})
			).rejects.toThrow(/No compatible Baileys package found/i)
		})

		it('surfaces clear 503 dependency errors when sharp and ffmpeg binaries are unavailable', async () => {
			const enoentExec = jest.fn((binary, _args, _opts, cb) => {
				const err = /** @type {any} */ (new Error(`spawn ${binary} ENOENT`))
				err.code = 'ENOENT'
				cb(err, '', '')
			})

			await expect(
				imageBufferToWebp(samplePngBuffer, {
					sharpLoader: async () => {
						throw new Error('sharp missing')
					},
					execFileFn: /** @type {any} */ (enoentExec)
				})
			).rejects.toThrow(/neither "sharp" package nor "ffmpeg" binary is available/i)

			await expect(
				convertToOggOpus(Buffer.alloc(128, 1), 'mp3', {
					execFileFn: /** @type {any} */ (enoentExec)
				})
			).rejects.toThrow(/Required external dependency "ffmpeg" is not installed/i)
		})
	})

	describe('12. Package import (source & compiled lib/index.js)', () => {
		it('imports cleanly from both src/index.ts and compiled lib/index.js in Node ESM', async () => {
			expect(typeof packageRoot.default).toBe('function')
			expect(typeof packageRoot.makeWASocket).toBe('function')
			expect(typeof packageRoot.withAudioSticker).toBe('function')

			const libEntryPath = path.resolve(process.cwd(), 'lib/index.js')
			const builtStat = await fs.stat(libEntryPath)
			expect(builtStat.isFile()).toBe(true)

			const { execFile: nodeExecFile } = await import('node:child_process')
			const stdout = await new Promise((resolve, reject) => {
				nodeExecFile(
					process.execPath,
					[
						'--input-type=module',
						'-e',
						`import * as pkg from ${JSON.stringify(libEntryPath)}; console.log(JSON.stringify({ hasDefault: typeof pkg.default === 'function', hasWithAudioSticker: typeof pkg.withAudioSticker === 'function', candidates: pkg.BAILEYS_CANDIDATES }));`
					],
					{ timeout: 15_000 },
					(err, out, errOut) => {
						if (err) {
							reject(new Error(errOut || err.message))
							return
						}

						resolve(out.trim())
					}
				)
			})

			const parsed = JSON.parse(stdout)
			expect(parsed).toEqual({
				hasDefault: true,
				hasWithAudioSticker: true,
				candidates: BAILEYS_CANDIDATES
			})
		})
	})

	describe('13. API export surface', () => {
		it('exposes complete sock.sticker.audio API and top-level helper exports', async () => {
			const requiredExports = [
				'BAILEYS_CANDIDATES',
				'resolveBaileysPackage',
				'addStickerExif',
				'extractStickerExif',
				'imageBufferToWebp',
				'videoBufferToAnimatedWebp',
				'convertToOggOpus',
				'generateWaveform',
				'inspectAudioStickerProtoSupport',
				'sendAudioStickerPayload',
				'createAudioStickerSessionManager',
				'createAudioStickerApi',
				'withAudioSticker'
			]

			for (const key of requiredExports) {
				expect(packageRoot).toHaveProperty(key)
			}

			const { state } = await makeSession()
			const sock = makeWASocket({
				...DEFAULT_CONNECTION_CONFIG,
				auth: state
			})

			expect(typeof sock.sticker).toBe('object')
			expect(typeof sock.sticker.audio).toBe('function')
			expect(typeof sock.sticker.audio.prepare).toBe('function')
			expect(typeof sock.sticker.audio.fromMessage).toBe('function')
			expect(typeof sock.sticker.audio.before).toBe('function')
			expect(typeof sock.sticker.audio.inspectProtoSupport).toBe('function')
			expect(typeof sock.sticker.audio.sessions.get).toBe('function')
			expect(typeof sock.sticker.audio.sessions.cancel).toBe('function')
			expect(typeof sock.sticker.audio.sessions.clearAll).toBe('function')

			await sock.end(undefined)
		})
	})

	describe('14. Regression of existing Bailyes 2K26 features', () => {
		it('preserves sock.costumpairing, requestPairingCode, sendMessage, WAProto encoding, and socket teardown cleanup', async () => {
			const { state } = await makeSession()
			const sock = makeWASocket({
				...DEFAULT_CONNECTION_CONFIG,
				auth: state
			})

			expect(typeof sock.costumpairing).toBe('function')
			expect(typeof sock.requestPairingCode).toBe('function')
			expect(typeof sock.sendMessage).toBe('function')
			expect(typeof sock.relayMessage).toBe('function')

			// Seed an interactive session to verify sock.end() cleans up timers/memory
			sock.sticker.audio.sessions.start({
				chat: 'reg-chat@s.whatsapp.net',
				sender: 'reg-user@s.whatsapp.net',
				stickerBuffer: sampleStaticWebpBuffer,
				isAnimated: false,
				packname: 'Pack',
				author: 'Author'
			})
			expect(sock.sticker.audio.sessions.size()).toBe(1)

			// Verify costumpairing still generates official 8-char Crockford code
			const pairing = await sock.costumpairing('6281234567890', 'AUDIO-BOT-01')
			expect(pairing).toMatchObject({
				alias: 'AUDIO-BOT-01',
				phoneNumber: '6281234567890'
			})
			expect(pairing.code).toMatch(/^[123456789ABCDEFGHJKLMNPQRSTVWXYZ]{8}$/)

			// Verify standard WAProto Message encode/decode is completely unaffected
			const encodedText = proto.Message.encode({
				conversation: 'regression check'
			}).finish()
			const decodedText = proto.Message.decode(encodedText)
			expect(decodedText.conversation).toBe('regression check')

			// Verify sock.end() clears pending audio sticker sessions and closes cleanly
			await sock.end(undefined)
			expect(sock.sticker.audio.sessions.size()).toBe(0)

			// Verify no leftover sa_* temp files remain in os.tmpdir()
			const tmpEntries = await fs.readdir(os.tmpdir())
			const leakedFiles = tmpEntries.filter(name => /^sa_(img|vid|ptt|probe)_/.test(name))
			expect(leakedFiles).toEqual([])
		})
	})
})
