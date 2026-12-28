/**
 * Post-merge UAT (plan post-merge-uat): the commerce work driven the way
 * the app drives it, through `registerIpcHandlers`, with real admin and
 * staff sessions, and the books checked after every flow.
 *
 * Stock only enters through posted documents here, so the stock value
 * must always equal the inventory account (1300).
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>()

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/erp-uat-commerce'),
    isPackaged: false,
    quit: vi.fn(),
    on: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  shell: { openPath: vi.fn(async () => '') },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn)
    }),
    listeners: vi.fn(() => []),
  },
  BrowserWindow: vi.fn(),
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
}))

const { registerIpcHandlers } = await import('../../src/main/ipc/index')
const { applyMigrations, closeDb, getDb, initDb } = await import('../../src/main/db/connection')
const { ARGON2_PRODUCTION, createUser } = await import('../../src/main/auth/service')
const { _resetSessionRegistryForTests } = await import('../../src/main/auth/session-registry')
const { seedChartOfAccounts } = await import('../../src/main/accounting/service')
const { seedCurrencies } = await import('../../src/main/db/seed')
const { flushSync } = await import('../../src/main/audit/writer')
const { createItem, ensureDefaultWarehouse } = await import('../../src/main/inventory/service')
const { createCustomer, createSupplier } = await import('../../src/main/masters/service')
const { createPurchaseOrder, getPurchaseOrderLines, updatePurchaseOrderStatus } = await import(
  '../../src/main/purchasing/service'
)
const { createSalesOrder, createInvoice, updateSalesOrderStatus } = await import(
  '../../src/main/sales/service'
)

const FAST = { ...ARGON2_PRODUCTION, memoryCost: 1024, timeCost: 2 }
const APP_URL = 'app://erp/index.html'
const ADMIN = 1
const STAFF = 2
const STAFF2 = 3

function makeEvent(id: number) {
  return { sender: { id, once: () => {} }, senderFrame: { url: APP_URL, parent: null } }
}

async function call(channel: string, payload: unknown, id: number) {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return (await fn(makeEvent(id), payload)) as Record<string, unknown>
}

/** Call a channel that must succeed; returns the envelope. */
async function ok(channel: string, payload: unknown, id = ADMIN) {
  const res = await call(channel, payload, id)
  expect(res, `${channel} ${JSON.stringify(res)}`).toMatchObject({ ok: true })
  return res
}

let userIds: Record<string, string> = {}

beforeEach(async () => {
  handlers.clear()
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())
  seedChartOfAccounts(getDb())
  ensureDefaultWarehouse()
  _resetSessionRegistryForTests()
  registerIpcHandlers({ isTrustedSenderUrl: (u) => u === APP_URL })
  userIds = {}
  for (const [username, password, role, sender] of [
    ['root', 'root-pass-1', 'admin', ADMIN],
    ['staff', 'staff-pass-1', 'user', STAFF],
    ['staff2', 'staff2-pass-1', 'user', STAFF2],
  ] as const) {
    await createUser({ username, password, role }, FAST)
    const res = await call('auth:login', { username, password }, sender)
    expect(res.ok).toBe(true)
    userIds[username] = (res.user as { id: string }).id
  }
})

afterEach(() => {
  flushSync()
  closeDb()
})

/** Σ(debit − credit) of one account in rupiah (every document here is IDR). */
function balance(code: string): number {
  const row = getDb()
    .prepare(
      `SELECT SUM(CAST(l.debit AS REAL) - CAST(l.credit AS REAL)) AS b
       FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
       JOIN journal_entries e ON e.id = l.journal_entry_id
       WHERE a.code = ? AND e.deleted_at IS NULL`
    )
    .get(code) as { b: number | null }
  return Math.round(row.b ?? 0)
}

const nowSec = () => Math.floor(Date.now() / 1000)
const year = new Date().getFullYear()

function masters() {
  const customer = createCustomer({ code: 'C1', name: 'PT Toko', createdByUserId: null })
  const supplier = createSupplier({ code: 'S1', name: 'PT Pabrik', createdByUserId: null })
  const kopi = createItem({ sku: 'KOPI', name: 'Kopi', sellPrice: '50000', createdByUserId: null })
  return { customer, supplier, kopi }
}

function confirmedPo(supplierId: string, itemId: string, qty: string, unitPrice: string) {
  const po = createPurchaseOrder({
    supplierId,
    currencyCode: 'IDR',
    lines: [{ itemId, description: 'Kopi', qty, unitPrice, taxRate: '0' }],
    createdByUserId: null,
  })
  updatePurchaseOrderStatus(po.id, 'sent')
  updatePurchaseOrderStatus(po.id, 'confirmed')
  return { po, lineId: getPurchaseOrderLines(po.id)[0]?.id ?? '' }
}

/** Buy 20 Kopi at 31,000 through a goods receipt and a posted bill. */
async function stockUp(supplierId: string, itemId: string) {
  const { po, lineId } = confirmedPo(supplierId, itemId, '20', '31000')
  const gr = (await ok('receipts:create', {
    purchaseOrderId: po.id,
    issuedAtUtc: nowSec(),
    lines: [{ orderLineId: lineId, qty: '20' }],
  })) as { receipt: { id: string; documentNumber: string } }
  await ok('receipts:receive', { id: gr.receipt.id })
  const { billId } = (await ok('receipts:bill', { id: gr.receipt.id })) as unknown as {
    billId: string
  }
  await ok('purchasing:postVendorBill', { billId })
  return { po, receipt: gr.receipt, billId }
}

async function stockValue(): Promise<number> {
  const res = (await ok('inventory:listStockLevels', {})) as {
    levels?: Array<{ stockValue: string }>
    rows?: Array<{ stockValue: string }>
  }
  const rows = res.levels ?? res.rows ?? []
  return Math.round(rows.reduce((s, r) => s + Number(r.stockValue), 0))
}

async function assertBooksBalanced() {
  const tb = (await ok('accounting:getTrialBalance', {})) as { isBalanced?: boolean }
  expect(tb.isBalanced).toBe(true)
  const bs = (await ok('reports:balanceSheet', { asOf: nowSec() + 86_400 })) as {
    report?: { difference: string }
    difference?: string
  }
  expect(Number(bs.report?.difference ?? bs.difference)).toBe(0)
  expect(await stockValue()).toBe(balance('1300'))
}

describe('UAT: buy, receive, bill, sell, ship, invoice (through IPC)', () => {
  it('runs the whole cycle with balanced books and numbers every document', async () => {
    const { customer, supplier, kopi } = masters()
    const { receipt } = await stockUp(supplier.id, kopi.id)
    expect(receipt.documentNumber).toBe(`PB-001/${year}`)
    expect(balance('2150')).toBe(0)
    expect(balance('2100')).toBe(-620000)
    expect(balance('1300')).toBe(620000)

    const so = createSalesOrder({
      customerId: customer.id,
      currencyCode: 'IDR',
      lines: [
        { itemId: kopi.id, description: 'Kopi', qty: '8', unitPrice: '55000', taxRate: '11' },
      ],
      createdByUserId: null,
    })
    updateSalesOrderStatus(so.id, 'confirmed')
    const open = (await ok('delivery:openLines', { salesOrderId: so.id })) as {
      lines: Array<{ orderLineId: string; remaining: string }>
    }
    const orderLineId = open.lines[0]?.orderLineId ?? ''
    expect(Number(open.lines[0]?.remaining)).toBe(8)

    // First shipment: 5 of 8.
    const d1 = (await ok('delivery:create', {
      customerId: customer.id,
      salesOrderId: so.id,
      issuedAtUtc: nowSec(),
      lines: [{ itemId: kopi.id, qty: '5', orderLineId }],
    })) as { delivery: { id: string; documentNumber: string } }
    expect(d1.delivery.documentNumber).toBe(`SJ-001/${year}`)
    await ok('delivery:ship', { id: d1.delivery.id })
    expect(balance('1310')).toBe(155000)
    await assertBooksBalanced()

    const inv1 = (await ok('delivery:invoice', { id: d1.delivery.id })) as unknown as {
      invoiceId: string
    }
    await ok('sales:postInvoice', { invoiceId: inv1.invoiceId })
    expect(balance('1310')).toBe(0)
    expect(balance('5100')).toBe(155000)
    expect(balance('4100')).toBe(-275000)
    expect(balance('2200')).toBe(-30250)
    expect(balance('1200')).toBe(305250)

    // Second shipment: the remaining 3.
    const d2 = (await ok('delivery:create', {
      customerId: customer.id,
      salesOrderId: so.id,
      issuedAtUtc: nowSec(),
      lines: [{ itemId: kopi.id, qty: '3', orderLineId }],
    })) as { delivery: { id: string; documentNumber: string } }
    expect(d2.delivery.documentNumber).toBe(`SJ-002/${year}`)
    await ok('delivery:ship', { id: d2.delivery.id })
    const inv2 = (await ok('delivery:invoice', { id: d2.delivery.id })) as unknown as {
      invoiceId: string
    }
    await ok('sales:postInvoice', { invoiceId: inv2.invoiceId })
    const after = (await ok('delivery:openLines', { salesOrderId: so.id })) as {
      lines: Array<{ remaining: string }>
    }
    expect(Number(after.lines[0]?.remaining)).toBe(0)
    expect(balance('5100')).toBe(248000)
    expect(balance('1300')).toBe(372000)
    await assertBooksBalanced()
  })

  it('refuses to ship more than the order, to void an invoiced surat jalan or a billed receipt', async () => {
    const { customer, supplier, kopi } = masters()
    const { receipt } = await stockUp(supplier.id, kopi.id)
    await expect(call('receipts:void', { id: receipt.id }, ADMIN)).rejects.toThrow(/receipt_billed/)

    const so = createSalesOrder({
      customerId: customer.id,
      currencyCode: 'IDR',
      lines: [{ itemId: kopi.id, description: 'Kopi', qty: '4', unitPrice: '55000', taxRate: '0' }],
      createdByUserId: null,
    })
    updateSalesOrderStatus(so.id, 'confirmed')
    const open = (await ok('delivery:openLines', { salesOrderId: so.id })) as {
      lines: Array<{ orderLineId: string }>
    }
    const orderLineId = open.lines[0]?.orderLineId ?? ''
    await expect(
      call(
        'delivery:create',
        {
          customerId: customer.id,
          salesOrderId: so.id,
          issuedAtUtc: nowSec(),
          lines: [{ itemId: kopi.id, qty: '5', orderLineId }],
        },
        ADMIN
      )
    ).rejects.toThrow(/qty_exceeds_order/)

    const d = (await ok('delivery:create', {
      customerId: customer.id,
      salesOrderId: so.id,
      issuedAtUtc: nowSec(),
      lines: [{ itemId: kopi.id, qty: '4', orderLineId }],
    })) as { delivery: { id: string } }
    await ok('delivery:ship', { id: d.delivery.id })
    const { invoiceId } = (await ok('delivery:invoice', { id: d.delivery.id })) as unknown as {
      invoiceId: string
    }
    await ok('sales:postInvoice', { invoiceId })
    const before = balance('1300')
    await expect(call('delivery:void', { id: d.delivery.id }, ADMIN)).rejects.toThrow()
    expect(balance('1300')).toBe(before)
    await assertBooksBalanced()
  })

  it('voiding a shipped surat jalan and a received receipt puts stock and the books back', async () => {
    const { customer, supplier, kopi } = masters()
    await stockUp(supplier.id, kopi.id)
    const { po, lineId } = confirmedPo(supplier.id, kopi.id, '10', '30000')
    const gr = (await ok('receipts:create', {
      purchaseOrderId: po.id,
      issuedAtUtc: nowSec(),
      lines: [{ orderLineId: lineId, qty: '10' }],
    })) as { receipt: { id: string } }
    await ok('receipts:receive', { id: gr.receipt.id })
    expect(balance('2150')).toBe(-300000)
    await ok('receipts:void', { id: gr.receipt.id })
    expect(balance('2150')).toBe(0)
    expect(balance('1300')).toBe(620000)

    const d = (await ok('delivery:create', {
      customerId: customer.id,
      issuedAtUtc: nowSec(),
      lines: [{ itemId: kopi.id, qty: '2' }],
    })) as { delivery: { id: string } }
    await ok('delivery:ship', { id: d.delivery.id })
    await ok('delivery:void', { id: d.delivery.id })
    expect(balance('1310')).toBe(0)
    expect(balance('1300')).toBe(620000)
    await assertBooksBalanced()
  })
})

describe('UAT: period lock on the new documents', () => {
  // A document dated in a closed month must be refused, whatever today is.
  const JAN_15 = Math.floor(new Date(year - 1, 0, 15, 10).getTime() / 1000)
  const closeThrough = `${year - 1}-01-31`

  it('refuses to receive a goods receipt dated in a closed period', async () => {
    const { supplier, kopi } = masters()
    const { po, lineId } = confirmedPo(supplier.id, kopi.id, '5', '31000')
    const gr = (await ok('receipts:create', {
      purchaseOrderId: po.id,
      issuedAtUtc: JAN_15,
      lines: [{ orderLineId: lineId, qty: '5' }],
    })) as { receipt: { id: string } }
    await ok('accounting:closePeriod', { closedThroughDate: closeThrough })
    expect(await call('receipts:receive', { id: gr.receipt.id }, ADMIN)).toMatchObject({
      ok: false,
      code: 'PERIOD_CLOSED',
    })
    expect(balance('1300')).toBe(0)
  })

  it('refuses to ship a surat jalan dated in a closed period', async () => {
    const { customer, supplier, kopi } = masters()
    await stockUp(supplier.id, kopi.id)
    const d = (await ok('delivery:create', {
      customerId: customer.id,
      issuedAtUtc: JAN_15,
      lines: [{ itemId: kopi.id, qty: '1' }],
    })) as { delivery: { id: string } }
    await ok('accounting:closePeriod', { closedThroughDate: closeThrough })
    expect(await call('delivery:ship', { id: d.delivery.id }, ADMIN)).toMatchObject({
      ok: false,
      code: 'PERIOD_CLOSED',
    })
    expect(balance('1310')).toBe(0)
  })
})

describe('UAT: who may do what', () => {
  it('surat jalan, goods receipts, price lists, commission, budgets and requests all answer', async () => {
    await ok('delivery:list', {})
    await ok('receipts:list', {})
    for (const channel of [
      'pricing:listLists',
      'commission:listSalespeople',
      'budget:list',
      'purchaseRequests:list',
    ]) {
      await ok(channel, {})
    }
  })

  it('a regular user cannot approve, reject or set the auto-approve limit', async () => {
    const { kopi } = masters()
    const pr = (await ok(
      'purchaseRequests:create',
      { lines: [{ itemId: kopi.id, qty: '2', estUnitCost: '30000' }] },
      STAFF
    )) as { request: { id: string } }
    await ok('purchaseRequests:submit', { id: pr.request.id }, STAFF)
    for (const [channel, payload] of [
      ['purchaseRequests:approve', { id: pr.request.id }],
      ['purchaseRequests:reject', { id: pr.request.id }],
      ['purchaseRequests:setConfig', { autoApproveLimit: '1000000' }],
    ] as const) {
      expect(await call(channel, payload, STAFF), channel).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
      })
    }
    const set = await call(
      'settings:set',
      { key: 'purchaseRequests.autoApproveLimit', value: '1000000' },
      ADMIN
    )
    expect(set.ok).toBe(false)
    const cfg = (await ok('purchaseRequests:getConfig', {}, STAFF)) as {
      autoApproveLimit: string | null
    }
    expect(cfg.autoApproveLimit).toBeNull()
  })

  it('records the requester and the approver from the session, never from the payload', async () => {
    const { kopi } = masters()
    const pr = (await ok(
      'purchaseRequests:create',
      {
        lines: [{ itemId: kopi.id, qty: '1', estUnitCost: '30000' }],
        requestedByUserId: userIds.root,
      },
      STAFF
    )) as { request: { id: string; requestedByUserId: string; documentNumber: string } }
    expect(pr.request.requestedByUserId).toBe(userIds.staff)
    expect(pr.request.documentNumber).toBe(`PR-001/${year}`)
    await ok('purchaseRequests:submit', { id: pr.request.id }, STAFF)
    await ok('purchaseRequests:approve', { id: pr.request.id, note: 'ok' }, ADMIN)
    const row = getDb()
      .prepare('SELECT decided_by_user_id FROM purchase_requests WHERE id = ?')
      .get(pr.request.id) as { decided_by_user_id: string }
    expect(row.decided_by_user_id).toBe(userIds.root)
  })

  it("a regular user cannot change, submit, cancel or delete someone else's purchase request", async () => {
    const { kopi } = masters()
    const pr = (await ok(
      'purchaseRequests:create',
      { note: 'mine', lines: [{ itemId: kopi.id, qty: '2', estUnitCost: '30000' }] },
      STAFF
    )) as { request: { id: string } }
    const id = pr.request.id
    const attempts: Array<[string, unknown]> = [
      [
        'purchaseRequests:update',
        { id, note: 'hijacked', lines: [{ itemId: kopi.id, qty: '99' }] },
      ],
      ['purchaseRequests:submit', { id }],
      ['purchaseRequests:cancel', { id }],
      ['purchaseRequests:delete', { id }],
    ]
    for (const [channel, payload] of attempts) {
      expect(await call(channel, payload, STAFF2), channel).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
      })
    }
    const row = getDb()
      .prepare('SELECT status, note, deleted_at FROM purchase_requests WHERE id = ?')
      .get(id) as { status: string; note: string; deleted_at: number | null }
    expect(row).toEqual({ status: 'draft', note: 'mine', deleted_at: null })

    // The requester may, and so may an admin.
    await ok('purchaseRequests:submit', { id }, STAFF)
    await ok('purchaseRequests:cancel', { id }, ADMIN)
  })
})

describe('UAT: budget vs actual', () => {
  it('counts a foreign-currency invoice at its rupiah value', async () => {
    const { customer, kopi } = masters()
    getDb()
      .prepare(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('fx-usd', 'USD', 'IDR', '15000', 0, 'test')"
      )
      .run()
    const b = (await ok('budget:create', { year, name: 'Anggaran' })) as {
      budget: { id: string }
    }
    const inv = createInvoice({
      customerId: customer.id,
      currencyCode: 'USD',
      lines: [{ itemId: kopi.id, qty: '1', unitPrice: '100', taxRate: '0' }],
      createdByUserId: null,
    })
    // Kopi has no stock: post through a service item is not possible, so
    // receive stock first through the documents.
    const supplier = createSupplier({ code: 'S9', name: 'PT Lain', createdByUserId: null })
    await stockUp(supplier.id, kopi.id)
    await ok('sales:postInvoice', { invoiceId: inv.id })
    const month = new Date().getMonth() + 1
    const v = (await ok('budget:vsActual', { budgetId: b.budget.id, month })) as {
      report: { rows: Array<{ code: string; actualMonth: string }> }
    }
    expect(v.report.rows.find((r) => r.code === '4100')?.actualMonth).toBe('1500000')
  })
})
