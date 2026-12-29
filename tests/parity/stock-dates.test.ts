/**
 * Parity: the date of a document is a calendar day in local time.
 *
 * Company files hold entries stamped midnight, noon and "now" for the same
 * day. None of that may show: a balance as of a day holds the whole day on
 * every page, and running balances go by day, then by order of entry.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_WINDOW } from './fixtures'
import { BACKENDS, type Envelope, login, ROOT } from './harness'
import { call, mainWarehouse, newItem, ok, type Row } from './inventory-kit'
import { local } from './reports-kit'

const at = (day: number, h = 0, min = 0, s = 0) => local(2027, 3, day, h, min, s)
/** The simulated user works in the morning of 10 March. */
const NOW = at(10, 9, 30)

describe.each(BACKENDS)('document days ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.seedUser(ROOT)
    await backend.setNow(NOW)
    await login(backend, ROOT, ADMIN_WINDOW)
  })
  afterEach(() => backend.stop())

  const run = (channel: string, payload: Row) => call(backend, channel, payload)
  const must = (channel: string, payload: Row) => ok(backend, channel, payload)

  async function accountId(code: string): Promise<string> {
    const [row] = await backend.sql<{ id: string }>(
      'SELECT id FROM chart_of_accounts WHERE code = ?',
      [code]
    )
    return String(row?.id)
  }

  /** Move `amount` from cash to the bank (negative: back), dated `tsUtc`. */
  async function bankEntry(tsUtc: number, amount: number, memo = 'x'): Promise<Envelope> {
    await must('cashAccounts:list', {})
    const line = (id: string, debit: number, credit: number) => ({
      accountId: id,
      debit: String(debit),
      credit: String(credit),
      currencyCode: 'IDR',
      fxRateLocked: '1',
    })
    const [bank, cash] = [await accountId('1110'), await accountId('1100')]
    const abs = Math.abs(amount)
    return run('accounting:postJournalEntry', {
      tsUtc,
      memo,
      lines:
        amount > 0
          ? [line(bank, abs, 0), line(cash, 0, abs)]
          : [line(cash, abs, 0), line(bank, 0, abs)],
    })
  }

  it('the stock card and the inventory ledger never dip when goods came in first that day', async () => {
    const warehouseId = await mainWarehouse(backend)
    const itemId = await newItem(backend, { sku: 'S-1', name: 'Shirt' })
    await must('inventory:receiveStock', { itemId, warehouseId, qty: '10', unitCost: '60' })
    // What a goods receipt form stored: noon of the day.
    await backend.exec('UPDATE stock_movements SET ts_utc = ?', [at(10, 12)])
    await backend.exec('UPDATE journal_entries SET ts_utc = ?', [at(10, 12)])
    const customer = (await must('masters:saveCustomer', { name: 'Anna' })).customer as Row
    for (const qty of ['4', '3']) {
      const res = await must('sales:createInvoice', {
        customerId: customer.id,
        currencyCode: 'IDR',
        issuedAtUtc: at(10),
        lines: [{ itemId, qty, unitPrice: '100' }],
      })
      await must('sales:postInvoice', { invoiceId: (res.invoice as Row).id })
    }
    await must('inventory:receiveStock', { itemId, warehouseId, qty: '3', unitCost: '80' })

    const card = (await must('inventory:getStockCard', { itemId })).card as { rows: Row[] }
    expect(card.rows.map((r) => [r.runningQty, r.runningValue])).toEqual([
      ['10.0000', '600.0000'],
      ['6.0000', '360.0000'],
      ['3.0000', '180.0000'],
      ['6.0000', '420.0000'],
    ])
    const newest = (await must('inventory:listStockMovements', { itemId, limit: 3 }))
      .movements as Row[]
    expect(newest.map((m) => [m.qtyIn, m.qtyOut])).toEqual([
      ['3.0000', '0.0000'],
      ['0.0000', '3.0000'],
      ['0.0000', '4.0000'],
    ])
    const ledger = (
      await must('reports:generalLedger', {
        accountId: await accountId('1300'),
        from: at(10),
        to: at(11) - 1,
      })
    ).report as { rows: Row[] }
    expect(ledger.rows.map((r) => r.balance)).toEqual([
      '600.0000',
      '360.0000',
      '180.0000',
      '420.0000',
    ])

    // The average follows the order of entry, whatever the dates say:
    // (3 × 60 + 3 × 80) / 6, and a back-dated movement does not rewrite it.
    const levels = (await must('inventory:listStockLevels', {})).levels as Row[]
    expect(levels[0]).toMatchObject({ qty: '6.0000', avgCost: '70.0000' })
  })

  it('every balance as of today holds all of today and nothing of tomorrow', async () => {
    const amounts: [number, number][] = [
      [at(9, 12), 1],
      [at(10), 10],
      [at(10, 12), 100],
      [at(10, 23, 59, 59), 1000],
      [at(11), 10_000],
      [at(31, 12), 100_000],
    ]
    for (const [ts, amount] of amounts) {
      const res = await bankEntry(ts, amount)
      expect(res.ok, JSON.stringify(res)).toBe(true)
    }
    const id = await accountId('1110')
    // The pages ask with the clock time, with the end of the day or not at all.
    for (const asOf of [NOW, at(10), at(11) - 1, undefined]) {
      const when = asOf === undefined ? {} : { asOf }
      const trial = (await must('accounting:getTrialBalance', when)).rows as Row[]
      expect(trial.find((r) => r.code === '1110')?.balance).toBe('1111.0000')
      expect(
        await must('accounting:getAccountBalance', { accountId: id, asOf: NOW, ...when })
      ).toMatchObject({ balance: '1111.0000' })
      const sheet = (await must('reports:balanceSheet', { asOf: NOW, ...when })).report
      expect(JSON.stringify(sheet)).toContain('"1111.0000"')
      const { summary } = await must('bank:summary', { accountId: id, asOf: NOW, ...when })
      expect(summary).toMatchObject({
        bookBalance: '1111.0000',
        unmatchedBook: { count: 4, total: '1111.0000' },
      })
    }
    const cash = await must('cashAccounts:list', {})
    expect((cash.accounts as Row[]).find((a) => a.code === '1110')?.balance).toBe('1111.0000')
    expect(cash.asOf).toBe(at(11) - 1)

    // An account that only holds future money still cannot be switched off.
    await backend.exec(
      'DELETE FROM journal_entry_lines WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE ts_utc < ?)',
      [at(11)]
    )
    expect(await run('cashAccounts:update', { accountId: id, isActive: false })).toMatchObject({
      ok: false,
      message: 'cash_account_has_balance',
    })
  })

  it('closing a day closes all of it, at any clock time', async () => {
    await must('accounting:closePeriod', { closedThroughDate: '2027-03-09' })
    for (const ts of [at(9), at(9, 12), at(9, 23, 59, 59)]) {
      expect((await bankEntry(ts, 5)).ok).toBe(false)
    }
    for (const ts of [at(10), at(10, 12)]) expect((await bankEntry(ts, 5)).ok).toBe(true)
  })

  it('counts overdue days by the calendar', async () => {
    const itemId = await newItem(backend, { sku: 'S', name: 'Service', itemType: 'service' })
    const customer = (await must('masters:saveCustomer', { name: 'Anna' })).customer as Row
    const due: [number, string][] = [
      [at(10), 'current'],
      [at(9), 'b0_30'],
      [local(2027, 2, 8, 0), 'b0_30'], // 30 days
      [local(2027, 2, 7, 12), 'b31_60'], // 31 days
      [local(2027, 1, 9, 0), 'b31_60'], // 60 days
      [local(2027, 1, 8, 12), 'b61_90'], // 61 days
    ]
    for (const [dueAtUtc] of due) {
      const res = await must('sales:createInvoice', {
        customerId: customer.id,
        currencyCode: 'IDR',
        issuedAtUtc: local(2027, 1, 2, 0),
        dueAtUtc,
        lines: [{ itemId, qty: '1', unitPrice: '100' }],
      })
      await must('sales:postInvoice', { invoiceId: (res.invoice as Row).id })
    }
    for (const asOf of [at(10), NOW, at(11) - 1]) {
      const report = (await must('reports:agingByParty', { kind: 'ar', asOf })).report as {
        parties: { items: { dueAtUtc: number; bucket: string }[] }[]
      }
      const buckets = new Map(report.parties[0]?.items.map((i) => [i.dueAtUtc, i.bucket]))
      expect(due.map(([ts]) => buckets.get(ts))).toEqual(due.map(([, bucket]) => bucket))
    }
  })

  it('pages the journal by day and order of entry without losing or repeating rows', async () => {
    // Entered in this order; clock times deliberately disagree with it.
    const days: [string, number][] = [
      ['a', at(8, 12)],
      ['b', at(8)],
      ['c', at(9, 23, 59, 59)],
      ['d', at(9, 12)],
      ['e', at(9)],
      ['f', at(8, 6)],
      ['g', at(10)],
    ]
    for (const [memo, ts] of days) expect((await bankEntry(ts, 1, memo)).ok).toBe(true)
    const want = ['g', 'e', 'd', 'c', 'f', 'b', 'a']
    const memos = async (payload: Row) =>
      ((await must('accounting:listJournalEntries', payload)).entries as Row[]).map((e) => e.memo)
    const id = await accountId('1110')
    for (const filter of [{}, { accountId: id }]) {
      expect(await memos(filter)).toEqual(want)
      for (const limit of [1, 2, 3, 5]) {
        const all: unknown[] = []
        for (let offset = 0; offset < 9; offset += limit) {
          all.push(...(await memos({ ...filter, limit, offset })))
        }
        expect(all).toEqual(want)
      }
    }
    const { lines } = await must('bank:listBookLines', { accountId: id })
    expect((lines as Row[]).map((l) => l.memo)).toEqual([...want].reverse())
  })

  it('knows a statement line imported before with another clock time', async () => {
    await must('cashAccounts:list', {})
    const id = await accountId('1110')
    const row = (date: number) => ({ date, description: 'Fee', reference: null, amount: '-5' })
    await must('bank:importStatement', { accountId: id, rows: [row(at(9, 12))] })
    expect(
      await must('bank:importStatement', { accountId: id, rows: [row(at(9)), row(at(10))] })
    ).toMatchObject({ imported: 1, duplicates: 1 })
    // The match window counts days: the third day matches at any hour.
    await bankEntry(at(12, 23), -5)
    expect(await must('bank:autoMatch', { accountId: id })).toMatchObject({ matched: 1 })
  })

  it('writes journal memos in the language of the company', async () => {
    const memosOf = async (sku: string): Promise<unknown[]> => {
      const warehouseId = await mainWarehouse(backend)
      const itemId = await newItem(backend, { sku, name: sku })
      await must('inventory:receiveStock', { itemId, warehouseId, qty: '5', unitCost: '10' })
      await must('inventory:issueStock', { itemId, warehouseId, qty: '1' })
      const { adjustment } = await must('inventory:createAdjustment', {
        warehouseId,
        kind: 'opname',
        lines: [{ itemId, countedQty: '3' }],
      })
      await must('inventory:postAdjustment', { id: (adjustment as Row).id })
      const rows = await backend.sql<Row>('SELECT memo FROM journal_entries ORDER BY rowid')
      return rows.slice(-3).map((r) => String(r.memo).replace(/ADJ\S+/, 'ADJ'))
    }
    expect(await memosOf('A')).toEqual(['Stok masuk A', 'Stok keluar A', 'Stok opname ADJ'])
    const region = {
      country: 'US',
      baseCurrency: 'IDR',
      timezone: 'Asia/Jakarta',
      fiscalYearStartMonth: 1,
    }
    await backend.exec(
      "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('company.region', ?, 0)",
      [JSON.stringify(region)]
    )
    expect(await memosOf('B')).toEqual(['Stock in B', 'Stock out B', 'Stock opname ADJ'])
  })
})
