/**
 * Settings service (plan todo 26) — read/write the `settings` table.
 *
 * Schema reminder (todo 9):
 *   `settings` (key pk, value nullable TEXT, updated_at INTEGER,
 *               updated_by_user_id TEXT NULLABLE FK → users.id)
 *
 * Every successful upsert with a *changed* value emits an audit_log
 * row (`entity='settings'`, `action='update'`, `entity_id=<key>`,
 * `before_json` + `after_json` carry the prior/new values). Identical
 * upserts (same value as stored) skip the audit write to avoid spam
 * when the renderer persists on every form blur.
 *
 * Read path: `getAllSettings()` returns every row so the Settings page
 * can hydrate all five tabs (locale, currency, modules, …) in one
 * round-trip. The renderer caches the snapshot in a small React
 * context; subsequent writes go through `setSetting()` and refresh the
 * local snapshot.
 *
 * Why a small per-process wrapper instead of inlining SQL in the IPC
 * handler: future todos that touch settings (e.g. locale-driven
 * date-format on journal entries, audit-log retention knobs) want the
 * same audit-on-change semantics. Centralizing it here keeps every
 * writer identical.
 */
import { audit } from '../audit/writer'
import { currentCompanyId, HOME_COMPANY_ID } from '../db/company-context'
import { getDb, getHomeDb } from '../db/connection'

/**
 * Settings of the whole install: stored in the home file only, shown in
 * every company and changed by an administrator of company 1.
 */
export const INSTALL_SETTINGS: readonly string[] = ['auth.auto_login']

export interface SettingsRecord {
  key: string
  value: string | null
  updatedAt: number
}

interface SettingsRow {
  key: string
  value: string | null
  updated_at: number
}

function toRecord(row: SettingsRow): SettingsRecord {
  return { key: row.key, value: row.value, updatedAt: row.updated_at }
}

/** Return every row from the `settings` table, ordered by key ASC. */
export function getAllSettings(): SettingsRecord[] {
  const read = (db: ReturnType<typeof getDb>) =>
    db
      .prepare('SELECT key, value, updated_at FROM settings ORDER BY key ASC')
      .all() as SettingsRow[]
  if ((currentCompanyId() ?? HOME_COMPANY_ID) === HOME_COMPANY_ID)
    return read(getDb()).map(toRecord)
  const isInstallWide = (row: SettingsRow) => INSTALL_SETTINGS.includes(row.key)
  return [
    ...read(getDb()).filter((row) => !isInstallWide(row)),
    ...read(getHomeDb()).filter(isInstallWide),
  ]
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map(toRecord)
}

/**
 * Upsert a single (key, value) row.
 *
 * - `value === null` is a stored NULL (treated identically to a
 *   "no value" toggle — the renderer uses it for explicit off-states).
 * - When the existing row's value matches the new value, returns
 *   `{ changed: false }` without touching updated_at or writing an
 *   audit row. This keeps the audit trail clean even when the
 *   Settings page persists on every keystroke blur.
 *
 * `actorUserId` is stored on the row (`updated_by_user_id`); pass
 * `null` when the call has no authenticated user (boot-time seed,
 * pre-auth tests).
 */
export function setSetting(input: {
  key: string
  value: string | null
  actorUserId?: string | null
  nowUtc?: number
}): { changed: boolean } {
  const db = getDb()
  const nowUtc = input.nowUtc ?? Math.floor(Date.now() / 1000)
  const actorUserId = input.actorUserId ?? null

  const existing = db.prepare('SELECT value FROM settings WHERE key = ?').get(input.key) as
    | { value: string | null }
    | undefined

  const prev = existing?.value ?? null
  const next = input.value
  const changed = prev !== next

  if (changed) {
    // Atomic upsert via ON CONFLICT (key is the PK). Use nanoid for the
    // entity_id on the audit row — settings keys are not nanoids.
    db.prepare(
      `INSERT INTO settings (key, value, updated_at, updated_by_user_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at,
         updated_by_user_id = excluded.updated_by_user_id`
    ).run(input.key, next, nowUtc, actorUserId)

    audit({
      actorUserId,
      entity: 'settings',
      entityId: input.key,
      action: 'update',
      before: { value: prev },
      after: { value: next },
      tsUtc: nowUtc,
    })
  }

  return { changed }
}

/** Test-only helper: clear the table (used by service tests). */
export function _resetSettingsForTests(): void {
  const db = getDb()
  db.prepare('DELETE FROM settings').run()
}
