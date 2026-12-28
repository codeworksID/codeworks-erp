/**
 * IPC channels: off-site backup copies (`offsite:`, admin only).
 * Merged into `ipcChannels` via `./index.ts`.
 */
import { z } from 'zod'

const moduleError = z.object({ ok: z.literal(false), code: z.string(), message: z.string() })
const ok = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }), moduleError])
const okEmpty = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), moduleError])

export const offsiteStatusSchema = z.object({
  folder: z.string().nullable(),
  hasPassword: z.boolean(),
  last: z
    .object({
      at: z.number(),
      ok: z.boolean(),
      file: z.string().optional(),
      error: z.string().optional(),
    })
    .nullable(),
  copies: z.array(z.object({ name: z.string(), sizeBytes: z.number(), createdAt: z.number() })),
  suggestions: z.array(
    z.object({ provider: z.enum(['google', 'onedrive', 'dropbox']), path: z.string() })
  ),
})
export type OffsiteStatusInfo = z.infer<typeof offsiteStatusSchema>

export const offsiteChannels = {
  'offsite:getStatus': {
    channel: 'offsite:getStatus',
    description: 'Off-site backup folder, recovery password state and copies',
    requestSchema: z.object({}),
    responseSchema: ok({ status: offsiteStatusSchema }),
  },
  'offsite:pickFolder': {
    channel: 'offsite:pickFolder',
    description: 'Choose the off-site backup folder (folder dialog)',
    requestSchema: z.object({}),
    responseSchema: ok({ path: z.string().nullable() }),
  },
  'offsite:configure': {
    channel: 'offsite:configure',
    description: 'Save the off-site folder and (optionally) a new recovery password',
    requestSchema: z.object({
      folder: z.string().min(1).max(1024),
      password: z.string().min(8).max(200).optional(),
    }),
    responseSchema: ok({ status: offsiteStatusSchema }),
  },
  'offsite:disable': {
    channel: 'offsite:disable',
    description: 'Stop off-site copies (existing copies are kept)',
    requestSchema: z.object({}),
    responseSchema: okEmpty,
  },
  'offsite:copyNow': {
    channel: 'offsite:copyNow',
    description: 'Back up now and copy it to the off-site folder',
    requestSchema: z.object({}),
    responseSchema: ok({ file: z.string() }),
  },
  'offsite:pickBackupFile': {
    channel: 'offsite:pickBackupFile',
    description: 'Choose a .erpbak file to restore (file dialog)',
    requestSchema: z.object({}),
    responseSchema: ok({ name: z.string().nullable(), createdAt: z.string().nullable() }),
  },
  'offsite:restoreFromFile': {
    channel: 'offsite:restoreFromFile',
    description: 'Decrypt the chosen backup file and restore it (the app restarts)',
    requestSchema: z.object({ password: z.string().min(1).max(200) }),
    responseSchema: okEmpty,
  },
} as const
