/**
 * Every feature is available on every install: no licence, no tier and
 * no add-ons. Things that used to be paid (service items, the module
 * picker, the document designer, every module) simply work.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { seedChartOfAccounts } from '../src/main/accounting/service'
import { flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { runWithActor } from '../src/main/auth/actor-context'
import { ARGON2_PRODUCTION, createUser } from '../src/main/auth/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { handleInventoryCreateItem } from '../src/main/ipc/inventory-handler'
import { handleSettingsSet } from '../src/main/ipc/settings-handler'
import { DOC_TEMPLATE_SETTING_KEY } from '../src/shared/documentTemplateSchema'
import {
  DISABLED_MODULES_SETTING,
  enabledModules,
  parseDisabledModules,
  SELECTABLE_MODULE_IDS,
} from '../src/shared/modules'

const FAST = { ...ARGON2_PRODUCTION, memoryCost: 1024, timeCost: 2 }

beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
})

afterEach(() => {
  flushSync()
  resetAuditWriterForTests()
  closeDb()
})

describe('no paid features', () => {
  it('every module is on by default; the picker hides only what it names', () => {
    expect([...enabledModules({ disabled: [] })].sort()).toEqual([...SELECTABLE_MODULE_IDS].sort())
    expect([...SELECTABLE_MODULE_IDS].sort()).toEqual([
      'accounting',
      'assets',
      'bank',
      'construction',
      'crm',
      'hr',
      'inventory',
      'manufacturing',
      'payroll',
      'pos',
      'projects',
      'purchasing',
      'reports',
      'sales',
    ])
    const on = enabledModules({ disabled: ['purchasing', 'assets'] })
    expect(on.has('purchasing')).toBe(false)
    expect(on.has('assets')).toBe(false)
    expect(on.has('pos') && on.has('accounting') && on.has('payroll')).toBe(true)
  })

  it('an existing modules.disabled choice is still read; unknown ids are dropped', () => {
    expect(parseDisabledModules('["pos","nope","sales","pos"]')).toEqual(['pos', 'sales'])
    expect(parseDisabledModules('not json')).toEqual([])
    expect(parseDisabledModules(null)).toEqual([])
  })

  it('service items can be created', () => {
    const service = { name: 'Jasa pasang', itemType: 'service' as const }
    expect(handleInventoryCreateItem(service)).toMatchObject({ ok: true })
    expect(handleInventoryCreateItem({ name: 'Semen' })).toMatchObject({ ok: true })
  })

  it('an admin can save a module choice and reset the document design', async () => {
    const admin = await createUser(
      { username: 'boss', password: 'boss-pass-1', role: 'admin' },
      FAST
    )
    runWithActor({ userId: admin.id, username: admin.username, role: 'admin' }, () => {
      expect(
        handleSettingsSet({ key: DISABLED_MODULES_SETTING, value: JSON.stringify(['pos']) })
      ).toMatchObject({ ok: true })
      expect(handleSettingsSet({ key: DOC_TEMPLATE_SETTING_KEY, value: null })).toMatchObject({
        ok: true,
      })
    })
  })

  it('staff still cannot change admin-only settings', () => {
    runWithActor({ userId: 'u-1', username: 'staff', role: 'user' }, () => {
      expect(
        handleSettingsSet({ key: DISABLED_MODULES_SETTING, value: JSON.stringify(['pos']) })
      ).toMatchObject({ ok: false, reason: 'FORBIDDEN' })
    })
  })
})
