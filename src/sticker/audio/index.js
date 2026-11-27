// @ts-check
import { Boom } from '@hapi/boom'
import { proto as builtinProto } from '../../../WAProto/index.js'
import {
	downloadContentFromMessage as builtinDownloadContentFromMessage,
	downloadMediaMessage as builtinDownloadMediaMessage,
	prepareWAMessageMedia as builtinPrepareWAMessageMedia
} from '../../Utils/index.js'
import { buildAudioMessageFromBuffer, convertToOggOpus, generateWaveform, parseFfmpegDuration } from './audio.js'
import {
	addStickerExif,
	buildExifPayload,
	extractStickerExif,
	injectExifRiffFallback,
	isWebpAnimated,
	isWebpBuffer
} from './exif.js'
import { imageBufferToWebp } from './image.js'
import {
	assertValidDuration,
	BAILEYS_CANDIDATES,
	clearBaileysResolutionCache,
	DEFAULT_MAX_AUDIO_BYTES,
	DEFAULT_MAX_IMAGE_BYTES,
	DEFAULT_MAX_VIDEO_BYTES,
	DEFAULT_SESSION_SECONDS,
	detectMediaInfo,
	downloadMediaBuffer,
	extractQuotedNode,
	MAX_DURATION_SECONDS,
	probeMediaDuration,
	resolveBaileysPackage,
	resolveInputBuffer,
	runExecFile,
	sanitizeExtension,
	unwrapMessageContainer,
	validateBaileysExports,
	validateMediaBuffer,
	withTempFiles
} from './media.js'
import { inspectAudioStickerProtoSupport, sendAudioStickerPayload } from './protobuf.js'
import {
	buildSessionKey,
	composeMessage,
	createAudioStickerSessionManager,
	quoteLines,
	renderHeader,
	renderKV,
	renderSteps
} from './session.js'
import { videoBufferToAnimatedWebp } from './video.js'

const BUILTIN_BAILEYS_EXPORTS = {
	prepareWAMessageMedia: builtinPrepareWAMessageMedia,
	proto: builtinProto,
	downloadMediaMessage: builtinDownloadMediaMessage,
	downloadContentFromMessage: builtinDownloadContentFromMessage
}

/**
 * Resolves Baileys helpers by checking `BAILEYS_CANDIDATES` in order first,
 * falling back cleanly to `@bilzxball/bailyes-2k26`'s built-in validated exports.
 *
 * @param {{
 *   importer?: (specifier: string) => Promise<any>,
 *   allowFallback?: boolean,
 *   useCache?: boolean
 * }} [options]
 */
export async function getCompatibleBaileys(options = {}) {
	return await resolveBaileysPackage({
		importer: options.importer,
		fallbackModule: BUILTIN_BAILEYS_EXPORTS,
		fallbackName: '@bilzxball/bailyes-2k26',
		allowFallback: options.allowFallback ?? true,
		useCache: options.useCache
	})
}

/**
 * Infers an audio file extension from a MIME type string.
 *
 * @param {string} [mime]
 * @param {'video' | 'audio' | string | null} [kind]
 * @returns {string}
 */
export function inferAudioExtension(mime = '', kind = null) {
	if (kind === 'video') return 'mp4'
	if (/ogg|opus/i.test(mime)) return 'ogg'
	if (/mp4|m4a|aac/i.test(mime)) return 'm4a'
	if (/wav/i.test(mime)) return 'wav'
	return 'mp3'
}

/**
 * Converts a visual buffer (`image`, `video`, or `webp`) into a WhatsApp WebP sticker buffer
 * and embeds EXIF (`packname`, `author`, `emojis`) metadata while preserving animation.
 *
 * @param {Buffer | Uint8Array} buffer
 * @param {'image' | 'video' | 'webp'} kind
 * @param {{
 *   packname?: string,
 *   author?: string,
 *   emojis?: string[],
 *   knownSeconds?: number,
 *   maxDurationSeconds?: number,
 *   maxImageBytes?: number,
 *   maxVideoBytes?: number,
 *   sharpLoader?: () => Promise<any>,
 *   webpMuxLoader?: () => Promise<any>,
 *   ffmpegPath?: string,
 *   ffprobePath?: string,
 *   execFileFn?: import('node:child_process').execFile
 * }} [options]
 * @returns {Promise<{ stickerBuffer: Buffer, isAnimated: boolean }>}
 */
export async function buildStickerWithExif(buffer, kind, options = {}) {
	const packname = options.packname ?? 'Bailyes 2K26'
	const author = options.author ?? '@bilzxdev2k26'

	/** @type {Buffer} */
	let rawWebp
	if (kind === 'video') {
		rawWebp = await videoBufferToAnimatedWebp(buffer, {
			knownSeconds: options.knownSeconds,
			maxBytes: options.maxVideoBytes,
			maxDurationSeconds: options.maxDurationSeconds,
			ffmpegPath: options.ffmpegPath,
			ffprobePath: options.ffprobePath,
			execFileFn: options.execFileFn
		})
	} else if (kind === 'webp') {
		const validBuf = validateMediaBuffer(buffer, {
			label: 'sticker webp',
			maxBytes: options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES
		})
		rawWebp = isWebpBuffer(validBuf)
			? validBuf
			: await imageBufferToWebp(validBuf, {
					maxBytes: options.maxImageBytes,
					sharpLoader: options.sharpLoader,
					ffmpegPath: options.ffmpegPath,
					execFileFn: options.execFileFn
				})
	} else if (kind === 'image') {
		rawWebp = await imageBufferToWebp(buffer, {
			maxBytes: options.maxImageBytes,
			sharpLoader: options.sharpLoader,
			ffmpegPath: options.ffmpegPath,
			execFileFn: options.execFileFn
		})
	} else {
		throw new Boom(`Unsupported visual media kind: "${String(kind)}"`, { statusCode: 400 })
	}

	const stickerBuffer = await addStickerExif(rawWebp, packname, author, {
		emojis: options.emojis,
		webpMuxLoader: options.webpMuxLoader
	})
	const isAnimated = kind === 'video' || isWebpAnimated(stickerBuffer)

	return { stickerBuffer, isAnimated }
}

/**
 * @typedef {Object} AudioStickerInput
 * @property {Buffer | Uint8Array | string} [image] Raw image buffer or file path.
 * @property {Buffer | Uint8Array | string} [video] Raw video buffer or file path (<= 25s).
 * @property {Buffer | Uint8Array | string} [sticker] Existing WebP buffer or file path.
 * @property {any} [visualMessage] Baileys message or quoted node containing image/video/sticker.
 * @property {any} [message] Alias for `visualMessage`.
 * @property {Buffer | Uint8Array | string} [audio] Raw audio buffer or file path.
 * @property {any} [audioMessage] Baileys message or quoted node containing audio/PTT/video.
 * @property {string} [audioExt] Optional audio input extension hint (`mp3`, `ogg`, `m4a`, `wav`, `mp4`).
 * @property {string} [audioMime] Optional audio MIME type hint.
 * @property {number} [audioSeconds] Optional known audio duration in seconds.
 * @property {number} [videoSeconds] Optional known video duration in seconds.
 * @property {string} [packname] Sticker pack name embedded in EXIF.
 * @property {string} [author] Sticker author/publisher embedded in EXIF.
 * @property {string[]} [emojis] Optional sticker emoji array.
 * @property {boolean} [startSessionIfNoAudio] Start a 60s temporary session if audio is omitted or silent.
 * @property {string} [sender] Optional sender JID for session scoping in group chats.
 */

/**
 * @typedef {Object} AudioStickerRuntimeOptions
 * @property {any} [quoted] Optional message to quote on delivery.
 * @property {number} [maxDurationSeconds] Max media duration in seconds (default 25).
 * @property {number} [sessionSeconds] Temporary session TTL in seconds (default 60).
 * @property {number} [maxImageBytes] Max image size in bytes.
 * @property {number} [maxVideoBytes] Max video size in bytes.
 * @property {number} [maxAudioBytes] Max audio size in bytes.
 * @property {boolean} [preferNative] Attempt native delivery only if verified in protobuf schema (default true).
 * @property {import('./media.js').ResolvedBaileysExports} [baileys] Optional pre-resolved Baileys module.
 * @property {() => Promise<any>} [sharpLoader] Optional custom sharp loader.
 * @property {() => Promise<any>} [webpMuxLoader] Optional custom node-webpmux loader.
 * @property {string} [ffmpegPath] Optional path to ffmpeg binary.
 * @property {string} [ffprobePath] Optional path to ffprobe binary.
 * @property {import('node:child_process').execFile} [execFileFn] Optional custom execFile implementation.
 */

/**
 * Prepares a combined audio-sticker bundle (`stickerBuffer` with EXIF + `oggBuffer` Opus PTT + `waveform`)
 * from buffers, file paths, or Baileys message objects without transmitting over the network.
 *
 * @param {any} client
 * @param {AudioStickerInput} content
 * @param {AudioStickerRuntimeOptions} [options]
 */
export async function prepareAudioSticker(client, content, options = {}) {
	if (!content || typeof content !== 'object') {
		throw new Boom('Invalid audio sticker content: expected an options object', { statusCode: 400 })
	}

	const baileys = options.baileys || (await getCompatibleBaileys())
	const maxDurationSeconds = options.maxDurationSeconds ?? MAX_DURATION_SECONDS
	const packname = content.packname ?? 'Bailyes 2K26'
	const author = content.author ?? '@bilzxdev2k26'

	/** @type {'image' | 'video' | 'webp' | null} */
	let visualKind = null
	/** @type {Buffer | null} */
	let visualBuffer = null
	let videoSeconds = Number(content.videoSeconds || 0)

	if (content.sticker !== undefined) {
		visualBuffer = await resolveInputBuffer(content.sticker, {
			label: 'sticker',
			maxBytes: options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES
		})
		visualKind = isWebpBuffer(visualBuffer) ? 'webp' : 'image'
	} else if (content.image !== undefined) {
		visualBuffer = await resolveInputBuffer(content.image, {
			label: 'image',
			maxBytes: options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES
		})
		visualKind = isWebpBuffer(visualBuffer) ? 'webp' : 'image'
	} else if (content.video !== undefined) {
		visualBuffer = await resolveInputBuffer(content.video, {
			label: 'video',
			maxBytes: options.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES
		})
		visualKind = 'video'
	} else if (content.visualMessage || content.message) {
		const rawVisualMsg = content.visualMessage || content.message
		const ownInfo = detectMediaInfo(rawVisualMsg)
		const quotedNode = extractQuotedNode(rawVisualMsg)
		const quotedInfo = detectMediaInfo(quotedNode)

		const useOwn = ownInfo.kind === 'image' || ownInfo.kind === 'video' || ownInfo.kind === 'webp'
		const useQuoted =
			!useOwn && (quotedInfo.kind === 'image' || quotedInfo.kind === 'video' || quotedInfo.kind === 'webp')

		if (!useOwn && !useQuoted) {
			throw new Boom('No image, video, or sticker media found in the provided message', {
				statusCode: 400
			})
		}

		const targetNode = useOwn ? rawVisualMsg : quotedNode
		const targetInfo = useOwn ? ownInfo : quotedInfo
		visualKind = /** @type {'image' | 'video' | 'webp'} */ (targetInfo.kind)
		videoSeconds = videoSeconds || targetInfo.seconds || 0
		visualBuffer = await downloadMediaBuffer(targetNode, targetInfo, client, {
			baileys,
			maxBytes:
				visualKind === 'video'
					? (options.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES)
					: (options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES)
		})
	} else {
		throw new Boom(
			'Missing visual input: provide `image`, `video`, `sticker`, or `visualMessage` in sock.sticker.audio()',
			{ statusCode: 400 }
		)
	}

	if (visualKind === 'video') {
		if (videoSeconds <= 0) {
			videoSeconds = await probeMediaDuration(visualBuffer, 'mp4', {
				ffprobePath: options.ffprobePath,
				execFileFn: options.execFileFn
			})
		}

		assertValidDuration(videoSeconds, maxDurationSeconds, 'video')
	}

	const { stickerBuffer, isAnimated } = await buildStickerWithExif(visualBuffer, visualKind, {
		packname,
		author,
		emojis: content.emojis,
		knownSeconds: videoSeconds,
		maxDurationSeconds,
		maxImageBytes: options.maxImageBytes,
		maxVideoBytes: options.maxVideoBytes,
		sharpLoader: options.sharpLoader,
		webpMuxLoader: options.webpMuxLoader,
		ffmpegPath: options.ffmpegPath,
		ffprobePath: options.ffprobePath,
		execFileFn: options.execFileFn
	})

	/** @type {Buffer | null} */
	let audioInputBuf = null
	let audioExt = content.audioExt || inferAudioExtension(content.audioMime || '', null)
	let audioSeconds = Number(content.audioSeconds || 0)

	if (content.audio !== undefined) {
		if (typeof content.audio === 'string' && !content.audioExt && !content.audioMime) {
			const extMatch = content.audio.trim().split('.').pop()
			if (extMatch) audioExt = sanitizeExtension(extMatch, 'mp3')
		}

		audioInputBuf = await resolveInputBuffer(content.audio, {
			label: 'audio',
			maxBytes: options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES
		})
	} else if (content.audioMessage) {
		const ownAudioInfo = detectMediaInfo(content.audioMessage)
		const quotedAudioNode = extractQuotedNode(content.audioMessage)
		const quotedAudioInfo = detectMediaInfo(quotedAudioNode)

		const useOwnAudio = ownAudioInfo.kind === 'audio' || ownAudioInfo.kind === 'video'
		const useQuotedAudio = !useOwnAudio && (quotedAudioInfo.kind === 'audio' || quotedAudioInfo.kind === 'video')

		if (!useOwnAudio && !useQuotedAudio) {
			throw new Boom('No audio, voice note, or video stream found in `audioMessage`', {
				statusCode: 400
			})
		}

		const targetAudioNode = useOwnAudio ? content.audioMessage : quotedAudioNode
		const targetAudioInfo = useOwnAudio ? ownAudioInfo : quotedAudioInfo
		audioExt = content.audioExt || inferAudioExtension(targetAudioInfo.mime, targetAudioInfo.kind)
		audioSeconds = audioSeconds || targetAudioInfo.seconds || 0
		audioInputBuf = await downloadMediaBuffer(targetAudioNode, targetAudioInfo, client, {
			baileys,
			maxBytes: options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES
		})
	} else if (visualKind === 'video') {
		audioInputBuf = visualBuffer
		audioExt = 'mp4'
		audioSeconds = videoSeconds
	}

	const protoSupport = inspectAudioStickerProtoSupport(baileys.proto)

	if (!audioInputBuf) {
		return {
			hasAudio: false,
			stickerBuffer,
			isAnimated,
			audioMessage: null,
			oggBuffer: null,
			seconds: 0,
			waveform: null,
			packname,
			author,
			protoSupport
		}
	}

	const shouldPrepareProtoMedia = Boolean(protoSupport.supported && (options.preferNative ?? true))
	const audioBundle = await buildAudioMessageFromBuffer(client, audioInputBuf, audioExt, {
		fallbackSeconds: audioSeconds,
		maxBytes: options.maxAudioBytes,
		maxDurationSeconds,
		prepareMedia: shouldPrepareProtoMedia,
		baileys,
		ffmpegPath: options.ffmpegPath,
		ffprobePath: options.ffprobePath,
		execFileFn: options.execFileFn
	})

	return {
		hasAudio: true,
		stickerBuffer,
		isAnimated,
		audioMessage: audioBundle.audioMessage,
		oggBuffer: audioBundle.oggBuffer,
		seconds: audioBundle.seconds,
		waveform: audioBundle.waveform,
		packname,
		author,
		protoSupport
	}
}

/**
 * Extracts normalized chat JID and sender JID from a message object.
 *
 * @param {any} m
 * @returns {{ chat: string, sender: string }}
 */
function resolveMessageActor(m) {
	const chat = String(m?.chat || m?.key?.remoteJid || '').trim()
	const sender = String(m?.sender || m?.key?.participant || m?.participant || chat).trim()
	return { chat, sender }
}

/**
 * Creates the callable `sock.sticker.audio` API bound to a Baileys socket instance,
 * including interactive 60-second session management, reply media handling, cancellation,
 * protocol schema inspection, and transparent delivery fallback.
 *
 * @param {any} sock
 * @param {{
 *   sessionSeconds?: number,
 *   maxSessions?: number,
 *   defaultPackname?: string,
 *   defaultAuthor?: string,
 *   footer?: string
 * }} [controllerConfig]
 */
export function createAudioStickerApi(sock, controllerConfig = {}) {
	const sessionManager = createAudioStickerSessionManager({
		sessionSeconds: controllerConfig.sessionSeconds ?? DEFAULT_SESSION_SECONDS,
		maxSessions: controllerConfig.maxSessions
	})

	if (typeof sock?.registerSocketEndHandler === 'function') {
		sock.registerSocketEndHandler(() => {
			sessionManager.clearAll()
		})
	}

	const defaultPackname = controllerConfig.defaultPackname ?? 'Bailyes 2K26'
	const defaultAuthor = controllerConfig.defaultAuthor ?? '@bilzxdev2k26'
	const footerText = controllerConfig.footer ?? '> _Bailyes 2K26 • Audio Sticker_'

	/**
	 * Main socket API: `await sock.sticker.audio(jid, content, options)`
	 *
	 * @param {string} jid
	 * @param {AudioStickerInput} content
	 * @param {AudioStickerRuntimeOptions} [options]
	 */
	const audioStickerFn = async (jid, content, options = {}) => {
		if (typeof jid !== 'string' || !jid.trim()) {
			throw new Boom('Invalid target JID: expected a non-empty WhatsApp JID string', { statusCode: 400 })
		}

		if (!content || typeof content !== 'object') {
			throw new Boom('Invalid audio sticker content: expected an object', { statusCode: 400 })
		}

		const baileys = options.baileys || (await getCompatibleBaileys())
		let prepared
		try {
			prepared = await prepareAudioSticker(
				sock,
				{
					...content,
					packname: content.packname ?? defaultPackname,
					author: content.author ?? defaultAuthor
				},
				{ ...options, baileys }
			)
		} catch (err) {
			const isSilentVideo =
				content.startSessionIfNoAudio &&
				content.video !== undefined &&
				err instanceof Boom &&
				err.output?.statusCode === 422

			if (!isSilentVideo || content.video === undefined) {
				throw err
			}

			const videoBuf = await resolveInputBuffer(content.video, {
				label: 'video',
				maxBytes: options.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES
			})
			const built = await buildStickerWithExif(videoBuf, 'video', {
				packname: content.packname ?? defaultPackname,
				author: content.author ?? defaultAuthor,
				emojis: content.emojis,
				maxDurationSeconds: options.maxDurationSeconds,
				maxVideoBytes: options.maxVideoBytes,
				webpMuxLoader: options.webpMuxLoader,
				ffmpegPath: options.ffmpegPath,
				ffprobePath: options.ffprobePath,
				execFileFn: options.execFileFn
			})
			prepared = {
				hasAudio: false,
				stickerBuffer: built.stickerBuffer,
				isAnimated: true,
				audioMessage: null,
				oggBuffer: null,
				seconds: 0,
				waveform: null,
				packname: content.packname ?? defaultPackname,
				author: content.author ?? defaultAuthor,
				protoSupport: inspectAudioStickerProtoSupport(baileys.proto)
			}
		}

		if (!prepared.hasAudio || !prepared.oggBuffer || !prepared.waveform) {
			if (content.startSessionIfNoAudio) {
				const session = sessionManager.start({
					chat: jid,
					sender: content.sender || jid,
					stickerBuffer: prepared.stickerBuffer,
					isAnimated: prepared.isAnimated,
					packname: prepared.packname,
					author: prepared.author,
					ttlSeconds: options.sessionSeconds ?? DEFAULT_SESSION_SECONDS
				})
				return {
					status: /** @type {const} */ ('session-started'),
					mode: /** @type {const} */ ('session-pending'),
					nativeSupported: prepared.protoSupport.supported,
					protoSupport: prepared.protoSupport,
					session,
					stickerBuffer: prepared.stickerBuffer,
					isAnimated: prepared.isAnimated,
					oggBuffer: null,
					seconds: 0,
					waveform: null,
					packname: prepared.packname,
					author: prepared.author,
					stickerResult: null,
					audioResult: null
				}
			}

			throw new Boom(
				'Missing audio input: provide `audio` or `audioMessage`, use a video with an audio track, or set `startSessionIfNoAudio: true`',
				{ statusCode: 400 }
			)
		}

		const delivery = await sendAudioStickerPayload(
			sock,
			jid,
			{
				stickerBuffer: prepared.stickerBuffer,
				isAnimated: prepared.isAnimated,
				oggBuffer: prepared.oggBuffer,
				seconds: prepared.seconds,
				waveform: prepared.waveform,
				audioMessage: prepared.audioMessage
			},
			{
				quoted: options.quoted,
				baileys,
				preferNative: options.preferNative
			}
		)

		return {
			status: /** @type {const} */ ('sent'),
			mode: delivery.mode,
			nativeSupported: delivery.nativeSupported,
			protoSupport: delivery.protoSupport,
			fallbackReason: delivery.fallbackReason,
			session: null,
			stickerBuffer: prepared.stickerBuffer,
			isAnimated: prepared.isAnimated,
			oggBuffer: prepared.oggBuffer,
			seconds: prepared.seconds,
			waveform: prepared.waveform,
			packname: prepared.packname,
			author: prepared.author,
			stickerResult: delivery.stickerResult,
			audioResult: delivery.audioResult
		}
	}

	/**
	 * Consumes an active session using an incoming or quoted audio/video message node.
	 *
	 * @param {any} m
	 * @param {any} audioNode
	 * @param {import('./media.js').DetectedMediaInfo} audioInfo
	 * @param {{
	 *   client?: any,
	 *   send?: (text: string) => Promise<any>,
	 *   react?: (emoji: string) => Promise<void>,
	 *   runtimeOptions?: AudioStickerRuntimeOptions
	 * }} [ctx]
	 */
	async function consumeActiveSession(m, audioNode, audioInfo, ctx = {}) {
		const client = ctx.client || sock
		const { chat, sender } = resolveMessageActor(m)
		const lockedSession = sessionManager.tryBeginProcessing(chat, sender)
		if (!lockedSession) {
			return null
		}

		const runtimeOpts = ctx.runtimeOptions || {}
		const baileys = runtimeOpts.baileys || (await getCompatibleBaileys())
		await ctx.react?.('⏳')

		try {
			const audioBuf = await downloadMediaBuffer(audioNode, audioInfo, client, {
				baileys,
				maxBytes: runtimeOpts.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES
			})

			const ext = inferAudioExtension(audioInfo.mime, audioInfo.kind)
			const protoSupport = inspectAudioStickerProtoSupport(baileys.proto)
			const audioBundle = await buildAudioMessageFromBuffer(client, audioBuf, ext, {
				fallbackSeconds: audioInfo.seconds,
				maxBytes: runtimeOpts.maxAudioBytes,
				maxDurationSeconds: runtimeOpts.maxDurationSeconds ?? MAX_DURATION_SECONDS,
				prepareMedia: Boolean(protoSupport.supported && (runtimeOpts.preferNative ?? true)),
				baileys,
				ffmpegPath: runtimeOpts.ffmpegPath,
				ffprobePath: runtimeOpts.ffprobePath,
				execFileFn: runtimeOpts.execFileFn
			})

			const delivery = await sendAudioStickerPayload(
				client,
				chat,
				{
					stickerBuffer: lockedSession.stickerBuffer,
					isAnimated: lockedSession.isAnimated,
					oggBuffer: audioBundle.oggBuffer,
					seconds: audioBundle.seconds,
					waveform: audioBundle.waveform,
					audioMessage: audioBundle.audioMessage
				},
				{
					quoted: m,
					baileys,
					preferNative: runtimeOpts.preferNative
				}
			)

			sessionManager.finishProcessing(chat, sender, { clear: true })
			await ctx.react?.('✅')
			return delivery
		} catch (err) {
			sessionManager.finishProcessing(chat, sender, { clear: false })
			await ctx.react?.('❌')
			if (ctx.send) {
				const msg = err instanceof Error ? err.message : String(err)
				await ctx.send(
					composeMessage(renderHeader('STIKER AUDIO', 'Gagal menggabungkan suara'), `│ ${msg}`, footerText)
				)
			}

			throw err
		}
	}

	/**
	 * Interactive message command handler supporting:
	 * - Image / Sticker -> 60s temporary session waiting for Audio / Voice Note
	 * - Video (<= 25s) -> Animated WebP + extracted Opus PTT (falls back to 60s session if silent)
	 * - Image + Quoted Audio -> Immediate combined audio sticker delivery
	 * - Active session + Audio -> Completes pending session
	 * - `batal` / `cancel` / `stop` -> Cancels active session
	 *
	 * @param {any} m
	 * @param {{
	 *   text?: string,
	 *   reply?: (text: string) => Promise<any>,
	 *   usedPrefix?: string,
	 *   command?: string,
	 *   packname?: string,
	 *   author?: string,
	 *   suppressThrow?: boolean,
	 *   runtimeOptions?: AudioStickerRuntimeOptions
	 * }} [extra]
	 */
	const fromMessage = async (m, extra = {}) => {
		const {
			text = '',
			reply,
			usedPrefix = '.',
			command = 'stikeraudio',
			suppressThrow = false,
			runtimeOptions = {}
		} = extra

		const { chat, sender } = resolveMessageActor(m)
		if (!chat) {
			throw new Boom('Invalid message object: missing chat / remoteJid', { statusCode: 400 })
		}

		const send = reply
			? (/** @type {string} */ t) => reply(t)
			: (/** @type {string} */ t) => sock.sendMessage(chat, { text: t }, { quoted: m })
		const react = async (/** @type {string} */ emoji) => {
			if (typeof sock?.sendMessage === 'function' && m?.key) {
				await sock.sendMessage(chat, { react: { text: emoji, key: m.key } }).catch(() => {})
			}
		}

		const sessionSeconds = runtimeOptions.sessionSeconds ?? DEFAULT_SESSION_SECONDS
		const maxDuration = runtimeOptions.maxDurationSeconds ?? MAX_DURATION_SECONDS
		const activeSession = sessionManager.get(chat, sender)
		const rawText = String(text || '').trim()

		if (/^(batal|cancel|stop)$/i.test(rawText)) {
			if (!activeSession) {
				await send(composeMessage(renderHeader('STIKER AUDIO'), '│ Tidak ada sesi yang sedang aktif.', footerText))
				return { status: 'no-active-session' }
			}

			sessionManager.cancel(chat, sender)
			await react('✅')
			await send(composeMessage(renderHeader('STIKER AUDIO'), '│ Sesi berhasil dibatalkan.', footerText))
			return { status: 'cancelled' }
		}

		const ownInfo = detectMediaInfo(m)
		const quotedNode = extractQuotedNode(m)
		const quotedInfo = detectMediaInfo(quotedNode)

		const hasOwnVisual = ownInfo.kind === 'video' || ownInfo.kind === 'image' || ownInfo.kind === 'webp'
		const hasQuotedVisual = quotedInfo.kind === 'video' || quotedInfo.kind === 'image' || quotedInfo.kind === 'webp'
		const hasOwnAudio = ownInfo.kind === 'audio'
		const hasQuotedAudio = quotedInfo.kind === 'audio'

		if (activeSession && !activeSession.processing && (hasOwnAudio || hasQuotedAudio) && !hasOwnVisual) {
			const targetAudioNode = hasOwnAudio ? m : quotedNode
			const targetAudioInfo = hasOwnAudio ? ownInfo : quotedInfo
			try {
				const delivery = await consumeActiveSession(m, targetAudioNode, targetAudioInfo, {
					client: sock,
					send,
					react,
					runtimeOptions
				})
				return { status: 'sent', delivery }
			} catch (err) {
				if (suppressThrow) return { status: 'error', error: err }
				throw err
			}
		}

		if (!hasOwnVisual && !hasQuotedVisual && !hasOwnAudio && !hasQuotedAudio) {
			if (activeSession) {
				const remSec = Math.max(1, Math.ceil((activeSession.expiresAt - Date.now()) / 1000))
				await send(
					composeMessage(
						renderHeader('STIKER AUDIO', `Sesi aktif (${remSec} detik)`),
						renderSteps([
							`Kirim *Audio / Voice Note* atau reply audio dengan \`${usedPrefix}${command}\``,
							`Ketik \`${usedPrefix}${command} batal\` untuk membatalkan sesi`
						]),
						footerText
					)
				)
				return { status: 'session-active', remainingSeconds: remSec }
			}

			await send(
				composeMessage(
					renderHeader('STIKER AUDIO', `Stiker foto & GIF bersuara maks ${maxDuration} detik`),
					renderSteps([
						`Kirim/Reply *Foto* dengan \`${usedPrefix}${command}\` (sesi ${sessionSeconds}d), lalu kirim *Audio/VN*`,
						`Kirim/Reply *Video* (maks ${maxDuration}d) dengan \`${usedPrefix}${command}\``,
						`Custom pack: \`${usedPrefix}${command} PackName|Author\``
					]),
					footerText
				)
			)
			return { status: 'help' }
		}

		if (!hasOwnVisual && !hasQuotedVisual && (hasOwnAudio || hasQuotedAudio)) {
			await send(
				composeMessage(
					renderHeader('STIKER AUDIO', 'Foto / stiker belum dipilih'),
					`│ Balas foto dengan \`${usedPrefix}${command}\`, lalu kirim audio dalam ${sessionSeconds} detik.`,
					footerText
				)
			)
			return { status: 'missing-visual' }
		}

		await react('⏳')

		try {
			const baileys = runtimeOptions.baileys || (await getCompatibleBaileys())
			const [customPack, customAuth] = rawText.includes('|') ? rawText.split('|').map(s => s.trim()) : [rawText, '']

			const packname = customPack || extra.packname || defaultPackname
			const author = customAuth || extra.author || m?.pushName || defaultAuthor

			const visualNode = hasOwnVisual ? m : quotedNode
			const visualInfo = hasOwnVisual ? ownInfo : quotedInfo
			const isVideo = visualInfo.kind === 'video'

			const visualData = await downloadMediaBuffer(visualNode, visualInfo, sock, {
				baileys,
				maxBytes: isVideo
					? (runtimeOptions.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES)
					: (runtimeOptions.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES)
			})

			let videoSeconds = visualInfo.seconds || 0
			if (isVideo && videoSeconds <= 0) {
				videoSeconds = await probeMediaDuration(visualData, 'mp4', {
					ffprobePath: runtimeOptions.ffprobePath,
					execFileFn: runtimeOptions.execFileFn
				})
			}

			if (isVideo && videoSeconds > maxDuration) {
				await react('❌')
				await send(
					composeMessage(
						renderHeader('STIKER AUDIO', 'Durasi terlalu panjang'),
						`│ Durasi video maksimal *${maxDuration} detik*.`,
						footerText
					)
				)
				return { status: 'duration-exceeded', seconds: videoSeconds }
			}

			const { stickerBuffer, isAnimated } = await buildStickerWithExif(
				visualData,
				/** @type {'image' | 'video' | 'webp'} */ (visualInfo.kind),
				{
					packname,
					author,
					knownSeconds: videoSeconds,
					maxDurationSeconds: maxDuration,
					maxImageBytes: runtimeOptions.maxImageBytes,
					maxVideoBytes: runtimeOptions.maxVideoBytes,
					sharpLoader: runtimeOptions.sharpLoader,
					webpMuxLoader: runtimeOptions.webpMuxLoader,
					ffmpegPath: runtimeOptions.ffmpegPath,
					ffprobePath: runtimeOptions.ffprobePath,
					execFileFn: runtimeOptions.execFileFn
				}
			)

			const protoSupport = inspectAudioStickerProtoSupport(baileys.proto)

			const openPendingSession = async (/** @type {boolean} */ animFlag) => {
				const session = sessionManager.start({
					chat,
					sender,
					stickerBuffer,
					isAnimated: animFlag,
					packname,
					author,
					ttlSeconds: sessionSeconds,
					onExpire: () => {
						if (typeof sock?.sendMessage === 'function') {
							sock
								.sendMessage(
									chat,
									{
										text: composeMessage(
											renderHeader('STIKER AUDIO', `Sesi berakhir (${sessionSeconds} detik)`),
											`│ Kirim foto baru lalu ketik \`${usedPrefix}${command}\`.`,
											footerText
										)
									},
									{ quoted: m }
								)
								.catch(() => {})
						}
					}
				})

				await send(
					composeMessage(
						renderHeader('STIKER AUDIO', `Menunggu audio (${sessionSeconds} detik)`),
						`${renderKV([
							['Pack', packname],
							['Author', author],
							['Tipe', animFlag ? 'Animated GIF' : 'Static Image'],
							['Durasi Maks', `${maxDuration} detik`]
						])}\n` +
							`${renderSteps([
								'Kirim *Audio / Voice Note / Video* langsung ke chat ini',
								`Atau *Reply Audio / Voice Note / Video* dengan \`${usedPrefix}${command}\``,
								`Ketik \`${usedPrefix}${command} batal\` untuk membatalkan`
							])}`,
						footerText
					)
				)

				return { status: 'session-started', session }
			}

			if (hasOwnVisual && hasQuotedAudio) {
				const audioBuf = await downloadMediaBuffer(quotedNode, quotedInfo, sock, {
					baileys,
					maxBytes: runtimeOptions.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES
				})
				const ext = inferAudioExtension(quotedInfo.mime, quotedInfo.kind)
				const audioBundle = await buildAudioMessageFromBuffer(sock, audioBuf, ext, {
					fallbackSeconds: quotedInfo.seconds,
					maxBytes: runtimeOptions.maxAudioBytes,
					maxDurationSeconds: maxDuration,
					prepareMedia: Boolean(protoSupport.supported && (runtimeOptions.preferNative ?? true)),
					baileys,
					ffmpegPath: runtimeOptions.ffmpegPath,
					ffprobePath: runtimeOptions.ffprobePath,
					execFileFn: runtimeOptions.execFileFn
				})

				const delivery = await sendAudioStickerPayload(
					sock,
					chat,
					{
						stickerBuffer,
						isAnimated,
						oggBuffer: audioBundle.oggBuffer,
						seconds: audioBundle.seconds,
						waveform: audioBundle.waveform,
						audioMessage: audioBundle.audioMessage
					},
					{
						quoted: m,
						baileys,
						preferNative: runtimeOptions.preferNative
					}
				)
				sessionManager.cancel(chat, sender)
				await react('✅')
				return { status: 'sent', delivery }
			}

			if (isVideo) {
				try {
					const audioBundle = await buildAudioMessageFromBuffer(sock, visualData, 'mp4', {
						fallbackSeconds: videoSeconds,
						maxBytes: runtimeOptions.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES,
						maxDurationSeconds: maxDuration,
						prepareMedia: Boolean(protoSupport.supported && (runtimeOptions.preferNative ?? true)),
						baileys,
						ffmpegPath: runtimeOptions.ffmpegPath,
						ffprobePath: runtimeOptions.ffprobePath,
						execFileFn: runtimeOptions.execFileFn
					})

					const delivery = await sendAudioStickerPayload(
						sock,
						chat,
						{
							stickerBuffer,
							isAnimated: true,
							oggBuffer: audioBundle.oggBuffer,
							seconds: audioBundle.seconds,
							waveform: audioBundle.waveform,
							audioMessage: audioBundle.audioMessage
						},
						{
							quoted: m,
							baileys,
							preferNative: runtimeOptions.preferNative
						}
					)
					sessionManager.cancel(chat, sender)
					await react('✅')
					return { status: 'sent', delivery }
				} catch {
					await react('⏳')
					return await openPendingSession(true)
				}
			}

			return await openPendingSession(isAnimated)
		} catch (err) {
			await react('❌')
			const msg = err instanceof Error ? err.message : String(err)
			await send(composeMessage(renderHeader('STIKER AUDIO', 'Gagal memproses media'), `│ ${msg}`, footerText))
			if (suppressThrow) return { status: 'error', error: err }
			throw err
		}
	}

	/**
	 * Passive incoming-message interceptor that automatically completes an active 60-second
	 * audio sticker session when the user sends a follow-up Audio / Voice Note.
	 *
	 * @param {any} m
	 * @param {{
	 *   reply?: (text: string) => Promise<any>,
	 *   runtimeOptions?: AudioStickerRuntimeOptions
	 * }} [extra]
	 * @returns {Promise<boolean>}
	 */
	const before = async (m, extra = {}) => {
		if (!m || m.fromMe || m.key?.fromMe) return false
		const { chat, sender } = resolveMessageActor(m)
		if (!chat) return false

		const session = sessionManager.get(chat, sender)
		if (!session || session.processing) return false

		const container = unwrapMessageContainer(m.message || {})
		const bodyText = String(
			m.text || m.body || container.conversation || container.extendedTextMessage?.text || ''
		).trim()
		if (/^[./!#]?(audiosticker|stikeraudio|stickeraudio|figurinhasom|saudio|saud)\b/i.test(bodyText)) {
			return false
		}

		const send = extra.reply
			? (/** @type {string} */ t) => extra.reply?.(t)
			: (/** @type {string} */ t) => sock.sendMessage(chat, { text: t }, { quoted: m })
		const react = async (/** @type {string} */ emoji) => {
			if (typeof sock?.sendMessage === 'function' && m?.key) {
				await sock.sendMessage(chat, { react: { text: emoji, key: m.key } }).catch(() => {})
			}
		}

		if (/^(batal|cancel|stop)$/i.test(bodyText)) {
			sessionManager.cancel(chat, sender)
			await react('✅')
			await send(composeMessage(renderHeader('STIKER AUDIO'), '│ Sesi berhasil dibatalkan.', footerText))
			return true
		}

		const ownInfo = detectMediaInfo(m)
		const quotedNode = extractQuotedNode(m)
		const quotedInfo = detectMediaInfo(quotedNode)

		const isDirectAudio = ownInfo.kind === 'audio'
		const isReplyToAudio = !bodyText && quotedInfo.kind === 'audio'
		if (!isDirectAudio && !isReplyToAudio) return false

		const targetNode = isDirectAudio ? m : quotedNode
		const targetInfo = isDirectAudio ? ownInfo : quotedInfo

		try {
			const consumed = await consumeActiveSession(m, targetNode, targetInfo, {
				client: sock,
				send,
				react,
				runtimeOptions: extra.runtimeOptions
			})
			return Boolean(consumed)
		} catch {
			return true
		}
	}

	return Object.assign(audioStickerFn, {
		prepare: (/** @type {AudioStickerInput} */ content, /** @type {AudioStickerRuntimeOptions} */ options) =>
			prepareAudioSticker(sock, content, options),
		fromMessage,
		before,
		sessions: sessionManager,
		startSession: sessionManager.start.bind(sessionManager),
		getSession: sessionManager.get.bind(sessionManager),
		cancelSession: sessionManager.cancel.bind(sessionManager),
		clearSessions: sessionManager.clearAll.bind(sessionManager),
		inspectProtoSupport: async (/** @type {{ baileys?: import('./media.js').ResolvedBaileysExports }} */ opts = {}) => {
			const b = opts.baileys || (await getCompatibleBaileys())
			return inspectAudioStickerProtoSupport(b.proto)
		}
	})
}

/**
 * Attaches the `sock.sticker.audio` namespace onto a Baileys socket instance without modifying
 * any existing socket methods, authentication state, event emitters, or protocol behavior.
 *
 * @template {Record<string, any>} TSocket
 * @param {TSocket} sock
 * @param {{
 *   sessionSeconds?: number,
 *   maxSessions?: number,
 *   defaultPackname?: string,
 *   defaultAuthor?: string,
 *   footer?: string
 * }} [config]
 * @returns {TSocket & { sticker: { audio: ReturnType<typeof createAudioStickerApi> } }}
 */
export function withAudioSticker(sock, config = {}) {
	const audio = createAudioStickerApi(sock, config)
	const existingStickerNs = sock?.sticker && typeof sock.sticker === 'object' ? sock.sticker : {}
	const sticker = {
		...existingStickerNs,
		audio
	}
	return Object.assign(sock, { sticker })
}

export {
	addStickerExif,
	assertValidDuration,
	BAILEYS_CANDIDATES,
	buildAudioMessageFromBuffer,
	buildExifPayload,
	buildSessionKey,
	clearBaileysResolutionCache,
	composeMessage,
	convertToOggOpus,
	createAudioStickerSessionManager,
	DEFAULT_MAX_AUDIO_BYTES,
	DEFAULT_MAX_IMAGE_BYTES,
	DEFAULT_MAX_VIDEO_BYTES,
	DEFAULT_SESSION_SECONDS,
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
	MAX_DURATION_SECONDS,
	parseFfmpegDuration,
	probeMediaDuration,
	quoteLines,
	renderHeader,
	renderKV,
	renderSteps,
	resolveBaileysPackage,
	resolveInputBuffer,
	runExecFile,
	sanitizeExtension,
	sendAudioStickerPayload,
	unwrapMessageContainer,
	validateBaileysExports,
	validateMediaBuffer,
	videoBufferToAnimatedWebp,
	withTempFiles
}
