/**
 * onboarding:getStatus — the checklist is derived from real rows
 * (soft-deleted excluded) and the onboarding settings keys are
 * allow-listed for any signed-in user with '0'/'1' values only.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { createCustomer } from '../src/main/masters/service'
import { getOnboardingStatus } from '../src/main/onboarding/service'
import { checkSettingWrite } from '../src/main/settings/allowlist'
import { setSetting } from '../src/main/settings/service'
import { onboardingGetStatusResponseSchema } from '../src/shared/ipc'

let dir: string
beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  dir = mkdtempSync(join(tmpdir(), 'erp-onb-'))
})
afterEach(() => {
  try {
    flushSync()
  } catch {
    // ignore
  }
  closeDb()
  rmSync(dir, { recursive: true, force: true })
})

describe('getOnboardingStatus', () => {
  it('starts empty and follows real records', async () => {
    const empty = await getOnboardingStatus(dir)
    expect(empty).toEqual({
      companyProfile: false,
      customers: 0,
      suppliers: 0,
      items: 0,
      purchases: 0,
      invoices: 0,
      backups: 0,
      suppressWelcome: false,
    })

    setSetting({
      key: 'company.profile',
      value: JSON.stringify({ name: 'PT Maju', address: '', phone: '', email: '', npwp: '' }),
    })
    createCustomer({ name: 'Toko A', createdByUserId: null })
    const gone = createCustomer({ name: 'Toko B', createdByUserId: null })
    getDb().prepare('UPDATE customers SET deleted_at = 1 WHERE id = ?').run(gone.id)

    const s = await getOnboardingStatus(dir, { suppressWelcome: true })
    expect(s.companyProfile).toBe(true)
    expect(s.customers).toBe(1)
    expect(s.suppressWelcome).toBe(true)
    expect(onboardingGetStatusResponseSchema.safeParse({ ok: true, status: s }).success).toBe(true)
  })
})

describe('onboarding settings keys', () => {
  it('any signed-in user may set them, only to 0/1', () => {
    expect(checkSettingWrite('onboarding.checklist_dismissed', '1', 'user')).toEqual({ ok: true })
    expect(checkSettingWrite('onboarding.tour_seen.abc_123', '1', 'user')).toEqual({ ok: true })
    expect(checkSettingWrite('onboarding.tour_seen.abc', 'yes', 'user')).toMatchObject({
      ok: false,
      reason: 'INVALID_VALUE',
    })
    expect(checkSettingWrite('onboarding.tour_seen.abc', '1', null)).toMatchObject({
      ok: false,
      reason: 'FORBIDDEN',
    })
    expect(checkSettingWrite('onboarding.tour_seen.a/b', '1', 'user')).toMatchObject({
      ok: false,
      reason: 'UNKNOWN_KEY',
    })
  })
})
