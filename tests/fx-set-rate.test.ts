/**
 * `fx:setRate` — admin-entered exchange rates (no FX provider in V1).
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushSync } from '../src/main/audit/writer'
import { CHANNEL_POLICY } from '../src/main/auth/ipc-policy'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { handleFxSetRate } from '../src/main/fx/handler'
import { resolveLockedRate } from '../src/main/fx/rates'
import { ipcChannels, validateIpcArgs } from '../src/shared/ipc'

describe('fx:setRate', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
    seedCurrencies(getDb())
  })
  afterEach(() => closeDb())

  it('stores a manual rate that foreign documents then resolve', () => {
    const res = handleFxSetRate({ base: 'usd', quote: 'IDR', rate: '16250.5', date: '2026-01-02' })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.rate).toMatchObject({
      baseCurrency: 'USD',
      quoteCurrency: 'IDR',
      rate: '16250.5',
      source: 'manual',
    })
    expect(resolveLockedRate('USD', undefined, Math.floor(Date.UTC(2026, 0, 3) / 1000))).toBe(
      '16250.5'
    )
  })

  it('overwrites a rate for the same pair and date instead of failing', () => {
    handleFxSetRate({ base: 'USD', quote: 'IDR', rate: '16000', date: '2026-01-02' })
    const res = handleFxSetRate({ base: 'USD', quote: 'IDR', rate: '16100', date: '2026-01-02' })
    expect(res.ok).toBe(true)
    const rows = getDb().prepare('SELECT rate FROM fx_rates').all() as Array<{ rate: string }>
    expect(rows).toEqual([{ rate: '16100' }])
  })

  it('rejects non-positive rates, unknown currencies and same-currency pairs', () => {
    expect(handleFxSetRate({ base: 'USD', quote: 'IDR', rate: '0' })).toMatchObject({
      ok: false,
      reason: 'INVALID_RATE',
    })
    expect(handleFxSetRate({ base: 'XYZ', quote: 'IDR', rate: '1' })).toMatchObject({
      ok: false,
      reason: 'UNKNOWN_CURRENCY',
    })
    expect(handleFxSetRate({ base: 'IDR', quote: 'IDR', rate: '1' })).toMatchObject({
      ok: false,
      reason: 'SAME_CURRENCY',
    })
  })

  it('writes an fx_rates audit row', () => {
    handleFxSetRate({ base: 'USD', quote: 'IDR', rate: '16000' })
    flushSync()
    const row = getDb().prepare("SELECT action FROM audit_log WHERE entity = 'fx_rates'").get() as
      | { action: string }
      | undefined
    expect(row?.action).toBe('create')
  })

  it('is registered, admin-only and schema-validated', () => {
    expect(ipcChannels['fx:setRate']).toBeDefined()
    expect(CHANNEL_POLICY['fx:setRate']).toBe('admin')
    expect(validateIpcArgs('fx:setRate', { base: 'USD', quote: 'IDR', rate: '16250' }).ok).toBe(
      true
    )
    expect(validateIpcArgs('fx:setRate', { base: 'USD', quote: 'IDR', rate: '-1' }).ok).toBe(false)
    expect(validateIpcArgs('fx:setRate', { base: 'USD', quote: 'IDR', rate: '1e5' }).ok).toBe(false)
  })
})
