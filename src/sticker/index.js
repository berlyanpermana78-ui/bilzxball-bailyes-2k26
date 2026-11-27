// @ts-check
import { Boom } from '@hapi/boom'
import { createAudioStickerApi } from './audio/index.js'
import { DEFAULT_MAX_IMAGE_BYTES, DEFAULT_MAX_VIDEO_BYTES } from './audio/media.js'
import { createImageSticker, prepareImageSticker, sendImageAsSticker as sendImageAsStickerImpl } from './image.js'
import {
	applyStickerMetadata,
	buildStickerExif,
	createStickerMetadata,
	readStickerMetadata,
	WHATSAPP_SUPPORTED_EXIF_FIELDS
} from './metadata.js'
import { createStickerPack, DEFAULT_MAX_PACK_STICKERS, importStickerPack, StickerPack } from './pack.js'
import {
	assertValidWebpBuffer,
	computeStickerHash,
	DEFAULT_MAX_ANIMATED_STICKER_BYTES,
	DEFAULT_MAX_IMAGE_DIMENSION,
	DEFAULT_MAX_STICKER_VIDEO_DURATION,
	DEFAULT_MAX_VIDEO_RESOLUTION,
	detectBufferFormat,
	inspectWebpBuffer,
	STICKER_DIMENSION
} from './utils.js'
import { createVideoSticker, prepareVideoSticker, sendVideoAsSticker as sendVideoAsStickerImpl } from './video.js'

/** Symbol marker used to guarantee `sock.sendMessage` is wrapped exactly once. */
const STICKER_SEND_NORMALIZER = Symbol.for('bailyes.sticker.sendNormalizer')

const VIDEO_CONTAINER_FORMATS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi'])
const AUDIO_CONTAINER_FORMATS = new Set(['ogg', 'mp3', 'wav'])

/**
 * @typedef {Object} StickerConfig
 * @property {string} [defaultPackName] Default `packName` when none is supplied (default `'Bailyes 2K26'`).
 * @property {string} [defaultAuthor] Default `packAuthor` when none is supplied (default `'@bilzxdev2k26'`).
 * @property {string[]} [defaultEmojis] Default emoji list applied to stickers without emojis.
 * @property {number} [quality] Default static WebP quality (1-100).
 * @property {number} [fps] Default animated sticker FPS (1-30).
 * @property {number} [maxImageBytes] Max raw image input size.
 * @property {number} [maxVideoBytes] Max raw video input size.
 * @property {number} [maxOutputBytes] Max generated animated WebP size.
 * @property {number} [maxDurationSeconds] Max video sticker duration (default 10).
 * @property {number} [maxImageDimension] Max accepted source image dimensions.
 * @property {number} [maxVideoResolution] Max accepted source video resolution.
 * @property {boolean} [normalizeSendMessage] Auto-normalize non-WebP `{ sticker }` payloads in `sendMessage` (default true).
 * @property {boolean} [applyDefaultMetadataToWebp] Apply default pack metadata to WebP `{ sticker }` payloads lacking EXIF (default false).
 * @property {number} [sessionSeconds] Audio sticker session TTL forwarded to `sock.sticker.audio`.
 * @property {number} [maxSessions] Audio sticker max concurrent sessions.
 * @property {string} [footer] Audio sticker footer text.
 * @property {string} [ffmpegPath] Override FFmpeg binary path.
 * @property {string} [ffprobePath] Override FFprobe binary path.
 * @property {import('node:child_process').execFile} [execFileFn] Injectable `execFile` for tests.
 * @property {() => Promise<any>} [sharpLoader] Injectable `sharp` loader for tests.
 * @property {() => Promise<any>} [webpMuxLoader] Injectable `node-webpmux` loader for tests.
 * @property {typeof fetch} [fetchFn] Injectable `fetch` for URL inputs.
 */

/**
 * Normalizes user-facing defaults into a resolved options object shared by image/video/pack builders.
 *
 * @param {StickerConfig} config
 */
function resolveSharedDefaults(config) {
	return {
		packName: config.defaultPackName ?? 'Bailyes 2K26',
		packAuthor: config.defaultAuthor ?? '@bilzxdev2k26',
		emojis: config.defaultEmojis,
		quality: config.quality,
		fps: config.fps,
		maxImageBytes: config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
		maxVideoBytes: config.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES,
		maxOutputBytes: config.maxOutputBytes ?? DEFAULT_MAX_ANIMATED_STICKER_BYTES,
		maxDurationSeconds: config.maxDurationSeconds ?? DEFAULT_MAX_STICKER_VIDEO_DURATION,
		maxImageDimension: config.maxImageDimension ?? DEFAULT_MAX_IMAGE_DIMENSION,
		maxVideoResolution: config.maxVideoResolution ?? DEFAULT_MAX_VIDEO_RESOLUTION,
		ffmpegPath: config.ffmpegPath,
		ffprobePath: config.ffprobePath,
		execFileFn: config.execFileFn,
		sharpLoader: config.sharpLoader,
		webpMuxLoader: config.webpMuxLoader,
		fetchFn: config.fetchFn
	}
}

/**
 * Merges caller options on top of resolved instance defaults without dropping explicit values.
 *
 * @param {Record<string, any>} defaults
 * @param {Record<string, any>} [options]
 */
function mergeStickerOptions(defaults, options = {}) {
	/** @type {Record<string, any>} */
	const merged = { ...defaults }
	for (const [key, value] of Object.entries(options)) {
		if (value !== undefined) {
			merged[key] = value
		}
	}

	if (options.metadata && typeof options.metadata === 'object') {
		merged.metadata = {
			...(defaults.metadata || {}),
			...options.metadata
		}
	}

	return merged
}

/**
 * Builds a sticker metadata object pre-filled with instance defaults.
 *
 * @param {ReturnType<typeof resolveSharedDefaults>} defaults
 * @param {Record<string, any>} [options]
 */
export function resolveMetadataDefaults(defaults, options = {}) {
	const nested = options.metadata && typeof options.metadata === 'object' ? options.metadata : {}
	return createStickerMetadata({
		packName: options.packName ?? options.packname ?? nested.packName ?? nested.packname ?? defaults.packName,
		packAuthor: options.packAuthor ?? options.author ?? nested.packAuthor ?? nested.author ?? defaults.packAuthor,
		publisher: options.publisher ?? nested.publisher,
		packId: options.packId ?? nested.packId,
		stickerId: options.stickerId ?? nested.stickerId,
		emojis: options.emojis ?? nested.emojis ?? defaults.emojis,
		categories: options.categories ?? nested.categories,
		isAnimated: options.isAnimated ?? nested.isAnimated,
		isVideo: options.isVideo ?? nested.isVideo,
		isAudio: false,
		mimeType: 'image/webp',
		accessibilityLabel: options.accessibilityLabel ?? nested.accessibilityLabel,
		isAvatar: options.isAvatar ?? nested.isAvatar,
		androidAppStoreLink: options.androidAppStoreLink ?? nested.androidAppStoreLink,
		iosAppStoreLink: options.iosAppStoreLink ?? nested.iosAppStoreLink
	})
}

/**
 * Creates the `sock.sticker` subsystem namespace (image/video/pack/metadata + preserved audio)
 * and the top-level convenience socket methods.
 *
 * @param {any} sock
 * @param {StickerConfig} [config]
 */
export function createStickerApi(sock, config = {}) {
	const defaults = resolveSharedDefaults(config)
	const normalizeSendMessage = config.normalizeSendMessage ?? true
	const applyDefaultMetadataToWebp = config.applyDefaultMetadataToWebp ?? false

	/**
	 * Prepares a photo sticker with instance defaults applied.
	 *
	 * @param {any} input
	 * @param {Record<string, any>} [options]
	 */
	const prepareImage = async (input, options = {}) => {
		const merged = mergeStickerOptions(
			{
				packName: defaults.packName,
				packAuthor: defaults.packAuthor,
				emojis: defaults.emojis,
				quality: defaults.quality,
				maxBytes: defaults.maxImageBytes,
				maxDimension: defaults.maxImageDimension,
				sharpLoader: defaults.sharpLoader,
				webpMuxLoader: defaults.webpMuxLoader,
				ffmpegPath: defaults.ffmpegPath,
				execFileFn: defaults.execFileFn,
				fetchFn: defaults.fetchFn
			},
			options
		)

		return await prepareImageSticker(input, { ...merged, client: merged.client || sock })
	}

	/**
	 * Prepares a silent animated video sticker with instance defaults applied.
	 *
	 * @param {any} input
	 * @param {Record<string, any>} [options]
	 */
	const prepareVideo = async (input, options = {}) => {
		const merged = mergeStickerOptions(
			{
				packName: defaults.packName,
				packAuthor: defaults.packAuthor,
				emojis: defaults.emojis,
				fps: defaults.fps,
				maxBytes: defaults.maxVideoBytes,
				maxOutputBytes: defaults.maxOutputBytes,
				maxDurationSeconds: defaults.maxDurationSeconds,
				maxResolution: defaults.maxVideoResolution,
				webpMuxLoader: defaults.webpMuxLoader,
				ffmpegPath: defaults.ffmpegPath,
				ffprobePath: defaults.ffprobePath,
				execFileFn: defaults.execFileFn,
				fetchFn: defaults.fetchFn
			},
			options
		)

		return await prepareVideoSticker(input, { ...merged, client: merged.client || sock })
	}

	const imageApi = Object.assign(
		/**
		 * @param {any} input
		 * @param {Record<string, any>} [options]
		 */
		async (input, options = {}) =>
			await createImageSticker(
				input,
				mergeStickerOptions(
					{
						packName: defaults.packName,
						packAuthor: defaults.packAuthor,
						emojis: defaults.emojis,
						quality: defaults.quality,
						maxBytes: defaults.maxImageBytes,
						maxDimension: defaults.maxImageDimension,
						sharpLoader: defaults.sharpLoader,
						webpMuxLoader: defaults.webpMuxLoader,
						ffmpegPath: defaults.ffmpegPath,
						execFileFn: defaults.execFileFn,
						fetchFn: defaults.fetchFn
					},
					options
				)
			),
		{
			create: async (/** @type {any} */ input, /** @type {Record<string, any>} */ options = {}) =>
				await imageApi(input, options),
			prepare: prepareImage,
			send: async (
				/** @type {string} */ jid,
				/** @type {any} */ input,
				/** @type {Record<string, any>} */ options = {}
			) => await sendImageAsStickerImpl(sock, jid, input, mergeStickerOptions(defaults, options)),
			limits: {
				maxBytes: defaults.maxImageBytes,
				maxDimension: defaults.maxImageDimension,
				dimension: STICKER_DIMENSION
			}
		}
	)

	const videoApi = Object.assign(
		/**
		 * @param {any} input
		 * @param {Record<string, any>} [options]
		 */
		async (input, options = {}) =>
			await createVideoSticker(
				input,
				mergeStickerOptions(
					{
						packName: defaults.packName,
						packAuthor: defaults.packAuthor,
						emojis: defaults.emojis,
						fps: defaults.fps,
						maxBytes: defaults.maxVideoBytes,
						maxOutputBytes: defaults.maxOutputBytes,
						maxDurationSeconds: defaults.maxDurationSeconds,
						maxResolution: defaults.maxVideoResolution,
						webpMuxLoader: defaults.webpMuxLoader,
						ffmpegPath: defaults.ffmpegPath,
						ffprobePath: defaults.ffprobePath,
						execFileFn: defaults.execFileFn,
						fetchFn: defaults.fetchFn
					},
					options
				)
			),
		{
			create: async (/** @type {any} */ input, /** @type {Record<string, any>} */ options = {}) =>
				await videoApi(input, options),
			prepare: prepareVideo,
			send: async (
				/** @type {string} */ jid,
				/** @type {any} */ input,
				/** @type {Record<string, any>} */ options = {}
			) => await sendVideoAsStickerImpl(sock, jid, input, mergeStickerOptions(defaults, options)),
			limits: {
				maxBytes: defaults.maxVideoBytes,
				maxOutputBytes: defaults.maxOutputBytes,
				maxDurationSeconds: defaults.maxDurationSeconds,
				maxResolution: defaults.maxVideoResolution,
				dimension: STICKER_DIMENSION
			}
		}
	)

	const packApi = {
		create: async (/** @type {Record<string, any>} */ options = {}) =>
			await createStickerPack(
				mergeStickerOptions(
					{
						packName: defaults.packName,
						packAuthor: defaults.packAuthor,
						emojis: defaults.emojis,
						client: sock,
						webpMuxLoader: defaults.webpMuxLoader
					},
					options
				)
			),
		import: async (/** @type {any} */ data, /** @type {Record<string, any>} */ options = {}) =>
			await importStickerPack(data, { client: sock, ...options }),
		StickerPack,
		limits: { maxStickers: DEFAULT_MAX_PACK_STICKERS }
	}

	const existingStickerNs = sock?.sticker && typeof sock.sticker === 'object' ? sock.sticker : {}
	const existingAudio = existingStickerNs.audio
	const audio =
		existingAudio && typeof existingAudio === 'function'
			? existingAudio
			: createAudioStickerApi(sock, {
					sessionSeconds: config.sessionSeconds,
					maxSessions: config.maxSessions,
					defaultPackname: defaults.packName,
					defaultAuthor: defaults.packAuthor,
					footer: config.footer
				})

	/**
	 * Installs the idempotent `sock.sendMessage` normalizer that converts non-WebP `{ sticker: ... }`
	 * payloads into valid `512x512` WebP before delegating to Baileys, while passing `{ image }`,
	 * `{ video }`, `{ audio }`, and pre-built WebP stickers through completely untouched.
	 */
	const installSendMessageNormalizer = () => {
		if (!sock || typeof sock.sendMessage !== 'function') {
			return
		}

		const current = sock.sendMessage
		if (/** @type {any} */ (current)[STICKER_SEND_NORMALIZER]) {
			return
		}

		/**
		 * @param {...any} args
		 */
		const normalizedSendMessage = async (...args) => {
			const [jid, content, options] = args

			if (
				!normalizeSendMessage ||
				!content ||
				typeof content !== 'object' ||
				Array.isArray(content) ||
				content.sticker === undefined ||
				content.sticker === null
			) {
				return await current.apply(sock, args)
			}

			const rawSticker = content.sticker
			/** @type {Buffer | null} */
			let normalizedBuffer = null
			let isAnimated = content.isAnimated

			try {
				if (Buffer.isBuffer(rawSticker) || rawSticker instanceof Uint8Array) {
					const buf = Buffer.isBuffer(rawSticker) ? rawSticker : Buffer.from(rawSticker)
					const inspected = inspectWebpBuffer(buf)
					if (inspected.valid) {
						if (isAnimated === undefined) {
							isAnimated = inspected.isAnimated
						}

						if (applyDefaultMetadataToWebp && !inspected.hasExif && (defaults.packName || defaults.packAuthor)) {
							normalizedBuffer = await applyStickerMetadata(
								buf,
								{
									packName: defaults.packName,
									packAuthor: defaults.packAuthor,
									emojis: defaults.emojis
								},
								{ webpMuxLoader: defaults.webpMuxLoader }
							)
						}
					} else {
						const detectedFormat = detectBufferFormat(buf)
						if (AUDIO_CONTAINER_FORMATS.has(detectedFormat)) {
							// Never convert audio payloads into standard stickers inside sendMessage.
							normalizedBuffer = null
						} else {
							const prepared = VIDEO_CONTAINER_FORMATS.has(detectedFormat)
								? await prepareVideo(buf, options || {})
								: await prepareImage(buf, options || {})
							normalizedBuffer = prepared.buffer
							isAnimated = prepared.isAnimated
						}
					}
				} else if (typeof rawSticker === 'string') {
					const prepared = /\.(mp4|webm|mkv|mov|avi)(\W|$)/i.test(rawSticker)
						? await prepareVideo(rawSticker, options || {})
						: await prepareImage(rawSticker, options || {})
					normalizedBuffer = prepared.buffer
					isAnimated = prepared.isAnimated
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err)
				throw new Boom(`Failed to normalize { sticker } payload into a WhatsApp WebP sticker: ${message}`, {
					statusCode: err instanceof Boom ? (err.output?.statusCode ?? 400) : 422,
					data: err instanceof Boom ? err.data : undefined
				})
			}

			if (!normalizedBuffer) {
				return await current.apply(sock, args)
			}

			const nextContent = { ...content, sticker: normalizedBuffer }
			if (isAnimated !== undefined) {
				nextContent.isAnimated = Boolean(isAnimated)
			}

			return await current.apply(sock, [jid, nextContent, options, ...args.slice(3)])
		}

		Object.defineProperty(normalizedSendMessage, STICKER_SEND_NORMALIZER, {
			value: true,
			enumerable: false
		})

		sock.sendMessage = normalizedSendMessage
	}

	installSendMessageNormalizer()

	const sticker = {
		...existingStickerNs,
		image: imageApi,
		video: videoApi,
		pack: packApi,
		metadata: {
			create: createStickerMetadata,
			buildExif: buildStickerExif,
			read: readStickerMetadata,
			apply: applyStickerMetadata,
			whatsappSupportedFields: WHATSAPP_SUPPORTED_EXIF_FIELDS,
			resolve: (/** @type {Record<string, any>} */ options = {}) => resolveMetadataDefaults(defaults, options)
		},
		audio,
		isSticker: (/** @type {any} */ buffer) => inspectWebpBuffer(buffer).valid,
		inspect: (/** @type {any} */ buffer) => assertValidWebpBuffer(buffer, { label: 'sticker buffer' }),
		defaults
	}

	return Object.assign(sock, {
		sticker,
		/**
		 * Converts and sends an image as a WhatsApp WebP sticker.
		 *
		 * @param {string} jid
		 * @param {any} input
		 * @param {Record<string, any>} [options]
		 */
		sendImageAsSticker: async (
			/** @type {string} */ jid,
			/** @type {any} */ input,
			/** @type {Record<string, any>} */ options = {}
		) => await sendImageAsStickerImpl(sock, jid, input, mergeStickerOptions(defaults, options)),
		/**
		 * Converts and sends a video as a silent animated WebP sticker (audio always stripped).
		 *
		 * @param {string} jid
		 * @param {any} input
		 * @param {Record<string, any>} [options]
		 */
		sendVideoAsSticker: async (
			/** @type {string} */ jid,
			/** @type {any} */ input,
			/** @type {Record<string, any>} */ options = {}
		) => await sendVideoAsStickerImpl(sock, jid, input, mergeStickerOptions(defaults, options)),
		/**
		 * Creates a new in-memory `StickerPack` bound to this socket.
		 *
		 * @param {Record<string, any>} [options]
		 */
		createStickerPack: async (/** @type {Record<string, any>} */ options = {}) =>
			await createStickerPack(
				mergeStickerOptions(
					{
						packName: defaults.packName,
						packAuthor: defaults.packAuthor,
						emojis: defaults.emojis,
						client: sock,
						webpMuxLoader: defaults.webpMuxLoader
					},
					options
				)
			),
		sendSticker: async (
			/** @type {string} */ jid,
			/** @type {any} */ input,
			/** @type {Record<string, any>} */ options = {}
		) => {
			const prepared = await prepareImage(input, options)
			const sendOpts = options.quoted ? { quoted: options.quoted } : undefined
			return await sock.sendMessage(
				jid,
				{
					sticker: prepared.buffer,
					isAnimated: prepared.isAnimated,
					width: prepared.width,
					height: prepared.height
				},
				sendOpts
			)
		}
	})
}

/**
 * Attaches the unified Sticker System (`sock.sticker.{image,video,pack,metadata,audio}` plus
 * `sock.sendImageAsSticker`, `sock.sendVideoAsSticker`, `sock.createStickerPack`, `sock.sendSticker`)
 * onto a Baileys socket without modifying authentication state, event emitters, or existing
 * `sock.sticker.audio` behavior. Safe to call once inside `makeWASocket`.
 *
 * @template {Record<string, any>} TSocket
 * @param {TSocket} sock
 * @param {StickerConfig} [config]
 * @returns {TSocket & { sticker: any }}
 */
export function withSticker(sock, config = {}) {
	return /** @type {any} */ (createStickerApi(sock, config))
}

export {
	DEFAULT_MAX_ANIMATED_STICKER_BYTES,
	DEFAULT_MAX_IMAGE_BYTES,
	DEFAULT_MAX_IMAGE_DIMENSION,
	DEFAULT_MAX_STICKER_VIDEO_DURATION,
	DEFAULT_MAX_VIDEO_BYTES,
	DEFAULT_MAX_VIDEO_RESOLUTION,
	STICKER_DIMENSION
}
export {
	applyStickerMetadata,
	assertValidWebpBuffer,
	buildStickerExif,
	computeStickerHash,
	createImageSticker,
	createStickerMetadata,
	createStickerPack,
	createVideoSticker,
	importStickerPack,
	inspectWebpBuffer,
	prepareImageSticker,
	prepareVideoSticker,
	readStickerMetadata,
	sendImageAsStickerImpl as sendImageAsSticker,
	sendVideoAsStickerImpl as sendVideoAsSticker,
	StickerPack,
	WHATSAPP_SUPPORTED_EXIF_FIELDS
}
