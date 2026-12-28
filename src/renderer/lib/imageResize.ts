/**
 * Downscale an uploaded logo / stamp before it is embedded in the
 * document template config.
 *
 * The config is stored in the `settings` table and embedded in every
 * printed document, and `reports:toPdf|print` cap the HTML at 2MB — a
 * raw multi-megabyte photo would break printing. Images are redrawn on a
 * canvas (max 600px on the long side) and re-encoded as PNG, falling back
 * to JPEG at decreasing quality / size until the data URL fits the
 * ~300KB budget. Re-encoding also strips anything that is not pixels
 * (metadata, SVG script, polyglot payloads).
 */
import { isSafeImageDataUrl } from '@shared/documentTemplateSchema'

export const IMAGE_MAX_DIMENSION = 600
/** ~300KB of binary ≈ 400K base64 chars. */
export const IMAGE_MAX_DATA_URL_CHARS = 400_000

export const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const

/** Scale (w, h) to fit inside a max×max box, never upscaling. */
export function fitWithin(
  width: number,
  height: number,
  max: number
): { width: number; height: number } {
  if (width <= 0 || height <= 0) return { width: 1, height: 1 }
  const ratio = Math.min(1, max / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  }
}

function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('image_decode_failed'))
    }
    img.src = url
  })
}

function encode(
  img: HTMLImageElement,
  width: number,
  height: number,
  type: 'image/png' | 'image/jpeg',
  quality?: number
): string {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas_unavailable')
  if (type === 'image/jpeg') {
    // JPEG has no alpha — paint white so transparent logos stay readable.
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
  }
  ctx.drawImage(img, 0, 0, width, height)
  return canvas.toDataURL(type, quality)
}

export type ResizeImageResult =
  | { ok: true; dataUrl: string }
  | { ok: false; reason: 'unsupported_type' | 'too_large' | 'decode_failed' }

/** Resize/re-encode an uploaded image to a safe, size-capped data URL. */
export async function resizeImageFile(file: File): Promise<ResizeImageResult> {
  if (!(ACCEPTED_IMAGE_TYPES as readonly string[]).includes(file.type)) {
    return { ok: false, reason: 'unsupported_type' }
  }
  let img: HTMLImageElement
  try {
    img = await loadImage(file)
  } catch {
    return { ok: false, reason: 'decode_failed' }
  }
  let { width, height } = fitWithin(img.naturalWidth, img.naturalHeight, IMAGE_MAX_DIMENSION)
  try {
    for (let pass = 0; pass < 4; pass++) {
      const png = encode(img, width, height, 'image/png')
      if (png.length <= IMAGE_MAX_DATA_URL_CHARS && isSafeImageDataUrl(png)) {
        return { ok: true, dataUrl: png }
      }
      for (const q of [0.9, 0.8, 0.65, 0.5]) {
        const jpeg = encode(img, width, height, 'image/jpeg', q)
        if (jpeg.length <= IMAGE_MAX_DATA_URL_CHARS && isSafeImageDataUrl(jpeg)) {
          return { ok: true, dataUrl: jpeg }
        }
      }
      width = Math.max(1, Math.round(width * 0.75))
      height = Math.max(1, Math.round(height * 0.75))
    }
  } catch {
    return { ok: false, reason: 'decode_failed' }
  }
  return { ok: false, reason: 'too_large' }
}
