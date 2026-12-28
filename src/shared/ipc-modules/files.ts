/**
 * IPC channels: save a file the renderer built (import templates, CSV /
 * Excel exports) through the native Save dialog (`files:`). A blob link
 * download is unreliable in Electron; main writes the bytes instead.
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })

/** A plain file name with one of the extensions the app produces. */
export const SAVE_FILE_NAME_RE = /^[\w .()-]{1,120}\.(xlsx|csv|pdf|txt|json)$/

export const filesChannels = {
  'files:saveAs': {
    channel: 'files:saveAs',
    description: 'Ask where to save a file and write it there',
    requestSchema: z.object({
      fileName: z.string().regex(SAVE_FILE_NAME_RE),
      // Base64 of at most ~20 MB.
      base64: z.string().max(28_000_000),
    }),
    responseSchema: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), saved: z.boolean(), path: z.string().nullable() }),
      moduleError,
    ]),
  },
} as const
