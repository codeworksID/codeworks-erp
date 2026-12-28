/**
 * Parity — tax presets and tax codes (taxes:*), and tax codes / prices
 * that include tax on documents (plan global-ready, design D4 / D5).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - taxes:presets: the 16 presets in order, every code name and rate;
 *   - taxes:list / taxes:save / taxes:setDefaults: access, shape errors,
 *     business refusals with exact messages, writes and audit rows;
 *   - documents: a code sets the line rate and posts to its own account,
 *     one journal line per tax account ordered by code; prices that include
 *     tax (IDR rounds down, GBP half-up to 2 dp, JPY half-up to 0 dp);
 *     unusable codes are refused with the module's envelope; a legacy
 *     document answers and posts exactly as before;
 *   - widened rate enums (pos.tax_rate, projects taxRate);
 *   - purchaseRequests:order uses the default purchase code.
 *
 * The clock is frozen at T0 (2027-01-15T08:00:00Z), so ID-region document
 * numbers end in /2027 and invoices of customer A fall due at T0 + 30 days.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  insertSupplierRow,
  ledger,
  snapshot as purchasingSnapshot,
  SUP,
  SUP_B,
  SUPPLIERS,
} from './purchasing-kit'
import {
  auditRows,
  CUST_A,
  count,
  gl,
  INVOICE_KEYS,
  type InvoiceShape,
  ITEM_A,
  ITEM_SVC,
  inv,
  STD_LINES,
  snapshot as salesSnapshot,
  seedSales,
} from './sales-kit'
import {
  applyRegion,
  documentJournal,
  GB_REGION,
  insertAfter,
  keysWith,
  saveTaxCode,
  TAX_CODE_KEYS,
  type TaxCode,
  taxCodeId,
  taxCodeInput,
  taxCodeRows,
  taxSettings,
  US_REGION,
} from './taxes-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const GUEST_WINDOW = 3

const INVOICE_LINE_KEYS = [
  'id',
  'salesInvoiceId',
  'itemId',
  'qty',
  'unitPrice',
  'lineTotal',
  'taxRate',
  'currencyCode',
  'fxRateLockedAt',
]

const BILL_LINE_KEYS = [
  'id',
  'vendorBillId',
  'itemId',
  'qty',
  'unitCost',
  'lineTotal',
  'taxRate',
  'currencyCode',
  'fxRateLockedAt',
]

// ── D4 preset table ────────────────────────────────────────────────────────

type PresetRow = [
  country: string,
  name: string,
  taxLabel: string,
  taxIdLabel: string,
  rounding: 'half_up' | 'down',
  codes: Array<[code: string, rate: string]>,
  defaultCode: string | null,
]

const PRESET_TABLE: PresetRow[] = [
  [
    'ID',
    'Indonesia',
    'PPN',
    'NPWP',
    'down',
    [
      ['PPN11', '11'],
      ['PPN12', '12'],
      ['PPN0', '0'],
    ],
    'PPN11',
  ],
  [
    'SG',
    'Singapore',
    'GST',
    'GST Reg. No.',
    'half_up',
    [
      ['GST9', '9'],
      ['GST0', '0'],
    ],
    'GST9',
  ],
  [
    'MY',
    'Malaysia',
    'SST',
    'SST No.',
    'half_up',
    [
      ['SST10', '10'],
      ['SST5', '5'],
      ['SVC8', '8'],
      ['SVC6', '6'],
      ['SST0', '0'],
    ],
    'SST10',
  ],
  [
    'PH',
    'Philippines',
    'VAT',
    'TIN',
    'half_up',
    [
      ['VAT12', '12'],
      ['VAT0', '0'],
    ],
    'VAT12',
  ],
  [
    'TH',
    'Thailand',
    'VAT',
    'Tax ID',
    'half_up',
    [
      ['VAT7', '7'],
      ['VAT0', '0'],
    ],
    'VAT7',
  ],
  [
    'VN',
    'Vietnam',
    'VAT',
    'Tax code',
    'half_up',
    [
      ['VAT10', '10'],
      ['VAT5', '5'],
      ['VAT0', '0'],
    ],
    'VAT10',
  ],
  [
    'AU',
    'Australia',
    'GST',
    'ABN',
    'half_up',
    [
      ['GST10', '10'],
      ['GSTFREE', '0'],
    ],
    'GST10',
  ],
  [
    'NZ',
    'New Zealand',
    'GST',
    'GST No.',
    'half_up',
    [
      ['GST15', '15'],
      ['GST0', '0'],
    ],
    'GST15',
  ],
  [
    'IN',
    'India',
    'GST',
    'GSTIN',
    'half_up',
    [
      ['GST5', '5'],
      ['GST18', '18'],
      ['GST40', '40'],
      ['GST0', '0'],
    ],
    'GST18',
  ],
  [
    'GB',
    'United Kingdom',
    'VAT',
    'VAT No.',
    'half_up',
    [
      ['VAT20', '20'],
      ['VAT5', '5'],
      ['VAT0', '0'],
    ],
    'VAT20',
  ],
  [
    'IE',
    'Ireland',
    'VAT',
    'VAT No.',
    'half_up',
    [
      ['VAT23', '23'],
      ['VAT135', '13.5'],
      ['VAT9', '9'],
      ['VAT0', '0'],
    ],
    'VAT23',
  ],
  [
    'DE',
    'Germany',
    'USt',
    'USt-IdNr.',
    'half_up',
    [
      ['UST19', '19'],
      ['UST7', '7'],
      ['UST0', '0'],
    ],
    'UST19',
  ],
  [
    'FR',
    'France',
    'TVA',
    'N° TVA',
    'half_up',
    [
      ['TVA20', '20'],
      ['TVA10', '10'],
      ['TVA55', '5.5'],
      ['TVA21', '2.1'],
      ['TVA0', '0'],
    ],
    'TVA20',
  ],
  [
    'NL',
    'Netherlands',
    'BTW',
    'BTW-id',
    'half_up',
    [
      ['BTW21', '21'],
      ['BTW9', '9'],
      ['BTW0', '0'],
    ],
    'BTW21',
  ],
  ['US', 'United States', 'Sales tax', 'EIN', 'half_up', [['NOTAX', '0']], null],
  [
    'CA',
    'Canada',
    'GST/HST',
    'BN',
    'half_up',
    [
      ['GST5', '5'],
      ['HST13', '13'],
      ['HST14', '14'],
      ['HST15', '15'],
      ['ZERO', '0'],
    ],
    'GST5',
  ],
]

/**
 * Names that do not follow `<taxLabel> <rate>%`. Canada's label is
 * `GST/HST`, so its codes are named after the tax they carry: GST5 is
 * `GST 5%`, the HST codes `HST <rate>%`.
 */
const SPECIAL_NAMES: Record<string, string> = {
  GSTFREE: 'GST-free',
  NOTAX: 'No tax',
  ZERO: 'Zero-rated',
  SVC8: 'Service tax 8%',
  SVC6: 'Service tax 6%',
  HST13: 'HST 13%',
  HST14: 'HST 14%',
  HST15: 'HST 15%',
  GST5: 'GST 5%',
}

const ID_WITHHOLDING = [
  {
    code: 'PPH23',
    name: 'PPh 23 2%',
    rate: '2',
    kind: 'sales',
    isWithholding: true,
    outputAccountCode: null,
    inputAccountCode: '1420',
  },
  {
    code: 'PPH42',
    name: 'PPh 4(2)',
    rate: '0',
    kind: 'sales',
    isWithholding: true,
    outputAccountCode: null,
    inputAccountCode: '5810',
  },
]

function expectedPresets() {
  return PRESET_TABLE.map(([country, name, taxLabel, taxIdLabel, rounding, codes, dflt]) => ({
    country,
    name,
    taxLabel,
    taxIdLabel,
    ratesAsOf: '2026-01-01',
    rounding,
    defaultSales: dflt,
    defaultPurchase: dflt,
    codes: [
      ...codes.map(([code, rate]) => ({
        code,
        name: SPECIAL_NAMES[code] ?? `${taxLabel} ${rate}%`,
        rate,
        kind: 'both',
        isWithholding: false,
        outputAccountCode: '2200',
        inputAccountCode: '1400',
      })),
      ...(country === 'ID' ? ID_WITHHOLDING : []),
    ],
  }))
}

describe.each(BACKENDS)('taxes ($name backend)', (backend) => {
  let rootId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId } = await signInBoth(backend))
    await seedSales(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function ok(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    const res = await call(channel, payload, sender)
    if (res.ok !== true) throw new Error(`${channel} failed: ${JSON.stringify(res)}`)
    return res
  }

  /** Everything a refused taxes:* call must leave alone. */
  async function taxState() {
    return {
      codes: await taxCodeRows(backend),
      settings: await backend.sql('SELECT key, value FROM settings ORDER BY key'),
      audit: await count(backend, 'audit_log'),
    }
  }

  async function expectInvalid(channel: string, payloads: unknown[]) {
    const before = await taxState()
    for (const p of payloads) {
      const res = await call(channel, p)
      expect(
        { ok: res.ok, code: res.code },
        `${channel} ${JSON.stringify(p)}`.slice(0, 300)
      ).toEqual({ ok: false, code: 'IPC_VALIDATION_FAILED' })
    }
    expect(await taxState()).toEqual(before)
  }

  async function expectRefused(channel: string, payload: unknown, code: string, message: string) {
    const before = await taxState()
    expect(await call(channel, payload)).toEqual({ ok: false, code, message })
    expect(await taxState()).toEqual(before)
  }

  async function lineIds(table: string, column: string, id: string): Promise<string[]> {
    const rows = await backend.sql<{ id: string }>(
      `SELECT id FROM ${table} WHERE ${column} = ? ORDER BY rowid`,
      [id]
    )
    return rows.map((r) => r.id)
  }

  /** Three codes used by the document tests (no region set: ID, IDR, round down). */
  async function documentCodes() {
    const out10 = await saveTaxCode(backend, {
      code: 'OUT10',
      name: 'Output 10%',
      rate: '10',
      kind: 'sales',
      outputAccountCode: '2200',
      inputAccountCode: null,
    })
    const out5 = await saveTaxCode(backend, {
      code: 'OUT5',
      name: 'Output 5%',
      rate: '5',
      kind: 'both',
      outputAccountCode: '2310',
      inputAccountCode: '1400',
    })
    const in8 = await saveTaxCode(backend, {
      code: 'IN8',
      name: 'Input 8%',
      rate: '8',
      kind: 'purchase',
      outputAccountCode: null,
      inputAccountCode: '1420',
    })
    return { out10, out5, in8 }
  }

  /** Codes no document may use: inactive, withholding (and the kind-specific one). */
  async function unusableCodes() {
    const inactive = await saveTaxCode(backend, { code: 'OFF7', rate: '7', isActive: false })
    const withholding = await saveTaxCode(backend, {
      code: 'WHT2',
      name: 'Withholding 2%',
      rate: '2',
      kind: 'sales',
      isWithholding: true,
      outputAccountCode: null,
      inputAccountCode: '1420',
    })
    return { inactive, withholding }
  }

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    it('needs a session for every taxes channel and the admin role to change codes or defaults', async () => {
      const payloads: Record<string, unknown> = {
        'taxes:presets': {},
        'taxes:list': {},
        'taxes:save': taxCodeInput(),
        'taxes:setDefaults': { salesCodeId: null, purchaseCodeId: null },
      }
      for (const [channel, payload] of Object.entries(payloads)) {
        expect(await call(channel, payload, GUEST_WINDOW), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
          reason: 'UNAUTHENTICATED',
          message: `Sign in required for "${channel}"`,
        })
      }
      for (const channel of ['taxes:save', 'taxes:setDefaults']) {
        expect(await call(channel, payloads[channel], STAFF_WINDOW), channel).toEqual({
          ok: false,
          code: 'FORBIDDEN',
          reason: 'FORBIDDEN',
          message: `Administrator role required for "${channel}"`,
        })
      }
      expect((await call('taxes:presets', {}, STAFF_WINDOW)).ok).toBe(true)
      expect(await call('taxes:list', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        taxCodes: [],
        defaults: { salesCodeId: null, purchaseCodeId: null },
      })
      expect(await taxCodeRows(backend)).toEqual([])
      expect(await taxSettings(backend)).toEqual([])
    })
  })

  // ── taxes:presets ────────────────────────────────────────────────────────

  describe('taxes:presets', () => {
    it('returns the 16 presets of D4 in order with every code', async () => {
      const res = await call('taxes:presets', {}, STAFF_WINDOW)
      expect(Object.keys(res)).toEqual(['ok', 'presets'])
      const presets = res.presets as Array<Record<string, unknown>>
      expect(presets.map((p) => p.country)).toEqual([
        'ID',
        'SG',
        'MY',
        'PH',
        'TH',
        'VN',
        'AU',
        'NZ',
        'IN',
        'GB',
        'IE',
        'DE',
        'FR',
        'NL',
        'US',
        'CA',
      ])
      expect(res).toEqual({ ok: true, presets: expectedPresets() })
      expect(Object.keys(presets[0] as object)).toEqual([
        'country',
        'name',
        'taxLabel',
        'taxIdLabel',
        'ratesAsOf',
        'rounding',
        'defaultSales',
        'defaultPurchase',
        'codes',
      ])
      const firstCode = (presets[0] as { codes: object[] }).codes[0] as object
      expect(Object.keys(firstCode)).toEqual([
        'code',
        'name',
        'rate',
        'kind',
        'isWithholding',
        'outputAccountCode',
        'inputAccountCode',
      ])
    })

    it('spells out Indonesia, the United Kingdom, the United States and Canada', async () => {
      const presets = (await ok('taxes:presets', {})).presets as Array<{ country: string }>
      const byCountry = (c: string) => presets.find((p) => p.country === c)
      const std = (code: string, name: string, rate: string) => ({
        code,
        name,
        rate,
        kind: 'both',
        isWithholding: false,
        outputAccountCode: '2200',
        inputAccountCode: '1400',
      })
      const head = { ratesAsOf: '2026-01-01' }
      expect(byCountry('ID')).toEqual({
        country: 'ID',
        name: 'Indonesia',
        taxLabel: 'PPN',
        taxIdLabel: 'NPWP',
        ...head,
        rounding: 'down',
        defaultSales: 'PPN11',
        defaultPurchase: 'PPN11',
        codes: [
          std('PPN11', 'PPN 11%', '11'),
          std('PPN12', 'PPN 12%', '12'),
          std('PPN0', 'PPN 0%', '0'),
          {
            code: 'PPH23',
            name: 'PPh 23 2%',
            rate: '2',
            kind: 'sales',
            isWithholding: true,
            outputAccountCode: null,
            inputAccountCode: '1420',
          },
          {
            code: 'PPH42',
            name: 'PPh 4(2)',
            rate: '0',
            kind: 'sales',
            isWithholding: true,
            outputAccountCode: null,
            inputAccountCode: '5810',
          },
        ],
      })
      expect(byCountry('GB')).toEqual({
        country: 'GB',
        name: 'United Kingdom',
        taxLabel: 'VAT',
        taxIdLabel: 'VAT No.',
        ...head,
        rounding: 'half_up',
        defaultSales: 'VAT20',
        defaultPurchase: 'VAT20',
        codes: [
          std('VAT20', 'VAT 20%', '20'),
          std('VAT5', 'VAT 5%', '5'),
          std('VAT0', 'VAT 0%', '0'),
        ],
      })
      expect(byCountry('US')).toEqual({
        country: 'US',
        name: 'United States',
        taxLabel: 'Sales tax',
        taxIdLabel: 'EIN',
        ...head,
        rounding: 'half_up',
        defaultSales: null,
        defaultPurchase: null,
        codes: [std('NOTAX', 'No tax', '0')],
      })
      expect(byCountry('CA')).toEqual({
        country: 'CA',
        name: 'Canada',
        taxLabel: 'GST/HST',
        taxIdLabel: 'BN',
        ...head,
        rounding: 'half_up',
        defaultSales: 'GST5',
        defaultPurchase: 'GST5',
        codes: [
          std('GST5', 'GST 5%', '5'),
          std('HST13', 'HST 13%', '13'),
          std('HST14', 'HST 14%', '14'),
          std('HST15', 'HST 15%', '15'),
          std('ZERO', 'Zero-rated', '0'),
        ],
      })
    })

    it('rejects a payload that is not an object', async () => {
      await expectInvalid('taxes:presets', [null, 'x', 5])
    })
  })

  // ── taxes:list ───────────────────────────────────────────────────────────

  describe('taxes:list', () => {
    it('is empty with null defaults on a fresh backend', async () => {
      const res = await call('taxes:list', {})
      expect(res).toEqual({
        ok: true,
        taxCodes: [],
        defaults: { salesCodeId: null, purchaseCodeId: null },
      })
      expect(Object.keys(res)).toEqual(['ok', 'taxCodes', 'defaults'])
      expect(await call('taxes:list', { includeInactive: true })).toEqual(res)
    })

    it('orders by code and hides inactive codes unless asked', async () => {
      const b = await saveTaxCode(backend, { code: 'B5', name: 'B', rate: '5' })
      const off = await saveTaxCode(backend, { code: 'A0', name: 'A', rate: '0', isActive: false })
      const c = await saveTaxCode(backend, { code: 'C12', name: 'C', rate: '12' })
      expect(await call('taxes:list', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        taxCodes: [b, c],
        defaults: { salesCodeId: null, purchaseCodeId: null },
      })
      expect(await call('taxes:list', { includeInactive: false })).toEqual({
        ok: true,
        taxCodes: [b, c],
        defaults: { salesCodeId: null, purchaseCodeId: null },
      })
      const all = await call('taxes:list', { includeInactive: true })
      expect(all).toEqual({
        ok: true,
        taxCodes: [off, b, c],
        defaults: { salesCodeId: null, purchaseCodeId: null },
      })
      expect(Object.keys((all.taxCodes as object[])[0] as object)).toEqual(TAX_CODE_KEYS)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('taxes:list', [null, { includeInactive: 'yes' }, { includeInactive: 1 }])
    })
  })

  // ── taxes:save ───────────────────────────────────────────────────────────

  describe('taxes:save', () => {
    it('creates a code, stores it and audits the creation', async () => {
      await backend.setNow(T0 + 10)
      const res = await call(
        'taxes:save',
        taxCodeInput({
          code: 'VAT.STD-1_A',
          name: '  Standard 13.5%  ',
          rate: '13.5',
          kind: 'sales',
          outputAccountCode: '2310',
          inputAccountCode: null,
        })
      )
      const taxCode = res.taxCode as TaxCode
      expect(taxCode.id).toMatch(/^[A-Za-z0-9_-]{21}$/)
      // The name is trimmed before it is stored.
      const expected: TaxCode = {
        id: taxCode.id,
        code: 'VAT.STD-1_A',
        name: 'Standard 13.5%',
        rate: '13.5',
        kind: 'sales',
        isWithholding: false,
        outputAccountCode: '2310',
        inputAccountCode: null,
        isActive: true,
      }
      expect(res).toEqual({ ok: true, taxCode: expected })
      expect(Object.keys(res)).toEqual(['ok', 'taxCode'])
      expect(Object.keys(taxCode)).toEqual(TAX_CODE_KEYS)
      expect(await taxCodeRows(backend)).toEqual([
        {
          id: taxCode.id,
          code: 'VAT.STD-1_A',
          name: 'Standard 13.5%',
          rate: '13.5',
          kind: 'sales',
          is_withholding: 0,
          output_account_code: '2310',
          input_account_code: null,
          is_active: 1,
          created_at: T0 + 10,
          updated_at: T0 + 10,
        },
      ])
      expect(await auditRows(backend, 'tax_codes')).toEqual([
        {
          actor: rootId,
          entity: 'tax_codes',
          entityId: taxCode.id,
          action: 'create',
          before: null,
          after: expected,
          ts: T0 + 10,
        },
      ])
    })

    it('updates a code by id (keeping its own code), stores it and audits before/after', async () => {
      const created = await saveTaxCode(backend, { code: 'T10' })
      await backend.setNow(T0 + 20)
      const res = await call(
        'taxes:save',
        taxCodeInput({
          id: created.id,
          code: 'T10',
          name: 'Tax ten',
          rate: '10.5',
          kind: 'purchase',
          isWithholding: true,
          outputAccountCode: null,
          inputAccountCode: '5810',
          isActive: false,
        })
      )
      const updated: TaxCode = {
        id: created.id,
        code: 'T10',
        name: 'Tax ten',
        rate: '10.5',
        kind: 'purchase',
        isWithholding: true,
        outputAccountCode: null,
        inputAccountCode: '5810',
        isActive: false,
      }
      expect(res).toEqual({ ok: true, taxCode: updated })
      expect(await taxCodeRows(backend)).toEqual([
        {
          id: created.id,
          code: 'T10',
          name: 'Tax ten',
          rate: '10.5',
          kind: 'purchase',
          is_withholding: 1,
          output_account_code: null,
          input_account_code: '5810',
          is_active: 0,
          created_at: T0,
          updated_at: T0 + 20,
        },
      ])
      expect((await auditRows(backend, 'tax_codes'))[1]).toEqual({
        actor: rootId,
        entity: 'tax_codes',
        entityId: created.id,
        action: 'update',
        before: created,
        after: updated,
        ts: T0 + 20,
      })
      // A code may also be renamed to a free code.
      const renamed = await saveTaxCode(backend, { id: created.id, code: 'T11' })
      expect(renamed).toMatchObject({ id: created.id, code: 'T11' })
      expect(await count(backend, 'tax_codes')).toBe(1)
    })

    it('accepts an account that exists in the chart but not in the seed chart', async () => {
      await backend.exec(
        "INSERT INTO chart_of_accounts (id, code, name, type, created_at, updated_at) VALUES ('acc-2299', '2299', 'VAT control', 'liability', 0, 0)"
      )
      const code = await saveTaxCode(backend, {
        outputAccountCode: '2299',
        inputAccountCode: '1500',
      })
      expect(code).toMatchObject({ outputAccountCode: '2299', inputAccountCode: '1500' })
    })

    it('refuses an unknown id, a duplicate code and an unknown account; nothing is written', async () => {
      const first = await saveTaxCode(backend, { code: 'T10' })
      const second = await saveTaxCode(backend, { code: 'T20', rate: '20' })
      await expectRefused(
        'taxes:save',
        taxCodeInput({ id: 'ghost-id', code: 'T30' }),
        'NOT_FOUND',
        'Tax code not found'
      )
      await expectRefused(
        'taxes:save',
        taxCodeInput({ code: 'T10' }),
        'DUPLICATE_TAX_CODE',
        'Tax code already exists: T10'
      )
      await expectRefused(
        'taxes:save',
        taxCodeInput({ id: second.id, code: 'T10' }),
        'DUPLICATE_TAX_CODE',
        'Tax code already exists: T10'
      )
      await expectRefused(
        'taxes:save',
        taxCodeInput({ code: 'T40', outputAccountCode: '9999' }),
        'ACCOUNT_INVALID',
        'Unknown account: 9999'
      )
      await expectRefused(
        'taxes:save',
        taxCodeInput({ code: 'T40', inputAccountCode: '123456' }),
        'ACCOUNT_INVALID',
        'Unknown account: 123456'
      )
      await expectRefused(
        'taxes:save',
        taxCodeInput({ id: first.id, code: 'T10', inputAccountCode: '1401' }),
        'ACCOUNT_INVALID',
        'Unknown account: 1401'
      )
    })

    it('rejects malformed requests', async () => {
      const good = taxCodeInput()
      await expectInvalid('taxes:save', [
        null,
        {},
        { ...good, id: '' },
        { ...good, id: 5 },
        { ...good, code: undefined },
        { ...good, code: '' },
        { ...good, code: 'vat20' },
        { ...good, code: 'VAT 20' },
        { ...good, code: 'A'.repeat(21) },
        { ...good, code: 'VAT/20' },
        { ...good, name: undefined },
        { ...good, name: '' },
        { ...good, name: '   ' },
        { ...good, name: 'n'.repeat(81) },
        { ...good, name: 7 },
        { ...good, rate: undefined },
        { ...good, rate: '' },
        { ...good, rate: '101' },
        { ...good, rate: '100.01' },
        { ...good, rate: '-1' },
        { ...good, rate: 'abc' },
        { ...good, rate: '1e1' },
        { ...good, rate: 10 },
        { ...good, kind: undefined },
        { ...good, kind: 'all' },
        { ...good, kind: 'SALES' },
        { ...good, isWithholding: 'false' },
        { ...good, isWithholding: 0 },
        { ...good, isActive: 'true' },
        { ...good, outputAccountCode: '22' },
        { ...good, outputAccountCode: '1234567' },
        { ...good, outputAccountCode: 'abcd' },
        { ...good, outputAccountCode: 2200 },
        { ...good, outputAccountCode: '' },
        { ...good, inputAccountCode: '14.00' },
        { ...good, inputAccountCode: 1400 },
      ])
    })
  })

  // ── taxes:setDefaults ────────────────────────────────────────────────────

  describe('taxes:setDefaults', () => {
    it('writes and clears the default codes, audits each changed key and answers like taxes:list', async () => {
      const sales = await saveTaxCode(backend, { code: 'S10', kind: 'sales' })
      const both = await saveTaxCode(backend, { code: 'B11', rate: '11', kind: 'both' })
      const purchase = await saveTaxCode(backend, { code: 'P8', rate: '8', kind: 'purchase' })
      await backend.setNow(T0 + 30)
      const res = await call('taxes:setDefaults', {
        salesCodeId: sales.id,
        purchaseCodeId: both.id,
      })
      expect(res).toEqual({
        ok: true,
        taxCodes: [both, purchase, sales],
        defaults: { salesCodeId: sales.id, purchaseCodeId: both.id },
      })
      expect(Object.keys(res)).toEqual(['ok', 'taxCodes', 'defaults'])
      expect(await taxSettings(backend)).toEqual([
        { key: 'tax.default_purchase_code', value: both.id },
        { key: 'tax.default_sales_code', value: sales.id },
      ])
      expect(await call('taxes:list', {}, STAFF_WINDOW)).toEqual(res)
      // One settings audit row per key whose value changed, sales first.
      expect(await auditRows(backend, 'settings')).toEqual([
        {
          actor: rootId,
          entity: 'settings',
          entityId: 'tax.default_sales_code',
          action: 'update',
          before: { value: null },
          after: { value: sales.id },
          ts: T0 + 30,
        },
        {
          actor: rootId,
          entity: 'settings',
          entityId: 'tax.default_purchase_code',
          action: 'update',
          before: { value: null },
          after: { value: both.id },
          ts: T0 + 30,
        },
      ])

      await backend.setNow(T0 + 40)
      const cleared = await call('taxes:setDefaults', {
        salesCodeId: sales.id,
        purchaseCodeId: null,
      })
      expect(cleared).toEqual({
        ok: true,
        taxCodes: [both, purchase, sales],
        defaults: { salesCodeId: sales.id, purchaseCodeId: null },
      })
      expect(await taxSettings(backend)).toEqual([
        { key: 'tax.default_sales_code', value: sales.id },
      ])
      expect((await auditRows(backend, 'settings')).slice(2)).toEqual([
        {
          actor: rootId,
          entity: 'settings',
          entityId: 'tax.default_purchase_code',
          action: 'update',
          before: { value: both.id },
          after: { value: null },
          ts: T0 + 40,
        },
      ])

      // A purchase code (and a both code) may be the purchase default.
      const again = await call('taxes:setDefaults', {
        salesCodeId: both.id,
        purchaseCodeId: purchase.id,
      })
      expect(again.defaults).toEqual({ salesCodeId: both.id, purchaseCodeId: purchase.id })
    })

    it('refuses an unknown, inactive, withholding or wrong-kind code; nothing is written', async () => {
      const sales = await saveTaxCode(backend, { code: 'S10', kind: 'sales' })
      const purchase = await saveTaxCode(backend, { code: 'P8', rate: '8', kind: 'purchase' })
      const { inactive, withholding } = await unusableCodes()
      await ok('taxes:setDefaults', { salesCodeId: sales.id, purchaseCodeId: purchase.id })
      const cases: Array<[Record<string, string | null>, string]> = [
        [{ salesCodeId: 'ghost-code', purchaseCodeId: null }, 'ghost-code'],
        [{ salesCodeId: null, purchaseCodeId: 'ghost-code' }, 'ghost-code'],
        [{ salesCodeId: inactive.id, purchaseCodeId: null }, inactive.id],
        [{ salesCodeId: null, purchaseCodeId: inactive.id }, inactive.id],
        [{ salesCodeId: withholding.id, purchaseCodeId: null }, withholding.id],
        [{ salesCodeId: purchase.id, purchaseCodeId: null }, purchase.id],
        [{ salesCodeId: null, purchaseCodeId: sales.id }, sales.id],
        // The sales id is valid; the purchase id is not: nothing changes.
        [{ salesCodeId: null, purchaseCodeId: withholding.id }, withholding.id],
      ]
      for (const [payload, id] of cases) {
        await expectRefused(
          'taxes:setDefaults',
          payload,
          'TAX_CODE_INVALID',
          `Invalid tax code: ${id}`
        )
      }
      expect(await taxSettings(backend)).toEqual([
        { key: 'tax.default_purchase_code', value: purchase.id },
        { key: 'tax.default_sales_code', value: sales.id },
      ])
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('taxes:setDefaults', [
        null,
        {},
        { salesCodeId: null },
        { purchaseCodeId: null },
        { salesCodeId: 5, purchaseCodeId: null },
        { salesCodeId: null, purchaseCodeId: true },
      ])
    })
  })

  // ── documents ────────────────────────────────────────────────────────────

  describe('documents', () => {
    it('a sales invoice line takes the code rate and posts tax per output account ordered by code', async () => {
      const { out10, out5 } = await documentCodes()
      // Line 1: code OUT5 (5 %, account 2310), payload rate 11 is ignored.
      //   DPP 3 × 3333 = 9999 → 499.95 → 499 (IDR, round down).
      // Line 2: code OUT10 (10 %, account 2200): DPP 2001 → 200.1 → 200.
      // Subtotal 12000, tax 699, total 12699.
      const res = await ok('sales:createInvoice', {
        customerId: CUST_A,
        currencyCode: 'IDR',
        lines: [
          { itemId: ITEM_SVC, qty: '3', unitPrice: '3333', taxRate: '11', taxCodeId: out5.id },
          { itemId: ITEM_SVC, qty: '1', unitPrice: '2001', taxCodeId: out10.id },
        ],
      })
      const invoice = res.invoice as InvoiceShape
      const header = inv({
        id: invoice.id,
        documentNumber: 'INV-001/2027',
        subtotal: '12000.0000',
        taxAmount: '699.0000',
        total: '12699.0000',
      })
      expect(invoice).toEqual(header)
      expect(Object.keys(invoice)).toEqual(INVOICE_KEYS)
      const ids = await lineIds('sales_invoice_lines', 'sales_invoice_id', invoice.id)
      const line = (
        i: number,
        qty: string,
        price: string,
        total: string,
        rate: string,
        code: string
      ) => ({
        id: ids[i],
        salesInvoiceId: invoice.id,
        itemId: ITEM_SVC,
        qty,
        unitPrice: price,
        lineTotal: total,
        taxRate: rate,
        taxCodeId: code,
        currencyCode: 'IDR',
        fxRateLockedAt: null,
      })
      const got = await call('sales:getInvoice', { id: invoice.id })
      expect(got).toEqual({
        ok: true,
        invoice: header,
        lines: [
          line(0, '3.0000', '3333.0000', '10498.0000', '5', out5.id),
          line(1, '1.0000', '2001.0000', '2201.0000', '10', out10.id),
        ],
      })
      expect(Object.keys((got.lines as object[])[0] as object)).toEqual(
        keysWith(INVOICE_LINE_KEYS, 'taxRate', 'taxCodeId')
      )
      expect(
        await backend.sql(
          'SELECT tax_rate, tax_code_id FROM sales_invoice_lines WHERE sales_invoice_id = ? ORDER BY rowid',
          [invoice.id]
        )
      ).toEqual([
        { tax_rate: '5', tax_code_id: out5.id },
        { tax_rate: '10', tax_code_id: out10.id },
      ])
      expect(
        await backend.sql('SELECT prices_include_tax FROM sales_invoices WHERE id = ?', [
          invoice.id,
        ])
      ).toEqual([{ prices_include_tax: 0 }])

      await ok('sales:postInvoice', { invoiceId: invoice.id })
      expect(await documentJournal(backend, 'sales_invoice', invoice.id)).toEqual([
        ['1200', '12699.0000', '0.0000'],
        ['4100', '0.0000', '12000.0000'],
        ['2200', '0.0000', '200.0000'],
        ['2310', '0.0000', '499.0000'],
      ])
    })

    it('two lines on codes that share an account post one tax line', async () => {
      const { out10 } = await documentCodes()
      const other = await saveTaxCode(backend, { code: 'OUT12', rate: '12', kind: 'sales' })
      // 1000 × 10 % = 100; 1000 × 12 % = 120; both on 2200 → one line of 220.
      const res = await ok('sales:createInvoice', {
        customerId: CUST_A,
        currencyCode: 'IDR',
        lines: [
          { itemId: ITEM_SVC, qty: '1', unitPrice: '1000', taxCodeId: out10.id },
          { itemId: ITEM_SVC, qty: '1', unitPrice: '1000', taxCodeId: other.id },
        ],
      })
      const id = (res.invoice as InvoiceShape).id
      await ok('sales:postInvoice', { invoiceId: id })
      expect(await documentJournal(backend, 'sales_invoice', id)).toEqual([
        ['1200', '2220.0000', '0.0000'],
        ['4100', '0.0000', '2000.0000'],
        ['2200', '0.0000', '220.0000'],
      ])
    })

    it('prices that include tax in IDR split the group tax, rounding down to whole rupiah', async () => {
      // Gross 1 × 11100 + 2 × 5000 = 21100 at 11 %.
      // Group tax 21100 × 11 / 111 = 2090.99… → 2090 (down).
      // Line 1 share 11100 × 11 / 111 = 1100 → net 10000; line 2 takes 2090 − 1100 = 990 → net 9010.
      // Subtotal 19010, tax 2090, total 21100.
      const res = await ok('sales:createInvoice', {
        customerId: CUST_A,
        currencyCode: 'IDR',
        pricesIncludeTax: true,
        lines: [
          { itemId: ITEM_SVC, qty: '1', unitPrice: '11100', taxRate: '11' },
          { itemId: ITEM_SVC, qty: '2', unitPrice: '5000', taxRate: '11' },
        ],
      })
      const invoice = res.invoice as InvoiceShape
      const header = insertAfter(
        inv({
          id: invoice.id,
          documentNumber: 'INV-001/2027',
          subtotal: '19010.0000',
          taxAmount: '2090.0000',
          total: '21100.0000',
        }) as unknown as Record<string, unknown>,
        'taxAmount',
        'pricesIncludeTax',
        true
      )
      expect(invoice).toEqual(header)
      expect(Object.keys(invoice)).toEqual(keysWith(INVOICE_KEYS, 'taxAmount', 'pricesIncludeTax'))
      const ids = await lineIds('sales_invoice_lines', 'sales_invoice_id', invoice.id)
      const got = await call('sales:getInvoice', { id: invoice.id })
      expect(got).toEqual({
        ok: true,
        invoice: header,
        lines: [
          {
            id: ids[0],
            salesInvoiceId: invoice.id,
            itemId: ITEM_SVC,
            qty: '1.0000',
            unitPrice: '11100.0000',
            lineTotal: '11100.0000',
            taxRate: '11',
            currencyCode: 'IDR',
            fxRateLockedAt: null,
          },
          {
            id: ids[1],
            salesInvoiceId: invoice.id,
            itemId: ITEM_SVC,
            qty: '2.0000',
            unitPrice: '5000.0000',
            lineTotal: '10000.0000',
            taxRate: '11',
            currencyCode: 'IDR',
            fxRateLockedAt: null,
          },
        ],
      })
      expect(Object.keys((got.lines as object[])[0] as object)).toEqual(INVOICE_LINE_KEYS)
      expect(
        await backend.sql('SELECT prices_include_tax FROM sales_invoices WHERE id = ?', [
          invoice.id,
        ])
      ).toEqual([{ prices_include_tax: 1 }])
      await ok('sales:postInvoice', { invoiceId: invoice.id })
      expect(await documentJournal(backend, 'sales_invoice', invoice.id)).toEqual([
        ['1200', '21100.0000', '0.0000'],
        ['4100', '0.0000', '19010.0000'],
        ['2200', '0.0000', '2090.0000'],
      ])
    })

    it('prices that include tax in a GB region round half-up to 2 dp in GBP', async () => {
      await applyRegion(backend, GB_REGION)
      const vat20 = await taxCodeId(backend, 'VAT20')
      // Gross 1 × 10 + 3 × 3.33 = 19.99 at 20 %.
      // Group tax 19.99 × 20 / 120 = 3.33166… → 3.33 (half-up, 2 dp).
      // Line 1 share 10 × 20 / 120 = 1.666… → 1.67 → net 8.33; line 2 takes 3.33 − 1.67 = 1.66 → net 8.33.
      // Subtotal 16.66, tax 3.33, total 19.99.
      const res = await ok('sales:createInvoice', {
        customerId: CUST_A,
        currencyCode: 'GBP',
        pricesIncludeTax: true,
        lines: [
          { itemId: ITEM_SVC, qty: '1', unitPrice: '10', taxCodeId: vat20 },
          { itemId: ITEM_SVC, qty: '3', unitPrice: '3.33', taxCodeId: vat20 },
        ],
      })
      const invoice = res.invoice as InvoiceShape
      // The numbering of a non-ID region is pinned elsewhere (D6).
      const header = insertAfter(
        inv({
          id: invoice.id,
          documentNumber: invoice.documentNumber,
          currencyCode: 'GBP',
          subtotal: '16.6600',
          taxAmount: '3.3300',
          total: '19.9900',
        }) as unknown as Record<string, unknown>,
        'taxAmount',
        'pricesIncludeTax',
        true
      )
      expect(invoice).toEqual(header)
      const ids = await lineIds('sales_invoice_lines', 'sales_invoice_id', invoice.id)
      const line = (i: number, qty: string, price: string, total: string) => ({
        id: ids[i],
        salesInvoiceId: invoice.id,
        itemId: ITEM_SVC,
        qty,
        unitPrice: price,
        lineTotal: total,
        taxRate: '20',
        taxCodeId: vat20,
        currencyCode: 'GBP',
        fxRateLockedAt: null,
      })
      expect(await call('sales:getInvoice', { id: invoice.id })).toEqual({
        ok: true,
        invoice: header,
        lines: [line(0, '1.0000', '10.0000', '10.0000'), line(1, '3.0000', '3.3300', '9.9900')],
      })
      await ok('sales:postInvoice', { invoiceId: invoice.id })
      expect(await documentJournal(backend, 'sales_invoice', invoice.id)).toEqual([
        ['1200', '19.9900', '0.0000'],
        ['4100', '0.0000', '16.6600'],
        ['2200', '0.0000', '3.3300'],
      ])
    })

    it('a JPY invoice in a GB region rounds tax half-up to whole yen', async () => {
      await applyRegion(backend, GB_REGION)
      await ok('currencies:setActive', { code: 'JPY', isActive: true })
      const vat20 = await taxCodeId(backend, 'VAT20')
      // 1002.5 × 20 % = 200.5 → 201 (half-up, 0 dp; down would give 200, 2 dp 200.50).
      const res = await ok('sales:createInvoice', {
        customerId: CUST_A,
        currencyCode: 'JPY',
        fxRateLocked: '0.0055',
        lines: [{ itemId: ITEM_SVC, qty: '1', unitPrice: '1002.5', taxCodeId: vat20 }],
      })
      const invoice = res.invoice as InvoiceShape
      expect({
        currencyCode: invoice.currencyCode,
        subtotal: invoice.subtotal,
        taxAmount: invoice.taxAmount,
        total: invoice.total,
      }).toEqual({
        currencyCode: 'JPY',
        subtotal: '1002.5000',
        taxAmount: '201.0000',
        total: '1203.5000',
      })
      expect(Object.keys(invoice)).toEqual(INVOICE_KEYS)
    })

    it('a legacy invoice without codes has neither new key and posts exactly as before', async () => {
      const res = await ok('sales:createInvoice', {
        customerId: CUST_A,
        currencyCode: 'IDR',
        lines: STD_LINES,
      })
      const invoice = res.invoice as InvoiceShape
      expect(invoice).toEqual(
        inv({
          id: invoice.id,
          documentNumber: 'INV-001/2027',
          subtotal: '40000.0000',
          taxAmount: '4400.0000',
          total: '44400.0000',
        })
      )
      expect(Object.keys(invoice)).toEqual(INVOICE_KEYS)
      const got = await call('sales:getInvoice', { id: invoice.id })
      for (const l of got.lines as object[]) expect(Object.keys(l)).toEqual(INVOICE_LINE_KEYS)
      await ok('sales:postInvoice', { invoiceId: invoice.id })
      // DPP 40000 × 11 % = 4400 on 2200; COGS 2 × 1000.5 + 1 × 2500 = 4501.
      expect(await gl(backend)).toEqual([
        ['sales_invoice', invoice.id, T0, '1200', '44400.0000', '0.0000'],
        ['sales_invoice', invoice.id, T0, '4100', '0.0000', '40000.0000'],
        ['sales_invoice', invoice.id, T0, '2200', '0.0000', '4400.0000'],
        ['sales_invoice', invoice.id, T0, '5100', '4501.0000', '0.0000'],
        ['sales_invoice', invoice.id, T0, '1300', '0.0000', '4501.0000'],
      ])
    })

    it('refuses an unusable code on a sales invoice with the sales envelope; nothing is written', async () => {
      const { in8 } = await documentCodes()
      const { inactive, withholding } = await unusableCodes()
      for (const id of [in8.id, inactive.id, withholding.id, 'ghost-code']) {
        const before = await salesSnapshot(backend)
        const res = await call('sales:createInvoice', {
          customerId: CUST_A,
          currencyCode: 'IDR',
          lines: [
            { itemId: ITEM_SVC, qty: '1', unitPrice: '1000', taxRate: '11' },
            { itemId: ITEM_SVC, qty: '1', unitPrice: '1000', taxCodeId: id },
          ],
        })
        expect(res, id).toEqual({
          ok: false,
          code: 'SALES_INVALID_INPUT',
          message: `invalid_tax_code: ${id}`,
        })
        expect(await salesSnapshot(backend)).toEqual(before)
      }
      expect(await count(backend, 'sales_invoices')).toBe(0)
    })

    it('a vendor bill line takes a purchase code and debits its input account', async () => {
      for (const s of SUPPLIERS) await insertSupplierRow(backend, s)
      const { in8, out10 } = await documentCodes()
      // 2 × 5000 = 10000 at 8 % (payload rate 11 ignored) = 800 on 1420.
      const res = await ok('purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        lines: [{ itemId: ITEM_A, qty: '2', unitCost: '5000', taxRate: '11', taxCodeId: in8.id }],
      })
      const bill = res.vendorBill as Envelope
      expect(bill).toMatchObject({
        subtotal: '10000.0000',
        taxAmount: '800.0000',
        total: '10800.0000',
      })
      expect(Object.keys(bill)).not.toContain('pricesIncludeTax')
      const got = await call('purchasing:getVendorBill', { id: bill.id })
      const lines = got.lines as Envelope[]
      expect(Object.keys(lines[0] as object)).toEqual(
        keysWith(BILL_LINE_KEYS, 'taxRate', 'taxCodeId')
      )
      expect(lines[0]).toMatchObject({ taxRate: '8', taxCodeId: in8.id, lineTotal: '10800.0000' })
      await ok('purchasing:postVendorBill', { billId: bill.id })
      expect(
        (await ledger(backend, bill.id as string, ['vendor_bill']))[0]?.lines.map((l) => [
          l.code,
          l.debit,
          l.credit,
        ])
      ).toEqual([
        ['1300', '10000.0000', '0.0000'],
        ['1420', '800.0000', '0.0000'],
        ['2100', '0.0000', '10800.0000'],
      ])
      // A sales-only code is the wrong kind for a purchase document.
      const before = await purchasingSnapshot(backend)
      expect(
        await call('purchasing:createVendorBill', {
          supplierId: SUP,
          currencyCode: 'IDR',
          lines: [{ itemId: ITEM_A, qty: '1', unitCost: '1', taxCodeId: out10.id }],
        })
      ).toEqual({
        ok: false,
        code: 'PURCHASING_INVALID_INPUT',
        message: `invalid_tax_code: ${out10.id}`,
      })
      expect(await purchasingSnapshot(backend)).toEqual(before)
    })
  })

  // ── widened rate enums ───────────────────────────────────────────────────

  describe('widened tax rates', () => {
    it('pos.tax_rate accepts any percentage from 0 to 100', async () => {
      expect(await call('settings:set', { key: 'pos.tax_rate', value: '9' })).toEqual({
        ok: true,
        changed: true,
      })
      expect(await call('settings:set', { key: 'pos.tax_rate', value: '101' })).toEqual({
        ok: false,
        reason: 'INVALID_VALUE',
        message: 'must be a percentage from 0 to 100',
      })
      expect(await backend.sql("SELECT value FROM settings WHERE key = 'pos.tax_rate'")).toEqual([
        { value: '9' },
      ])
    })

    it('a project accepts a 9 % tax rate', async () => {
      const res = await ok('projects:create', {
        name: 'Website',
        kind: 'services',
        customerId: CUST_A,
        contractValue: '100000000',
        retentionPct: '5',
        withholdingRate: '2',
        taxRate: '9',
      })
      const id = (res.project as { id: string }).id
      const got = await ok('projects:get', { id })
      expect((got.project as Envelope).taxRate).toBe('9')
    })
  })

  // ── purchaseRequests:order ───────────────────────────────────────────────

  describe('purchaseRequests:order', () => {
    async function approvedRequest(): Promise<string> {
      const created = await ok(
        'purchaseRequests:create',
        { lines: [{ itemId: ITEM_A, qty: '3', estUnitCost: '1000' }] },
        STAFF_WINDOW
      )
      const id = (created.request as { id: string }).id
      await ok('purchaseRequests:submit', { id }, STAFF_WINDOW)
      await ok('purchaseRequests:approve', { id })
      return id
    }

    /** The ordered PO header and lines; `legacy` reads only the columns that predate D5. */
    async function orderedLines(supplierId: string, legacy = false) {
      const id = await approvedRequest()
      const res = await ok('purchaseRequests:order', { id, supplierId })
      const poId = res.purchaseOrderId as string
      return {
        po: await backend.sql(
          `SELECT currency_code, subtotal, tax_amount, total${legacy ? '' : ', prices_include_tax'}
           FROM purchase_orders WHERE id = ?`,
          [poId]
        ),
        lines: await backend.sql(
          `SELECT item_id, qty, unit_price, tax_rate${legacy ? '' : ', tax_code_id'}, line_total
           FROM purchase_order_lines WHERE purchase_order_id = ?`,
          [poId]
        ),
      }
    }

    it('uses the default purchase code when one is set', async () => {
      for (const s of SUPPLIERS) await insertSupplierRow(backend, s)
      const code = await saveTaxCode(backend, { code: 'IN75', rate: '7.5', kind: 'purchase' })
      await ok('taxes:setDefaults', { salesCodeId: null, purchaseCodeId: code.id })
      // 3 × 1000 = 3000 at 7.5 % = 225 (IDR, round down).
      expect(await orderedLines(SUP)).toEqual({
        po: [
          {
            currency_code: 'IDR',
            subtotal: '3000.0000',
            tax_amount: '225.0000',
            total: '3225.0000',
            prices_include_tax: 0,
          },
        ],
        lines: [
          {
            item_id: ITEM_A,
            qty: '3.0000',
            unit_price: '1000.0000',
            tax_rate: '7.5',
            tax_code_id: code.id,
            line_total: '3225.0000',
          },
        ],
      })
    })

    it('without a default and without a region keeps 11 % on a rupiah order', async () => {
      for (const s of SUPPLIERS) await insertSupplierRow(backend, s)
      // 3 × 1000 = 3000 at 11 % = 330.
      expect(await orderedLines(SUP, true)).toEqual({
        po: [
          {
            currency_code: 'IDR',
            subtotal: '3000.0000',
            tax_amount: '330.0000',
            total: '3330.0000',
          },
        ],
        lines: [
          {
            item_id: ITEM_A,
            qty: '3.0000',
            unit_price: '1000.0000',
            tax_rate: '11',
            line_total: '3330.0000',
          },
        ],
      })
    })

    it('outside Indonesia without a default orders at 0 % even in the base currency', async () => {
      await applyRegion(backend, US_REGION)
      // SUP_B buys in USD, the US base currency; the US preset has no default code.
      for (const s of SUPPLIERS) await insertSupplierRow(backend, s)
      expect((await orderedLines(SUP_B)).lines).toEqual([
        {
          item_id: ITEM_A,
          qty: '3.0000',
          unit_price: '1000.0000',
          tax_rate: '0',
          tax_code_id: null,
          line_total: '3000.0000',
        },
      ])
    })
  })
})
