/**
 * Save a file the renderer built (CSV / Excel exports, import templates).
 * In the app, main shows the native Save dialog and writes the bytes
 * (`files:saveAs`): a blob link download in Electron can end "interrupted"
 * with nothing written. Outside Electron (tests, a plain browser) it falls
 * back to a link download.
 */
import { SAVE_FILE_NAME_RE } from '@shared/ipc-modules/files'

/** Characters a Save dialog default name should not carry. */
function cleanName(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  const base = (dot > 0 ? fileName.slice(0, dot) : fileName)
    .replace(/[^\w .()-]+/g, '-')
    .slice(0, 120)
  return `${base || 'export'}${dot > 0 ? fileName.slice(dot) : ''}`
}

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(bin)
}

function linkDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/**
 * Resolves true when the file was written, false when the user cancelled;
 * rejects when the chosen place could not be written (read-only, in use).
 */
export async function saveFile(blob: Blob, fileName: string): Promise<boolean> {
  const name = cleanName(fileName)
  const api = typeof window === 'undefined' ? undefined : window.api
  if (api?.call && SAVE_FILE_NAME_RE.test(name)) {
    const res = await api.call('files:saveAs', { fileName: name, base64: await toBase64(blob) })
    if (res.ok) return res.saved
    if (res.code === 'WRITE_FAILED') throw new Error(res.message)
  }
  if (typeof document === 'undefined') return false
  linkDownload(blob, name)
  return true
}
