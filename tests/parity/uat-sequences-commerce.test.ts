/**
 * Post-merge UAT (plan post-merge-uat): the three document types added by
 * the commerce work (surat jalan, goods receipt, purchase request) are
 * numbered the same way by the TypeScript app and the Rust core: a peek
 * skips numbers already used in their own table, soft-deleted or void
 * rows included, and never consumes a number.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { insertCustomer, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

describe.each(BACKENDS)('UAT: commerce numbering ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
    await insertCustomer(backend, { id: 'c1', code: 'CUST-001', name: 'PT Toko', at: T0 })
    await backend.exec(
      "INSERT INTO suppliers (id, code, name) VALUES ('s1', 'SUP-001', 'PT Pabrik')"
    )
    await backend.exec("INSERT INTO warehouses (id, code, name) VALUES ('wh1', 'WH-UAT', 'Gudang')")
    await backend.exec(
      "INSERT INTO purchase_orders (id, supplier_id, currency_code, status) VALUES ('po1', 's1', 'IDR', 'confirmed')"
    )
  })

  afterEach(async () => {
    await backend.stop()
  })

  const peek = (type: string) => backend.invoke('sequences:peek', { type }, STAFF_WINDOW)

  it('starts every new type at 001 of the current year', async () => {
    expect(await peek('delivery_order')).toEqual({ ok: true, code: 'SJ-001/2027' })
    expect(await peek('goods_receipt')).toEqual({ ok: true, code: 'PB-001/2027' })
    expect(await peek('purchase_request')).toEqual({ ok: true, code: 'PR-001/2027' })
  })

  it('skips numbers already used by a surat jalan, even a void one', async () => {
    await backend.exec(
      "INSERT INTO delivery_orders (id, document_number, customer_id, warehouse_id, status, issued_at_utc, created_at, updated_at) VALUES ('d1', 'SJ-001/2027', 'c1', 'wh1', 'void', ?, ?, ?)",
      [T0, T0, T0]
    )
    expect(await peek('delivery_order')).toEqual({ ok: true, code: 'SJ-002/2027' })
  })

  it('skips numbers already used by a goods receipt', async () => {
    await backend.exec(
      "INSERT INTO goods_receipts (id, document_number, supplier_id, purchase_order_id, warehouse_id, status, issued_at_utc, created_at, updated_at) VALUES ('g1', 'PB-001/2027', 's1', 'po1', 'wh1', 'received', ?, ?, ?)",
      [T0, T0, T0]
    )
    expect(await peek('goods_receipt')).toEqual({ ok: true, code: 'PB-002/2027' })
  })

  it('skips numbers already used by a purchase request, even a deleted one', async () => {
    await backend.exec(
      "INSERT INTO purchase_requests (id, document_number, status, created_at, updated_at, deleted_at) VALUES ('r1', 'PR-001/2027', 'draft', ?, ?, ?)",
      [T0, T0, T0]
    )
    expect(await peek('purchase_request')).toEqual({ ok: true, code: 'PR-002/2027' })
    // Peek never consumes a number.
    expect(await backend.sql("SELECT * FROM settings WHERE key LIKE 'sequence.%'")).toEqual([])
  })
})
