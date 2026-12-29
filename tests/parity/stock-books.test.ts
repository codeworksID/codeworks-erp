/**
 * Parity: what 100 simulated users turned up (2026-12-28).
 *
 *   - stock in / out by hand reaches the books, in the company's currency,
 *     so the inventory account always equals the stock value;
 *   - a customer or supplier with an open balance cannot be deleted;
 *   - live items never share a barcode, not even through the Trash;
 *   - a name of only spaces is not a name.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_WINDOW } from './fixtures'
import { BACKENDS, login, ROOT, T0 } from './harness'
import { call, mainWarehouse, newItem, ok, type Row } from './inventory-kit'

describe.each(BACKENDS)('stock and the books ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.seedUser(ROOT)
    await backend.setNow(T0)
    await login(backend, ROOT, ADMIN_WINDOW)
  })
  afterEach(() => backend.stop())

  const run = (channel: string, payload: Row) => call(backend, channel, payload)
  const must = (channel: string, payload: Row) => ok(backend, channel, payload)

  async function balances(): Promise<Record<string, number>> {
    const res = await must('accounting:getTrialBalance', {})
    const rows = res.rows as { code: string; balance: string }[]
    return Object.fromEntries(rows.map((r) => [r.code, Number(r.balance)]))
  }

  async function stockValue(): Promise<number> {
    const res = await must('inventory:listStockLevels', {})
    return (res.levels as { qty: string; avgCost: string }[]).reduce(
      (sum, l) => sum + Number(l.qty) * Number(l.avgCost),
      0
    )
  }

  async function invoice(customerId: string, itemId: string, qty: string): Promise<string> {
    const res = await must('sales:createInvoice', {
      customerId,
      currencyCode: 'IDR',
      lines: [{ itemId, qty, unitPrice: '100' }],
    })
    const { id } = res.invoice as { id: string }
    await must('sales:postInvoice', { invoiceId: id })
    return id
  }

  it('stock in is capital, stock out is a difference, and the account matches the shelves', async () => {
    const warehouseId = await mainWarehouse(backend)
    const itemId = await newItem(backend, { sku: 'S-1', name: 'Shirt' })
    await must('inventory:receiveStock', { itemId, warehouseId, qty: '10', unitCost: '60' })
    expect(await balances()).toMatchObject({ 1300: 600, 3100: -600 })

    const customer = (await must('masters:saveCustomer', { name: 'Anna' })).customer as Row
    await invoice(String(customer.id), itemId, '5')
    await must('inventory:issueStock', { itemId, warehouseId, qty: '1' })
    expect(await balances()).toMatchObject({ 1300: 240, 5300: 60, 5100: 300 })
    expect(await stockValue()).toBe(240)

    const entries = await backend.sql<Row>(
      `SELECT e.memo, e.ts_utc, m.qty_in, m.qty_out, l.debit, l.credit, l.currency_code
         FROM journal_entries e
         JOIN stock_movements m ON m.id = e.ref_id
         JOIN journal_entry_lines l ON l.journal_entry_id = e.id
         JOIN chart_of_accounts a ON a.id = l.account_id AND a.code = '1300'
        WHERE e.ref_type = 'stock_movement' ORDER BY e.rowid`
    )
    const line = { ts_utc: T0, currency_code: 'IDR' }
    expect(entries).toEqual([
      {
        ...line,
        memo: 'Stok masuk S-1',
        qty_in: '10.0000',
        qty_out: '0.0000',
        debit: '600.0000',
        credit: '0.0000',
      },
      {
        ...line,
        memo: 'Stok keluar S-1',
        qty_in: '0.0000',
        qty_out: '1.0000',
        debit: '0.0000',
        credit: '60.0000',
      },
    ])
  })

  it('uses the base currency of the company', async () => {
    await must('region:apply', {
      country: 'US',
      baseCurrency: 'USD',
      timezone: 'America/New_York',
      fiscalYearStartMonth: 1,
    })
    const warehouseId = await mainWarehouse(backend)
    const itemId = await newItem(backend, { sku: 'S-1', name: 'Shirt', defaultCost: '3' })
    await must('inventory:receiveStock', { itemId, warehouseId, qty: '2' })
    const count = await must('inventory:createAdjustment', {
      warehouseId,
      kind: 'opname',
      lines: [{ itemId, countedQty: '5' }],
    })
    await must('inventory:postAdjustment', { id: (count.adjustment as Row).id })
    expect(
      await backend.sql('SELECT DISTINCT currency_code AS c FROM journal_entry_lines')
    ).toEqual([{ c: 'USD' }])
    expect(await balances()).toMatchObject({ 1300: 15 })
  })

  it('goods without a cost move without a journal; a closed period moves nothing', async () => {
    const warehouseId = await mainWarehouse(backend)
    const itemId = await newItem(backend, { sku: 'F-1', name: 'Free' })
    const receive = (unitCost: string) =>
      run('inventory:receiveStock', { itemId, warehouseId, qty: '2', unitCost })
    expect(await receive('0')).toMatchObject({ ok: true })
    expect(await backend.sql('SELECT COUNT(*) AS n FROM journal_entries')).toEqual([{ n: 0 }])

    await must('accounting:closePeriod', { closedThroughDate: '2027-12-31' })
    for (const cost of ['0', '5']) {
      expect(await receive(cost)).toMatchObject({ ok: false, code: 'PERIOD_CLOSED' })
    }
    expect(await run('inventory:issueStock', { itemId, warehouseId, qty: '1' })).toMatchObject({
      code: 'PERIOD_CLOSED',
    })
    expect(await stockValue()).toBe(0)
    expect(await backend.sql('SELECT COUNT(*) AS n FROM stock_movements')).toEqual([{ n: 1 }])
  })

  it('a customer who owes money stays until it is settled', async () => {
    const warehouseId = await mainWarehouse(backend)
    const itemId = await newItem(backend, { sku: 'S-1', name: 'Shirt' })
    await must('inventory:receiveStock', { itemId, warehouseId, qty: '10', unitCost: '1' })
    const { id } = (await must('masters:saveCustomer', { name: 'Anna' })).customer as { id: string }
    const invoiceId = await invoice(id, itemId, '1')
    expect(await run('masters:softDeleteCustomer', { id })).toEqual({
      ok: false,
      code: 'MASTERS_HAS_BALANCE',
      message: `customer_has_balance: ${id}`,
    })
    await must('sales:recordPayment', {
      customerId: id,
      invoiceId,
      amount: '100',
      currencyCode: 'IDR',
    })
    expect(await run('masters:softDeleteCustomer', { id })).toEqual({ ok: true })
    expect(await run('masters:softDeleteCustomer', { id })).toMatchObject({
      code: 'MASTERS_CUSTOMER_NOT_FOUND',
    })
  })

  it('a supplier we owe stays until the bill is gone', async () => {
    const itemId = await newItem(backend, { sku: 'S-1', name: 'Shirt' })
    const { id } = (await must('masters:saveSupplier', { name: 'Budi' })).supplier as { id: string }
    const bill = await must('purchasing:createVendorBill', {
      supplierId: id,
      currencyCode: 'IDR',
      lines: [{ itemId, qty: '1', unitCost: '50' }],
    })
    const billId = (bill.vendorBill as Row).id
    await must('purchasing:postVendorBill', { billId })
    expect(await run('masters:softDeleteSupplier', { id })).toEqual({
      ok: false,
      code: 'MASTERS_HAS_BALANCE',
      message: `supplier_has_balance: ${id}`,
    })
    await must('purchasing:voidVendorBill', { billId })
    expect(await run('masters:softDeleteSupplier', { id })).toEqual({ ok: true })
  })

  it('one barcode, one item', async () => {
    const barcode = '8991234567890'
    const taken = { ok: false, code: 'INVENTORY_INVALID_INPUT', message: 'barcode_exists: A-1' }
    const a = await newItem(backend, { sku: 'A-1', name: 'A', barcode })
    expect(await run('inventory:createItem', { sku: 'B-1', name: 'B', barcode })).toEqual(taken)
    const b = await newItem(backend, { sku: 'B-1', name: 'B' })
    expect(await run('inventory:updateItem', { id: b, barcode })).toEqual(taken)
    expect(await run('inventory:updateItem', { id: a, name: 'A2', barcode })).toMatchObject({
      ok: true,
    })

    // Files from before this rule can hold a pair; they stay editable.
    await backend.exec('UPDATE items SET barcode = ? WHERE id = ?', [barcode, b])
    expect(await run('inventory:updateItem', { id: b, name: 'B2' })).toMatchObject({ ok: true })
    await must('inventory:updateItem', { id: b, barcode: null })

    await must('inventory:softDeleteItem', { id: a })
    await must('inventory:updateItem', { id: b, barcode })
    const restored = await run('trash:restore', { entity: 'item', id: a })
    expect(restored.ok).toBe(false)
    expect(JSON.stringify(restored)).toContain('barcode')
  })

  it('a broken email address is refused, a blank one is fine', async () => {
    for (const channel of ['masters:saveCustomer', 'masters:saveSupplier']) {
      for (const email of ['not-an-email', 'a@b', 'a b@c.com']) {
        expect(await run(channel, { name: 'A', email }), email).toMatchObject({
          code: 'IPC_VALIDATION_FAILED',
        })
      }
      for (const email of ['', ' a@b.co ']) {
        expect(await run(channel, { name: 'A', email }), email).toMatchObject({ ok: true })
      }
    }
  })

  it('a name of only spaces is refused', async () => {
    const id = await newItem(backend, { sku: 'A-1', name: 'A' })
    for (const [channel, payload] of [
      ['masters:saveCustomer', { name: '   ' }],
      ['masters:saveSupplier', { name: '\t ' }],
      ['inventory:createItem', { name: ' ' }],
      ['inventory:updateItem', { id, name: ' ' }],
    ] as const) {
      expect(await run(channel, payload), channel).toMatchObject({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
  })
})
