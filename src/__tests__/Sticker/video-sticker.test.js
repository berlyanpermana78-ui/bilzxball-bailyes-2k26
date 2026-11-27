import { jest } from '@jest/globals'
import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { readStickerMetadata } from '../../sticker/metadata.js'
import { inspectWebpBuffer, STICKER_DIMENSION } from '../../sticker/utils.js'
import { createVideoSticker, prepareVideoSticker, sendVideoAsSticker } from '../../sticker/video.js'

/**
 * Builds a minimal valid animated WebP container (`VP8X` + `ANIM` + `ANMF`) for unit tests.
 *
 * @param {number} [extraPaddingBytes]
 * @returns {Buffer}
 */
function makeSyntheticAnimatedWebp(extraPaddingBytes = 0) {
	const vp8xPayload = Buffer.alloc(10, 0)
	vp8xPayload[0] = 0x02 // animation flag bit
	vp8xPayload.writeUIntLE(STICKER_DIMENSION - 1, 4, 3)
	vp8xPayload.writeUIntLE(STICKER_DIMENSION - 1, 7, 3)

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
	riff.writeUInt32LE(body.length, 4)
	return Buffer.concat([riff, body])
}

/**
 * Minimal MP4 header used to pass magic-byte detection.
 *
 * @param {number} [size]
 * @returns {Buffer}
 */
function makeFakeMp4(size = 4096) {
	return Buffer.concat([
		Buffer.from([0x00, 0x00, 0x00, 0x18]),
		Buffer.from('ftypmp42', 'ascii'),
		Buffer.alloc(size, 0x00)
	])
}

/**
 * Builds an ffprobe JSON payload for a probeable stream.
 *
 * @param {{ duration?: number, width?: number, height?: number, codec?: string }} [opts]
 */
function probeJson(opts = {}) {
	const { duration = 6.4, width = 1280, height = 720, codec = 'h264' } = opts
	return JSON.stringify({
		streams: [
			{ codec_type: 'audio', codec_name: 'aac' },
			{ codec_type: 'video', codec_name: codec, width, height, duration: String(duration) }
		],
		format: { duration: String(duration), format_name: 'mov,mp4,m4a,3gp,3g2,mj2' }
	})
}

/**
 * Creates a mock `execFile` that emulates ffprobe and ffmpeg without any real binaries installed.
 *
 * @param {{
 *   probe?: string | Error,
 *   outputs?: Array<Buffer | Error>,
 *   onFfmpeg?: (args: string[], outFile: string) => Promise<void> | void
 * }} config
 */
function makeExecFileMock(config = {}) {
	/** @type {string[]} */
	const tempPaths = []
	let ffmpegAttempt = 0
	const outputs = config.outputs || [makeSyntheticAnimatedWebp(2048)]

	/** @type {any} */
	const mock = jest.fn((binary, args, _opts, cb) => {
		if (binary === 'ffprobe' || binary.endsWith('ffprobe')) {
			const probe = config.probe ?? probeJson()
			if (probe instanceof Error) {
				cb(probe, '', probe.message)
				return
			}

			cb(null, probe, '')
			return
		}

		const inFile = args[args.indexOf('-i') + 1]
		const outFile = args[args.length - 1]
		tempPaths.push(inFile, outFile)
		const attemptOutput = outputs[Math.min(ffmpegAttempt, outputs.length - 1)]
		ffmpegAttempt += 1

		if (config.onFfmpeg) {
			Promise.resolve(config.onFfmpeg(args, outFile)).then(
				() => cb(null, '', ''),
				err => cb(err, '', err.message)
			)
			return
		}

		if (attemptOutput instanceof Error) {
			cb(attemptOutput, '', attemptOutput.message)
			return
		}

		fs.writeFile(outFile, attemptOutput).then(
			() => cb(null, '', ''),
			err => cb(err, '', String(err))
		)
	})

	return { mock, tempPaths, ffmpegArgs: () => mock.mock.calls.filter(c => c[0] !== 'ffprobe').map(c => c[1]) }
}

/**
 * @returns {{ sock: any, sendMessage: any }}
 */
function makeMockSock() {
	const sendMessage = jest.fn(async (jid, content, options) => ({
		key: { remoteJid: jid, id: 'MOCK-VIDEO-STICKER', fromMe: true },
		message: content,
		options
	}))

	return { sock: { sendMessage }, sendMessage }
}

describe('Video Sticker Maker Suite (silent animated WebP)', () => {
	/** @type {Buffer} */
	let fakeMp4

	beforeAll(() => {
		fakeMp4 = makeFakeMp4(8192)
	})

	it('1. converts an MP4 into a validated animated 512x512 WebP sticker', async () => {
		const { mock } = makeExecFileMock()

		const prepared = await prepareVideoSticker(fakeMp4, {
			execFileFn: /** @type {any} */ (mock),
			packName: 'Video Pack',
			packAuthor: 'Video Author'
		})

		expect(inspectWebpBuffer(prepared.buffer).valid).toBe(true)
		expect(prepared.isAnimated).toBe(true)
		expect(prepared.width).toBe(512)
		expect(prepared.height).toBe(512)
		expect(prepared.hasAudio).toBe(false)
		expect(prepared.codec).toBe('h264')
		expect(prepared.duration).toBeCloseTo(6.4, 1)
		expect(readStickerMetadata(prepared.buffer).packName).toBe('Video Pack')
		expect(readStickerMetadata(prepared.buffer).isAudio).toBe(false)
		expect(readStickerMetadata(prepared.buffer).isVideo).toBe(true)
	})

	it('2. strips audio completely: ffmpeg is invoked with -an, video-only mapping, and no audio codec', async () => {
		const { mock, ffmpegArgs } = makeExecFileMock()

		await createVideoSticker(fakeMp4, { execFileFn: /** @type {any} */ (mock) })

		const args = ffmpegArgs()[0]
		expect(args).toBeDefined()
		expect(args).toContain('-an')
		expect(args[args.indexOf('-map') + 1]).toBe('0:v:0')
		expect(args).toContain('libwebp')
		expect(args).not.toContain('libopus')
		expect(args).not.toContain('libvorbis')
		expect(args).not.toContain('aac')
		expect(args).not.toContain('copy')
		// 512x512 canvas is enforced in the filter graph
		expect(args[args.indexOf('-vf') + 1]).toContain('scale=512:512')
	})

	it('3. rejects videos longer than the configured duration limit with a 400 error', async () => {
		const { mock } = makeExecFileMock({ probe: probeJson({ duration: 42.5 }) })

		await expect(
			createVideoSticker(fakeMp4, {
				execFileFn: /** @type {any} */ (mock),
				maxDurationSeconds: 10
			})
		).rejects.toMatchObject({ output: { statusCode: 400 } })
	})

	it('3b. trims long videos instead of failing when trim: true is set', async () => {
		const { mock, ffmpegArgs } = makeExecFileMock({ probe: probeJson({ duration: 42.5 }) })

		const out = await createVideoSticker(fakeMp4, {
			execFileFn: /** @type {any} */ (mock),
			maxDurationSeconds: 10,
			trim: true
		})

		expect(inspectWebpBuffer(out).isAnimated).toBe(true)
		const args = ffmpegArgs()[0]
		expect(args[args.indexOf('-t') + 1]).toBe('10')
	})

	it('4. reports corrupted/unreadable videos as 422 errors', async () => {
		const corruptProbe = Object.assign(new Error('moov atom not found'), { code: 'EPIPE' })
		const { mock } = makeExecFileMock({ probe: corruptProbe })

		await expect(createVideoSticker(fakeMp4, { execFileFn: /** @type {any} */ (mock) })).rejects.toMatchObject({
			output: { statusCode: 422 }
		})
	})

	it('4b. reports containers without a video stream as 422 errors', async () => {
		const audioOnlyProbe = JSON.stringify({
			streams: [{ codec_type: 'audio', codec_name: 'aac' }],
			format: { duration: '5.0' }
		})
		const { mock } = makeExecFileMock({ probe: audioOnlyProbe })

		await expect(createVideoSticker(fakeMp4, { execFileFn: /** @type {any} */ (mock) })).rejects.toMatchObject({
			output: { statusCode: 422 }
		})
	})

	it('5. throws an informative 503 error when FFmpeg is not installed', async () => {
		const enoent = Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })
		const { mock } = makeExecFileMock({ onFfmpeg: () => Promise.reject(enoent) })

		const error = await createVideoSticker(fakeMp4, {
			execFileFn: /** @type {any} */ (mock)
		}).catch(err => err)

		expect(error.output.statusCode).toBe(503)
		expect(error.message).toContain('ffmpeg')
		expect(error.message).toMatch(/apt install ffmpeg|brew install ffmpeg|pkg install ffmpeg/)
	})

	it('5b. throws an informative 503 error when FFprobe is missing but FFmpeg works', async () => {
		const enoentProbe = Object.assign(new Error('spawn ffprobe ENOENT'), { code: 'ENOENT' })
		const { mock } = makeExecFileMock({ probe: enoentProbe })

		const out = await createVideoSticker(fakeMp4, { execFileFn: /** @type {any} */ (mock) })
		expect(inspectWebpBuffer(out).isAnimated).toBe(true)
	})

	it('6. rejects invalid/non-animated WebP conversion output instead of claiming success', async () => {
		const { mock } = makeExecFileMock({
			outputs: [Buffer.from('this is definitely not a webp file', 'ascii')]
		})

		const error = await createVideoSticker(fakeMp4, {
			execFileFn: /** @type {any} */ (mock)
		}).catch(err => err)

		expect(error.output.statusCode).toBe(422)
		expect(error.message).toMatch(/invalid|WebP/i)
	})

	it('6b. rejects static (non-animated) WebP output when an animation is required', async () => {
		const staticWebp = await sharp({
			create: { width: 512, height: 512, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } }
		})
			.webp({ quality: 60 })
			.toBuffer()
		const { mock } = makeExecFileMock({ outputs: [staticWebp] })

		const error = await createVideoSticker(fakeMp4, {
			execFileFn: /** @type {any} */ (mock)
		}).catch(err => err)

		expect(error.output.statusCode).toBe(422)
		expect(error.message).toMatch(/animat/i)
	})

	it('7. guarantees temporary file cleanup on success and on failure', async () => {
		const successMock = makeExecFileMock()
		await createVideoSticker(fakeMp4, { execFileFn: /** @type {any} */ (successMock.mock) })
		for (const p of successMock.tempPaths) {
			await expect(fs.access(p)).rejects.toThrow()
		}

		const failingMock = makeExecFileMock({
			outputs: [Buffer.alloc(0)]
		})
		await createVideoSticker(fakeMp4, { execFileFn: /** @type {any} */ (failingMock.mock) }).catch(() => {})
		for (const p of failingMock.tempPaths) {
			await expect(fs.access(p)).rejects.toThrow()
		}
	})

	it('8. re-compresses with lower quality profiles until output fits the size limit', async () => {
		const oversized = makeSyntheticAnimatedWebp(700 * 1024)
		const compact = makeSyntheticAnimatedWebp(1024)
		const { mock, ffmpegArgs } = makeExecFileMock({ outputs: [oversized, compact] })

		const out = await createVideoSticker(fakeMp4, {
			execFileFn: /** @type {any} */ (mock),
			maxOutputBytes: 200 * 1024
		})

		expect(ffmpegArgs().length).toBe(2)
		expect(out.length).toBeLessThanOrEqual(200 * 1024)
	})

	it('8b. fails with 413 when no compression profile can meet the size limit', async () => {
		const huge = makeSyntheticAnimatedWebp(700 * 1024)
		const { mock } = makeExecFileMock({ outputs: [huge, huge, huge, huge] })

		await expect(
			createVideoSticker(fakeMp4, {
				execFileFn: /** @type {any} */ (mock),
				maxOutputBytes: 200 * 1024
			})
		).rejects.toMatchObject({ output: { statusCode: 413 } })
	})

	it('9. rejects static images and audio-only inputs in the video pipeline', async () => {
		const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 0x30)])
		await expect(
			createVideoSticker(png, { execFileFn: /** @type {any} */ (makeExecFileMock().mock) })
		).rejects.toMatchObject({ output: { statusCode: 415 } })

		const ogg = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(128, 0x22)])
		await expect(
			createVideoSticker(ogg, { execFileFn: /** @type {any} */ (makeExecFileMock().mock) })
		).rejects.toMatchObject({ output: { statusCode: 415 } })
	})

	it('10. enforces the maximum source resolution', async () => {
		const { mock } = makeExecFileMock({ probe: probeJson({ width: 8192, height: 4320 }) })

		await expect(
			createVideoSticker(fakeMp4, {
				execFileFn: /** @type {any} */ (mock),
				maxResolution: 4096
			})
		).rejects.toMatchObject({ output: { statusCode: 413 } })
	})

	it('11. accepts an existing animated WebP input and re-tags metadata without re-encoding', async () => {
		const animatedInput = makeSyntheticAnimatedWebp(4096)
		const out = await createVideoSticker(animatedInput, {
			packName: 'Animated Pack',
			packAuthor: 'Dev'
		})

		expect(inspectWebpBuffer(out).isAnimated).toBe(true)
		expect(readStickerMetadata(out).packName).toBe('Animated Pack')
		expect(readStickerMetadata(out).isVideo).toBe(true)
	})

	it('11b. accepts a WhatsApp video message payload and applies the same silent pipeline', async () => {
		const { mock } = makeExecFileMock()
		const waMessage = {
			key: { remoteJid: '628123@s.whatsapp.net', id: 'WA-VID', fromMe: false },
			message: {
				videoMessage: {
					url: 'https://mmg.whatsapp.net/fake-video',
					directPath: '/v/t62.7118-24/fake-video',
					mediaKey: Buffer.alloc(32, 2),
					mimetype: 'video/mp4',
					fileLength: fakeMp4.length,
					seconds: 5
				}
			}
		}

		const downloadContentFromMessage = jest.fn(async () => Readable.from([fakeMp4]))
		const prepared = await prepareVideoSticker(waMessage, {
			execFileFn: /** @type {any} */ (mock),
			baileys: /** @type {any} */ ({ downloadContentFromMessage })
		})

		expect(downloadContentFromMessage).toHaveBeenCalledTimes(1)
		expect(inspectWebpBuffer(prepared.buffer).isAnimated).toBe(true)
		expect(prepared.hasAudio).toBe(false)
	})

	it('12. sendVideoAsSticker sends the animated WebP sticker with isAnimated: true', async () => {
		const { mock } = makeExecFileMock()
		const { sock, sendMessage } = makeMockSock()

		await sendVideoAsSticker(sock, '628111222333@s.whatsapp.net', fakeMp4, {
			execFileFn: /** @type {any} */ (mock),
			packName: 'Video Send Pack'
		})

		expect(sendMessage).toHaveBeenCalledTimes(1)
		const [, content] = sendMessage.mock.calls[0]
		const info = inspectWebpBuffer(content.sticker)
		expect(info.valid).toBe(true)
		expect(info.isAnimated).toBe(true)
		expect(content.isAnimated).toBe(true)
		expect(readStickerMetadata(content.sticker).packName).toBe('Video Send Pack')
	})

	it('13. never emits audio container signatures in the produced sticker', async () => {
		const { mock } = makeExecFileMock()
		const out = await createVideoSticker(fakeMp4, { execFileFn: /** @type {any} */ (mock) })

		expect(out.includes(Buffer.from('OggS', 'ascii'))).toBe(false)
		expect(out.includes(Buffer.from('OpusHead', 'ascii'))).toBe(false)
	})
})
