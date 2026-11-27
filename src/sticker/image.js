// @ts-check
import { Boom } from '@hapi/boom'
import fs from 'node:fs/promises'
import { DEFAULT_MAX_IMAGE_BYTES, runExecFile, withTempFiles } from './audio/media.js'
import { applyStickerMetadata, createStickerMetadata, readStickerMetadata } from './metadata.js'
import {
	assertValidWebpBuffer,
	computeStickerHash,
	createMissingBinaryError,
	DEFAULT_MAX_IMAGE_DIMENSION,
	resolveStickerMediaInput,
	STICKER_DIMENSION
} from './utils.js'

const SUPPORTED_IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif'])
const VIDEO_FORMATS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi'])
const AUDIO_FORMATS = new Set(['ogg', 'mp3', 'wav'])

const FFMPEG_CONTAIN_FILTER =
	'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1'
const FFMPEG_COVER_FILTER = 'scale=512:512:force_original_aspect_ratio=increase,format=rgba,crop=512:512,setsar=1'

/**
 * @typedef {import('./metadata.js').StickerMetadataInput & {
 *   metadata?: import('./metadata.js').StickerMetadataInput,
 *   quality?: number,
 *   lossless?: boolean,
 *   crop?: boolean,
 *   maxBytes?: number,
 *   maxDimension?: number,
 *   quoted?: any,
 *   ephemeralExpiration?: number | string,
 *   messageId?: string,
 *   client?: any,
 *   baileys?: import('./audio/media.js').ResolvedBaileysExports,
 *   fetchFn?: typeof fetch,
 *   sharpLoader?: () => Promise<any>,
 *   webpMuxLoader?: () => Promise<any>,
 *   ffmpegPath?: string,
 *   execFileFn?: import('node:child_process').execFile
 * }} ImageStickerOptions
 */

/**
 * @typedef {Object} PreparedImageSticker
 * @property {Buffer} buffer Validated WebP sticker buffer with EXIF metadata.
 * @property {import('./metadata.js').StickerMetadata} metadata Normalized metadata read from final sticker.
 * @property {number} width
 * @property {number} height
 * @property {number} fileLength
 * @property {boolean} isAnimated
 * @property {boolean} hasAlpha
 * @property {string} sha256
 * @property {string} visualHash
 */

/**
 * Extracts pixel dimensions quickly from PNG or JPEG headers when available to reject oversized dimensions early.
 *
 * @param {Buffer} buf
 * @param {'jpeg' | 'png' | 'webp' | 'gif'} format
 * @returns {{ width: number, height: number } | null}
 */
function peekImageDimensions(buf, format) {
	if (format === 'png' && buf.length >= 24 && buf.toString('ascii', 12, 16) === 'IHDR') {
		return {
			width: buf.readUInt32BE(16),
			height: buf.readUInt32BE(20)
		}
	}

	if (format === 'gif' && buf.length >= 10) {
		return {
			width: buf.readUInt16LE(6),
			height: buf.readUInt16LE(8)
		}
	}

	if (format === 'jpeg' && buf.length >= 4) {
		let offset = 2
		while (offset + 9 < buf.length) {
			if (buf[offset] !== 0xff) {
				offset += 1
				continue
			}

			let marker = buf[offset + 1] ?? 0
			while (marker === 0xff && offset + 2 < buf.length) {
				offset += 1
				marker = buf[offset + 1] ?? 0
			}

			if (marker === 0xd8 || marker === 0xd9) {
				offset += 2
				continue
			}

			if (offset + 4 >= buf.length) break
			const segLen = buf.readUInt16BE(offset + 2)
			if (segLen < 2) break

			// SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
			const isSof =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf)

			if (isSof && offset + 9 <= buf.length) {
				return {
					height: buf.readUInt16BE(offset + 5),
					width: buf.readUInt16BE(offset + 7)
				}
			}

			offset += 2 + segLen
		}
	}

	return null
}

/**
 * Validates that input image dimensions are positive and within `maxDimension`.
 *
 * @param {number} width
 * @param {number} height
 * @param {number} maxDimension
 */
function assertImageDimensions(width, height, maxDimension) {
	if (width <= 0 || height <= 0) {
		throw new Boom('Invalid image input: image width and height must be positive', { statusCode: 400 })
	}

	if (width > maxDimension || height > maxDimension) {
		throw new Boom(
			`Image dimensions (${width}x${height}) exceed maximum allowed dimension (${maxDimension}x${maxDimension})`,
			{ statusCode: 413 }
		)
	}
}

/**
 * Converts a validated image buffer (`jpeg`, `png`, `webp`, `gif`) into a `512x512` WebP buffer
 * preserving PNG/WebP alpha transparency. Never processes or attaches audio.
 *
 * @param {Buffer} inputBuf
 * @param {'jpeg' | 'png' | 'webp' | 'gif'} format
 * @param {ImageStickerOptions} options
 * @returns {Promise<Buffer>}
 */
async function convertVisualImageToWebp(inputBuf, format, options) {
	const maxDimension = options.maxDimension ?? DEFAULT_MAX_IMAGE_DIMENSION
	const quality = Math.max(1, Math.min(100, Math.round(options.quality ?? 85)))
	const lossless = Boolean(options.lossless)
	const crop = Boolean(options.crop)

	if (format === 'webp') {
		const info = assertValidWebpBuffer(inputBuf, { label: 'input WebP image' })
		assertImageDimensions(info.width, info.height, maxDimension)
		if (info.isAnimated || (info.width === STICKER_DIMENSION && info.height === STICKER_DIMENSION && !crop)) {
			return Buffer.from(inputBuf)
		}
	} else {
		const dims = peekImageDimensions(inputBuf, format)
		if (dims) {
			assertImageDimensions(dims.width, dims.height, maxDimension)
		}
	}

	const loadSharp = options.sharpLoader || (() => import('sharp'))
	/** @type {Error | null} */
	let sharpError = null

	try {
		const sharpMod = await loadSharp()
		const sharpFn = sharpMod?.default || sharpMod
		if (typeof sharpFn === 'function') {
			const pipeline = sharpFn(inputBuf, {
				animated: format === 'gif' || format === 'webp',
				limitInputPixels: maxDimension * maxDimension
			})
			const meta = await pipeline.metadata()
			if (meta.width && meta.height) {
				assertImageDimensions(meta.width, meta.pageHeight || meta.height, maxDimension)
			}

			const out = await pipeline
				.rotate()
				.ensureAlpha()
				.resize(STICKER_DIMENSION, STICKER_DIMENSION, {
					fit: crop ? 'cover' : 'contain',
					background: { r: 0, g: 0, b: 0, alpha: 0 }
				})
				.webp({
					quality,
					alphaQuality: 100,
					lossless
				})
				.toBuffer()

			return assertValidWebpBuffer(out, { label: 'converted photo WebP' }).buffer
		}
	} catch (err) {
		if (err instanceof Boom && (err.output?.statusCode === 400 || err.output?.statusCode === 413)) {
			throw err
		}

		sharpError = err instanceof Error ? err : new Error(String(err))
	}

	const ffmpegBin = options.ffmpegPath || 'ffmpeg'
	const filter = crop ? FFMPEG_COVER_FILTER : FFMPEG_CONTAIN_FILTER
	const ext = format === 'jpeg' ? 'jpg' : format

	try {
		return await withTempFiles(
			[
				{ prefix: 'stk_img_in', ext },
				{ prefix: 'stk_img_out', ext: 'webp' }
			],
			async ([inPath, outPath]) => {
				await fs.writeFile(/** @type {string} */ (inPath), inputBuf)
				await runExecFile(
					ffmpegBin,
					[
						'-y',
						'-i',
						/** @type {string} */ (inPath),
						'-vf',
						filter,
						'-c:v',
						'libwebp',
						'-lossless',
						lossless ? '1' : '0',
						'-q:v',
						String(quality),
						'-an',
						/** @type {string} */ (outPath)
					],
					{ execFileFn: options.execFileFn }
				)
				const rawOut = await fs.readFile(/** @type {string} */ (outPath))
				return assertValidWebpBuffer(rawOut, { label: 'FFmpeg photo WebP' }).buffer
			}
		)
	} catch (ffmpegErr) {
		if (ffmpegErr instanceof Boom && ffmpegErr.output?.statusCode === 503) {
			const missing = createMissingBinaryError(ffmpegBin, 'photo sticker conversion')
			const detail = sharpError ? ` (sharp unavailable: ${sharpError.message})` : ''
			throw new Boom(`${missing.message}${detail}`, {
				statusCode: 503,
				data: missing.data
			})
		}

		if (sharpError && !(ffmpegErr instanceof Boom && ffmpegErr.output?.statusCode === 400)) {
			throw new Boom(`Failed to convert image to WebP sticker: ${sharpError.message}`, { statusCode: 422 })
		}

		throw ffmpegErr
	}
}

/**
 * Builds metadata input from `ImageStickerOptions`, enforcing `isVideo: false` and `isAudio: false`.
 *
 * @param {ImageStickerOptions} options
 * @returns {import('./metadata.js').StickerMetadataInput | null}
 */
function extractImageMetadataInput(options) {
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

	const hasAnyField = Object.keys(combined).length > 0
	if (!hasAnyField) {
		return null
	}

	// Validate eagerly before returning
	createStickerMetadata({ ...combined, isVideo: false, isAudio: false })
	return {
		...combined,
		isVideo: false,
		isAudio: false
	}
}

/**
 * Processes an image (`JPEG`, `PNG`, `WebP`, `GIF` from Buffer, URL, path, stream, or WhatsApp message)
 * into a validated WhatsApp WebP sticker with optional EXIF metadata.
 * Never includes or processes audio.
 *
 * @param {any} input
 * @param {ImageStickerOptions} [options]
 * @returns {Promise<PreparedImageSticker>}
 */
export async function prepareImageSticker(input, options = {}) {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES
	const metaInput = extractImageMetadataInput(options)

	const resolved = await resolveStickerMediaInput(input, {
		client: options.client,
		maxBytes,
		label: 'photo sticker',
		baileys: options.baileys,
		fetchFn: options.fetchFn
	})

	if (VIDEO_FORMATS.has(resolved.format)) {
		throw new Boom(
			`Unsupported photo sticker format "${resolved.format}": input is a video. Use sendVideoAsSticker() / createVideoSticker() instead.`,
			{ statusCode: 415 }
		)
	}

	if (AUDIO_FORMATS.has(resolved.format)) {
		throw new Boom(`Unsupported photo sticker format "${resolved.format}": input is an audio file, not an image.`, {
			statusCode: 415
		})
	}

	if (!SUPPORTED_IMAGE_FORMATS.has(resolved.format)) {
		throw new Boom('Unsupported or corrupted image format: expected JPEG, PNG, WebP, or GIF', { statusCode: 415 })
	}

	let webpBuffer = await convertVisualImageToWebp(
		resolved.buffer,
		/** @type {'jpeg' | 'png' | 'webp' | 'gif'} */ (resolved.format),
		options
	)

	if (metaInput) {
		webpBuffer = await applyStickerMetadata(webpBuffer, metaInput, {
			preserveExisting: true,
			webpMuxLoader: options.webpMuxLoader
		})
	}

	const inspected = assertValidWebpBuffer(webpBuffer, { label: 'final photo sticker' })
	const metadata = readStickerMetadata(inspected.buffer)
	const { sha256, visualHash } = computeStickerHash(inspected.buffer)

	return {
		buffer: inspected.buffer,
		metadata,
		width: inspected.width,
		height: inspected.height,
		fileLength: inspected.fileLength,
		isAnimated: inspected.isAnimated,
		hasAlpha: inspected.hasAlpha,
		sha256,
		visualHash
	}
}

/**
 * Converts a supported image input into a valid WhatsApp WebP sticker `Buffer`.
 *
 * @param {any} input
 * @param {ImageStickerOptions} [options]
 * @returns {Promise<Buffer>}
 */
export async function createImageSticker(input, options = {}) {
	const prepared = await prepareImageSticker(input, options)
	return prepared.buffer
}

/**
 * Converts an image into a WhatsApp WebP sticker and sends it via `sock.sendMessage`.
 *
 * @param {any} sock
 * @param {string} jid
 * @param {any} image
 * @param {ImageStickerOptions} [options]
 */
export async function sendImageAsSticker(sock, jid, image, options = {}) {
	if (!sock || typeof sock.sendMessage !== 'function') {
		throw new Boom('Invalid Baileys socket: sendMessage() is required to send a sticker', {
			statusCode: 400
		})
	}

	if (typeof jid !== 'string' || !jid.trim()) {
		throw new Boom('Invalid target JID: expected a non-empty WhatsApp JID string', {
			statusCode: 400
		})
	}

	const prepared = await prepareImageSticker(image, {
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
			isAnimated: prepared.isAnimated,
			width: prepared.width,
			height: prepared.height
		},
		Object.keys(sendOpts).length > 0 ? sendOpts : undefined
	)

	return sent
}
