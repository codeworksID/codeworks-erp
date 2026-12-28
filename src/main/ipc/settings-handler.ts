/**
 * Settings IPC handlers — list/get + upsert (plan todo 26).
 *
 * Thin wrappers around the service module. We split this out so the
 * service is Electron-free and unit-testable against a real `:memory:`
 * DB (mirrors the auth-handler pattern from todo 9).
 *
 * Writes go through the allow-list in `src/main/settings/allowlist.ts`
 * (unknown keys rejected, per-key role + value validation). The actor is
 * taken from the dispatcher's session context (`getCurrentActor()`),
 * NEVER from the renderer payload.
 */
import { getCurrentActor, isHomeAdmin } from '../auth/actor-context'
import { HOME_COMPANY_ID, runInCompany } from '../db/company-context'
import { checkSettingWrite } from '../settings/allowlist'
import { getAllSettings, INSTALL_SETTINGS, setSetting } from '../settings/service'

export interface SettingsGetPayload {
  ok: true
  settings: { key: string; value: string | null; updatedAt: number }[]
}

export function handleSettingsGet(): SettingsGetPayload {
  return { ok: true, settings: getAllSettings() }
}

export interface SettingsSetPayload {
  key: string
  value: string | null
}

export type SettingsSetResult =
  | { ok: true; changed: boolean }
  | { ok: false; reason: 'UNKNOWN_KEY' | 'FORBIDDEN' | 'INVALID_VALUE'; message: string }

export function handleSettingsSet(payload: SettingsSetPayload): SettingsSetResult {
  const actor = getCurrentActor()
  const installWide = INSTALL_SETTINGS.includes(payload.key)
  const companyRole = actor?.role ?? null
  const role = installWide && actor ? (isHomeAdmin(actor) ? 'admin' : 'user') : companyRole
  const check = checkSettingWrite(payload.key, payload.value, role)
  if (!check.ok) return check
  const write = () =>
    setSetting({
      key: payload.key,
      value: payload.value,
      actorUserId: actor?.userId ?? null,
    })
  const { changed } = installWide ? runInCompany(HOME_COMPANY_ID, write) : write()
  return { ok: true, changed }
}
