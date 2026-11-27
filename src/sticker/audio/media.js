// @ts-check
import { Boom } from '@hapi/boom'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const MAX_DURATION_SECONDS = 25
export const DEFAULT_SESSION_SECONDS = 60
export const DEFAULT_MAX_IMAGE_BYTES = 15 * 1024 * 1024
export const DEFAULT_MAX_VIDEO_BYTES = 25 * 1024 * 1024
export const DEFAULT_MAX_AUDIO_BYTES = 20 * 1024 * 1024

export const BAILEYS_CANDIDATES = [
	'@whiskeysockets/baileys',
	'baileys',
	'@itsliaaa/baileys',
	'ourin-baileys',
	'baileys-mbuilder'
]

const REQUIRED_BAILEYS_EXPORTS = [
	'prepareWAMessageMedia',
	'proto',
	'downloadMediaMessage',
	'downloadContentFromMessage'
]

/**
 * @typedef {Object} ResolvedBaileysExports
 * @property {string} pkg
 * @property {Function} prepareWAMessageMedia
 * @property {any} proto
 * @property {Function} downloadMediaMessage
 * @property {Function} downloadContentFromMessage
 */

/** @type {ResolvedBaileysExports | null} */
let cachedExternalBaileys = null

/** @type {ResolvedBaileysExports | null} */
let cachedWithFallbackBaileys = null

/**
 * Inspects a dynamically imported module namespace (both named and default exports)
 * without assuming any specific internal directory layout across Baileys forks.
 *
 * @param {any} mod
 * @returns {{ valid: boolean, resolved: Omit<ResolvedBaileysExports, 'pkg'> | null, missing: string[] }}
 */
export function validateBaileysExports(mod) {
	if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) {
		return {
			valid: false,
			resolved: null,
			missing: [...REQUIRED_BAILEYS_EXPORTS]
		}
	}

	const def = mod.default && (typeof mod.default === 'object' || typeof mod.default === 'function') ? mod.default : null
	const pick = (/** @type {string} */ key) => mod[key] ?? def?.[key]

	const prepareWAMessageMedia = pick('prepareWAMessageMedia')
	const proto = pick('proto')
	const downloadMediaMessage = pick('downloadMediaMessage')
	const downloadContentFromMessage = pick('downloadContentFromMessage')

	/** @type {string[]} */
	const missing = []
	if (typeof prepareWAMessageMedia !== 'function') missing.push('prepareWAMessageMedia')
	if (!proto || typeof proto !== 'object' || !proto.Message) missing.push('proto')
	if (typeof downloadMediaMessage !== 'function') missing.push('downloadMediaMessage')
	if (typeof downloadContentFromMessage !== 'function') missing.push('downloadContentFromMessage')

	if (missing.length > 0) {
		return { valid: false, resolved: null, missing }
	}

	return {
		valid: true,
		resolved: {
			prepareWAMessageMedia,
			proto,
			downloadMediaMessage,
			downloadContentFromMessage
		},
		missing: []
	}
}

/**
 * Clears the cached Baileys resolution (primarily for deterministic testing).
 */
export function clearBaileysResolutionCache() {
	cachedExternalBaileys = null
	cachedWithFallbackBaileys = null
}

/**
 * Dynamically resolves a compatible Baileys module by trying `BAILEYS_CANDIDATES`
 * strictly in order, validating all required exports, caching valid resolutions,
 * and throwing an informative error when no compatible package is available.
 *
 * @param {{
 *   importer?: (specifier: string) => Promise<any>,
 *   fallbackModule?: any,
 *   fallbackName?: string,
 *   allowFallback?: boolean,
 *   useCache?: boolean
 * }} [options]
 * @returns {Promise<ResolvedBaileysExports>}
 */
export async function resolveBaileysPackage(options = {}) {
	const {
		importer,
		fallbackModule = null,
		fallbackName = '@bilzxball/bailyes-2k26',
		allowFallback = Boolean(fallbackModule),
		useCache = !importer
	} = options

	if (useCache) {
		if (!allowFallback && cachedExternalBaileys) {
			return cachedExternalBaileys
		}

		if (allowFallback && (cachedExternalBaileys || cachedWithFallbackBaileys)) {
			return /** @type {ResolvedBaileysExports} */ (cachedExternalBaileys || cachedWithFallbackBaileys)
		}
	}

	const loadModule = importer || (specifier => import(specifier))
	/** @type {string[]} */
	const diagnostics = []

	for (const candidate of BAILEYS_CANDIDATES) {
		try {
			const mod = await loadModule(candidate)
			const check = validateBaileysExports(mod)
			if (check.valid && check.resolved) {
				/** @type {ResolvedBaileysExports} */
				const resolved = {
					pkg: candidate,
					...check.resolved
				}
				if (useCache) {
					cachedExternalBaileys = resolved
					cachedWithFallbackBaileys = resolved
				}

				return resolved
			}

			diagnostics.push(`${candidate} (missing exports: ${check.missing.join(', ')})`)
		} catch (err) {
			const reason = err instanceof Error ? err.message.split('\n')[0] : String(err)
			diagnostics.push(`${candidate} (${reason})`)
		}
	}

	if (allowFallback && fallbackModule) {
		const fallbackCheck = validateBaileysExports(fallbackModule)
		if (fallbackCheck.valid && fallbackCheck.resolved) {
			/** @type {ResolvedBaileysExports} */
			const resolvedFallback = {
				pkg: fallbackName,
				...fallbackCheck.resolved
			}
			if (useCache) {
				cachedWithFallbackBaileys = resolvedFallback
			}

			return resolvedFallback
		}

		diagnostics.push(`${fallbackName} (missing exports: ${fallbackCheck.missing.join(', ')})`)
	}

	throw new Boom(
		`No compatible Baileys package found. Checked candidates in order: [${BAILEYS_CANDIDATES.join(', ')}]. ` +
			`Required exports: [${REQUIRED_BAILEYS_EXPORTS.join(', ')}]. ` +
			`Details: ${diagnostics.join('; ')}`,
		{ statusCode: 500 }
	)
}

/**
 * Sanitizes a file extension to strictly alphanumeric characters (1-5 chars).
 *
 * @param {string} [ext]
 * @param {string} [fallback]
 * @returns {string}
 */
export function sanitizeExtension(ext, fallback = 'bin') {
	const cleaned = String(ext || '')
		.trim()
		.replace(/^\.+/, '')
		.toLowerCase()
	return /^[a-z0-9]{1,5}$/.test(cleaned) ? cleaned : fallback
}

/**
 * Validates that a media payload is a non-empty Buffer within the allowed byte limit.
 *
 * @param {Buffer | Uint8Array} input
 * @param {{ label?: string, maxBytes?: number }} [options]
 * @returns {Buffer}
 */
export function validateMediaBuffer(input, options = {}) {
	const label = options.label || 'media'
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_VIDEO_BYTES

	if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
		throw new Boom(`Invalid ${label}: expected a Buffer or Uint8Array`, { statusCode: 400 })
	}

	const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
	if (buf.length === 0) {
		throw new Boom(`Invalid ${label}: media buffer is empty`, { statusCode: 400 })
	}

	if (buf.length > maxBytes) {
		throw new Boom(`Invalid ${label}: size (${buf.length} bytes) exceeds maximum limit (${maxBytes} bytes)`, {
			statusCode: 413
		})
	}

	return buf
}

/**
 * Resolves a Buffer, Uint8Array, or local file path string into a size-validated Buffer.
 *
 * @param {Buffer | Uint8Array | string} input
 * @param {{ label?: string, maxBytes?: number }} [options]
 * @returns {Promise<Buffer>}
 */
export async function resolveInputBuffer(input, options = {}) {
	const label = options.label || 'media'
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_VIDEO_BYTES

	if (typeof input === 'string') {
		const trimmed = input.trim()
		if (!trimmed) {
			throw new Boom(`Invalid ${label}: file path cannot be empty`, { statusCode: 400 })
		}

		const stat = await fs.stat(trimmed)
		if (!stat.isFile()) {
			throw new Boom(`Invalid ${label}: path is not a regular file`, { statusCode: 400 })
		}

		if (stat.size === 0) {
			throw new Boom(`Invalid ${label}: file is empty`, { statusCode: 400 })
		}

		if (stat.size > maxBytes) {
			throw new Boom(`Invalid ${label}: file size (${stat.size} bytes) exceeds maximum limit (${maxBytes} bytes)`, {
				statusCode: 413
			})
		}

		const fileBuf = await fs.readFile(trimmed)
		return validateMediaBuffer(fileBuf, { label, maxBytes })
	}

	return validateMediaBuffer(input, { label, maxBytes })
}

/**
 * Executes an external binary safely via `execFile` using an argument array (`shell: false`).
 * Maps missing binary errors (`ENOENT`) into clear dependency diagnostics.
 *
 * @param {string} binary
 * @param {string[]} args
 * @param {{
 *   execFileFn?: typeof execFile,
 *   timeoutMs?: number,
 *   maxBufferBytes?: number
 * }} [options]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export function runExecFile(binary, args, options = {}) {
	if (typeof binary !== 'string' || !binary.trim()) {
		return Promise.reject(new Boom('Invalid binary name for execFile', { statusCode: 500 }))
	}

	if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) {
		return Promise.reject(new Boom('Process arguments must be an array of strings', { statusCode: 500 }))
	}

	const execFn = options.execFileFn || execFile
	const timeout = options.timeoutMs ?? 60_000
	const maxBuffer = options.maxBufferBytes ?? 10 * 1024 * 1024

	return new Promise((resolve, reject) => {
		execFn(
			binary,
			args,
			{
				shell: false,
				windowsHide: true,
				timeout,
				maxBuffer
			},
			(err, stdout, stderr) => {
				if (err) {
					const errCode = /** @type {NodeJS.ErrnoException} */ (err).code
					if (errCode === 'ENOENT') {
						reject(
							new Boom(`Required external dependency "${binary}" is not installed or not available in PATH`, {
								statusCode: 503,
								data: { dependency: binary, code: 'ENOENT' }
							})
						)
						return
					}

					const detail = String(stderr || err.message || '').trim()
					reject(
						new Boom(`External command "${binary}" failed: ${detail || 'unknown error'}`, {
							statusCode: 500,
							data: { dependency: binary, stderr: String(stderr || '') }
						})
					)
					return
				}

				resolve({
					stdout: String(stdout ?? ''),
					stderr: String(stderr ?? '')
				})
			}
		)
	})
}

/**
 * Allocates uniquely named temporary file paths inside `os.tmpdir()` and guarantees cleanup
 * in a `finally` block regardless of success or failure.
 *
 * @template T
 * @param {Array<{ prefix?: string, ext?: string }>} specs
 * @param {(paths: string[]) => Promise<T>} worker
 * @returns {Promise<T>}
 */
export async function withTempFiles(specs, worker) {
	const token = randomBytes(8).toString('hex')
	const paths = specs.map((spec, idx) => {
		const safePrefix = String(spec.prefix || 'sa').replace(/[^a-zA-Z0-9_-]/g, '') || 'sa'
		const safeExt = sanitizeExtension(spec.ext, 'tmp')
		return path.join(os.tmpdir(), `${safePrefix}_${token}_${idx}.${safeExt}`)
	})

	try {
		return await worker(paths)
	} finally {
		await Promise.all(paths.map(p => fs.rm(p, { force: true }).catch(() => {})))
	}
}

/**
 * Probes media duration in seconds using `ffprobe` (`execFile`), with fallback to `music-metadata`.
 *
 * @param {Buffer} buffer
 * @param {string} [ext]
 * @param {{
 *   ffprobePath?: string,
 *   execFileFn?: typeof execFile,
 *   strictProbe?: boolean
 * }} [options]
 * @returns {Promise<number>}
 */
export async function probeMediaDuration(buffer, ext = 'mp4', options = {}) {
	const validBuf = validateMediaBuffer(buffer, {
		label: 'probe media',
		maxBytes: Math.max(DEFAULT_MAX_VIDEO_BYTES, buffer?.length || 0)
	})
	const ffprobeBin = options.ffprobePath || 'ffprobe'

	try {
		return await withTempFiles([{ prefix: 'sa_probe', ext }], async ([inPath]) => {
			await fs.writeFile(/** @type {string} */ (inPath), validBuf)
			const { stdout } = await runExecFile(
				ffprobeBin,
				[
					'-v',
					'error',
					'-show_entries',
					'format=duration',
					'-of',
					'default=noprint_wrappers=1:nokey=1',
					/** @type {string} */ (inPath)
				],
				{ execFileFn: options.execFileFn }
			)
			const sec = Number(stdout.trim())
			return Number.isFinite(sec) && sec > 0 ? sec : 0
		})
	} catch (err) {
		const isMissingFfprobe = err instanceof Boom && err.output?.statusCode === 503
		if (options.strictProbe && isMissingFfprobe) {
			throw err
		}

		try {
			const mm = await import('music-metadata')
			const meta = await mm.parseBuffer(validBuf, undefined, { duration: true })
			const sec = Number(meta.format?.duration || 0)
			return Number.isFinite(sec) && sec > 0 ? sec : 0
		} catch {
			if (options.strictProbe) {
				throw err
			}

			return 0
		}
	}
}

/**
 * Validates that media duration does not exceed `maxDurationSeconds` (default 25s).
 *
 * @param {number} seconds
 * @param {number} [maxDurationSeconds]
 * @param {string} [label]
 */
export function assertValidDuration(seconds, maxDurationSeconds = MAX_DURATION_SECONDS, label = 'media') {
	if (Number.isFinite(seconds) && seconds > maxDurationSeconds) {
		throw new Boom(
			`Invalid ${label} duration: ${seconds.toFixed(1)}s exceeds maximum allowed duration of ${maxDurationSeconds} seconds`,
			{ statusCode: 400 }
		)
	}
}

/**
 * Unwraps nested WhatsApp container messages (ephemeral, viewOnce, edited, documentWithCaption).
 *
 * @param {any} raw
 * @returns {Record<string, any>}
 */
export function unwrapMessageContainer(raw) {
	let cur = raw
	for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
		const next =
			cur.ephemeralMessage?.message ||
			cur.viewOnceMessageV2?.message ||
			cur.viewOnceMessageV2Extension?.message ||
			cur.viewOnceMessage?.message ||
			cur.documentWithCaptionMessage?.message ||
			cur.editedMessage?.message ||
			cur.associatedChildMessage?.message
		if (!next) break
		cur = next
	}

	return cur && typeof cur === 'object' ? cur : {}
}

/**
 * @typedef {Object} DetectedMediaInfo
 * @property {'image' | 'video' | 'webp' | 'audio' | null} kind
 * @property {string} mime
 * @property {number} seconds
 * @property {boolean} [isAnimated]
 * @property {boolean} [ptt]
 * @property {number} [fileLength]
 * @property {any} mediaObj
 * @property {'image' | 'video' | 'sticker' | 'audio' | 'document' | null} dlType
 */

/**
 * Detects visual or audio media metadata from a raw Baileys `WAMessage`, serialized message,
 * or quoted message object.
 *
 * @param {any} node
 * @returns {DetectedMediaInfo}
 */
export function detectMediaInfo(node) {
	if (!node || typeof node !== 'object') {
		return { kind: null, mime: '', seconds: 0, mediaObj: null, dlType: null }
	}

	const rawMessage =
		node.message ||
		node.fakeObj?.message ||
		(node.imageMessage || node.videoMessage || node.stickerMessage || node.audioMessage || node.documentMessage
			? node
			: {})
	const container = unwrapMessageContainer(rawMessage)
	const mtype =
		node.mtype ||
		node.type ||
		Object.keys(container).find(k =>
			/imageMessage|videoMessage|stickerMessage|audioMessage|documentMessage/i.test(k)
		) ||
		''

	const directMsg =
		node.msg &&
		typeof node.msg === 'object' &&
		(node.msg.mediaKey || node.msg.url || node.msg.directPath || node.msg.mimetype)
			? node.msg
			: null

	const mediaObj =
		directMsg ||
		container[mtype] ||
		container.videoMessage ||
		container.imageMessage ||
		container.stickerMessage ||
		container.audioMessage ||
		container.documentMessage ||
		(node.mediaKey || node.url || node.directPath ? node : null)

	const mime = String(node.mimetype || mediaObj?.mimetype || '').toLowerCase()
	const seconds = Number(mediaObj?.seconds || node.seconds || node.msg?.seconds || 0)
	const rawLength = Number(mediaObj?.fileLength?.low ?? mediaObj?.fileLength ?? node.fileLength ?? 0)
	const fileLength = Number.isFinite(rawLength) && rawLength > 0 ? rawLength : 0

	if (/video/i.test(mime) || /videoMessage/i.test(mtype)) {
		const dlType = /documentMessage/i.test(mtype) ? 'document' : 'video'
		return { kind: 'video', mime: mime || 'video/mp4', seconds, fileLength, mediaObj, dlType }
	}

	if (/webp/i.test(mime) || /stickerMessage/i.test(mtype)) {
		const isAnimated = Boolean(mediaObj?.isAnimated)
		return {
			kind: 'webp',
			mime: 'image/webp',
			seconds,
			isAnimated,
			fileLength,
			mediaObj,
			dlType: 'sticker'
		}
	}

	if (/image/i.test(mime) || /imageMessage/i.test(mtype)) {
		const dlType = /documentMessage/i.test(mtype) ? 'document' : 'image'
		return { kind: 'image', mime: mime || 'image/jpeg', seconds: 0, fileLength, mediaObj, dlType }
	}

	if (/audio|ogg|opus|mpeg|mp3|wav|m4a|aac/i.test(mime) || /audioMessage/i.test(mtype)) {
		const dlType = /documentMessage/i.test(mtype) ? 'document' : 'audio'
		const ptt = Boolean(mediaObj?.ptt || node.ptt)
		return { kind: 'audio', mime: mime || 'audio/mpeg', seconds, ptt, fileLength, mediaObj, dlType }
	}

	return { kind: null, mime: '', seconds: 0, mediaObj: null, dlType: null }
}

/**
 * Extracts a quoted message object from either a serialized message (`m.quoted`) or a raw
 * Baileys `WAMessage` (`contextInfo.quotedMessage`).
 *
 * @param {any} m
 * @returns {any | null}
 */
export function extractQuotedNode(m) {
	if (!m || typeof m !== 'object') return null
	if (m.quoted && typeof m.quoted === 'object') return m.quoted

	const container = unwrapMessageContainer(m.message || {})
	for (const val of Object.values(container)) {
		const ctx = val && typeof val === 'object' ? val.contextInfo : null
		if (ctx?.quotedMessage) {
			return {
				key: {
					remoteJid: m.key?.remoteJid || m.chat || '',
					fromMe: false,
					id: ctx.stanzaId || '',
					participant: ctx.participant
				},
				message: ctx.quotedMessage
			}
		}
	}

	return null
}

/**
 * Downloads media bytes from a message node using resolved Baileys download helpers,
 * enforcing maximum byte limits during streaming.
 *
 * @param {any} node
 * @param {DetectedMediaInfo} info
 * @param {any} client
 * @param {{
 *   baileys?: ResolvedBaileysExports,
 *   maxBytes?: number
 * }} [options]
 * @returns {Promise<Buffer>}
 */
export async function downloadMediaBuffer(node, info, client, options = {}) {
	if (!node) {
		throw new Boom('Cannot download media: message node is missing', { statusCode: 400 })
	}

	const maxBytes =
		options.maxBytes ??
		(info?.kind === 'image' || info?.kind === 'webp'
			? DEFAULT_MAX_IMAGE_BYTES
			: info?.kind === 'audio'
				? DEFAULT_MAX_AUDIO_BYTES
				: DEFAULT_MAX_VIDEO_BYTES)

	if (info?.fileLength && info.fileLength > maxBytes) {
		throw new Boom(`Media size (${info.fileLength} bytes) exceeds maximum allowed download limit (${maxBytes} bytes)`, {
			statusCode: 413
		})
	}

	const baileys = options.baileys || (await resolveBaileysPackage())
	/** @type {Error[]} */
	const errors = []

	if (
		typeof baileys?.downloadContentFromMessage === 'function' &&
		info?.mediaObj &&
		info?.dlType &&
		(info.mediaObj.mediaKey || info.mediaObj.directPath || info.mediaObj.url)
	) {
		try {
			const stream = await baileys.downloadContentFromMessage(info.mediaObj, info.dlType)
			/** @type {Buffer[]} */
			const chunks = []
			let total = 0
			for await (const chunk of stream) {
				const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
				total += bufChunk.length
				if (total > maxBytes) {
					throw new Boom(`Downloaded media exceeded maximum allowed limit (${maxBytes} bytes)`, {
						statusCode: 413
					})
				}

				chunks.push(bufChunk)
			}

			const buf = Buffer.concat(chunks, total)
			if (buf.length > 0) return buf
		} catch (err) {
			if (err instanceof Boom && err.output?.statusCode === 413) throw err
			if (err instanceof Error) errors.push(err)
		}
	}

	const silentLogger = {
		level: 'silent',
		info: () => {},
		error: () => {},
		warn: () => {},
		debug: () => {},
		trace: () => {},
		child: function () {
			return this
		}
	}

	if (typeof baileys?.downloadMediaMessage === 'function' && (node.fakeObj?.message || node.message)) {
		try {
			const msgObj = node.fakeObj?.message ? node.fakeObj : node
			const buf = await baileys.downloadMediaMessage(
				msgObj,
				'buffer',
				{},
				{
					logger: client?.logger || silentLogger,
					reuploadRequest: client?.updateMediaMessage
				}
			)
			if (buf?.length) {
				return validateMediaBuffer(buf, { label: 'downloaded media', maxBytes })
			}
		} catch (err) {
			if (err instanceof Boom && err.output?.statusCode === 413) throw err
			if (err instanceof Error) errors.push(err)
		}
	}

	if (typeof baileys?.downloadMediaMessage === 'function' && info?.mediaObj && info?.dlType) {
		try {
			const synthetic = {
				key: node.key || { remoteJid: node.chat || 'status@broadcast', id: '0' },
				message: { [`${info.dlType}Message`]: info.mediaObj }
			}
			const buf = await baileys.downloadMediaMessage(
				synthetic,
				'buffer',
				{},
				{
					logger: client?.logger || silentLogger,
					reuploadRequest: client?.updateMediaMessage
				}
			)
			if (buf?.length) {
				return validateMediaBuffer(buf, { label: 'downloaded media', maxBytes })
			}
		} catch (err) {
			if (err instanceof Boom && err.output?.statusCode === 413) throw err
			if (err instanceof Error) errors.push(err)
		}
	}

	if (typeof node.download === 'function') {
		try {
			const buf = await node.download()
			if (buf?.length) {
				return validateMediaBuffer(buf, { label: 'downloaded media', maxBytes })
			}
		} catch (err) {
			if (err instanceof Boom && err.output?.statusCode === 413) throw err
			if (err instanceof Error) errors.push(err)
		}
	}

	if (typeof client?.downloadMediaMessage === 'function' && (node.fakeObj?.message || node.message)) {
		try {
			const msgObj = node.fakeObj?.message ? node.fakeObj : node
			const buf = await client.downloadMediaMessage(msgObj, 'buffer')
			if (buf?.length) {
				return validateMediaBuffer(buf, { label: 'downloaded media', maxBytes })
			}
		} catch (err) {
			if (err instanceof Boom && err.output?.statusCode === 413) throw err
			if (err instanceof Error) errors.push(err)
		}
	}

	const lastReason = errors[0]?.message ? `: ${errors[0].message}` : ''
	throw new Boom(`Failed to download media content${lastReason}`, { statusCode: 502 })
}
