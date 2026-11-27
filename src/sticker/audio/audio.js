// @ts-check
import { Boom } from '@hapi/boom'
import fs from 'node:fs/promises'
import {
	assertValidDuration,
	DEFAULT_MAX_AUDIO_BYTES,
	MAX_DURATION_SECONDS,
	probeMediaDuration,
	resolveBaileysPackage,
	runExecFile,
	validateMediaBuffer,
	withTempFiles
} from './media.js'

/**
 * Extracts encoded audio duration in seconds from FFmpeg progress output (`time=HH:MM:SS.xx`).
 *
 * @param {string} stderrText
 * @returns {number}
 */
export function parseFfmpegDuration(stderrText) {
	const matches = [...String(stderrText || '').matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)]
	if (!matches.length) return 0
	const last = matches[matches.length - 1]
	if (!last) return 0
	const sec = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])
	return Number.isFinite(sec) && sec > 0 ? sec : 0
}

/**
 * Generates a deterministic 64-bar WhatsApp PTT voice-note waveform (`0..100` scale).
 *
 * @param {Buffer | Uint8Array | null | undefined} seedBuf
 * @param {number} [length]
 * @returns {Buffer}
 */
export function generateWaveform(seedBuf, length = 64) {
	const safeLen = Number.isInteger(length) && length > 0 ? length : 64
	const wf = Buffer.alloc(safeLen)
	const hasSeed = seedBuf && seedBuf.length > 0

	for (let i = 0; i < safeLen; i++) {
		const rawByte = hasSeed ? (seedBuf[(i * 19 + 7) % seedBuf.length] ?? 0) : i * 11
		wf[i] = 18 + (rawByte % 76)
	}

	return wf
}

/**
 * Converts an input audio or video buffer into a mono 48kHz OGG Opus PTT voice-note buffer (`<= 25s`).
 * Uses `execFile` with argument arrays and cleans up temporary files unconditionally.
 *
 * @param {Buffer | Uint8Array} buffer
 * @param {string} [ext]
 * @param {{
 *   knownSeconds?: number,
 *   maxBytes?: number,
 *   maxDurationSeconds?: number,
 *   enforceMaxDuration?: boolean,
 *   ffmpegPath?: string,
 *   ffprobePath?: string,
 *   execFileFn?: import('node:child_process').execFile
 * }} [options]
 * @returns {Promise<{ oggBuffer: Buffer, realSeconds: number }>}
 */
export async function convertToOggOpus(buffer, ext = 'mp3', options = {}) {
	const inputBuf = validateMediaBuffer(buffer, {
		label: 'audio',
		maxBytes: options.maxBytes ?? DEFAULT_MAX_AUDIO_BYTES
	})

	const maxDuration = options.maxDurationSeconds ?? MAX_DURATION_SECONDS
	const enforceMaxDuration = options.enforceMaxDuration ?? true
	let knownSec = Number(options.knownSeconds || 0)

	if (enforceMaxDuration) {
		if (knownSec > 0) {
			assertValidDuration(knownSec, maxDuration, 'audio')
		} else {
			knownSec = await probeMediaDuration(inputBuf, ext, {
				ffprobePath: options.ffprobePath,
				execFileFn: options.execFileFn
			})
			if (knownSec > 0) {
				assertValidDuration(knownSec, maxDuration, 'audio')
			}
		}
	}

	const ffmpegBin = options.ffmpegPath || 'ffmpeg'

	return await withTempFiles(
		[
			{ prefix: 'sa_ptt_in', ext },
			{ prefix: 'sa_ptt_out', ext: 'ogg' }
		],
		async ([inPath, outPath]) => {
			await fs.writeFile(/** @type {string} */ (inPath), inputBuf)

			const { stderr } = await runExecFile(
				ffmpegBin,
				[
					'-y',
					'-i',
					/** @type {string} */ (inPath),
					'-vn',
					'-map',
					'0:a:0?',
					'-t',
					String(maxDuration),
					'-af',
					'aresample=48000:async=1:first_pts=0',
					'-c:a',
					'libopus',
					'-b:a',
					'48k',
					'-vbr',
					'on',
					'-compression_level',
					'10',
					'-ac',
					'1',
					'-ar',
					'48000',
					'-application',
					'audio',
					'-avoid_negative_ts',
					'make_zero',
					'-f',
					'ogg',
					/** @type {string} */ (outPath)
				],
				{ execFileFn: options.execFileFn }
			)

			const oggBuffer = await fs.readFile(/** @type {string} */ (outPath))
			if (!oggBuffer || oggBuffer.length < 100) {
				throw new Boom('Audio track is empty or missing from the provided media', {
					statusCode: 422
				})
			}

			const parsedSec = parseFfmpegDuration(stderr)
			const realSeconds = parsedSec > 0 ? parsedSec : knownSec > 0 ? knownSec : 0
			if (enforceMaxDuration && realSeconds > 0) {
				assertValidDuration(realSeconds, maxDuration, 'audio')
			}

			return { oggBuffer, realSeconds }
		}
	)
}

/**
 * @typedef {Object} PreparedAudioBundle
 * @property {any | null} audioMessage
 * @property {Buffer} oggBuffer
 * @property {number} seconds
 * @property {Buffer} waveform
 */

/**
 * Converts raw audio/video bytes to OGG Opus PTT, generates a 64-bar waveform,
 * and optionally uploads/prepares an `AudioMessage` protobuf object when `prepareMedia` is enabled.
 *
 * @param {any} client
 * @param {Buffer | Uint8Array} buffer
 * @param {string} [ext]
 * @param {{
 *   fallbackSeconds?: number,
 *   maxBytes?: number,
 *   maxDurationSeconds?: number,
 *   enforceMaxDuration?: boolean,
 *   prepareMedia?: boolean,
 *   baileys?: import('./media.js').ResolvedBaileysExports,
 *   ffmpegPath?: string,
 *   ffprobePath?: string,
 *   execFileFn?: import('node:child_process').execFile
 * }} [options]
 * @returns {Promise<PreparedAudioBundle>}
 */
export async function buildAudioMessageFromBuffer(client, buffer, ext = 'mp3', options = {}) {
	const maxDuration = options.maxDurationSeconds ?? MAX_DURATION_SECONDS
	const fallbackSeconds = Number(options.fallbackSeconds || 0)

	const { oggBuffer, realSeconds } = await convertToOggOpus(buffer, ext, {
		knownSeconds: fallbackSeconds,
		maxBytes: options.maxBytes,
		maxDurationSeconds: maxDuration,
		enforceMaxDuration: options.enforceMaxDuration,
		ffmpegPath: options.ffmpegPath,
		ffprobePath: options.ffprobePath,
		execFileFn: options.execFileFn
	})

	const chosenSec = realSeconds > 0 ? realSeconds : fallbackSeconds > 0 ? fallbackSeconds : 5
	const finalSeconds = Math.max(1, Math.min(maxDuration, Math.round(chosenSec)))
	const waveform = generateWaveform(oggBuffer, 64)

	if (options.prepareMedia === false) {
		return {
			audioMessage: null,
			oggBuffer,
			seconds: finalSeconds,
			waveform
		}
	}

	const uploadFn = client?.waUploadToServer || client?.uploadFile
	if (typeof uploadFn === 'function') {
		const baileys = options.baileys || (await resolveBaileysPackage())
		if (typeof baileys?.prepareWAMessageMedia === 'function') {
			const prepared = await baileys.prepareWAMessageMedia(
				{ audio: oggBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
				{ upload: uploadFn }
			)
			const audioMessage = prepared?.audioMessage || null
			if (audioMessage) {
				audioMessage.seconds = finalSeconds
				audioMessage.ptt = true
				audioMessage.mimetype = 'audio/ogg; codecs=opus'
				if (!audioMessage.waveform?.length) {
					audioMessage.waveform = waveform
				}

				return {
					audioMessage,
					oggBuffer,
					seconds: finalSeconds,
					waveform: Buffer.from(audioMessage.waveform)
				}
			}
		}
	}

	return {
		audioMessage: null,
		oggBuffer,
		seconds: finalSeconds,
		waveform
	}
}
