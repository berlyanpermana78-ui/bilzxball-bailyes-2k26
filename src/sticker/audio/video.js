// @ts-check
import { Boom } from '@hapi/boom'
import fs from 'node:fs/promises'
import { isWebpBuffer } from './exif.js'
import {
	assertValidDuration,
	DEFAULT_MAX_VIDEO_BYTES,
	MAX_DURATION_SECONDS,
	probeMediaDuration,
	runExecFile,
	validateMediaBuffer,
	withTempFiles
} from './media.js'

const MAX_ANIMATED_WEBP_BYTES = 880 * 1024

/** @type {Array<[number, number]>} */
const DEFAULT_ENCODING_PROFILES = [
	[10, 50],
	[8, 36],
	[6, 24],
	[5, 16]
]

/**
 * Converts a video buffer into a looping 512x512 animated WebP sticker (`<= 25s`, adaptive bitrate `<= 880 KiB`).
 * Uses `execFile` with argument arrays and cleans up temporary files unconditionally.
 *
 * @param {Buffer | Uint8Array} buffer
 * @param {{
 *   ext?: string,
 *   knownSeconds?: number,
 *   maxBytes?: number,
 *   maxDurationSeconds?: number,
 *   ffmpegPath?: string,
 *   ffprobePath?: string,
 *   execFileFn?: import('node:child_process').execFile
 * }} [options]
 * @returns {Promise<Buffer>}
 */
export async function videoBufferToAnimatedWebp(buffer, options = {}) {
	const inputBuf = validateMediaBuffer(buffer, {
		label: 'video',
		maxBytes: options.maxBytes ?? DEFAULT_MAX_VIDEO_BYTES
	})

	const maxDuration = options.maxDurationSeconds ?? MAX_DURATION_SECONDS
	const ext = options.ext || 'mp4'
	let duration = Number(options.knownSeconds || 0)

	if (duration > 0) {
		assertValidDuration(duration, maxDuration, 'video')
	} else {
		duration = await probeMediaDuration(inputBuf, ext, {
			ffprobePath: options.ffprobePath,
			execFileFn: options.execFileFn
		})
		if (duration > 0) {
			assertValidDuration(duration, maxDuration, 'video')
		}
	}

	const ffmpegBin = options.ffmpegPath || 'ffmpeg'

	return await withTempFiles(
		[
			{ prefix: 'sa_vid_in', ext },
			{ prefix: 'sa_vid_out', ext: 'webp' }
		],
		async ([inPath, outPath]) => {
			await fs.writeFile(/** @type {string} */ (inPath), inputBuf)

			/** @type {Buffer | null} */
			let webp = null

			for (const [fps, qv] of DEFAULT_ENCODING_PROFILES) {
				await runExecFile(
					ffmpegBin,
					[
						'-y',
						'-i',
						/** @type {string} */ (inPath),
						'-t',
						String(maxDuration),
						'-vf',
						`fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1`,
						'-c:v',
						'libwebp',
						'-lossless',
						'0',
						'-compression_level',
						'6',
						'-q:v',
						String(qv),
						'-loop',
						'0',
						'-preset',
						'picture',
						'-an',
						'-vsync',
						'0',
						/** @type {string} */ (outPath)
					],
					{ execFileFn: options.execFileFn }
				)

				webp = await fs.readFile(/** @type {string} */ (outPath))
				if (webp.length <= MAX_ANIMATED_WEBP_BYTES) {
					break
				}
			}

			if (!webp || !isWebpBuffer(webp)) {
				throw new Boom('Video conversion failed: FFmpeg did not produce a valid animated WebP buffer', {
					statusCode: 500
				})
			}

			return webp
		}
	)
}
