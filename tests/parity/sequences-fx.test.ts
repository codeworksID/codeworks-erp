/**
 * Parity — document numbering (sequences:list / peek / update) and
 * currency rates (fx:listRates / quote / setRate / refresh).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * The clock is frozen at T0 = 2027-01-15 08:00 UTC, which is 15 January
 * 2027 local time in every time zone from UTC-8 to UTC+15, so the
 * [YYYY] and [MM] tokens and the yearly/monthly reset keys are the same
 * wherever the suite runs. Date-only fx rates are compared with the local
 * midnight that Node computes on the same machine.
 *
 * Covered:
 *   - defaults for all 17 document types; peek skips numbers already used
 *     (and, for parties, only by live rows); yearly reset in the preview;
 *   - sequences:update validation, admin-only, keeps lastResetKey only when
 *     the policy is unchanged, audits without lastResetKey;
 *   - fx:setRate validation, local-midnight dates, overwrite keeps the row
 *     id, decimal normalisation ("16250.50" -> "16250.5"), audit;
 *   - fx:quote direct / inverse / newest-wins / future rows ignored / IDR;
 *   - fx:listRates ordering and limit; fx:refresh fails with no provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, insertCustomer, invokeOutcome, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const SEQUENCES = [
  {
    type: 'sales_invoice',
    pattern: 'INV-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'INV-001/2027',
  },
  {
    type: 'sales_order',
    pattern: 'SO-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'SO-001/2027',
  },
  {
    type: 'sales_quote',
    pattern: 'SQ-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'SQ-001/2027',
  },
  {
    type: 'purchase_order',
    pattern: 'PO-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'PO-001/2027',
  },
  {
    type: 'vendor_bill',
    pattern: 'BILL-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'BILL-001/2027',
  },
  { type: 'customer', pattern: 'CUST-[0-999]', resetPolicy: 'never', preview: 'CUST-001' },
  { type: 'supplier', pattern: 'SUP-[0-999]', resetPolicy: 'never', preview: 'SUP-001' },
  { type: 'inventory_item', pattern: 'ITEM-[0-999]', resetPolicy: 'never', preview: 'ITEM-001' },
  {
    type: 'journal_entry',
    pattern: 'JV-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'JV-001/2027',
  },
  {
    type: 'sales_credit_note',
    pattern: 'CN-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'CN-001/2027',
  },
  {
    type: 'purchase_debit_note',
    pattern: 'DN-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'DN-001/2027',
  },
  {
    type: 'stock_adjustment',
    pattern: 'ADJ-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'ADJ-001/2027',
  },
  {
    type: 'stock_transfer',
    pattern: 'TRF-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'TRF-001/2027',
  },
  {
    type: 'delivery_order',
    pattern: 'SJ-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'SJ-001/2027',
  },
  {
    type: 'goods_receipt',
    pattern: 'PB-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'PB-001/2027',
  },
  {
    type: 'purchase_request',
    pattern: 'PR-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'PR-001/2027',
  },
  {
    type: 'work_order',
    pattern: 'WO-[0-999]/[YYYY]',
    resetPolicy: 'yearly',
    preview: 'WO-001/2027',
  },
]

/** Unix seconds of local midnight for a YYYY-MM-DD date (same rule as the app). */
function localMidnight(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000)
}

describe.each(BACKENDS)('sequences and fx ($name backend)', (backend) => {
  let rootId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  describe('sequences', () => {
    it('lists the 17 document types with their defaults and previews', async () => {
      const res = await backend.invoke('sequences:list', {}, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        sequences: SEQUENCES.map((s) => ({
          type: s.type,
          pattern: s.pattern,
          nextNumber: 1,
          resetPolicy: s.resetPolicy,
          preview: s.preview,
        })),
      })
    })

    it('peek skips numbers already taken by live rows only', async () => {
      await insertCustomer(backend, { id: 'c1', code: 'CUST-001', name: 'A', at: T0 })
      await insertCustomer(backend, { id: 'c2', code: 'CUST-002', name: 'B', at: T0 })
      await insertCustomer(backend, { id: 'c3', code: 'CUST-003', name: 'C', at: T0 })
      await backend.exec('UPDATE customers SET deleted_at = ? WHERE id = ?', [T0, 'c3'])
      expect(await backend.invoke('sequences:peek', { type: 'customer' }, STAFF_WINDOW)).toEqual({
        ok: true,
        code: 'CUST-003',
      })
      await backend.exec(
        "INSERT INTO sales_invoices (id, customer_id, currency_code, status, created_at, updated_at, document_number, deleted_at) VALUES ('i1', 'c1', 'IDR', 'void', 1, 1, 'INV-001/2027', 5)"
      )
      // Documents count even when soft-deleted.
      expect(
        await backend.invoke('sequences:peek', { type: 'sales_invoice' }, STAFF_WINDOW)
      ).toEqual({
        ok: true,
        code: 'INV-002/2027',
      })
      // Peek never consumes.
      expect(await backend.sql("SELECT * FROM settings WHERE key LIKE 'sequence.%'")).toEqual([])
    })

    it('updates a sequence (admin only), audits it, and previews with every token', async () => {
      const denied = await backend.invoke(
        'sequences:update',
        { type: 'customer', pattern: 'C-[0-99]', nextNumber: 5, resetPolicy: 'never' },
        STAFF_WINDOW
      )
      expect(denied).toMatchObject({ ok: false, code: 'FORBIDDEN' })

      const res = await backend.invoke(
        'sequences:update',
        {
          type: 'sales_order',
          pattern: 'SO/[YY][MM]/[seq]',
          nextNumber: 42,
          resetPolicy: 'monthly',
        },
        ADMIN_WINDOW
      )
      expect(res).toEqual({ ok: true })
      expect(await backend.invoke('sequences:peek', { type: 'sales_order' }, STAFF_WINDOW)).toEqual(
        {
          ok: true,
          code: 'SO/2701/042',
        }
      )
      const row = await backend.sql<{
        value: string
        updated_at: number
        updated_by_user_id: string
      }>(
        "SELECT value, updated_at, updated_by_user_id FROM settings WHERE key = 'sequence.config.sales_order'"
      )
      expect(row).toEqual([
        {
          value: '{"pattern":"SO/[YY][MM]/[seq]","nextNumber":42,"resetPolicy":"monthly"}',
          updated_at: T0,
          updated_by_user_id: rootId,
        },
      ])
      const audit = await backend.sql(
        "SELECT actor_user_id, entity, entity_id, action, before_json, after_json FROM audit_log WHERE entity = 'sequence'"
      )
      expect(audit).toEqual([
        {
          actor_user_id: rootId,
          entity: 'sequence',
          entity_id: 'sales_order',
          action: 'update',
          before_json: '{"pattern":"SO-[0-999]/[YYYY]","nextNumber":1,"resetPolicy":"yearly"}',
          after_json: '{"pattern":"SO/[YY][MM]/[seq]","nextNumber":42,"resetPolicy":"monthly"}',
        },
      ])
      // No settings audit row: sequences write their own row directly.
      const n = await backend.sql<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'settings'"
      )
      expect(n[0]?.n).toBe(0)
    })

    it('pads by the counter token and grows past the width', async () => {
      const cases: Array<[string, number, string]> = [
        ['A-[0-9]', 7, 'A-7'],
        ['A-[0-99999]', 7, 'A-00007'],
        ['A-[0001]', 12345, 'A-12345'],
        ['A-[01]', 3, 'A-03'],
        ['A-[0]', 3, 'A-3'],
        ['A-[SEQ]', 3, 'A-003'],
        ['[DD]x[0-99]', 3, '15x03'],
      ]
      for (const [pattern, nextNumber, expected] of cases) {
        await backend.invoke(
          'sequences:update',
          { type: 'journal_entry', pattern, nextNumber, resetPolicy: 'never' },
          ADMIN_WINDOW
        )
        const res = await backend.invoke('sequences:peek', { type: 'journal_entry' }, STAFF_WINDOW)
        if (pattern.startsWith('[DD]')) {
          expect(String(res.code), pattern).toMatch(/^\d{2}x03$/)
        } else {
          expect(res, pattern).toEqual({ ok: true, code: expected })
        }
      }
    })

    it('resets the preview to 1 when the stored year is over, and keeps lastResetKey only for the same policy', async () => {
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('sequence.config.sales_invoice', ?, 1)",
        [
          '{"pattern":"INV/[YYYY]/[0001]","nextNumber":7,"resetPolicy":"yearly","lastResetKey":"2026"}',
        ]
      )
      const list = await backend.invoke('sequences:list', {}, STAFF_WINDOW)
      const inv = (list.sequences as Array<Record<string, unknown>>).find(
        (s) => s.type === 'sales_invoice'
      )
      expect(inv).toEqual({
        type: 'sales_invoice',
        pattern: 'INV/[YYYY]/[0001]',
        nextNumber: 7,
        resetPolicy: 'yearly',
        preview: 'INV/2027/0001',
      })

      await backend.invoke(
        'sequences:update',
        {
          type: 'sales_invoice',
          pattern: 'INV/[YYYY]/[0001]',
          nextNumber: 9,
          resetPolicy: 'yearly',
        },
        ADMIN_WINDOW
      )
      const kept = await backend.sql<{ value: string }>(
        "SELECT value FROM settings WHERE key = 'sequence.config.sales_invoice'"
      )
      expect(kept[0]?.value).toBe(
        '{"pattern":"INV/[YYYY]/[0001]","nextNumber":9,"resetPolicy":"yearly","lastResetKey":"2026"}'
      )
      // The audit drops lastResetKey (its name contains "key").
      const audit = await backend.sql<{ before_json: string; after_json: string }>(
        "SELECT before_json, after_json FROM audit_log WHERE entity = 'sequence'"
      )
      expect(audit).toEqual([
        {
          before_json: '{"pattern":"INV/[YYYY]/[0001]","nextNumber":7,"resetPolicy":"yearly"}',
          after_json: '{"pattern":"INV/[YYYY]/[0001]","nextNumber":9,"resetPolicy":"yearly"}',
        },
      ])

      await backend.invoke(
        'sequences:update',
        {
          type: 'sales_invoice',
          pattern: 'INV/[YYYY]/[0001]',
          nextNumber: 9,
          resetPolicy: 'monthly',
        },
        ADMIN_WINDOW
      )
      const dropped = await backend.sql<{ value: string }>(
        "SELECT value FROM settings WHERE key = 'sequence.config.sales_invoice'"
      )
      expect(dropped[0]?.value).toBe(
        '{"pattern":"INV/[YYYY]/[0001]","nextNumber":9,"resetPolicy":"monthly"}'
      )
    })

    it('falls back to defaults field by field when the stored config is damaged', async () => {
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('sequence.config.customer', ?, 1), ('sequence.config.supplier', ?, 1)",
        ['{"pattern":"no-token","nextNumber":-3,"resetPolicy":"weekly"}', '{broken']
      )
      const list = await backend.invoke('sequences:list', {}, STAFF_WINDOW)
      const byType = Object.fromEntries(
        (list.sequences as Array<{ type: string }>).map((s) => [s.type, s])
      )
      expect(byType.customer).toEqual({
        type: 'customer',
        pattern: 'CUST-[0-999]',
        nextNumber: 1,
        resetPolicy: 'never',
        preview: 'CUST-001',
      })
      expect(byType.supplier).toMatchObject({ pattern: 'SUP-[0-999]', nextNumber: 1 })
    })

    it('rejects bad patterns and numbers', async () => {
      const reasons: Array<[Record<string, unknown>, string]> = [
        [{ pattern: '   ' }, 'Pattern is empty'],
        [{ pattern: 'NO-TOKEN' }, 'Pattern must contain exactly one counter token, e.g. [0-999]'],
        [
          { pattern: 'A-[0-9]-[0-9]' },
          'Pattern must contain exactly one counter token, e.g. [0-999]',
        ],
      ]
      for (const [patch, reason] of reasons) {
        const res = await backend.invoke(
          'sequences:update',
          { type: 'customer', pattern: 'C-[0-9]', nextNumber: 1, resetPolicy: 'never', ...patch },
          ADMIN_WINDOW
        )
        expect(res, String(patch.pattern)).toEqual({ ok: false, reason })
      }
      for (const payload of [
        { type: 'customer', pattern: 'C-[0-9]', nextNumber: 0, resetPolicy: 'never' },
        { type: 'customer', pattern: 'C-[0-9]', nextNumber: 1.5, resetPolicy: 'never' },
        { type: 'customer', pattern: 'x'.repeat(61), nextNumber: 1, resetPolicy: 'never' },
        { type: 'nope', pattern: 'C-[0-9]', nextNumber: 1, resetPolicy: 'never' },
        { type: 'customer', pattern: 'C-[0-9]', nextNumber: 1, resetPolicy: 'weekly' },
      ]) {
        const res = await backend.invoke('sequences:update', payload, ADMIN_WINDOW)
        expect(res, JSON.stringify(payload)).toMatchObject({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
      }
      expect(await backend.sql("SELECT * FROM settings WHERE key LIKE 'sequence.%'")).toEqual([])
    })
  })

  describe('fx rates', () => {
    it('stores a manual rate for today, normalises it, and audits it', async () => {
      const res = await backend.invoke(
        'fx:setRate',
        { base: 'usd', quote: 'idr', rate: '16250.50' },
        ADMIN_WINDOW
      )
      expect(res.ok).toBe(true)
      const rate = res.rate as Record<string, unknown>
      expect(Object.keys(rate)).toEqual([
        'id',
        'baseCurrency',
        'quoteCurrency',
        'rate',
        'asOfUtc',
        'source',
      ])
      expect(rate).toMatchObject({
        baseCurrency: 'USD',
        quoteCurrency: 'IDR',
        rate: '16250.5',
        asOfUtc: T0,
        source: 'manual',
      })
      expect(rate.id).toMatch(/^[A-Za-z0-9_-]{21}$/)
      const audit = await backend.sql(
        "SELECT actor_user_id, entity_id, action, before_json, after_json FROM audit_log WHERE entity = 'fx_rates'"
      )
      expect(audit).toEqual([
        {
          actor_user_id: rootId,
          entity_id: rate.id,
          action: 'create',
          before_json: null,
          after_json: JSON.stringify(rate),
        },
      ])
    })

    it('uses local midnight for a dated rate and overwrites the same day in place', async () => {
      const first = await backend.invoke(
        'fx:setRate',
        { base: 'USD', quote: 'IDR', rate: '16000', date: '2027-01-10' },
        ADMIN_WINDOW
      )
      const firstRate = first.rate as { id: string; asOfUtc: number }
      expect(firstRate.asOfUtc).toBe(localMidnight('2027-01-10'))
      const second = await backend.invoke(
        'fx:setRate',
        { base: 'USD', quote: 'IDR', rate: '16100.000', date: '2027-01-10' },
        ADMIN_WINDOW
      )
      expect(second.rate).toEqual({
        id: firstRate.id,
        baseCurrency: 'USD',
        quoteCurrency: 'IDR',
        rate: '16100',
        asOfUtc: localMidnight('2027-01-10'),
        source: 'manual',
      })
      const rows = await backend.sql('SELECT id, rate, source FROM fx_rates')
      expect(rows).toEqual([{ id: firstRate.id, rate: '16100', source: 'manual' }])
    })

    it('rejects bad rates, dates, unknown and identical currencies', async () => {
      const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
        [
          { base: 'USD', quote: 'USD', rate: '1' },
          { reason: 'SAME_CURRENCY', message: 'base and quote must differ' },
        ],
        [
          { base: 'USD', quote: 'IDR', rate: '0' },
          { reason: 'INVALID_RATE', message: 'rate must be a positive decimal' },
        ],
        [
          { base: 'USD', quote: 'IDR', rate: '0.000' },
          { reason: 'INVALID_RATE', message: 'rate must be a positive decimal' },
        ],
        [
          { base: 'USD', quote: 'IDR', rate: '1', date: '2027-02-30' },
          { reason: 'INVALID_DATE', message: 'invalid date: 2027-02-30' },
        ],
        [
          { base: 'EUR', quote: 'IDR', rate: '1' },
          { reason: 'UNKNOWN_CURRENCY', message: 'unknown currency: EUR/IDR' },
        ],
      ]
      for (const [payload, expected] of cases) {
        const res = await backend.invoke('fx:setRate', payload, ADMIN_WINDOW)
        expect(res, JSON.stringify(payload)).toEqual({ ok: false, ...expected })
      }
      for (const payload of [
        { base: 'US', quote: 'IDR', rate: '1' },
        { base: 'USD', quote: 'IDR', rate: '-1' },
        { base: 'USD', quote: 'IDR', rate: '1e5' },
        { base: 'USD', quote: 'IDR', rate: '1.12345678901' },
        { base: 'USD', quote: 'IDR', rate: '1', date: '10-01-2027' },
      ]) {
        const res = await backend.invoke('fx:setRate', payload, ADMIN_WINDOW)
        expect(res, JSON.stringify(payload)).toMatchObject({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
      }
      expect(
        await backend.invoke('fx:setRate', { base: 'USD', quote: 'IDR', rate: '1' }, STAFF_WINDOW)
      ).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(await backend.sql('SELECT * FROM fx_rates')).toEqual([])
    })

    it('quotes IDR as 1, a missing pair as null, and prefers the newest direct or inverse row', async () => {
      expect(await backend.invoke('fx:quote', { currency: 'idr' }, STAFF_WINDOW)).toEqual({
        ok: true,
        currency: 'IDR',
        baseCurrency: 'IDR',
        rate: '1',
        asOfUtc: 0,
        source: 'base',
      })
      expect(await backend.invoke('fx:quote', { currency: 'USD' }, STAFF_WINDOW)).toEqual({
        ok: true,
        currency: 'USD',
        baseCurrency: 'IDR',
        rate: null,
        asOfUtc: null,
        source: null,
      })
      await backend.exec(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('d1', 'USD', 'IDR', '15000.00', 100, 'manual'), ('v1', 'IDR', 'USD', '0.0000625', 500, 'bank'), ('f1', 'USD', 'IDR', '99999', ?, 'future')",
        [T0 + 10]
      )
      expect(await backend.invoke('fx:quote', { currency: 'usd' }, STAFF_WINDOW)).toEqual({
        ok: true,
        currency: 'USD',
        baseCurrency: 'IDR',
        rate: '16000',
        asOfUtc: 500,
        source: 'bank',
      })
      await backend.exec(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('d2', 'USD', 'IDR', '15500.10', 500, 'manual')"
      )
      // A tie goes to the direct row.
      expect(await backend.invoke('fx:quote', { currency: 'USD' }, STAFF_WINDOW)).toMatchObject({
        rate: '15500.1',
        asOfUtc: 500,
        source: 'manual',
      })
    })

    it('rounds an inverse rate to 10 decimals', async () => {
      await backend.exec(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('v1', 'IDR', 'USD', '3', 100, 'x')"
      )
      expect(await backend.invoke('fx:quote', { currency: 'USD' }, STAFF_WINDOW)).toMatchObject({
        rate: '0.3333333333',
      })
      await backend.exec("UPDATE fx_rates SET rate = '0.00007' WHERE id = 'v1'")
      expect(await backend.invoke('fx:quote', { currency: 'USD' }, STAFF_WINDOW)).toMatchObject({
        rate: '14285.7142857143',
      })
    })

    it('lists rates newest first, then by id, with a default and explicit limit', async () => {
      await backend.exec(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('b', 'USD', 'IDR', '1', 10, NULL), ('a', 'IDR', 'USD', '2', 10, 's'), ('c', 'USD', 'IDR', '3', 20, 's')"
      )
      expect(await backend.invoke('fx:listRates', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        rates: [
          {
            id: 'c',
            baseCurrency: 'USD',
            quoteCurrency: 'IDR',
            rate: '3',
            asOfUtc: 20,
            source: 's',
          },
          {
            id: 'a',
            baseCurrency: 'IDR',
            quoteCurrency: 'USD',
            rate: '2',
            asOfUtc: 10,
            source: 's',
          },
          {
            id: 'b',
            baseCurrency: 'USD',
            quoteCurrency: 'IDR',
            rate: '1',
            asOfUtc: 10,
            source: null,
          },
        ],
      })
      const two = await backend.invoke('fx:listRates', { limit: 2 }, STAFF_WINDOW)
      expect((two.rates as unknown[]).length).toBe(2)
      expect(await backend.invoke('fx:listRates', { limit: 0 }, STAFF_WINDOW)).toEqual({
        ok: true,
        rates: [],
      })
      expect(await backend.invoke('fx:listRates', { limit: 501 }, STAFF_WINDOW)).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
    })

    it('fails a refresh when no rate provider is configured, writing nothing', async () => {
      const outcome = await invokeOutcome(backend, 'fx:refresh', {}, STAFF_WINDOW)
      expect(outcome).toEqual({
        kind: 'failure',
        message: 'fx_provider_not_configured: no FX rate provider is configured',
      })
      expect(await backend.sql('SELECT * FROM fx_rates')).toEqual([])
      const n = await backend.sql<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'fx_rates'"
      )
      expect(n[0]?.n).toBe(0)
    })
  })
})
