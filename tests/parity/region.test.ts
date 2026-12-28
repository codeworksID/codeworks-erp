/**
 * Parity — the region model (design D2, D3, D6 and the region parts of D4):
 * region:get / region:apply, currencies:list / currencies:setActive, and the
 * Indonesia-only behaviour that switches off for another country.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port. The
 * clock is frozen at T0 = 2027-01-15 08:00 UTC, so [YYYY] is 2027.
 *
 * The harness starts with no users, so the boot upgrade (ensureRegion)
 * never runs and every scenario starts unconfigured (ID / IDR, no tax
 * codes). The chart rows the rename touches are inserted with SQL so
 * both backends start from the same accounts (the Rust core seeds the
 * chart lazily).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  insertAccount,
  insertBill,
  insertCreditNote,
  insertCustomer,
  insertDebitNote,
  insertInvoice,
  insertJournal,
  insertPurchaseOrder,
  insertSalesOrder,
  insertSupplier,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Backend, type Envelope, T0 } from './harness'
import {
  applyRegion,
  currencyAnswer,
  currencyCatalogue,
  GB,
  GB_CODES,
  ID,
  ID_CODES,
  JP,
  presetRows,
  regionAnswer,
  regionFootprint,
  regionOf,
  seedName,
  storedRegion,
  taxCodeRows,
  taxSettings,
  UNSET_ANSWER,
  US,
  US_CODES,
  withoutIds,
} from './region-kit'
import { monthRange } from './reports-kit'
import { auditRows, DOC_KEYS, doc, NANOID } from './sales-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const GUEST_WINDOW = 9
const LOCKED = {
  ok: false,
  code: 'REGION_LOCKED',
  message: 'The region cannot change once documents or journal entries exist',
}

function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

/**
 * Seeded accounts the rename reads: two still Indonesian, one already
 * English, one renamed by the business (same code), one custom code.
 */
async function seedAccounts(backend: Backend): Promise<void> {
  await insertAccount(backend, { id: 'a1100', code: '1100', name: 'Kas', type: 'asset' })
  await insertAccount(backend, {
    id: 'a2200',
    code: '2200',
    name: 'PPN Keluaran',
    type: 'liability',
  })
  await insertAccount(backend, { id: 'a4100', code: '4100', name: 'Revenue', type: 'revenue' })
  await insertAccount(backend, { id: 'a1110', code: '1110', name: 'Bank BCA', type: 'asset' })
  await insertAccount(backend, {
    id: 'a6100',
    code: '6100',
    name: 'Beban Kustom',
    type: 'expense',
  })
}

function accountNames(backend: Backend) {
  return backend.sql<{ code: string; name: string }>(
    "SELECT code, name FROM chart_of_accounts WHERE code IN ('1100','1110','2200','4100','6100') ORDER BY code"
  )
}

describe.each(BACKENDS)('region ($name backend)', (backend) => {
  let rootId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  // ── region:get ───────────────────────────────────────────────────────────

  describe('region:get', () => {
    it('answers the Indonesian defaults, unconfigured and unlocked, on a fresh database', async () => {
      expect(await regionOf(backend)).toEqual(UNSET_ANSWER)
      expect(Object.keys(await regionOf(backend))).toEqual(Object.keys(UNSET_ANSWER))
      expect(await call('region:get', {}, STAFF_WINDOW)).toEqual(UNSET_ANSWER)
      expect(await storedRegion(backend)).toBeNull()
    })

    it('needs a session', async () => {
      expect(guard(await call('region:get', {}, GUEST_WINDOW))).toEqual({
        ok: false,
        code: 'UNAUTHENTICATED',
      })
    })
  })

  // ── region:apply: access, shape, rule order ───────────────────────────────

  describe('region:apply refusals', () => {
    it('is admin-only and needs a session; nothing is written', async () => {
      const before = await regionFootprint(backend)
      expect(guard(await call('region:apply', GB, STAFF_WINDOW))).toEqual({
        ok: false,
        code: 'FORBIDDEN',
      })
      expect(guard(await call('region:apply', GB, GUEST_WINDOW))).toEqual({
        ok: false,
        code: 'UNAUTHENTICATED',
      })
      expect(await regionFootprint(backend)).toEqual(before)
      expect(await regionOf(backend)).toEqual(UNSET_ANSWER)
    })

    it('rejects every malformed field and an extra key with IPC_VALIDATION_FAILED; nothing is written', async () => {
      const before = await regionFootprint(backend)
      const { country: _c, ...noCountry } = GB
      const { baseCurrency: _b, ...noCurrency } = GB
      const { timezone: _t, ...noTimezone } = GB
      const { fiscalYearStartMonth: _f, ...noMonth } = GB
      const bad: unknown[] = [
        {},
        null,
        noCountry,
        noCurrency,
        noTimezone,
        noMonth,
        { ...GB, country: 'gb' },
        { ...GB, country: 'GBR' },
        { ...GB, country: 'G' },
        { ...GB, country: 44 },
        { ...GB, baseCurrency: 'gbp' },
        { ...GB, baseCurrency: 'GB' },
        { ...GB, baseCurrency: 'GBPX' },
        { ...GB, baseCurrency: null },
        { ...GB, timezone: '' },
        { ...GB, timezone: 'x'.repeat(65) },
        { ...GB, timezone: 7 },
        { ...GB, fiscalYearStartMonth: 0 },
        { ...GB, fiscalYearStartMonth: 13 },
        { ...GB, fiscalYearStartMonth: 1.5 },
        { ...GB, fiscalYearStartMonth: '4' },
        { ...GB, locale: 'en-GB' },
      ]
      for (const p of bad) {
        expect(guard(await call('region:apply', p)), JSON.stringify(p)).toEqual({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
      }
      expect(await regionFootprint(backend)).toEqual(before)
    })

    it('checks country, then currency, then time zone; nothing is written', async () => {
      const before = await regionFootprint(backend)
      expect(
        await call('region:apply', {
          country: 'XX',
          baseCurrency: 'ZZZ',
          timezone: 'Mars/Olympus',
          fiscalYearStartMonth: 1,
        })
      ).toEqual({ ok: false, code: 'UNKNOWN_COUNTRY', message: 'Unknown country: XX' })
      expect(
        await call('region:apply', { ...GB, baseCurrency: 'ZZZ', timezone: 'Mars/Olympus' })
      ).toEqual({ ok: false, code: 'UNKNOWN_CURRENCY', message: 'Unknown currency: ZZZ' })
      expect(await call('region:apply', { ...GB, timezone: 'Mars/Olympus' })).toEqual({
        ok: false,
        code: 'INVALID_TIMEZONE',
        message: 'Unknown time zone: Mars/Olympus',
      })
      expect(await regionFootprint(backend)).toEqual(before)
    })

    it('accepts every time zone the design lists', async () => {
      for (const timezone of [
        'Europe/London',
        'Asia/Jakarta',
        'America/New_York',
        'Australia/Sydney',
        'Asia/Singapore',
      ]) {
        const res = await call('region:apply', { ...GB, timezone })
        expect(res, timezone).toEqual(regionAnswer({ ...GB, timezone }))
      }
    })
  })

  // ── region:apply: effects ─────────────────────────────────────────────────

  describe('region:apply effects', () => {
    it('GB: stores the region, activates GBP, seeds the VAT preset, renames the chart, audits', async () => {
      await seedAccounts(backend)
      const res = await applyRegion(backend, GB)
      expect(res).toEqual(regionAnswer(GB))
      expect(Object.keys(res)).toEqual(Object.keys(UNSET_ANSWER))
      expect(await regionOf(backend)).toEqual(regionAnswer(GB))
      expect(await call('region:get', {}, STAFF_WINDOW)).toEqual(regionAnswer(GB))

      // Keys in the design's order.
      expect(await storedRegion(backend)).toBe(
        '{"country":"GB","baseCurrency":"GBP","timezone":"Europe/London","fiscalYearStartMonth":4}'
      )

      // GBP row from the catalogue (D1 example: Pound Sterling, £, 2 dp).
      expect(await backend.sql("SELECT * FROM currencies WHERE code = 'GBP'")).toEqual([
        { code: 'GBP', name: 'Pound Sterling', symbol: '£', decimal_places: 2, is_active: 1 },
      ])
      expect(await backend.sql('SELECT code, is_active FROM currencies ORDER BY code')).toEqual([
        { code: 'GBP', is_active: 1 },
        { code: 'IDR', is_active: 1 },
        { code: 'USD', is_active: 1 },
      ])

      const codes = await taxCodeRows(backend)
      expect(withoutIds(codes)).toEqual(presetRows(GB_CODES, T0))
      for (const c of codes) expect(c.id).toMatch(NANOID)
      expect(new Set(codes.map((c) => c.id)).size).toBe(3)
      const vat20 = codes[0]?.id
      expect(await taxSettings(backend)).toEqual({
        'tax.default_purchase_code': vat20,
        'tax.default_sales_code': vat20,
        'tax.rounding': 'half_up',
      })

      // Indonesian seed names become English; anything else is left alone.
      expect(await accountNames(backend)).toEqual([
        { code: '1100', name: seedName('1100', 'en') },
        { code: '1110', name: 'Bank BCA' },
        { code: '2200', name: seedName('2200', 'en') },
        { code: '4100', name: 'Revenue' },
        { code: '6100', name: 'Beban Kustom' },
      ])
      expect(seedName('1100', 'en')).toBe('Cash')
      expect(seedName('2200', 'en')).toBe('Output VAT')

      expect(await auditRows(backend, 'company')).toEqual([
        {
          actor: rootId,
          entity: 'company',
          entityId: 'region',
          action: 'update',
          before: null,
          after: GB,
          ts: T0,
        },
      ])
    })

    it('activates a base currency row that exists but is off', async () => {
      expect(await call('currencies:setActive', { code: 'GBP', isActive: false })).toMatchObject({
        ok: true,
      })
      expect(await backend.sql("SELECT is_active FROM currencies WHERE code = 'GBP'")).toEqual([
        { is_active: 0 },
      ])
      await applyRegion(backend, GB)
      expect(await backend.sql("SELECT * FROM currencies WHERE code = 'GBP'")).toEqual([
        { code: 'GBP', name: 'Pound Sterling', symbol: '£', decimal_places: 2, is_active: 1 },
      ])
    })

    it('re-applying while unlocked replaces the codes; US has no defaults; back to ID restores the Indonesian chart', async () => {
      await seedAccounts(backend)
      await applyRegion(backend, GB)

      await backend.setNow(T0 + 60)
      expect(await applyRegion(backend, US)).toEqual(regionAnswer(US))
      expect(withoutIds(await taxCodeRows(backend))).toEqual(presetRows(US_CODES, T0 + 60))
      // No preset defaults: both keys are deleted, rounding stays half_up.
      expect(await taxSettings(backend)).toEqual({ 'tax.rounding': 'half_up' })
      expect(await storedRegion(backend)).toBe(
        '{"country":"US","baseCurrency":"USD","timezone":"America/New_York","fiscalYearStartMonth":1}'
      )
      // Already English: unchanged.
      expect((await accountNames(backend)).map((a) => a.name)).toEqual([
        'Cash',
        'Bank BCA',
        'Output VAT',
        'Revenue',
        'Beban Kustom',
      ])

      await backend.setNow(T0 + 120)
      expect(await applyRegion(backend, ID)).toEqual(regionAnswer(ID))
      const codes = await taxCodeRows(backend)
      expect(withoutIds(codes)).toEqual(presetRows(ID_CODES, T0 + 120))
      const ppn11 = codes[0]?.id
      expect(await taxSettings(backend)).toEqual({
        'tax.default_purchase_code': ppn11,
        'tax.default_sales_code': ppn11,
        'tax.rounding': 'down',
      })
      // English seed names go back to Indonesian, including 4100.
      expect(await accountNames(backend)).toEqual([
        { code: '1100', name: 'Kas' },
        { code: '1110', name: 'Bank BCA' },
        { code: '2200', name: 'PPN Keluaran' },
        { code: '4100', name: seedName('4100', 'id') },
        { code: '6100', name: 'Beban Kustom' },
      ])
      expect(seedName('4100', 'id')).toBe('Pendapatan')

      expect(await auditRows(backend, 'company')).toEqual([
        {
          actor: rootId,
          entity: 'company',
          entityId: 'region',
          action: 'update',
          before: null,
          after: GB,
          ts: T0,
        },
        {
          actor: rootId,
          entity: 'company',
          entityId: 'region',
          action: 'update',
          before: GB,
          after: US,
          ts: T0 + 60,
        },
        {
          actor: rootId,
          entity: 'company',
          entityId: 'region',
          action: 'update',
          before: US,
          after: ID,
          ts: T0 + 120,
        },
      ])
    })

    it('a country without a preset is Generic: no codes, no defaults, half_up, Tax / Tax ID', async () => {
      await applyRegion(backend, GB)
      const res = await applyRegion(backend, JP)
      expect(res).toEqual({ ...regionAnswer(JP), taxLabel: 'Tax', taxIdLabel: 'Tax ID' })
      expect(await taxCodeRows(backend)).toEqual([])
      expect(await taxSettings(backend)).toEqual({ 'tax.rounding': 'half_up' })
      expect(await backend.sql("SELECT is_active FROM currencies WHERE code = 'JPY'")).toEqual([
        { is_active: 1 },
      ])
    })
  })

  // ── region:apply: lock ────────────────────────────────────────────────────

  describe('region lock', () => {
    const TABLES: Array<[string, (b: Backend) => Promise<void>]> = [
      [
        'journal_entries',
        (b) => insertJournal(b, { id: 'je1', ts: T0, refType: 'manual', refId: 'm1', lines: [] }),
      ],
      [
        'sales_invoices',
        (b) =>
          insertInvoice(b, {
            id: 'i1',
            customerId: 'c1',
            number: null,
            total: '0',
            status: 'draft',
            createdAt: T0,
          }),
      ],
      [
        'vendor_bills',
        (b) =>
          insertBill(b, {
            id: 'b1',
            supplierId: 's1',
            number: null,
            total: '0',
            status: 'draft',
            createdAt: T0,
          }),
      ],
      [
        'sales_quotes',
        (b) =>
          b.exec(
            "INSERT INTO sales_quotes (id, customer_id, currency_code, status, created_at, updated_at) VALUES ('q1', 'c1', 'IDR', 'draft', ?, ?)",
            [T0, T0]
          ),
      ],
      [
        'sales_orders',
        (b) =>
          insertSalesOrder(b, {
            id: 'o1',
            customerId: 'c1',
            number: null,
            status: 'draft',
            createdAt: T0,
          }),
      ],
      [
        'purchase_orders',
        (b) =>
          insertPurchaseOrder(b, {
            id: 'p1',
            supplierId: 's1',
            number: null,
            status: 'draft',
            createdAt: T0,
          }),
      ],
      [
        'sales_credit_notes',
        (b) =>
          insertCreditNote(b, {
            id: 'n1',
            customerId: 'c1',
            invoiceId: null,
            number: null,
            total: '0',
            status: 'draft',
            createdAt: T0,
          }),
      ],
      [
        'purchase_debit_notes',
        (b) =>
          insertDebitNote(b, {
            id: 'd1',
            supplierId: 's1',
            billId: null,
            number: null,
            total: '0',
            status: 'draft',
            createdAt: T0,
          }),
      ],
      [
        'payroll_runs',
        (b) =>
          b.exec(
            "INSERT INTO payroll_runs (id, period, status, created_at, updated_at) VALUES ('r1', '2027-01', 'draft', ?, ?)",
            [T0, T0]
          ),
      ],
    ]

    it.each(TABLES)('one row in %s locks the region; nothing changes', async (_table, insert) => {
      await insertCustomer(backend, { id: 'c1', code: 'C-1', name: 'C', at: T0 })
      await insertSupplier(backend, { id: 's1', code: 'S-1', name: 'S', at: T0 })
      await insert(backend)
      expect(await regionOf(backend)).toEqual({ ...UNSET_ANSWER, locked: true })
      const before = await regionFootprint(backend)
      expect(await call('region:apply', GB)).toEqual(LOCKED)
      // Re-applying today's region is refused too.
      expect(await call('region:apply', ID)).toEqual(LOCKED)
      // The lock is the last rule: shape and catalogue errors come first.
      expect(await call('region:apply', { ...GB, timezone: 'Mars/Olympus' })).toEqual({
        ok: false,
        code: 'INVALID_TIMEZONE',
        message: 'Unknown time zone: Mars/Olympus',
      })
      expect(await regionFootprint(backend)).toEqual(before)
    })

    it('a quote created through the channel locks an applied region', async () => {
      await applyRegion(backend, GB)
      await insertCustomer(backend, { id: 'c1', code: 'C-1', name: 'C', at: T0 })
      expect((await call('sales:createQuote', { customerId: 'c1', currencyCode: 'GBP' })).ok).toBe(
        true
      )
      expect(await regionOf(backend)).toEqual(regionAnswer(GB, true))
      const before = await regionFootprint(backend)
      expect(await call('region:apply', ID)).toEqual(LOCKED)
      expect(await regionFootprint(backend)).toEqual(before)
    })
  })

  // ── base currency ─────────────────────────────────────────────────────────

  describe('base currency after GB', () => {
    it('a customer saved without a currency gets GBP', async () => {
      // Unset region: today's IDR.
      const idr = await call('masters:saveCustomer', { name: 'PT Lama' }, STAFF_WINDOW)
      expect((idr.customer as { defaultCurrency: string }).defaultCurrency).toBe('IDR')
      await applyRegion(backend, GB)
      const res = await call('masters:saveCustomer', { name: 'Acme Ltd' }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        customer: {
          id: expect.stringMatching(NANOID),
          code: 'CUST-002',
          name: 'Acme Ltd',
          email: null,
          phone: null,
          address: null,
          defaultCurrency: 'GBP',
          taxId: null,
          paymentTermsDays: null,
          taxIdType: null,
          taxCountry: null,
          nitku: null,
          ppnCollector: null,
          createdAt: T0,
          updatedAt: T0,
        },
      })
      expect(
        await backend.sql("SELECT default_currency FROM customers WHERE name = 'Acme Ltd'")
      ).toEqual([{ default_currency: 'GBP' }])
    })

    it('reports:ppnSummary reports GBP as the base currency', async () => {
      const feb = monthRange(2027, 2)
      const empty = (baseCurrency: string) => ({
        ok: true,
        report: {
          baseCurrency,
          from: feb.from,
          to: feb.to,
          months: [
            {
              key: '2027-02',
              from: feb.from,
              to: feb.to,
              ppnKeluaran: '0.0000',
              ppnMasukan: '0.0000',
              net: '0.0000',
              status: 'nil',
            },
          ],
          totals: { ppnKeluaran: '0.0000', ppnMasukan: '0.0000', net: '0.0000', status: 'nil' },
          invoices: [],
          creditNotes: [],
          bills: [],
          debitNotes: [],
        },
      })
      expect(await call('reports:ppnSummary', feb)).toEqual(empty('IDR'))
      await applyRegion(backend, GB)
      expect(await call('reports:ppnSummary', feb)).toEqual(empty('GBP'))
    })
  })

  // ── currencies ────────────────────────────────────────────────────────────

  describe('currencies:list', () => {
    it('lists the active currencies by default and the whole catalogue on request', async () => {
      expect(await call('currencies:list', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        currencies: [currencyAnswer('IDR', true), currencyAnswer('USD', true)],
      })
      expect(await call('currencies:list', { includeInactive: false }, STAFF_WINDOW)).toEqual(
        await call('currencies:list', {}, STAFF_WINDOW)
      )

      const all = await call('currencies:list', { includeInactive: true }, STAFF_WINDOW)
      const list = all.currencies as Array<ReturnType<typeof currencyAnswer>>
      expect(all).toEqual({
        ok: true,
        currencies: currencyCatalogue()
          .slice()
          .sort((a, b) => (a.code < b.code ? -1 : 1))
          .map((c) => currencyAnswer(c.code, c.code === 'IDR' || c.code === 'USD')),
      })
      const codes = list.map((c) => c.code)
      expect(codes).toEqual([...codes].sort())
      expect(new Set(codes).size).toBe(codes.length)
      const pick = (code: string) => list.find((c) => c.code === code)
      expect(pick('GBP')).toEqual({
        code: 'GBP',
        name: 'Pound Sterling',
        symbol: '£',
        decimalPlaces: 2,
        isActive: false,
      })
      expect(pick('JPY')).toMatchObject({ decimalPlaces: 0, isActive: false })
      expect(pick('KWD')).toMatchObject({ decimalPlaces: 3, isActive: false })
      expect(pick('IDR')).toMatchObject({ symbol: 'Rp', decimalPlaces: 0, isActive: true })
      expect(pick('USD')).toMatchObject({ symbol: '$', decimalPlaces: 2, isActive: true })
    })

    it('needs a session and rejects a malformed request', async () => {
      expect(guard(await call('currencies:list', {}, GUEST_WINDOW))).toEqual({
        ok: false,
        code: 'UNAUTHENTICATED',
      })
      for (const p of [{ includeInactive: 'yes' }, { includeInactive: 1 }, { extra: true }]) {
        expect(guard(await call('currencies:list', p)), JSON.stringify(p)).toEqual({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
      }
    })
  })

  describe('currencies:setActive', () => {
    it('is admin-only, validates strictly, and writes nothing when refused', async () => {
      const before = await regionFootprint(backend)
      expect(
        guard(await call('currencies:setActive', { code: 'JPY', isActive: true }, STAFF_WINDOW))
      ).toEqual({ ok: false, code: 'FORBIDDEN' })
      expect(
        guard(await call('currencies:setActive', { code: 'JPY', isActive: true }, GUEST_WINDOW))
      ).toEqual({ ok: false, code: 'UNAUTHENTICATED' })
      for (const p of [
        {},
        { code: 'JPY' },
        { isActive: true },
        { code: 'jpy', isActive: true },
        { code: 'JP', isActive: true },
        { code: 'JPYY', isActive: true },
        { code: 'JPY', isActive: 'yes' },
        { code: 'JPY', isActive: 1 },
        { code: 'JPY', isActive: true, name: 'Yen' },
      ]) {
        expect(guard(await call('currencies:setActive', p)), JSON.stringify(p)).toEqual({
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
      }
      expect(await call('currencies:setActive', { code: 'ZZZ', isActive: true })).toEqual({
        ok: false,
        code: 'UNKNOWN_CURRENCY',
        message: 'Unknown currency: ZZZ',
      })
      // IDR is the base currency while the region is unset.
      expect(await call('currencies:setActive', { code: 'IDR', isActive: false })).toEqual({
        ok: false,
        code: 'BASE_CURRENCY_REQUIRED',
        message: 'The base currency must stay active',
      })
      expect(await regionFootprint(backend)).toEqual(before)
    })

    it('turns JPY on (inserting its row) and off again, auditing both', async () => {
      const jpy = currencyAnswer('JPY', true)
      expect(await call('currencies:setActive', { code: 'JPY', isActive: true })).toEqual({
        ok: true,
        currency: jpy,
      })
      expect(jpy.decimalPlaces).toBe(0)
      expect(await backend.sql("SELECT * FROM currencies WHERE code = 'JPY'")).toEqual([
        { code: 'JPY', name: jpy.name, symbol: jpy.symbol, decimal_places: 0, is_active: 1 },
      ])
      expect(await call('currencies:list', {})).toEqual({
        ok: true,
        currencies: [currencyAnswer('IDR', true), jpy, currencyAnswer('USD', true)],
      })

      await backend.setNow(T0 + 10)
      expect(await call('currencies:setActive', { code: 'JPY', isActive: false })).toEqual({
        ok: true,
        currency: { ...jpy, isActive: false },
      })
      expect(await backend.sql("SELECT is_active FROM currencies WHERE code = 'JPY'")).toEqual([
        { is_active: 0 },
      ])
      expect(await call('currencies:list', {})).toEqual({
        ok: true,
        currencies: [currencyAnswer('IDR', true), currencyAnswer('USD', true)],
      })
      expect(await auditRows(backend, 'currencies')).toEqual([
        {
          actor: rootId,
          entity: 'currencies',
          entityId: 'JPY',
          action: 'update',
          before: { isActive: false },
          after: { isActive: true },
          ts: T0,
        },
        {
          actor: rootId,
          entity: 'currencies',
          entityId: 'JPY',
          action: 'update',
          before: { isActive: true },
          after: { isActive: false },
          ts: T0 + 10,
        },
      ])
    })

    it('after GB the base currency is GBP: GBP must stay on, IDR may go off', async () => {
      await applyRegion(backend, GB)
      expect(await call('currencies:setActive', { code: 'GBP', isActive: false })).toEqual({
        ok: false,
        code: 'BASE_CURRENCY_REQUIRED',
        message: 'The base currency must stay active',
      })
      expect(await call('currencies:setActive', { code: 'IDR', isActive: false })).toEqual({
        ok: true,
        currency: currencyAnswer('IDR', false),
      })
      expect(await call('currencies:list', {})).toEqual({
        ok: true,
        currencies: [currencyAnswer('GBP', true), currencyAnswer('USD', true)],
      })
    })
  })

  // ── Indonesia-only behaviour ──────────────────────────────────────────────

  describe('Indonesia-only features after GB', () => {
    it('reports:exportEfaktur is not available (after validation, before every other check)', async () => {
      const jan = monthRange(2027, 1)
      // Unset region: today's first check (no seller NPWP).
      expect(await call('reports:exportEfaktur', jan)).toEqual({
        ok: false,
        code: 'EFAKTUR_NO_SELLER_NPWP',
        message: 'company profile needs the 16-digit NPWP used for Coretax',
      })
      await applyRegion(backend, GB)
      const notAvailable = {
        ok: false,
        code: 'EFAKTUR_NOT_AVAILABLE',
        message: 'e-Faktur export is only available for companies in Indonesia',
      }
      expect(await call('reports:exportEfaktur', jan)).toEqual(notAvailable)
      expect(await call('reports:exportEfaktur', { from: 0, to: 0 })).toEqual(notAvailable)
      expect(guard(await call('reports:exportEfaktur', { from: 'x', to: 0 }))).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
      expect(await auditRows(backend, 'efaktur_export')).toEqual([])
    })

    it('payroll:calculateThr is not available; the country is checked before the run lookup', async () => {
      // Unset region: today's lookup error.
      expect(await call('payroll:calculateThr', { runId: 'run-x' })).toEqual({
        ok: false,
        code: 'PAYROLL_NOT_FOUND',
        message: 'payroll_run_not_found: run-x',
      })
      await applyRegion(backend, GB)
      const notAvailable = {
        ok: false,
        code: 'THR_NOT_AVAILABLE',
        message: 'THR applies only to companies in Indonesia',
      }
      expect(await call('payroll:calculateThr', { runId: 'run-x' })).toEqual(notAvailable)
      await backend.exec(
        "INSERT INTO payroll_runs (id, period, status, created_at, updated_at) VALUES ('r1', '2027-01', 'draft', ?, ?)",
        [T0, T0]
      )
      const before = await backend.sql('SELECT * FROM payroll_runs')
      expect(await call('payroll:calculateThr', { runId: 'r1' })).toEqual(notAvailable)
      expect(await backend.sql('SELECT * FROM payroll_runs')).toEqual(before)
      // Validation still comes first.
      expect(guard(await call('payroll:calculateThr', { runId: '' }))).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    })

    it('company profile: taxId is ignored for Indonesia and stored (after email) elsewhere; NPWP / NITKU are dropped', async () => {
      const EMPTY = {
        name: '',
        address: '',
        phone: '',
        email: '',
        npwp: '',
        nitku: '',
        logoDataUrl: null,
      }
      // Unset region: no taxId key, a given taxId is not stored.
      const idRes = await call('company:update', {
        name: 'PT Kita',
        address: '',
        phone: '',
        email: '',
        npwp: '0123456789012345',
        taxId: 'X-1',
      })
      const idProfile = { ...EMPTY, name: 'PT Kita', npwp: '0123456789012345' }
      expect(idRes).toEqual({ ok: true, profile: idProfile })
      expect(Object.keys(idRes.profile as object)).toEqual(Object.keys(EMPTY))
      const stored = await backend.sql<{ value: string }>(
        "SELECT value FROM settings WHERE key = 'company.profile'"
      )
      expect(JSON.parse(stored[0]?.value ?? 'null')).toEqual(idProfile)

      await applyRegion(backend, GB)
      const get = await call('company:get', {}, STAFF_WINDOW)
      expect(get).toEqual({ ok: true, profile: { ...idProfile, taxId: '' } })
      const KEYS = ['name', 'address', 'phone', 'email', 'taxId', 'npwp', 'nitku', 'logoDataUrl']
      expect(Object.keys(get.profile as object)).toEqual(KEYS)

      const res = await call('company:update', {
        name: 'Acme Ltd',
        address: '1 High St',
        phone: '',
        email: '',
        npwp: '0123456789012345',
        nitku: '000001',
        taxId: '  GB123456789  ',
      })
      const gbProfile = {
        name: 'Acme Ltd',
        address: '1 High St',
        phone: '',
        email: '',
        taxId: 'GB123456789',
        npwp: '',
        nitku: '',
        logoDataUrl: null,
      }
      expect(res).toEqual({ ok: true, profile: gbProfile })
      expect(Object.keys(res.profile as object)).toEqual(KEYS)
      expect(await call('company:get', {}, STAFF_WINDOW)).toEqual({ ok: true, profile: gbProfile })
      const row = await backend.sql<{ value: string }>(
        "SELECT value FROM settings WHERE key = 'company.profile'"
      )
      expect(JSON.parse(row[0]?.value ?? 'null')).toEqual(gbProfile)

      // taxId: at most 40 characters after trimming.
      expect(
        guard(
          await call('company:update', {
            name: 'Acme Ltd',
            address: '',
            phone: '',
            email: '',
            npwp: '',
            taxId: 'T'.repeat(41),
          })
        )
      ).toEqual({ ok: false, code: 'IPC_VALIDATION_FAILED' })
      expect(
        (
          await call('company:update', {
            name: 'Acme Ltd',
            address: '',
            phone: '',
            email: '',
            npwp: '',
            taxId: 'T'.repeat(40),
          })
        ).profile
      ).toMatchObject({ taxId: 'T'.repeat(40) })

      // Back to Indonesia: the key disappears again.
      await applyRegion(backend, ID)
      const back = await call('company:get', {}, STAFF_WINDOW)
      expect(Object.keys(back.profile as object)).toEqual(Object.keys(EMPTY))
    })
  })

  // ── sequence defaults ─────────────────────────────────────────────────────

  describe('sequence defaults after GB', () => {
    it('keeps the CDW/ numbers of a company that already used the old default', async () => {
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('sequence.config.sales_invoice', ?, 0)",
        [
          JSON.stringify({
            pattern: 'CDW/INV-[0-999]/[YYYY]',
            nextNumber: 5,
            resetPolicy: 'yearly',
            lastResetKey: '2027',
          }),
        ]
      )
      const res = await call('sequences:peek', { type: 'sales_invoice' }, STAFF_WINDOW)
      expect(res.code).toBe('CDW/INV-005/2027')
    })

    it('uses DO- / GRN- outside Indonesia; a saved pattern still wins', async () => {
      const peek = async (type: string) =>
        (await call('sequences:peek', { type }, STAFF_WINDOW)).code
      // Unset region: today's defaults.
      expect(await peek('sales_quote')).toBe('SQ-001/2027')
      expect(await peek('delivery_order')).toBe('SJ-001/2027')

      await applyRegion(backend, GB)
      expect(await peek('sales_quote')).toBe('SQ-001/2027')
      expect(await peek('sales_invoice')).toBe('INV-001/2027')
      expect(await peek('journal_entry')).toBe('JV-001/2027')
      expect(await peek('delivery_order')).toBe('DO-001/2027')
      expect(await peek('goods_receipt')).toBe('GRN-001/2027')
      expect(await peek('customer')).toBe('CUST-001')

      const list = (await call('sequences:list', {}, STAFF_WINDOW)).sequences as Array<{
        type: string
      }>
      expect(list.find((s) => s.type === 'delivery_order')).toEqual({
        type: 'delivery_order',
        pattern: 'DO-[0-999]/[YYYY]',
        nextNumber: 1,
        resetPolicy: 'yearly',
        preview: 'DO-001/2027',
      })
      expect(list.find((s) => s.type === 'goods_receipt')).toEqual({
        type: 'goods_receipt',
        pattern: 'GRN-[0-999]/[YYYY]',
        nextNumber: 1,
        resetPolicy: 'yearly',
        preview: 'GRN-001/2027',
      })
      expect(list.find((s) => s.type === 'sales_quote')).toEqual({
        type: 'sales_quote',
        pattern: 'SQ-[0-999]/[YYYY]',
        nextNumber: 1,
        resetPolicy: 'yearly',
        preview: 'SQ-001/2027',
      })

      // The first GBP quote takes SQ-001/2027.
      await insertCustomer(backend, { id: 'c1', code: 'C-1', name: 'Acme Ltd', at: T0 })
      const res = await call('sales:createQuote', { customerId: 'c1', currencyCode: 'GBP' })
      const quote = res.quote as { id: string }
      expect(res).toEqual({
        ok: true,
        quote: doc({
          id: quote.id,
          documentNumber: 'SQ-001/2027',
          customerId: 'c1',
          customerName: 'Acme Ltd',
          currencyCode: 'GBP',
          subtotal: '0.0000',
          taxAmount: '0.0000',
          total: '0.0000',
        }),
      })
      expect(Object.keys(quote)).toEqual(DOC_KEYS)

      // A saved pattern wins over the country default.
      expect(
        await call('sequences:update', {
          type: 'delivery_order',
          pattern: 'SJ-[0-999]/[YYYY]',
          nextNumber: 7,
          resetPolicy: 'yearly',
        })
      ).toEqual({ ok: true })
      expect(await peek('delivery_order')).toBe('SJ-007/2027')
    })
  })
})
