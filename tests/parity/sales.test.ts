/**
 * Parity — sales documents (sales:*): quotes, sales orders, invoices,
 * payments, customer receipts, open invoices, the printable invoice and
 * the IPC guard.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 * Credit notes, the customer statement, AR aging, FX and the period lock
 * across documents live in sales-corners.test.ts.
 *
 * Customers, items and stock are SQL fixtures (sales-kit.ts). The clock
 * is frozen at T0 (2027-01-15T08:00:00Z, the same local year in every
 * zone), so document numbers end in /2027 and the default due date is
 * T0 + 30 days.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, DAY, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'
import { startWithHost } from './host-kit'
import {
  auditRows,
  auditTrail,
  CUST_A,
  CUST_B,
  CUST_GONE,
  count,
  DOC_KEYS,
  type DocShape,
  DUE30,
  doc,
  footprint,
  gl,
  guard,
  INVOICE_KEYS,
  type InvoiceShape,
  ITEM_A,
  ITEM_B,
  ITEM_DEL,
  ITEM_OFF,
  ITEM_SVC,
  insertCustomerRow,
  inv,
  journal,
  movementRows,
  NANOID,
  PAYMENT_KEYS,
  type PaymentShape,
  pay,
  STD_LINES,
  seedSales,
  seqConfig,
  snapshot,
  stockRows,
  WH,
} from './sales-kit'

vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('sales'))

const GUEST_WINDOW = 3

/** Every sales channel with a payload that passes validation. */
const SALES_PAYLOADS: Record<string, unknown> = {
  'sales:createCreditNote': { customerId: 'x', lines: [{ qty: '1', unitPrice: '1' }] },
  'sales:createInvoice': {
    customerId: 'x',
    currencyCode: 'IDR',
    lines: [{ itemId: 'i', qty: '1', unitPrice: '1' }],
  },
  'sales:createOrder': { customerId: 'x', currencyCode: 'IDR' },
  'sales:createQuote': { customerId: 'x', currencyCode: 'IDR' },
  'sales:deleteInvoice': { invoiceId: 'x' },
  'sales:deleteOrder': { id: 'x' },
  'sales:deleteQuote': { id: 'x' },
  'sales:generateInvoicePdf': { invoiceId: 'x' },
  'sales:getARAgings': {},
  'sales:getCreditNote': { id: 'x' },
  'sales:getCustomerStatement': { customerId: 'x' },
  'sales:getInvoice': { id: 'x' },
  'sales:getOrder': { id: 'x' },
  'sales:getQuote': { id: 'x' },
  'sales:getReturnableLines': { invoiceId: 'x' },
  'sales:listCreditNotes': {},
  'sales:listInvoicePayments': { invoiceId: 'x' },
  'sales:listInvoices': {},
  'sales:listOpenInvoices': { customerId: 'x' },
  'sales:listOrders': {},
  'sales:listQuotes': {},
  'sales:postCreditNote': { creditNoteId: 'x' },
  'sales:postInvoice': { invoiceId: 'x' },
  'sales:recordCustomerReceipt': {
    customerId: 'x',
    paidAtUtc: 1,
    cashAccountCode: '1100',
    allocations: [{ invoiceId: 'i', amount: '1' }],
  },
  'sales:recordPayment': { customerId: 'x', invoiceId: 'i', amount: '1', currencyCode: 'IDR' },
  'sales:updateInvoice': { invoiceId: 'x' },
  'sales:updateOrder': { id: 'x' },
  'sales:updateOrderStatus': { id: 'x', status: 'confirmed' },
  'sales:updateQuote': { id: 'x' },
  'sales:updateQuoteStatus': { id: 'x', status: 'sent' },
  'sales:voidCreditNote': { creditNoteId: 'x' },
  'sales:voidInvoice': { invoiceId: 'x' },
  'sales:voidPayment': { paymentId: 'x' },
}

/** Malformed decimal strings refused by the money / quantity schemas. */
const BAD_DECIMALS = [
  '',
  'abc',
  '1e5',
  '0x10',
  ' 1',
  '1.',
  '.5',
  '1234567890123456',
  '1.12345678901',
]

describe.each(BACKENDS)('sales ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''
  let dataDir = ''

  beforeEach(async () => {
    dataDir = await startWithHost(backend, 'sales')
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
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

  async function expectInvalid(channel: string, payloads: unknown[]) {
    const before = await footprint(backend)
    for (const p of payloads) {
      const res = await call(channel, p)
      expect(guard(res), `${channel} ${JSON.stringify(p)}`.slice(0, 300)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
    expect(await footprint(backend)).toEqual(before)
  }

  /** Calls `channel` and expects the error envelope; nothing may change. */
  async function expectRefused(
    channel: string,
    payload: unknown,
    code: string,
    message: string,
    sender: number = ADMIN_WINDOW
  ) {
    const before = await snapshot(backend)
    expect(await call(channel, payload, sender)).toEqual({ ok: false, code, message })
    expect(await snapshot(backend)).toEqual(before)
  }

  async function createQuote(extra: Record<string, unknown> = {}): Promise<DocShape> {
    const res = await ok('sales:createQuote', { customerId: CUST_A, currencyCode: 'IDR', ...extra })
    return res.quote as DocShape
  }

  async function createOrder(extra: Record<string, unknown> = {}): Promise<DocShape> {
    const res = await ok('sales:createOrder', { customerId: CUST_A, currencyCode: 'IDR', ...extra })
    return res.order as DocShape
  }

  async function createInvoice(extra: Record<string, unknown> = {}): Promise<InvoiceShape> {
    const res = await ok('sales:createInvoice', {
      customerId: CUST_A,
      currencyCode: 'IDR',
      lines: STD_LINES,
      ...extra,
    })
    return res.invoice as InvoiceShape
  }

  async function postedInvoice(extra: Record<string, unknown> = {}): Promise<InvoiceShape> {
    const created = await createInvoice(extra)
    const res = await ok('sales:postInvoice', { invoiceId: created.id })
    return res.invoice as InvoiceShape
  }

  async function payOk(invoice: InvoiceShape, amount: string, extra: Record<string, unknown> = {}) {
    const res = await ok('sales:recordPayment', {
      customerId: invoice.customerId,
      invoiceId: invoice.id,
      amount,
      currencyCode: invoice.currencyCode,
      ...extra,
    })
    return { payment: res.payment as PaymentShape, invoice: res.invoice as InvoiceShape }
  }

  async function docLineIds(table: string, column: string, id: string): Promise<string[]> {
    const rows = await backend.sql<{ id: string }>(
      `SELECT id FROM ${table} WHERE ${column} = ? ORDER BY rowid`,
      [id]
    )
    return rows.map((r) => r.id)
  }

  async function auditCount(): Promise<number> {
    return count(backend, 'audit_log')
  }

  /** The two quote lines most tests use: 3 × 999 @ 11 % and a 0 % shipping line. */
  const QUOTE_LINES = [
    { itemId: ITEM_A, description: 'Barang A', qty: '3', unitPrice: '999', taxRate: '11' },
    { description: 'Ongkir', qty: '1', unitPrice: '5000', taxRate: '0' },
  ]

  function quoteLines(ids: string[]) {
    return [
      {
        id: ids[0],
        itemId: ITEM_A,
        description: 'Barang A',
        qty: '3.0000',
        unitPrice: '999.0000',
        taxRate: '11',
        lineTotal: '3326.0000',
      },
      {
        id: ids[1],
        itemId: null,
        description: 'Ongkir',
        qty: '1.0000',
        unitPrice: '5000.0000',
        taxRate: '0',
        lineTotal: '5000.0000',
      },
    ]
  }

  // ── sales:createQuote ────────────────────────────────────────────────────

  describe('sales:createQuote', () => {
    it('creates a draft quote with lines, totals computed in main (IDR tax rounded down), numbered and audited', async () => {
      const res = await call('sales:createQuote', {
        customerId: CUST_A,
        currencyCode: 'IDR',
        lines: QUOTE_LINES,
        fxRateLockedAt: T0 - 5,
      })
      const quote = res.quote as DocShape
      expect(quote.id).toMatch(NANOID)
      // DPP at 11 % = 2 997 → 329.67 → 329 (rounded down to whole rupiah).
      const expected = doc({
        id: quote.id,
        documentNumber: 'SQ-001/2027',
        subtotal: '7997.0000',
        taxAmount: '329.0000',
        total: '8326.0000',
        fxRateLockedAt: T0 - 5,
      })
      expect(res).toEqual({ ok: true, quote: expected })
      expect(Object.keys(res)).toEqual(['ok', 'quote'])
      expect(Object.keys(quote)).toEqual(DOC_KEYS)
      expect(
        await backend.sql(
          `SELECT document_number, customer_id, currency_code, fx_rate_locked_at, subtotal, tax_amount, total, status,
                  issued_at_utc, created_by_user_id, created_at, updated_at, deleted_at FROM sales_quotes`
        )
      ).toEqual([
        {
          document_number: 'SQ-001/2027',
          customer_id: CUST_A,
          currency_code: 'IDR',
          fx_rate_locked_at: T0 - 5,
          subtotal: '7997.0000',
          tax_amount: '329.0000',
          total: '8326.0000',
          status: 'draft',
          issued_at_utc: null,
          created_by_user_id: rootId,
          created_at: T0,
          updated_at: T0,
          deleted_at: null,
        },
      ])
      const ids = await docLineIds('sales_quote_lines', 'sales_quote_id', quote.id)
      expect(
        await backend.sql(
          'SELECT id, sales_quote_id, item_id, description, qty, unit_price, tax_rate, line_total, sort_order FROM sales_quote_lines ORDER BY sort_order'
        )
      ).toEqual([
        {
          id: ids[0],
          sales_quote_id: quote.id,
          item_id: ITEM_A,
          description: 'Barang A',
          qty: '3.0000',
          unit_price: '999.0000',
          tax_rate: '11',
          line_total: '3326.0000',
          sort_order: 0,
        },
        {
          id: ids[1],
          sales_quote_id: quote.id,
          item_id: null,
          description: 'Ongkir',
          qty: '1.0000',
          unit_price: '5000.0000',
          tax_rate: '0',
          line_total: '5000.0000',
          sort_order: 1,
        },
      ])
      expect(await seqConfig(backend, 'sales_quote')).toEqual({
        pattern: 'SQ-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
      expect(await auditRows(backend, 'sales_quote')).toEqual([
        {
          actor: rootId,
          entity: 'sales_quote',
          entityId: quote.id,
          action: 'create',
          before: null,
          after: { ...expected, lines: quoteLines(ids) },
          ts: T0,
        },
      ])
      // No ledger, no stock.
      expect(await count(backend, 'journal_entries')).toBe(0)
      expect(await count(backend, 'stock_movements')).toBe(0)
      const second = await createQuote({ lines: QUOTE_LINES })
      expect(second.documentNumber).toBe('SQ-002/2027')
    })

    it('without lines keeps the legacy header totals (tax = |total − subtotal|)', async () => {
      const a = await createQuote({ subtotal: '100', total: '111.5' })
      expect([a.subtotal, a.taxAmount, a.total]).toEqual(['100.0000', '11.5000', '111.5000'])
      const b = await createQuote({ subtotal: '250.12345' })
      // total defaults to the subtotal; 4 dp half-up.
      expect([b.subtotal, b.taxAmount, b.total]).toEqual(['250.1235', '0.0000', '250.1235'])
      const c = await createQuote({})
      expect([c.subtotal, c.taxAmount, c.total]).toEqual(['0.0000', '0.0000', '0.0000'])
      // TS quirk: a total below the subtotal is accepted and the "tax" is the absolute gap.
      const d = await createQuote({ subtotal: '100', total: '90' })
      expect([d.subtotal, d.taxAmount, d.total]).toEqual(['100.0000', '10.0000', '90.0000'])
      // TS quirk: an empty lines array falls back to the legacy header totals.
      const e = await createQuote({ lines: [], subtotal: '7', total: '8' })
      expect([e.subtotal, e.taxAmount, e.total]).toEqual(['7.0000', '1.0000', '8.0000'])
      // Lines win over the header totals.
      const f = await createQuote({ lines: QUOTE_LINES, subtotal: '1', total: '1' })
      expect(f.total).toBe('8326.0000')
      expect(await count(backend, 'sales_quote_lines')).toBe(2)
      // A large header total.
      const g = await createQuote({ subtotal: '999999999999999.9999' })
      expect(g.total).toBe('999999999999999.9999')
    })

    it('refuses an unknown or deleted customer, an unknown / inactive item and an unknown currency', async () => {
      await expectRefused(
        'sales:createQuote',
        { customerId: 'ghost', currencyCode: 'IDR' },
        'SALES_NOT_FOUND',
        'customer_not_found: ghost'
      )
      await expectRefused(
        'sales:createQuote',
        { customerId: CUST_GONE, currencyCode: 'IDR' },
        'SALES_NOT_FOUND',
        `customer_not_found: ${CUST_GONE}`
      )
      const line = { description: 'x', qty: '1', unitPrice: '1', taxRate: '0' }
      await expectRefused(
        'sales:createQuote',
        { customerId: CUST_A, currencyCode: 'IDR', lines: [{ ...line, itemId: 'nope' }] },
        'SALES_NOT_FOUND',
        'item_not_found: nope'
      )
      await expectRefused(
        'sales:createQuote',
        { customerId: CUST_A, currencyCode: 'IDR', lines: [{ ...line, itemId: ITEM_DEL }] },
        'SALES_NOT_FOUND',
        `item_not_found: ${ITEM_DEL}`
      )
      await expectRefused(
        'sales:createQuote',
        { customerId: CUST_A, currencyCode: 'IDR', lines: [{ ...line, itemId: ITEM_OFF }] },
        'SALES_INVALID_INPUT',
        `item_inactive: ${ITEM_OFF}`
      )
      // The sequence is consumed inside the rolled-back transaction.
      await expectRefused(
        'sales:createQuote',
        { customerId: CUST_A, currencyCode: 'XYZ' },
        'SALES_INVALID_INPUT',
        'FOREIGN KEY constraint failed'
      )
      expect(await seqConfig(backend, 'sales_quote')).toBeNull()
      // A USD quote needs no FX rate (quotes lock none).
      const usd = await createQuote({ currencyCode: 'USD', lines: QUOTE_LINES })
      // Non-IDR tax: half-up to 2 dp (329.67).
      expect([usd.subtotal, usd.taxAmount, usd.total]).toEqual([
        '7997.0000',
        '329.6700',
        '8326.6700',
      ])
      expect(usd.documentNumber).toBe('SQ-001/2027')
    })

    it('rejects malformed requests', async () => {
      const base = { customerId: CUST_A, currencyCode: 'IDR' }
      const line = { description: 'x', qty: '1', unitPrice: '1', taxRate: '0' }
      await expectInvalid('sales:createQuote', [
        null,
        'x',
        {},
        { currencyCode: 'IDR' },
        { customerId: CUST_A },
        { ...base, customerId: '' },
        { ...base, customerId: 5 },
        { ...base, currencyCode: '' },
        { ...base, lines: 'x' },
        { ...base, lines: [{}] },
        { ...base, lines: Array.from({ length: 501 }, () => line) },
        { ...base, lines: [{ ...line, itemId: '' }] },
        { ...base, lines: [{ ...line, description: 'x'.repeat(501) }] },
        { ...base, lines: [{ ...line, description: undefined }] },
        { ...base, lines: [{ ...line, qty: '0' }] },
        { ...base, lines: [{ ...line, qty: '-1' }] },
        { ...base, lines: [{ ...line, qty: 1 }] },
        { ...base, lines: [{ ...line, unitPrice: '-1' }] },
        { ...base, lines: [{ ...line, taxRate: '100.0001' }] },
        { ...base, lines: [{ ...line, taxRate: '-1' }] },
        { ...base, lines: [{ ...line, taxRate: undefined }] },
        ...BAD_DECIMALS.map((v) => ({ ...base, lines: [{ ...line, qty: v }] })),
        ...BAD_DECIMALS.map((v) => ({ ...base, subtotal: v })),
        { ...base, subtotal: '-1' },
        { ...base, total: '-0.0001' },
        { ...base, subtotal: 100 },
        { ...base, fxRateLockedAt: -1 },
        { ...base, fxRateLockedAt: 1.5 },
        { ...base, fxRateLockedAt: '1' },
      ])
      // Boundaries that pass: 500 lines, a 500-char description, tax 100 %.
      const max = await createQuote({
        lines: Array.from({ length: 500 }, () => ({
          ...line,
          description: 'd'.repeat(500),
          taxRate: '100',
        })),
      })
      expect([max.subtotal, max.taxAmount, max.total]).toEqual([
        '500.0000',
        '500.0000',
        '1000.0000',
      ])
    })
  })

  // ── sales:updateQuoteStatus ──────────────────────────────────────────────

  describe('sales:updateQuoteStatus', () => {
    it('sends (stamping the issue date), accepts, and audits before/after', async () => {
      const quote = await createQuote({ lines: QUOTE_LINES })
      await backend.setNow(T0 + 60)
      const sent = await call('sales:updateQuoteStatus', { id: quote.id, status: 'sent' })
      const sentShape = { ...quote, status: 'sent', issuedAtUtc: T0 + 60, updatedAt: T0 + 60 }
      expect(sent).toEqual({ ok: true, quote: sentShape })
      expect(Object.keys(sent)).toEqual(['ok', 'quote'])
      await backend.setNow(T0 + 120)
      const accepted = await call('sales:updateQuoteStatus', { id: quote.id, status: 'accepted' })
      // Later transitions keep the issue date.
      const acceptedShape = { ...sentShape, status: 'accepted', updatedAt: T0 + 120 }
      expect(accepted).toEqual({ ok: true, quote: acceptedShape })
      const audit = (await auditRows(backend, 'sales_quote')).slice(1)
      expect(audit).toEqual([
        {
          actor: rootId,
          entity: 'sales_quote',
          entityId: quote.id,
          action: 'update',
          before: quote,
          after: sentShape,
          ts: T0 + 60,
        },
        {
          actor: rootId,
          entity: 'sales_quote',
          entityId: quote.id,
          action: 'update',
          before: sentShape,
          after: acceptedShape,
          ts: T0 + 120,
        },
      ])
      // accepted → invoiced is allowed through this channel too.
      const invoiced = await call('sales:updateQuoteStatus', { id: quote.id, status: 'invoiced' })
      expect((invoiced.quote as DocShape).status).toBe('invoiced')
      expect((invoiced.quote as DocShape).issuedAtUtc).toBe(T0 + 60)
    })

    it('follows the transition table; anything else is refused and changes nothing', async () => {
      const allowed: Record<string, string[]> = {
        draft: ['sent', 'rejected'],
        sent: ['accepted', 'rejected'],
        accepted: ['invoiced', 'rejected'],
        rejected: [],
        invoiced: [],
      }
      const path: Record<string, string[]> = {
        draft: [],
        sent: ['sent'],
        accepted: ['sent', 'accepted'],
        rejected: ['rejected'],
        invoiced: ['sent', 'accepted', 'invoiced'],
      }
      for (const from of Object.keys(allowed)) {
        for (const to of ['draft', 'sent', 'accepted', 'rejected', 'invoiced']) {
          const q = await createQuote()
          for (const step of path[from] as string[]) {
            await ok('sales:updateQuoteStatus', { id: q.id, status: step })
          }
          if ((allowed[from] as string[]).includes(to)) {
            const res = await call('sales:updateQuoteStatus', { id: q.id, status: to })
            expect((res.quote as DocShape).status, `${from} → ${to}`).toBe(to)
          } else {
            await expectRefused(
              'sales:updateQuoteStatus',
              { id: q.id, status: to },
              'SALES_INVALID_STATUS_TRANSITION',
              `invalid_status_transition: ${from} → ${to}`
            )
          }
        }
      }
    })

    it('answers SALES_NOT_FOUND for an unknown quote, but still moves a deleted one', async () => {
      await expectRefused(
        'sales:updateQuoteStatus',
        { id: 'ghost', status: 'sent' },
        'SALES_NOT_FOUND',
        'quote_not_found: ghost'
      )
      const q = await createQuote()
      await ok('sales:deleteQuote', { id: q.id })
      // TS quirk: the status channel ignores deleted_at and moves a soft-deleted quote.
      const res = await call('sales:updateQuoteStatus', { id: q.id, status: 'sent' })
      expect(res).toEqual({
        ok: true,
        quote: { ...q, status: 'sent', issuedAtUtc: T0, updatedAt: T0 },
      })
      expect(await call('sales:getQuote', { id: q.id })).toMatchObject({ code: 'SALES_NOT_FOUND' })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('sales:updateQuoteStatus', [
        {},
        { id: 'x' },
        { status: 'sent' },
        { id: '', status: 'sent' },
        { id: 'x', status: 'posted' },
        { id: 'x', status: 'SENT' },
        { id: 1, status: 'sent' },
      ])
    })
  })

  // ── sales:updateQuote ────────────────────────────────────────────────────

  describe('sales:updateQuote', () => {
    it('replaces the lines, recomputes totals and audits before/after with lines', async () => {
      const quote = await createQuote({ lines: QUOTE_LINES })
      const beforeIds = await docLineIds('sales_quote_lines', 'sales_quote_id', quote.id)
      await backend.setNow(T0 + 30)
      const res = await call('sales:updateQuote', {
        id: quote.id,
        customerId: CUST_B,
        lines: [
          { itemId: ITEM_B, description: 'B', qty: '1.5', unitPrice: '1000.333', taxRate: '12' },
        ],
      })
      // 1 500.4995 × 12 % = 180.05994 → 180; line total 1 680.4995.
      const after = doc({
        id: quote.id,
        documentNumber: 'SQ-001/2027',
        customerId: CUST_B,
        customerName: 'CV Beta',
        subtotal: '1500.4995',
        taxAmount: '180.0000',
        total: '1680.4995',
        updatedAt: T0 + 30,
      })
      expect(res).toEqual({ ok: true, quote: after })
      const ids = await docLineIds('sales_quote_lines', 'sales_quote_id', quote.id)
      expect(ids).toHaveLength(1)
      expect(beforeIds).not.toContain(ids[0])
      const newLines = [
        {
          id: ids[0],
          itemId: ITEM_B,
          description: 'B',
          qty: '1.5000',
          unitPrice: '1000.3330',
          taxRate: '12',
          lineTotal: '1680.4995',
        },
      ]
      expect(await call('sales:getQuote', { id: quote.id })).toEqual({
        ok: true,
        quote: after,
        lines: newLines,
      })
      expect((await auditRows(backend, 'sales_quote'))[1]).toEqual({
        actor: rootId,
        entity: 'sales_quote',
        entityId: quote.id,
        action: 'update',
        before: { ...quote, lines: quoteLines(beforeIds) },
        after: { ...after, lines: newLines },
        ts: T0 + 30,
      })
    })

    it('a currency change re-rounds the stored lines; an empty list clears them; no fields still audits', async () => {
      const quote = await createQuote({ lines: QUOTE_LINES })
      const usd = await call('sales:updateQuote', { id: quote.id, currencyCode: 'USD' })
      expect(usd.quote).toEqual({
        ...quote,
        currencyCode: 'USD',
        taxAmount: '329.6700',
        total: '8326.6700',
      })
      // TS quirk: the stored line totals keep the IDR rounding after a currency change.
      expect(
        (
          await backend.sql<{ line_total: string }>(
            'SELECT line_total FROM sales_quote_lines ORDER BY sort_order'
          )
        ).map((r) => r.line_total)
      ).toEqual(['3326.0000', '5000.0000'])
      const before = await auditCount()
      const same = await call('sales:updateQuote', { id: quote.id })
      expect(same).toEqual(usd)
      expect(await auditCount()).toBe(before + 1)
      const cleared = await call('sales:updateQuote', { id: quote.id, lines: [] })
      expect(cleared.quote).toMatchObject({
        subtotal: '0.0000',
        taxAmount: '0.0000',
        total: '0.0000',
      })
      expect(await count(backend, 'sales_quote_lines')).toBe(0)
      // A header-only quote changing currency keeps its totals.
      const legacy = await createQuote({ subtotal: '10', total: '11' })
      const moved = await call('sales:updateQuote', { id: legacy.id, currencyCode: 'USD' })
      expect(moved.quote).toMatchObject({
        subtotal: '10.0000',
        taxAmount: '1.0000',
        total: '11.0000',
      })
    })

    it('refuses a non-draft or unknown quote and a bad customer / item / currency', async () => {
      await expectRefused(
        'sales:updateQuote',
        { id: 'ghost' },
        'SALES_NOT_FOUND',
        'quote_not_found: ghost'
      )
      const sent = await createQuote()
      await ok('sales:updateQuoteStatus', { id: sent.id, status: 'sent' })
      await expectRefused(
        'sales:updateQuote',
        { id: sent.id, lines: [] },
        'SALES_NOT_DRAFT',
        'not_draft: sales_quote is sent'
      )
      const q = await createQuote()
      await expectRefused(
        'sales:updateQuote',
        { id: q.id, customerId: CUST_GONE },
        'SALES_NOT_FOUND',
        `customer_not_found: ${CUST_GONE}`
      )
      await expectRefused(
        'sales:updateQuote',
        {
          id: q.id,
          lines: [{ itemId: ITEM_OFF, description: '', qty: '1', unitPrice: '1', taxRate: '0' }],
        },
        'SALES_INVALID_INPUT',
        `item_inactive: ${ITEM_OFF}`
      )
      await expectRefused(
        'sales:updateQuote',
        { id: q.id, currencyCode: 'XYZ' },
        'SALES_INVALID_INPUT',
        'FOREIGN KEY constraint failed'
      )
    })

    it('rejects malformed requests', async () => {
      const line = { description: 'x', qty: '1', unitPrice: '1', taxRate: '0' }
      await expectInvalid('sales:updateQuote', [
        {},
        { id: '' },
        { id: 'x', customerId: '' },
        { id: 'x', currencyCode: '' },
        { id: 'x', lines: [{ ...line, qty: '0' }] },
        { id: 'x', lines: Array.from({ length: 501 }, () => line) },
        { id: 'x', lines: null },
      ])
    })
  })

  // ── sales:deleteQuote ────────────────────────────────────────────────────

  describe('sales:deleteQuote', () => {
    it('soft-deletes a draft or rejected quote, hides it and audits the deleted state', async () => {
      const quote = await createQuote({ lines: QUOTE_LINES })
      const ids = await docLineIds('sales_quote_lines', 'sales_quote_id', quote.id)
      await backend.setNow(T0 + 10)
      const res = await call('sales:deleteQuote', { id: quote.id })
      expect(res).toEqual({ ok: true })
      expect(
        await backend.sql('SELECT status, deleted_at, updated_at FROM sales_quotes WHERE id = ?', [
          quote.id,
        ])
      ).toEqual([{ status: 'draft', deleted_at: T0 + 10, updated_at: T0 + 10 }])
      // Lines stay for a restore.
      expect(await count(backend, 'sales_quote_lines')).toBe(2)
      expect((await auditRows(backend, 'sales_quote'))[1]).toEqual({
        actor: rootId,
        entity: 'sales_quote',
        entityId: quote.id,
        action: 'delete',
        before: { ...quote, lines: quoteLines(ids) },
        after: null,
        ts: T0 + 10,
      })
      expect(await call('sales:getQuote', { id: quote.id })).toEqual({
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: `quote_not_found: ${quote.id}`,
      })
      expect(await call('sales:listQuotes', {})).toEqual({ ok: true, quotes: [] })
      const rejected = await createQuote()
      await ok('sales:updateQuoteStatus', { id: rejected.id, status: 'rejected' })
      expect(await call('sales:deleteQuote', { id: rejected.id })).toEqual({ ok: true })
    })

    it('refuses sent / accepted / invoiced, unknown and already deleted quotes', async () => {
      await expectRefused(
        'sales:deleteQuote',
        { id: 'ghost' },
        'SALES_NOT_FOUND',
        'quote_not_found: ghost'
      )
      const q = await createQuote()
      await ok('sales:updateQuoteStatus', { id: q.id, status: 'sent' })
      await expectRefused(
        'sales:deleteQuote',
        { id: q.id },
        'SALES_NOT_DRAFT',
        'not_draft: quote is sent'
      )
      await ok('sales:updateQuoteStatus', { id: q.id, status: 'accepted' })
      await expectRefused(
        'sales:deleteQuote',
        { id: q.id },
        'SALES_NOT_DRAFT',
        'not_draft: quote is accepted'
      )
      await ok('sales:updateQuoteStatus', { id: q.id, status: 'invoiced' })
      await expectRefused(
        'sales:deleteQuote',
        { id: q.id },
        'SALES_NOT_DRAFT',
        'not_draft: quote has already been invoiced'
      )
      const d = await createQuote()
      await ok('sales:deleteQuote', { id: d.id })
      await expectRefused(
        'sales:deleteQuote',
        { id: d.id },
        'SALES_NOT_FOUND',
        `quote_not_found: ${d.id}`
      )
      await expectInvalid('sales:deleteQuote', [{}, { id: '' }, { id: 7 }])
    })
  })

  // ── sales:getQuote / sales:listQuotes ────────────────────────────────────

  describe('sales:getQuote', () => {
    it('returns the header and its lines in entry order; unknown → SALES_NOT_FOUND', async () => {
      const quote = await createQuote({ lines: QUOTE_LINES })
      const ids = await docLineIds('sales_quote_lines', 'sales_quote_id', quote.id)
      const res = await call('sales:getQuote', { id: quote.id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true, quote, lines: quoteLines(ids) })
      expect(Object.keys(res)).toEqual(['ok', 'quote', 'lines'])
      expect(Object.keys((res.lines as object[])[0] as object)).toEqual([
        'id',
        'itemId',
        'description',
        'qty',
        'unitPrice',
        'taxRate',
        'lineTotal',
      ])
      expect(await call('sales:getQuote', { id: 'ghost' })).toEqual({
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: 'quote_not_found: ghost',
      })
      await expectInvalid('sales:getQuote', [{}, { id: '' }, { id: null }])
    })
  })

  describe('sales:listQuotes', () => {
    it('lists newest first with lines; filters by status, customer, date, search; pages', async () => {
      const q1 = await createQuote({ lines: QUOTE_LINES })
      await backend.setNow(T0 + 100)
      const q2 = await createQuote({ customerId: CUST_B })
      await backend.setNow(T0 + 200)
      const q3 = await createQuote({ subtotal: '5' })
      await backend.setNow(T0 + 300)
      await ok('sales:updateQuoteStatus', { id: q1.id, status: 'sent' })
      const ids = await docLineIds('sales_quote_lines', 'sales_quote_id', q1.id)
      const q1Now = { ...q1, status: 'sent', issuedAtUtc: T0 + 300, updatedAt: T0 + 300 }
      const all = await call('sales:listQuotes', {})
      expect(all).toEqual({
        ok: true,
        quotes: [
          { ...q3, lines: [] },
          { ...q2, lines: [] },
          { ...q1Now, lines: quoteLines(ids) },
        ],
      })
      expect(Object.keys((all.quotes as object[])[0] as object)).toEqual([...DOC_KEYS, 'lines'])
      const idsOf = async (payload: unknown) =>
        ((await ok('sales:listQuotes', payload)).quotes as DocShape[]).map((q) => q.id)
      expect(await idsOf({ status: ['sent'] })).toEqual([q1.id])
      expect(await idsOf({ status: ['draft', 'sent'] })).toEqual([q3.id, q2.id, q1.id])
      expect(await idsOf({ status: [] })).toEqual([q3.id, q2.id, q1.id])
      expect(await idsOf({ customerId: CUST_B })).toEqual([q2.id])
      // The date range runs on coalesce(issued_at, created_at), inclusive.
      expect(await idsOf({ from: T0 + 100, to: T0 + 200 })).toEqual([q3.id, q2.id])
      expect(await idsOf({ from: T0 + 300 })).toEqual([q1.id])
      expect(await idsOf({ to: T0 + 99 })).toEqual([])
      expect(await idsOf({ search: 'beta' })).toEqual([q2.id])
      expect(await idsOf({ search: ' C-00 ' })).toEqual([q3.id, q2.id, q1.id])
      expect(await idsOf({ search: 'SQ-003' })).toEqual([q3.id])
      expect(await idsOf({ search: '%' })).toEqual([])
      expect(await idsOf({ search: '   ' })).toEqual([q3.id, q2.id, q1.id])
      // overdueOnly has no meaning for quotes and is ignored.
      expect(await idsOf({ overdueOnly: true })).toEqual([q3.id, q2.id, q1.id])
      expect(await idsOf({ limit: 1, offset: 1 })).toEqual([q2.id])
      expect(await idsOf({ limit: 0 })).toEqual([])
      expect(await idsOf({ offset: 5 })).toEqual([])
      expect(await idsOf({ customerId: 'nobody' })).toEqual([])
    })

    it('rejects malformed filters', async () => {
      await expectInvalid('sales:listQuotes', [
        null,
        { limit: -1 },
        { limit: 1.5 },
        { offset: -1 },
        { customerId: '' },
        { status: 'draft' },
        { status: [''] },
        { status: ['x'.repeat(21)] },
        { status: Array.from({ length: 11 }, () => 'draft') },
        { from: -1 },
        { to: 1.5 },
        { overdueOnly: 'yes' },
        { search: 'x'.repeat(101) },
      ])
    })
  })

  // ── sales orders ─────────────────────────────────────────────────────────

  describe('sales:createOrder', () => {
    it('creates a numbered draft order with lines and an audit row', async () => {
      const res = await call('sales:createOrder', {
        customerId: CUST_B,
        currencyCode: 'IDR',
        lines: QUOTE_LINES,
      })
      const order = res.order as DocShape
      const expected = doc({
        id: order.id,
        documentNumber: 'SO-001/2027',
        customerId: CUST_B,
        customerName: 'CV Beta',
        subtotal: '7997.0000',
        taxAmount: '329.0000',
        total: '8326.0000',
      })
      expect(res).toEqual({ ok: true, order: expected })
      expect(Object.keys(res)).toEqual(['ok', 'order'])
      expect(Object.keys(order)).toEqual(DOC_KEYS)
      const ids = await docLineIds('sales_order_lines', 'sales_order_id', order.id)
      expect(await call('sales:getOrder', { id: order.id })).toEqual({
        ok: true,
        order: expected,
        lines: quoteLines(ids),
      })
      expect(
        await backend.sql(
          'SELECT sort_order, line_total FROM sales_order_lines ORDER BY sort_order'
        )
      ).toEqual([
        { sort_order: 0, line_total: '3326.0000' },
        { sort_order: 1, line_total: '5000.0000' },
      ])
      expect(await seqConfig(backend, 'sales_order')).toEqual({
        pattern: 'SO-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
      expect(await auditRows(backend, 'sales_order')).toEqual([
        {
          actor: rootId,
          entity: 'sales_order',
          entityId: order.id,
          action: 'create',
          before: null,
          after: { ...expected, lines: quoteLines(ids) },
          ts: T0,
        },
      ])
      const legacy = await createOrder({ subtotal: '10', total: '12.5', fxRateLockedAt: 99 })
      expect(legacy).toEqual(
        doc({
          id: legacy.id,
          documentNumber: 'SO-002/2027',
          subtotal: '10.0000',
          taxAmount: '2.5000',
          total: '12.5000',
          fxRateLockedAt: 99,
        })
      )
    })

    it('refuses bad customers and items, writing nothing, and validates', async () => {
      await expectRefused(
        'sales:createOrder',
        { customerId: 'ghost', currencyCode: 'IDR' },
        'SALES_NOT_FOUND',
        'customer_not_found: ghost'
      )
      await expectRefused(
        'sales:createOrder',
        {
          customerId: CUST_A,
          currencyCode: 'IDR',
          lines: [{ itemId: ITEM_OFF, description: '', qty: '1', unitPrice: '1', taxRate: '0' }],
        },
        'SALES_INVALID_INPUT',
        `item_inactive: ${ITEM_OFF}`
      )
      await expectInvalid('sales:createOrder', [
        {},
        { customerId: CUST_A },
        { customerId: CUST_A, currencyCode: 'IDR', subtotal: '-5' },
        {
          customerId: CUST_A,
          currencyCode: 'IDR',
          lines: [{ description: 'x', qty: '1', unitPrice: '1' }],
        },
        { customerId: CUST_A, currencyCode: 'IDR', fxRateLockedAt: -2 },
      ])
    })
  })

  describe('sales:updateOrderStatus', () => {
    it('confirms (stamping the issue date), follows the table and audits', async () => {
      const order = await createOrder({ lines: QUOTE_LINES })
      await backend.setNow(T0 + 40)
      const res = await call('sales:updateOrderStatus', { id: order.id, status: 'confirmed' })
      const confirmed = { ...order, status: 'confirmed', issuedAtUtc: T0 + 40, updatedAt: T0 + 40 }
      expect(res).toEqual({ ok: true, order: confirmed })
      expect((await auditRows(backend, 'sales_order'))[1]).toEqual({
        actor: rootId,
        entity: 'sales_order',
        entityId: order.id,
        action: 'update',
        before: order,
        after: confirmed,
        ts: T0 + 40,
      })
      const allowed: Record<string, string[]> = {
        draft: ['confirmed', 'cancelled'],
        confirmed: ['invoiced', 'cancelled'],
        invoiced: [],
        cancelled: [],
      }
      const path: Record<string, string[]> = {
        draft: [],
        confirmed: ['confirmed'],
        invoiced: ['confirmed', 'invoiced'],
        cancelled: ['cancelled'],
      }
      for (const from of Object.keys(allowed)) {
        for (const to of ['draft', 'confirmed', 'invoiced', 'cancelled']) {
          const o = await createOrder()
          for (const step of path[from] as string[]) {
            await ok('sales:updateOrderStatus', { id: o.id, status: step })
          }
          if ((allowed[from] as string[]).includes(to)) {
            expect(
              ((await call('sales:updateOrderStatus', { id: o.id, status: to })).order as DocShape)
                .status
            ).toBe(to)
          } else {
            await expectRefused(
              'sales:updateOrderStatus',
              { id: o.id, status: to },
              'SALES_INVALID_STATUS_TRANSITION',
              `invalid_status_transition: ${from} → ${to}`
            )
          }
        }
      }
      await expectRefused(
        'sales:updateOrderStatus',
        { id: 'ghost', status: 'confirmed' },
        'SALES_NOT_FOUND',
        'sales_order_not_found: ghost'
      )
      await expectInvalid('sales:updateOrderStatus', [
        {},
        { id: 'x', status: 'sent' },
        { id: '', status: 'confirmed' },
        { id: 'x' },
      ])
    })
  })

  describe('sales:updateOrder', () => {
    it('edits a draft order and audits before/after with lines; refuses non-drafts', async () => {
      const order = await createOrder({ lines: QUOTE_LINES })
      const beforeIds = await docLineIds('sales_order_lines', 'sales_order_id', order.id)
      await backend.setNow(T0 + 5)
      const res = await call('sales:updateOrder', {
        id: order.id,
        lines: [{ description: 'Jasa', qty: '2', unitPrice: '0.125', taxRate: '11' }],
      })
      // DPP 0.25 × 11 % = 0.0275 → 0 rupiah.
      const after = {
        ...order,
        subtotal: '0.2500',
        taxAmount: '0.0000',
        total: '0.2500',
        updatedAt: T0 + 5,
      }
      expect(res).toEqual({ ok: true, order: after })
      expect(Object.keys(res)).toEqual(['ok', 'order'])
      const ids = await docLineIds('sales_order_lines', 'sales_order_id', order.id)
      const lines = [
        {
          id: ids[0],
          itemId: null,
          description: 'Jasa',
          qty: '2.0000',
          unitPrice: '0.1250',
          taxRate: '11',
          lineTotal: '0.2500',
        },
      ]
      expect((await auditRows(backend, 'sales_order'))[1]).toEqual({
        actor: rootId,
        entity: 'sales_order',
        entityId: order.id,
        action: 'update',
        before: { ...order, lines: quoteLines(beforeIds) },
        after: { ...after, lines },
        ts: T0 + 5,
      })
      await expectRefused(
        'sales:updateOrder',
        { id: 'ghost' },
        'SALES_NOT_FOUND',
        'sales_order_not_found: ghost'
      )
      await ok('sales:updateOrderStatus', { id: order.id, status: 'cancelled' })
      await expectRefused(
        'sales:updateOrder',
        { id: order.id, customerId: CUST_B },
        'SALES_NOT_DRAFT',
        'not_draft: sales_order is cancelled'
      )
      await expectInvalid('sales:updateOrder', [{}, { id: '' }, { id: 'x', lines: [{}] }])
    })
  })

  describe('sales:deleteOrder', () => {
    it('soft-deletes a draft order and audits; refuses others', async () => {
      const order = await createOrder({ lines: QUOTE_LINES })
      const ids = await docLineIds('sales_order_lines', 'sales_order_id', order.id)
      expect(await call('sales:deleteOrder', { id: order.id })).toEqual({ ok: true })
      expect(await backend.sql('SELECT deleted_at, updated_at FROM sales_orders')).toEqual([
        { deleted_at: T0, updated_at: T0 },
      ])
      expect((await auditRows(backend, 'sales_order'))[1]).toEqual({
        actor: rootId,
        entity: 'sales_order',
        entityId: order.id,
        action: 'delete',
        before: { ...order, lines: quoteLines(ids) },
        after: null,
        ts: T0,
      })
      expect(await call('sales:getOrder', { id: order.id })).toEqual({
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: `sales_order_not_found: ${order.id}`,
      })
      expect(await call('sales:listOrders', {})).toEqual({ ok: true, orders: [] })
      await expectRefused(
        'sales:deleteOrder',
        { id: order.id },
        'SALES_NOT_FOUND',
        `sales_order_not_found: ${order.id}`
      )
      const confirmed = await createOrder()
      await ok('sales:updateOrderStatus', { id: confirmed.id, status: 'confirmed' })
      await expectRefused(
        'sales:deleteOrder',
        { id: confirmed.id },
        'SALES_NOT_DRAFT',
        'not_draft: sales_order is confirmed'
      )
      await expectInvalid('sales:deleteOrder', [{}, { id: '' }])
    })
  })

  describe('sales:getOrder / sales:listOrders', () => {
    it('gets with lines; lists newest first with filters and paging', async () => {
      const o1 = await createOrder({ lines: QUOTE_LINES })
      await backend.setNow(T0 + 10)
      const o2 = await createOrder({ customerId: CUST_B })
      await ok('sales:updateOrderStatus', { id: o2.id, status: 'confirmed' })
      const o2Now = { ...o2, status: 'confirmed', issuedAtUtc: T0 + 10 }
      const ids = await docLineIds('sales_order_lines', 'sales_order_id', o1.id)
      const res = await call('sales:listOrders', {}, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        orders: [
          { ...o2Now, lines: [] },
          { ...o1, lines: quoteLines(ids) },
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'orders'])
      const idsOf = async (payload: unknown) =>
        ((await ok('sales:listOrders', payload)).orders as DocShape[]).map((o) => o.id)
      expect(await idsOf({ status: ['confirmed'] })).toEqual([o2.id])
      expect(await idsOf({ customerId: CUST_A })).toEqual([o1.id])
      expect(await idsOf({ search: 'SO-001' })).toEqual([o1.id])
      expect(await idsOf({ from: T0 + 1 })).toEqual([o2.id])
      expect(await idsOf({ limit: 1 })).toEqual([o2.id])
      expect(await idsOf({ offset: 1 })).toEqual([o1.id])
      expect(await call('sales:getOrder', { id: 'ghost' })).toEqual({
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: 'sales_order_not_found: ghost',
      })
      await expectInvalid('sales:getOrder', [{}, { id: '' }])
      await expectInvalid('sales:listOrders', [
        { limit: -1 },
        { status: [1] },
        { search: 'x'.repeat(101) },
      ])
    })
  })

  // ── invoices ─────────────────────────────────────────────────────────────

  /** The two stored lines of a STD_LINES invoice (rowid order). */
  async function stdLines(invoiceId: string, ccy = 'IDR', lockedAt: number | null = null) {
    const ids = await docLineIds('sales_invoice_lines', 'sales_invoice_id', invoiceId)
    const line = (
      id: string | undefined,
      itemId: string,
      qty: string,
      unitPrice: string,
      lineTotal: string
    ) => ({
      id,
      salesInvoiceId: invoiceId,
      itemId,
      qty,
      unitPrice,
      lineTotal,
      taxRate: '11',
      currencyCode: ccy,
      fxRateLockedAt: lockedAt,
    })
    return [
      line(ids[0], ITEM_A, '2.0000', '15000.0000', '33300.0000'),
      line(ids[1], ITEM_B, '1.0000', '10000.0000', '11100.0000'),
    ]
  }

  function std(id: string, extra: Partial<InvoiceShape> = {}): InvoiceShape {
    return inv({
      id,
      documentNumber: 'INV-001/2027',
      subtotal: '40000.0000',
      taxAmount: '4400.0000',
      total: '44400.0000',
      ...extra,
    })
  }

  describe('sales:createInvoice', () => {
    it('creates a numbered draft (document-level PPN, due = issued + 30 days) and audits it with its lines', async () => {
      const res = await call('sales:createInvoice', {
        customerId: CUST_A,
        currencyCode: 'IDR',
        lines: STD_LINES,
      })
      const invoice = res.invoice as InvoiceShape
      expect(invoice.id).toMatch(NANOID)
      const expected = std(invoice.id)
      expect(res).toEqual({ ok: true, invoice: expected })
      expect(Object.keys(res)).toEqual(['ok', 'invoice'])
      expect(Object.keys(invoice)).toEqual(INVOICE_KEYS)
      expect(
        await backend.sql(
          `SELECT document_number, customer_id, sales_order_id, sales_quote_id, currency_code, fx_rate_locked_at,
                  fx_rate_locked, subtotal, tax_amount, total, status, issued_at_utc, posted_at_utc, due_at_utc,
                  voided_at_utc, deleted_at, created_by_user_id, created_at, updated_at, delivery_order_id, salesperson_id
           FROM sales_invoices`
        )
      ).toEqual([
        {
          document_number: 'INV-001/2027',
          customer_id: CUST_A,
          sales_order_id: null,
          sales_quote_id: null,
          currency_code: 'IDR',
          fx_rate_locked_at: null,
          fx_rate_locked: '1',
          subtotal: '40000.0000',
          tax_amount: '4400.0000',
          total: '44400.0000',
          status: 'draft',
          issued_at_utc: T0,
          posted_at_utc: null,
          due_at_utc: DUE30,
          voided_at_utc: null,
          deleted_at: null,
          created_by_user_id: rootId,
          created_at: T0,
          updated_at: T0,
          delivery_order_id: null,
          salesperson_id: null,
        },
      ])
      const lines = await stdLines(invoice.id)
      expect(await call('sales:getInvoice', { id: invoice.id })).toEqual({
        ok: true,
        invoice: expected,
        lines,
      })
      expect(await seqConfig(backend, 'sales_invoice')).toEqual({
        pattern: 'INV-[0-999]/[YYYY]',
        nextNumber: 2,
        resetPolicy: 'yearly',
        lastResetKey: '2027',
      })
      expect(await auditRows(backend, 'sales_invoice')).toEqual([
        {
          actor: rootId,
          entity: 'sales_invoice',
          entityId: invoice.id,
          action: 'create',
          before: null,
          after: { ...expected, lines },
          ts: T0,
        },
      ])
      // A draft touches neither the ledger nor the stock.
      expect(await count(backend, 'journal_entries')).toBe(0)
      expect(await stockRows(backend)).toEqual([
        { item_id: ITEM_A, warehouse_id: WH, qty: '100.0000', avg_cost: '1000.5000' },
        { item_id: ITEM_B, warehouse_id: WH, qty: '10.0000', avg_cost: '2500.0000' },
      ])
    })

    it('derives the due date from the customer terms and the document date; copies the salesperson', async () => {
      const b = await createInvoice({ customerId: CUST_B })
      expect([b.issuedAtUtc, b.dueAtUtc, b.customerName]).toEqual([T0, T0 + 14 * DAY, 'CV Beta'])
      const dated = await createInvoice({ issuedAtUtc: T0 - 10 * DAY })
      expect([dated.issuedAtUtc, dated.dueAtUtc]).toEqual([T0 - 10 * DAY, T0 + 20 * DAY])
      const explicit = await createInvoice({ issuedAtUtc: 0, dueAtUtc: 5 })
      expect([explicit.issuedAtUtc, explicit.dueAtUtc]).toEqual([0, 5])
      await insertCustomerRow(backend, {
        id: 'cust-sp',
        code: 'C-010',
        name: 'PT Sales',
        terms: 0,
        salespersonId: 'sp-1',
      })
      const sp = await createInvoice({ customerId: 'cust-sp' })
      expect(sp.dueAtUtc).toBe(T0)
      expect(
        await backend.sql('SELECT salesperson_id FROM sales_invoices WHERE id = ?', [sp.id])
      ).toEqual([{ salesperson_id: 'sp-1' }])
      expect([b, dated, explicit, sp].map((i) => i.documentNumber)).toEqual([
        'INV-001/2027',
        'INV-002/2027',
        'INV-003/2027',
        'INV-004/2027',
      ])
    })

    it('rounds lines half-up to 4 dp, IDR tax down per rate group, and carries large values exactly', async () => {
      const r = await createInvoice({
        lines: [
          { itemId: ITEM_A, qty: '1.00005', unitPrice: '0.33335', taxRate: '11' },
          { itemId: ITEM_B, qty: '3', unitPrice: '333.3333', taxRate: '11' },
          { itemId: ITEM_SVC, qty: '1', unitPrice: '99.99', taxRate: '12' },
          { itemId: ITEM_SVC, qty: '1', unitPrice: '10' },
        ],
      })
      // The subtotal sums the UNROUNDED line amounts (0.3333666675 + 999.9999 + 99.99 + 10).
      // Rate 11: DPP 1000.3332666… × 11 % = 110.036… → 110.
      // Rate 12: 99.99 × 12 % = 11.9988 → 11. The no-rate line has no tax.
      expect([r.subtotal, r.taxAmount, r.total]).toEqual(['1110.3233', '121.0000', '1231.3233'])
      expect(
        await backend.sql(
          'SELECT qty, unit_price, line_total, tax_rate FROM sales_invoice_lines ORDER BY rowid'
        )
      ).toEqual([
        { qty: '1.0001', unit_price: '0.3334', line_total: '0.3334', tax_rate: '11' },
        { qty: '3.0000', unit_price: '333.3333', line_total: '1109.9999', tax_rate: '11' },
        { qty: '1.0000', unit_price: '99.9900', line_total: '110.9900', tax_rate: '12' },
        { qty: '1.0000', unit_price: '10.0000', line_total: '10.0000', tax_rate: '0' },
      ])
      const big = await createInvoice({
        lines: [{ itemId: ITEM_SVC, qty: '1', unitPrice: '999999999999999.9999', taxRate: '11' }],
      })
      expect([big.subtotal, big.taxAmount, big.total, big.totalBase]).toEqual([
        '999999999999999.9999',
        '109999999999999.0000',
        '1109999999999998.9999',
        '1109999999999998.9999',
      ])
    })

    it('raises from a confirmed order and an accepted quote, consuming both', async () => {
      const order = await createOrder()
      await ok('sales:updateOrderStatus', { id: order.id, status: 'confirmed' })
      const quote = await createQuote()
      await ok('sales:updateQuoteStatus', { id: quote.id, status: 'sent' })
      await ok('sales:updateQuoteStatus', { id: quote.id, status: 'accepted' })
      await backend.setNow(T0 + 9)
      const invoice = await createInvoice({ salesOrderId: order.id, salesQuoteId: quote.id })
      expect([invoice.salesOrderId, invoice.salesQuoteId]).toEqual([order.id, quote.id])
      expect(await backend.sql('SELECT status, updated_at FROM sales_orders')).toEqual([
        { status: 'invoiced', updated_at: T0 + 9 },
      ])
      expect(await backend.sql('SELECT status, updated_at FROM sales_quotes')).toEqual([
        { status: 'invoiced', updated_at: T0 + 9 },
      ])
      // Consuming the order / quote writes no audit row of its own.
      expect(await auditTrail(backend)).toEqual([
        'sales_order:create',
        'sales_order:update',
        'sales_quote:create',
        'sales_quote:update',
        'sales_quote:update',
        'sales_invoice:create',
      ])
    })

    it('checks the customer, items, order, quote and FX rate in that order, writing nothing', async () => {
      const req = { customerId: CUST_A, currencyCode: 'IDR', lines: STD_LINES }
      await expectRefused(
        'sales:createInvoice',
        { ...req, customerId: CUST_GONE, lines: [{ itemId: 'nope', qty: '1', unitPrice: '1' }] },
        'SALES_NOT_FOUND',
        `customer_not_found: ${CUST_GONE}`
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, lines: [...STD_LINES, { itemId: 'nope', qty: '1', unitPrice: '1' }] },
        'SALES_NOT_FOUND',
        'item_not_found: nope'
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, lines: [{ itemId: ITEM_OFF, qty: '1', unitPrice: '1' }] },
        'SALES_INVALID_INPUT',
        `item_inactive: ${ITEM_OFF}`
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, lines: [{ itemId: ITEM_DEL, qty: '1', unitPrice: '1' }] },
        'SALES_NOT_FOUND',
        `item_not_found: ${ITEM_DEL}`
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, salesOrderId: 'ghost' },
        'SALES_NOT_FOUND',
        'sales_order_not_found: ghost'
      )
      const draftOrder = await createOrder()
      await expectRefused(
        'sales:createInvoice',
        { ...req, salesOrderId: draftOrder.id },
        'SALES_INVALID_STATUS_TRANSITION',
        'invalid_status_transition: draft → invoiced'
      )
      const otherOrder = await createOrder({ customerId: CUST_B, currencyCode: 'USD' })
      await ok('sales:updateOrderStatus', { id: otherOrder.id, status: 'confirmed' })
      await expectRefused(
        'sales:createInvoice',
        { ...req, salesOrderId: otherOrder.id },
        'SALES_INVALID_INPUT',
        'sales_order_customer_mismatch: invoice customer differs from the order'
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, customerId: CUST_B, salesOrderId: otherOrder.id },
        'SALES_INVALID_INPUT',
        'sales_order_currency_mismatch: invoice currency differs from the order'
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, salesQuoteId: 'ghost' },
        'SALES_NOT_FOUND',
        'quote_not_found: ghost'
      )
      const quote = await createQuote({ customerId: CUST_B })
      await expectRefused(
        'sales:createInvoice',
        { ...req, salesQuoteId: quote.id },
        'SALES_INVALID_INPUT',
        'quote_customer_mismatch: invoice customer differs from the quote'
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, customerId: CUST_B, salesQuoteId: quote.id },
        'SALES_INVALID_STATUS_TRANSITION',
        'invalid_status_transition: draft → invoiced'
      )
      // A failing quote check rolls the already-consumed order back.
      const confirmed = await createOrder()
      await ok('sales:updateOrderStatus', { id: confirmed.id, status: 'confirmed' })
      await expectRefused(
        'sales:createInvoice',
        { ...req, salesOrderId: confirmed.id, salesQuoteId: 'ghost' },
        'SALES_NOT_FOUND',
        'quote_not_found: ghost'
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, currencyCode: 'USD' },
        'SALES_FX_RATE_MISSING',
        'fx_rate_missing: no USD->IDR rate; pass fxRateLocked'
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, fxRateLocked: '2' },
        'SALES_INVALID_INPUT',
        'invalid_fx_rate: base-currency documents must use rate 1'
      )
      await expectRefused(
        'sales:createInvoice',
        { ...req, currencyCode: 'XYZ', fxRateLocked: '2' },
        'SALES_INVALID_INPUT',
        'FOREIGN KEY constraint failed'
      )
      expect(await seqConfig(backend, 'sales_invoice')).toBeNull()
      // An explicit IDR rate of 1 is fine.
      const one = await createInvoice({ fxRateLocked: '1.000' })
      expect(one.fxRateLocked).toBe('1')
    })

    it('locks an explicit foreign rate and stamps it', async () => {
      const usd = await createInvoice({ currencyCode: 'USD', fxRateLocked: '15000.50' })
      expect(usd).toEqual(
        std(usd.id, {
          currencyCode: 'USD',
          fxRateLocked: '15000.5',
          fxRateLockedAt: T0,
          totalBase: '666022200.0000',
          taxAmountBase: '66002200.0000',
          balanceDueBase: '666022200.0000',
        })
      )
      expect(await call('sales:getInvoice', { id: usd.id })).toEqual({
        ok: true,
        invoice: usd,
        lines: await stdLines(usd.id, 'USD', T0),
      })
      const stamped = await createInvoice({
        currencyCode: 'USD',
        fxRateLocked: '2',
        fxRateLockedAt: 77,
      })
      expect([stamped.fxRateLockedAt, stamped.totalBase]).toEqual([77, '88800.0000'])
    })

    it('rejects malformed requests', async () => {
      const base = { customerId: CUST_A, currencyCode: 'IDR', lines: STD_LINES }
      const line = { itemId: ITEM_A, qty: '1', unitPrice: '1' }
      await expectInvalid('sales:createInvoice', [
        {},
        { ...base, lines: undefined },
        { ...base, lines: [] },
        { ...base, lines: Array.from({ length: 501 }, () => line) },
        { ...base, customerId: '' },
        { ...base, currencyCode: '' },
        { ...base, currencyCode: 1 },
        { ...base, salesOrderId: '' },
        { ...base, salesQuoteId: '' },
        { ...base, fxRateLocked: '0' },
        { ...base, fxRateLocked: '-1' },
        { ...base, fxRateLocked: 1 },
        { ...base, fxRateLockedAt: -1 },
        { ...base, issuedAtUtc: -1 },
        { ...base, issuedAtUtc: 1.5 },
        { ...base, dueAtUtc: '5' },
        { ...base, lines: [{ ...line, itemId: undefined }] },
        { ...base, lines: [{ ...line, itemId: '' }] },
        { ...base, lines: [{ ...line, qty: '0' }] },
        { ...base, lines: [{ ...line, qty: '-0' }] },
        { ...base, lines: [{ ...line, unitPrice: '-1' }] },
        { ...base, lines: [{ ...line, unitPrice: undefined }] },
        { ...base, lines: [{ ...line, taxRate: '101' }] },
        { ...base, lines: [{ ...line, taxRate: '' }] },
        ...BAD_DECIMALS.map((v) => ({ ...base, lines: [{ ...line, unitPrice: v }] })),
      ])
    })
  })

  describe('sales:updateInvoice', () => {
    it('replaces lines, re-derives the due date for a new customer and audits before/after with lines', async () => {
      const invoice = await createInvoice()
      const beforeLines = await stdLines(invoice.id)
      await backend.setNow(T0 + 50)
      const res = await call('sales:updateInvoice', {
        invoiceId: invoice.id,
        customerId: CUST_B,
        lines: [{ itemId: ITEM_SVC, qty: '4', unitPrice: '2500', taxRate: '12' }],
      })
      const after = inv({
        id: invoice.id,
        documentNumber: 'INV-001/2027',
        customerId: CUST_B,
        customerName: 'CV Beta',
        subtotal: '10000.0000',
        taxAmount: '1200.0000',
        total: '11200.0000',
        dueAtUtc: T0 + 14 * DAY,
        updatedAt: T0 + 50,
      })
      expect(res).toEqual({ ok: true, invoice: after })
      expect(Object.keys(res)).toEqual(['ok', 'invoice'])
      const ids = await docLineIds('sales_invoice_lines', 'sales_invoice_id', invoice.id)
      const lines = [
        {
          id: ids[0],
          salesInvoiceId: invoice.id,
          itemId: ITEM_SVC,
          qty: '4.0000',
          unitPrice: '2500.0000',
          lineTotal: '11200.0000',
          taxRate: '12',
          currencyCode: 'IDR',
          fxRateLockedAt: null,
        },
      ]
      expect(await call('sales:getInvoice', { id: invoice.id })).toEqual({
        ok: true,
        invoice: after,
        lines,
      })
      expect((await auditRows(backend, 'sales_invoice'))[1]).toEqual({
        actor: rootId,
        entity: 'sales_invoice',
        entityId: invoice.id,
        action: 'update',
        before: { ...invoice, lines: beforeLines },
        after: { ...after, lines },
        ts: T0 + 50,
      })
    })

    it('keeps omitted fields; a new date re-derives the due date unless one is given; lines get new ids', async () => {
      const invoice = await createInvoice({ customerId: CUST_B })
      const oldIds = await docLineIds('sales_invoice_lines', 'sales_invoice_id', invoice.id)
      const same = await call('sales:updateInvoice', { invoiceId: invoice.id })
      expect(same).toEqual({ ok: true, invoice })
      // TS quirk: even an empty update deletes and re-inserts the lines (new ids) and audits.
      const newIds = await docLineIds('sales_invoice_lines', 'sales_invoice_id', invoice.id)
      expect(newIds).toHaveLength(2)
      expect(newIds.some((id) => oldIds.includes(id))).toBe(false)
      expect(await auditTrail(backend)).toEqual(['sales_invoice:create', 'sales_invoice:update'])
      const dated = await call('sales:updateInvoice', {
        invoiceId: invoice.id,
        issuedAtUtc: T0 + DAY,
      })
      expect(dated.invoice).toMatchObject({ issuedAtUtc: T0 + DAY, dueAtUtc: T0 + 15 * DAY })
      const both = await call('sales:updateInvoice', {
        invoiceId: invoice.id,
        issuedAtUtc: T0 + 2 * DAY,
        dueAtUtc: T0 + 3 * DAY,
      })
      expect(both.invoice).toMatchObject({ issuedAtUtc: T0 + 2 * DAY, dueAtUtc: T0 + 3 * DAY })
      const dueOnly = await call('sales:updateInvoice', { invoiceId: invoice.id, dueAtUtc: 1 })
      expect(dueOnly.invoice).toMatchObject({ issuedAtUtc: T0 + 2 * DAY, dueAtUtc: 1 })
    })

    it('links, switches and unlinks a sales order, releasing the old one', async () => {
      const o1 = await createOrder()
      const o2 = await createOrder()
      for (const o of [o1, o2])
        await ok('sales:updateOrderStatus', { id: o.id, status: 'confirmed' })
      const invoice = await createInvoice()
      await backend.setNow(T0 + 1)
      const linked = await call('sales:updateInvoice', {
        invoiceId: invoice.id,
        salesOrderId: o1.id,
      })
      expect((linked.invoice as InvoiceShape).salesOrderId).toBe(o1.id)
      const statuses = async () =>
        backend.sql('SELECT id, status, updated_at FROM sales_orders ORDER BY rowid')
      expect(await statuses()).toEqual([
        { id: o1.id, status: 'invoiced', updated_at: T0 + 1 },
        { id: o2.id, status: 'confirmed', updated_at: T0 },
      ])
      await backend.setNow(T0 + 2)
      await ok('sales:updateInvoice', { invoiceId: invoice.id, salesOrderId: o2.id })
      expect(await statuses()).toEqual([
        { id: o1.id, status: 'confirmed', updated_at: T0 + 2 },
        { id: o2.id, status: 'invoiced', updated_at: T0 + 2 },
      ])
      await backend.setNow(T0 + 3)
      const unlinked = await call('sales:updateInvoice', {
        invoiceId: invoice.id,
        salesOrderId: null,
      })
      expect((unlinked.invoice as InvoiceShape).salesOrderId).toBeNull()
      expect(await statuses()).toEqual([
        { id: o1.id, status: 'confirmed', updated_at: T0 + 2 },
        { id: o2.id, status: 'confirmed', updated_at: T0 + 3 },
      ])
      // A linked order must keep matching the invoice's customer and currency.
      await ok('sales:updateInvoice', { invoiceId: invoice.id, salesOrderId: o1.id })
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: invoice.id, customerId: CUST_B },
        'SALES_INVALID_INPUT',
        'sales_order_customer_mismatch: invoice customer differs from the order'
      )
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: invoice.id, currencyCode: 'USD', fxRateLocked: '3' },
        'SALES_INVALID_INPUT',
        'sales_order_currency_mismatch: invoice currency differs from the order'
      )
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: invoice.id, salesOrderId: 'ghost' },
        'SALES_NOT_FOUND',
        'sales_order_not_found: ghost'
      )
    })

    it('re-locks the rate on a currency change or an explicit rate', async () => {
      const invoice = await createInvoice()
      await backend.setNow(T0 + 7)
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: invoice.id, currencyCode: 'USD' },
        'SALES_FX_RATE_MISSING',
        'fx_rate_missing: no USD->IDR rate; pass fxRateLocked'
      )
      const usd = await call('sales:updateInvoice', {
        invoiceId: invoice.id,
        currencyCode: 'USD',
        fxRateLocked: '16000',
      })
      expect(usd.invoice).toMatchObject({
        currencyCode: 'USD',
        fxRateLocked: '16000',
        fxRateLockedAt: T0 + 7,
        totalBase: '710400000.0000',
      })
      expect(
        await backend.sql(
          'SELECT DISTINCT currency_code, fx_rate_locked_at FROM sales_invoice_lines'
        )
      ).toEqual([{ currency_code: 'USD', fx_rate_locked_at: T0 + 7 }])
      await backend.setNow(T0 + 8)
      const kept = await call('sales:updateInvoice', { invoiceId: invoice.id, issuedAtUtc: T0 })
      expect(kept.invoice).toMatchObject({ fxRateLocked: '16000', fxRateLockedAt: T0 + 7 })
      const back = await call('sales:updateInvoice', { invoiceId: invoice.id, currencyCode: 'IDR' })
      expect(back.invoice).toMatchObject({
        currencyCode: 'IDR',
        fxRateLocked: '1',
        fxRateLockedAt: null,
      })
    })

    it('refuses unknown, deleted and non-draft invoices and bad references', async () => {
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: 'ghost' },
        'SALES_NOT_FOUND',
        'invoice_not_found: ghost'
      )
      const deleted = await createInvoice()
      await ok('sales:deleteInvoice', { invoiceId: deleted.id })
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: deleted.id },
        'SALES_NOT_FOUND',
        `invoice_not_found: ${deleted.id}`
      )
      const posted = await postedInvoice()
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: posted.id },
        'SALES_NOT_DRAFT',
        'not_draft: invoice is posted'
      )
      const draft = await createInvoice()
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: draft.id, customerId: CUST_GONE },
        'SALES_NOT_FOUND',
        `customer_not_found: ${CUST_GONE}`
      )
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: draft.id, lines: [{ itemId: ITEM_OFF, qty: '1', unitPrice: '1' }] },
        'SALES_INVALID_INPUT',
        `item_inactive: ${ITEM_OFF}`
      )
      const quote = await createQuote()
      for (const s of ['sent', 'accepted'])
        await ok('sales:updateQuoteStatus', { id: quote.id, status: s })
      const fromQuote = await createInvoice({ salesQuoteId: quote.id })
      await expectRefused(
        'sales:updateInvoice',
        { invoiceId: fromQuote.id, customerId: CUST_B },
        'SALES_INVALID_INPUT',
        'quote_customer_mismatch: invoice customer differs from the quote'
      )
      await expectInvalid('sales:updateInvoice', [
        {},
        { invoiceId: '' },
        { invoiceId: 'x', lines: [] },
        { invoiceId: 'x', salesOrderId: '' },
        { invoiceId: 'x', fxRateLocked: '0' },
        { invoiceId: 'x', customerId: '' },
        { invoiceId: 'x', issuedAtUtc: -1 },
        { invoiceId: 'x', dueAtUtc: 'soon' },
        { invoiceId: 'x', lines: [{ itemId: ITEM_A, qty: '1' }] },
      ])
    })
  })

  describe('sales:deleteInvoice', () => {
    it('soft-deletes a draft, frees its order and quote, unlinks them and audits', async () => {
      const order = await createOrder()
      await ok('sales:updateOrderStatus', { id: order.id, status: 'confirmed' })
      const quote = await createQuote()
      for (const s of ['sent', 'accepted'])
        await ok('sales:updateQuoteStatus', { id: quote.id, status: s })
      const invoice = await createInvoice({ salesOrderId: order.id, salesQuoteId: quote.id })
      const lines = await stdLines(invoice.id)
      await backend.setNow(T0 + 30)
      const res = await call('sales:deleteInvoice', { invoiceId: invoice.id })
      expect(res).toEqual({ ok: true })
      expect(
        await backend.sql(
          'SELECT status, deleted_at, sales_order_id, sales_quote_id, updated_at, document_number FROM sales_invoices'
        )
      ).toEqual([
        {
          status: 'draft',
          deleted_at: T0 + 30,
          sales_order_id: null,
          sales_quote_id: null,
          updated_at: T0 + 30,
          document_number: 'INV-001/2027',
        },
      ])
      expect(await backend.sql('SELECT status, updated_at FROM sales_orders')).toEqual([
        { status: 'confirmed', updated_at: T0 + 30 },
      ])
      expect(await backend.sql('SELECT status, updated_at FROM sales_quotes')).toEqual([
        { status: 'accepted', updated_at: T0 + 30 },
      ])
      expect((await auditRows(backend, 'sales_invoice'))[1]).toEqual({
        actor: rootId,
        entity: 'sales_invoice',
        entityId: invoice.id,
        action: 'delete',
        before: { ...invoice, lines },
        after: null,
        ts: T0 + 30,
      })
      expect(await call('sales:getInvoice', { id: invoice.id })).toEqual({
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: `invoice_not_found: ${invoice.id}`,
      })
      // The deleted invoice keeps its number: the next one skips it.
      expect((await createInvoice()).documentNumber).toBe('INV-002/2027')
    })

    it('keeps an order invoiced while another live invoice still points at it', async () => {
      const order = await createOrder()
      await ok('sales:updateOrderStatus', { id: order.id, status: 'confirmed' })
      const first = await createInvoice({ salesOrderId: order.id })
      // A second invoice on the same order (SQL: the channel would refuse it).
      const second = await createInvoice()
      await backend.exec('UPDATE sales_invoices SET sales_order_id = ? WHERE id = ?', [
        order.id,
        second.id,
      ])
      await ok('sales:deleteInvoice', { invoiceId: first.id })
      expect(await backend.sql('SELECT status FROM sales_orders')).toEqual([{ status: 'invoiced' }])
      await ok('sales:deleteInvoice', { invoiceId: second.id })
      expect(await backend.sql('SELECT status FROM sales_orders')).toEqual([
        { status: 'confirmed' },
      ])
    })

    it('refuses unknown, deleted and non-draft invoices', async () => {
      await expectRefused(
        'sales:deleteInvoice',
        { invoiceId: 'ghost' },
        'SALES_NOT_FOUND',
        'invoice_not_found: ghost'
      )
      const posted = await postedInvoice()
      await expectRefused(
        'sales:deleteInvoice',
        { invoiceId: posted.id },
        'SALES_NOT_DRAFT',
        'not_draft: invoice is posted'
      )
      const d = await createInvoice()
      await ok('sales:deleteInvoice', { invoiceId: d.id })
      await expectRefused(
        'sales:deleteInvoice',
        { invoiceId: d.id },
        'SALES_NOT_FOUND',
        `invoice_not_found: ${d.id}`
      )
      await expectInvalid('sales:deleteInvoice', [{}, { invoiceId: '' }, { id: d.id }])
    })
  })

  describe('sales:getInvoice', () => {
    it('returns header and lines with their key order; unknown → SALES_NOT_FOUND', async () => {
      const invoice = await createInvoice()
      const res = await call('sales:getInvoice', { id: invoice.id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true, invoice, lines: await stdLines(invoice.id) })
      expect(Object.keys(res)).toEqual(['ok', 'invoice', 'lines'])
      expect(Object.keys((res.lines as object[])[0] as object)).toEqual([
        'id',
        'salesInvoiceId',
        'itemId',
        'qty',
        'unitPrice',
        'lineTotal',
        'taxRate',
        'currencyCode',
        'fxRateLockedAt',
      ])
      expect(await call('sales:getInvoice', { id: 'ghost' })).toEqual({
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: 'invoice_not_found: ghost',
      })
      await expectInvalid('sales:getInvoice', [{}, { id: '' }, { invoiceId: invoice.id }])
    })
  })

  describe('sales:listInvoices', () => {
    it('lists live invoices newest first with filters (status, customer, dates, overdue, search) and paging', async () => {
      const old = await postedInvoice({ issuedAtUtc: T0 - 40 * DAY })
      await backend.setNow(T0 + 10)
      const b = await createInvoice({ customerId: CUST_B })
      await backend.setNow(T0 + 20)
      const gone = await createInvoice()
      await ok('sales:deleteInvoice', { invoiceId: gone.id })
      await backend.setNow(T0 + 30)
      const recent = await postedInvoice()
      const all = await call('sales:listInvoices', {})
      expect(all).toEqual({ ok: true, invoices: [recent, b, old] })
      expect(Object.keys(all)).toEqual(['ok', 'invoices'])
      expect(Object.keys((all.invoices as object[])[0] as object)).toEqual(INVOICE_KEYS)
      const idsOf = async (payload: unknown) =>
        ((await ok('sales:listInvoices', payload)).invoices as InvoiceShape[]).map((i) => i.id)
      expect(await idsOf({ status: ['posted'] })).toEqual([recent.id, old.id])
      expect(await idsOf({ status: ['draft'] })).toEqual([b.id])
      expect(await idsOf({ customerId: CUST_B })).toEqual([b.id])
      expect(await idsOf({ overdueOnly: true })).toEqual([old.id])
      expect(await idsOf({ from: T0 - 40 * DAY, to: T0 - 40 * DAY })).toEqual([old.id])
      expect(await idsOf({ from: T0 + 1 })).toEqual([recent.id, b.id])
      expect(await idsOf({ search: 'INV-002' })).toEqual([b.id])
      expect(await idsOf({ search: 'alfa' })).toEqual([recent.id, old.id])
      expect(await idsOf({ search: '_' })).toEqual([])
      expect(await idsOf({ limit: 2 })).toEqual([recent.id, b.id])
      expect(await idsOf({ limit: 2, offset: 2 })).toEqual([old.id])
      expect(await idsOf({ status: ['void'] })).toEqual([])
      await expectInvalid('sales:listInvoices', [
        { limit: '1' },
        { offset: -1 },
        { status: ['posted', 3] },
        { overdueOnly: 1 },
        { from: -5 },
        { customerId: '' },
      ])
    })
  })

  describe('sales:postInvoice', () => {
    it('issues stock at the moving average, books AR / revenue / PPN / COGS dated the invoice, and audits', async () => {
      const draft = await createInvoice({ issuedAtUtc: T0 - DAY })
      await backend.setNow(T0 + 60)
      const before = await auditCount()
      const res = await call('sales:postInvoice', { invoiceId: draft.id })
      const posted = std(draft.id, {
        status: 'posted',
        issuedAtUtc: T0 - DAY,
        dueAtUtc: T0 + 29 * DAY,
        postedAtUtc: T0 + 60,
        updatedAt: T0 + 60,
      })
      expect(res).toEqual({ ok: true, invoice: posted })
      expect(Object.keys(res)).toEqual(['ok', 'invoice'])
      expect(Object.keys(res.invoice as object)).toEqual(INVOICE_KEYS)
      const issued = (itemId: string, qty: string, cost: string) => ({
        ts_utc: T0 - DAY,
        item_id: itemId,
        warehouse_id: WH,
        qty_in: '0.0000',
        qty_out: qty,
        unit_cost: cost,
        ref_type: 'sales_invoice',
        ref_id: draft.id,
        created_by_user_id: rootId,
      })
      expect(await movementRows(backend)).toEqual([
        issued(ITEM_A, '2.0000', '1000.5000'),
        issued(ITEM_B, '1.0000', '2500.0000'),
      ])
      expect(await stockRows(backend)).toEqual([
        { item_id: ITEM_A, warehouse_id: WH, qty: '98.0000', avg_cost: '1000.5000' },
        { item_id: ITEM_B, warehouse_id: WH, qty: '9.0000', avg_cost: '2500.0000' },
      ])
      const line = (code: string, dr: string, cr: string) => ({
        ts: T0 - DAY,
        ref: 'sales_invoice',
        refId: draft.id,
        memo: 'Sales invoice INV-001/2027',
        by: rootId,
        code,
        dr,
        cr,
        ccy: 'IDR',
        rate: '1',
        origCcy: null,
        origAmt: null,
      })
      expect(await journal(backend)).toEqual([
        line('1200', '44400.0000', '0.0000'),
        line('4100', '0.0000', '40000.0000'),
        line('2200', '0.0000', '4400.0000'),
        line('5100', '4501.0000', '0.0000'),
        line('1300', '0.0000', '4501.0000'),
      ])
      expect(
        await backend.sql(
          'SELECT code, name, type, is_active, created_at FROM chart_of_accounts ORDER BY code'
        )
      ).toEqual([
        { code: '1200', name: 'Piutang Usaha', type: 'asset', is_active: 1, created_at: T0 + 60 },
        { code: '1300', name: 'Persediaan', type: 'asset', is_active: 1, created_at: T0 + 60 },
        {
          code: '2200',
          name: 'PPN Keluaran',
          type: 'liability',
          is_active: 1,
          created_at: T0 + 60,
        },
        { code: '4100', name: 'Pendapatan', type: 'revenue', is_active: 1, created_at: T0 + 60 },
        {
          code: '5100',
          name: 'Harga Pokok Penjualan',
          type: 'expense',
          is_active: 1,
          created_at: T0 + 60,
        },
      ])
      expect(await auditTrail(backend, before)).toEqual([
        'stock_movement:create',
        'stock_movement:create',
        'journal_entry:create',
        'sales_invoice:update',
      ])
      expect((await auditRows(backend, 'sales_invoice'))[1]).toEqual({
        actor: rootId,
        entity: 'sales_invoice',
        entityId: draft.id,
        action: 'update',
        before: draft,
        after: posted,
        ts: T0 + 60,
      })
      expect((await auditRows(backend, 'stock_movement'))[0]).toEqual({
        actor: rootId,
        entity: 'stock_movement',
        entityId: expect.any(String),
        action: 'create',
        before: null,
        after: {
          id: expect.any(String),
          itemId: ITEM_A,
          warehouseId: WH,
          qtyIn: '0.0000',
          qtyOut: '2.0000',
          unitCost: '1000.5000',
        },
        ts: T0 + 60,
      })
    })

    it('a service line issues no stock and books no cost', async () => {
      const draft = await createInvoice({
        lines: [{ itemId: ITEM_SVC, qty: '2', unitPrice: '500', taxRate: '11' }],
      })
      await ok('sales:postInvoice', { invoiceId: draft.id })
      expect(await count(backend, 'stock_movements')).toBe(0)
      expect(await gl(backend)).toEqual([
        ['sales_invoice', draft.id, T0, '1200', '1110.0000', '0.0000'],
        ['sales_invoice', draft.id, T0, '4100', '0.0000', '1000.0000'],
        ['sales_invoice', draft.id, T0, '2200', '0.0000', '110.0000'],
      ])
    })

    it('refuses missing stock and rolls the whole posting back', async () => {
      const draft = await createInvoice({
        lines: [
          { itemId: ITEM_A, qty: '1', unitPrice: '1' },
          { itemId: ITEM_B, qty: '10.00001', unitPrice: '1' },
        ],
      })
      // The stored quantity is 10.0000 (4 dp); one more unit is needed to fail.
      await backend.exec("UPDATE stock_levels SET qty = '9.9999' WHERE item_id = ?", [ITEM_B])
      await expectRefused(
        'sales:postInvoice',
        { invoiceId: draft.id },
        'SALES_INSUFFICIENT_STOCK',
        `insufficient_stock: item ${ITEM_B} on-hand 9.9999 < requested 10.0000`
      )
    })

    it('refuses unknown, deleted, non-draft and line-less invoices', async () => {
      await expectRefused(
        'sales:postInvoice',
        { invoiceId: 'ghost' },
        'SALES_NOT_FOUND',
        'invoice_not_found: ghost'
      )
      const deleted = await createInvoice()
      await ok('sales:deleteInvoice', { invoiceId: deleted.id })
      await expectRefused(
        'sales:postInvoice',
        { invoiceId: deleted.id },
        'SALES_NOT_FOUND',
        `invoice_not_found: ${deleted.id}`
      )
      const posted = await postedInvoice()
      await expectRefused(
        'sales:postInvoice',
        { invoiceId: posted.id },
        'SALES_INVALID_STATUS_TRANSITION',
        'invalid_status_transition: posted → posted'
      )
      const bare = await createInvoice()
      await backend.exec('DELETE FROM sales_invoice_lines WHERE sales_invoice_id = ?', [bare.id])
      // TS quirk: a line-less invoice maps to SALES_NOT_FOUND (the not_found|invoice_has_no_lines rule).
      await expectRefused(
        'sales:postInvoice',
        { invoiceId: bare.id },
        'SALES_NOT_FOUND',
        'invoice_has_no_lines'
      )
      await expectInvalid('sales:postInvoice', [{}, { invoiceId: '' }, { invoiceId: null }])
    })
  })

  describe('sales:voidInvoice', () => {
    it('restocks at the original cost, posts the exact reversal on the invoice date, and audits', async () => {
      const posted = await postedInvoice({ issuedAtUtc: T0 - DAY })
      // The average moves meanwhile; the restock keeps the issue cost.
      await backend.exec('UPDATE stock_levels SET avg_cost = ? WHERE item_id = ?', [
        '1200.0000',
        ITEM_A,
      ])
      await backend.setNow(T0 + 90)
      const before = await auditCount()
      const res = await call('sales:voidInvoice', { invoiceId: posted.id })
      const voided = {
        ...posted,
        status: 'void',
        balanceDue: '0.0000',
        balanceDueBase: '0.0000',
        voidedAtUtc: T0 + 90,
        updatedAt: T0 + 90,
      }
      expect(res).toEqual({ ok: true, invoice: voided })
      expect(Object.keys(res)).toEqual(['ok', 'invoice'])
      const back = (itemId: string, qty: string, cost: string) => ({
        ts_utc: T0 - DAY,
        item_id: itemId,
        warehouse_id: WH,
        qty_in: qty,
        qty_out: '0.0000',
        unit_cost: cost,
        ref_type: 'sales_invoice_void',
        ref_id: posted.id,
        created_by_user_id: rootId,
      })
      expect((await movementRows(backend)).slice(2)).toEqual([
        back(ITEM_A, '2.0000', '1000.5000'),
        back(ITEM_B, '1.0000', '2500.0000'),
      ])
      // (98 × 1200 + 2 × 1000.5) / 100 = 1196.01.
      expect(await stockRows(backend)).toEqual([
        { item_id: ITEM_A, warehouse_id: WH, qty: '100.0000', avg_cost: '1196.0100' },
        { item_id: ITEM_B, warehouse_id: WH, qty: '10.0000', avg_cost: '2500.0000' },
      ])
      const memo = 'Void sales invoice INV-001/2027'
      const rev = (code: string, dr: string, cr: string) => [
        T0 - DAY,
        'sales_invoice_void',
        posted.id,
        memo,
        rootId,
        code,
        dr,
        cr,
      ]
      expect(
        (await journal(backend))
          .slice(5)
          .map((r) => [r.ts, r.ref, r.refId, r.memo, r.by, r.code, r.dr, r.cr])
      ).toEqual([
        rev('1200', '0.0000', '44400.0000'),
        rev('4100', '40000.0000', '0.0000'),
        rev('2200', '4400.0000', '0.0000'),
        rev('5100', '0.0000', '4501.0000'),
        rev('1300', '4501.0000', '0.0000'),
      ])
      expect(await auditTrail(backend, before)).toEqual([
        'stock_movement:create',
        'stock_movement:create',
        'journal_entry:create',
        'sales_invoice:update',
      ])
      expect((await auditRows(backend, 'sales_invoice'))[2]).toEqual({
        actor: rootId,
        entity: 'sales_invoice',
        entityId: posted.id,
        action: 'update',
        before: posted,
        after: voided,
        ts: T0 + 90,
      })
      // Voiding again answers the void invoice and writes nothing.
      const snap = await snapshot(backend)
      expect(await call('sales:voidInvoice', { invoiceId: posted.id })).toEqual(res)
      expect(await snapshot(backend)).toEqual(snap)
    })

    it('leaves an order it was raised from invoiced', async () => {
      const order = await createOrder()
      await ok('sales:updateOrderStatus', { id: order.id, status: 'confirmed' })
      const posted = await postedInvoice({ salesOrderId: order.id })
      await ok('sales:voidInvoice', { invoiceId: posted.id })
      // TS quirk: voiding does not release the sales order (deleting a draft does).
      expect(await backend.sql('SELECT status FROM sales_orders')).toEqual([{ status: 'invoiced' }])
    })

    it('refuses drafts, paid invoices, invoices with live payments and unknown ids', async () => {
      await expectRefused(
        'sales:voidInvoice',
        { invoiceId: 'ghost' },
        'SALES_NOT_FOUND',
        'invoice_not_found: ghost'
      )
      const draft = await createInvoice()
      await expectRefused(
        'sales:voidInvoice',
        { invoiceId: draft.id },
        'SALES_INVALID_STATUS_TRANSITION',
        'invalid_status_transition: draft → void'
      )
      const partly = await postedInvoice()
      await payOk(partly, '1')
      await expectRefused(
        'sales:voidInvoice',
        { invoiceId: partly.id },
        'SALES_INVOICE_HAS_PAYMENTS',
        'invoice_has_payments: void the payments before voiding the invoice'
      )
      const paid = await postedInvoice()
      await payOk(paid, '44400')
      // TS quirk: a paid invoice answers SALES_INVOICE_VOIDED.
      await expectRefused(
        'sales:voidInvoice',
        { invoiceId: paid.id },
        'SALES_INVOICE_VOIDED',
        'cannot void a paid invoice'
      )
      await expectInvalid('sales:voidInvoice', [{}, { invoiceId: '' }])
    })
  })

  // ── payments ─────────────────────────────────────────────────────────────

  describe('sales:recordPayment', () => {
    it('books Dr Kas / Cr AR on the payment date, reduces the balance, and the final payment marks it paid', async () => {
      const posted = await postedInvoice()
      await backend.setNow(T0 + 100)
      const res = await call('sales:recordPayment', {
        customerId: CUST_A,
        invoiceId: posted.id,
        amount: '10000',
        currencyCode: 'IDR',
        method: 'cash',
        reference: 'KW-1',
        paidAtUtc: T0 + DAY,
      })
      const p1 = (res.payment as PaymentShape).id
      expect(p1).toMatch(NANOID)
      const payment1 = pay({
        id: p1,
        amount: '10000.0000',
        appliedToInvoiceId: posted.id,
        paidAtUtc: T0 + DAY,
        method: 'cash',
        reference: 'KW-1',
      })
      const afterFirst = {
        ...posted,
        amountPaid: '10000.0000',
        balanceDue: '34400.0000',
        balanceDueBase: '34400.0000',
      }
      expect(res).toEqual({ ok: true, payment: payment1, invoice: afterFirst })
      expect(Object.keys(res)).toEqual(['ok', 'payment', 'invoice'])
      expect(Object.keys(res.payment as object)).toEqual(PAYMENT_KEYS)
      expect(
        await backend.sql(
          `SELECT customer_id, currency_code, amount, amount_base, applied_to_invoice_id, paid_at_utc, method, reference,
                  cash_account_code, created_by_user_id, created_at, voided_at_utc FROM payments_received`
        )
      ).toEqual([
        {
          customer_id: CUST_A,
          currency_code: 'IDR',
          amount: '10000.0000',
          amount_base: '10000.0000',
          applied_to_invoice_id: posted.id,
          paid_at_utc: T0 + DAY,
          method: 'cash',
          reference: 'KW-1',
          cash_account_code: null,
          created_by_user_id: rootId,
          created_at: T0 + 100,
          voided_at_utc: null,
        },
      ])
      const line = (code: string, dr: string, cr: string) => ({
        ts: T0 + DAY,
        ref: 'payment_received',
        refId: p1,
        memo: 'Payment for invoice INV-001/2027',
        by: rootId,
        code,
        dr,
        cr,
        ccy: 'IDR',
        rate: '1',
        origCcy: null,
        origAmt: null,
      })
      expect((await journal(backend)).slice(5)).toEqual([
        line('1100', '10000.0000', '0.0000'),
        line('1200', '0.0000', '10000.0000'),
      ])
      expect(await auditRows(backend, 'payment_received')).toEqual([
        {
          actor: rootId,
          entity: 'payment_received',
          entityId: p1,
          action: 'create',
          before: null,
          after: payment1,
          ts: T0 + 100,
        },
      ])
      // A non-cash method goes to the bank; the final payment flips the invoice.
      await backend.setNow(T0 + 200)
      const last = await payOk(posted, '34400', { method: 'Transfer' })
      expect(last.payment).toEqual(
        pay({
          id: last.payment.id,
          amount: '34400.0000',
          appliedToInvoiceId: posted.id,
          paidAtUtc: T0 + 200,
          method: 'Transfer',
        })
      )
      expect(last.invoice).toEqual({
        ...posted,
        amountPaid: '44400.0000',
        balanceDue: '0.0000',
        balanceDueBase: '0.0000',
        status: 'paid',
        updatedAt: T0 + 200,
      })
      expect((await gl(backend)).slice(7)).toEqual([
        ['payment_received', last.payment.id, T0 + 200, '1110', '34400.0000', '0.0000'],
        ['payment_received', last.payment.id, T0 + 200, '1200', '0.0000', '34400.0000'],
      ])
      // A paid invoice has nothing open.
      await expectRefused(
        'sales:recordPayment',
        { customerId: CUST_A, invoiceId: posted.id, amount: '0.0001', currencyCode: 'IDR' },
        'SALES_OVERPAYMENT',
        'overpayment: requested 0.0001 > open_balance 0.0000'
      )
    })

    it('picks the debit account: explicit cash code, else blank / tunai / kas → 1100, anything else → 1110', async () => {
      const posted = await postedInvoice()
      await payOk(posted, '1', { method: 'TUNAI' })
      await payOk(posted, '1', { method: 'kas' })
      await payOk(posted, '1', { method: '' })
      await payOk(posted, '1', { method: 'giro' })
      await payOk(posted, '1', { method: 'cash', cashAccountCode: '1110' })
      const created = await ok('cashAccounts:create', { name: 'Kas Kecil', kind: 'cash' })
      const petty = (created.account as { code: string }).code
      await payOk(posted, '1', { cashAccountCode: petty })
      const debits = (await gl(backend)).filter(
        (r) => r[0] === 'payment_received' && r[4] !== '0.0000'
      )
      expect(debits.map((r) => r[3])).toEqual(['1100', '1100', '1100', '1110', '1110', petty])
      const codes = await backend.sql<{ c: string | null }>(
        'SELECT cash_account_code AS c FROM payments_received ORDER BY rowid'
      )
      expect(codes.map((r) => r.c)).toEqual([null, null, null, null, '1110', petty])
      await expectRefused(
        'sales:recordPayment',
        {
          customerId: CUST_A,
          invoiceId: posted.id,
          amount: '1',
          currencyCode: 'IDR',
          cashAccountCode: '1200',
        },
        'SALES_INVALID_INPUT',
        'invalid_cash_account: 1200'
      )
    })

    it('rounds the stored amount half-up to 4 dp and handles large amounts', async () => {
      const posted = await postedInvoice()
      const r = await payOk(posted, '1000.00005')
      expect([
        r.payment.amount,
        r.payment.amountBase,
        r.invoice.amountPaid,
        r.invoice.balanceDue,
      ]).toEqual(['1000.0001', '1000.0001', '1000.0001', '43399.9999'])
      const big = await postedInvoice({
        lines: [{ itemId: ITEM_SVC, qty: '1', unitPrice: '999999999999999.9999', taxRate: '0' }],
      })
      const all = await payOk(big, '999999999999999.9999')
      expect([all.payment.amount, all.invoice.status, all.invoice.balanceDue]).toEqual([
        '999999999999999.9999',
        'paid',
        '0.0000',
      ])
    })

    it('checks invoice, status, customer, currency, cash account and balance — in that order, writing nothing', async () => {
      const req = { customerId: CUST_A, amount: '1', currencyCode: 'IDR' }
      await expectRefused(
        'sales:recordPayment',
        { ...req, invoiceId: 'ghost' },
        'SALES_NOT_FOUND',
        'invoice_not_found: ghost'
      )
      const draft = await createInvoice()
      await expectRefused(
        'sales:recordPayment',
        { ...req, invoiceId: draft.id, customerId: CUST_B },
        'SALES_INVOICE_NOT_POSTED',
        'invoice_not_posted: cannot pay a draft invoice'
      )
      const posted = await postedInvoice()
      await expectRefused(
        'sales:recordPayment',
        { ...req, invoiceId: posted.id, customerId: CUST_B, currencyCode: 'USD' },
        'SALES_INVALID_INPUT',
        'payment_customer_mismatch: payment customer differs from the invoice customer'
      )
      await expectRefused(
        'sales:recordPayment',
        { ...req, invoiceId: posted.id, currencyCode: 'USD', amount: '99999999' },
        'SALES_INVALID_INPUT',
        'payment_currency_mismatch: payment USD differs from invoice IDR'
      )
      await expectRefused(
        'sales:recordPayment',
        { ...req, invoiceId: posted.id, amount: '99999999', cashAccountCode: '9999' },
        'SALES_INVALID_INPUT',
        'invalid_cash_account: 9999'
      )
      await expectRefused(
        'sales:recordPayment',
        { ...req, invoiceId: posted.id, amount: '44400.0001' },
        'SALES_OVERPAYMENT',
        'overpayment: requested 44400.0001 > open_balance 44400.0000'
      )
      const voided = await postedInvoice()
      await ok('sales:voidInvoice', { invoiceId: voided.id })
      await expectRefused(
        'sales:recordPayment',
        { ...req, invoiceId: voided.id },
        'SALES_INVOICE_NOT_POSTED',
        'invoice_not_posted: cannot pay a void invoice'
      )
    })

    it('rejects malformed requests', async () => {
      const base = { customerId: CUST_A, invoiceId: 'x', amount: '1', currencyCode: 'IDR' }
      await expectInvalid('sales:recordPayment', [
        {},
        { ...base, customerId: undefined },
        { ...base, invoiceId: '' },
        { ...base, amount: '0' },
        { ...base, amount: '-5' },
        { ...base, amount: 5 },
        ...BAD_DECIMALS.map((v) => ({ ...base, amount: v })),
        { ...base, currencyCode: '' },
        { ...base, method: 1 },
        { ...base, reference: null },
        { ...base, paidAtUtc: -1 },
        { ...base, paidAtUtc: 1.5 },
        { ...base, cashAccountCode: '11' },
        { ...base, cashAccountCode: '1234567' },
        { ...base, cashAccountCode: '11a0' },
        { ...base, cashAccountCode: 1100 },
      ])
    })
  })

  describe('sales:voidPayment', () => {
    it('reverses on the payment date, re-opens a paid invoice and audits before/after', async () => {
      const posted = await postedInvoice()
      const first = await payOk(posted, '40000', { paidAtUtc: T0 + DAY })
      const last = await payOk(posted, '4400', { paidAtUtc: T0 + 2 * DAY })
      expect(last.invoice.status).toBe('paid')
      await backend.setNow(T0 + 300)
      const before = await auditCount()
      const res = await call('sales:voidPayment', { paymentId: last.payment.id })
      const voidedPayment = { ...last.payment, voidedAtUtc: T0 + 300 }
      const reopened = {
        ...posted,
        amountPaid: '40000.0000',
        balanceDue: '4400.0000',
        balanceDueBase: '4400.0000',
        status: 'posted',
        updatedAt: T0 + 300,
      }
      expect(res).toEqual({ ok: true, payment: voidedPayment, invoice: reopened })
      expect(Object.keys(res)).toEqual(['ok', 'payment', 'invoice'])
      const memo = `Void payment ${last.payment.id}`
      expect(
        (await journal(backend))
          .slice(9)
          .map((r) => [r.ts, r.ref, r.refId, r.memo, r.code, r.dr, r.cr])
      ).toEqual([
        [
          T0 + 2 * DAY,
          'payment_received_void',
          last.payment.id,
          memo,
          '1100',
          '0.0000',
          '4400.0000',
        ],
        [
          T0 + 2 * DAY,
          'payment_received_void',
          last.payment.id,
          memo,
          '1200',
          '4400.0000',
          '0.0000',
        ],
      ])
      expect(await auditTrail(backend, before)).toEqual([
        'journal_entry:create',
        'payment_received:update',
      ])
      expect((await auditRows(backend, 'payment_received'))[2]).toEqual({
        actor: rootId,
        entity: 'payment_received',
        entityId: last.payment.id,
        action: 'update',
        before: last.payment,
        after: voidedPayment,
        ts: T0 + 300,
      })
      // Voiding a partial payment of a posted invoice keeps it posted (and its updated_at).
      await backend.setNow(T0 + 400)
      const partial = await call('sales:voidPayment', { paymentId: first.payment.id })
      expect(partial.invoice).toEqual({
        ...reopened,
        amountPaid: '0.0000',
        balanceDue: '44400.0000',
        balanceDueBase: '44400.0000',
      })
      await expectRefused(
        'sales:voidPayment',
        { paymentId: first.payment.id },
        'SALES_INVALID_INPUT',
        'payment_already_voided'
      )
      // With every payment voided the invoice can be voided.
      expect((await call('sales:voidInvoice', { invoiceId: posted.id })).ok).toBe(true)
    })

    it('refuses unknown payments and payments of an invoice that is no longer open', async () => {
      await expectRefused(
        'sales:voidPayment',
        { paymentId: 'ghost' },
        'SALES_NOT_FOUND',
        'payment_not_found: ghost'
      )
      const posted = await postedInvoice()
      const p = await payOk(posted, '5')
      await backend.exec("UPDATE sales_invoices SET status = 'void' WHERE id = ?", [posted.id])
      await expectRefused(
        'sales:voidPayment',
        { paymentId: p.payment.id },
        'SALES_INVALID_STATUS_TRANSITION',
        'invalid_status_transition: void → posted'
      )
      await expectInvalid('sales:voidPayment', [{}, { paymentId: '' }, { id: 'x' }])
    })
  })

  describe('sales:listInvoicePayments', () => {
    it('lists every payment of an invoice, voided ones included, by payment date then entry order', async () => {
      const posted = await postedInvoice()
      const late = await payOk(posted, '3', { paidAtUtc: T0 + 5 * DAY })
      const early = await payOk(posted, '1', { paidAtUtc: T0 + DAY, reference: 'R' })
      const tie = await payOk(posted, '2', { paidAtUtc: T0 + DAY })
      await backend.setNow(T0 + 9)
      await ok('sales:voidPayment', { paymentId: early.payment.id })
      const res = await call('sales:listInvoicePayments', { invoiceId: posted.id }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        payments: [{ ...early.payment, voidedAtUtc: T0 + 9 }, tie.payment, late.payment],
      })
      expect(Object.keys(res)).toEqual(['ok', 'payments'])
      expect(await call('sales:listInvoicePayments', { invoiceId: 'ghost' })).toEqual({
        ok: true,
        payments: [],
      })
      await expectInvalid('sales:listInvoicePayments', [{}, { invoiceId: '' }, { invoiceId: 3 }])
    })
  })

  describe('sales:recordCustomerReceipt', () => {
    async function twoOpen() {
      const big = await postedInvoice()
      const small = await postedInvoice({
        lines: [{ itemId: ITEM_A, qty: '1', unitPrice: '5000' }],
      })
      return { big, small }
    }

    it('splits one receipt over several invoices in one transaction, one payment and entry per invoice', async () => {
      const { big, small } = await twoOpen()
      await backend.setNow(T0 + 500)
      const before = await auditCount()
      const res = await call('sales:recordCustomerReceipt', {
        customerId: CUST_A,
        paidAtUtc: T0 + 2 * DAY,
        cashAccountCode: '1110',
        method: 'transfer',
        reference: 'BCA-77',
        allocations: [
          { invoiceId: small.id, amount: '5000' },
          { invoiceId: big.id, amount: '400.5' },
        ],
      })
      const payments = res.payments as PaymentShape[]
      const p0 = payments[0]?.id as string
      const p1 = payments[1]?.id as string
      const common = {
        paidAtUtc: T0 + 2 * DAY,
        method: 'transfer',
        reference: 'BCA-77',
        cashAccountCode: '1110',
      }
      expect(res).toEqual({
        ok: true,
        payments: [
          pay({ id: p0, amount: '5000.0000', appliedToInvoiceId: small.id, ...common }),
          pay({ id: p1, amount: '400.5000', appliedToInvoiceId: big.id, ...common }),
        ],
        invoices: [
          {
            ...small,
            amountPaid: '5000.0000',
            balanceDue: '0.0000',
            balanceDueBase: '0.0000',
            status: 'paid',
            updatedAt: T0 + 500,
          },
          {
            ...big,
            amountPaid: '400.5000',
            balanceDue: '43999.5000',
            balanceDueBase: '43999.5000',
          },
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'payments', 'invoices'])
      expect((await gl(backend)).slice(-4)).toEqual([
        ['payment_received', p0, T0 + 2 * DAY, '1110', '5000.0000', '0.0000'],
        ['payment_received', p0, T0 + 2 * DAY, '1200', '0.0000', '5000.0000'],
        ['payment_received', p1, T0 + 2 * DAY, '1110', '400.5000', '0.0000'],
        ['payment_received', p1, T0 + 2 * DAY, '1200', '0.0000', '400.5000'],
      ])
      expect(await auditTrail(backend, before)).toEqual([
        'journal_entry:create',
        'journal_entry:create',
        'payment_received:create',
        'payment_received:create',
      ])
      expect(
        (await auditRows(backend, 'payment_received')).map((r) => [r.actor, r.entityId, r.after])
      ).toEqual([
        [rootId, p0, payments[0]],
        [rootId, p1, payments[1]],
      ])
    })

    it('is all-or-nothing: a bad allocation anywhere refuses the whole receipt', async () => {
      const { big, small } = await twoOpen()
      const base = { customerId: CUST_A, paidAtUtc: T0, cashAccountCode: '1100' }
      const one = (invoiceId: string, amount = '1') => ({ invoiceId, amount })
      await expectRefused(
        'sales:recordCustomerReceipt',
        { ...base, allocations: [one(small.id), one(small.id)] },
        'SALES_INVALID_INPUT',
        `duplicate_allocation: ${small.id}`
      )
      await expectRefused(
        'sales:recordCustomerReceipt',
        { ...base, customerId: CUST_GONE, allocations: [one(small.id)] },
        'SALES_NOT_FOUND',
        `customer_not_found: ${CUST_GONE}`
      )
      await expectRefused(
        'sales:recordCustomerReceipt',
        { ...base, allocations: [one(small.id, '5000'), one(big.id, '44400.01')] },
        'SALES_OVERPAYMENT',
        'overpayment: requested 44400.0100 > open_balance 44400.0000'
      )
      await expectRefused(
        'sales:recordCustomerReceipt',
        { ...base, allocations: [one(small.id), one('ghost')] },
        'SALES_NOT_FOUND',
        'invoice_not_found: ghost'
      )
      const other = await postedInvoice({ customerId: CUST_B })
      await expectRefused(
        'sales:recordCustomerReceipt',
        { ...base, allocations: [one(other.id)] },
        'SALES_INVALID_INPUT',
        'payment_customer_mismatch: payment customer differs from the invoice customer'
      )
      const draft = await createInvoice()
      await expectRefused(
        'sales:recordCustomerReceipt',
        { ...base, allocations: [one(draft.id)] },
        'SALES_INVOICE_NOT_POSTED',
        'invoice_not_posted: cannot pay a draft invoice'
      )
      await expectRefused(
        'sales:recordCustomerReceipt',
        { ...base, cashAccountCode: '4100', allocations: [one(small.id)] },
        'SALES_INVALID_INPUT',
        'invalid_cash_account: 4100'
      )
    })

    it('rejects malformed requests', async () => {
      const base = {
        customerId: CUST_A,
        paidAtUtc: T0,
        cashAccountCode: '1100',
        allocations: [{ invoiceId: 'i', amount: '1' }],
      }
      await expectInvalid('sales:recordCustomerReceipt', [
        {},
        { ...base, paidAtUtc: undefined },
        { ...base, cashAccountCode: undefined },
        { ...base, cashAccountCode: 'kas' },
        { ...base, customerId: '' },
        { ...base, method: 'm'.repeat(51) },
        { ...base, reference: 'r'.repeat(201) },
        { ...base, allocations: [] },
        {
          ...base,
          allocations: Array.from({ length: 201 }, (_, i) => ({ invoiceId: `i${i}`, amount: '1' })),
        },
        { ...base, allocations: [{ invoiceId: '', amount: '1' }] },
        { ...base, allocations: [{ invoiceId: 'i', amount: '0' }] },
        { ...base, allocations: [{ invoiceId: 'i' }] },
        { ...base, paidAtUtc: -1 },
      ])
      // The longest method / reference pass validation.
      const { small } = await twoOpen()
      const okRes = await call('sales:recordCustomerReceipt', {
        ...base,
        method: 'm'.repeat(50),
        reference: 'r'.repeat(200),
        allocations: [{ invoiceId: small.id, amount: '1' }],
      })
      expect((okRes.payments as PaymentShape[])[0]).toMatchObject({
        method: 'm'.repeat(50),
        reference: 'r'.repeat(200),
      })
    })
  })

  describe('sales:listOpenInvoices', () => {
    it('lists the customer posted invoices with a balance, oldest due first, then oldest created', async () => {
      const recent = await postedInvoice()
      const old = await postedInvoice({ issuedAtUtc: T0 - 40 * DAY })
      await backend.setNow(T0 + 1)
      const sameDue = await postedInvoice({ dueAtUtc: DUE30 })
      const paid = await postedInvoice()
      await payOk(paid, '44400')
      await createInvoice()
      const voided = await postedInvoice()
      await ok('sales:voidInvoice', { invoiceId: voided.id })
      await postedInvoice({ customerId: CUST_B })
      const part = await payOk(recent, '400')
      const res = await call('sales:listOpenInvoices', { customerId: CUST_A }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true, invoices: [old, part.invoice, sameDue] })
      expect(Object.keys(res)).toEqual(['ok', 'invoices'])
      expect(await call('sales:listOpenInvoices', { customerId: 'ghost' })).toEqual({
        ok: true,
        invoices: [],
      })
      await expectInvalid('sales:listOpenInvoices', [{}, { customerId: '' }])
    })
  })

  // ── printable invoice ────────────────────────────────────────────────────

  describe('sales:generateInvoicePdf', () => {
    it('writes an escaped HTML invoice to <app data>/exports and returns its path', async () => {
      await insertCustomerRow(backend, {
        id: 'cust-x',
        code: 'C<&>',
        name: `Toko "Ibu" & 'Anak' <b>`,
      })
      const invoice = await createInvoice({
        customerId: 'cust-x',
        currencyCode: 'USD',
        fxRateLocked: '15000',
        lines: [{ itemId: ITEM_A, qty: '2', unitPrice: '10.5', taxRate: '11' }],
      })
      const res = await call('sales:generateInvoicePdf', { invoiceId: invoice.id }, STAFF_WINDOW)
      const path = join(dataDir, 'exports', `invoice-${invoice.id}.html`)
      expect(res).toEqual({ ok: true, path })
      expect(Object.keys(res)).toEqual(['ok', 'path'])
      const expected = [
        '<!DOCTYPE html>',
        '<html lang="en">',
        '<head>',
        '<meta charset="utf-8" />',
        '<title>Invoice INV-001/2027</title>',
        '<style>',
        '  body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; color: #111; }',
        '  h1 { font-size: 1.4rem; margin-bottom: 0.25rem; }',
        '  .muted { color: #666; }',
        '  table { width: 100%; border-collapse: collapse; margin-top: 1rem; }',
        '  th, td { border: 1px solid #ccc; padding: 0.4rem 0.6rem; text-align: left; }',
        '  th { background: #f5f5f5; }',
        '  .totals { margin-top: 1rem; text-align: right; }',
        '  .totals div { padding: 0.15rem 0; }',
        '</style>',
        '</head>',
        '<body>',
        '<h1>Invoice</h1>',
        '<div class="muted">INV-001/2027</div>',
        '<div>Customer: Toko &quot;Ibu&quot; &amp; &#39;Anak&#39; &lt;b&gt; (C&lt;&amp;&gt;)</div>',
        `<div>Currency: USD · FX locked: 15000 @ ${T0}</div>`,
        `<div>Status: draft · Due: ${DUE30}</div>`,
        '<table>',
        '<thead><tr><th>Item</th><th>Qty</th><th>Unit</th><th>Tax %</th><th style="text-align:right">Total</th></tr></thead>',
        '<tbody>',
        '<tr>',
        `        <td>${ITEM_A}</td>`,
        '        <td>2.0000</td>',
        '        <td>10.5000</td>',
        '        <td>11</td>',
        '        <td style="text-align:right">23.3100</td>',
        '      </tr>',
        '</tbody>',
        '</table>',
        '<div class="totals">',
        '  <div>Subtotal: 21.0000</div>',
        '  <div>Tax: 2.3100</div>',
        '  <div><strong>Total: 23.3100</strong></div>',
        '</div>',
        '</body>',
        '</html>',
      ].join('\n')
      expect(readFileSync(path, 'utf8')).toBe(expected)
      // Rewriting overwrites the same file; no audit, no ledger.
      expect(await call('sales:generateInvoicePdf', { invoiceId: invoice.id })).toEqual(res)
      expect(await auditTrail(backend)).toEqual(['sales_invoice:create'])
      // An IDR invoice prints '-' for the lock time.
      const idr = await createInvoice()
      const idrRes = await call('sales:generateInvoicePdf', { invoiceId: idr.id })
      expect(readFileSync(idrRes.path as string, 'utf8')).toContain(
        '<div>Currency: IDR · FX locked: 1 @ -</div>'
      )
    })

    it('answers { ok: false, reason } for an unknown or deleted invoice', async () => {
      expect(await call('sales:generateInvoicePdf', { invoiceId: 'ghost' })).toEqual({
        ok: false,
        reason: 'invoice_not_found: ghost',
      })
      const d = await createInvoice()
      await ok('sales:deleteInvoice', { invoiceId: d.id })
      expect(await call('sales:generateInvoicePdf', { invoiceId: d.id })).toEqual({
        ok: false,
        reason: `invoice_not_found: ${d.id}`,
      })
      await expectInvalid('sales:generateInvoicePdf', [{}, { invoiceId: '' }])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    it('every sales channel needs a signed-in window', async () => {
      expect(Object.keys(SALES_PAYLOADS)).toHaveLength(33)
      const before = await footprint(backend)
      for (const [channel, payload] of Object.entries(SALES_PAYLOADS)) {
        expect(await call(channel, payload, GUEST_WINDOW), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
          reason: 'UNAUTHENTICATED',
          message: `Sign in required for "${channel}"`,
        })
      }
      expect(await footprint(backend)).toEqual(before)
    })

    it('no sales channel is admin-only, and documents have no per-user owner', async () => {
      for (const [channel, payload] of Object.entries(SALES_PAYLOADS)) {
        const res = await call(channel, payload, STAFF_WINDOW)
        expect(['FORBIDDEN', 'UNAUTHENTICATED', 'IPC_VALIDATION_FAILED'], channel).not.toContain(
          res.code
        )
      }
      // Staff posts root's draft; the work is attributed to staff.
      const invoice = await createInvoice()
      expect((await call('sales:postInvoice', { invoiceId: invoice.id }, STAFF_WINDOW)).ok).toBe(
        true
      )
      expect((await auditRows(backend, 'sales_invoice')).map((r) => r.actor)).toEqual([
        rootId,
        staffId,
      ])
      expect(
        await backend.sql('SELECT DISTINCT posted_by_user_id AS by FROM journal_entries')
      ).toEqual([{ by: staffId }])
    })
  })
})
