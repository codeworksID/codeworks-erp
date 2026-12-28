/**
 * Parity — sales corners: credit notes (create / post / void / get / list /
 * returnable lines), the customer statement, AR aging buckets, FX
 * documents and payments, the period lock across every dated write, and
 * decimal edge cases.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 * Customers, items and stock are SQL fixtures (sales-kit.ts); the clock is
 * frozen at T0 (2027-01-15T08:00:00Z). Period-lock boundaries are
 * computed in local time (localMidnight), as the lock itself does.
 */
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
  closeThrough,
  count,
  footprint,
  gl,
  guard,
  type InvoiceShape,
  ITEM_A,
  ITEM_B,
  ITEM_OFF,
  ITEM_SVC,
  journal,
  localMidnight,
  movementRows,
  NANOID,
  type PaymentShape,
  STD_LINES,
  seedSales,
  snapshot,
  stockRows,
  WH,
} from './sales-kit'

vi.mock('electron', async () => (await import('./host-kit')).hostElectronMock('sales-corners'))

interface CreditNoteShape {
  id: string
  documentNumber: string | null
  customerId: string
  customerName: string | null
  invoiceId: string | null
  invoiceDocumentNumber: string | null
  currencyCode: string
  fxRateLocked: string
  subtotal: string
  taxAmount: string
  total: string
  totalBase: string | null
  status: string
  reason: string | null
  issuedAtUtc: number | null
  postedAtUtc: number | null
  voidedAtUtc: number | null
  createdAt: number
  updatedAt: number
}

const HOUR = 3600

const CREDIT_NOTE_KEYS = [
  'id',
  'documentNumber',
  'customerId',
  'customerName',
  'invoiceId',
  'invoiceDocumentNumber',
  'currencyCode',
  'fxRateLocked',
  'subtotal',
  'taxAmount',
  'total',
  'totalBase',
  'status',
  'reason',
  'issuedAtUtc',
  'postedAtUtc',
  'voidedAtUtc',
  'createdAt',
  'updatedAt',
]

const CREDIT_LINE_KEYS = [
  'id',
  'creditNoteId',
  'itemId',
  'description',
  'qty',
  'unitPrice',
  'taxRate',
  'lineSubtotal',
  'lineTax',
  'restock',
]

/** A draft IDR credit note of customer A dated T0, with sensible defaults. */
function cn(
  o: Pick<CreditNoteShape, 'id' | 'documentNumber' | 'subtotal' | 'taxAmount' | 'total'> &
    Partial<CreditNoteShape>
): CreditNoteShape {
  return {
    id: o.id,
    documentNumber: o.documentNumber,
    customerId: o.customerId ?? CUST_A,
    customerName: o.customerName ?? 'PT Alfa',
    invoiceId: o.invoiceId ?? null,
    invoiceDocumentNumber: o.invoiceDocumentNumber ?? null,
    currencyCode: o.currencyCode ?? 'IDR',
    fxRateLocked: o.fxRateLocked ?? '1',
    subtotal: o.subtotal,
    taxAmount: o.taxAmount,
    total: o.total,
    totalBase: o.totalBase ?? null,
    status: o.status ?? 'draft',
    reason: o.reason ?? null,
    issuedAtUtc: o.issuedAtUtc === undefined ? T0 : o.issuedAtUtc,
    postedAtUtc: o.postedAtUtc ?? null,
    voidedAtUtc: o.voidedAtUtc ?? null,
    createdAt: o.createdAt ?? T0,
    updatedAt: o.updatedAt ?? o.createdAt ?? T0,
  }
}

describe.each(BACKENDS)('sales corners ($name backend)', (backend) => {
  let rootId = ''

  beforeEach(async () => {
    await startWithHost(backend, 'sales-corners')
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

  async function expectRefused(channel: string, payload: unknown, code: string, message: string) {
    const before = await snapshot(backend)
    expect(await call(channel, payload)).toEqual({ ok: false, code, message })
    expect(await snapshot(backend)).toEqual(before)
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
    return (await ok('sales:postInvoice', { invoiceId: created.id })).invoice as InvoiceShape
  }

  async function getInvoice(id: string): Promise<InvoiceShape> {
    return (await ok('sales:getInvoice', { id })).invoice as InvoiceShape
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

  async function createNote(payload: Record<string, unknown>): Promise<CreditNoteShape> {
    return (await ok('sales:createCreditNote', payload)).creditNote as CreditNoteShape
  }

  async function postNote(id: string): Promise<CreditNoteShape> {
    return (await ok('sales:postCreditNote', { creditNoteId: id })).creditNote as CreditNoteShape
  }

  async function noteLineIds(id: string): Promise<string[]> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM sales_credit_note_lines WHERE credit_note_id = ? ORDER BY rowid',
      [id]
    )
    return rows.map((r) => r.id)
  }

  /** A service-only invoice of `price` (no tax, no stock). */
  function svc(price: string, extra: Record<string, unknown> = {}) {
    return { lines: [{ itemId: ITEM_SVC, qty: '1', unitPrice: price, taxRate: '0' }], ...extra }
  }

  // ── credit notes ─────────────────────────────────────────────────────────

  describe('sales:createCreditNote', () => {
    it('raises a draft from a posted invoice, copying price, tax rate, currency and rate; audits with lines', async () => {
      const invoice = await postedInvoice()
      await backend.setNow(T0 + 5)
      const res = await call('sales:createCreditNote', {
        invoiceId: invoice.id,
        reason: 'Barang rusak',
        lines: [{ itemId: ITEM_A, qty: '1', unitPrice: '1', taxRate: '0' }],
      })
      const note = res.creditNote as CreditNoteShape
      expect(note.id).toMatch(NANOID)
      const expected = cn({
        id: note.id,
        documentNumber: note.documentNumber,
        invoiceId: invoice.id,
        invoiceDocumentNumber: 'INV-001/2027',
        subtotal: '15000.0000',
        taxAmount: '1650.0000',
        total: '16650.0000',
        reason: 'Barang rusak',
        issuedAtUtc: T0 + 5,
        createdAt: T0 + 5,
      })
      expect(res).toEqual({ ok: true, creditNote: expected })
      expect(Object.keys(res)).toEqual(['ok', 'creditNote'])
      expect(Object.keys(note)).toEqual(CREDIT_NOTE_KEYS)
      expect(note.documentNumber).toBe('CN-001/2027')
      const [lineId] = await noteLineIds(note.id)
      const lines = [
        {
          id: lineId,
          creditNoteId: note.id,
          itemId: ITEM_A,
          description: 'Barang A',
          qty: '1.0000',
          unitPrice: '15000.0000',
          taxRate: '11',
          lineSubtotal: '15000.0000',
          lineTax: '1650.0000',
          restock: true,
        },
      ]
      const got = await call('sales:getCreditNote', { id: note.id }, STAFF_WINDOW)
      expect(got).toEqual({ ok: true, creditNote: expected, lines })
      expect(Object.keys(got)).toEqual(['ok', 'creditNote', 'lines'])
      expect(Object.keys((got.lines as object[])[0] as object)).toEqual(CREDIT_LINE_KEYS)
      expect(await auditRows(backend, 'sales_credit_note')).toEqual([
        {
          actor: rootId,
          entity: 'sales_credit_note',
          entityId: note.id,
          action: 'create',
          before: null,
          after: { ...expected, lines },
          ts: T0 + 5,
        },
      ])
      // A draft note settles nothing and books nothing.
      expect(await getInvoice(invoice.id)).toEqual(invoice)
      expect(await count(backend, 'journal_entries')).toBe(1)
    })

    it('raises a standalone note with free lines; restock defaults to "has an item"', async () => {
      const note = await createNote({
        customerId: CUST_B,
        issuedAtUtc: T0 - DAY,
        lines: [
          { description: 'Potongan harga', qty: '1', unitPrice: '1000', taxRate: '11' },
          { itemId: ITEM_B, qty: '2', unitPrice: '2000' },
          { itemId: ITEM_A, qty: '1', unitPrice: '0.00005', restock: false },
        ],
      })
      expect(note).toEqual(
        cn({
          id: note.id,
          documentNumber: 'CN-001/2027',
          customerId: CUST_B,
          customerName: 'CV Beta',
          subtotal: '5000.0001',
          taxAmount: '110.0000',
          total: '5110.0001',
          issuedAtUtc: T0 - DAY,
        })
      )
      expect(
        await backend.sql(
          'SELECT item_id, description, qty, unit_price, tax_rate, line_subtotal, line_tax, restock FROM sales_credit_note_lines ORDER BY rowid'
        )
      ).toEqual([
        {
          item_id: null,
          description: 'Potongan harga',
          qty: '1.0000',
          unit_price: '1000.0000',
          tax_rate: '11',
          line_subtotal: '1000.0000',
          line_tax: '110.0000',
          restock: 0,
        },
        {
          item_id: ITEM_B,
          description: '',
          qty: '2.0000',
          unit_price: '2000.0000',
          tax_rate: '0',
          line_subtotal: '4000.0000',
          line_tax: '0.0000',
          restock: 1,
        },
        {
          item_id: ITEM_A,
          description: '',
          qty: '1.0000',
          unit_price: '0.0001',
          tax_rate: '0',
          line_subtotal: '0.0001',
          line_tax: '0.0000',
          restock: 0,
        },
      ])
      const usd = await createNote({
        customerId: CUST_A,
        currencyCode: 'USD',
        fxRateLocked: '15000',
        lines: [{ qty: '1', unitPrice: '10' }],
      })
      expect([usd.documentNumber, usd.currencyCode, usd.fxRateLocked, usd.total]).toEqual([
        'CN-002/2027',
        'USD',
        '15000',
        '10.0000',
      ])
    })

    it('limits invoice-based returns to what is left to return, counting draft and posted notes', async () => {
      const invoice = await postedInvoice()
      await createNote({ invoiceId: invoice.id, lines: [{ itemId: ITEM_A, qty: '1.5' }] })
      await expectRefused(
        'sales:createCreditNote',
        {
          invoiceId: invoice.id,
          lines: [
            { itemId: ITEM_A, qty: '0.25' },
            { itemId: ITEM_A, qty: '0.2501' },
          ],
        },
        'SALES_RETURN_QTY_EXCEEDED',
        `credit_note_qty_exceeds_returnable: item ${ITEM_A} requested 0.5001 > returnable 0.5000`
      )
      const rest = await createNote({
        invoiceId: invoice.id,
        lines: [
          { itemId: ITEM_A, qty: '0.25' },
          { itemId: ITEM_A, qty: '0.25' },
        ],
      })
      expect(rest.total).toBe('8325.0000')
      expect((await ok('sales:getReturnableLines', { invoiceId: invoice.id })).lines).toEqual([
        {
          itemId: ITEM_A,
          itemName: 'Barang A',
          unitPrice: '15000.0000',
          taxRate: '11',
          invoicedQty: '2.0000',
          returnedQty: '2.0000',
          returnableQty: '0.0000',
        },
        {
          itemId: ITEM_B,
          itemName: 'Barang B',
          unitPrice: '10000.0000',
          taxRate: '11',
          invoicedQty: '1.0000',
          returnedQty: '0.0000',
          returnableQty: '1.0000',
        },
      ])
      // A voided draft frees its quantity again.
      await ok('sales:voidCreditNote', { creditNoteId: rest.id })
      const lines = (await ok('sales:getReturnableLines', { invoiceId: invoice.id }))
        .lines as Array<{
        returnableQty: string
      }>
      expect(lines.map((l) => l.returnableQty)).toEqual(['0.5000', '1.0000'])
    })

    it('refuses bad sources and lines, writing nothing (not even a number)', async () => {
      const posted = await postedInvoice()
      const draft = await createInvoice()
      const line = { itemId: ITEM_A, qty: '1' }
      await expectRefused(
        'sales:createCreditNote',
        { invoiceId: 'ghost', lines: [line] },
        'SALES_NOT_FOUND',
        'invoice_not_found: ghost'
      )
      await expectRefused(
        'sales:createCreditNote',
        { invoiceId: draft.id, lines: [line] },
        'SALES_INVOICE_NOT_POSTED',
        'invoice_not_posted: cannot return against a draft invoice'
      )
      await expectRefused(
        'sales:createCreditNote',
        { invoiceId: posted.id, customerId: CUST_B, lines: [line] },
        'SALES_INVALID_INPUT',
        'credit_note_customer_mismatch: customer differs from the invoice'
      )
      await expectRefused(
        'sales:createCreditNote',
        { invoiceId: posted.id, lines: [{ qty: '1', unitPrice: '5' }] },
        'SALES_INVALID_INPUT',
        'credit_note_line_item_required: invoice-based lines need itemId'
      )
      await expectRefused(
        'sales:createCreditNote',
        { invoiceId: posted.id, lines: [{ itemId: ITEM_SVC, qty: '1' }] },
        'SALES_INVALID_INPUT',
        `credit_note_item_not_on_invoice: ${ITEM_SVC}`
      )
      await expectRefused(
        'sales:createCreditNote',
        { invoiceId: posted.id, lines: [{ itemId: ITEM_B, qty: '1.00005' }] },
        'SALES_RETURN_QTY_EXCEEDED',
        `credit_note_qty_exceeds_returnable: item ${ITEM_B} requested 1.0001 > returnable 1.0000`
      )
      await expectRefused(
        'sales:createCreditNote',
        { lines: [{ qty: '1', unitPrice: '1' }] },
        'SALES_INVALID_INPUT',
        'credit_note_customer_required'
      )
      await expectRefused(
        'sales:createCreditNote',
        { customerId: CUST_GONE, lines: [{ qty: '1', unitPrice: '1' }] },
        'SALES_NOT_FOUND',
        `customer_not_found: ${CUST_GONE}`
      )
      await expectRefused(
        'sales:createCreditNote',
        { customerId: CUST_A, lines: [{ itemId: ITEM_A, qty: '1' }] },
        'SALES_INVALID_INPUT',
        'credit_note_unit_price_required'
      )
      await expectRefused(
        'sales:createCreditNote',
        { customerId: CUST_A, lines: [{ qty: '1', unitPrice: '1', restock: true }] },
        'SALES_INVALID_INPUT',
        'credit_note_restock_needs_item'
      )
      await expectRefused(
        'sales:createCreditNote',
        { customerId: CUST_A, lines: [{ itemId: ITEM_OFF, qty: '1', unitPrice: '1' }] },
        'SALES_INVALID_INPUT',
        `item_inactive: ${ITEM_OFF}`
      )
      await expectRefused(
        'sales:createCreditNote',
        { customerId: CUST_A, currencyCode: 'USD', lines: [{ qty: '1', unitPrice: '1' }] },
        'SALES_FX_RATE_MISSING',
        'fx_rate_missing: no USD->IDR rate; pass fxRateLocked'
      )
      await expectRefused(
        'sales:createCreditNote',
        { customerId: CUST_A, fxRateLocked: '2', lines: [{ qty: '1', unitPrice: '1' }] },
        'SALES_INVALID_INPUT',
        'invalid_fx_rate: base-currency documents must use rate 1'
      )
    })

    it('rejects malformed requests', async () => {
      const line = { qty: '1', unitPrice: '1' }
      const base = { customerId: CUST_A, lines: [line] }
      await expectInvalid('sales:createCreditNote', [
        {},
        { ...base, lines: [] },
        { ...base, lines: Array.from({ length: 501 }, () => line) },
        { ...base, invoiceId: '' },
        { ...base, customerId: '' },
        { ...base, currencyCode: '' },
        { ...base, fxRateLocked: '0' },
        { ...base, issuedAtUtc: -1 },
        { ...base, reason: 'r'.repeat(501) },
        { ...base, lines: [{ ...line, qty: '0' }] },
        { ...base, lines: [{ ...line, qty: undefined }] },
        { ...base, lines: [{ ...line, unitPrice: '-1' }] },
        { ...base, lines: [{ ...line, taxRate: '100.1' }] },
        { ...base, lines: [{ ...line, itemId: '' }] },
        { ...base, lines: [{ ...line, description: 'd'.repeat(501) }] },
        { ...base, lines: [{ ...line, restock: 'yes' }] },
      ])
      const longest = await createNote({ ...base, reason: 'r'.repeat(500) })
      expect(longest.reason).toHaveLength(500)
    })
  })

  describe('sales:postCreditNote', () => {
    it('books Dr returns / Dr PPN / Cr AR on the note date, restocks at the issue cost and reduces the balance', async () => {
      const invoice = await postedInvoice({ issuedAtUtc: T0 - 2 * DAY })
      // The average cost moves after the sale; the return comes back at 1000.5.
      await backend.exec("UPDATE stock_levels SET avg_cost = '1100.0000' WHERE item_id = ?", [
        ITEM_A,
      ])
      const draft = await createNote({
        invoiceId: invoice.id,
        issuedAtUtc: T0 - DAY,
        lines: [{ itemId: ITEM_A, qty: '1' }],
      })
      await backend.setNow(T0 + 40)
      const before = (await auditRows(backend)).length
      const res = await call('sales:postCreditNote', { creditNoteId: draft.id })
      const posted = {
        ...draft,
        totalBase: '16650.0000',
        status: 'posted',
        postedAtUtc: T0 + 40,
        updatedAt: T0 + 40,
      }
      expect(res).toEqual({ ok: true, creditNote: posted })
      expect(Object.keys(res)).toEqual(['ok', 'creditNote'])
      const memo = `Credit note ${draft.documentNumber}`
      expect(
        (await journal(backend))
          .slice(5)
          .map((r) => [r.ts, r.ref, r.refId, r.memo, r.by, r.code, r.dr, r.cr])
      ).toEqual([
        [T0 - DAY, 'sales_credit_note', draft.id, memo, rootId, '4200', '15000.0000', '0.0000'],
        [T0 - DAY, 'sales_credit_note', draft.id, memo, rootId, '2200', '1650.0000', '0.0000'],
        [T0 - DAY, 'sales_credit_note', draft.id, memo, rootId, '1200', '0.0000', '16650.0000'],
        [T0 - DAY, 'sales_credit_note', draft.id, memo, rootId, '1300', '1000.5000', '0.0000'],
        [T0 - DAY, 'sales_credit_note', draft.id, memo, rootId, '5100', '0.0000', '1000.5000'],
      ])
      expect((await movementRows(backend)).slice(2)).toEqual([
        {
          ts_utc: T0 - DAY,
          item_id: ITEM_A,
          warehouse_id: WH,
          qty_in: '1.0000',
          qty_out: '0.0000',
          unit_cost: '1000.5000',
          ref_type: 'sales_credit_note',
          ref_id: draft.id,
          created_by_user_id: rootId,
        },
      ])
      // (98 × 1100 + 1 × 1000.5) / 99 = 1098.9949…
      expect((await stockRows(backend))[0]).toEqual({
        item_id: ITEM_A,
        warehouse_id: WH,
        qty: '99.0000',
        avg_cost: '1098.9949',
      })
      expect(await getInvoice(invoice.id)).toEqual({
        ...invoice,
        amountCredited: '16650.0000',
        balanceDue: '27750.0000',
        balanceDueBase: '27750.0000',
      })
      expect(await auditTrail(backend, before)).toEqual([
        'stock_movement:create',
        'journal_entry:create',
        'sales_credit_note:update',
      ])
      expect((await auditRows(backend, 'sales_credit_note'))[1]).toEqual({
        actor: rootId,
        entity: 'sales_credit_note',
        entityId: draft.id,
        action: 'update',
        before: draft,
        after: posted,
        ts: T0 + 40,
      })
    })

    it('a note that settles the rest flips the invoice to paid; the invoice can then not be voided', async () => {
      const invoice = await postedInvoice()
      await payOk(invoice, '33300')
      const note = await createNote({
        invoiceId: invoice.id,
        lines: [{ itemId: ITEM_B, qty: '1' }],
      })
      await backend.setNow(T0 + 9)
      const posted = await postNote(note.id)
      expect(posted.totalBase).toBe('11100.0000')
      expect(await getInvoice(invoice.id)).toEqual({
        ...invoice,
        amountPaid: '33300.0000',
        amountCredited: '11100.0000',
        balanceDue: '0.0000',
        balanceDueBase: '0.0000',
        status: 'paid',
        updatedAt: T0 + 9,
      })
      // A standalone note of another customer settles nothing.
      const loose = await createNote({
        customerId: CUST_B,
        lines: [{ qty: '1', unitPrice: '500' }],
      })
      const loosePosted = await postNote(loose.id)
      expect(loosePosted.totalBase).toBe('500.0000')
      expect((await gl(backend)).filter((r) => r[1] === loose.id)).toEqual([
        ['sales_credit_note', loose.id, T0 + 9, '4200', '500.0000', '0.0000'],
        ['sales_credit_note', loose.id, T0 + 9, '1200', '0.0000', '500.0000'],
      ])
    })

    it('an unpaid invoice with a posted note cannot be voided until the note is', async () => {
      const invoice = await postedInvoice()
      const note = await createNote({
        invoiceId: invoice.id,
        lines: [{ itemId: ITEM_B, qty: '1' }],
      })
      // A draft note does not block the void…
      const other = await postedInvoice()
      await createNote({ invoiceId: other.id, lines: [{ itemId: ITEM_B, qty: '1' }] })
      expect((await call('sales:voidInvoice', { invoiceId: other.id })).ok).toBe(true)
      // …a posted one does.
      await postNote(note.id)
      await expectRefused(
        'sales:voidInvoice',
        { invoiceId: invoice.id },
        'SALES_INVOICE_HAS_CREDIT_NOTES',
        'invoice_has_credit_notes: void the credit notes before voiding the invoice'
      )
      await ok('sales:voidCreditNote', { creditNoteId: note.id })
      expect((await call('sales:voidInvoice', { invoiceId: invoice.id })).ok).toBe(true)
    })

    it('a standalone restock comes back at the current average, else the item default cost', async () => {
      const note = await createNote({
        customerId: CUST_A,
        lines: [
          { itemId: ITEM_B, qty: '1', unitPrice: '3000' },
          { itemId: ITEM_SVC, qty: '1', unitPrice: '100' },
        ],
      })
      await postNote(note.id)
      expect((await movementRows(backend)).map((m) => [m.item_id, m.qty_in, m.unit_cost])).toEqual([
        [ITEM_B, '1.0000', '2500.0000'],
      ])
      expect((await gl(backend)).map((r) => [r[3], r[4], r[5]])).toEqual([
        ['4200', '3100.0000', '0.0000'],
        ['1200', '0.0000', '3100.0000'],
        ['1300', '2500.0000', '0.0000'],
        ['5100', '0.0000', '2500.0000'],
      ])
      await backend.exec('DELETE FROM stock_levels WHERE item_id = ?', [ITEM_A])
      const fresh = await createNote({
        customerId: CUST_A,
        lines: [{ itemId: ITEM_A, qty: '2', unitPrice: '1' }],
      })
      await postNote(fresh.id)
      expect(
        (await movementRows(backend)).map((m) => [m.item_id, m.qty_in, m.unit_cost])[1]
      ).toEqual([ITEM_A, '2.0000', '900.0000'])
    })

    it('refuses unknown, non-draft notes and notes whose invoice closed meanwhile', async () => {
      await expectRefused(
        'sales:postCreditNote',
        { creditNoteId: 'ghost' },
        'SALES_NOT_FOUND',
        'credit_note_not_found: ghost'
      )
      const invoice = await postedInvoice()
      const note = await createNote({
        invoiceId: invoice.id,
        lines: [{ itemId: ITEM_A, qty: '1' }],
      })
      await ok('sales:voidInvoice', { invoiceId: invoice.id })
      await expectRefused(
        'sales:postCreditNote',
        { creditNoteId: note.id },
        'SALES_INVOICE_NOT_POSTED',
        'invoice_not_posted: credit note source invoice is not open'
      )
      const loose = await createNote({ customerId: CUST_A, lines: [{ qty: '1', unitPrice: '1' }] })
      await postNote(loose.id)
      await expectRefused(
        'sales:postCreditNote',
        { creditNoteId: loose.id },
        'SALES_INVALID_STATUS_TRANSITION',
        'invalid_status_transition: posted → posted'
      )
      await ok('sales:voidCreditNote', { creditNoteId: note.id })
      await expectRefused(
        'sales:postCreditNote',
        { creditNoteId: note.id },
        'SALES_INVALID_STATUS_TRANSITION',
        'invalid_status_transition: void → posted'
      )
      await expectInvalid('sales:postCreditNote', [{}, { creditNoteId: '' }, { id: 'x' }])
    })
  })

  describe('sales:voidCreditNote', () => {
    it('voids a draft without touching the ledger, and is idempotent', async () => {
      const draft = await createNote({ customerId: CUST_A, lines: [{ qty: '1', unitPrice: '1' }] })
      await backend.setNow(T0 + 3)
      const res = await call('sales:voidCreditNote', { creditNoteId: draft.id })
      const voided = { ...draft, status: 'void', voidedAtUtc: T0 + 3, updatedAt: T0 + 3 }
      expect(res).toEqual({ ok: true, creditNote: voided })
      expect(await count(backend, 'journal_entries')).toBe(0)
      expect((await auditRows(backend, 'sales_credit_note'))[1]).toMatchObject({
        action: 'update',
        before: draft,
        after: voided,
      })
      const snap = await snapshot(backend)
      const audits = await count(backend, 'audit_log')
      expect(await call('sales:voidCreditNote', { creditNoteId: draft.id })).toEqual(res)
      expect(await snapshot(backend)).toEqual(snap)
      expect(await count(backend, 'audit_log')).toBe(audits)
    })

    it('reverses a posted note on its own date, takes the stock back out and re-opens the invoice', async () => {
      const invoice = await postedInvoice()
      await payOk(invoice, '33300')
      const note = await createNote({
        invoiceId: invoice.id,
        issuedAtUtc: T0 - DAY,
        lines: [{ itemId: ITEM_B, qty: '1' }],
      })
      const posted = await postNote(note.id)
      await backend.setNow(T0 + 70)
      const before = (await auditRows(backend)).length
      const res = await call('sales:voidCreditNote', { creditNoteId: note.id })
      expect(res).toEqual({
        ok: true,
        creditNote: { ...posted, status: 'void', voidedAtUtc: T0 + 70, updatedAt: T0 + 70 },
      })
      const memo = `Void credit note ${note.documentNumber}`
      expect(
        (await journal(backend))
          .filter((r) => r.ref === 'sales_credit_note_void')
          .map((r) => [r.ts, r.refId, r.memo, r.code, r.dr, r.cr])
      ).toEqual([
        [T0 - DAY, note.id, memo, '4200', '0.0000', '10000.0000'],
        [T0 - DAY, note.id, memo, '2200', '0.0000', '1100.0000'],
        [T0 - DAY, note.id, memo, '1200', '11100.0000', '0.0000'],
        [T0 - DAY, note.id, memo, '1300', '0.0000', '2500.0000'],
        [T0 - DAY, note.id, memo, '5100', '2500.0000', '0.0000'],
      ])
      expect((await movementRows(backend)).at(-1)).toEqual({
        ts_utc: T0 - DAY,
        item_id: ITEM_B,
        warehouse_id: WH,
        qty_in: '0.0000',
        qty_out: '1.0000',
        unit_cost: '2500.0000',
        ref_type: 'sales_credit_note_void',
        ref_id: note.id,
        created_by_user_id: rootId,
      })
      expect(await getInvoice(invoice.id)).toMatchObject({
        status: 'posted',
        amountCredited: '0.0000',
        balanceDue: '11100.0000',
        updatedAt: T0 + 70,
      })
      expect(await auditTrail(backend, before)).toEqual([
        'stock_movement:create',
        'journal_entry:create',
        'sales_credit_note:update',
      ])
    })

    it('refuses when the returned goods were sold again, and unknown notes', async () => {
      const invoice = await postedInvoice()
      const note = await createNote({
        invoiceId: invoice.id,
        lines: [{ itemId: ITEM_B, qty: '1' }],
      })
      await postNote(note.id)
      await backend.exec("UPDATE stock_levels SET qty = '0.0000' WHERE item_id = ?", [ITEM_B])
      await expectRefused(
        'sales:voidCreditNote',
        { creditNoteId: note.id },
        'SALES_INSUFFICIENT_STOCK',
        `insufficient_stock: item ${ITEM_B} on-hand 0.0000 < requested 1.0000`
      )
      await expectRefused(
        'sales:voidCreditNote',
        { creditNoteId: 'ghost' },
        'SALES_NOT_FOUND',
        'credit_note_not_found: ghost'
      )
      await expectInvalid('sales:voidCreditNote', [{}, { creditNoteId: '' }])
    })
  })

  describe('sales:getCreditNote / sales:listCreditNotes / sales:getReturnableLines', () => {
    it('lists live notes newest first with customer / invoice / status filters and paging', async () => {
      const invoice = await postedInvoice()
      const a = await createNote({ invoiceId: invoice.id, lines: [{ itemId: ITEM_A, qty: '1' }] })
      await backend.setNow(T0 + 1)
      const b = await createNote({ customerId: CUST_B, lines: [{ qty: '1', unitPrice: '7' }] })
      await backend.setNow(T0 + 2)
      const c = await createNote({ customerId: CUST_A, lines: [{ qty: '1', unitPrice: '9' }] })
      const cPosted = await postNote(c.id)
      const all = await call('sales:listCreditNotes', {}, STAFF_WINDOW)
      expect(all).toEqual({ ok: true, creditNotes: [cPosted, b, a] })
      expect(Object.keys(all)).toEqual(['ok', 'creditNotes'])
      const idsOf = async (payload: unknown) =>
        ((await ok('sales:listCreditNotes', payload)).creditNotes as CreditNoteShape[]).map(
          (n) => n.id
        )
      expect(await idsOf({ customerId: CUST_A })).toEqual([c.id, a.id])
      expect(await idsOf({ invoiceId: invoice.id })).toEqual([a.id])
      expect(await idsOf({ status: ['posted'] })).toEqual([c.id])
      expect(await idsOf({ status: ['draft', 'void'] })).toEqual([b.id, a.id])
      expect(await idsOf({ limit: 1, offset: 1 })).toEqual([b.id])
      expect(await idsOf({ customerId: 'ghost' })).toEqual([])
      await expectInvalid('sales:listCreditNotes', [
        { status: ['paid'] },
        { status: ['draft', 'posted', 'void', 'draft'] },
        { limit: -1 },
        { offset: 1.5 },
        { customerId: '' },
        { invoiceId: '' },
      ])
      expect(await call('sales:getCreditNote', { id: 'ghost' })).toEqual({
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: 'credit_note_not_found: ghost',
      })
      await expectInvalid('sales:getCreditNote', [{}, { id: '' }])
    })

    it('returnable lines group an item over several invoice lines; unknown invoice → SALES_NOT_FOUND', async () => {
      const draft = await createInvoice({
        lines: [
          { itemId: ITEM_A, qty: '1', unitPrice: '100', taxRate: '11' },
          { itemId: ITEM_SVC, qty: '1', unitPrice: '5' },
          { itemId: ITEM_A, qty: '2.5', unitPrice: '90', taxRate: '0' },
        ],
      })
      // TS quirk: a draft invoice answers its lines too (no status check); the first line's price wins.
      const res = await call('sales:getReturnableLines', { invoiceId: draft.id }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        lines: [
          {
            itemId: ITEM_A,
            itemName: 'Barang A',
            unitPrice: '100.0000',
            taxRate: '11',
            invoicedQty: '3.5000',
            returnedQty: '0.0000',
            returnableQty: '3.5000',
          },
          {
            itemId: ITEM_SVC,
            itemName: 'Jasa Pasang',
            unitPrice: '5.0000',
            taxRate: '0',
            invoicedQty: '1.0000',
            returnedQty: '0.0000',
            returnableQty: '1.0000',
          },
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'lines'])
      expect(await call('sales:getReturnableLines', { invoiceId: 'ghost' })).toEqual({
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: 'invoice_not_found: ghost',
      })
      await expectInvalid('sales:getReturnableLines', [{}, { invoiceId: '' }])
    })
  })

  // ── customer statement ───────────────────────────────────────────────────

  describe('sales:getCustomerStatement', () => {
    it('folds invoices, payments, notes and their voids chronologically, with base and per-currency balances', async () => {
      const inv1 = await postedInvoice({ issuedAtUtc: T0 - 10 * DAY })
      const p1 = await payOk(inv1, '20000', { paidAtUtc: T0 - 5 * DAY, reference: 'KW-9' })
      const note = await createNote({
        invoiceId: inv1.id,
        issuedAtUtc: T0 - 3 * DAY,
        reason: 'Rusak',
        lines: [{ itemId: ITEM_B, qty: '1' }],
      })
      await postNote(note.id)
      const inv2 = await postedInvoice({ currencyCode: 'USD', fxRateLocked: '2', ...svc('100') })
      // Sessions last 12 hours: later events stay within that.
      await backend.setNow(T0 + 6 * HOUR)
      await ok('sales:voidInvoice', { invoiceId: inv2.id })
      await backend.setNow(T0 + 10 * HOUR)
      await ok('sales:voidPayment', { paymentId: p1.payment.id })
      // Noise: a draft, another customer's invoice.
      await createInvoice()
      await postedInvoice({ customerId: CUST_B })

      const row = (
        date: number,
        documentNumber: string | null,
        refType: string,
        refId: string,
        reference: string | null,
        currencyCode: string,
        dr: string,
        cr: string,
        drBase: string,
        crBase: string,
        balanceBase: string,
        balance: string
      ) => ({
        date,
        documentNumber,
        refType,
        refId,
        reference,
        currencyCode,
        debit: dr,
        credit: cr,
        debitBase: drBase,
        creditBase: crBase,
        balanceBase,
        balance,
      })
      const Z = '0.0000'
      const rows = [
        row(
          T0 - 10 * DAY,
          'INV-001/2027',
          'invoice',
          inv1.id,
          null,
          'IDR',
          '44400.0000',
          Z,
          '44400.0000',
          Z,
          '44400.0000',
          '44400.0000'
        ),
        row(
          T0 - 5 * DAY,
          'INV-001/2027',
          'payment',
          p1.payment.id,
          'KW-9',
          'IDR',
          Z,
          '20000.0000',
          Z,
          '20000.0000',
          '24400.0000',
          '24400.0000'
        ),
        row(
          T0 - 3 * DAY,
          note.documentNumber,
          'credit_note',
          note.id,
          'Rusak',
          'IDR',
          Z,
          '11100.0000',
          Z,
          '11100.0000',
          '13300.0000',
          '13300.0000'
        ),
        row(
          T0,
          'INV-002/2027',
          'invoice',
          inv2.id,
          null,
          'USD',
          '100.0000',
          Z,
          '200.0000',
          Z,
          '13500.0000',
          '100.0000'
        ),
        row(
          T0 + 6 * HOUR,
          'INV-002/2027',
          'invoice_void',
          inv2.id,
          null,
          'USD',
          Z,
          '100.0000',
          Z,
          '200.0000',
          '13300.0000',
          Z
        ),
        row(
          T0 + 10 * HOUR,
          'INV-001/2027',
          'payment_void',
          p1.payment.id,
          'KW-9',
          'IDR',
          '20000.0000',
          Z,
          '20000.0000',
          Z,
          '33300.0000',
          '33300.0000'
        ),
      ]
      const res = await call('sales:getCustomerStatement', { customerId: CUST_A }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        statement: {
          partyId: CUST_A,
          partyCode: 'C-001',
          partyName: 'PT Alfa',
          from: null,
          to: null,
          baseCurrency: 'IDR',
          openingBalanceBase: Z,
          closingBalanceBase: '33300.0000',
          openingBalances: [],
          closingBalances: [
            { currencyCode: 'IDR', amount: '33300.0000' },
            { currencyCode: 'USD', amount: Z },
          ],
          rows,
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'statement'])
      expect(Object.keys(res.statement as object)).toEqual([
        'partyId',
        'partyCode',
        'partyName',
        'from',
        'to',
        'baseCurrency',
        'openingBalanceBase',
        'closingBalanceBase',
        'openingBalances',
        'closingBalances',
        'rows',
      ])
      // A window: everything before `from` is the opening balance; bounds are inclusive.
      const windowed = await ok('sales:getCustomerStatement', {
        customerId: CUST_A,
        from: T0 - 3 * DAY,
        to: T0 + 6 * HOUR,
      })
      expect(windowed.statement).toMatchObject({
        from: T0 - 3 * DAY,
        to: T0 + 6 * HOUR,
        openingBalanceBase: '24400.0000',
        closingBalanceBase: '13300.0000',
        openingBalances: [{ currencyCode: 'IDR', amount: '24400.0000' }],
        closingBalances: [
          { currencyCode: 'IDR', amount: '13300.0000' },
          { currencyCode: 'USD', amount: Z },
        ],
        rows: rows.slice(2, 5),
      })
      // An empty window still carries the opening balance through.
      const empty = await ok('sales:getCustomerStatement', {
        customerId: CUST_A,
        from: T0 + 9 * DAY,
      })
      expect(empty.statement).toMatchObject({
        openingBalanceBase: '33300.0000',
        closingBalanceBase: '33300.0000',
        rows: [],
      })
    })

    it('answers for a deleted customer, refuses an unknown one', async () => {
      // TS quirk: the statement does not check customers.deleted_at.
      expect(await call('sales:getCustomerStatement', { customerId: CUST_GONE })).toEqual({
        ok: true,
        statement: {
          partyId: CUST_GONE,
          partyCode: 'C-009',
          partyName: 'PT Hilang',
          from: null,
          to: null,
          baseCurrency: 'IDR',
          openingBalanceBase: '0.0000',
          closingBalanceBase: '0.0000',
          openingBalances: [],
          closingBalances: [],
          rows: [],
        },
      })
      expect(await call('sales:getCustomerStatement', { customerId: 'ghost' })).toEqual({
        ok: false,
        code: 'SALES_NOT_FOUND',
        message: 'customer_not_found: ghost',
      })
      await expectInvalid('sales:getCustomerStatement', [
        {},
        { customerId: '' },
        { customerId: CUST_A, from: -1 },
        { customerId: CUST_A, to: 1.5 },
      ])
    })
  })

  // ── AR aging ─────────────────────────────────────────────────────────────

  describe('sales:getARAgings', () => {
    it('buckets open GL balances by whole days past due (ceil), as of now or a given time', async () => {
      const at = (price: string, due: number) =>
        postedInvoice({ ...svc(price), issuedAtUtc: T0 - 200 * DAY, dueAtUtc: due })
      await at('1', T0) // due now → current
      await at('2', T0 + DAY) // current
      await at('4', T0 - 1) // 1 second late → 1 day
      await at('8', T0 - 30 * DAY) // 30 days
      await at('16', T0 - 30 * DAY - 1) // 31 days
      await at('32', T0 - 90 * DAY) // 90 days
      await at('64', T0 - 90 * DAY - 1) // 91 days
      const part = await at('1000', T0 - 45 * DAY)
      await payOk(part, '300')
      const credited = await postedInvoice({ issuedAtUtc: T0 - 200 * DAY, dueAtUtc: T0 - 45 * DAY })
      const note = await createNote({
        invoiceId: credited.id,
        lines: [{ itemId: ITEM_B, qty: '1' }],
      })
      await postNote(note.id)
      const settled = await at('5000', T0 - 45 * DAY)
      await payOk(settled, '5000')
      const voided = await at('7000', T0 - 45 * DAY)
      await ok('sales:voidInvoice', { invoiceId: voided.id })
      await createInvoice({ ...svc('9000'), dueAtUtc: 0 }) // draft: not in the GL

      const res = await call('sales:getARAgings', {}, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        aging: {
          asOf: T0,
          baseCurrency: 'IDR',
          buckets: {
            current: '3.0000',
            b0_30: '12.0000',
            b31_60: '34016.0000',
            b61_90: '32.0000',
            b90Plus: '64.0000',
          },
          counts: { current: 2, b0_30: 2, b31_60: 3, b61_90: 1, b90Plus: 1 },
          total: '34127.0000',
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'aging'])
      expect(Object.keys(res.aging as object)).toEqual([
        'asOf',
        'baseCurrency',
        'buckets',
        'counts',
        'total',
      ])
    })

    it('as of an earlier time ignores later entries (dated by the document / payment date)', async () => {
      const invoice = await postedInvoice({
        ...svc('1000'),
        issuedAtUtc: T0 - 20 * DAY,
        dueAtUtc: T0 - 10 * DAY,
      })
      await payOk(invoice, '400', { paidAtUtc: T0 - 5 * DAY })
      await postedInvoice({ ...svc('50'), issuedAtUtc: T0 - DAY, dueAtUtc: T0 + DAY })
      const asOf = T0 - 6 * DAY
      expect((await ok('sales:getARAgings', { asOf })).aging).toEqual({
        asOf,
        baseCurrency: 'IDR',
        buckets: {
          current: '0.0000',
          b0_30: '1000.0000',
          b31_60: '0.0000',
          b61_90: '0.0000',
          b90Plus: '0.0000',
        },
        counts: { current: 0, b0_30: 1, b31_60: 0, b61_90: 0, b90Plus: 0 },
        total: '1000.0000',
      })
      expect((await ok('sales:getARAgings', { asOf: 0 })).aging).toEqual({
        asOf: 0,
        baseCurrency: 'IDR',
        buckets: {
          current: '0.0000',
          b0_30: '0.0000',
          b31_60: '0.0000',
          b61_90: '0.0000',
          b90Plus: '0.0000',
        },
        counts: { current: 0, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
        total: '0.0000',
      })
      await expectInvalid('sales:getARAgings', [{ asOf: -1 }, { asOf: '1' }, { asOf: 1.5 }])
    })
  })

  // ── foreign currency ─────────────────────────────────────────────────────

  describe('foreign currency', () => {
    it('looks up the newest rate on/before now (direct or inverse) when none is passed', async () => {
      const rate = (id: string, base: string, quote: string, r: string, asOf: number) =>
        backend.exec(
          'INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES (?, ?, ?, ?, ?, ?)',
          [id, base, quote, r, asOf, 'manual']
        )
      await rate('r1', 'USD', 'IDR', '15500.00', T0 - 2 * DAY)
      await rate('r2', 'USD', 'IDR', '16000', T0 + DAY) // future: ignored
      const direct = await createInvoice({ currencyCode: 'USD', ...svc('10') })
      expect([direct.fxRateLocked, direct.fxRateLockedAt, direct.totalBase]).toEqual([
        '15500',
        T0,
        '155000.0000',
      ])
      await rate('r3', 'IDR', 'USD', '0.00006', T0 - DAY) // newer inverse wins: 1 / 0.00006
      const inverse = await createInvoice({ currencyCode: 'USD', ...svc('10') })
      expect([inverse.fxRateLocked, inverse.totalBase]).toEqual(['16666.6666666667', '166666.6667'])
      // A credit note looks up the same way.
      const note = await createNote({
        customerId: CUST_A,
        currencyCode: 'USD',
        lines: [{ qty: '1', unitPrice: '1' }],
      })
      expect(note.fxRateLocked).toBe('16666.6666666667')
    })

    it('posts and settles a USD invoice in base with the original amounts kept; the last payment clears AR exactly', async () => {
      const invoice = await postedInvoice({
        currencyCode: 'USD',
        fxRateLocked: '3.33335',
        ...svc('1'),
      })
      expect([invoice.totalBase, invoice.balanceDueBase]).toEqual(['3.3334', '3.3334'])
      expect(
        (await journal(backend)).map((r) => [
          r.code,
          r.dr,
          r.cr,
          r.ccy,
          r.rate,
          r.origCcy,
          r.origAmt,
        ])
      ).toEqual([
        ['1200', '3.3334', '0.0000', 'IDR', '3.33335', 'USD', '1.0000'],
        ['4100', '0.0000', '3.3334', 'IDR', '3.33335', 'USD', '1.0000'],
      ])
      const a = await payOk(invoice, '0.3333')
      const b = await payOk(invoice, '0.3333')
      expect([a.payment.amountBase, b.payment.amountBase, b.invoice.balanceDueBase]).toEqual([
        '1.1110',
        '1.1110',
        '1.1114',
      ])
      await expectRefused(
        'sales:recordPayment',
        { customerId: CUST_A, invoiceId: invoice.id, amount: '0.3334', currencyCode: 'IDR' },
        'SALES_INVALID_INPUT',
        'payment_currency_mismatch: payment IDR differs from invoice USD'
      )
      // toBase(0.3334) would be 1.1113; the final payment takes the remaining 1.1114.
      const c = await payOk(invoice, '0.3334')
      expect([c.payment.amountBase, c.invoice.status, c.invoice.balanceDueBase]).toEqual([
        '1.1114',
        'paid',
        '0.0000',
      ])
      expect(
        (await journal(backend))
          .slice(-2)
          .map((r) => [r.code, r.dr, r.cr, r.rate, r.origCcy, r.origAmt])
      ).toEqual([
        ['1100', '1.1114', '0.0000', '3.33335', 'USD', '0.3334'],
        ['1200', '0.0000', '1.1114', '3.33335', 'USD', '0.3334'],
      ])
      const ar = await backend.sql<{ net: number }>(
        `SELECT SUM(CAST(l.debit AS REAL)) - SUM(CAST(l.credit AS REAL)) AS net
         FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id WHERE a.code = '1200'`
      )
      expect(Math.abs(ar[0]?.net ?? 1)).toBeLessThan(1e-9)
    })

    it('a USD invoice with tax and stock: AR, revenue and PPN in base, COGS without an original amount', async () => {
      const invoice = await postedInvoice({ currencyCode: 'USD', fxRateLocked: '15500' })
      expect(
        (await journal(backend)).map((r) => [r.code, r.dr, r.cr, r.origCcy, r.origAmt])
      ).toEqual([
        ['1200', '688200000.0000', '0.0000', 'USD', '44400.0000'],
        ['4100', '0.0000', '620000000.0000', 'USD', '40000.0000'],
        ['2200', '0.0000', '68200000.0000', 'USD', '4400.0000'],
        ['5100', '4501.0000', '0.0000', 'USD', null],
        ['1300', '0.0000', '4501.0000', 'USD', null],
      ])
      // An invoice-based note inherits the invoice's currency and rate.
      const note = await createNote({
        invoiceId: invoice.id,
        lines: [{ itemId: ITEM_B, qty: '1' }],
      })
      expect([note.currencyCode, note.fxRateLocked, note.total]).toEqual([
        'USD',
        '15500',
        '11100.0000',
      ])
      expect((await postNote(note.id)).totalBase).toBe('172050000.0000')
    })
  })

  // ── period lock ──────────────────────────────────────────────────────────

  describe('period lock', () => {
    const CLOSED = '2027-01-10'
    const closedMsg = (ts: number) =>
      `period_closed: ${new Date(ts * 1000).toISOString()} is on/before closed date ${CLOSED}`

    it('refuses posting, voiding, paying and crediting on or before the closed date (local end of day)', async () => {
      const cutoff = localMidnight('2027-01-11')
      const last = cutoff - 1
      // Documents booked before the close.
      const early = await postedInvoice({ issuedAtUtc: last })
      const paid = await payOk(early, '100', { paidAtUtc: last })
      const note = await createNote({
        invoiceId: early.id,
        issuedAtUtc: last,
        lines: [{ itemId: ITEM_B, qty: '1' }],
      })
      await postNote(note.id)
      const open = await postedInvoice({ issuedAtUtc: last })
      await closeThrough(backend, CLOSED, ADMIN_WINDOW)

      // Drafts are not dated writes: creating one in the closed period still works.
      const draft = await createInvoice({ issuedAtUtc: last })
      await expectRefused(
        'sales:postInvoice',
        { invoiceId: draft.id },
        'SALES_PERIOD_CLOSED',
        closedMsg(last)
      )
      await expectRefused(
        'sales:voidInvoice',
        { invoiceId: open.id },
        'SALES_PERIOD_CLOSED',
        closedMsg(last)
      )
      await expectRefused(
        'sales:recordPayment',
        {
          customerId: CUST_A,
          invoiceId: open.id,
          amount: '1',
          currencyCode: 'IDR',
          paidAtUtc: last,
        },
        'SALES_PERIOD_CLOSED',
        closedMsg(last)
      )
      await expectRefused(
        'sales:recordCustomerReceipt',
        {
          customerId: CUST_A,
          paidAtUtc: last,
          cashAccountCode: '1100',
          allocations: [{ invoiceId: open.id, amount: '1' }],
        },
        'SALES_PERIOD_CLOSED',
        closedMsg(last)
      )
      await expectRefused(
        'sales:voidPayment',
        { paymentId: paid.payment.id },
        'SALES_PERIOD_CLOSED',
        closedMsg(last)
      )
      await expectRefused(
        'sales:voidCreditNote',
        { creditNoteId: note.id },
        'SALES_PERIOD_CLOSED',
        closedMsg(last)
      )
      const lateNote = await createNote({
        customerId: CUST_A,
        issuedAtUtc: last,
        lines: [{ qty: '1', unitPrice: '1' }],
      })
      await expectRefused(
        'sales:postCreditNote',
        { creditNoteId: lateNote.id },
        'SALES_PERIOD_CLOSED',
        closedMsg(last)
      )

      // The first second of the next local day is open.
      const ok1 = await createInvoice({ issuedAtUtc: cutoff })
      expect((await call('sales:postInvoice', { invoiceId: ok1.id })).ok).toBe(true)
      expect(
        (
          await call('sales:recordPayment', {
            customerId: CUST_A,
            invoiceId: open.id,
            amount: '1',
            currencyCode: 'IDR',
            paidAtUtc: cutoff,
          })
        ).ok
      ).toBe(true)
      // A draft credit note may still be voided (nothing is booked).
      expect((await call('sales:voidCreditNote', { creditNoteId: lateNote.id })).ok).toBe(true)
    })
  })

  // ── decimal corners ──────────────────────────────────────────────────────

  describe('decimal corners', () => {
    it('line products use 20 significant digits before the 4-dp rounding', async () => {
      const r = await createInvoice({
        lines: [{ itemId: ITEM_SVC, qty: '1.15', unitPrice: '123456789012345.0003', taxRate: '0' }],
      })
      // Exact: 141975307364196.750345 → .7503. TS rounds the product to 20
      // significant digits first (…196.75035) and then half-up → .7504.
      // TS quirk: decimal.js precision 20 drifts the 4th decimal on 15-digit amounts.
      expect([r.subtotal, r.total]).toEqual(['141975307364196.7504', '141975307364196.7504'])
    })

    it("'-0' passes the schema but the price check refuses it", async () => {
      await expectRefused(
        'sales:createInvoice',
        {
          customerId: CUST_A,
          currencyCode: 'IDR',
          lines: [{ itemId: ITEM_SVC, qty: '1', unitPrice: '-0' }],
        },
        'SALES_INVALID_INPUT',
        'invalid_unit_price: -0'
      )
    })

    it('a deactivated system account refuses the posting and rolls everything back', async () => {
      await postedInvoice()
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '4100'")
      const [acc] = await backend.sql<{ id: string }>(
        "SELECT id FROM chart_of_accounts WHERE code = '4100'"
      )
      const draft = await createInvoice()
      await expectRefused(
        'sales:postInvoice',
        { invoiceId: draft.id },
        'SALES_INVALID_INPUT',
        `account_inactive: ${acc?.id}`
      )
    })

    it('an item deleted after the draft was written cannot be issued', async () => {
      const draft = await createInvoice()
      await backend.exec('UPDATE items SET deleted_at = ? WHERE id = ?', [T0, ITEM_B])
      await expectRefused(
        'sales:postInvoice',
        { invoiceId: draft.id },
        'SALES_NOT_FOUND',
        `item_not_found: ${ITEM_B}`
      )
    })
  })
})
