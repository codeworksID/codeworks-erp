/**
 * Parity — lots on documents (plan stock-tracking).
 *
 * Covered, on both backends:
 *   - lots:setDocumentLots / lots:forDocument: replace-all storage per
 *     draft line, refusals (unknown document or line, not a draft,
 *     untracked item, quantities that do not add up), payload validation,
 *     and stored lots cleared when a draft's lines are replaced;
 *   - every stock-moving document honours its lots when it posts:
 *     goods receipt (and its void), direct vendor bill, delivery note,
 *     sales invoice (FEFO, explicit lots, LOT_INSUFFICIENT,
 *     SERIALS_REQUIRED, void restores lots), credit note restock,
 *     debit note, stock adjustment (gain and loss), stock transfer,
 *     cashier sale (inline serials) and project material, every void
 *     returning its lots, and LOTS_NOT_ALLOWED on a line that moves no stock;
 *   - lots:trace: every movement of a lot with its document number and
 *     customer or supplier, including voids.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  CUST,
  call,
  err,
  expectInvalid,
  expectRefused,
  guard,
  LOT,
  lineIds,
  lotLevels,
  movementLots,
  ok,
  PLAIN,
  receive,
  SER,
  SUP,
  seedStock,
  stockQty,
  track,
  WH,
  WH2,
} from './stock-kit'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

describe.each(BACKENDS)('lots on documents ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await seedStock(backend)
    await track(backend, LOT, 'batch')
    await track(backend, SER, 'serial')
  })

  afterEach(async () => {
    await backend.stop()
  })

  /** C1: 2 units expiring 2027-02-01, C2: 5 units expiring 2027-05-01. */
  async function seedLots(): Promise<void> {
    await receive(backend, LOT, '7', [
      { lotNo: 'C1', qty: '2', expiryDate: '2027-02-01' },
      { lotNo: 'C2', qty: '5', expiryDate: '2027-05-01' },
    ])
  }

  async function docNumber(table: string, id: string): Promise<string | null> {
    const rows = await backend.sql<{ document_number: string | null }>(
      `SELECT document_number FROM ${table} WHERE id = ?`,
      [id]
    )
    return rows[0]?.document_number ?? null
  }

  async function lotId(lotNo: string): Promise<string> {
    const rows = await backend.sql<{ id: string }>('SELECT id FROM stock_lots WHERE lot_no = ?', [
      lotNo,
    ])
    const id = rows[0]?.id
    if (!id) throw new Error(`no lot ${lotNo}`)
    return id
  }

  async function confirmedPo(lines: Array<{ itemId: string; qty: string }>): Promise<string> {
    const po = await ok(backend, 'purchasing:createPurchaseOrder', {
      supplierId: SUP,
      currencyCode: 'IDR',
      lines: lines.map((l) => ({ ...l, description: l.itemId, unitPrice: '1000', taxRate: '0' })),
    })
    const id = (po.purchaseOrder as { id: string }).id
    for (const status of ['sent', 'confirmed']) {
      await ok(backend, 'purchasing:updatePurchaseOrderStatus', { id, status })
    }
    return id
  }

  async function draftReceipt(poId: string, qtys: string[]): Promise<string> {
    const poLines = await backend.sql<{ id: string }>(
      'SELECT id FROM purchase_order_lines WHERE purchase_order_id = ? ORDER BY sort_order',
      [poId]
    )
    const res = await ok(backend, 'receipts:create', {
      purchaseOrderId: poId,
      warehouseId: WH,
      issuedAtUtc: T0,
      lines: qtys.map((qty, i) => ({ orderLineId: poLines[i]?.id, qty })),
    })
    return (res.receipt as { id: string }).id
  }

  async function draftInvoice(itemId: string, qty: string): Promise<string> {
    const res = await ok(backend, 'sales:createInvoice', {
      customerId: CUST,
      currencyCode: 'IDR',
      lines: [{ itemId, qty, unitPrice: '15000', taxRate: '0' }],
    })
    return (res.invoice as { id: string }).id
  }

  async function setLots(
    docType: string,
    docId: string,
    lines: Array<{ lineId: string | undefined; lots: unknown[] }>
  ): Promise<Envelope> {
    return call(backend, 'lots:setDocumentLots', { docType, docId, lines })
  }

  describe('lots:setDocumentLots / lots:forDocument', () => {
    it('stores lots per draft line, replaces them on the next call and reads them back', async () => {
      const poId = await confirmedPo([
        { itemId: LOT, qty: '10' },
        { itemId: PLAIN, qty: '4' },
      ])
      const receiptId = await draftReceipt(poId, ['10', '4'])
      const [l1] = await lineIds(backend, 'goods_receipt_lines', 'goods_receipt_id', receiptId)
      const first = await setLots('goods_receipt', receiptId, [
        {
          lineId: l1,
          lots: [
            { lotNo: 'B1', qty: '6', expiryDate: '2027-06-30', mfgDate: '2026-11-30' },
            { lotNo: 'B2', qty: '4', expiryDate: '2027-02-10' },
          ],
        },
      ])
      const stored = [
        { lineId: l1, lotNo: 'B1', qty: '6.0000', expiryDate: '2027-06-30', mfgDate: '2026-11-30' },
        { lineId: l1, lotNo: 'B2', qty: '4.0000', expiryDate: '2027-02-10', mfgDate: null },
      ]
      expect(first).toEqual({ ok: true, lots: stored })
      expect(
        await call(backend, 'lots:forDocument', { docType: 'goods_receipt', docId: receiptId })
      ).toEqual({ ok: true, lots: stored })
      await setLots('goods_receipt', receiptId, [
        { lineId: l1, lots: [{ lotNo: 'B3', qty: '10' }] },
      ])
      expect(
        await call(backend, 'lots:forDocument', { docType: 'goods_receipt', docId: receiptId })
      ).toEqual({
        ok: true,
        lots: [{ lineId: l1, lotNo: 'B3', qty: '10.0000', expiryDate: null, mfgDate: null }],
      })
      expect(
        await call(backend, 'lots:forDocument', { docType: 'goods_receipt', docId: 'ghost' })
      ).toEqual(err('NOT_FOUND', 'document_not_found: ghost'))
    })

    it('refuses lots that do not fit the document and writes nothing', async () => {
      await seedLots()
      const poId = await confirmedPo([
        { itemId: LOT, qty: '10' },
        { itemId: PLAIN, qty: '4' },
      ])
      const receiptId = await draftReceipt(poId, ['10', '4'])
      const [l1, l2] = await lineIds(backend, 'goods_receipt_lines', 'goods_receipt_id', receiptId)
      const set = (docType: string, docId: string, lines: unknown[]) => ({ docType, docId, lines })
      await expectRefused(
        backend,
        'lots:setDocumentLots',
        set('goods_receipt', 'ghost', []),
        err('NOT_FOUND', 'document_not_found: ghost')
      )
      await expectRefused(
        backend,
        'lots:setDocumentLots',
        set('goods_receipt', receiptId, [{ lineId: 'ghost', lots: [{ lotNo: 'B1', qty: '1' }] }]),
        err('NOT_FOUND', 'line_not_found: ghost')
      )
      await expectRefused(
        backend,
        'lots:setDocumentLots',
        set('goods_receipt', receiptId, [{ lineId: l2, lots: [{ lotNo: 'B1', qty: '4' }] }]),
        err('LOTS_NOT_TRACKED', 'lots_not_tracked: SKU-PLN')
      )
      await expectRefused(
        backend,
        'lots:setDocumentLots',
        set('goods_receipt', receiptId, [{ lineId: l1, lots: [{ lotNo: 'B1', qty: '9' }] }]),
        err('LOTS_QTY_MISMATCH', 'lots_qty_mismatch: SKU-LOT')
      )
      const invoiceId = await draftInvoice(LOT, '1')
      const [il] = await lineIds(backend, 'sales_invoice_lines', 'sales_invoice_id', invoiceId)
      await expectRefused(
        backend,
        'lots:setDocumentLots',
        set('sales_invoice', invoiceId, [{ lineId: il, lots: [{ lotNo: 'NOPE', qty: '1' }] }]),
        err('LOT_NOT_FOUND', 'lot_not_found: NOPE')
      )
      await ok(backend, 'sales:postInvoice', { invoiceId })
      await expectRefused(
        backend,
        'lots:setDocumentLots',
        set('sales_invoice', invoiceId, [{ lineId: il, lots: [{ lotNo: 'C1', qty: '1' }] }]),
        err('NOT_DRAFT', `document_not_draft: ${invoiceId}`)
      )
    })

    it('clears the stored lots when a draft replaces its lines', async () => {
      await seedLots()
      const invoiceId = await draftInvoice(LOT, '2')
      const [il] = await lineIds(backend, 'sales_invoice_lines', 'sales_invoice_id', invoiceId)
      await setLots('sales_invoice', invoiceId, [{ lineId: il, lots: [{ lotNo: 'C2', qty: '2' }] }])
      await ok(backend, 'sales:updateInvoice', {
        invoiceId,
        lines: [{ itemId: LOT, qty: '3', unitPrice: '15000', taxRate: '0' }],
      })
      expect(
        await call(backend, 'lots:forDocument', { docType: 'sales_invoice', docId: invoiceId })
      ).toEqual({ ok: true, lots: [] })
    })

    it('validates the payloads', async () => {
      const lot = { lotNo: 'B1', qty: '1' }
      await expectInvalid(backend, 'lots:setDocumentLots', [
        { docType: 'quote', docId: 'x', lines: [] },
        { docType: 'goods_receipt', lines: [] },
        { docType: 'goods_receipt', docId: 'x' },
        { docType: 'goods_receipt', docId: 'x', lines: [{ lineId: '', lots: [lot] }] },
        {
          docType: 'goods_receipt',
          docId: 'x',
          lines: [{ lineId: 'l', lots: [{ lotNo: 'a b', qty: '1' }] }],
        },
        {
          docType: 'goods_receipt',
          docId: 'x',
          lines: Array.from({ length: 501 }, (_, i) => ({ lineId: `l${i}`, lots: [lot] })),
        },
      ])
      await expectInvalid(backend, 'lots:forDocument', [
        { docType: 'goods_receipt' },
        { docType: 'payment', docId: 'x' },
      ])
    })
  })

  describe('posting documents with lots', () => {
    it('goods receipt: receives into its lots, refuses a tracked line without lots, void reverses', async () => {
      const poId = await confirmedPo([{ itemId: LOT, qty: '10' }])
      const bare = await draftReceipt(poId, ['1'])
      await expectRefused(
        backend,
        'receipts:receive',
        { id: bare },
        err('LOTS_REQUIRED', 'lots_required: SKU-LOT')
      )
      await ok(backend, 'receipts:delete', { id: bare })
      const receiptId = await draftReceipt(poId, ['10'])
      const [l1] = await lineIds(backend, 'goods_receipt_lines', 'goods_receipt_id', receiptId)
      await setLots('goods_receipt', receiptId, [
        {
          lineId: l1,
          lots: [
            { lotNo: 'B1', qty: '6', expiryDate: '2027-06-30' },
            { lotNo: 'B2', qty: '4' },
          ],
        },
      ])
      await ok(backend, 'receipts:receive', { id: receiptId })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['B1', WH, '6.0000'],
        ['B2', WH, '4.0000'],
      ])
      await ok(backend, 'receipts:void', { id: receiptId })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['B1', WH, '0.0000'],
        ['B2', WH, '0.0000'],
      ])
      expect(await movementLots(backend, LOT)).toEqual([
        ['goods_receipt', WH, 'B1', '6.0000', '0'],
        ['goods_receipt', WH, 'B2', '4.0000', '0'],
        ['goods_receipt_void', WH, 'B1', '0', '6.0000'],
        ['goods_receipt_void', WH, 'B2', '0', '4.0000'],
      ])
    })

    it('direct vendor bill: receives into its lots', async () => {
      const bill = await ok(backend, 'purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        lines: [{ itemId: LOT, qty: '4', unitCost: '1000', taxRate: '0' }],
      })
      const billId = (bill.vendorBill as { id: string }).id
      const [bl] = await lineIds(backend, 'vendor_bill_lines', 'vendor_bill_id', billId)
      await setLots('vendor_bill', billId, [
        { lineId: bl, lots: [{ lotNo: 'D1', qty: '4', expiryDate: '2027-08-01' }] },
      ])
      await ok(backend, 'purchasing:postVendorBill', { billId })
      expect(await lotLevels(backend, LOT)).toEqual([['D1', WH, '4.0000']])
      expect(await movementLots(backend, LOT)).toEqual([['vendor_bill', WH, 'D1', '4.0000', '0']])
    })

    it('sales invoice: FEFO without lots, void restores the same lots', async () => {
      await seedLots()
      const invoiceId = await draftInvoice(LOT, '3')
      await ok(backend, 'sales:postInvoice', { invoiceId })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '0.0000'],
        ['C2', WH, '4.0000'],
      ])
      await ok(backend, 'sales:voidInvoice', { invoiceId })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '2.0000'],
        ['C2', WH, '5.0000'],
      ])
      expect((await movementLots(backend, LOT)).slice(2)).toEqual([
        ['sales_invoice', WH, 'C1', '0', '2.0000'],
        ['sales_invoice', WH, 'C2', '0', '1.0000'],
        ['sales_invoice_void', WH, 'C1', '2.0000', '0'],
        ['sales_invoice_void', WH, 'C2', '1.0000', '0'],
      ])
    })

    it('sales invoice: explicit lots, a short lot and a serial line without serials', async () => {
      await seedLots()
      const invoiceId = await draftInvoice(LOT, '3')
      const [il] = await lineIds(backend, 'sales_invoice_lines', 'sales_invoice_id', invoiceId)
      await setLots('sales_invoice', invoiceId, [{ lineId: il, lots: [{ lotNo: 'C1', qty: '3' }] }])
      await expectRefused(
        backend,
        'sales:postInvoice',
        { invoiceId },
        err('LOT_INSUFFICIENT', 'lot_insufficient: C1')
      )
      await setLots('sales_invoice', invoiceId, [{ lineId: il, lots: [{ lotNo: 'C2', qty: '3' }] }])
      await ok(backend, 'sales:postInvoice', { invoiceId })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '2.0000'],
        ['C2', WH, '2.0000'],
      ])
      await receive(backend, SER, '1', [{ lotNo: 'S1', qty: '1' }])
      const serialInvoice = await draftInvoice(SER, '1')
      await expectRefused(
        backend,
        'sales:postInvoice',
        { invoiceId: serialInvoice },
        err('SERIALS_REQUIRED', 'serials_required: SKU-SER')
      )
    })

    it('delivery note: ships the named lots', async () => {
      await seedLots()
      const res = await ok(backend, 'delivery:create', {
        customerId: CUST,
        warehouseId: WH,
        issuedAtUtc: T0,
        lines: [{ itemId: LOT, qty: '2' }],
      })
      const deliveryId = (res.delivery as { id: string }).id
      const [dl] = await lineIds(backend, 'delivery_order_lines', 'delivery_order_id', deliveryId)
      await setLots('delivery_order', deliveryId, [
        { lineId: dl, lots: [{ lotNo: 'C2', qty: '2' }] },
      ])
      await ok(backend, 'delivery:ship', { id: deliveryId })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '2.0000'],
        ['C2', WH, '3.0000'],
      ])
    })

    it('credit note: a restocked line needs lots and returns into them', async () => {
      await seedLots()
      const invoiceId = await draftInvoice(LOT, '2')
      await ok(backend, 'sales:postInvoice', { invoiceId })
      const note = await ok(backend, 'sales:createCreditNote', {
        invoiceId,
        lines: [{ itemId: LOT, qty: '1', unitPrice: '15000', taxRate: '0', restock: true }],
      })
      const noteId = (note.creditNote as { id: string }).id
      await expectRefused(
        backend,
        'sales:postCreditNote',
        { creditNoteId: noteId },
        err('LOTS_REQUIRED', 'lots_required: SKU-LOT')
      )
      const [nl] = await lineIds(backend, 'sales_credit_note_lines', 'credit_note_id', noteId)
      await setLots('sales_credit_note', noteId, [
        { lineId: nl, lots: [{ lotNo: 'C1', qty: '1' }] },
      ])
      await ok(backend, 'sales:postCreditNote', { creditNoteId: noteId })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '1.0000'],
        ['C2', WH, '5.0000'],
      ])
    })

    it('debit note: returns to the supplier from FEFO lots', async () => {
      const bill = await ok(backend, 'purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        lines: [{ itemId: LOT, qty: '4', unitCost: '1000', taxRate: '0' }],
      })
      const billId = (bill.vendorBill as { id: string }).id
      const [bl] = await lineIds(backend, 'vendor_bill_lines', 'vendor_bill_id', billId)
      await setLots('vendor_bill', billId, [
        {
          lineId: bl,
          lots: [
            { lotNo: 'D1', qty: '3', expiryDate: '2027-08-01' },
            { lotNo: 'D2', qty: '1', expiryDate: '2027-04-01' },
          ],
        },
      ])
      await ok(backend, 'purchasing:postVendorBill', { billId })
      const note = await ok(backend, 'purchasing:createDebitNote', {
        billId,
        lines: [{ itemId: LOT, qty: '2', unitCost: '1000', taxRate: '0', restock: true }],
      })
      const noteId = (note.debitNote as { id: string }).id
      await ok(backend, 'purchasing:postDebitNote', { debitNoteId: noteId })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['D1', WH, '2.0000'],
        ['D2', WH, '0.0000'],
      ])
    })

    it('stock adjustment: a loss leaves FEFO lots, a gain needs lots', async () => {
      await seedLots()
      const loss = await ok(backend, 'inventory:createAdjustment', {
        warehouseId: WH,
        kind: 'adjustment',
        reason: 'rusak',
        lines: [{ itemId: LOT, countedQty: '5' }],
      })
      await ok(backend, 'inventory:postAdjustment', { id: (loss.adjustment as { id: string }).id })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '0.0000'],
        ['C2', WH, '5.0000'],
      ])
      const gain = await ok(backend, 'inventory:createAdjustment', {
        warehouseId: WH,
        kind: 'adjustment',
        reason: 'temuan',
        lines: [{ itemId: LOT, countedQty: '7' }],
      })
      const gainId = (gain.adjustment as { id: string }).id
      await expectRefused(
        backend,
        'inventory:postAdjustment',
        { id: gainId },
        err('LOTS_REQUIRED', 'lots_required: SKU-LOT')
      )
      const [gl] = await lineIds(backend, 'stock_adjustment_lines', 'adjustment_id', gainId)
      await setLots('stock_adjustment', gainId, [
        { lineId: gl, lots: [{ lotNo: 'E1', qty: '2', expiryDate: '2027-09-01' }] },
      ])
      await ok(backend, 'inventory:postAdjustment', { id: gainId })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '0.0000'],
        ['C2', WH, '5.0000'],
        ['E1', WH, '2.0000'],
      ])
    })

    it('stock transfer: moves the named lots, FEFO when none are named', async () => {
      await seedLots()
      const named = await ok(backend, 'inventory:createTransfer', {
        fromWarehouseId: WH,
        toWarehouseId: WH2,
        lines: [{ itemId: LOT, qty: '3' }],
      })
      const namedId = (named.transfer as { id: string }).id
      const [tl] = await lineIds(backend, 'stock_transfer_lines', 'transfer_id', namedId)
      await setLots('stock_transfer', namedId, [{ lineId: tl, lots: [{ lotNo: 'C2', qty: '3' }] }])
      await ok(backend, 'inventory:postTransfer', { id: namedId })
      const fefo = await ok(backend, 'inventory:createTransfer', {
        fromWarehouseId: WH,
        toWarehouseId: WH2,
        lines: [{ itemId: LOT, qty: '1' }],
      })
      await ok(backend, 'inventory:postTransfer', { id: (fefo.transfer as { id: string }).id })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '1.0000'],
        ['C1', WH2, '1.0000'],
        ['C2', WH, '2.0000'],
        ['C2', WH2, '3.0000'],
      ])
      expect(await stockQty(backend, LOT, WH2)).toBe('4.0000')
    })

    it('cashier sale: takes inline serials, refuses a serial line without one', async () => {
      await receive(backend, SER, '2', [
        { lotNo: 'S1', qty: '1' },
        { lotNo: 'S2', qty: '1' },
      ])
      await ok(backend, 'pos:openShift', { openingCash: '0' })
      await expectRefused(
        backend,
        'pos:sell',
        {
          lines: [{ itemId: SER, qty: '1', unitPrice: '15000' }],
          taxRate: '0',
          cashTendered: '15000',
        },
        err('SERIALS_REQUIRED', 'serials_required: SKU-SER')
      )
      const sale = await ok(backend, 'pos:sell', {
        lines: [{ itemId: SER, qty: '1', unitPrice: '15000', lots: [{ lotNo: 'S2', qty: '1' }] }],
        taxRate: '0',
        cashTendered: '15000',
      })
      expect(await lotLevels(backend, SER)).toEqual([
        ['S1', WH, '1.0000'],
        ['S2', WH, '0.0000'],
      ])
      const invoiceId = sale.invoiceId as string
      const [il] = await lineIds(backend, 'sales_invoice_lines', 'sales_invoice_id', invoiceId)
      expect(
        await call(backend, 'lots:forDocument', { docType: 'sales_invoice', docId: invoiceId })
      ).toEqual({
        ok: true,
        lots: [{ lineId: il, lotNo: 'S2', qty: '1.0000', expiryDate: null, mfgDate: null }],
      })
    })

    it('project material: issues FEFO lots or the named lots', async () => {
      await seedLots()
      const project = await ok(backend, 'projects:create', {
        name: 'Klinik',
        kind: 'services',
        customerId: CUST,
        contractValue: '1000000',
        retentionPct: '0',
        withholdingRate: '0',
      })
      const projectId = (project.project as { id: string }).id
      await ok(backend, 'projects:issueMaterial', { projectId, date: T0, itemId: LOT, qty: '1' })
      await ok(backend, 'projects:issueMaterial', {
        projectId,
        date: T0,
        itemId: LOT,
        qty: '2',
        lots: [{ lotNo: 'C2', qty: '2' }],
      })
      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '1.0000'],
        ['C2', WH, '3.0000'],
      ])
    })
    it('every void returns the lots its document moved', async () => {
      await seedLots()
      const d = await ok(backend, 'delivery:create', {
        customerId: CUST,
        warehouseId: WH,
        issuedAtUtc: T0,
        lines: [{ itemId: LOT, qty: '2' }],
      })
      const deliveryId = (d.delivery as { id: string }).id
      await ok(backend, 'delivery:ship', { id: deliveryId })
      await ok(backend, 'delivery:void', { id: deliveryId })

      const bill = await ok(backend, 'purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        lines: [{ itemId: LOT, qty: '1', unitCost: '1000', taxRate: '0' }],
      })
      const billId = (bill.vendorBill as { id: string }).id
      const [bl] = await lineIds(backend, 'vendor_bill_lines', 'vendor_bill_id', billId)
      await setLots('vendor_bill', billId, [{ lineId: bl, lots: [{ lotNo: 'H1', qty: '1' }] }])
      await ok(backend, 'purchasing:postVendorBill', { billId })
      await ok(backend, 'purchasing:voidVendorBill', { billId })

      const invoiceId = await draftInvoice(LOT, '1')
      await ok(backend, 'sales:postInvoice', { invoiceId })
      const note = await ok(backend, 'sales:createCreditNote', {
        invoiceId,
        lines: [{ itemId: LOT, qty: '1', unitPrice: '15000', taxRate: '0', restock: true }],
      })
      const noteId = (note.creditNote as { id: string }).id
      const [nl] = await lineIds(backend, 'sales_credit_note_lines', 'credit_note_id', noteId)
      await setLots('sales_credit_note', noteId, [
        { lineId: nl, lots: [{ lotNo: 'C1', qty: '1' }] },
      ])
      await ok(backend, 'sales:postCreditNote', { creditNoteId: noteId })
      await ok(backend, 'sales:voidCreditNote', { creditNoteId: noteId })

      const bill2 = await ok(backend, 'purchasing:createVendorBill', {
        supplierId: SUP,
        currencyCode: 'IDR',
        lines: [{ itemId: LOT, qty: '2', unitCost: '1000', taxRate: '0' }],
      })
      const bill2Id = (bill2.vendorBill as { id: string }).id
      const [b2l] = await lineIds(backend, 'vendor_bill_lines', 'vendor_bill_id', bill2Id)
      await setLots('vendor_bill', bill2Id, [{ lineId: b2l, lots: [{ lotNo: 'H2', qty: '2' }] }])
      await ok(backend, 'purchasing:postVendorBill', { billId: bill2Id })
      const debit = await ok(backend, 'purchasing:createDebitNote', {
        billId: bill2Id,
        lines: [{ itemId: LOT, qty: '1', unitCost: '1000', taxRate: '0', restock: true }],
      })
      const debitId = (debit.debitNote as { id: string }).id
      const [dl] = await lineIds(backend, 'purchase_debit_note_lines', 'debit_note_id', debitId)
      await setLots('purchase_debit_note', debitId, [
        { lineId: dl, lots: [{ lotNo: 'H2', qty: '1' }] },
      ])
      await ok(backend, 'purchasing:postDebitNote', { debitNoteId: debitId })
      await ok(backend, 'purchasing:voidDebitNote', { debitNoteId: debitId })

      const project = await ok(backend, 'projects:create', {
        name: 'Klinik',
        kind: 'services',
        customerId: CUST,
        contractValue: '1000000',
        retentionPct: '0',
        withholdingRate: '0',
      })
      const projectId = (project.project as { id: string }).id
      const cost = await ok(backend, 'projects:issueMaterial', {
        projectId,
        date: T0,
        itemId: LOT,
        qty: '1',
        lots: [{ lotNo: 'C2', qty: '1' }],
      })
      await ok(backend, 'projects:voidCost', { projectId, id: (cost.cost as { id: string }).id })

      expect(await lotLevels(backend, LOT)).toEqual([
        ['C1', WH, '1.0000'],
        ['C2', WH, '5.0000'],
        ['H1', WH, '0.0000'],
        ['H2', WH, '2.0000'],
      ])
      const voids = new Set((await movementLots(backend, LOT)).map((r) => r[0]))
      for (const refType of [
        'delivery_order_void',
        'vendor_bill_void',
        'sales_credit_note_void',
        'purchase_debit_note_void',
        'project_cost_void',
      ]) {
        expect(voids.has(refType), refType).toBe(true)
      }
    })

    it('refuses lots on a tracked line that does not move stock', async () => {
      const poId = await confirmedPo([{ itemId: LOT, qty: '2' }])
      const receiptId = await draftReceipt(poId, ['2'])
      const [rl] = await lineIds(backend, 'goods_receipt_lines', 'goods_receipt_id', receiptId)
      await setLots('goods_receipt', receiptId, [{ lineId: rl, lots: [{ lotNo: 'G1', qty: '2' }] }])
      await ok(backend, 'receipts:receive', { id: receiptId })
      const billed = await ok(backend, 'receipts:bill', { id: receiptId })
      const billId = billed.billId as string
      const [bl] = await lineIds(backend, 'vendor_bill_lines', 'vendor_bill_id', billId)
      await expectRefused(
        backend,
        'lots:setDocumentLots',
        {
          docType: 'vendor_bill',
          docId: billId,
          lines: [{ lineId: bl, lots: [{ lotNo: 'G1', qty: '2' }] }],
        },
        err('LOTS_NOT_ALLOWED', 'lots_not_allowed: SKU-LOT')
      )
    })
  })

  describe('lots:trace', () => {
    it('lists every movement of a lot with document number and party, voids included', async () => {
      await seedLots()
      const invoiceId = await draftInvoice(LOT, '3')
      await ok(backend, 'sales:postInvoice', { invoiceId })
      await ok(backend, 'sales:voidInvoice', { invoiceId })
      const number = await docNumber('sales_invoices', invoiceId)
      const ts = (
        await backend.sql<{ ts_utc: number }>(
          'SELECT ts_utc FROM stock_movements WHERE item_id = ? ORDER BY rowid',
          [LOT]
        )
      ).map((r) => r.ts_utc)
      const res = await call(backend, 'lots:trace', { lotId: await lotId('C2') })
      const get = await call(backend, 'lots:get', { id: await lotId('C2') })
      const sold = {
        refId: invoiceId,
        documentNumber: number,
        partyType: 'customer',
        partyId: CUST,
        partyName: 'PT Alfa',
        warehouseId: WH,
        warehouseCode: 'MAIN',
      }
      expect(res).toEqual({
        ok: true,
        lot: get.lot,
        movements: [
          {
            tsUtc: ts[0],
            refType: null,
            refId: null,
            documentNumber: null,
            partyType: null,
            partyId: null,
            partyName: null,
            warehouseId: WH,
            warehouseCode: 'MAIN',
            qtyIn: '5.0000',
            qtyOut: '0.0000',
          },
          { tsUtc: ts[1], refType: 'sales_invoice', ...sold, qtyIn: '0.0000', qtyOut: '1.0000' },
          {
            tsUtc: ts[2],
            refType: 'sales_invoice_void',
            ...sold,
            qtyIn: '1.0000',
            qtyOut: '0.0000',
          },
        ],
      })
    })

    it('names the supplier of a received lot', async () => {
      const poId = await confirmedPo([{ itemId: LOT, qty: '2' }])
      const receiptId = await draftReceipt(poId, ['2'])
      const [l1] = await lineIds(backend, 'goods_receipt_lines', 'goods_receipt_id', receiptId)
      await setLots('goods_receipt', receiptId, [{ lineId: l1, lots: [{ lotNo: 'G1', qty: '2' }] }])
      await ok(backend, 'receipts:receive', { id: receiptId })
      const res = await call(backend, 'lots:trace', { lotId: await lotId('G1') })
      const movements = res.movements as Envelope[]
      expect(movements).toHaveLength(1)
      expect(movements[0]).toMatchObject({
        refType: 'goods_receipt',
        refId: receiptId,
        documentNumber: await docNumber('goods_receipts', receiptId),
        partyType: 'supplier',
        partyId: SUP,
        partyName: 'PT Pemasok',
        qtyIn: '2.0000',
        qtyOut: '0.0000',
      })
      expect(guard(await call(backend, 'lots:trace', { lotId: 'ghost' }))).toEqual({
        ok: false,
        code: 'NOT_FOUND',
      })
    })
  })
})
