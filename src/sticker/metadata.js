// @ts-check
import { Boom } from '@hapi/boom'
import { randomUUID } from 'node:crypto'
import { injectExifRiffFallback } from './audio/exif.js'
import { assertValidWebpBuffer } from './utils.js'

export const MAX_METADATA_TEXT_LENGTH = 128
export const MAX_METADATA_LABEL_LENGTH = 256
export const MAX_METADATA_URL_LENGTH = 512
export const MAX_METADATA_TAG_COUNT = 30
export const MAX_METADATA_TAG_LENGTH = 32

/**
 * Note on WhatsApp client EXIF support:
 * Official WhatsApp clients read `sticker-pack-id`, `sticker-pack-name`, `sticker-pack-publisher`,
 * `emojis`, `android-app-store-link`, `ios-app-store-link`, and `is-avatar-sticker` from WebP EXIF JSON.
 * Extended library fields (`sticker-pack-author`, `sticker-id`, `categories`, `is-animated`, `is-video`, `is-audio`)
 * are stored non-destructively in the same EXIF JSON payload for lossless pack/library round-trips,
 * but are ignored by official WhatsApp mobile/web UIs.
 */
export const WHATSAPP_SUPPORTED_EXIF_FIELDS = Object.freeze([
	'sticker-pack-id',
	'sticker-pack-name',
	'sticker-pack-publisher',
	'emojis',
	'android-app-store-link',
	'ios-app-store-link',
	'is-avatar-sticker'
])

/**
 * @typedef {Object} StickerMetadataInput
 * @property {string} [packName]
 * @property {string} [packname] Alias for `packName` for backward compatibility.
 * @property {string} [packAuthor]
 * @property {string} [author] Alias for `packAuthor` for backward compatibility.
 * @property {string} [publisher]
 * @property {string} [packId]
 * @property {string} [stickerId]
 * @property {string[]} [emojis]
 * @property {string[]} [categories]
 * @property {boolean} [isAnimated]
 * @property {boolean} [isVideo]
 * @property {boolean} [isAudio]
 * @property {string} [mimeType]
 * @property {number} [fileLength]
 * @property {number} [width]
 * @property {number} [height]
 * @property {string} [accessibilityLabel]
 * @property {boolean} [isAvatar]
 * @property {string} [androidAppStoreLink]
 * @property {string} [iosAppStoreLink]
 */

/**
 * @typedef {Object} StickerMetadata
 * @property {string} packName
 * @property {string} packAuthor
 * @property {string} publisher
 * @property {string} packId
 * @property {string} stickerId
 * @property {string[]} emojis
 * @property {string[]} categories
 * @property {boolean} isAnimated
 * @property {boolean} isVideo
 * @property {boolean} isAudio
 * @property {'image/webp'} mimeType
 * @property {number} fileLength
 * @property {number} width
 * @property {number} height
 * @property {string} accessibilityLabel
 * @property {boolean} isAvatar
 * @property {string} androidAppStoreLink
 * @property {string} iosAppStoreLink
 */

/**
 * Validates and normalizes a string metadata field.
 *
 * @param {unknown} value
 * @param {string} fieldName
 * @param {number} maxLength
 * @returns {string}
 */
function validateMetadataString(value, fieldName, maxLength) {
	if (value === undefined || value === null) {
		return ''
	}

	if (typeof value !== 'string') {
		throw new Boom(`Invalid sticker metadata "${fieldName}": expected a string`, { statusCode: 400 })
	}

	// Reject ASCII control characters (0x00-0x1F, 0x7F)
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i)
		if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) {
			throw new Boom(`Invalid sticker metadata "${fieldName}": control characters are not allowed`, {
				statusCode: 400
			})
		}
	}

	const trimmed = value.trim()
	if (trimmed.length > maxLength) {
		throw new Boom(
			`Invalid sticker metadata "${fieldName}": length (${trimmed.length}) exceeds maximum limit of ${maxLength} characters`,
			{ statusCode: 400 }
		)
	}

	return trimmed
}

/**
 * Validates a string array metadata field (`emojis`, `categories`).
 *
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {string[]}
 */
function validateStringTagArray(value, fieldName) {
	if (value === undefined || value === null) {
		return []
	}

	if (!Array.isArray(value)) {
		throw new Boom(`Invalid sticker metadata "${fieldName}": expected an array of strings`, {
			statusCode: 400
		})
	}

	if (value.length > MAX_METADATA_TAG_COUNT) {
		throw new Boom(
			`Invalid sticker metadata "${fieldName}": count (${value.length}) exceeds maximum of ${MAX_METADATA_TAG_COUNT} items`,
			{ statusCode: 400 }
		)
	}

	/** @type {string[]} */
	const result = []
	for (const item of value) {
		if (typeof item !== 'string') {
			throw new Boom(`Invalid sticker metadata "${fieldName}": every item must be a string`, {
				statusCode: 400
			})
		}

		const cleaned = validateMetadataString(item, fieldName, MAX_METADATA_TAG_LENGTH)
		if (cleaned && !result.includes(cleaned)) {
			result.push(cleaned)
		}
	}

	return result
}

/**
 * Validates an optional non-negative integer field (`width`, `height`, `fileLength`).
 *
 * @param {unknown} value
 * @param {string} fieldName
 * @param {{ min?: number, max?: number, defaultValue?: number }} [bounds]
 * @returns {number}
 */
function validateOptionalInt(value, fieldName, bounds = {}) {
	const { min = 0, max = 100 * 1024 * 1024, defaultValue = 0 } = bounds
	if (value === undefined || value === null) {
		return defaultValue
	}

	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
		throw new Boom(`Invalid sticker metadata "${fieldName}": expected an integer between ${min} and ${max}`, {
			statusCode: 400
		})
	}

	return value
}

/**
 * Validates an optional boolean field.
 *
 * @param {unknown} value
 * @param {string} fieldName
 * @param {boolean} [defaultValue]
 * @returns {boolean}
 */
function validateOptionalBoolean(value, fieldName, defaultValue = false) {
	if (value === undefined || value === null) {
		return defaultValue
	}

	if (typeof value !== 'boolean') {
		throw new Boom(`Invalid sticker metadata "${fieldName}": expected a boolean`, { statusCode: 400 })
	}

	return value
}

/**
 * Creates a validated, normalized `StickerMetadata` object.
 *
 * @param {StickerMetadataInput} [options]
 * @param {{
 *   requirePackName?: boolean,
 *   autoGenerateIds?: boolean
 * }} [validationOptions]
 * @returns {StickerMetadata}
 */
export function createStickerMetadata(options = {}, validationOptions = {}) {
	if (options === null || typeof options !== 'object' || Array.isArray(options)) {
		throw new Boom('Invalid sticker metadata: expected a plain metadata object', { statusCode: 400 })
	}

	const rawPackName = options.packName ?? options.packname
	const rawPackAuthor = options.packAuthor ?? options.author
	const packName = validateMetadataString(rawPackName, 'packName', MAX_METADATA_TEXT_LENGTH)
	const packAuthor = validateMetadataString(rawPackAuthor, 'packAuthor', MAX_METADATA_TEXT_LENGTH)
	const explicitPublisher = validateMetadataString(options.publisher, 'publisher', MAX_METADATA_TEXT_LENGTH)
	const publisher = explicitPublisher || packAuthor

	if (validationOptions.requirePackName && !packName) {
		throw new Boom('Invalid sticker metadata: "packName" cannot be empty', { statusCode: 400 })
	}

	const autoIds = validationOptions.autoGenerateIds ?? false
	const rawPackId = validateMetadataString(options.packId, 'packId', MAX_METADATA_TEXT_LENGTH)
	const rawStickerId = validateMetadataString(options.stickerId, 'stickerId', MAX_METADATA_TEXT_LENGTH)

	const packId = rawPackId || (autoIds ? `com.bailyes2k26.pack.${randomUUID()}` : '')
	const stickerId = rawStickerId || (autoIds ? `sticker-${randomUUID()}` : '')

	const emojis = validateStringTagArray(options.emojis, 'emojis')
	const categories = validateStringTagArray(options.categories, 'categories')

	if (options.mimeType !== undefined && options.mimeType !== null) {
		if (typeof options.mimeType !== 'string' || options.mimeType.trim().toLowerCase() !== 'image/webp') {
			throw new Boom('Invalid sticker metadata "mimeType": WhatsApp stickers must use "image/webp"', {
				statusCode: 400
			})
		}
	}

	const isVideo = validateOptionalBoolean(options.isVideo, 'isVideo', false)
	const isAnimated = validateOptionalBoolean(options.isAnimated, 'isAnimated', isVideo)
	const isAudio = validateOptionalBoolean(options.isAudio, 'isAudio', false)
	const isAvatar = validateOptionalBoolean(options.isAvatar, 'isAvatar', false)

	const fileLength = validateOptionalInt(options.fileLength, 'fileLength', { min: 0, max: 100 * 1024 * 1024 })
	const width = validateOptionalInt(options.width, 'width', { min: 0, max: 8192 })
	const height = validateOptionalInt(options.height, 'height', { min: 0, max: 8192 })

	const accessibilityLabel = validateMetadataString(
		options.accessibilityLabel,
		'accessibilityLabel',
		MAX_METADATA_LABEL_LENGTH
	)
	const androidAppStoreLink = validateMetadataString(
		options.androidAppStoreLink,
		'androidAppStoreLink',
		MAX_METADATA_URL_LENGTH
	)
	const iosAppStoreLink = validateMetadataString(options.iosAppStoreLink, 'iosAppStoreLink', MAX_METADATA_URL_LENGTH)

	if (androidAppStoreLink && !/^https?:\/\//i.test(androidAppStoreLink)) {
		throw new Boom('Invalid sticker metadata "androidAppStoreLink": expected an http(s) URL', {
			statusCode: 400
		})
	}

	if (iosAppStoreLink && !/^https?:\/\//i.test(iosAppStoreLink)) {
		throw new Boom('Invalid sticker metadata "iosAppStoreLink": expected an http(s) URL', {
			statusCode: 400
		})
	}

	return {
		packName,
		packAuthor,
		publisher,
		packId,
		stickerId,
		emojis,
		categories,
		isAnimated,
		isVideo,
		isAudio,
		mimeType: 'image/webp',
		fileLength,
		width,
		height,
		accessibilityLabel,
		isAvatar,
		androidAppStoreLink,
		iosAppStoreLink
	}
}

/**
 * Builds a spec-compliant WhatsApp Little-Endian TIFF/EXIF binary payload from sticker metadata.
 *
 * @param {StickerMetadataInput} [metadataInput]
 * @returns {Buffer}
 */
export function buildStickerExif(metadataInput = {}) {
	const meta = createStickerMetadata(metadataInput)
	const effectivePackId = meta.packId || 'com.bailyes2k26.sticker'
	const effectivePublisher = meta.publisher || meta.packAuthor
	const effectiveEmojis = meta.emojis.length > 0 ? meta.emojis : meta.categories

	/** @type {Record<string, any>} */
	const jsonPayload = {
		'sticker-pack-id': effectivePackId,
		'sticker-pack-name': meta.packName,
		'sticker-pack-publisher': effectivePublisher,
		emojis: effectiveEmojis
	}

	if (meta.packAuthor) {
		jsonPayload['sticker-pack-author'] = meta.packAuthor
	}

	if (meta.stickerId) {
		jsonPayload['sticker-id'] = meta.stickerId
	}

	if (meta.categories.length > 0) {
		jsonPayload.categories = meta.categories
	}

	if (meta.androidAppStoreLink) {
		jsonPayload['android-app-store-link'] = meta.androidAppStoreLink
	}

	if (meta.iosAppStoreLink) {
		jsonPayload['ios-app-store-link'] = meta.iosAppStoreLink
	}

	if (meta.accessibilityLabel) {
		jsonPayload['accessibility-label'] = meta.accessibilityLabel
	}

	if (meta.isAvatar) {
		jsonPayload['is-avatar-sticker'] = 1
	}

	jsonPayload['is-animated'] = meta.isAnimated
	jsonPayload['is-video'] = meta.isVideo
	jsonPayload['is-audio'] = meta.isAudio

	const tiffHeader = Buffer.from([
		0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16,
		0x00, 0x00, 0x00
	])
	const jsonBytes = Buffer.from(JSON.stringify(jsonPayload), 'utf-8')
	const exif = Buffer.concat([tiffHeader, jsonBytes])
	exif.writeUInt32LE(jsonBytes.length, 14)
	return exif
}

/**
 * Extracts raw EXIF JSON payload from a validated WebP buffer if an `EXIF` chunk exists.
 *
 * @param {Buffer} webpBuffer
 * @returns {Record<string, any> | null}
 */
function parseRawWebpExifJson(webpBuffer) {
	let offset = 12
	const limit = Math.min(webpBuffer.length, webpBuffer.readUInt32LE(4) + 8)

	while (offset + 8 <= limit) {
		const id = webpBuffer.toString('ascii', offset, offset + 4)
		const size = webpBuffer.readUInt32LE(offset + 4)
		const dataStart = offset + 8
		const dataEnd = Math.min(limit, dataStart + size)

		if (id === 'EXIF' && dataEnd > dataStart) {
			const raw = webpBuffer.subarray(dataStart, dataEnd)
			// Prefer standard 22-byte WhatsApp TIFF header when present
			if (raw.length > 22 && raw[10] === 0x41 && raw[11] === 0x57) {
				const declaredLen = raw.readUInt32LE(14)
				const sliceEnd = Math.min(raw.length, 22 + declaredLen)
				try {
					return JSON.parse(raw.subarray(22, sliceEnd).toString('utf-8'))
				} catch {
					// fall through to generic brace search
				}
			}

			const braceIdx = raw.indexOf(0x7b)
			if (braceIdx !== -1) {
				try {
					return JSON.parse(raw.subarray(braceIdx).toString('utf-8'))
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

/**
 * Reads both binary properties (`width`, `height`, `fileLength`, `isAnimated`, `mimeType`)
 * and embedded EXIF JSON fields from a WebP sticker buffer.
 * Throws a 400 `Boom` error if `buffer` is not a valid WebP binary.
 *
 * @param {Buffer | Uint8Array} buffer
 * @returns {StickerMetadata & { hasExif: boolean, rawExif: Record<string, any> | null }}
 */
export function readStickerMetadata(buffer) {
	const inspected = assertValidWebpBuffer(buffer, { label: 'sticker buffer' })
	const rawExif = parseRawWebpExifJson(inspected.buffer)

	const safeString = (/** @type {unknown} */ val, /** @type {number} */ max) =>
		typeof val === 'string'
			? val
					.replace(/[\x00-\x1f\x7f]/g, '')
					.trim()
					.slice(0, max)
			: ''

	const safeTags = (/** @type {unknown} */ val) =>
		Array.isArray(val)
			? val
					.filter(item => typeof item === 'string')
					.map(item =>
						item
							.replace(/[\x00-\x1f\x7f]/g, '')
							.trim()
							.slice(0, MAX_METADATA_TAG_LENGTH)
					)
					.filter(Boolean)
					.slice(0, MAX_METADATA_TAG_COUNT)
			: []

	const packId = safeString(rawExif?.['sticker-pack-id'], MAX_METADATA_TEXT_LENGTH)
	const packName = safeString(rawExif?.['sticker-pack-name'], MAX_METADATA_TEXT_LENGTH)
	const publisher = safeString(rawExif?.['sticker-pack-publisher'], MAX_METADATA_TEXT_LENGTH)
	const packAuthor = safeString(rawExif?.['sticker-pack-author'], MAX_METADATA_TEXT_LENGTH) || publisher
	const stickerId = safeString(rawExif?.['sticker-id'], MAX_METADATA_TEXT_LENGTH)
	const emojis = safeTags(rawExif?.emojis)
	const categories = safeTags(rawExif?.categories)
	const accessibilityLabel = safeString(rawExif?.['accessibility-label'], MAX_METADATA_LABEL_LENGTH)
	const androidAppStoreLink = safeString(rawExif?.['android-app-store-link'], MAX_METADATA_URL_LENGTH)
	const iosAppStoreLink = safeString(rawExif?.['ios-app-store-link'], MAX_METADATA_URL_LENGTH)
	const isAvatar = Boolean(rawExif?.['is-avatar-sticker'])
	const isVideo = typeof rawExif?.['is-video'] === 'boolean' ? rawExif['is-video'] : false
	const isAudio = typeof rawExif?.['is-audio'] === 'boolean' ? rawExif['is-audio'] : false

	return {
		packName,
		packAuthor,
		publisher: publisher || packAuthor,
		packId,
		stickerId,
		emojis,
		categories,
		isAnimated: inspected.isAnimated,
		isVideo,
		isAudio,
		mimeType: 'image/webp',
		fileLength: inspected.fileLength,
		width: inspected.width,
		height: inspected.height,
		accessibilityLabel,
		isAvatar,
		androidAppStoreLink,
		iosAppStoreLink,
		hasExif: Boolean(rawExif),
		rawExif
	}
}

/**
 * Applies validated sticker metadata (EXIF) onto a valid WebP buffer without corrupting
 * image or animation frames. Preserves existing EXIF fields unless explicitly overridden
 * (when `preserveExisting !== false`).
 *
 * @param {Buffer | Uint8Array} buffer
 * @param {StickerMetadataInput} metadataInput
 * @param {{
 *   preserveExisting?: boolean,
 *   allowRiffFallback?: boolean,
 *   webpMuxLoader?: () => Promise<any>
 * }} [options]
 * @returns {Promise<Buffer>}
 */
export async function applyStickerMetadata(buffer, metadataInput, options = {}) {
	if (metadataInput === null || typeof metadataInput !== 'object' || Array.isArray(metadataInput)) {
		throw new Boom('Invalid sticker metadata: expected a plain metadata object', { statusCode: 400 })
	}

	// Validate incoming fields strictly first
	const validatedInput = createStickerMetadata(metadataInput)
	const existing = readStickerMetadata(buffer)
	const preserve = options.preserveExisting ?? true

	const hasOwn = (/** @type {string} */ key) =>
		Object.prototype.hasOwnProperty.call(metadataInput, key) &&
		metadataInput[/** @type {keyof StickerMetadataInput} */ (key)] !== undefined

	/** @type {StickerMetadataInput} */
	const mergedInput = preserve
		? {
				packName: hasOwn('packName') || hasOwn('packname') ? validatedInput.packName : existing.packName,
				packAuthor: hasOwn('packAuthor') || hasOwn('author') ? validatedInput.packAuthor : existing.packAuthor,
				publisher: hasOwn('publisher')
					? validatedInput.publisher
					: hasOwn('packAuthor') || hasOwn('author')
						? validatedInput.packAuthor
						: existing.publisher,
				packId: hasOwn('packId') ? validatedInput.packId : existing.packId,
				stickerId: hasOwn('stickerId') ? validatedInput.stickerId : existing.stickerId,
				emojis: hasOwn('emojis') ? validatedInput.emojis : existing.emojis,
				categories: hasOwn('categories') ? validatedInput.categories : existing.categories,
				isAnimated: existing.isAnimated,
				isVideo: hasOwn('isVideo') ? validatedInput.isVideo : existing.isVideo,
				isAudio: hasOwn('isAudio') ? validatedInput.isAudio : existing.isAudio,
				accessibilityLabel: hasOwn('accessibilityLabel')
					? validatedInput.accessibilityLabel
					: existing.accessibilityLabel,
				isAvatar: hasOwn('isAvatar') ? validatedInput.isAvatar : existing.isAvatar,
				androidAppStoreLink: hasOwn('androidAppStoreLink')
					? validatedInput.androidAppStoreLink
					: existing.androidAppStoreLink,
				iosAppStoreLink: hasOwn('iosAppStoreLink') ? validatedInput.iosAppStoreLink : existing.iosAppStoreLink,
				width: existing.width,
				height: existing.height,
				mimeType: 'image/webp'
			}
		: {
				...validatedInput,
				isAnimated: existing.isAnimated,
				width: existing.width,
				height: existing.height,
				mimeType: 'image/webp'
			}

	const exifBytes = buildStickerExif(mergedInput)
	const webpBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
	const allowRiffFallback = options.allowRiffFallback ?? true

	const loadWebpMux =
		options.webpMuxLoader ||
		(() => {
			const spec = 'node-webpmux'
			return import(spec)
		})

	/** @type {Error | null} */
	let muxError = null

	try {
		const mod = await loadWebpMux()
		const WebpMux = mod?.default || mod
		if (WebpMux?.Image) {
			const img = new WebpMux.Image()
			await img.load(webpBuffer)
			img.exif = exifBytes
			const saved = await img.save(null)
			if (Buffer.isBuffer(saved)) {
				const verified = assertValidWebpBuffer(saved, { label: 'EXIF-tagged WebP' })
				return verified.buffer
			}
		}
	} catch (err) {
		muxError = err instanceof Error ? err : new Error(String(err))
	}

	if (!allowRiffFallback) {
		throw new Boom(`Failed to write WebP EXIF metadata via node-webpmux${muxError ? `: ${muxError.message}` : ''}`, {
			statusCode: 500
		})
	}

	const fallbackOut = injectExifRiffFallback(webpBuffer, exifBytes)
	const verifiedFallback = assertValidWebpBuffer(fallbackOut, { label: 'EXIF-tagged WebP (RIFF fallback)' })
	return verifiedFallback.buffer
}
