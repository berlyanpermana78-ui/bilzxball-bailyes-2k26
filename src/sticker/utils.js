// @ts-check
import { Boom } from '@hapi/boom'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
import {
	DEFAULT_MAX_IMAGE_BYTES,
	DEFAULT_MAX_VIDEO_BYTES,
	detectMediaInfo,
	downloadMediaBuffer,
	extractQuotedNode,
	validateMediaBuffer
} from './audio/media.js'

export const STICKER_DIMENSION = 512
export const DEFAULT_MAX_STICKER_VIDEO_DURATION = 10
export const DEFAULT_MAX_ANIMATED_STICKER_BYTES = 900 * 1024
export const DEFAULT_MAX_VIDEO_RESOLUTION = 4096
export const DEFAULT_MAX_IMAGE_DIMENSION = 8192

/**
 * @typedef {'jpeg' | 'png' | 'webp' | 'gif' | 'mp4' | 'webm' | 'mkv' | 'mov' | 'avi' | 'ogg' | 'mp3' | 'wav' | 'unknown'} DetectedBufferFormat
 */

/**
 * @typedef {Object} WebpInspectionResult
 * @property {boolean} valid
 * @property {number} width
 * @property {number} height
 * @property {number} fileLength
 * @property {boolean} isAnimated
 * @property {boolean} hasAlpha
 * @property {boolean} hasExif
 * @property {string[]} chunkIds
 * @property {string} [reason]
 */

/**
 * Detects container/image/video/audio format from magic bytes without relying on file extensions.
 *
 * @param {Buffer | Uint8Array} input
 * @returns {DetectedBufferFormat}
 */
export function detectBufferFormat(input) {
	if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
		return 'unknown'
	}

	const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
	if (buf.length < 4) return 'unknown'

	// JPEG: FF D8 FF
	if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return 'jpeg'
	}

	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if (
		buf.length >= 8 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47 &&
		buf[4] === 0x0d &&
		buf[5] === 0x0a &&
		buf[6] === 0x1a &&
		buf[7] === 0x0a
	) {
		return 'png'
	}

	// GIF: GIF87a / GIF89a
	if (buf.length >= 6) {
		const sig6 = buf.toString('ascii', 0, 6)
		if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
			return 'gif'
		}
	}

	// RIFF containers: WEBP, AVI, WAVE
	if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF') {
		const subType = buf.toString('ascii', 8, 12)
		if (subType === 'WEBP') return 'webp'
		if (subType === 'AVI ') return 'avi'
		if (subType === 'WAVE') return 'wav'
	}

	// ISO-BMFF (MP4 / MOV / M4V / 3GP): ....ftyp
	if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
		const brand = buf.toString('ascii', 8, 12).toLowerCase()
		if (brand === 'qt  ') return 'mov'
		return 'mp4'
	}

	// Matroska / WebM: 1A 45 DF A3
	if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
		const headerWindow = buf.subarray(0, Math.min(buf.length, 64)).toString('ascii').toLowerCase()
		return headerWindow.includes('webm') ? 'webm' : 'mkv'
	}

	// OGG: OggS
	if (buf.toString('ascii', 0, 4) === 'OggS') {
		return 'ogg'
	}

	// MP3: ID3 or MPEG sync word
	if (
		buf.toString('ascii', 0, 3) === 'ID3' ||
		(buf[0] === 0xff && ((buf[1] ?? 0) & 0xe0) === 0xe0 && ((buf[1] ?? 0) & 0x18) !== 0x08)
	) {
		return 'mp3'
	}

	return 'unknown'
}

/**
 * Checks whether a PNG buffer declares an alpha channel (`IHDR` colorType 4 or 6, or `tRNS` chunk).
 *
 * @param {Buffer} buf
 * @returns {boolean}
 */
export function hasPngTransparency(buf) {
	if (detectBufferFormat(buf) !== 'png' || buf.length < 29) {
		return false
	}

	// IHDR chunk starts at offset 8: length(4) + 'IHDR'(4) + width(4) + height(4) + bitDepth(1) + colorType(1)
	if (buf.toString('ascii', 12, 16) === 'IHDR') {
		const colorType = buf[25]
		if (colorType === 4 || colorType === 6) {
			return true
		}
	}

	let offset = 8
	while (offset + 8 <= buf.length) {
		const len = buf.readUInt32BE(offset)
		const type = buf.toString('ascii', offset + 4, offset + 8)
		if (type === 'tRNS') return true
		if (type === 'IDAT' || type === 'IEND') break
		const next = offset + 12 + len
		if (next <= offset) break
		offset = next
	}

	return false
}

/**
 * Parses dimensions from a lossy `VP8 ` keyframe payload.
 *
 * @param {Buffer} payload
 * @returns {{ width: number, height: number } | null}
 */
function parseVp8Dimensions(payload) {
	if (payload.length < 10) return null
	// Frame tag bit 0 == 0 indicates keyframe; bytes 3..5 == 0x9d 0x01 0x2a
	if (((payload[0] ?? 1) & 0x01) !== 0) return null
	if (payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a) return null
	const width = payload.readUInt16LE(6) & 0x3fff
	const height = payload.readUInt16LE(8) & 0x3fff
	return width > 0 && height > 0 ? { width, height } : null
}

/**
 * Parses dimensions and alpha bit from a lossless `VP8L` bitstream payload.
 *
 * @param {Buffer} payload
 * @returns {{ width: number, height: number, hasAlpha: boolean } | null}
 */
function parseVp8lHeader(payload) {
	if (payload.length < 5 || payload[0] !== 0x2f) return null
	const bits = payload.readUInt32LE(1)
	const width = (bits & 0x3fff) + 1
	const height = ((bits >>> 14) & 0x3fff) + 1
	const hasAlpha = ((bits >>> 28) & 0x01) === 1
	return width > 0 && height > 0 ? { width, height, hasAlpha } : null
}

/**
 * Performs structural validation of a RIFF/WebP binary container and extracts
 * dimensions, animation flags, alpha presence, EXIF presence, and chunk FourCC list.
 *
 * @param {Buffer | Uint8Array} input
 * @returns {WebpInspectionResult}
 */
export function inspectWebpBuffer(input) {
	if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
		return {
			valid: false,
			width: 0,
			height: 0,
			fileLength: 0,
			isAnimated: false,
			hasAlpha: false,
			hasExif: false,
			chunkIds: [],
			reason: 'Input is not a Buffer or Uint8Array'
		}
	}

	const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
	if (buf.length < 20) {
		return {
			valid: false,
			width: 0,
			height: 0,
			fileLength: buf.length,
			isAnimated: false,
			hasAlpha: false,
			hasExif: false,
			chunkIds: [],
			reason: 'Buffer is too small to be a valid WebP file'
		}
	}

	if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
		return {
			valid: false,
			width: 0,
			height: 0,
			fileLength: buf.length,
			isAnimated: false,
			hasAlpha: false,
			hasExif: false,
			chunkIds: [],
			reason: 'Missing RIFF....WEBP container signature'
		}
	}

	const riffPayloadSize = buf.readUInt32LE(4)
	const declaredTotal = riffPayloadSize + 8
	if (riffPayloadSize < 12 || declaredTotal > buf.length) {
		return {
			valid: false,
			width: 0,
			height: 0,
			fileLength: buf.length,
			isAnimated: false,
			hasAlpha: false,
			hasExif: false,
			chunkIds: [],
			reason: `Truncated or corrupted RIFF size header (declared ${declaredTotal} bytes, actual ${buf.length} bytes)`
		}
	}

	/** @type {string[]} */
	const chunkIds = []
	let width = 0
	let height = 0
	let isAnimated = false
	let hasAlpha = false
	let hasExif = false
	let hasImageFrame = false

	let offset = 12
	const limit = declaredTotal

	while (offset < limit) {
		if (offset + 8 > limit) {
			return {
				valid: false,
				width: 0,
				height: 0,
				fileLength: buf.length,
				isAnimated: false,
				hasAlpha: false,
				hasExif: false,
				chunkIds,
				reason: `Malformed WebP chunk header at offset ${offset}`
			}
		}

		const id = buf.toString('ascii', offset, offset + 4)
		if (!/^[\x20-\x7e]{4}$/.test(id)) {
			return {
				valid: false,
				width: 0,
				height: 0,
				fileLength: buf.length,
				isAnimated: false,
				hasAlpha: false,
				hasExif: false,
				chunkIds,
				reason: `Invalid non-ASCII WebP chunk FourCC at offset ${offset}`
			}
		}

		const size = buf.readUInt32LE(offset + 4)
		const dataStart = offset + 8
		const dataEnd = dataStart + size
		if (dataEnd > limit) {
			return {
				valid: false,
				width: 0,
				height: 0,
				fileLength: buf.length,
				isAnimated: false,
				hasAlpha: false,
				hasExif: false,
				chunkIds,
				reason: `Truncated WebP chunk "${id}" (needs ${dataEnd} bytes, container ends at ${limit})`
			}
		}

		chunkIds.push(id)
		const payload = buf.subarray(dataStart, dataEnd)

		if (id === 'VP8X') {
			if (payload.length < 10) {
				return {
					valid: false,
					width: 0,
					height: 0,
					fileLength: buf.length,
					isAnimated: false,
					hasAlpha: false,
					hasExif: false,
					chunkIds,
					reason: 'Corrupted VP8X header (expected 10 bytes)'
				}
			}

			const flags = payload[0] ?? 0
			if ((flags & 0x02) !== 0) isAnimated = true
			if ((flags & 0x10) !== 0) hasAlpha = true
			if ((flags & 0x08) !== 0) hasExif = true
			width = payload.readUIntLE(4, 3) + 1
			height = payload.readUIntLE(7, 3) + 1
		} else if (id === 'VP8 ') {
			const dims = parseVp8Dimensions(payload)
			if (!dims) {
				return {
					valid: false,
					width: 0,
					height: 0,
					fileLength: buf.length,
					isAnimated: false,
					hasAlpha: false,
					hasExif: false,
					chunkIds,
					reason: 'Corrupted VP8 lossy bitstream header'
				}
			}

			hasImageFrame = true
			if (!width || !height) {
				width = dims.width
				height = dims.height
			}
		} else if (id === 'VP8L') {
			const hdr = parseVp8lHeader(payload)
			if (!hdr) {
				return {
					valid: false,
					width: 0,
					height: 0,
					fileLength: buf.length,
					isAnimated: false,
					hasAlpha: false,
					hasExif: false,
					chunkIds,
					reason: 'Corrupted VP8L lossless bitstream header'
				}
			}

			hasImageFrame = true
			if (hdr.hasAlpha) hasAlpha = true
			if (!width || !height) {
				width = hdr.width
				height = hdr.height
			}
		} else if (id === 'ANIM') {
			isAnimated = true
		} else if (id === 'ANMF') {
			if (payload.length < 16) {
				return {
					valid: false,
					width: 0,
					height: 0,
					fileLength: buf.length,
					isAnimated: false,
					hasAlpha: false,
					hasExif: false,
					chunkIds,
					reason: 'Corrupted ANMF animation frame chunk'
				}
			}

			isAnimated = true
			hasImageFrame = true
			if (!width || !height) {
				width = payload.readUIntLE(6, 3) + 1
				height = payload.readUIntLE(9, 3) + 1
			}
		} else if (id === 'ALPH') {
			hasAlpha = true
		} else if (id === 'EXIF') {
			hasExif = true
		}

		const paddedSize = size + (size % 2)
		const nextOffset = offset + 8 + paddedSize
		if (nextOffset <= offset) break
		offset = nextOffset
	}

	if (!hasImageFrame) {
		return {
			valid: false,
			width: 0,
			height: 0,
			fileLength: buf.length,
			isAnimated: false,
			hasAlpha: false,
			hasExif: false,
			chunkIds,
			reason: 'WebP container has no valid image or animation frame chunk (VP8, VP8L, or ANMF)'
		}
	}

	return {
		valid: true,
		width,
		height,
		fileLength: buf.length,
		isAnimated,
		hasAlpha,
		hasExif,
		chunkIds
	}
}

/**
 * Asserts that an input is a structurally valid WebP buffer (and optionally animated).
 *
 * @param {Buffer | Uint8Array} input
 * @param {{ requireAnimated?: boolean, label?: string }} [options]
 * @returns {WebpInspectionResult & { buffer: Buffer }}
 */
export function assertValidWebpBuffer(input, options = {}) {
	const label = options.label || 'WebP sticker'
	const info = inspectWebpBuffer(input)
	if (!info.valid) {
		throw new Boom(`Invalid ${label}: ${info.reason || 'malformed WebP binary'}`, {
			statusCode: 400,
			data: { reason: info.reason }
		})
	}

	if (options.requireAnimated && !info.isAnimated) {
		throw new Boom(`Invalid ${label}: expected an animated WebP container, but output has no animation chunks`, {
			statusCode: 422
		})
	}

	const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
	return { ...info, buffer }
}

/** WebP chunks that only carry metadata/container flags and therefore must not affect `visualHash`. */
const NON_VISUAL_WEBP_CHUNKS = new Set(['VP8X', 'EXIF', 'XMP ', 'ICCP'])

/**
 * Computes both full-file SHA-256 (`sha256`) and metadata-independent visual SHA-256 (`visualHash`).
 *
 * `visualHash` hashes only real image/animation bitstream chunks (`VP8 `, `VP8L`, `ALPH`, `ANIM`, `ANMF`, ...)
 * while ignoring container/metadata chunks (`VP8X` feature flags, `EXIF`, `XMP `, `ICCP`). This makes
 * duplicate detection stable across EXIF rewrites, `node-webpmux` re-saves that (re)introduce a `VP8X`
 * header, and pack-level metadata synchronisation — while still distinguishing different visuals.
 *
 * @param {Buffer | Uint8Array} webpInput
 * @returns {{ sha256: string, visualHash: string }}
 */
export function computeStickerHash(webpInput) {
	const { buffer } = assertValidWebpBuffer(webpInput)
	const sha256 = createHash('sha256').update(buffer).digest('hex')

	const visualHasher = createHash('sha256')
	visualHasher.update('WEBP-VISUAL-V2')

	let offset = 12
	const limit = Math.min(buffer.length, buffer.readUInt32LE(4) + 8)

	while (offset + 8 <= limit) {
		const id = buffer.toString('ascii', offset, offset + 4)
		const size = buffer.readUInt32LE(offset + 4)
		const dataStart = offset + 8
		const dataEnd = Math.min(limit, dataStart + size)

		if (!NON_VISUAL_WEBP_CHUNKS.has(id)) {
			visualHasher.update(id)
			visualHasher.update(buffer.subarray(dataStart, dataEnd))
		}

		const padded = size + (size % 2)
		const next = offset + 8 + padded
		if (next <= offset) break
		offset = next
	}

	return {
		sha256,
		visualHash: visualHasher.digest('hex')
	}
}

/**
 * Reads a `Readable` stream into a `Buffer` while enforcing a strict byte ceiling (`413` on overflow).
 *
 * @param {Readable} stream
 * @param {number} maxBytes
 * @param {string} label
 * @returns {Promise<Buffer>}
 */
export async function streamToBoundedBuffer(stream, maxBytes, label = 'media') {
	/** @type {Buffer[]} */
	const chunks = []
	let total = 0

	try {
		for await (const chunk of stream) {
			const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
			total += bufChunk.length
			if (total > maxBytes) {
				throw new Boom(`Invalid ${label}: size exceeds maximum allowed limit (${maxBytes} bytes)`, {
					statusCode: 413
				})
			}

			chunks.push(bufChunk)
		}
	} finally {
		if (typeof stream.destroy === 'function' && !stream.destroyed) {
			stream.destroy()
		}
	}

	const out = Buffer.concat(chunks, total)
	if (out.length === 0) {
		throw new Boom(`Invalid ${label}: resolved media stream is empty`, { statusCode: 400 })
	}

	return out
}

/**
 * Fetches an HTTP/HTTPS URL into a bounded `Buffer`.
 *
 * @param {string | URL} url
 * @param {{
 *   maxBytes?: number,
 *   timeoutMs?: number,
 *   headers?: Record<string, string>,
 *   fetchFn?: typeof fetch,
 *   label?: string
 * }} [options]
 * @returns {Promise<Buffer>}
 */
export async function fetchMediaUrlBuffer(url, options = {}) {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_VIDEO_BYTES
	const timeoutMs = options.timeoutMs ?? 30_000
	const label = options.label || 'remote media'
	const fetchImpl = options.fetchFn || globalThis.fetch

	if (typeof fetchImpl !== 'function') {
		throw new Boom('Global fetch is unavailable in this Node.js runtime', { statusCode: 500 })
	}

	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	if (typeof timer.unref === 'function') {
		timer.unref()
	}

	try {
		const res = await fetchImpl(url.toString(), {
			method: 'GET',
			headers: options.headers,
			signal: controller.signal
		})

		if (!res.ok) {
			throw new Boom(`Failed to download ${label} from URL (HTTP ${res.status})`, {
				statusCode: res.status >= 400 && res.status < 600 ? res.status : 502,
				data: { url: url.toString(), status: res.status }
			})
		}

		const contentLen = Number(res.headers?.get?.('content-length') || 0)
		if (Number.isFinite(contentLen) && contentLen > maxBytes) {
			throw new Boom(
				`Invalid ${label}: remote Content-Length (${contentLen} bytes) exceeds limit (${maxBytes} bytes)`,
				{
					statusCode: 413
				}
			)
		}

		if (res.body) {
			const nodeStream = res.body instanceof Readable ? res.body : Readable.fromWeb(/** @type {any} */ (res.body))
			return await streamToBoundedBuffer(nodeStream, maxBytes, label)
		}

		const arrBuf = await res.arrayBuffer()
		return validateMediaBuffer(Buffer.from(arrBuf), { label, maxBytes })
	} catch (err) {
		if (err instanceof Boom) throw err
		const msg = err instanceof Error ? err.message : String(err)
		throw new Boom(`Failed to fetch ${label} from URL: ${msg}`, { statusCode: 502 })
	} finally {
		clearTimeout(timer)
	}
}

/**
 * Decodes a `data:[<mediatype>][;base64],<data>` URI into a validated `Buffer`.
 *
 * @param {string} dataUri
 * @param {number} maxBytes
 * @param {string} label
 * @returns {Buffer}
 */
function decodeDataUri(dataUri, maxBytes, label) {
	const commaIdx = dataUri.indexOf(',')
	if (commaIdx === -1) {
		throw new Boom(`Invalid ${label}: malformed data URI`, { statusCode: 400 })
	}

	const meta = dataUri.slice(0, commaIdx)
	const rawData = dataUri.slice(commaIdx + 1)
	const isBase64 = /;base64/i.test(meta)
	const buf = isBase64 ? Buffer.from(rawData, 'base64') : Buffer.from(decodeURIComponent(rawData), 'utf-8')
	return validateMediaBuffer(buf, { label, maxBytes })
}

/**
 * Resolves any supported Baileys media input into a validated `Buffer`:
 * - `Buffer` or `Uint8Array`
 * - `URL` instance or HTTP/HTTPS URL string or `data:` URI string
 * - Local filesystem path string
 * - Baileys `WAMediaUpload` (`{ url: string | URL }` or `{ stream: Readable }`)
 * - Baileys `WAMessage` / quoted message object containing WhatsApp media
 *
 * @param {any} input
 * @param {{
 *   client?: any,
 *   maxBytes?: number,
 *   label?: string,
 *   baileys?: import('./audio/media.js').ResolvedBaileysExports,
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number
 * }} [options]
 * @returns {Promise<{ buffer: Buffer, format: DetectedBufferFormat, sourceKind: 'buffer' | 'url' | 'file' | 'stream' | 'wa-message' }>}
 */
export async function resolveStickerMediaInput(input, options = {}) {
	const label = options.label || 'sticker input'
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES

	if (input === null || input === undefined) {
		throw new Boom(`Invalid ${label}: media input is required`, { statusCode: 400 })
	}

	if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
		const buffer = validateMediaBuffer(input, { label, maxBytes })
		return { buffer, format: detectBufferFormat(buffer), sourceKind: 'buffer' }
	}

	if (input instanceof URL) {
		const buffer = await fetchMediaUrlBuffer(input, {
			maxBytes,
			label,
			fetchFn: options.fetchFn,
			timeoutMs: options.timeoutMs
		})
		return { buffer, format: detectBufferFormat(buffer), sourceKind: 'url' }
	}

	if (typeof input === 'string') {
		const trimmed = input.trim()
		if (!trimmed || trimmed.includes('\0')) {
			throw new Boom(`Invalid ${label}: empty or malformed path/URL string`, { statusCode: 400 })
		}

		if (/^data:/i.test(trimmed)) {
			const buffer = decodeDataUri(trimmed, maxBytes, label)
			return { buffer, format: detectBufferFormat(buffer), sourceKind: 'url' }
		}

		if (/^https?:\/\//i.test(trimmed)) {
			const buffer = await fetchMediaUrlBuffer(trimmed, {
				maxBytes,
				label,
				fetchFn: options.fetchFn,
				timeoutMs: options.timeoutMs
			})
			return { buffer, format: detectBufferFormat(buffer), sourceKind: 'url' }
		}

		let stat
		try {
			stat = await fs.stat(trimmed)
		} catch {
			throw new Boom(`Invalid ${label}: file not found at path "${trimmed}"`, { statusCode: 404 })
		}

		if (!stat.isFile()) {
			throw new Boom(`Invalid ${label}: path "${trimmed}" is not a regular file`, { statusCode: 400 })
		}

		if (stat.size <= 0) {
			throw new Boom(`Invalid ${label}: file "${trimmed}" is empty`, { statusCode: 400 })
		}

		if (stat.size > maxBytes) {
			throw new Boom(`Invalid ${label}: file size (${stat.size} bytes) exceeds limit (${maxBytes} bytes)`, {
				statusCode: 413
			})
		}

		const buffer = await fs.readFile(trimmed)
		return { buffer, format: detectBufferFormat(buffer), sourceKind: 'file' }
	}

	if (typeof input === 'object') {
		// Baileys WAMediaUpload: { stream: Readable }
		if ('stream' in input && input.stream && typeof input.stream[Symbol.asyncIterator] === 'function') {
			const buffer = await streamToBoundedBuffer(input.stream, maxBytes, label)
			return { buffer, format: detectBufferFormat(buffer), sourceKind: 'stream' }
		}

		// Baileys WAMediaUpload: { url: string | URL } (only when not a WAMessage media node with mediaKey/directPath)
		if ('url' in input && input.url && !('mediaKey' in input) && !('message' in input) && !('key' in input)) {
			const nested = input.url instanceof URL ? input.url : String(input.url)
			return await resolveStickerMediaInput(nested, options)
		}

		// WhatsApp message / quoted message / media message node
		const directInfo = detectMediaInfo(input)
		const targetNode = directInfo.kind !== null ? input : extractQuotedNode(input)

		const finalInfo = directInfo.kind !== null ? directInfo : detectMediaInfo(targetNode)
		if (finalInfo.kind !== null && targetNode) {
			const buffer = await downloadMediaBuffer(targetNode, finalInfo, options.client, {
				baileys: options.baileys,
				maxBytes
			})
			return { buffer, format: detectBufferFormat(buffer), sourceKind: 'wa-message' }
		}
	}

	throw new Boom(
		`Invalid ${label}: unsupported media input type (expected Buffer, URL, file path, { url }, { stream }, or WhatsApp media message)`,
		{ statusCode: 400 }
	)
}

/**
 * Builds a clear, cross-platform `503` Boom error explaining how to install a missing binary (`ffmpeg` / `ffprobe`).
 *
 * @param {string} binary
 * @param {string} [purpose]
 * @returns {Boom}
 */
export function createMissingBinaryError(binary, purpose = 'media processing') {
	return new Boom(
		`Required external binary "${binary}" is not installed or not found in PATH for ${purpose}. ` +
			`Install FFmpeg first (Ubuntu/Debian: "sudo apt install ffmpeg", macOS: "brew install ffmpeg", ` +
			`Windows: "winget install Gyan.FFmpeg", Android Termux: "pkg install ffmpeg") or pass a custom ffmpegPath.`,
		{
			statusCode: 503,
			data: { dependency: binary, code: 'ENOENT' }
		}
	)
}
