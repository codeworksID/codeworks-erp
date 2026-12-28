/**
 * Settings service tests (plan todo 26).
 *
 * Covers the main-side persistence path the Settings ▸ Localization /
 * Modules / FX tabs depend on:
 *   (a) getAllSettings returns an empty list on a fresh DB
 *   (b) setSetting inserts a new row + emits an audit_log entry
 *   (c) setSetting with an unchanged value returns { changed: false }
 *       and does NOT emit an audit row
 *   (d) setting a new value on an existing key updates the row +
 *       emits an audit row with before/after JSON
 *   (e) FX listRates returns the latest rows after a stub refresh
 *   (f) FX refresh writes one USD→IDR row via the todo-11 stub + emits
 *       an audit row (entity='fx_rates')
 *
 * The tests exercise the REAL schema (drizzle/0001_*.sql applied via
 * `applyMigrations`) and the REAL services. DB lifecycle mirrors the
 * other service tests (`fx-arithmetic.test.ts`, `auth.test.ts`):
 * `beforeEach` opens a fresh `:memory:` DB; `afterEach` closes it.
 *
 * Audit-writer queues entries via `setImmediate`, so each test calls
 * `flushSync()` before reading `audit_log` rows — otherwise the queue
 * still holds the entry when the assertion runs.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushSync } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import { handleFxListRates, handleFxRefresh } from '../src/main/fx/handler'
import { setFxProviderForTests } from '../src/main/fx/rates'
import { getAllSettings, setSetting } from '../src/main/settings/service'

describe('settings service + fx handler (todo 26)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
    seedCurrencies(getDb())
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    closeDb()
  })

  describe('settings service', () => {
    it('(a) getAllSettings returns an empty list on a fresh DB', () => {
      expect(getAllSettings()).toEqual([])
    })

    it('(b) setSetting inserts a new row + emits an audit_log entry', () => {
      const now = 1_700_000_000
      const result = setSetting({ key: 'display_currency', value: 'USD', nowUtc: now })
      expect(result.changed).toBe(true)

      const rows = getDb()
        .prepare('SELECT key, value, updated_at, updated_by_user_id FROM settings')
        .all() as {
        key: string
        value: string | null
        updated_at: number
        updated_by_user_id: string | null
      }[]
      expect(rows).toHaveLength(1)
      expect(rows[0]?.key).toBe('display_currency')
      expect(rows[0]?.value).toBe('USD')
      expect(rows[0]?.updated_at).toBe(now)
      expect(rows[0]?.updated_by_user_id).toBeNull()

      flushSync()
      const auditRows = getDb()
        .prepare(
          'SELECT entity, entity_id, action, before_json, after_json FROM audit_log ORDER BY ts_utc'
        )
        .all() as {
        entity: string
        entity_id: string
        action: string
        before_json: string | null
        after_json: string | null
      }[]
      expect(auditRows).toHaveLength(1)
      expect(auditRows[0]?.entity).toBe('settings')
      expect(auditRows[0]?.entity_id).toBe('display_currency')
      expect(auditRows[0]?.action).toBe('update')
      expect(auditRows[0]?.before_json).toBe('{"value":null}')
      expect(auditRows[0]?.after_json).toBe('{"value":"USD"}')
    })

    it('(c) setSetting with the same value returns { changed: false } and writes no audit row', () => {
      setSetting({ key: 'display_currency', value: 'USD', nowUtc: 1_700_000_000 })
      flushSync()
      const before = (getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number })
        .n

      const result = setSetting({ key: 'display_currency', value: 'USD', nowUtc: 1_700_000_001 })
      expect(result.changed).toBe(false)

      flushSync()
      const after = (getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number })
        .n
      expect(after).toBe(before)
    })

    it('(d) updating an existing key flips the value + emits an audit row with before/after', () => {
      setSetting({ key: 'module.sales', value: 'on', nowUtc: 1_700_000_000 })
      flushSync()
      const before = (getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number })
        .n

      const result = setSetting({ key: 'module.sales', value: 'off', nowUtc: 1_700_000_010 })
      expect(result.changed).toBe(true)

      flushSync()
      const rows = getDb()
        .prepare('SELECT value, updated_at FROM settings WHERE key = ?')
        .get('module.sales') as { value: string; updated_at: number } | undefined
      expect(rows?.value).toBe('off')
      expect(rows?.updated_at).toBe(1_700_000_010)

      const after = (getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number })
        .n
      expect(after).toBe(before + 1)
    })
  })

  describe('fx handler', () => {
    it('(e) listRates returns an empty array before the first refresh', () => {
      expect(handleFxListRates({})).toEqual([])
    })

    it('(f) refresh writes one USD→IDR row + emits an fx_rates audit entry', async () => {
      const before = (getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number })
        .n

      // Production has no stub provider any more; inject the test-only seam.
      setFxProviderForTests(() => [{ base: 'USD', quote: 'IDR', rate: '15800' }])
      const result = await handleFxRefresh({}).finally(() => setFxProviderForTests(null))
      expect(result.ok).toBe(true)
      expect(result.source).toBe('stub')
      expect(result.rowsWritten).toBe(1)

      flushSync()
      const rates = handleFxListRates({})
      expect(rates).toHaveLength(1)
      expect(rates[0]?.baseCurrency).toBe('USD')
      expect(rates[0]?.quoteCurrency).toBe('IDR')
      expect(rates[0]?.rate).toBe('15800')
      expect(rates[0]?.source).toBe('stub')

      const after = (getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number })
        .n
      expect(after).toBe(before + 1)

      const fxAudit = getDb()
        .prepare('SELECT entity, entity_id, action, after_json FROM audit_log WHERE entity = ?')
        .get('fx_rates') as
        | { entity: string; entity_id: string; action: string; after_json: string | null }
        | undefined
      expect(fxAudit?.entity_id).toBe('refresh')
      expect(fxAudit?.action).toBe('update')
      expect(fxAudit?.after_json).toBe('{"rowsWritten":1,"source":"stub"}')
    })
  })
})
