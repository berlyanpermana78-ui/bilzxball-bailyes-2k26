// @ts-check
import { Boom } from '@hapi/boom'
import { randomBytes } from 'node:crypto'
import { resolveBaileysPackage } from './media.js'

/**
 * @typedef {Object} AudioStickerProtoSupport
 * @property {boolean} supported True only if the active protobuf schema natively supports combined audio-sticker serialization without monkeypatching.
 * @property {boolean} hasMessage
 * @property {boolean} hasStickerMessage
 * @property {boolean} hasAudioMessage
 * @property {boolean} hasFutureProofMessage
 * @property {boolean} hasNativeAudioStickerField Whether `Message.prototype` natively defines `audioStickerMessage`.
 * @property {boolean} hasStickerAudioField Whether `StickerMessage.prototype` natively defines `audioMessage`.
 * @property {boolean} field134WireTag1074Verified Whether non-destructive wire encoding verified field 134 (tag 1074).
 * @property {string} reason Human-readable explanation of protocol support status.
 */

/**
 * Checks whether a serialized protobuf byte array contains varint wire tag `1074` (`[0xb2, 0x08]`).
 *
 * @param {Uint8Array} encoded
 * @returns {boolean}
 */
function containsWireTag1074(encoded) {
	for (let i = 0; i < encoded.length - 1; i++) {
		if (encoded[i] === 0xb2 && encoded[i + 1] === 0x08) {
			return true
		}
	}

	return false
}

/**
 * Verifies non-destructively whether `Message.encode` natively serializes `audioStickerMessage`.
 *
 * @param {any} M
 * @returns {boolean}
 */
function verifyNativeAudioStickerEncoding(M) {
	try {
		const encoded = M.encode({
			audioStickerMessage: {
				message: {
					stickerMessage: {
						mimetype: 'image/webp',
						isAnimated: false,
						audioMessage: {
							mimetype: 'audio/ogg; codecs=opus',
							ptt: true,
							seconds: 1
						}
					}
				}
			}
		}).finish()

		if (!encoded || encoded.length <= 4) {
			return false
		}

		if (containsWireTag1074(encoded)) {
			return true
		}

		if (typeof M.decode === 'function') {
			const decoded = M.decode(encoded)
			return Boolean(decoded?.audioStickerMessage)
		}

		return false
	} catch {
		return false
	}
}

/**
 * Inspects a `proto` namespace non-destructively to determine whether the loaded WhatsApp
 * protobuf schema natively defines `Message.audioStickerMessage` (field 134 / wire tag 1074)
 * and `StickerMessage.audioMessage`.
 *
 * IMPORTANT: Never monkeypatches `Message.encode`, `StickerMessage.encode`, or `Object.setPrototypeOf`.
 * Standard message serialization remains 100% untouched.
 *
 * @param {any} proto
 * @returns {AudioStickerProtoSupport}
 */
export function inspectAudioStickerProtoSupport(proto) {
	const M = proto?.Message
	const hasMessage = Boolean(M && typeof M.encode === 'function')
	const hasStickerMessage = Boolean(M?.StickerMessage && typeof M.StickerMessage.encode === 'function')
	const hasAudioMessage = Boolean(M?.AudioMessage && typeof M.AudioMessage.encode === 'function')
	const hasFutureProofMessage = Boolean(M?.FutureProofMessage && typeof M.FutureProofMessage.encode === 'function')

	if (!hasMessage || !hasStickerMessage || !hasAudioMessage) {
		return {
			supported: false,
			hasMessage,
			hasStickerMessage,
			hasAudioMessage,
			hasFutureProofMessage,
			hasNativeAudioStickerField: false,
			hasStickerAudioField: false,
			field134WireTag1074Verified: false,
			reason: 'Incompatible or missing protobuf Message / StickerMessage / AudioMessage definitions'
		}
	}

	const msgProto = M.prototype || {}
	const stickerProto = M.StickerMessage.prototype || {}

	const hasNativeAudioStickerField =
		Object.prototype.hasOwnProperty.call(msgProto, 'audioStickerMessage') ||
		Object.prototype.hasOwnProperty.call(msgProto, '_audioStickerMessage')

	const hasStickerAudioField =
		Object.prototype.hasOwnProperty.call(stickerProto, 'audioMessage') ||
		Object.prototype.hasOwnProperty.call(stickerProto, '_audioMessage')

	const field134WireTag1074Verified =
		hasNativeAudioStickerField && hasStickerAudioField ? verifyNativeAudioStickerEncoding(M) : false

	const supported = hasNativeAudioStickerField && hasStickerAudioField && field134WireTag1074Verified

	const reason = supported
		? 'Protobuf schema natively defines Message.audioStickerMessage and StickerMessage.audioMessage'
		: 'Official WhatsApp Web WAProto schema does not define Message.audioStickerMessage (field 134 / wire tag 1074) or StickerMessage.audioMessage (field 26 / wire tag 210); using transparent Sticker + PTT Voice Note fallback without global proto monkeypatching'

	return {
		supported,
		hasMessage,
		hasStickerMessage,
		hasAudioMessage,
		hasFutureProofMessage,
		hasNativeAudioStickerField,
		hasStickerAudioField,
		field134WireTag1074Verified,
		reason
	}
}

/**
 * Attempts native single-stanza `audioStickerMessage` relay when genuinely supported by schema.
 *
 * @param {any} client
 * @param {string} jid
 * @param {{
 *   stickerBuffer: Buffer,
 *   isAnimated: boolean,
 *   oggBuffer: Buffer,
 *   seconds: number,
 *   waveform: Buffer,
 *   audioMessage?: any | null
 * }} bundle
 * @param {import('./media.js').ResolvedBaileysExports} baileys
 * @param {Function} uploadFn
 * @returns {Promise<{ ok: true, relayId: any } | { ok: false, reason: string }>}
 */
async function attemptNativeRelay(client, jid, bundle, baileys, uploadFn) {
	let audioMsg = bundle.audioMessage

	if (!audioMsg) {
		const preparedAudio = await baileys.prepareWAMessageMedia(
			{
				audio: bundle.oggBuffer,
				mimetype: 'audio/ogg; codecs=opus',
				ptt: true
			},
			{ upload: uploadFn }
		)
		audioMsg = preparedAudio?.audioMessage
		if (audioMsg) {
			audioMsg.seconds = bundle.seconds
			audioMsg.ptt = true
			audioMsg.mimetype = 'audio/ogg; codecs=opus'
			audioMsg.waveform = bundle.waveform
		}
	}

	const preparedSticker = await baileys.prepareWAMessageMedia(
		{
			sticker: bundle.stickerBuffer,
			isAnimated: Boolean(bundle.isAnimated)
		},
		{ upload: uploadFn }
	)

	if (!preparedSticker?.stickerMessage || !audioMsg) {
		return {
			ok: false,
			reason: 'Failed to construct native stickerMessage / audioMessage media objects'
		}
	}

	preparedSticker.stickerMessage.isAnimated = Boolean(bundle.isAnimated)
	preparedSticker.stickerMessage.audioMessage = audioMsg

	const nativeMessage = {
		audioStickerMessage: {
			message: {
				stickerMessage: preparedSticker.stickerMessage
			}
		},
		messageContextInfo: {
			messageSecret: randomBytes(32)
		}
	}

	const relayId = await client.relayMessage(jid, nativeMessage, {})
	return { ok: true, relayId }
}

/**
 * @typedef {Object} AudioStickerDeliveryResult
 * @property {'native' | 'fallback-separate-messages'} mode Honest indicator of actual delivery mechanism used.
 * @property {boolean} nativeSupported Whether the loaded protobuf schema natively supports single-stanza audio stickers.
 * @property {AudioStickerProtoSupport} protoSupport Detailed protobuf compatibility inspection report.
 * @property {any} stickerResult Result returned from sending/relaying the sticker.
 * @property {any} audioResult Result returned from sending the PTT voice note (`null` only in genuine `native` mode).
 * @property {string} [fallbackReason] Explanation whenever fallback delivery was used.
 */

/**
 * Delivers an audio sticker to `jid`.
 * - Uses genuine native single-message relay ONLY if verified in the loaded `proto` schema (no global monkeypatching).
 * - Otherwise transparently delivers the WebP Sticker followed by the OGG Opus PTT Voice Note (quoting the sticker if possible)
 *   and reports `mode: 'fallback-separate-messages'`.
 *
 * @param {any} client
 * @param {string} jid
 * @param {{
 *   stickerBuffer: Buffer,
 *   isAnimated: boolean,
 *   oggBuffer: Buffer,
 *   seconds: number,
 *   waveform: Buffer,
 *   audioMessage?: any | null
 * }} bundle
 * @param {{
 *   quoted?: any,
 *   baileys?: import('./media.js').ResolvedBaileysExports,
 *   preferNative?: boolean
 * }} [options]
 * @returns {Promise<AudioStickerDeliveryResult>}
 */
export async function sendAudioStickerPayload(client, jid, bundle, options = {}) {
	if (!client || typeof client !== 'object') {
		throw new Boom('Invalid socket client provided to sendAudioStickerPayload', { statusCode: 400 })
	}

	if (typeof jid !== 'string' || !jid.trim()) {
		throw new Boom('Invalid target JID: expected a non-empty WhatsApp JID string', { statusCode: 400 })
	}

	const baileys = options.baileys || (await resolveBaileysPackage())
	const protoSupport = inspectAudioStickerProtoSupport(baileys?.proto)
	const preferNative = options.preferNative ?? true
	const uploadFn = client?.waUploadToServer || client?.uploadFile

	/** @type {string | undefined} */
	let fallbackReason = protoSupport.supported ? undefined : protoSupport.reason

	if (preferNative && protoSupport.supported) {
		if (typeof uploadFn !== 'function') {
			fallbackReason = 'Socket upload function (waUploadToServer) is unavailable for native media preparation'
		} else if (typeof client.relayMessage !== 'function') {
			fallbackReason = 'Socket relayMessage method is unavailable for native audioStickerMessage relay'
		} else if (typeof baileys?.prepareWAMessageMedia !== 'function') {
			fallbackReason = 'Baileys prepareWAMessageMedia export is unavailable'
		} else {
			try {
				const nativeAttempt = await attemptNativeRelay(client, jid, bundle, baileys, uploadFn)
				if (nativeAttempt.ok) {
					return {
						mode: 'native',
						nativeSupported: true,
						protoSupport,
						stickerResult: nativeAttempt.relayId,
						audioResult: null
					}
				}

				fallbackReason = nativeAttempt.reason
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err)
				fallbackReason = `Native audioStickerMessage relay failed (${msg}); fell back to separate Sticker + PTT Voice Note`
			}
		}
	}

	if (typeof client.sendMessage !== 'function') {
		throw new Boom(
			'Cannot deliver audio sticker: socket does not expose sendMessage() for fallback delivery' +
				(fallbackReason ? ` (${fallbackReason})` : ''),
			{ statusCode: 500 }
		)
	}

	const sendOpts = options.quoted ? { quoted: options.quoted } : undefined
	const stickerResult = await client.sendMessage(
		jid,
		{
			sticker: bundle.stickerBuffer,
			isAnimated: Boolean(bundle.isAnimated)
		},
		sendOpts
	)

	const audioQuoteTarget = stickerResult?.key ? { quoted: stickerResult } : sendOpts
	const audioResult = await client.sendMessage(
		jid,
		{
			audio: bundle.oggBuffer,
			mimetype: 'audio/ogg; codecs=opus',
			ptt: true,
			seconds: bundle.seconds,
			waveform: bundle.waveform
		},
		audioQuoteTarget
	)

	return {
		mode: 'fallback-separate-messages',
		nativeSupported: protoSupport.supported,
		protoSupport,
		stickerResult,
		audioResult,
		fallbackReason
	}
}
