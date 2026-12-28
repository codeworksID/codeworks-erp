/**
 * Parity — corner cases for settings, company profile and numbering.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Length rules: the request schemas (zod 4) count Unicode code points; the
 * app's own checks (`value.length`, the 1,000,000 cap, the 60-character
 * pattern check) count UTF-16 units. Emoji are used below to tell the two
 * apart.
 *
 * Also covered: check order (unknown key, role, validator), key
 * families and their exact bounds, built-in JavaScript names are not
 * setting keys, '' vs null, the document-template validator's paths and
 * edge values, company profile trimming, email and NPWP edges, stored
 * profile clean-up, numbering resets, token replacement order, every
 * table-backed document type, and numbering updates that always write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  insertBill,
  insertCreditNote,
  insertCustomer,
  insertDebitNote,
  insertItem,
  insertPurchaseOrder,
  insertSalesOrder,
  insertSupplier,
  insertWarehouse,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Backend, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const E = '😀'

const TEMPLATE = {
  version: 1,
  company: {
    name: '',
    tagline: '',
    addressLine1: '',
    addressLine2: '',
    phone: '',
    email: '',
    website: '',
    taxId: '',
    logoUrl: null as string | null,
  },
  styling: {
    theme: 'modern',
    primaryColor: '#0f172a',
    fontFamily: 'sans',
    logoPosition: 'left',
    logoSize: 'md',
    showBorder: true,
  },
  labels: {
    salesInvoiceTitle: 'FAKTUR',
    salesQuoteTitle: 'PENAWARAN',
    salesOrderTitle: 'PESANAN',
    vendorBillTitle: 'TAGIHAN',
    purchaseOrderTitle: 'PO',
    paymentReceiptTitle: 'BUKTI',
    invoiceNumberLabel: 'Nomor',
    dateLabel: 'Tanggal',
    dueDateLabel: 'Jatuh Tempo',
    poNumberLabel: 'Ref',
    customerLabel: 'Kepada',
    supplierLabel: 'Pemasok',
  },
  columns: {
    showItemCode: true,
    showTaxColumn: true,
    showUnitPrice: true,
    showQuantity: true,
    showItemNotes: true,
  },
  payment: {
    enabled: true,
    bankName: '',
    accountNumber: '',
    accountHolder: '',
    branch: '',
    paymentInstructions: '',
  },
  signatures: {
    enabled: true,
    leftTitle: '',
    leftSignerName: '',
    leftSignerRole: '',
    rightTitle: '',
    rightSignerName: '',
    rightSignerRole: '',
    stampUrl: null as string | null,
  },
  terms: { termsAndConditions: '', footerNote: '' },
  layout: {
    sections: ['header', 'parties', 'items', 'summary', 'signatures', 'footer'],
    hidden: [] as string[],
    headerTitleSide: 'right',
    partiesSide: 'left',
    totalsPlacement: 'right',
    paperSize: 'A4',
    orientation: 'portrait',
    margins: 'normal',
  },
  localization: { language: 'app' },
}

async function setSetting(
  backend: Backend,
  key: string,
  value: string | null,
  window = ADMIN_WINDOW
) {
  return backend.invoke('settings:set', { key, value }, window)
}

/** The path a document-template refusal names, or null when it was accepted. */
async function templatePath(backend: Backend, raw: string): Promise<string | null> {
  const res = await setSetting(backend, 'doc_template_config', raw)
  if (res.ok === true) return null
  expect(res.reason, raw.slice(0, 40)).toBe('INVALID_VALUE')
  const m = /^doc_template_config invalid at (.+?): .+$/s.exec(String(res.message))
  return m ? (m[1] as string) : `MESSAGE:${String(res.message)}`
}

describe.each(BACKENDS)('settings corners ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  describe('settings:set', () => {
    it('checks the key, then the role, then the value', async () => {
      expect(await setSetting(backend, 'nope', '1', STAFF_WINDOW)).toEqual({
        ok: false,
        reason: 'UNKNOWN_KEY',
        message: 'Unknown setting "nope"',
      })
      expect(await setSetting(backend, 'pos.tax_rate', '99', STAFF_WINDOW)).toEqual({
        ok: false,
        reason: 'FORBIDDEN',
        message: 'Not allowed to change "pos.tax_rate"',
      })
      expect(await setSetting(backend, 'modules.disabled', '["pos","bogus"]')).toEqual({
        ok: false,
        reason: 'INVALID_VALUE',
        message: 'unknown module id',
      })
      expect(await setSetting(backend, 'doc_template_config', '{bad')).toEqual({
        ok: false,
        reason: 'INVALID_VALUE',
        message: 'doc_template_config is not valid JSON',
      })
      expect(await setSetting(backend, 'modules.disabled', '["pos","pos"]')).toEqual({
        ok: true,
        changed: true,
      })
      expect(
        await backend.sql("SELECT value FROM settings WHERE key = 'modules.disabled'")
      ).toEqual([{ value: '["pos","pos"]' }])
    })

    it('validates module ids exactly', async () => {
      expect(await setSetting(backend, 'modules.disabled', 'null')).toMatchObject({
        message: 'must be a JSON array of module ids',
      })
      expect(await setSetting(backend, 'modules.disabled', '["POS"]')).toMatchObject({
        message: 'unknown module id',
      })
      expect(await setSetting(backend, 'modules.disabled', '["dashboard"]')).toMatchObject({
        message: 'unknown module id',
      })
      for (const id of [
        'inventory',
        'sales',
        'purchasing',
        'accounting',
        'reports',
        'bank',
        'assets',
        'pos',
        'projects',
        'construction',
        'payroll',
        'manufacturing',
        'crm',
        'hr',
      ]) {
        expect(await setSetting(backend, 'modules.disabled', JSON.stringify([id])), id).toEqual({
          ok: true,
          changed: true,
        })
      }
    })

    it('matches the key families with their exact bounds', async () => {
      expect(await setSetting(backend, 'sequence.config.pattern', 'x')).toEqual({
        ok: true,
        changed: true,
      })
      expect(await setSetting(backend, `sequence.${'a'.repeat(40)}.next`, '1')).toEqual({
        ok: true,
        changed: true,
      })
      expect(await setSetting(backend, `sequence.${'a'.repeat(41)}.next`, '1')).toMatchObject({
        reason: 'UNKNOWN_KEY',
      })
      expect(await setSetting(backend, 'sequence.Inv.next', '1')).toMatchObject({
        reason: 'UNKNOWN_KEY',
      })
      expect(
        await setSetting(backend, `onboarding.tour_seen.${'a'.repeat(64)}`, '1', STAFF_WINDOW)
      ).toEqual({
        ok: true,
        changed: true,
      })
      expect(
        await setSetting(backend, `onboarding.tour_seen.${'a'.repeat(65)}`, '1', STAFF_WINDOW)
      ).toEqual({
        ok: false,
        reason: 'UNKNOWN_KEY',
        message: `Unknown setting "onboarding.tour_seen.${'a'.repeat(65)}"`,
      })
    })

    it('does not treat built-in JavaScript names as setting keys', async () => {
      for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
        expect(await setSetting(backend, key, 'x', STAFF_WINDOW), key).toEqual({
          ok: false,
          reason: 'UNKNOWN_KEY',
          message: `Unknown setting "${key}"`,
        })
      }
      expect(await backend.sql('SELECT * FROM settings')).toEqual([])
    })

    it('counts code points for the key limit and UTF-16 units for the sequence value limit', async () => {
      expect(await setSetting(backend, E.repeat(120), 'x', STAFF_WINDOW)).toEqual({
        ok: false,
        reason: 'UNKNOWN_KEY',
        message: `Unknown setting "${E.repeat(120)}"`,
      })
      expect(await setSetting(backend, E.repeat(121), 'x', STAFF_WINDOW)).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
      expect(await setSetting(backend, 'sequence.a.next', E.repeat(100))).toEqual({
        ok: true,
        changed: true,
      })
      expect(await setSetting(backend, 'sequence.a.next', E.repeat(101))).toEqual({
        ok: false,
        reason: 'INVALID_VALUE',
        message: 'value too long',
      })
    })

    it("keeps '' and null as different values", async () => {
      expect(await setSetting(backend, 'sequence.a.next', '')).toEqual({ ok: true, changed: true })
      expect(await backend.sql("SELECT value FROM settings WHERE key = 'sequence.a.next'")).toEqual(
        [{ value: '' }]
      )
      expect(await setSetting(backend, 'sequence.a.next', null)).toEqual({
        ok: true,
        changed: true,
      })
      const audit = await backend.sql<{ before_json: string; after_json: string }>(
        "SELECT before_json, after_json FROM audit_log WHERE entity = 'settings' ORDER BY rowid DESC LIMIT 1"
      )
      expect(audit).toEqual([{ before_json: '{"value":""}', after_json: '{"value":null}' }])
    })
  })

  describe('document template validator', () => {
    it('reports the first failing path in schema order', async () => {
      const t = (patch: (c: typeof TEMPLATE) => unknown) => {
        const copy = JSON.parse(JSON.stringify(TEMPLATE))
        return JSON.stringify(patch(copy) ?? copy)
      }
      const cases: Array<[string, string | null]> = [
        ['null', '(root)'],
        ['[]', '(root)'],
        ['1', '(root)'],
        ['{}', 'version'],
        [t((c) => ({ ...c, version: 9007199254740992 })), 'version'],
        [t((c) => ({ ...c, version: 9007199254740991 })), null],
        [JSON.stringify(TEMPLATE).replace('"version":1', '"version":1e3'), null],
        [JSON.stringify(TEMPLATE).replace('"version":1', '"version":1.0'), null],
        [t((c) => ({ ...c, layout: null })), 'layout'],
        [t((c) => ({ ...c, localization: null })), 'localization'],
        [
          t((c) => {
            const { logoUrl: _l, ...company } = c.company
            return { ...c, company }
          }),
          'company.logoUrl',
        ],
        [
          t((c) => ({
            ...c,
            layout: {
              ...c.layout,
              sections: ['header', 'header', 'items', 'summary', 'signatures'],
            },
          })),
          'layout.sections',
        ],
        [
          t((c) => ({ ...c, layout: { ...c.layout, sections: ['header', 'bogus'] } })),
          'layout.sections.1',
        ],
        [t((c) => ({ ...c, layout: { ...c.layout, hidden: ['items'] } })), 'layout.hidden.0'],
        [
          t((c) => ({
            ...c,
            labels: { ...c.labels, supplierLabel: 1, salesInvoiceTitle: 2 },
          })),
          'labels.salesInvoiceTitle',
        ],
        [
          t((c) => ({
            ...c,
            company: { ...c.company, name: 5 },
            styling: { ...c.styling, theme: 'neon' },
          })),
          'company.name',
        ],
        [t((c) => ({ ...c, labels: { ...c.labels, dateLabel: E.repeat(120) } })), null],
        [
          t((c) => ({ ...c, labels: { ...c.labels, dateLabel: E.repeat(121) } })),
          'labels.dateLabel',
        ],
        [t((c) => ({ ...c, styling: { ...c.styling, primaryColor: '#ABCDEF' } })), null],
        [t((c) => ({ ...c, extra: { anything: true } })), null],
      ]
      for (const [raw, path] of cases) {
        expect(await templatePath(backend, raw), raw.slice(0, 60)).toBe(path)
      }
    })

    it('reports the exact messages for a wrong section count and too many hidden blocks', async () => {
      const five = JSON.stringify({
        ...TEMPLATE,
        layout: {
          ...TEMPLATE.layout,
          sections: ['header', 'parties', 'items', 'summary', 'signatures'],
        },
      })
      const res5 = await setSetting(backend, 'doc_template_config', five)
      expect(String(res5.message)).toMatch(/^doc_template_config invalid at layout\.sections: /)
      expect(String(res5.message)).not.toContain('sections must list every block exactly once')
      const six = JSON.stringify({
        ...TEMPLATE,
        layout: {
          ...TEMPLATE.layout,
          hidden: ['header', 'parties', 'summary', 'signatures', 'footer', 'footer'],
        },
      })
      const res6 = await setSetting(backend, 'doc_template_config', six)
      expect(String(res6.message)).toMatch(/^doc_template_config invalid at layout\.hidden: /)
      expect(String(res6.message)).not.toContain('hidden must not repeat a block')
    })

    it('measures the 1,000,000 limit in UTF-16 units', async () => {
      const over = `"${E.repeat(500_000)}"`
      expect(await setSetting(backend, 'doc_template_config', over)).toEqual({
        ok: false,
        reason: 'INVALID_VALUE',
        message: 'doc_template_config exceeds 1000000 characters',
      })
      const exact = `"${E.repeat(499_999)}"`
      expect(await templatePath(backend, exact)).toBe('(root)')
    })
  })

  describe('company profile', () => {
    const base = { name: 'N', address: '', phone: '', email: '', npwp: '' }

    async function update(payload: Record<string, unknown>) {
      return backend.invoke('company:update', payload, ADMIN_WINDOW)
    }

    it('trims name and email with JavaScript whitespace rules', async () => {
      const res = await update({ ...base, name: ' X　﻿', email: '\t a@b.co \n' })
      expect(res.profile).toMatchObject({ name: 'X', email: 'a@b.co' })
      const keep = await update({ ...base, name: '\u0085X' })
      expect((keep.profile as { name: string }).name).toBe('\u0085X')
      const long = await update({ ...base, name: ` ${'n'.repeat(200)} ` })
      expect((long.profile as { name: string }).name).toBe('n'.repeat(200))
      const blank = await update({ ...base, name: '   ' })
      expect((blank.profile as { name: string }).name).toBe('')
      expect(await update({ ...base, email: '   ' })).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
    })

    it('counts code points for the field limits', async () => {
      expect((await update({ ...base, name: E.repeat(101) })).ok).toBe(true)
      expect((await update({ ...base, phone: E.repeat(31) })).ok).toBe(true)
      expect(await update({ ...base, name: E.repeat(201) })).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
    })

    it('applies the email rule exactly', async () => {
      const ok200 = `${'a'.repeat(194)}@x.com`
      for (const email of ['A@X.CO', "o'b@x.co", 'a@x-.co', ok200, ` ${ok200}`]) {
        expect((await update({ ...base, email })).ok, email.slice(0, 20)).toBe(true)
      }
      for (const email of [`a${ok200}`, 'a.@x.co', 'K@x.co']) {
        expect(await update({ ...base, email }), email.slice(0, 20)).toMatchObject({
          code: 'IPC_VALIDATION_FAILED',
        })
      }
    })

    it('applies the NITKU, NPWP and logo rules exactly', async () => {
      expect(await update({ ...base, nitku: null })).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
      expect(await update({ ...base, nitku: '١٢٣٤٥٦' })).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
      expect((await update({ ...base, npwp: '0.1.2.3.4.5.6.7.8.9.0.1.2.3.4' })).ok).toBe(true)
      expect(await update({ ...base, npwp: '0.1.2.3.4.5.6.7.8.9.0.1.2.3.4.5' })).toMatchObject({
        code: 'IPC_VALIDATION_FAILED',
      })
      expect(await update({ ...base, npwp: ' ' })).toMatchObject({ code: 'IPC_VALIDATION_FAILED' })
      const spaced = await update({ ...base, npwp: ' 012345678901000 ' })
      expect((spaced.profile as { npwp: string }).npwp).toBe(' 012345678901000 ')
      const prefix = 'data:image/png;base64,'
      expect(
        (await update({ ...base, logoDataUrl: prefix + 'A'.repeat(420_000 - prefix.length) })).ok
      ).toBe(true)
      for (const logo of [
        prefix + 'A'.repeat(420_001 - prefix.length),
        prefix,
        'data:image/PNG;base64,AAAA',
        `${prefix}AAAA\n`,
      ]) {
        expect(await update({ ...base, logoDataUrl: logo }), logo.slice(0, 30)).toMatchObject({
          code: 'IPC_VALIDATION_FAILED',
        })
      }
    })

    it('stores exactly the cleaned profile, dropping unknown keys', async () => {
      await update({ ...base, extra: 'x' })
      expect(await backend.sql("SELECT value FROM settings WHERE key = 'company.profile'")).toEqual(
        [
          {
            value:
              '{"name":"N","address":"","phone":"","email":"","npwp":"","nitku":"","logoDataUrl":null}',
          },
        ]
      )
    })

    it('cleans a stored profile on read, or ignores it when any field is invalid', async () => {
      const empty = {
        name: '',
        address: '',
        phone: '',
        email: '',
        npwp: '',
        nitku: '',
        logoDataUrl: null,
      }
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('company.profile', ?, 1)",
        ['{"name":"  X  ","address":"","phone":"","email":"","npwp":"","extra":1}']
      )
      expect(await backend.invoke('company:get', {}, STAFF_WINDOW)).toEqual({
        ok: true,
        profile: { ...empty, name: 'X' },
      })
      for (const raw of [
        '{"name":"X","address":"","phone":"","email":"","npwp":"","nitku":null}',
        '{"name":"PT"}',
        'null',
        '[]',
        '',
        null,
      ]) {
        await backend.exec("UPDATE settings SET value = ? WHERE key = 'company.profile'", [raw])
        expect(await backend.invoke('company:get', {}, STAFF_WINDOW), String(raw)).toEqual({
          ok: true,
          profile: empty,
        })
      }
    })
  })

  describe('numbering', () => {
    async function storeConfig(type: string, json: string) {
      await backend.exec(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [`sequence.config.${type}`, json]
      )
    }
    async function peek(type: string) {
      return (await backend.invoke('sequences:peek', { type }, STAFF_WINDOW)).code
    }

    it('resets only when the stored period key differs', async () => {
      const cfg = (policy: string, key: string) =>
        `{"pattern":"INV/[YYYY]/[0001]","nextNumber":7,"resetPolicy":"${policy}","lastResetKey":"${key}"}`
      await storeConfig('sales_invoice', cfg('yearly', '2027'))
      expect(await peek('sales_invoice')).toBe('INV/2027/0007')
      await storeConfig('sales_invoice', cfg('monthly', '2026-12'))
      expect(await peek('sales_invoice')).toBe('INV/2027/0001')
      await storeConfig('sales_invoice', cfg('monthly', '2027-01'))
      expect(await peek('sales_invoice')).toBe('INV/2027/0007')
      await storeConfig('sales_invoice', cfg('yearly', ''))
      expect(await peek('sales_invoice')).toBe('INV/2027/0001')
    })

    it('replaces date tokens first (any case), then the counter', async () => {
      const set = async (pattern: string, nextNumber: number) =>
        backend.invoke(
          'sequences:update',
          { type: 'journal_entry', pattern, nextNumber, resetPolicy: 'never' },
          ADMIN_WINDOW
        )
      expect(await set('A-[0-9]-[0[MM]]', 7)).toEqual({ ok: true })
      expect(await peek('journal_entry')).toBe('A-7-007')
      expect(await set('a[yyyy][mm][yy]-[0-9]', 1)).toEqual({ ok: true })
      expect(await peek('journal_entry')).toBe('a20270127-1')
      for (const pattern of ['[0-]', '[1]', '[00011]', '[0-8]']) {
        expect(await set(pattern, 1), pattern).toEqual({
          ok: false,
          reason: 'Pattern must contain exactly one counter token, e.g. [0-999]',
        })
      }
      for (const pattern of ['[sEq]', '[0-9999999]']) {
        expect(await set(pattern, 1), pattern).toEqual({ ok: true })
      }
    })

    it('skips numbers taken in every table-backed type', async () => {
      await insertCustomer(backend, { id: 'c', code: 'cust-001', name: 'lower', at: T0 })
      expect(await peek('customer')).toBe('CUST-001')
      await insertSupplier(backend, { id: 's', code: 'SUP-001', name: 'S', at: T0 })
      expect(await peek('supplier')).toBe('SUP-002')
      await insertItem(backend, { id: 'k', sku: 'ITEM-001', name: 'K', at: T0 })
      expect(await peek('inventory_item')).toBe('ITEM-002')
      await backend.exec('UPDATE items SET deleted_at = 1 WHERE id = ?', ['k'])
      expect(await peek('inventory_item')).toBe('ITEM-001')
      await insertWarehouse(backend, 'w1')
      await insertBill(backend, {
        id: 'b',
        supplierId: 's',
        number: 'BILL-001/2027',
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      await insertPurchaseOrder(backend, {
        id: 'po',
        supplierId: 's',
        number: 'PO-001/2027',
        status: 'draft',
        createdAt: T0,
      })
      await insertSalesOrder(backend, {
        id: 'so',
        customerId: 'c',
        number: 'SO-001/2027',
        status: 'draft',
        createdAt: T0,
      })
      await insertCreditNote(backend, {
        id: 'cn',
        customerId: 'c',
        invoiceId: null,
        number: 'CN-001/2027',
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      await insertDebitNote(backend, {
        id: 'dn',
        supplierId: 's',
        billId: null,
        number: 'DN-001/2027',
        total: '1',
        status: 'draft',
        createdAt: T0,
      })
      await backend.exec(
        "INSERT INTO sales_quotes (id, customer_id, currency_code, status, created_at, updated_at, document_number) VALUES ('q', 'c', 'IDR', 'draft', 1, 1, 'SQ-001/2027')"
      )
      await backend.exec(
        "INSERT INTO stock_adjustments (id, document_number, warehouse_id, created_at, updated_at) VALUES ('a', 'ADJ-001/2027', 'w1', 1, 1)"
      )
      await backend.exec(
        "INSERT INTO stock_transfers (id, document_number, from_warehouse_id, to_warehouse_id, created_at, updated_at) VALUES ('t', 'TRF-001/2027', 'w1', 'w1', 1, 1)"
      )
      expect(await peek('vendor_bill')).toBe('BILL-002/2027')
      expect(await peek('purchase_order')).toBe('PO-002/2027')
      expect(await peek('sales_order')).toBe('SO-002/2027')
      expect(await peek('sales_credit_note')).toBe('CN-002/2027')
      expect(await peek('purchase_debit_note')).toBe('DN-002/2027')
      expect(await peek('sales_quote')).toBe('SQ-002/2027')
      expect(await peek('stock_adjustment')).toBe('ADJ-002/2027')
      expect(await peek('stock_transfer')).toBe('TRF-002/2027')
      expect(await peek('journal_entry')).toBe('JV-001/2027')
    })

    it('sanitises stored numbers and patterns field by field', async () => {
      const list = async () =>
        Object.fromEntries(
          (
            (await backend.invoke('sequences:list', {}, STAFF_WINDOW)).sequences as Array<{
              type: string
            }>
          ).map((s) => [s.type, s])
        )
      await storeConfig(
        'customer',
        `{"pattern":"${E.repeat(28)}[0-9]","nextNumber":5,"resetPolicy":"never"}`
      )
      expect((await list()).customer).toMatchObject({ pattern: 'CUST-[0-999]', nextNumber: 5 })
      const numbers: Array<[string, number]> = [
        ['9007199254740992', 1],
        ['9007199254740991', 9007199254740991],
        ['1e3', 1000],
        ['1.5', 1],
        ['3.0', 3],
      ]
      for (const [raw, expected] of numbers) {
        await storeConfig(
          'customer',
          `{"pattern":"CUST-[0-999]","nextNumber":${raw},"resetPolicy":"never"}`
        )
        expect((await list()).customer, raw).toMatchObject({ nextNumber: expected })
      }
      expect(await peek('customer')).toBe('CUST-003')
    })

    it('always writes and audits an update, even when nothing changes', async () => {
      const body = { type: 'customer', pattern: 'C-[0-9]', nextNumber: 5, resetPolicy: 'never' }
      expect(await backend.invoke('sequences:update', body, ADMIN_WINDOW)).toEqual({ ok: true })
      await backend.setNow(T0 + 5)
      expect(await backend.invoke('sequences:update', body, ADMIN_WINDOW)).toEqual({ ok: true })
      const audit = await backend.sql<{ n: number }>(
        "SELECT COUNT(*) AS n FROM audit_log WHERE entity = 'sequence'"
      )
      expect(audit[0]?.n).toBe(2)
      expect(
        await backend.sql("SELECT updated_at FROM settings WHERE key = 'sequence.config.customer'")
      ).toEqual([{ updated_at: T0 + 5 }])
    })

    it('measures the stored pattern in UTF-16 units and the request pattern in code points', async () => {
      const send = async (pattern: string) =>
        backend.invoke(
          'sequences:update',
          { type: 'customer', pattern, nextNumber: 1, resetPolicy: 'never' },
          ADMIN_WINDOW
        )
      expect(await send(`${E.repeat(28)}[0-9]`)).toEqual({
        ok: false,
        reason: 'Pattern exceeds 60 characters',
      })
      expect(await send(`${E.repeat(56)}[0-9]`)).toMatchObject({ code: 'IPC_VALIDATION_FAILED' })
      expect(await send('')).toMatchObject({ code: 'IPC_VALIDATION_FAILED' })
      expect(await send(' ﻿　')).toEqual({ ok: false, reason: 'Pattern is empty' })
      expect(await send('\u0085')).toEqual({
        ok: false,
        reason: 'Pattern must contain exactly one counter token, e.g. [0-999]',
      })
      for (const payload of [
        { type: 'customer', pattern: 'C-[0-9]', nextNumber: 1_000_000_000, resetPolicy: 'never' },
      ]) {
        expect(await backend.invoke('sequences:update', payload, ADMIN_WINDOW)).toEqual({
          ok: true,
        })
      }
      for (const payload of [
        { type: 'customer', pattern: 'C-[0-9]', nextNumber: 1_000_000_001, resetPolicy: 'never' },
        { type: 'Customer', pattern: 'C-[0-9]', nextNumber: 1, resetPolicy: 'never' },
      ]) {
        expect(await backend.invoke('sequences:update', payload, ADMIN_WINDOW)).toMatchObject({
          code: 'IPC_VALIDATION_FAILED',
        })
      }
    })

    it('keeps lastResetKey by the sanitised previous policy and prints the audit from the sanitised object', async () => {
      await storeConfig(
        'customer',
        '{"pattern":"C-[0-9]","nextNumber":3.0,"resetPolicy":"never","lastResetKey":"2020","note":"x"}'
      )
      await backend.invoke(
        'sequences:update',
        { type: 'customer', pattern: 'C-[0-9]', nextNumber: 4, resetPolicy: 'never' },
        ADMIN_WINDOW
      )
      expect(
        await backend.sql("SELECT value FROM settings WHERE key = 'sequence.config.customer'")
      ).toEqual([
        {
          value: '{"pattern":"C-[0-9]","nextNumber":4,"resetPolicy":"never","lastResetKey":"2020"}',
        },
      ])
      const before = await backend.sql<{ before_json: string }>(
        "SELECT before_json FROM audit_log WHERE entity = 'sequence' ORDER BY rowid DESC LIMIT 1"
      )
      expect(before).toEqual([
        { before_json: '{"pattern":"C-[0-9]","nextNumber":3,"resetPolicy":"never"}' },
      ])

      await storeConfig(
        'sales_invoice',
        '{"pattern":"bad","nextNumber":"x","resetPolicy":"weekly","lastResetKey":"2026"}'
      )
      await backend.invoke(
        'sequences:update',
        { type: 'sales_invoice', pattern: 'I-[0-9]', nextNumber: 2, resetPolicy: 'yearly' },
        ADMIN_WINDOW
      )
      expect(
        await backend.sql("SELECT value FROM settings WHERE key = 'sequence.config.sales_invoice'")
      ).toEqual([
        {
          value:
            '{"pattern":"I-[0-9]","nextNumber":2,"resetPolicy":"yearly","lastResetKey":"2026"}',
        },
      ])
      await storeConfig(
        'sales_order',
        '{"pattern":"S-[0-9]","nextNumber":1,"resetPolicy":"yearly","lastResetKey":2026}'
      )
      await backend.invoke(
        'sequences:update',
        { type: 'sales_order', pattern: 'S-[0-9]', nextNumber: 2, resetPolicy: 'yearly' },
        ADMIN_WINDOW
      )
      expect(
        await backend.sql("SELECT value FROM settings WHERE key = 'sequence.config.sales_order'")
      ).toEqual([{ value: '{"pattern":"S-[0-9]","nextNumber":2,"resetPolicy":"yearly"}' }])
    })
  })
})
