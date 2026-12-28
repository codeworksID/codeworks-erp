/**
 * `files:` handlers: save a file the renderer built. Main asks where with
 * the native Save dialog (starting in Downloads) and writes the bytes; the
 * renderer never gets a path to write to. Electron's dialog is injected at
 * boot so this stays testable.
 */
import { writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'

type SaveDialog = (options: {
  defaultPath: string
  filters: { name: string; extensions: string[] }[]
}) => Promise<{ canceled: boolean; filePath?: string | undefined }>

let showSaveDialog: SaveDialog | null = null
let downloadsDir = ''

export function setFileSaver(dialog: SaveDialog | null, defaultDir = ''): void {
  showSaveDialog = dialog
  downloadsDir = defaultDir
}

export const filesHandlers = {
  'files:saveAs': async (req: { fileName: string; base64: string }) => {
    if (!showSaveDialog) {
      return { ok: false as const, code: 'UNAVAILABLE', message: 'Saving files is not available' }
    }
    const ext = extname(req.fileName).slice(1)
    const picked = await showSaveDialog({
      defaultPath: downloadsDir ? join(downloadsDir, req.fileName) : req.fileName,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    })
    if (picked.canceled || !picked.filePath) return { ok: true as const, saved: false, path: null }
    try {
      await writeFile(picked.filePath, Buffer.from(req.base64, 'base64'))
    } catch (e) {
      return {
        ok: false as const,
        code: 'WRITE_FAILED',
        message: String((e as Error).message ?? e),
      }
    }
    return { ok: true as const, saved: true, path: picked.filePath }
  },
} as const
