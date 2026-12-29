/**
 * Parity — "prices include tax" on purchases, and a purchase order that is
 * billed through its goods receipts.
 *
 * Runs against the Rust core. A PO of 10 × 16,650 including 11 % tax is
 * 166,500: 150,000 of goods and 16,500 of tax. Stock, 2150 (received, not
 * billed), the bill and the payable all have to say so.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import {
  ACC,
  caller,
  ITEM,
  ITEM_B,
  insertRate,
  ledger,
  SERVICE,
  SUP,
  SUP_B,
  seedPurchasing,
  stockLevels,
  WH,
} from './purchasing-kit'

interface Line {
  itemId?: string
  description: string
  qty: string
  unitPrice: string
  taxRate: string
}
interface Po {
  id: string
  status: string
  subtotal: string
  taxAmount: string
  total: string
  pricesIncludeTax?: boolean
  progress?: string
  lines?: Array<{ id: string }>
}
interface Bill {
  id: string
  status: string
  subtotal: string
  taxAmount: string
  total: string
  balanceDueBase: string
  purchaseOrderId: string | null
  goodsReceiptId?: string
  pricesIncludeTax?: boolean
}

const line = (over: Partial<Line> = {}): Line => ({
  itemId: ITEM,
  description: 'Kertas A4',
  qty: '10',
  unitPrice: '16650',
  taxRate: '11',
  ...over,
})

describe.each(BACKENDS)('purchases with tax in the price ($name backend)', (backend) => {
  const call = caller(backend)

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await seedPurchasing(backend)
  })
  afterEach(async () => {
    await backend.stop()
  })

  async function ok(channel: string, payload: unknown): Promise<Envelope> {
    const res = await call(channel, payload)
    if (res.ok !== true) throw new Error(`${channel}: ${JSON.stringify(res)}`)
    return res
  }

  async function po(over: Record<string, unknown> = {}, confirm = true): Promise<Po> {
    const res = await ok('purchasing:createPurchaseOrder', {
      supplierId: SUP,
      currencyCode: 'IDR',
      pricesIncludeTax: true,
      lines: [line()],
      ...over,
    })
    const made = res.purchaseOrder as Po
    if (confirm) {
      await ok('purchasing:updatePurchaseOrderStatus', { id: made.id, status: 'sent' })
      await ok('purchasing:updatePurchaseOrderStatus', { id: made.id, status: 'confirmed' })
    }
    return made
  }

  async function readPo(id: string): Promise<Po> {
    return (await ok('purchasing:getPurchaseOrder', { id })).purchaseOrder as Po
  }

  async function listedPo(id: string): Promise<Po> {
    const rows = (await ok('purchasing:listPurchaseOrders', {})).purchaseOrders as Po[]
    return rows.find((row) => row.id === id) as Po
  }

  /** Receive `qty` of each PO line (in line order); '0' skips the line. */
  async function receive(poId: string, qtys: string[]): Promise<string> {
    const open = (await ok('receipts:openLines', { purchaseOrderId: poId })).lines as Array<{
      orderLineId: string
    }>
    const res = await ok('receipts:create', {
      purchaseOrderId: poId,
      issuedAtUtc: T0,
      lines: open
        .map((l, i) => ({ orderLineId: l.orderLineId, qty: qtys[i] ?? '0' }))
        .filter((l) => l.qty !== '0'),
    })
    const id = (res.receipt as { id: string }).id
    await ok('receipts:receive', { id })
    return id
  }

  async function billReceipt(id: string): Promise<Bill> {
    const billId = (await ok('receipts:bill', { id })).billId as string
    return readBill(billId)
  }

  async function readBill(id: string): Promise<Bill> {
    return (await ok('purchasing:getVendorBill', { id })).vendorBill as Bill
  }

  /** debit − credit of one account over every live entry, 4 dp. */
  async function balance(code: string): Promise<string> {
    const rows = await backend.sql<{ debit: string; credit: string }>(
      `SELECT l.debit, l.credit FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE l.account_id = ? AND e.deleted_at IS NULL`,
      [ACC[code] as string]
    )
    let sum = 0n
    const units = (text: string) => BigInt(Math.round(Number(text) * 10_000))
    for (const r of rows) sum += units(r.debit) - units(r.credit)
    return (Number(sum) / 10_000).toFixed(4)
  }

  const book = async (codes: string[]) =>
    Object.fromEntries(await Promise.all(codes.map(async (c) => [c, await balance(c)])))

  const totals = (d: { subtotal: string; taxAmount: string; total: string }) => [
    d.subtotal,
    d.taxAmount,
    d.total,
  ]

  // ── the flag on the order ────────────────────────────────────────────────

  it('a PO keeps the flag: create, get, list, edit, untick', async () => {
    const made = await po({}, false)
    expect(totals(made)).toEqual(['150000.0000', '16500.0000', '166500.0000'])
    expect(made.pricesIncludeTax).toBe(true)
    expect((await readPo(made.id)).pricesIncludeTax).toBe(true)
    expect((await listedPo(made.id)).pricesIncludeTax).toBe(true)

    // An edit that does not mention the flag keeps it.
    const kept = await ok('purchasing:updatePurchaseOrder', {
      id: made.id,
      lines: [line({ qty: '20' })],
    })
    expect(totals(kept.purchaseOrder as Po)).toEqual(['300000.0000', '33000.0000', '333000.0000'])
    expect((kept.purchaseOrder as Po).pricesIncludeTax).toBe(true)

    // false counts, with lines and without.
    const off = await ok('purchasing:updatePurchaseOrder', {
      id: made.id,
      pricesIncludeTax: false,
      lines: [line()],
    })
    expect(totals(off.purchaseOrder as Po)).toEqual(['166500.0000', '18315.0000', '184815.0000'])
    expect((off.purchaseOrder as Po).pricesIncludeTax).toBeUndefined()
    const on = await ok('purchasing:updatePurchaseOrder', { id: made.id, pricesIncludeTax: true })
    expect(totals(on.purchaseOrder as Po)).toEqual(['150000.0000', '16500.0000', '166500.0000'])
    expect((await listedPo(made.id)).lines).toEqual([
      expect.objectContaining({ unitPrice: '16650.0000', lineTotal: '166500.0000' }),
    ])
  })

  it('unticking a draft bill counts', async () => {
    const lines = [{ itemId: ITEM, qty: '10', unitCost: '16650', taxRate: '11' }]
    const res = await ok('purchasing:createVendorBill', {
      supplierId: SUP,
      currencyCode: 'IDR',
      pricesIncludeTax: true,
      lines,
    })
    const id = (res.vendorBill as Bill).id
    const off = await ok('purchasing:updateVendorBill', {
      billId: id,
      pricesIncludeTax: false,
      lines,
    })
    expect(totals(off.vendorBill as Bill)).toEqual(['166500.0000', '18315.0000', '184815.0000'])
    expect((off.vendorBill as Bill).pricesIncludeTax).toBeUndefined()
  })

  // ── receipt → stock → bill → payment ─────────────────────────────────────

  it('stock, 2150, the bill and the payable agree and clear', async () => {
    const order = await po()
    const receiptId = await receive(order.id, ['10'])
    expect((await ok('receipts:get', { id: receiptId })).receipt).toMatchObject({
      value: '150000.0000',
      lines: [expect.objectContaining({ unitCost: '15000.0000' })],
    })
    expect(await stockLevels(backend)).toEqual([
      { item_id: ITEM, warehouse_id: WH, qty: '10.0000', avg_cost: '15000.0000' },
    ])
    expect(await book(['1300', '2150'])).toEqual({ '1300': '150000.0000', '2150': '-150000.0000' })

    const bill = await billReceipt(receiptId)
    expect(totals(bill)).toEqual(['150000.0000', '16500.0000', '166500.0000'])
    expect(bill.pricesIncludeTax).toBe(true)

    await ok('purchasing:postVendorBill', { billId: bill.id })
    expect(await book(['1300', '1400', '2100', '2150', '5300'])).toEqual({
      '1300': '150000.0000',
      '1400': '16500.0000',
      '2100': '-166500.0000',
      '2150': '0.0000',
      '5300': '0.0000',
    })
    await ok('purchasing:recordPaymentMade', {
      supplierId: SUP,
      billId: bill.id,
      amount: '166500',
      currencyCode: 'IDR',
    })
    expect(await balance('2100')).toBe('0.0000')
    expect((await readBill(bill.id)).status).toBe('paid')
  })

  it('the receipt memo follows the company: Indonesian at home, English elsewhere', async () => {
    const memos = async (country: string | null) => {
      if (country) {
        await backend.exec(
          "INSERT INTO settings (key, value, updated_at) VALUES ('company.region', ?, ?)",
          [
            JSON.stringify({
              country,
              baseCurrency: 'IDR',
              timezone: 'Asia/Jakarta',
              fiscalYearStartMonth: 1,
            }),
            T0,
          ]
        )
      }
      const id = await receive((await po()).id, ['10'])
      await ok('receipts:void', { id })
      const entries = await ledger(backend, id, ['goods_receipt', 'goods_receipt_void'])
      return entries.map((e) => e.memo.replace(/ \S+$/, ''))
    }
    expect(await memos(null)).toEqual(['Penerimaan barang', 'Batal penerimaan barang'])
    expect(await memos('SG')).toEqual(['Goods receipt', 'Void goods receipt'])
  })

  it('partial receipts of several rates clear 2150 one by one', async () => {
    const order = await po({
      lines: [
        line({ qty: '7', unitPrice: '9999' }),
        line({ itemId: ITEM_B, description: 'Tinta', qty: '3', unitPrice: '12345', taxRate: '5' }),
      ],
    })
    let payable = 0
    for (const qtys of [
      ['3', '0'],
      ['4', '1'],
      ['0', '2'],
    ]) {
      const bill = await billReceipt(await receive(order.id, qtys))
      await ok('purchasing:postVendorBill', { billId: bill.id })
      payable += Number(bill.total)
      expect(await balance('2150')).toBe('0.0000')
      expect(await balance('2100')).toBe((-payable).toFixed(4))
      // Only the 4-decimal unit cost may leave a crumb.
      expect(Math.abs(Number(await balance('5300')))).toBeLessThan(0.01)
    }
    expect(payable).toBe(7 * 9999 + 3 * 12345)
  })

  it('a foreign order: net cost in rupiah at the receipt rate', async () => {
    await insertRate(backend, { id: 'r1', base: 'USD', quote: 'IDR', rate: '16000', asOf: T0 - 60 })
    const order = await po({
      supplierId: SUP_B,
      currencyCode: 'USD',
      lines: [line({ qty: '2', unitPrice: '11', taxRate: '10' })],
    })
    expect(totals(order)).toEqual(['20.0000', '2.0000', '22.0000'])
    const bill = await billReceipt(await receive(order.id, ['2']))
    expect(totals(bill)).toEqual(['20.0000', '2.0000', '22.0000'])
    await ok('purchasing:postVendorBill', { billId: bill.id })
    expect(await book(['1300', '1400', '2100', '2150', '5300'])).toEqual({
      '1300': '320000.0000',
      '1400': '32000.0000',
      '2100': '-352000.0000',
      '2150': '0.0000',
      '5300': '0.0000',
    })
  })

  it('goods received at the old gross cost still bill at the PO total', async () => {
    const order = await po()
    const receiptId = await receive(order.id, ['10'])
    // What an earlier version booked: 16,650 a piece, tax included.
    await backend.exec('UPDATE goods_receipt_lines SET unit_cost = ? WHERE goods_receipt_id = ?', [
      '16650.0000',
      receiptId,
    ])
    await backend.exec(
      "UPDATE journal_entry_lines SET debit = '166500.0000' WHERE debit <> '0.0000'"
    )
    await backend.exec(
      "UPDATE journal_entry_lines SET credit = '166500.0000' WHERE credit <> '0.0000'"
    )
    const bill = await billReceipt(receiptId)
    await ok('purchasing:postVendorBill', { billId: bill.id })
    expect(await book(['2100', '2150', '5300'])).toEqual({
      '2100': '-166500.0000',
      '2150': '0.0000',
      '5300': '-16500.0000',
    })
  })

  // ── a bill without a receipt, and its return ─────────────────────────────

  it('a direct bill books goods and services without their tax', async () => {
    const res = await ok('purchasing:createVendorBill', {
      supplierId: SUP,
      currencyCode: 'IDR',
      pricesIncludeTax: true,
      lines: [
        { itemId: ITEM, qty: '10', unitCost: '16650', taxRate: '11' },
        { itemId: SERVICE, qty: '1', unitCost: '111000', taxRate: '11' },
      ],
    })
    const bill = res.vendorBill as Bill
    expect(totals(bill)).toEqual(['250000.0000', '27500.0000', '277500.0000'])
    await ok('purchasing:postVendorBill', { billId: bill.id })
    const [entry] = await ledger(backend, bill.id, ['vendor_bill'])
    expect(entry?.lines.map((l) => [l.code, l.debit, l.credit])).toEqual([
      ['1300', '150000.0000', '0.0000'],
      ['5900', '100000.0000', '0.0000'],
      ['1400', '27500.0000', '0.0000'],
      ['2100', '0.0000', '277500.0000'],
    ])
    expect(await stockLevels(backend)).toEqual([
      { item_id: ITEM, warehouse_id: WH, qty: '10.0000', avg_cost: '15000.0000' },
    ])

    // Paying it clears the whole debt, services included.
    for (const [amount, left] of [
      ['77500', '-200000.0000'],
      ['200000', '0.0000'],
    ] as const) {
      const paid = await ok('purchasing:recordPaymentMade', {
        supplierId: SUP,
        billId: bill.id,
        amount,
        currencyCode: 'IDR',
      })
      expect((paid.payment as { amountBase: string }).amountBase).toBe(`${amount}.0000`)
      expect(await book(['2100'])).toEqual({ '2100': left })
    }
  })

  it('a return against such a bill gives back the price with its tax inside', async () => {
    const order = await po()
    const bill = await billReceipt(await receive(order.id, ['10']))
    await ok('purchasing:postVendorBill', { billId: bill.id })
    // The prices come from the bill, so its flag does too, whatever is sent.
    for (const flag of [{}, { pricesIncludeTax: false }]) {
      const res = await ok('purchasing:createDebitNote', {
        billId: bill.id,
        ...flag,
        lines: [{ itemId: ITEM, qty: '5' }],
      })
      const note = res.debitNote as Po
      expect(totals(note)).toEqual(['75000.0000', '8250.0000', '83250.0000'])
      expect(note.pricesIncludeTax).toBe(true)
      await ok('purchasing:postDebitNote', { debitNoteId: note.id })
    }
    expect(await book(['1300', '1400', '2100', '5100'])).toEqual({
      '1300': '0.0000',
      '1400': '0.0000',
      '2100': '0.0000',
      '5100': '0.0000',
    })
  })

  // ── M6: the order knows it is billed ─────────────────────────────────────

  it('a PO billed through its receipt is linked and finished', async () => {
    const order = await po()
    const receiptId = await receive(order.id, ['10'])
    expect(await readPo(order.id)).toMatchObject({ status: 'confirmed', progress: 'received' })
    const bill = await billReceipt(receiptId)
    expect(bill).toMatchObject({ purchaseOrderId: order.id, goodsReceiptId: receiptId })
    const done = await readPo(order.id)
    expect(done.status).toBe('billed')
    expect(done.progress).toBeUndefined()

    // Deleting the draft bill opens receipt and order again.
    await ok('purchasing:deleteVendorBill', { billId: bill.id })
    expect(await readPo(order.id)).toMatchObject({ status: 'confirmed', progress: 'received' })
    const again = await billReceipt(receiptId)
    await ok('purchasing:postVendorBill', { billId: again.id })
    expect((await readPo(order.id)).status).toBe('billed')
    await ok('purchasing:voidVendorBill', { billId: again.id })
    expect(await readPo(order.id)).toMatchObject({ status: 'confirmed', progress: 'received' })
  })

  it('partial receipts and partial bills show, and only the last bill finishes the PO', async () => {
    const order = await po()
    expect((await readPo(order.id)).progress).toBeUndefined()
    const first = await receive(order.id, ['4'])
    expect(await readPo(order.id)).toMatchObject({
      status: 'confirmed',
      progress: 'partly_received',
    })
    const firstBill = await billReceipt(first)
    expect(await listedPo(order.id)).toMatchObject({
      status: 'confirmed',
      progress: 'partly_billed',
    })
    const secondBill = await billReceipt(await receive(order.id, ['6']))
    expect((await readPo(order.id)).status).toBe('billed')

    // Either bill going away opens it again, the other one still counting.
    await ok('purchasing:deleteVendorBill', { billId: firstBill.id })
    expect(await readPo(order.id)).toMatchObject({
      status: 'confirmed',
      progress: 'partly_billed',
    })
    expect((await readBill(secondBill.id)).purchaseOrderId).toBe(order.id)
  })

  it('a receipt bill stays with its order when it is edited', async () => {
    const order = await po()
    const bill = await billReceipt(await receive(order.id, ['10']))
    const res = await ok('purchasing:updateVendorBill', {
      billId: bill.id,
      purchaseOrderId: null,
      lines: [{ itemId: ITEM, qty: '10', unitCost: '16650', taxRate: '11' }],
    })
    expect(res.vendorBill).toMatchObject({ purchaseOrderId: order.id, total: '166500.0000' })
    expect((await readPo(order.id)).status).toBe('billed')
  })

  it('a draft bill cannot be pointed at an order that has receipts', async () => {
    const order = await po()
    await receive(order.id, ['10'])
    const res = await ok('purchasing:createVendorBill', {
      supplierId: SUP,
      currencyCode: 'IDR',
      lines: [{ itemId: ITEM, qty: '10', unitCost: '16650', taxRate: '11' }],
    })
    expect(
      await call('purchasing:updateVendorBill', {
        billId: (res.vendorBill as Bill).id,
        purchaseOrderId: order.id,
      })
    ).toEqual({
      ok: false,
      code: 'PURCHASING_INVALID_INPUT',
      message: 'purchase_order_has_receipts: bill the order through its goods receipts',
    })
  })

  it('a tax code on the order reaches the receipt bill while it still means the same', async () => {
    const code = (
      await ok('taxes:save', {
        code: 'IN11',
        name: 'Masukan 11',
        rate: '11',
        kind: 'purchase',
        isWithholding: false,
        outputAccountCode: null,
        inputAccountCode: '1400',
        isActive: true,
      })
    ).taxCode as { id: string }
    const order = await po({ lines: [{ ...line(), taxCodeId: code.id }] })
    const first = await billReceipt(await receive(order.id, ['4']))
    const codes = () =>
      backend.sql('SELECT tax_rate, tax_code_id FROM vendor_bill_lines ORDER BY rowid')
    expect(await codes()).toEqual([{ tax_rate: '11', tax_code_id: code.id }])
    expect(first.total).toBe('66600.0000')
    // Switched off since: the agreed rate stays, the code is dropped.
    await backend.exec('UPDATE tax_codes SET is_active = 0 WHERE id = ?', [code.id])
    const second = await billReceipt(await receive(order.id, ['6']))
    expect(second.total).toBe('99900.0000')
    expect((await codes())[1]).toEqual({ tax_rate: '11', tax_code_id: null })
  })

  // ── services on the order ────────────────────────────────────────────────

  const service = (qty = '2') =>
    line({ itemId: SERVICE, description: 'Pasang', qty, unitPrice: '111000' })

  async function billLines(id: string): Promise<Array<[string, string]>> {
    const rows = (await ok('purchasing:getVendorBill', { id })).lines as Array<{
      itemId: string
      qty: string
    }>
    return rows.map((l) => [l.itemId, l.qty])
  }

  it('services go on the first bill of the order, once', async () => {
    const order = await po({ lines: [line(), service()] })
    const first = await receive(order.id, ['4'])
    const second = await receive(order.id, ['6'])
    const firstBill = await billReceipt(first)
    expect(await billLines(firstBill.id)).toEqual([
      [ITEM, '4.0000'],
      [SERVICE, '2.0000'],
    ])
    const secondBill = await billReceipt(second)
    expect(await billLines(secondBill.id)).toEqual([[ITEM, '6.0000']])
    expect(Number(firstBill.total) + Number(secondBill.total)).toBe(Number(order.total))
    expect((await readPo(order.id)).status).toBe('billed')

    await ok('purchasing:postVendorBill', { billId: firstBill.id })
    await ok('purchasing:postVendorBill', { billId: secondBill.id })
    expect(await book(['1300', '1400', '2100', '2150', '5900'])).toEqual({
      '1300': '150000.0000',
      '1400': '38500.0000',
      '2100': '-388500.0000',
      '2150': '0.0000',
      '5900': '200000.0000',
    })
    // The bill that carried the services goes: they are open again.
    await ok('purchasing:voidVendorBill', { billId: firstBill.id })
    expect((await readPo(order.id)).status).toBe('confirmed')
    expect(await billLines((await billReceipt(first)).id)).toEqual([
      [ITEM, '4.0000'],
      [SERVICE, '2.0000'],
    ])
    expect((await readPo(order.id)).status).toBe('billed')
  })

  it('a service taken out of the draft keeps the order open until it is billed', async () => {
    const order = await po({ lines: [line(), service()] })
    const bill = await billReceipt(await receive(order.id, ['10']))
    expect((await readPo(order.id)).status).toBe('billed')
    const goods = { itemId: ITEM, qty: '10', unitCost: '16650', taxRate: '11' }
    const fee = { itemId: SERVICE, unitCost: '111000', taxRate: '11' }
    await ok('purchasing:updateVendorBill', {
      billId: bill.id,
      lines: [goods, { ...fee, qty: '0.5' }],
    })
    const got = await ok('purchasing:getPurchaseOrder', { id: order.id })
    expect(got.purchaseOrder).toMatchObject({ status: 'confirmed', progress: 'services_left' })
    expect(got.openServiceLines).toEqual([
      expect.objectContaining({ itemId: SERVICE, qty: '1.5000', unitPrice: '111000.0000' }),
    ])

    // The rest is billed straight from the order; its goods still are not.
    const direct = {
      supplierId: SUP,
      currencyCode: 'IDR',
      purchaseOrderId: order.id,
      pricesIncludeTax: true,
    }
    expect(await call('purchasing:createVendorBill', { ...direct, lines: [goods] })).toMatchObject({
      ok: false,
      message: 'purchase_order_has_receipts: bill the order through its goods receipts',
    })
    const rest = (
      await ok('purchasing:createVendorBill', { ...direct, lines: [{ ...fee, qty: '1.5' }] })
    ).vendorBill as Bill
    const done = await ok('purchasing:getPurchaseOrder', { id: order.id })
    expect(done.purchaseOrder).toMatchObject({ status: 'billed' })
    expect(done.openServiceLines).toBeUndefined()
    // Goods cannot slip in later either.
    expect(
      (await call('purchasing:updateVendorBill', { billId: rest.id, lines: [goods] })).ok
    ).toBe(false)
    await ok('purchasing:deleteVendorBill', { billId: rest.id })
    expect(await readPo(order.id)).toMatchObject({
      status: 'confirmed',
      progress: 'services_left',
    })
  })

  // ── editing an order that has receipts ───────────────────────────────────

  it('lines keep their id, so a receipt still bills after the order is edited', async () => {
    const order = await po({
      lines: [line(), line({ itemId: ITEM_B, description: 'Tinta', qty: '5' })],
    })
    const receipt = await receive(order.id, ['4'])
    const [paper, ink] = (await listedPo(order.id)).lines as Array<{ id: string }>
    // Reordered and without ids: matched by item. The new line gets a new id.
    await ok('purchasing:updatePurchaseOrder', {
      id: order.id,
      lines: [
        line({ itemId: ITEM_B, description: 'Tinta', qty: '6' }),
        { ...line({ qty: '4', unitPrice: '11100' }) },
        service('1'),
      ],
    })
    const after = (await listedPo(order.id)).lines as Array<{ id: string }>
    expect(after.slice(0, 2).map((l) => l.id)).toEqual([ink?.id, paper?.id])
    expect(after).toHaveLength(3)
    const bill = await billReceipt(receipt)
    expect(await billLines(bill.id)).toEqual([
      [ITEM, '4.0000'],
      [SERVICE, '1.0000'],
    ])
    // Dropping what was never received finishes the order.
    await ok('purchasing:updatePurchaseOrder', {
      id: order.id,
      lines: [{ ...line({ qty: '4' }), id: paper?.id }, service('1')],
    })
    expect((await readPo(order.id)).status).toBe('billed')
  })

  it('a received line stays, with its item and at least what was received', async () => {
    const order = await po({ lines: [line(), line({ itemId: ITEM_B, description: 'B' })] })
    await receive(order.id, ['4'])
    const [paper] = (await listedPo(order.id)).lines as Array<{ id: string }>
    const before = await listedPo(order.id)
    const refused = async (payload: Record<string, unknown>, message: string) => {
      expect(await call('purchasing:updatePurchaseOrder', { id: order.id, ...payload })).toEqual({
        ok: false,
        code: 'PURCHASING_INVALID_INPUT',
        message,
      })
      expect(await listedPo(order.id)).toEqual(before)
    }
    await refused({ lines: [line({ itemId: ITEM_B })] }, 'order_line_received: SKU-A')
    await refused({ lines: [] }, 'order_line_received: SKU-A')
    await refused(
      { lines: [{ ...line({ itemId: ITEM_B }), id: paper?.id }] },
      'order_line_received: SKU-A'
    )
    await refused(
      { lines: [line({ qty: '3.9' })] },
      'order_qty_below_received: SKU-A 3.9000 < 4.0000'
    )
    await refused(
      { supplierId: SUP_B },
      'order_party_received: supplier and currency are fixed once goods were received'
    )
  })
})
