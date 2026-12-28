/**
 * Parity — corner cases for currency rates, global search and the
 * first-run checklist, plus exact response key order for these channels.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered: newest-row selection with bad or unparseable rows, inverse
 * rounding at 20 significant digits, exponent output, zero inverse, rows
 * exactly at now, unknown and invalid quote currencies, setRate check
 * order and calendar edges (years 0000-0099 invalid), inactive
 * currencies, exponent-normalised stored rates, overwriting a row of any
 * source, listRates returning stored text, default limit 100, integer
 * bounds; search across all ten sources and routes, coalesce of an empty
 * phone, empty subtitles, backslash escaping, non-ASCII case sensitivity,
 * deleted documents and deleted parties, BINARY name order, default limit
 * 5, JavaScript trim, code-point length then UTF-16 slice; onboarding
 * profile validity and counting rules.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  insertBill,
  insertCreditNote,
  insertCustomer,
  insertDebitNote,
  insertInvoice,
  insertItem,
  insertPurchaseOrder,
  insertSalesOrder,
  insertSupplier,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Backend, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const E = '😀'

async function rates(backend: Backend, rows: string) {
  await backend.exec(
    `INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ${rows}`
  )
}

describe.each(BACKENDS)('fx, search and onboarding corners ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  const quote = (currency: string) => backend.invoke('fx:quote', { currency }, STAFF_WINDOW)
  const setRate = (payload: Record<string, unknown>) =>
    backend.invoke('fx:setRate', payload, ADMIN_WINDOW)

  describe('fx:quote', () => {
    it('returns null when the newest row is a non-positive inverse, even with an older direct row', async () => {
      await rates(
        backend,
        "('d1', 'USD', 'IDR', '15000', 100, 'm'), ('v1', 'IDR', 'USD', '0', 200, 'bad')"
      )
      expect(JSON.stringify(await quote('USD'))).toBe(
        '{"ok":true,"currency":"USD","baseCurrency":"IDR","rate":null,"asOfUtc":null,"source":null}'
      )
    })

    it('returns a direct rate as stored-and-normalised without checking its sign, and never parses an unchosen inverse', async () => {
      await rates(backend, "('d1', 'USD', 'IDR', '-5', 100, NULL)")
      expect(await quote('USD')).toMatchObject({ rate: '-5', asOfUtc: 100, source: null })
      await backend.exec('DELETE FROM fx_rates')
      await rates(
        backend,
        "('d1', 'USD', 'IDR', '15000', 200, 'm'), ('v1', 'IDR', 'USD', 'abc', 100, 'x')"
      )
      expect(await quote('USD')).toMatchObject({ rate: '15000', asOfUtc: 200, source: 'm' })
    })

    it('fails with the decimal error when the chosen row is not a number', async () => {
      await rates(backend, "('d1', 'USD', 'IDR', 'abc', 100, NULL)")
      expect(await invokeOutcome(backend, 'fx:quote', { currency: 'USD' }, STAFF_WINDOW)).toEqual({
        kind: 'failure',
        message: '[DecimalError] Invalid argument: abc',
      })
    })

    it('rounds inverses at 20 significant digits, prints exponents, and returns zero as "0"', async () => {
      const cases: Array<[string, string]> = [
        ['0.00000000003', '33333333333.333333333'],
        ['12345678901.2345678901', '1e-10'],
        ['999999999999', '0'],
        ['1e-7', '10000000'],
      ]
      for (const [stored, expected] of cases) {
        await backend.exec('DELETE FROM fx_rates')
        await rates(backend, `('v1', 'IDR', 'USD', '${stored}', 100, 'x')`)
        expect(await quote('USD'), stored).toMatchObject({
          rate: expected,
          asOfUtc: 100,
          source: 'x',
        })
      }
    })

    it('includes a row dated exactly now and accepts any three-letter code', async () => {
      await rates(
        backend,
        `('d1', 'USD', 'IDR', '2', ${T0}, 'm'), ('d2', 'USD', 'IDR', '3', ${T0 + 1}, 'f')`
      )
      expect(await quote('USD')).toMatchObject({ rate: '2', asOfUtc: T0, source: 'm' })
      expect(JSON.stringify(await quote('xyz'))).toBe(
        '{"ok":true,"currency":"XYZ","baseCurrency":"IDR","rate":null,"asOfUtc":null,"source":null}'
      )
      for (const currency of ['US', 'USDD', ' usd', 'ÜSD']) {
        expect(await quote(currency), currency).toMatchObject({ code: 'IPC_VALIDATION_FAILED' })
      }
      expect(await backend.invoke('fx:quote', {}, STAFF_WINDOW)).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
    })
  })

  describe('fx:setRate', () => {
    it('checks same-currency, then rate, then date, then currencies', async () => {
      expect(JSON.stringify(await setRate({ base: 'usd', quote: 'USD', rate: '0' }))).toBe(
        '{"ok":false,"reason":"SAME_CURRENCY","message":"base and quote must differ"}'
      )
      expect(await setRate({ base: 'USD', quote: 'IDR', rate: '0', date: '2027-02-30' })).toEqual({
        ok: false,
        reason: 'INVALID_RATE',
        message: 'rate must be a positive decimal',
      })
      expect(await setRate({ base: 'EUR', quote: 'gbp', rate: '1', date: '2027-02-30' })).toEqual({
        ok: false,
        reason: 'INVALID_DATE',
        message: 'invalid date: 2027-02-30',
      })
      expect(await setRate({ base: 'eur', quote: 'gbp', rate: '1' })).toEqual({
        ok: false,
        reason: 'UNKNOWN_CURRENCY',
        message: 'unknown currency: EUR/GBP',
      })
    })

    it('rejects impossible and two-digit-year dates and accepts leap days', async () => {
      expect((await setRate({ base: 'USD', quote: 'IDR', rate: '1', date: '2024-02-29' })).ok).toBe(
        true
      )
      for (const date of [
        '2023-02-29',
        '2027-00-10',
        '2027-13-01',
        '2027-01-00',
        '2027-04-31',
        '0099-12-31',
        '0000-01-01',
      ]) {
        expect(await setRate({ base: 'USD', quote: 'IDR', rate: '1', date }), date).toEqual({
          ok: false,
          reason: 'INVALID_DATE',
          message: `invalid date: ${date}`,
        })
      }
    })

    it('accepts an inactive currency and normalises the stored rate text', async () => {
      await backend.exec(
        "INSERT INTO currencies (code, name, symbol, is_active) VALUES ('EUR', 'Euro', 'E', 0)"
      )
      expect((await setRate({ base: 'EUR', quote: 'IDR', rate: '1' })).ok).toBe(true)
      const cases: Array<[string, string]> = [
        ['0.0000001', '1e-7'],
        ['0.0000000001', '1e-10'],
        ['000000000001.5000000000', '1.5'],
        ['999999999999.9999999999', '999999999999.9999999999'],
        ['123456789012', '123456789012'],
        ['1.1234567890', '1.123456789'],
      ]
      for (const [input, stored] of cases) {
        const res = await setRate({ base: 'USD', quote: 'IDR', rate: input })
        expect((res.rate as { rate: string }).rate, input).toBe(stored)
        expect(
          await backend.sql("SELECT rate FROM fx_rates WHERE base_currency = 'USD'"),
          input
        ).toEqual([{ rate: stored }])
      }
      for (const rate of ['1234567890123', '.5', '5.', '+5']) {
        expect(await setRate({ base: 'USD', quote: 'IDR', rate }), rate).toMatchObject({
          code: 'IPC_VALIDATION_FAILED',
        })
      }
      expect(
        await setRate({ base: 'USD', quote: 'IDR', rate: '1', date: '2027-1-10' })
      ).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
    })

    it('overwrites a row of any source in place and audits create with its id', async () => {
      const day = Math.floor(new Date(2027, 0, 15).getTime() / 1000)
      await rates(backend, `('x1', 'USD', 'IDR', '1', ${day}, 'bank')`)
      const res = await setRate({ base: 'USD', quote: 'IDR', rate: '2', date: '2027-01-15' })
      expect(JSON.stringify(res)).toBe(
        `{"ok":true,"rate":{"id":"x1","baseCurrency":"USD","quoteCurrency":"IDR","rate":"2","asOfUtc":${day},"source":"manual"}}`
      )
      const audit = await backend.sql(
        "SELECT entity_id, action, before_json FROM audit_log WHERE entity = 'fx_rates'"
      )
      expect(audit).toEqual([{ entity_id: 'x1', action: 'create', before_json: null }])
      await setRate({ base: 'USD', quote: 'IDR', rate: '3' })
      await setRate({ base: 'USD', quote: 'IDR', rate: '4' })
      const sameSecond = await backend.sql<{ rate: string }>(
        "SELECT rate FROM fx_rates WHERE as_of_utc = ? AND base_currency = 'USD'",
        [T0]
      )
      expect(sameSecond).toEqual([{ rate: '4' }])
      const n = await backend.sql<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'fx_rates'"
      )
      expect(n[0]?.n).toBe(3)
    })
  })

  describe('fx:listRates', () => {
    it('returns stored text unchanged in BINARY id order, with the default limit of 100', async () => {
      await rates(
        backend,
        "('B', 'USD', 'IDR', '15000.00', 10, NULL), ('_x', 'IDR', 'USD', '2', 10, NULL), ('a', 'USD', 'IDR', '1', 9, NULL)"
      )
      expect(JSON.stringify(await backend.invoke('fx:listRates', {}, STAFF_WINDOW))).toBe(
        '{"ok":true,"rates":[{"id":"B","baseCurrency":"USD","quoteCurrency":"IDR","rate":"15000.00","asOfUtc":10,"source":null},{"id":"_x","baseCurrency":"IDR","quoteCurrency":"USD","rate":"2","asOfUtc":10,"source":null},{"id":"a","baseCurrency":"USD","quoteCurrency":"IDR","rate":"1","asOfUtc":9,"source":null}]}'
      )
      await backend.exec('DELETE FROM fx_rates')
      await backend.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 101) INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) SELECT printf('r%03d', i), 'USD', 'IDR', '1', i, NULL FROM n"
      )
      expect(
        ((await backend.invoke('fx:listRates', {}, STAFF_WINDOW)).rates as unknown[]).length
      ).toBe(100)
      expect(
        ((await backend.invoke('fx:listRates', { limit: 500 }, STAFF_WINDOW)).rates as unknown[])
          .length
      ).toBe(101)
      expect((await backend.invoke('fx:listRates', { limit: 2.0 }, STAFF_WINDOW)).ok).toBe(true)
      for (const limit of [-1, 1.5, null, '5']) {
        expect(
          await backend.invoke('fx:listRates', { limit }, STAFF_WINDOW),
          String(limit)
        ).toMatchObject({
          code: 'IPC_VALIDATION_FAILED',
        })
      }
    })
  })

  describe('search:global', () => {
    it('searches all ten sources in order with their routes', async () => {
      await insertCustomer(backend, {
        id: 'c1',
        code: 'C9',
        name: 'Zed',
        at: T0,
        email: 'e@x.co',
        phone: '',
      })
      await insertCustomer(backend, { id: 'c2', code: '', name: 'Zed Two', at: T0 })
      await insertSupplier(backend, { id: 's1', code: 'S1', name: 'Zed Supply', at: T0 })
      await insertItem(backend, { id: 'k1', sku: 'ZK', name: 'Zitem', at: T0 })
      await backend.exec("UPDATE items SET uom = '', is_active = 0 WHERE id = 'k1'")
      await insertInvoice(backend, {
        id: 'i1',
        customerId: 'c1',
        number: 'ZI-1',
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      await insertBill(backend, {
        id: 'b1',
        supplierId: 's1',
        number: 'ZB-1',
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      await backend.exec(
        "INSERT INTO sales_quotes (id, customer_id, currency_code, status, created_at, updated_at, document_number) VALUES ('q1', 'c1', 'IDR', 'draft', 1, 1, 'ZQ-1')"
      )
      await insertSalesOrder(backend, {
        id: 'o1',
        customerId: 'c1',
        number: 'ZO-1',
        status: 'draft',
        createdAt: T0,
      })
      await insertPurchaseOrder(backend, {
        id: 'p1',
        supplierId: 's1',
        number: 'ZP-1',
        status: 'draft',
        createdAt: T0,
      })
      await insertCreditNote(backend, {
        id: 'n1',
        customerId: 'c1',
        invoiceId: null,
        number: 'ZC-1',
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      await insertDebitNote(backend, {
        id: 'm1',
        supplierId: 's1',
        billId: null,
        number: 'ZD-1',
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      const res = await backend.invoke('search:global', { query: 'z' }, STAFF_WINDOW)
      expect(JSON.stringify(res)).toBe(
        JSON.stringify({
          ok: true,
          groups: [
            {
              entity: 'customer',
              hits: [
                {
                  entity: 'customer',
                  id: 'c1',
                  title: 'Zed',
                  subtitle: 'C9',
                  status: null,
                  route: 'customerDetail',
                },
                {
                  entity: 'customer',
                  id: 'c2',
                  title: 'Zed Two',
                  subtitle: null,
                  status: null,
                  route: 'customerDetail',
                },
              ],
            },
            {
              entity: 'supplier',
              hits: [
                {
                  entity: 'supplier',
                  id: 's1',
                  title: 'Zed Supply',
                  subtitle: 'S1',
                  status: null,
                  route: 'supplierDetail',
                },
              ],
            },
            {
              entity: 'item',
              hits: [
                {
                  entity: 'item',
                  id: 'k1',
                  title: 'Zitem',
                  subtitle: 'ZK',
                  status: null,
                  route: 'itemDetail',
                },
              ],
            },
            {
              entity: 'invoice',
              hits: [
                {
                  entity: 'invoice',
                  id: 'i1',
                  title: 'ZI-1',
                  subtitle: 'Zed',
                  status: 'draft',
                  route: 'invoiceDetail',
                },
              ],
            },
            {
              entity: 'bill',
              hits: [
                {
                  entity: 'bill',
                  id: 'b1',
                  title: 'ZB-1',
                  subtitle: 'Zed Supply',
                  status: 'draft',
                  route: 'billDetail',
                },
              ],
            },
            {
              entity: 'quote',
              hits: [
                {
                  entity: 'quote',
                  id: 'q1',
                  title: 'ZQ-1',
                  subtitle: 'Zed',
                  status: 'draft',
                  route: 'quoteDetail',
                },
              ],
            },
            {
              entity: 'order',
              hits: [
                {
                  entity: 'order',
                  id: 'o1',
                  title: 'ZO-1',
                  subtitle: 'Zed',
                  status: 'draft',
                  route: 'orderDetail',
                },
              ],
            },
            {
              entity: 'purchase_order',
              hits: [
                {
                  entity: 'purchase_order',
                  id: 'p1',
                  title: 'ZP-1',
                  subtitle: 'Zed Supply',
                  status: 'draft',
                  route: 'poDetail',
                },
              ],
            },
            {
              entity: 'credit_note',
              hits: [
                {
                  entity: 'credit_note',
                  id: 'n1',
                  title: 'ZC-1',
                  subtitle: 'Zed',
                  status: 'draft',
                  route: 'creditNoteDetail',
                },
              ],
            },
            {
              entity: 'debit_note',
              hits: [
                {
                  entity: 'debit_note',
                  id: 'm1',
                  title: 'ZD-1',
                  subtitle: 'Zed Supply',
                  status: 'draft',
                  route: 'debitNoteDetail',
                },
              ],
            },
          ],
        })
      )
    })

    it('escapes backslashes, is case-sensitive outside ASCII, and hides deleted documents but not documents of deleted parties', async () => {
      await insertCustomer(backend, { id: 'c3', code: 'B1', name: 'A\\B', at: T0 })
      await insertCustomer(backend, { id: 'c4', code: 'B2', name: 'AB', at: T0 })
      const bs = await backend.invoke('search:global', { query: 'A\\B' }, STAFF_WINDOW)
      expect(
        (bs.groups as Array<{ hits: Array<{ id: string }> }>)[0]?.hits.map((h) => h.id)
      ).toEqual(['c3'])
      await insertCustomer(backend, { id: 'c5', code: 'E1', name: 'Éclair', at: T0 })
      expect(await backend.invoke('search:global', { query: 'éclair' }, STAFF_WINDOW)).toEqual({
        ok: true,
        groups: [],
      })
      expect(
        (
          (await backend.invoke('search:global', { query: 'Éclair' }, STAFF_WINDOW))
            .groups as unknown[]
        ).length
      ).toBe(1)
      await insertInvoice(backend, {
        id: 'del',
        customerId: 'c4',
        number: 'DEL-1',
        total: '1',
        status: 'draft',
        createdAt: T0,
        deletedAt: 5,
      })
      expect(await backend.invoke('search:global', { query: 'del-1' }, STAFF_WINDOW)).toEqual({
        ok: true,
        groups: [],
      })
      await insertCustomer(backend, { id: 'gone', code: 'G1', name: 'Gone Co', at: T0 })
      await insertInvoice(backend, {
        id: 'i6',
        customerId: 'gone',
        number: 'GONE-1',
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      await backend.exec("UPDATE customers SET deleted_at = 1 WHERE id = 'gone'")
      expect(await backend.invoke('search:global', { query: 'gone' }, STAFF_WINDOW)).toEqual({
        ok: true,
        groups: [
          {
            entity: 'invoice',
            hits: [
              {
                entity: 'invoice',
                id: 'i6',
                title: 'GONE-1',
                subtitle: 'Gone Co',
                status: 'draft',
                route: 'invoiceDetail',
              },
            ],
          },
        ],
      })
    })

    it('orders names by byte value, finds by tax id, and shows 5 per group by default', async () => {
      for (const [id, name] of [
        ['a', 'apple z'],
        ['b', 'Banana z'],
        ['c', 'Zed'],
        ['d', 'Zed Two'],
      ] as const) {
        await insertCustomer(backend, { id, code: id.toUpperCase(), name, at: T0 })
      }
      await backend.exec("UPDATE customers SET tax_id = '01.234.567' WHERE id = 'a'")
      const ordered = await backend.invoke('search:global', { query: ' z' }, STAFF_WINDOW)
      expect(
        (ordered.groups as Array<{ hits: Array<{ title: string }> }>)[0]?.hits.map((h) => h.title)
      ).toEqual(['Banana z', 'Zed', 'Zed Two', 'apple z'])
      const tax = await backend.invoke('search:global', { query: '01.234' }, STAFF_WINDOW)
      expect((tax.groups as Array<{ hits: Array<{ subtitle: string }> }>)[0]?.hits).toEqual([
        {
          entity: 'customer',
          id: 'a',
          title: 'apple z',
          subtitle: 'A',
          status: null,
          route: 'customerDetail',
        },
      ])
      for (let i = 1; i <= 6; i++)
        await insertCustomer(backend, { id: `j${i}`, code: `J${i}`, name: `Jaya ${i}`, at: T0 })
      const five = await backend.invoke('search:global', { query: 'jaya' }, STAFF_WINDOW)
      expect((five.groups as Array<{ hits: unknown[] }>)[0]?.hits.length).toBe(5)
      expect(
        (await backend.invoke('search:global', { query: 'jaya', limit: 25 }, STAFF_WINDOW)).ok
      ).toBe(true)
      expect(
        await backend.invoke('search:global', { query: 'a', limit: null }, STAFF_WINDOW)
      ).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
    })

    it('trims like JavaScript, counts code points, then cuts at 100 UTF-16 units', async () => {
      await insertCustomer(backend, { id: 'z', code: 'Z', name: 'zed', at: T0 })
      const plain = await backend.invoke('search:global', { query: 'zed' }, STAFF_WINDOW)
      expect(await backend.invoke('search:global', { query: '﻿zed' }, STAFF_WINDOW)).toEqual(plain)
      expect(await backend.invoke('search:global', { query: '\u0085zed' }, STAFF_WINDOW)).toEqual({
        ok: true,
        groups: [],
      })
      await insertCustomer(backend, { id: 'c8', code: 'C8', name: `${E.repeat(50)}X`, at: T0 })
      const cut = await backend.invoke('search:global', { query: `${E.repeat(50)}Y` }, STAFF_WINDOW)
      expect(
        (cut.groups as Array<{ hits: Array<{ id: string }> }>)[0]?.hits.map((h) => h.id)
      ).toEqual(['c8'])
      expect(
        await backend.invoke('search:global', { query: 'x'.repeat(100) }, STAFF_WINDOW)
      ).toEqual({ ok: true, groups: [] })
      expect(
        (await backend.invoke('search:global', { query: E.repeat(100) }, STAFF_WINDOW)).ok
      ).toBe(true)
      expect(
        await backend.invoke('search:global', { query: E.repeat(101) }, STAFF_WINDOW)
      ).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
    })
  })

  describe('onboarding:getStatus', () => {
    const profile = async (json: string) => {
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('company.profile', ?, 1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [json]
      )
      return (
        (await backend.invoke('onboarding:getStatus', {}, STAFF_WINDOW)).status as {
          companyProfile: boolean
        }
      ).companyProfile
    }

    it('treats the profile as set only when it is valid and its trimmed name is not empty', async () => {
      const full = (name: string) =>
        JSON.stringify({ name, address: '', phone: '', email: '', npwp: '' })
      expect(await profile('{"name":"PT"}')).toBe(false)
      expect(await profile(full('A'.repeat(201)))).toBe(false)
      expect(await profile(full(` ${'A'.repeat(200)} `))).toBe(true)
      expect(await profile(full(E.repeat(200)))).toBe(true)
      expect(await profile(full('\u0085'))).toBe(true)
      expect(await profile(full('﻿'))).toBe(false)
    })

    it('counts live rows regardless of status, in a fixed key order', async () => {
      await insertCustomer(backend, { id: 'c', code: 'C', name: 'C', at: T0 })
      await insertSupplier(backend, { id: 's', code: 'S', name: 'S', at: T0 })
      await insertSupplier(backend, { id: 's2', code: 'S2', name: 'S2', at: T0 })
      await backend.exec("UPDATE suppliers SET deleted_at = 1 WHERE id = 's2'")
      await insertItem(backend, { id: 'k', sku: 'K', name: 'K', at: T0 })
      await backend.exec("UPDATE items SET is_active = 0 WHERE id = 'k'")
      await insertItem(backend, { id: 'k2', sku: 'K2', name: 'K2', at: T0 })
      await backend.exec("UPDATE items SET deleted_at = 1 WHERE id = 'k2'")
      await insertInvoice(backend, {
        id: 'i',
        customerId: 'c',
        number: 'I',
        total: '1',
        status: 'void',
        postedAt: T0,
        createdAt: T0,
      })
      await insertInvoice(backend, {
        id: 'i2',
        customerId: 'c',
        number: 'I2',
        total: '1',
        status: 'draft',
        createdAt: T0,
        deletedAt: 1,
      })
      await insertPurchaseOrder(backend, {
        id: 'p',
        supplierId: 's',
        number: 'P',
        status: 'cancelled',
        createdAt: T0,
      })
      await insertBill(backend, {
        id: 'b',
        supplierId: 's',
        number: 'B',
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      await backend.exec("UPDATE vendor_bills SET deleted_at = 1 WHERE id = 'b'")
      expect(JSON.stringify(await backend.invoke('onboarding:getStatus', {}, STAFF_WINDOW))).toBe(
        '{"ok":true,"status":{"companyProfile":false,"customers":1,"suppliers":1,"items":1,"purchases":1,"invoices":1,"backups":0,"suppressWelcome":false}}'
      )
    })
  })
})
