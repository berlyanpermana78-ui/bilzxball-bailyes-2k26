// @ts-check
import { Boom } from '@hapi/boom'
import fs from 'node:fs/promises'
import { isWebpAnimated, isWebpBuffer } from './exif.js'
import { DEFAULT_MAX_IMAGE_BYTES, runExecFile, validateMediaBuffer, withTempFiles } from './media.js'

const SCALE_PAD_FILTER =
	'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,setsar=1'

/**
 * Converts an image (JPEG, PNG, GIF, static/animated WebP) into a 512x512 WhatsApp WebP sticker buffer.
 * Uses `sharp` (with `{ animated: true }`) as primary converter and falls back to `ffmpeg` via `execFile`.
 * Preserves already-animated WebP inputs intact.
 *
 * @param {Buffer | Uint8Array} buffer
 * @param {{
 *   maxBytes?: number,
 *   quality?: number,
 *   sharpLoader?: () => Promise<any>,
 *   ffmpegPath?: string,
 *   execFileFn?: import('node:child_process').execFile
 * }} [options]
 * @returns {Promise<Buffer>}
 */
export async function imageBufferToWebp(buffer, options = {}) {
	const inputBuf = validateMediaBuffer(buffer, {
		label: 'image',
		maxBytes: options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES
	})

	if (isWebpBuffer(inputBuf) && isWebpAnimated(inputBuf)) {
		return Buffer.from(inputBuf)
	}

	const quality = options.quality ?? 82
	const loadSharp = options.sharpLoader || (() => import('sharp'))
	/** @type {Error | null} */
	let sharpError = null

	try {
		const sharpMod = await loadSharp()
		const sharpFn = sharpMod?.default || sharpMod
		if (typeof sharpFn === 'function') {
			const out = await sharpFn(inputBuf, { animated: true })
				.rotate()
				.resize(512, 512, {
					fit: 'contain',
					background: { r: 0, g: 0, b: 0, alpha: 0 }
				})
				.webp({ quality })
				.toBuffer()

			if (Buffer.isBuffer(out) && isWebpBuffer(out)) {
				return out
			}
		}
	} catch (err) {
		sharpError = err instanceof Error ? err : new Error(String(err))
	}

	const ffmpegBin = options.ffmpegPath || 'ffmpeg'

	try {
		return await withTempFiles(
			[
				{ prefix: 'sa_img_in', ext: 'img' },
				{ prefix: 'sa_img_out', ext: 'webp' }
			],
			async ([inPath, outPath]) => {
				await fs.writeFile(/** @type {string} */ (inPath), inputBuf)
				await runExecFile(
					ffmpegBin,
					[
						'-y',
						'-i',
						/** @type {string} */ (inPath),
						'-vf',
						SCALE_PAD_FILTER,
						'-c:v',
						'libwebp',
						'-lossless',
						'0',
						'-q:v',
						String(quality),
						'-an',
						/** @type {string} */ (outPath)
					],
					{ execFileFn: options.execFileFn }
				)
				const webp = await fs.readFile(/** @type {string} */ (outPath))
				if (!isWebpBuffer(webp)) {
					throw new Boom('Image conversion failed: output is not a valid WebP buffer', { statusCode: 500 })
				}

				return webp
			}
		)
	} catch (ffmpegErr) {
		const isMissingFfmpeg = ffmpegErr instanceof Boom && ffmpegErr.output?.statusCode === 503
		if (isMissingFfmpeg) {
			const sharpReason = sharpError ? ` (sharp error: ${sharpError.message})` : ''
			throw new Boom(
				`Cannot convert image to WebP: neither "sharp" package nor "${ffmpegBin}" binary is available${sharpReason}`,
				{ statusCode: 503 }
			)
		}

		throw ffmpegErr
	}
}
