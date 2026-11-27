// @ts-check
import { Boom } from '@hapi/boom'
import { createHash, randomUUID } from 'node:crypto'
import { prepareImageSticker } from './image.js'
import {
	applyStickerMetadata,
	createStickerMetadata,
	MAX_METADATA_LABEL_LENGTH,
	readStickerMetadata
} from './metadata.js'
import { assertValidWebpBuffer, computeStickerHash, inspectWebpBuffer, resolveStickerMediaInput } from './utils.js'
import { prepareVideoSticker } from './video.js'

export const STICKER_PACK_EXPORT_VERSION = 1
export const DEFAULT_MAX_PACK_STICKERS = 30

const VIDEO_CONTAINER_FORMATS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi'])
const IMAGE_CONTAINER_FORMATS = new Set(['jpeg', 'png'])
const AUDIO_CONTAINER_FORMATS = new Set(['ogg', 'mp3', 'wav'])

const PACK_PROTOCOL_LIMITATION_NOTE =
	'Local StickerPack embeds identical WhatsApp EXIF pack metadata (sticker-pack-id, sticker-pack-name, sticker-pack-publisher) ' +
	'into every WebP sticker so individual stickers display unified pack attribution in WhatsApp. ' +
	'Creating a local StickerPack does NOT automatically register an installable sticker pack in WhatsApp Sticker Store/Tray.'

/**
 * @typedef {'skip' | 'error' | 'replace' | 'allow'} DuplicateStickerPolicy
 */

/**
 * @typedef {Object} StickerPackItem
 * @property {string} stickerId
 * @property {string} fileName
 * @property {Buffer} buffer
 * @property {import('./metadata.js').StickerMetadata} metadata
 * @property {boolean} isAnimated
 * @property {boolean} isVideo
 * @property {number} width
 * @property {number} height
 * @property {number} fileLength
 * @property {string} sha256
 * @property {string} visualHash
 */

/**
 * @typedef {Object} StickerPackOptions
 * @property {string} [name]
 * @property {string} [packName]
 * @property {string} [author]
 * @property {string} [packAuthor]
 * @property {string} [publisher]
 * @property {string} [packId]
 * @property {string} [description]
 * @property {string[]} [emojis]
 * @property {string[]} [categories]
 * @property {string} [androidAppStoreLink]
 * @property {string} [iosAppStoreLink]
 * @property {number} [maxStickers]
 * @property {DuplicateStickerPolicy} [deduplicate]
 * @property {any} [client]
 */

/**
 * Clones a `StickerPackItem` so callers cannot accidentally mutate internal buffers or metadata arrays.
 *
 * @param {StickerPackItem} entry
 * @returns {StickerPackItem}
 */
function clonePackItem(entry) {
	return {
		stickerId: entry.stickerId,
		fileName: entry.fileName,
		buffer: Buffer.from(entry.buffer),
		metadata: {
			...entry.metadata,
			emojis: [...entry.metadata.emojis],
			categories: [...entry.metadata.categories]
		},
		isAnimated: entry.isAnimated,
		isVideo: entry.isVideo,
		width: entry.width,
		height: entry.height,
		fileLength: entry.fileLength,
		sha256: entry.sha256,
		visualHash: entry.visualHash
	}
}

/**
 * Validates `DuplicateStickerPolicy`.
 *
 * @param {unknown} policy
 * @returns {DuplicateStickerPolicy}
 */
function validateDuplicatePolicy(policy) {
	if (policy === undefined || policy === null) return 'skip'
	if (policy === 'skip' || policy === 'error' || policy === 'replace' || policy === 'allow') {
		return policy
	}

	throw new Boom('Invalid duplicate policy: expected "skip", "error", "replace", or "allow"', { statusCode: 400 })
}

/**
 * Validates optional pack description string.
 *
 * @param {unknown} desc
 * @returns {string}
 */
function validatePackDescription(desc) {
	if (desc === undefined || desc === null) return ''
	if (typeof desc !== 'string') {
		throw new Boom('Invalid sticker pack "description": expected a string', { statusCode: 400 })
	}

	if (/[\x00-\x1f\x7f]/.test(desc)) {
		throw new Boom('Invalid sticker pack "description": control characters are not allowed', {
			statusCode: 400
		})
	}

	const trimmed = desc.trim()
	if (trimmed.length > MAX_METADATA_LABEL_LENGTH) {
		throw new Boom(
			`Invalid sticker pack "description": length (${trimmed.length}) exceeds maximum limit of ${MAX_METADATA_LABEL_LENGTH} characters`,
			{ statusCode: 400 }
		)
	}

	return trimmed
}

/**
 * Represents a structured collection of WhatsApp WebP stickers (static photos and/or silent animated videos)
 * sharing unified pack identity and lossless per-sticker metadata.
 */
export class StickerPack {
	/**
	 * @param {StickerPackOptions} options
	 */
	constructor(options = {}) {
		if (!options || typeof options !== 'object' || Array.isArray(options)) {
			throw new Boom('Invalid sticker pack options: expected an options object', { statusCode: 400 })
		}

		const baseMeta = createStickerMetadata(
			{
				packName: options.packName ?? options.name,
				packAuthor: options.packAuthor ?? options.author,
				publisher: options.publisher,
				packId: options.packId,
				emojis: options.emojis,
				categories: options.categories,
				androidAppStoreLink: options.androidAppStoreLink,
				iosAppStoreLink: options.iosAppStoreLink
			},
			{
				requirePackName: true,
				autoGenerateIds: true
			}
		)

		const maxStickers = options.maxStickers ?? DEFAULT_MAX_PACK_STICKERS
		if (typeof maxStickers !== 'number' || !Number.isInteger(maxStickers) || maxStickers < 1 || maxStickers > 500) {
			throw new Boom('Invalid "maxStickers": expected an integer between 1 and 500', { statusCode: 400 })
		}

		/** @type {string} */
		this.packId = baseMeta.packId
		/** @type {string} */
		this.packName = baseMeta.packName
		/** @type {string} */
		this.packAuthor = baseMeta.packAuthor
		/** @type {string} */
		this.publisher = baseMeta.publisher
		/** @type {string} */
		this.description = validatePackDescription(options.description)
		/** @type {string[]} */
		this.defaultEmojis = [...baseMeta.emojis]
		/** @type {string[]} */
		this.defaultCategories = [...baseMeta.categories]
		/** @type {string} */
		this.androidAppStoreLink = baseMeta.androidAppStoreLink
		/** @type {string} */
		this.iosAppStoreLink = baseMeta.iosAppStoreLink
		/** @type {number} */
		this.maxStickers = maxStickers
		/** @type {DuplicateStickerPolicy} */
		this.deduplicate = validateDuplicatePolicy(options.deduplicate)
		/** @type {any} */
		this._client = options.client || null
		/** @type {StickerPackItem[]} */
		this._items = []
	}

	/**
	 * Current number of stickers in the pack.
	 *
	 * @returns {number}
	 */
	get size() {
		return this._items.length
	}

	/**
	 * Returns pack-level metadata summary.
	 */
	getInfo() {
		return {
			packId: this.packId,
			packName: this.packName,
			packAuthor: this.packAuthor,
			publisher: this.publisher,
			description: this.description,
			emojis: [...this.defaultEmojis],
			categories: [...this.defaultCategories],
			androidAppStoreLink: this.androidAppStoreLink,
			iosAppStoreLink: this.iosAppStoreLink,
			maxStickers: this.maxStickers,
			deduplicate: this.deduplicate,
			stickerCount: this._items.length
		}
	}

	/**
	 * Adds a photo, silent video, or existing WebP sticker into the pack, converting it to a valid
	 * `512x512` WebP sticker if needed, applying pack & per-sticker metadata without losing existing
	 * sticker fields, and enforcing the pack's duplicate policy.
	 *
	 * @param {any} input
	 * @param {{
	 *   stickerId?: string,
	 *   emojis?: string[],
	 *   categories?: string[],
	 *   accessibilityLabel?: string,
	 *   isAvatar?: boolean,
	 *   type?: 'auto' | 'image' | 'video',
	 *   onDuplicate?: DuplicateStickerPolicy,
	 *   crop?: boolean,
	 *   quality?: number,
	 *   fps?: number,
	 *   trim?: boolean,
	 *   maxBytes?: number,
	 *   maxDurationSeconds?: number,
	 *   maxOutputBytes?: number,
	 *   sharpLoader?: () => Promise<any>,
	 *   webpMuxLoader?: () => Promise<any>,
	 *   ffmpegPath?: string,
	 *   ffprobePath?: string,
	 *   execFileFn?: import('node:child_process').execFile,
	 *   fetchFn?: typeof fetch,
	 *   baileys?: import('./audio/media.js').ResolvedBaileysExports
	 * }} [options]
	 * @returns {Promise<{ added: boolean, duplicate: boolean, replaced: boolean, sticker: StickerPackItem }>}
	 */
	async addSticker(input, options = {}) {
		const policy = options.onDuplicate !== undefined ? validateDuplicatePolicy(options.onDuplicate) : this.deduplicate

		const resolved = await resolveStickerMediaInput(input, {
			client: this._client,
			maxBytes: options.maxBytes,
			label: 'pack sticker input',
			baileys: options.baileys,
			fetchFn: options.fetchFn
		})

		if (AUDIO_CONTAINER_FORMATS.has(resolved.format)) {
			throw new Boom(
				`Cannot add audio file ("${resolved.format}") to StickerPack: packs only accept image or silent video stickers`,
				{ statusCode: 415 }
			)
		}

		// Preserve existing per-sticker metadata if input is already a valid WebP
		/** @type {Partial<import('./metadata.js').StickerMetadata> | null} */
		let existingWebpMeta = null
		if (resolved.format === 'webp') {
			const inspected = inspectWebpBuffer(resolved.buffer)
			if (!inspected.valid) {
				throw new Boom(`Invalid WebP sticker added to pack: ${inspected.reason || 'corrupt WebP'}`, {
					statusCode: 400
				})
			}

			existingWebpMeta = readStickerMetadata(resolved.buffer)
			if (existingWebpMeta.isAudio) {
				throw new Boom('Cannot add an audio-flagged payload into standard StickerPack', {
					statusCode: 415
				})
			}
		}

		const mode = options.type || 'auto'
		const treatAsVideo =
			mode === 'video' ||
			(mode === 'auto' &&
				(VIDEO_CONTAINER_FORMATS.has(resolved.format) ||
					(resolved.format === 'webp' && Boolean(existingWebpMeta?.isAnimated && existingWebpMeta?.isVideo))))

		if (mode === 'image' && VIDEO_CONTAINER_FORMATS.has(resolved.format)) {
			throw new Boom(`Cannot process "${resolved.format}" video as image sticker in pack`, {
				statusCode: 415
			})
		}

		if (mode === 'video' && IMAGE_CONTAINER_FORMATS.has(resolved.format)) {
			throw new Boom(`Cannot process static "${resolved.format}" image as video sticker in pack`, {
				statusCode: 415
			})
		}

		/** @type {Buffer} */
		let baseWebpBuffer
		let isVideoFlag = false

		if (treatAsVideo) {
			const preparedVid = await prepareVideoSticker(resolved.buffer, {
				crop: options.crop,
				quality: options.quality,
				fps: options.fps,
				trim: options.trim,
				maxBytes: options.maxBytes,
				maxDurationSeconds: options.maxDurationSeconds,
				maxOutputBytes: options.maxOutputBytes,
				webpMuxLoader: options.webpMuxLoader,
				ffmpegPath: options.ffmpegPath,
				ffprobePath: options.ffprobePath,
				execFileFn: options.execFileFn
			})
			baseWebpBuffer = preparedVid.buffer
			isVideoFlag = true
		} else if (
			IMAGE_CONTAINER_FORMATS.has(resolved.format) ||
			resolved.format === 'webp' ||
			resolved.format === 'gif'
		) {
			const preparedImg = await prepareImageSticker(resolved.buffer, {
				crop: options.crop,
				quality: options.quality,
				maxBytes: options.maxBytes,
				sharpLoader: options.sharpLoader,
				webpMuxLoader: options.webpMuxLoader,
				ffmpegPath: options.ffmpegPath,
				execFileFn: options.execFileFn
			})
			baseWebpBuffer = preparedImg.buffer
			isVideoFlag = Boolean(existingWebpMeta?.isVideo)
		} else {
			throw new Boom(
				'Unsupported or corrupted sticker input format: expected JPEG, PNG, WebP, GIF, or supported video container',
				{ statusCode: 415 }
			)
		}

		const candidateHashes = computeStickerHash(baseWebpBuffer)
		const existingIdx = this._items.findIndex(item => item.visualHash === candidateHashes.visualHash)

		if (existingIdx !== -1 && policy !== 'allow') {
			const existingEntry = /** @type {StickerPackItem} */ (this._items[existingIdx])
			if (policy === 'skip') {
				return {
					added: false,
					duplicate: true,
					replaced: false,
					sticker: clonePackItem(existingEntry)
				}
			}

			if (policy === 'error') {
				throw new Boom(
					`Duplicate sticker detected in pack "${this.packName}" (matches stickerId "${existingEntry.stickerId}")`,
					{ statusCode: 409, data: { stickerId: existingEntry.stickerId, visualHash: candidateHashes.visualHash } }
				)
			}
		}

		if ((existingIdx === -1 || policy === 'allow') && this._items.length >= this.maxStickers) {
			throw new Boom(
				`Sticker pack "${this.packName}" has reached its maximum capacity of ${this.maxStickers} stickers`,
				{ statusCode: 400 }
			)
		}

		const previousForMerge =
			existingIdx !== -1 && policy === 'replace' ? this._items[existingIdx]?.metadata : existingWebpMeta

		const resolvedStickerId = options.stickerId || previousForMerge?.stickerId || `sticker-${randomUUID()}`

		const resolvedEmojis =
			options.emojis ??
			(previousForMerge?.emojis && previousForMerge.emojis.length > 0 ? previousForMerge.emojis : this.defaultEmojis)

		const resolvedCategories =
			options.categories ??
			(previousForMerge?.categories && previousForMerge.categories.length > 0
				? previousForMerge.categories
				: this.defaultCategories)

		const resolvedLabel = options.accessibilityLabel ?? previousForMerge?.accessibilityLabel ?? ''

		const resolvedAvatar = options.isAvatar ?? previousForMerge?.isAvatar ?? false

		const taggedBuffer = await applyStickerMetadata(
			baseWebpBuffer,
			{
				packId: this.packId,
				packName: this.packName,
				packAuthor: this.packAuthor,
				publisher: this.publisher,
				stickerId: resolvedStickerId,
				emojis: resolvedEmojis,
				categories: resolvedCategories,
				accessibilityLabel: resolvedLabel,
				isAvatar: resolvedAvatar,
				isVideo: isVideoFlag,
				isAudio: false,
				androidAppStoreLink: this.androidAppStoreLink,
				iosAppStoreLink: this.iosAppStoreLink
			},
			{
				preserveExisting: false,
				webpMuxLoader: options.webpMuxLoader
			}
		)

		const finalMeta = readStickerMetadata(taggedBuffer)
		const finalHashes = computeStickerHash(taggedBuffer)
		const safeBaseName = finalMeta.stickerId.replace(/[^a-zA-Z0-9_-]/g, '_') || `sticker_${this._items.length + 1}`

		/** @type {StickerPackItem} */
		const item = {
			stickerId: finalMeta.stickerId || resolvedStickerId,
			fileName: `${safeBaseName}.webp`,
			buffer: taggedBuffer,
			metadata: finalMeta,
			isAnimated: finalMeta.isAnimated,
			isVideo: finalMeta.isVideo,
			width: finalMeta.width,
			height: finalMeta.height,
			fileLength: finalMeta.fileLength,
			sha256: finalHashes.sha256,
			visualHash: finalHashes.visualHash
		}

		if (existingIdx !== -1 && policy === 'replace') {
			this._items[existingIdx] = item
			return {
				added: false,
				duplicate: true,
				replaced: true,
				sticker: clonePackItem(item)
			}
		}

		this._items.push(item)
		return {
			added: true,
			duplicate: false,
			replaced: false,
			sticker: clonePackItem(item)
		}
	}

	/**
	 * Returns a safe cloned list of all stickers currently in the pack.
	 *
	 * @returns {Promise<StickerPackItem[]>}
	 */
	async getStickers() {
		return this._items.map(clonePackItem)
	}

	/**
	 * Retrieves a single sticker by `stickerId` or numeric index, or `null` if not found.
	 *
	 * @param {string | number} idOrIndex
	 * @returns {StickerPackItem | null}
	 */
	getSticker(idOrIndex) {
		if (typeof idOrIndex === 'number') {
			const item = this._items[idOrIndex]
			return item ? clonePackItem(item) : null
		}

		const found = this._items.find(s => s.stickerId === idOrIndex)
		return found ? clonePackItem(found) : null
	}

	/**
	 * Removes a sticker by `stickerId`.
	 *
	 * @param {string} stickerId
	 * @returns {boolean}
	 */
	removeSticker(stickerId) {
		const idx = this._items.findIndex(s => s.stickerId === stickerId)
		if (idx === -1) return false
		this._items.splice(idx, 1)
		return true
	}

	/**
	 * Updates pack-level metadata and reprocesses all stickers in the pack so their embedded EXIF
	 * reflects the new pack identity without losing any per-sticker metadata (`stickerId`, `emojis`,
	 * `categories`, `accessibilityLabel`, `isVideo`, `isAnimated`).
	 *
	 * @param {{
	 *   name?: string,
	 *   packName?: string,
	 *   author?: string,
	 *   packAuthor?: string,
	 *   publisher?: string,
	 *   packId?: string,
	 *   description?: string,
	 *   emojis?: string[],
	 *   categories?: string[],
	 *   androidAppStoreLink?: string,
	 *   iosAppStoreLink?: string
	 * }} patch
	 * @param {{ webpMuxLoader?: () => Promise<any> }} [options]
	 */
	async updateMetadata(patch, options = {}) {
		if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
			throw new Boom('Invalid metadata patch: expected an object', { statusCode: 400 })
		}

		const nextPackName = patch.packName ?? patch.name ?? this.packName
		const nextPackAuthor = patch.packAuthor ?? patch.author ?? this.packAuthor
		const nextPublisher =
			patch.publisher !== undefined
				? patch.publisher
				: patch.packAuthor !== undefined || patch.author !== undefined
					? nextPackAuthor
					: this.publisher

		const validated = createStickerMetadata(
			{
				packId: patch.packId ?? this.packId,
				packName: nextPackName,
				packAuthor: nextPackAuthor,
				publisher: nextPublisher,
				emojis: patch.emojis ?? this.defaultEmojis,
				categories: patch.categories ?? this.defaultCategories,
				androidAppStoreLink: patch.androidAppStoreLink ?? this.androidAppStoreLink,
				iosAppStoreLink: patch.iosAppStoreLink ?? this.iosAppStoreLink
			},
			{ requirePackName: true }
		)

		const nextDescription =
			patch.description !== undefined ? validatePackDescription(patch.description) : this.description

		this.packId = validated.packId
		this.packName = validated.packName
		this.packAuthor = validated.packAuthor
		this.publisher = validated.publisher
		this.description = nextDescription
		this.defaultEmojis = [...validated.emojis]
		this.defaultCategories = [...validated.categories]
		this.androidAppStoreLink = validated.androidAppStoreLink
		this.iosAppStoreLink = validated.iosAppStoreLink

		for (let i = 0; i < this._items.length; i++) {
			const entry = /** @type {StickerPackItem} */ (this._items[i])
			const retagged = await applyStickerMetadata(
				entry.buffer,
				{
					packId: this.packId,
					packName: this.packName,
					packAuthor: this.packAuthor,
					publisher: this.publisher,
					stickerId: entry.metadata.stickerId || entry.stickerId,
					emojis: entry.metadata.emojis,
					categories: entry.metadata.categories,
					accessibilityLabel: entry.metadata.accessibilityLabel,
					isAvatar: entry.metadata.isAvatar,
					isVideo: entry.isVideo,
					isAudio: false,
					androidAppStoreLink: this.androidAppStoreLink,
					iosAppStoreLink: this.iosAppStoreLink
				},
				{
					preserveExisting: false,
					webpMuxLoader: options.webpMuxLoader
				}
			)

			const refreshedMeta = readStickerMetadata(retagged)
			const refreshedHash = computeStickerHash(retagged)
			this._items[i] = {
				...entry,
				buffer: retagged,
				metadata: refreshedMeta,
				fileLength: refreshedMeta.fileLength,
				sha256: refreshedHash.sha256,
				visualHash: refreshedHash.visualHash
			}
		}

		return this.getInfo()
	}

	/**
	 * Validates and builds the finalized sticker pack bundle, ensuring all stickers have synchronized
	 * EXIF metadata without losing per-sticker attributes, computing `imageDataHash`, and optionally
	 * generating a `96x96` PNG tray icon when `sharp` is available.
	 *
	 * @param {{
	 *   generateTrayIcon?: boolean,
	 *   sharpLoader?: () => Promise<any>,
	 *   webpMuxLoader?: () => Promise<any>
	 * }} [options]
	 */
	async build(options = {}) {
		if (this._items.length === 0) {
			throw new Boom(`Cannot build empty sticker pack "${this.packName}": add at least one sticker first`, {
				statusCode: 400
			})
		}

		// Ensure all items remain valid WebP binaries and have synchronized pack EXIF
		/** @type {StickerPackItem[]} */
		const finalizedItems = []
		const packHashBuilder = createHash('sha256')
		let totalBytes = 0
		let animatedCount = 0
		let staticCount = 0

		for (let i = 0; i < this._items.length; i++) {
			const item = /** @type {StickerPackItem} */ (this._items[i])
			assertValidWebpBuffer(item.buffer, { label: `pack sticker "${item.stickerId}"` })

			const syncedBuf = await applyStickerMetadata(
				item.buffer,
				{
					packId: this.packId,
					packName: this.packName,
					packAuthor: this.packAuthor,
					publisher: this.publisher,
					stickerId: item.metadata.stickerId || item.stickerId,
					emojis: item.metadata.emojis,
					categories: item.metadata.categories,
					accessibilityLabel: item.metadata.accessibilityLabel,
					isAvatar: item.metadata.isAvatar,
					isVideo: item.isVideo,
					isAudio: false,
					androidAppStoreLink: this.androidAppStoreLink,
					iosAppStoreLink: this.iosAppStoreLink
				},
				{
					preserveExisting: false,
					webpMuxLoader: options.webpMuxLoader
				}
			)

			const syncedMeta = readStickerMetadata(syncedBuf)
			const syncedHashes = computeStickerHash(syncedBuf)

			/** @type {StickerPackItem} */
			const updated = {
				...item,
				buffer: syncedBuf,
				metadata: syncedMeta,
				fileLength: syncedMeta.fileLength,
				sha256: syncedHashes.sha256,
				visualHash: syncedHashes.visualHash
			}
			this._items[i] = updated
			finalizedItems.push(clonePackItem(updated))

			packHashBuilder.update(updated.visualHash)
			totalBytes += updated.fileLength
			if (updated.isAnimated) {
				animatedCount += 1
			} else {
				staticCount += 1
			}
		}

		/** @type {Buffer | null} */
		let trayIcon = null
		if (options.generateTrayIcon ?? true) {
			try {
				const loadSharp = options.sharpLoader || (() => import('sharp'))
				const sharpMod = await loadSharp()
				const sharpFn = sharpMod?.default || sharpMod
				if (typeof sharpFn === 'function' && finalizedItems[0]) {
					trayIcon = await sharpFn(finalizedItems[0].buffer, { pages: 1 })
						.resize(96, 96, {
							fit: 'contain',
							background: { r: 0, g: 0, b: 0, alpha: 0 }
						})
						.png()
						.toBuffer()
				}
			} catch {
				trayIcon = null
			}
		}

		const imageDataHash = packHashBuilder.digest('hex')

		return {
			packId: this.packId,
			packName: this.packName,
			packAuthor: this.packAuthor,
			publisher: this.publisher,
			description: this.description,
			emojis: [...this.defaultEmojis],
			categories: [...this.defaultCategories],
			androidAppStoreLink: this.androidAppStoreLink,
			iosAppStoreLink: this.iosAppStoreLink,
			totalStickers: finalizedItems.length,
			animatedCount,
			staticCount,
			totalBytes,
			imageDataHash,
			trayIcon,
			stickers: finalizedItems,
			manifest: finalizedItems.map(s => ({
				stickerId: s.stickerId,
				fileName: s.fileName,
				isAnimated: s.isAnimated,
				isVideo: s.isVideo,
				width: s.width,
				height: s.height,
				fileLength: s.fileLength,
				emojis: [...s.metadata.emojis],
				categories: [...s.metadata.categories],
				sha256: s.sha256,
				visualHash: s.visualHash
			})),
			protocolNote: PACK_PROTOCOL_LIMITATION_NOTE
		}
	}

	/**
	 * Exports the entire pack (metadata + base64 WebP sticker binaries) into a portable JSON structure
	 * or serialized JSON string that can later be restored losslessly via `StickerPack.importPack()`.
	 *
	 * @param {{ asJsonString?: boolean }} [options]
	 * @returns {Promise<any>}
	 */
	async exportPack(options = {}) {
		const payload = {
			version: STICKER_PACK_EXPORT_VERSION,
			packId: this.packId,
			packName: this.packName,
			packAuthor: this.packAuthor,
			publisher: this.publisher,
			description: this.description,
			emojis: [...this.defaultEmojis],
			categories: [...this.defaultCategories],
			androidAppStoreLink: this.androidAppStoreLink,
			iosAppStoreLink: this.iosAppStoreLink,
			maxStickers: this.maxStickers,
			deduplicate: this.deduplicate,
			stickers: this._items.map(s => ({
				stickerId: s.stickerId,
				fileName: s.fileName,
				isAnimated: s.isAnimated,
				isVideo: s.isVideo,
				emojis: [...s.metadata.emojis],
				categories: [...s.metadata.categories],
				accessibilityLabel: s.metadata.accessibilityLabel,
				isAvatar: s.metadata.isAvatar,
				sha256: s.sha256,
				visualHash: s.visualHash,
				webpBase64: s.buffer.toString('base64')
			}))
		}

		return options.asJsonString ? JSON.stringify(payload) : payload
	}

	/**
	 * Sends all stickers in the pack sequentially as individual WhatsApp `stickerMessage`s.
	 * Reports `mode: 'individual-stickers'` transparently.
	 *
	 * @param {string} jid
	 * @param {{
	 *   sock?: any,
	 *   quoted?: any
	 * }} [options]
	 */
	async send(jid, options = {}) {
		const targetSock = options.sock || this._client
		if (!targetSock || typeof targetSock.sendMessage !== 'function') {
			throw new Boom('Cannot send sticker pack: a valid Baileys socket with sendMessage() is required', {
				statusCode: 400
			})
		}

		if (typeof jid !== 'string' || !jid.trim()) {
			throw new Boom('Invalid target JID: expected a non-empty WhatsApp JID string', {
				statusCode: 400
			})
		}

		const built = await this.build({ generateTrayIcon: false })
		const results = []
		const sendOpts = options.quoted ? { quoted: options.quoted } : undefined

		for (const item of built.stickers) {
			const res = await targetSock.sendMessage(
				jid,
				{
					sticker: item.buffer,
					isAnimated: item.isAnimated,
					width: item.width,
					height: item.height
				},
				sendOpts
			)
			results.push(res)
		}

		return {
			mode: /** @type {const} */ ('individual-stickers'),
			packId: built.packId,
			packName: built.packName,
			sentCount: results.length,
			results,
			protocolNote: PACK_PROTOCOL_LIMITATION_NOTE
		}
	}

	/**
	 * Restores a `StickerPack` instance from an exported JSON object or JSON string,
	 * validating every WebP sticker buffer and preserving all metadata.
	 *
	 * @param {string | Record<string, any>} exported
	 * @param {{ client?: any, webpMuxLoader?: () => Promise<any> }} [options]
	 * @returns {Promise<StickerPack>}
	 */
	static async importPack(exported, options = {}) {
		/** @type {any} */
		let parsed = exported
		if (typeof exported === 'string') {
			try {
				parsed = JSON.parse(exported)
			} catch {
				throw new Boom('Invalid exported sticker pack: malformed JSON string', { statusCode: 400 })
			}
		}

		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Boom('Invalid exported sticker pack: expected a serialized pack object', { statusCode: 400 })
		}

		if (parsed.version !== STICKER_PACK_EXPORT_VERSION) {
			throw new Boom(
				`Unsupported sticker pack export version: expected ${STICKER_PACK_EXPORT_VERSION}, got ${String(parsed.version)}`,
				{ statusCode: 400 }
			)
		}

		if (!Array.isArray(parsed.stickers)) {
			throw new Boom('Invalid exported sticker pack: "stickers" must be an array', { statusCode: 400 })
		}

		const pack = new StickerPack({
			packId: parsed.packId,
			packName: parsed.packName,
			packAuthor: parsed.packAuthor,
			publisher: parsed.publisher,
			description: parsed.description,
			emojis: parsed.emojis,
			categories: parsed.categories,
			androidAppStoreLink: parsed.androidAppStoreLink,
			iosAppStoreLink: parsed.iosAppStoreLink,
			maxStickers: parsed.maxStickers,
			deduplicate: parsed.deduplicate,
			client: options.client
		})

		for (const rawItem of parsed.stickers) {
			if (!rawItem || typeof rawItem.webpBase64 !== 'string' || !rawItem.webpBase64) {
				throw new Boom('Invalid sticker entry in imported pack: missing "webpBase64" payload', {
					statusCode: 400
				})
			}

			const webpBuf = Buffer.from(rawItem.webpBase64, 'base64')
			assertValidWebpBuffer(webpBuf, { label: 'imported pack sticker' })

			await pack.addSticker(webpBuf, {
				stickerId: rawItem.stickerId,
				emojis: rawItem.emojis,
				categories: rawItem.categories,
				accessibilityLabel: rawItem.accessibilityLabel,
				isAvatar: rawItem.isAvatar,
				type: rawItem.isVideo ? 'video' : 'image',
				onDuplicate: 'allow',
				webpMuxLoader: options.webpMuxLoader
			})
		}

		return pack
	}
}

/**
 * Creates a new `StickerPack` instance.
 *
 * @param {StickerPackOptions} options
 * @returns {Promise<StickerPack>}
 */
export async function createStickerPack(options) {
	return new StickerPack(options)
}

/**
 * Imports a serialized `StickerPack` from JSON string or exported object.
 *
 * @param {string | Record<string, any>} data
 * @param {{ client?: any, webpMuxLoader?: () => Promise<any> }} [options]
 * @returns {Promise<StickerPack>}
 */
export async function importStickerPack(data, options = {}) {
	return await StickerPack.importPack(data, options)
}
