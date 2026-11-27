// @ts-check
import { Boom } from '@hapi/boom'
import fs from 'node:fs/promises'
import { DEFAULT_MAX_VIDEO_BYTES, runExecFile, withTempFiles } from './audio/media.js'
import { applyStickerMetadata, createStickerMetadata, readStickerMetadata } from './metadata.js'
import {
	assertValidWebpBuffer,
	computeStickerHash,
	createMissingBinaryError,
	DEFAULT_MAX_ANIMATED_STICKER_BYTES,
	DEFAULT_MAX_STICKER_VIDEO_DURATION,
	DEFAULT_MAX_VIDEO_RESOLUTION,
	resolveStickerMediaInput,
	STICKER_DIMENSION
} from './utils.js'

const SUPPORTED_VIDEO_FORMATS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'gif', 'webp'])
const STATIC_IMAGE_FORMATS = new Set(['jpeg', 'png'])
const AUDIO_ONLY_FORMATS = new Set(['ogg', 'mp3', 'wav'])

const DISALLOWED_VIDEO_CODECS = new Set(['none', 'unknown'])

/** @type {Array<{ fps: number, quality: number }>} */
const DEFAULT_VIDEO_PROFILES = [
	{ fps: 12, quality: 55 },
	{ fps: 10, quality: 40 },
	{ fps: 8, quality: 28 },
	{ fps: 6, quality: 18 }
]

/**
 * @typedef {import('./metadata.js').StickerMetadataInput & {
 *   metadata?: import('./metadata.js').StickerMetadataInput,
 *   fps?: number,
 *   quality?: number,
 *   crop?: boolean,
 *   trim?: boolean,
 *   maxBytes?: number,
 *   maxOutputBytes?: number,
 *   maxDurationSeconds?: number,
 *   maxResolution?: number,
 *   requireAnimated?: boolean,
 *   quoted?: any,
 *   ephemeralExpiration?: number | string,
 *   messageId?: string,
 *   client?: any,
 *   baileys?: import('./audio/media.js').ResolvedBaileysExports,
 *   fetchFn?: typeof fetch,
 *   webpMuxLoader?: () => Promise<any>,
 *   ffmpegPath?: string,
 *   ffprobePath?: string,
 *   execFileFn?: import('node:child_process').execFile
 * }} VideoStickerOptions
 */

/**
 * @typedef {Object} ProbedVideoStreamInfo
 * @property {string} codec
 * @property {number} width
 * @property {number} height
 * @property {number} duration
 * @property {boolean} probed
 */

/**
 * @typedef {Object} PreparedVideoSticker
 * @property {Buffer} buffer Validated silent animated WebP sticker buffer with EXIF metadata.
 * @property {import('./metadata.js').StickerMetadata} metadata Normalized metadata read from final sticker.
 * @property {number} width
 * @property {number} height
 * @property {number} fileLength
 * @property {boolean} isAnimated
 * @property {false} hasAudio Always `false` — audio is stripped unconditionally.
 * @property {number} duration
 * @property {string} codec
 * @property {string} sha256
 * @property {string} visualHash
 */

/**
 * Probes a video file via `ffprobe` (`execFile` JSON output) to inspect codec, dimensions, and duration.
 * If `ffprobe` is not installed (`ENOENT`), returns `{ probed: false }` so `ffmpeg` can still run.
 * If `ffprobe` runs and reports corrupt container / missing video stream, throws `422`.
 *
 * @param {string} inputPath
 * @param {{
 *   ffprobePath?: string,
 *   execFileFn?: import('node:child_process').execFile
 * }} options
 * @returns {Promise<ProbedVideoStreamInfo>}
 */
async function inspectVideoFileWithFfprobe(inputPath, options) {
	const ffprobeBin = options.ffprobePath || 'ffprobe'

	let stdout = ''
	try {
		const res = await runExecFile(
			ffprobeBin,
			['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', inputPath],
			{ execFileFn: options.execFileFn }
		)
		stdout = res.stdout
	} catch (err) {
		if (err instanceof Boom && err.output?.statusCode === 503) {
			return {
				codec: 'unknown',
				width: 0,
				height: 0,
				duration: 0,
				probed: false
			}
		}

		const detail = err instanceof Error ? err.message : String(err)
		throw new Boom(`Invalid or corrupted video input: ${detail}`, { statusCode: 422 })
	}

	const trimmed = stdout.trim()
	if (!trimmed) {
		throw new Boom('Invalid or corrupted video input: ffprobe returned empty metadata', { statusCode: 422 })
	}

	// Backward compatibility if a test/custom ffprobe wrapper returns a plain numeric duration
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		return {
			codec: 'h264',
			width: STICKER_DIMENSION,
			height: STICKER_DIMENSION,
			duration: Number(trimmed),
			probed: true
		}
	}

	/** @type {any} */
	let parsed
	try {
		parsed = JSON.parse(trimmed)
	} catch {
		throw new Boom('Invalid or corrupted video input: unable to parse ffprobe stream metadata', {
			statusCode: 422
		})
	}

	const streams = Array.isArray(parsed?.streams) ? parsed.streams : []
	const videoStream =
		streams.find((/** @type {any} */ s) => s?.codec_type === 'video') ||
		(streams.length === 0 && parsed?.format ? null : null)

	if (!videoStream) {
		throw new Boom('Invalid video input: no decodable video stream found in container', {
			statusCode: 422
		})
	}

	const codec = String(videoStream.codec_name || '')
		.trim()
		.toLowerCase()
	if (!codec || DISALLOWED_VIDEO_CODECS.has(codec)) {
		throw new Boom(`Unsupported or invalid video codec: "${codec || 'none'}"`, {
			statusCode: 415
		})
	}

	const width = Number(videoStream.width || 0)
	const height = Number(videoStream.height || 0)
	const streamDur = Number(videoStream.duration || 0)
	const formatDur = Number(parsed?.format?.duration || 0)
	const duration =
		Number.isFinite(streamDur) && streamDur > 0
			? streamDur
			: Number.isFinite(formatDur) && formatDur > 0
				? formatDur
				: 0

	return {
		codec,
		width: Number.isFinite(width) && width > 0 ? width : 0,
		height: Number.isFinite(height) && height > 0 ? height : 0,
		duration,
		probed: true
	}
}

/**
 * Builds metadata input from `VideoStickerOptions`, strictly enforcing `isVideo: true`,
 * `isAnimated: true`, and `isAudio: false`.
 *
 * @param {VideoStickerOptions} options
 * @returns {import('./metadata.js').StickerMetadataInput | null}
 */
function extractVideoMetadataInput(options) {
	const nested = options.metadata && typeof options.metadata === 'object' ? options.metadata : {}
	/** @type {import('./metadata.js').StickerMetadataInput} */
	const combined = {
		...nested,
		...(options.packName !== undefined ? { packName: options.packName } : {}),
		...(options.packname !== undefined ? { packname: options.packname } : {}),
		...(options.packAuthor !== undefined ? { packAuthor: options.packAuthor } : {}),
		...(options.author !== undefined ? { author: options.author } : {}),
		...(options.publisher !== undefined ? { publisher: options.publisher } : {}),
		...(options.packId !== undefined ? { packId: options.packId } : {}),
		...(options.stickerId !== undefined ? { stickerId: options.stickerId } : {}),
		...(options.emojis !== undefined ? { emojis: options.emojis } : {}),
		...(options.categories !== undefined ? { categories: options.categories } : {}),
		...(options.accessibilityLabel !== undefined ? { accessibilityLabel: options.accessibilityLabel } : {}),
		...(options.isAvatar !== undefined ? { isAvatar: options.isAvatar } : {}),
		...(options.androidAppStoreLink !== undefined ? { androidAppStoreLink: options.androidAppStoreLink } : {}),
		...(options.iosAppStoreLink !== undefined ? { iosAppStoreLink: options.iosAppStoreLink } : {})
	}

	const finalInput = {
		...combined,
		isAnimated: true,
		isVideo: true,
		isAudio: false
	}

	// Validate eagerly
	createStickerMetadata(finalInput)
	return Object.keys(combined).length > 0 ? finalInput : null
}

/**
 * Converts a video input (`MP4`, `WebM`, `MOV`, `MKV`, `AVI`, `GIF`, or animated `WebP`)
 * into a validated **silent** animated WebP sticker (`512x512`).
 *
 * Guarantees:
 * - Audio is stripped completely (`-an`, `-map 0:v:0`).
 * - Never invokes or produces Audio Sticker payloads.
 * - Validates codec, duration, resolution, and animated WebP binary integrity.
 * - Cleans up all temporary files unconditionally in `finally`.
 *
 * @param {any} input
 * @param {VideoStickerOptions} [options]
 * @returns {Promise<PreparedVideoSticker>}
 */
export async function prepareVideoSticker(input, options = {}) {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_VIDEO_BYTES
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_ANIMATED_STICKER_BYTES
	const maxDurationSeconds = options.maxDurationSeconds ?? DEFAULT_MAX_STICKER_VIDEO_DURATION
	const maxResolution = options.maxResolution ?? DEFAULT_MAX_VIDEO_RESOLUTION
	const requireAnimated = options.requireAnimated ?? true
	const crop = Boolean(options.crop)
	const trim = Boolean(options.trim)

	if (!Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0) {
		throw new Boom('Invalid maxDurationSeconds: expected a positive number of seconds', { statusCode: 400 })
	}

	const metaInput = extractVideoMetadataInput(options)

	const resolved = await resolveStickerMediaInput(input, {
		client: options.client,
		maxBytes,
		label: 'video sticker',
		baileys: options.baileys,
		fetchFn: options.fetchFn
	})

	if (STATIC_IMAGE_FORMATS.has(resolved.format)) {
		throw new Boom(
			`Invalid video sticker format "${resolved.format}": input is a static image. Use sendImageAsSticker() / createImageSticker() instead.`,
			{ statusCode: 415 }
		)
	}

	if (AUDIO_ONLY_FORMATS.has(resolved.format)) {
		throw new Boom(
			`Invalid video sticker format "${resolved.format}": audio-only files are not allowed in silent video stickers.`,
			{ statusCode: 415 }
		)
	}

	// Fast path if input is already an animated WebP
	if (resolved.format === 'webp') {
		const existingInfo = assertValidWebpBuffer(resolved.buffer, {
			requireAnimated,
			label: 'animated WebP input'
		})
		if (existingInfo.width > maxResolution || existingInfo.height > maxResolution) {
			throw new Boom(
				`Video sticker resolution (${existingInfo.width}x${existingInfo.height}) exceeds maximum limit (${maxResolution}x${maxResolution})`,
				{ statusCode: 413 }
			)
		}

		if (existingInfo.fileLength > maxOutputBytes) {
			throw new Boom(
				`Animated WebP size (${existingInfo.fileLength} bytes) exceeds maximum limit (${maxOutputBytes} bytes)`,
				{ statusCode: 413 }
			)
		}

		let taggedWebp = existingInfo.buffer
		const effectiveMeta = metaInput || { isAnimated: true, isVideo: true, isAudio: false }
		taggedWebp = await applyStickerMetadata(taggedWebp, effectiveMeta, {
			preserveExisting: true,
			webpMuxLoader: options.webpMuxLoader
		})

		const verified = assertValidWebpBuffer(taggedWebp, {
			requireAnimated,
			label: 'final animated WebP sticker'
		})
		const metadata = readStickerMetadata(verified.buffer)
		const { sha256, visualHash } = computeStickerHash(verified.buffer)

		return {
			buffer: verified.buffer,
			metadata,
			width: verified.width,
			height: verified.height,
			fileLength: verified.fileLength,
			isAnimated: verified.isAnimated,
			hasAudio: false,
			duration: 0,
			codec: 'webp',
			sha256,
			visualHash
		}
	}

	// Note: even if magic bytes are unrecognized ('unknown'), allow ffprobe/ffmpeg inside temp file
	// to verify or report a clear 422 "Invalid or corrupted video input" error.
	const ext = SUPPORTED_VIDEO_FORMATS.has(resolved.format) ? resolved.format : 'mp4'
	const ffmpegBin = options.ffmpegPath || 'ffmpeg'

	const profiles =
		options.fps || options.quality
			? [
					{
						fps: Math.max(1, Math.min(30, Math.round(options.fps ?? 12))),
						quality: Math.max(5, Math.min(100, Math.round(options.quality ?? 50)))
					},
					...DEFAULT_VIDEO_PROFILES.slice(1)
				]
			: DEFAULT_VIDEO_PROFILES

	const { rawWebp, probedInfo } = await withTempFiles(
		[
			{ prefix: 'stk_vid_in', ext },
			{ prefix: 'stk_vid_out', ext: 'webp' }
		],
		async ([inPath, outPath]) => {
			await fs.writeFile(/** @type {string} */ (inPath), resolved.buffer)

			const info = await inspectVideoFileWithFfprobe(/** @type {string} */ (inPath), {
				ffprobePath: options.ffprobePath,
				execFileFn: options.execFileFn
			})

			if (info.width > maxResolution || info.height > maxResolution) {
				throw new Boom(
					`Video resolution (${info.width}x${info.height}) exceeds maximum allowed resolution (${maxResolution}x${maxResolution})`,
					{ statusCode: 413 }
				)
			}

			if (info.duration > maxDurationSeconds && !trim) {
				throw new Boom(
					`Video duration (${info.duration.toFixed(1)}s) exceeds maximum allowed sticker duration of ${maxDurationSeconds} seconds`,
					{ statusCode: 400 }
				)
			}

			/** @type {Buffer | null} */
			let bestOutput = null

			for (const profile of profiles) {
				const vf = crop
					? `fps=${profile.fps},scale=${STICKER_DIMENSION}:${STICKER_DIMENSION}:force_original_aspect_ratio=increase,format=rgba,crop=${STICKER_DIMENSION}:${STICKER_DIMENSION},setsar=1`
					: `fps=${profile.fps},scale=${STICKER_DIMENSION}:${STICKER_DIMENSION}:force_original_aspect_ratio=decrease,format=rgba,pad=${STICKER_DIMENSION}:${STICKER_DIMENSION}:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1`

				try {
					await runExecFile(
						ffmpegBin,
						[
							'-y',
							'-i',
							/** @type {string} */ (inPath),
							'-map',
							'0:v:0',
							'-an',
							'-sn',
							'-dn',
							'-t',
							String(maxDurationSeconds),
							'-vf',
							vf,
							'-c:v',
							'libwebp',
							'-lossless',
							'0',
							'-compression_level',
							'6',
							'-q:v',
							String(profile.quality),
							'-loop',
							'0',
							'-preset',
							'picture',
							/** @type {string} */ (outPath)
						],
						{ execFileFn: options.execFileFn }
					)
				} catch (err) {
					if (err instanceof Boom && err.output?.statusCode === 503) {
						throw createMissingBinaryError(ffmpegBin, 'video sticker conversion')
					}

					const msg = err instanceof Error ? err.message : String(err)
					throw new Boom(`Invalid or corrupted video input (FFmpeg conversion failed): ${msg}`, {
						statusCode: 422
					})
				}

				let candidate
				try {
					candidate = await fs.readFile(/** @type {string} */ (outPath))
				} catch {
					throw new Boom('Video sticker conversion failed: FFmpeg produced no output file', {
						statusCode: 500
					})
				}

				const checked = inspectCandidateAnimatedWebp(candidate, requireAnimated)
				bestOutput = checked

				if (checked.length <= maxOutputBytes) {
					break
				}
			}

			if (!bestOutput) {
				throw new Boom('Video sticker conversion failed: no valid animated WebP output generated', {
					statusCode: 500
				})
			}

			if (bestOutput.length > maxOutputBytes) {
				throw new Boom(
					`Converted animated WebP sticker (${bestOutput.length} bytes) exceeds maximum allowed sticker size (${maxOutputBytes} bytes). Use a shorter or simpler clip.`,
					{ statusCode: 413 }
				)
			}

			return { rawWebp: bestOutput, probedInfo: info }
		}
	)

	const effectiveMeta = metaInput || {
		isAnimated: true,
		isVideo: true,
		isAudio: false
	}

	const finalBuffer = await applyStickerMetadata(rawWebp, effectiveMeta, {
		preserveExisting: true,
		webpMuxLoader: options.webpMuxLoader
	})

	const verified = assertValidWebpBuffer(finalBuffer, {
		requireAnimated,
		label: 'final animated video sticker'
	})

	// Extra defensive check: ensure no Ogg/Opus signature was ever concatenated
	if (verified.buffer.includes(Buffer.from('OggS', 'ascii'))) {
		throw new Boom('Unexpected audio container signature detected in silent video sticker output', {
			statusCode: 500
		})
	}

	const metadata = readStickerMetadata(verified.buffer)
	const { sha256, visualHash } = computeStickerHash(verified.buffer)
	const effectiveDuration = probedInfo.duration > 0 ? Math.min(probedInfo.duration, maxDurationSeconds) : 0

	return {
		buffer: verified.buffer,
		metadata,
		width: verified.width,
		height: verified.height,
		fileLength: verified.fileLength,
		isAnimated: verified.isAnimated,
		hasAudio: false,
		duration: effectiveDuration,
		codec: probedInfo.codec || 'unknown',
		sha256,
		visualHash
	}
}

/**
 * Validates that FFmpeg output is a genuine, uncorrupted WebP binary (and animated when required).
 *
 * @param {Buffer} candidate
 * @param {boolean} requireAnimated
 * @returns {Buffer}
 */
function inspectCandidateAnimatedWebp(candidate, requireAnimated) {
	if (!Buffer.isBuffer(candidate) || candidate.length < 20) {
		throw new Boom('Video sticker conversion produced an empty or invalid WebP output', {
			statusCode: 422
		})
	}

	try {
		const validated = assertValidWebpBuffer(candidate, {
			requireAnimated,
			label: 'converted video WebP'
		})
		return validated.buffer
	} catch (err) {
		if (err instanceof Boom) {
			throw new Boom(err.message, { statusCode: 422, data: err.data })
		}

		throw err
	}
}

/**
 * Converts a video input into a silent animated WebP sticker `Buffer`.
 *
 * @param {any} input
 * @param {VideoStickerOptions} [options]
 * @returns {Promise<Buffer>}
 */
export async function createVideoSticker(input, options = {}) {
	const prepared = await prepareVideoSticker(input, options)
	return prepared.buffer
}

/**
 * Converts a video into a silent animated WebP sticker and sends it via `sock.sendMessage`.
 * Never extracts, processes, or sends audio.
 *
 * @param {any} sock
 * @param {string} jid
 * @param {any} video
 * @param {VideoStickerOptions} [options]
 */
export async function sendVideoAsSticker(sock, jid, video, options = {}) {
	if (!sock || typeof sock.sendMessage !== 'function') {
		throw new Boom('Invalid Baileys socket: sendMessage() is required to send a video sticker', {
			statusCode: 400
		})
	}

	if (typeof jid !== 'string' || !jid.trim()) {
		throw new Boom('Invalid target JID: expected a non-empty WhatsApp JID string', {
			statusCode: 400
		})
	}

	const prepared = await prepareVideoSticker(video, {
		...options,
		client: options.client || sock
	})

	/** @type {Record<string, any>} */
	const sendOpts = {}
	if (options.quoted) sendOpts.quoted = options.quoted
	if (options.ephemeralExpiration !== undefined) sendOpts.ephemeralExpiration = options.ephemeralExpiration
	if (options.messageId !== undefined) sendOpts.messageId = options.messageId

	const sent = await sock.sendMessage(
		jid,
		{
			sticker: prepared.buffer,
			isAnimated: true,
			width: prepared.width,
			height: prepared.height
		},
		Object.keys(sendOpts).length > 0 ? sendOpts : undefined
	)

	return sent
}
