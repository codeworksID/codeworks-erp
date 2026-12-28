/**
 * TDD tests for currencies + fx_rates + decimal.js arithmetic + the
 * stub FX refresh (plan todo 11).
 *
 * The tests exercise the REAL schema (applied via the generated
 * `drizzle/0003_*.sql` migration) and the REAL helpers in
 * `src/main/fx/rates.ts` + `src/main/db/seed.ts`.
 *
 * Rate semantics locked here (and consumed by Wave-3 sales/purchasing/
 * accounting todos 19/20/22):
 *
 *   `fx_rates.rate` = "how many quote_currency per 1 base_currency".
 *   e.g. a row (base USD → quote IDR, rate '15800') means
 *   1 USD = 15800 IDR. `convertAmount` multiplies `amount` (in the
 *   base currency) by `rate` to yield the quote-currency amount.
 *
 * Each test opens a fresh `:memory:` database, applies migrations, and
 * closes the singleton after — mirroring `tests/auth.test.ts`.
 */
import { resolve } from 'node:path'
import Decimal from 'decimal.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { seedCurrencies } from '../src/main/db/seed'
import {
  convertAmount,
  refreshFxRates,
  resolveLockedRate,
  setFxProviderForTests,
  toDecimal,
} from '../src/main/fx/rates'

describe('fx arithmetic + currencies + stub sync (todo 11)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    closeDb()
  })

  describe('decimal.js helpers', () => {
    it('(a) toDecimal multiplies with exact precision: 15800 × 1.234 = 19497.20', () => {
      expect(toDecimal('15800').mul('1.234').toFixed(2)).toBe('19497.20')
    })

    it('(b) convertAmount: 100 USD × 15800 IDR/USD = 1580000.00 (no float drift)', () => {
      expect(
        convertAmount({ amount: '100.00', fromCurrency: 'USD', toCurrency: 'IDR', rate: '15800' })
      ).toBe('1580000.00')
    })

    it('(c) decimal.js precision guard: 0.1 + 0.2 = 0.30 (NOT 0.30000000000000004)', () => {
      // This is the Number-vs-Decimal regression test. `0.1 + 0.2` in
      // raw JS floats is 0.30000000000000004; decimal.js must yield
      // the exact 0.30.
      expect(new Decimal('0.1').plus('0.2').toFixed(2)).toBe('0.30')
    })
  })

  describe('seedCurrencies', () => {
    it('(d) seeds USD + IDR on an empty DB, and is idempotent on a second call', () => {
      const first = seedCurrencies(getDb())
      expect(first).toBe(2)

      const rows = getDb()
        .prepare(
          'SELECT code, name, symbol, decimal_places, is_active FROM currencies ORDER BY code'
        )
        .all() as {
        code: string
        name: string
        symbol: string
        decimal_places: number
        is_active: number
      }[]

      expect(rows.map((r) => r.code)).toEqual(['IDR', 'USD'])
      expect(rows.map((r) => r.decimal_places)).toEqual([2, 2])
      expect(rows.map((r) => r.is_active)).toEqual([1, 1])
      const usd = rows.find((r) => r.code === 'USD')
      const idr = rows.find((r) => r.code === 'IDR')
      expect(usd?.name).toBe('United States Dollar')
      expect(usd?.symbol).toBe('$')
      expect(idr?.name).toBe('Indonesian Rupiah')
      expect(idr?.symbol).toBe('Rp')

      // Second call is a no-op (INSERT OR IGNORE) — no duplicates.
      const second = seedCurrencies(getDb())
      expect(second).toBe(0)
      const count = getDb().prepare('SELECT COUNT(*) AS n FROM currencies').get() as { n: number }
      expect(count.n).toBe(2)
    })
  })

  describe('refreshFxRates (no production stub)', () => {
    afterEach(() => setFxProviderForTests(null))

    it('(e0) without an injected provider it writes NOTHING and rejects', async () => {
      seedCurrencies(getDb())
      await expect(refreshFxRates()).rejects.toThrow(/fx_provider_not_configured/)
      const n = getDb().prepare('SELECT COUNT(*) AS n FROM fx_rates').get() as { n: number }
      expect(n.n).toBe(0)
    })

    it('(e) the test-only provider seam writes the injected rows', async () => {
      seedCurrencies(getDb())
      setFxProviderForTests(() => [{ base: 'USD', quote: 'IDR', rate: '15800' }])
      const result = await refreshFxRates()
      expect(result.ok).toBe(true)
      expect(result.rowsWritten).toBe(1)
      expect(result.source).toBe('stub')

      const rows = getDb()
        .prepare('SELECT base_currency, quote_currency, rate, as_of_utc, source FROM fx_rates')
        .all() as {
        base_currency: string
        quote_currency: string
        rate: string
        as_of_utc: number
        source: string | null
      }[]

      expect(rows).toHaveLength(1)
      expect(rows[0]?.base_currency).toBe('USD')
      expect(rows[0]?.quote_currency).toBe('IDR')
      expect(rows[0]?.rate).toBe('15800')
      expect(rows[0]?.as_of_utc).toBeGreaterThan(0)
    })

    it('(e2) resolveLockedRate: base → 1, explicit wins, newest row, inverse, else missing', () => {
      seedCurrencies(getDb())
      expect(resolveLockedRate('IDR')).toBe('1')
      expect(() => resolveLockedRate('USD')).toThrow(/fx_rate_missing/)
      getDb()
        .prepare(
          "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('a','IDR','USD','0.0000625',100,'t')"
        )
        .run()
      expect(resolveLockedRate('USD', undefined, 200)).toBe('16000')
      getDb()
        .prepare(
          "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('b','USD','IDR','15800',150,'t')"
        )
        .run()
      expect(resolveLockedRate('USD', undefined, 200)).toBe('15800')
      expect(resolveLockedRate('USD', '15000', 200)).toBe('15000')
      expect(() => resolveLockedRate('USD', '-1')).toThrow(/invalid_fx_rate/)
    })

    it('(f) FX_PROVIDER=real rejects with not_implemented (no network in V1)', async () => {
      vi.stubEnv('FX_PROVIDER', 'real')
      await expect(refreshFxRates()).rejects.toThrow(/not_implemented/i)
    })
  })
})
