// @ts-check
import { Boom } from '@hapi/boom'
import { DEFAULT_SESSION_SECONDS } from './media.js'

const DEFAULT_MAX_SESSIONS = 500

/**
 * @typedef {Object} AudioStickerSessionEntry
 * @property {string} key
 * @property {string} chat
 * @property {string} sender
 * @property {Buffer} stickerBuffer
 * @property {boolean} isAnimated
 * @property {string} packname
 * @property {string} author
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {boolean} processing
 * @property {ReturnType<typeof setTimeout> | null} timer
 */

/**
 * Builds a deterministic session key from chat JID and sender JID.
 *
 * @param {string} chat
 * @param {string} [sender]
 * @returns {string}
 */
export function buildSessionKey(chat, sender) {
	const cleanChat = String(chat || '').trim()
	const cleanSender = String(sender || chat || '').trim()
	if (!cleanChat) {
		throw new Boom('Cannot build audio sticker session key: chat JID is empty', { statusCode: 400 })
	}

	return `${cleanChat}:${cleanSender}`
}

/**
 * Creates an isolated in-memory temporary session store (default TTL 60s) with:
 * - Unreferenced timers (`timer.unref()`) that never leak event-loop handles
 * - Automatic timer cleanup on overwrite, cancel, expiry, and socket shutdown
 * -Bounded capacity (`maxSessions`) to prevent memory exhaustion
 * - Atomic `processing` flag to block concurrent double-processing
 *
 * @param {{
 *   sessionSeconds?: number,
 *   maxSessions?: number
 * }} [config]
 */
export function createAudioStickerSessionManager(config = {}) {
	const defaultTtlSeconds = config.sessionSeconds ?? DEFAULT_SESSION_SECONDS
	const maxSessions = config.maxSessions ?? DEFAULT_MAX_SESSIONS

	/** @type {Map<string, AudioStickerSessionEntry>} */
	const store = new Map()

	/**
	 * @param {string} key
	 * @returns {boolean}
	 */
	function removeByKey(key) {
		const existing = store.get(key)
		if (!existing) return false
		if (existing.timer) {
			clearTimeout(existing.timer)
			existing.timer = null
		}

		store.delete(key)
		return true
	}

	function pruneIfNeeded() {
		const now = Date.now()
		for (const [k, entry] of store.entries()) {
			if (now >= entry.expiresAt && !entry.processing) {
				removeByKey(k)
			}
		}

		while (store.size >= maxSessions) {
			const oldestKey = store.keys().next().value
			if (!oldestKey) break
			removeByKey(oldestKey)
		}
	}

	return {
		/**
		 * Starts (or replaces) a temporary 60-second audio sticker session in memory.
		 *
		 * @param {{
		 *   chat: string,
		 *   sender?: string,
		 *   stickerBuffer: Buffer,
		 *   isAnimated?: boolean,
		 *   packname?: string,
		 *   author?: string,
		 *   ttlSeconds?: number,
		 *   onExpire?: (entry: Omit<AudioStickerSessionEntry, 'timer'>) => void | Promise<void>
		 * }} params
		 * @returns {Omit<AudioStickerSessionEntry, 'timer'>}
		 */
		start(params) {
			if (!Buffer.isBuffer(params?.stickerBuffer) || params.stickerBuffer.length === 0) {
				throw new Boom('Cannot start session: stickerBuffer must be a non-empty Buffer', {
					statusCode: 400
				})
			}

			const key = buildSessionKey(params.chat, params.sender)
			removeByKey(key)
			pruneIfNeeded()

			const ttlSec = params.ttlSeconds ?? defaultTtlSeconds
			const ttlMs = Math.max(100, Math.round(ttlSec * 1000))
			const now = Date.now()

			/** @type {AudioStickerSessionEntry} */
			const entry = {
				key,
				chat: String(params.chat).trim(),
				sender: String(params.sender || params.chat).trim(),
				stickerBuffer: params.stickerBuffer,
				isAnimated: Boolean(params.isAnimated),
				packname: String(params.packname ?? 'Bailyes 2K26'),
				author: String(params.author ?? '@bilzxdev2k26'),
				createdAt: now,
				expiresAt: now + ttlMs,
				processing: false,
				timer: null
			}

			const timer = setTimeout(() => {
				const current = store.get(key)
				if (!current || current !== entry) return
				store.delete(key)
				entry.timer = null
				if (typeof params.onExpire === 'function') {
					const snapshot = {
						key: entry.key,
						chat: entry.chat,
						sender: entry.sender,
						stickerBuffer: entry.stickerBuffer,
						isAnimated: entry.isAnimated,
						packname: entry.packname,
						author: entry.author,
						createdAt: entry.createdAt,
						expiresAt: entry.expiresAt,
						processing: entry.processing
					}
					Promise.resolve(params.onExpire(snapshot)).catch(() => {})
				}
			}, ttlMs)

			if (typeof timer.unref === 'function') {
				timer.unref()
			}

			entry.timer = timer
			store.set(key, entry)

			return {
				key: entry.key,
				chat: entry.chat,
				sender: entry.sender,
				stickerBuffer: entry.stickerBuffer,
				isAnimated: entry.isAnimated,
				packname: entry.packname,
				author: entry.author,
				createdAt: entry.createdAt,
				expiresAt: entry.expiresAt,
				processing: entry.processing
			}
		},

		/**
		 * Retrieves an active non-expired session for `(chat, sender)`, or `null` if none exists.
		 *
		 * @param {string} chat
		 * @param {string} [sender]
		 * @returns {AudioStickerSessionEntry | null}
		 */
		get(chat, sender) {
			if (!chat) return null
			const key = buildSessionKey(chat, sender)
			const entry = store.get(key)
			if (!entry) return null
			if (Date.now() >= entry.expiresAt && !entry.processing) {
				removeByKey(key)
				return null
			}

			return entry
		},

		/**
		 * Atomically marks an active session as `processing = true` to prevent double execution.
		 * Returns `null` if no session exists, if expired, or if already processing.
		 *
		 * @param {string} chat
		 * @param {string} [sender]
		 * @returns {AudioStickerSessionEntry | null}
		 */
		tryBeginProcessing(chat, sender) {
			const entry = this.get(chat, sender)
			if (!entry || entry.processing) return null
			entry.processing = true
			return entry
		},

		/**
		 * Releases the processing lock, or removes the session on completion.
		 *
		 * @param {string} chat
		 * @param {string} [sender]
		 * @param {{ clear?: boolean }} [opts]
		 */
		finishProcessing(chat, sender, opts = {}) {
			if (!chat) return
			const key = buildSessionKey(chat, sender)
			if (opts.clear) {
				removeByKey(key)
				return
			}

			const entry = store.get(key)
			if (entry) {
				entry.processing = false
				if (Date.now() >= entry.expiresAt) {
					removeByKey(key)
				}
			}
		},

		/**
		 * Cancels an active session and clears its timeout timer.
		 *
		 * @param {string} chat
		 * @param {string} [sender]
		 * @returns {boolean}
		 */
		cancel(chat, sender) {
			if (!chat) return false
			const key = buildSessionKey(chat, sender)
			return removeByKey(key)
		},

		/**
		 * Clears every active session and cancels all pending timers.
		 */
		clearAll() {
			for (const entry of store.values()) {
				if (entry.timer) {
					clearTimeout(entry.timer)
					entry.timer = null
				}
			}

			store.clear()
		},

		/**
		 * Number of sessions currently held in memory.
		 *
		 * @returns {number}
		 */
		size() {
			return store.size
		}
	}
}

/**
 * Formats multi-line body text with `> ` blockquotes.
 *
 * @param {string} [text]
 * @returns {string}
 */
export function quoteLines(text = '') {
	return String(text)
		.split('\n')
		.map(line => line.trim())
		.filter(Boolean)
		.map(line => (line.startsWith('>') ? line : `> ${line}`))
		.join('\n')
}

/**
 * Renders a formatted section header.
 *
 * @param {string} title
 * @param {string} [subtitle]
 * @returns {string}
 */
export function renderHeader(title, subtitle = '') {
	const head = `◈ *${title}*`
	const sub = subtitle ? `\n_${subtitle}_` : ''
	return `${head}${sub}\n────────────────────────`
}

/**
 * Renders key-value metadata lines.
 *
 * @param {Array<[string, any]>} [entries]
 * @returns {string}
 */
export function renderKV(entries = []) {
	return entries
		.filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
		.map(([k, v]) => `> │ *${k}:* ${v}`)
		.join('\n')
}

/**
 * Renders numbered step instructions.
 *
 * @param {string[]} [steps]
 * @returns {string}
 */
export function renderSteps(steps = []) {
	return steps.map((s, idx) => `> ${idx + 1}. ${s}`).join('\n')
}

/**
 * Composes a complete interactive status message.
 *
 * @param {string} headerText
 * @param {string} [bodyText]
 * @param {string} [footer]
 * @returns {string}
 */
export function composeMessage(headerText, bodyText = '', footer = '> _Bailyes 2K26 • Audio Sticker_') {
	const quotedBody = bodyText ? `\n${quoteLines(bodyText)}` : ''
	const footerLine = footer ? `\n${footer}` : ''
	return `${headerText}${quotedBody}${footerLine}`
}
