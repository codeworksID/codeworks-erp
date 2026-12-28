/**
 * Parity — budgets (budget:list, get, create, saveLines, delete, vsActual).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - create: trimmed name, case-insensitive clash per year, filled from a
 *     year's actual figures grown by a percentage (half-up to whole rupiah),
 *     the audit row, and the refusals (which write nothing);
 *   - list / get: order (year desc, name case-insensitive), income /
 *     expense totals, the account grid (active revenue / expense accounts);
 *   - saveLines: rounding, zero amounts not stored, untouched accounts kept,
 *     an unbudgetable account rolls the whole request back;
 *   - delete, vsActual (month and year to date, used %), local-month
 *     boundaries, request validation and access.
 *
 * Money: amounts are whole-rupiah strings. Two sums run in SQL REAL, not
 * Decimal (see the "REAL" test): the actual figures per month
 * (`SUM(CAST(debit AS REAL))`, budget/service.ts:73) and the list totals
 * (`SUM(CAST(amount AS REAL))`, budget/service.ts:108). The grid and the
 * variance report use Decimal on the stored strings.
 *
 * Months are LOCAL time (budget/service.ts:62): fixtures use local
 * wall-clock instants (reports-kit.ts `local`) so they hold in every zone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, invokeOutcome, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'
import { auditRows, dayStart, guard, insertChartAccount, journal, local } from './reports-kit'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-budget')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const NANOID = expect.stringMatching(/^[A-Za-z0-9_-]{21}$/)
const GUEST_WINDOW = 3
const Z12 = Array.from({ length: 12 }, () => '0')

const ACC = {
  sales: 'b-4100',
  returns: 'b-4200',
  cogs: 'b-5100',
  salary: 'b-6100',
  old: 'b-6900',
  kas: 'b-1100',
} as const

/** Twelve month strings with the given 1-based months set. */
function months(set: Record<number, string>): string[] {
  return Z12.map((z, i) => set[i + 1] ?? z)
}

const PAYLOADS: Record<string, unknown> = {
  'budget:list': {},
  'budget:get': { id: 'x' },
  'budget:create': { year: 2027, name: 'X' },
  'budget:saveLines': { budgetId: 'x', accounts: [] },
  'budget:delete': { id: 'x' },
  'budget:vsActual': { budgetId: 'x', month: 1 },
}

describe.each(BACKENDS)('budget ($name backend)', (backend) => {
  let rootId = ''
  let staffId = ''

  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    ;({ rootId, staffId } = await signInBoth(backend))
  })

  afterEach(async () => {
    await backend.stop()
  })

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function expectInvalid(channel: string, payloads: unknown[]) {
    for (const p of payloads) {
      expect(guard(await call(channel, p)), JSON.stringify(p)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
  }

  async function count(table: string): Promise<number> {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    return rows[0]?.n ?? -1
  }

  async function lines(budgetId: string) {
    return backend.sql<{ account_id: string; month: number; amount: string }>(
      'SELECT account_id, month, amount FROM budget_lines WHERE budget_id = ? ORDER BY account_id, month',
      [budgetId]
    )
  }

  async function chart(): Promise<void> {
    await insertChartAccount(backend, { id: ACC.kas, code: '1100', name: 'Kas', type: 'asset' })
    await insertChartAccount(backend, {
      id: ACC.sales,
      code: '4100',
      name: 'Penjualan',
      type: 'revenue',
    })
    await insertChartAccount(backend, {
      id: ACC.returns,
      code: '4200',
      name: 'Retur Penjualan',
      type: 'revenue',
    })
    await insertChartAccount(backend, { id: ACC.cogs, code: '5100', name: 'HPP', type: 'expense' })
    await insertChartAccount(backend, {
      id: ACC.salary,
      code: '6100',
      name: 'Beban Gaji',
      type: 'expense',
    })
    await insertChartAccount(backend, {
      id: ACC.old,
      code: '6900',
      name: 'Beban Lama',
      type: 'expense',
      active: false,
    })
  }

  let seq = 0
  async function post(ts: number, debit: string, credit: string, amount: string, del = false) {
    seq += 1
    await journal(backend, {
      id: `bj${seq}`,
      ts,
      deletedAt: del ? T0 : null,
      lines: [
        { account: debit, debit: amount },
        { account: credit, credit: amount },
      ],
    })
  }

  /**
   * Actual figures of 2026 (and one entry each side of the year):
   *   Penjualan  Jan 1000.5 (Jan 31 23:59:59) → 1001; Feb 2000 (Feb 1 00:00)
   *              + 0.1 + 0.2 → 2000
   *   Retur      Mar debit 2.5 → −3 (half-up away from zero)
   *   HPP        Jan 1499.5 → 1500
   *   Beban Gaji Feb 10000 − 2500 = 7500; Dec 31 23:59:59 300; a deleted
   *              entry; Dec 31 2025 23:59:59 and Jan 1 2027 00:00 outside
   *   Beban Lama (inactive) Apr 700
   */
  async function actuals(): Promise<void> {
    await chart()
    await post(local(2026, 1, 31, 23, 59, 59), ACC.kas, ACC.sales, '1000.5')
    await post(dayStart(2026, 2, 1), ACC.kas, ACC.sales, '2000')
    await post(local(2026, 2, 10), ACC.kas, ACC.sales, '0.1')
    await post(local(2026, 2, 11), ACC.kas, ACC.sales, '0.2')
    await post(local(2026, 3, 15), ACC.returns, ACC.kas, '2.5')
    await post(local(2026, 1, 20), ACC.cogs, ACC.kas, '1499.5')
    await post(local(2026, 2, 20), ACC.salary, ACC.kas, '10000')
    await post(local(2026, 2, 21), ACC.kas, ACC.salary, '2500')
    await post(local(2026, 12, 31, 23, 59, 59), ACC.salary, ACC.kas, '300')
    await post(local(2026, 3, 1), ACC.salary, ACC.kas, '99999', true)
    await post(local(2025, 12, 31, 23, 59, 59), ACC.salary, ACC.kas, '5555')
    await post(dayStart(2027, 1, 1), ACC.salary, ACC.kas, '4444')
    await post(local(2026, 4, 5), ACC.old, ACC.kas, '700')
  }

  function grid(set: Partial<Record<keyof typeof ACC, string[]>>) {
    return [
      { accountId: ACC.sales, code: '4100', name: 'Penjualan', type: 'revenue', months: Z12 },
      {
        accountId: ACC.returns,
        code: '4200',
        name: 'Retur Penjualan',
        type: 'revenue',
        months: Z12,
      },
      { accountId: ACC.cogs, code: '5100', name: 'HPP', type: 'expense', months: Z12 },
      { accountId: ACC.salary, code: '6100', name: 'Beban Gaji', type: 'expense', months: Z12 },
    ].map((row) => {
      const key = (Object.keys(ACC) as Array<keyof typeof ACC>).find(
        (k) => ACC[k] === row.accountId
      )
      const m = key ? set[key] : undefined
      return m ? { ...row, months: m } : row
    })
  }

  async function create(payload: Record<string, unknown>, sender = ADMIN_WINDOW) {
    const res = await call('budget:create', payload, sender)
    expect(res.ok, JSON.stringify(res)).toBe(true)
    return (res.budget as { id: string }).id
  }

  // ── budget:create ────────────────────────────────────────────────────────

  describe('budget:create', () => {
    it('fills from last year grown 10 %, half-up to whole rupiah (envelope, rows, audit)', async () => {
      await actuals()
      const res = await call(
        'budget:create',
        { year: 2027, name: '  Rencana 2027  ', fromActualYear: 2026, growthPct: '10' },
        STAFF_WINDOW
      )
      const id = (res.budget as { id: string }).id
      expect(res).toEqual({
        ok: true,
        budget: {
          id: NANOID,
          year: 2027,
          name: 'Rencana 2027',
          // TS quirk: the inactive account's 770 is budgeted and counted here,
          // although the grid below does not show it.
          income: '3298',
          expense: '11000',
          accounts: grid({
            sales: months({ 1: '1101', 2: '2200' }),
            returns: months({ 3: '-3' }),
            cogs: months({ 1: '1650' }),
            salary: months({ 2: '8250', 12: '330' }),
          }),
        },
      })
      expect(Object.keys(res)).toEqual(['ok', 'budget'])
      expect(Object.keys(res.budget as object)).toEqual([
        'id',
        'year',
        'name',
        'income',
        'expense',
        'accounts',
      ])
      expect(Object.keys((res.budget as { accounts: object[] }).accounts[0] as object)).toEqual([
        'accountId',
        'code',
        'name',
        'type',
        'months',
      ])
      expect(
        await backend.sql('SELECT id, year, name, created_at, updated_at FROM budgets')
      ).toEqual([{ id, year: 2027, name: 'Rencana 2027', created_at: T0, updated_at: T0 }])
      expect(await lines(id)).toEqual([
        { account_id: ACC.sales, month: 1, amount: '1101' },
        { account_id: ACC.sales, month: 2, amount: '2200' },
        { account_id: ACC.returns, month: 3, amount: '-3' },
        { account_id: ACC.cogs, month: 1, amount: '1650' },
        { account_id: ACC.salary, month: 2, amount: '8250' },
        { account_id: ACC.salary, month: 12, amount: '330' },
        { account_id: ACC.old, month: 4, amount: '770' },
      ])
      const ids = await backend.sql<{ id: string }>('SELECT id FROM budget_lines')
      for (const r of ids) expect(r.id).toEqual(NANOID)
      expect(await auditRows(backend, 'budget')).toEqual([
        {
          entity: 'budget',
          entity_id: id,
          action: 'create',
          actor_user_id: staffId,
          before_json: null,
          after_json: JSON.stringify({ year: 2027, name: 'Rencana 2027' }),
          ts_utc: T0,
        },
      ])
    })

    it('a negative growth rounds half-up away from zero; no growth copies the actuals', async () => {
      await actuals()
      const shrink = await create({
        year: 2027,
        name: 'Hemat',
        fromActualYear: 2026,
        growthPct: '-12.5',
      })
      // ×0.875: 1001 → 875.875 → 876, 1500 → 1312.5 → 1313, −3 → −2.625 → −3,
      // 7500 → 6562.5 → 6563, 300 → 262.5 → 263, 700 → 612.5 → 613.
      expect(await lines(shrink)).toEqual([
        { account_id: ACC.sales, month: 1, amount: '876' },
        { account_id: ACC.sales, month: 2, amount: '1750' },
        { account_id: ACC.returns, month: 3, amount: '-3' },
        { account_id: ACC.cogs, month: 1, amount: '1313' },
        { account_id: ACC.salary, month: 2, amount: '6563' },
        { account_id: ACC.salary, month: 12, amount: '263' },
        { account_id: ACC.old, month: 4, amount: '613' },
      ])
      const same = await create({ year: 2026, name: 'Aktual', fromActualYear: 2026 })
      expect(await lines(same)).toEqual([
        { account_id: ACC.sales, month: 1, amount: '1001' },
        { account_id: ACC.sales, month: 2, amount: '2000' },
        { account_id: ACC.returns, month: 3, amount: '-3' },
        { account_id: ACC.cogs, month: 1, amount: '1500' },
        { account_id: ACC.salary, month: 2, amount: '7500' },
        { account_id: ACC.salary, month: 12, amount: '300' },
        { account_id: ACC.old, month: 4, amount: '700' },
      ])
      // −100 % leaves nothing to store.
      const none = await create({
        year: 2027,
        name: 'Nol',
        fromActualYear: 2026,
        growthPct: '-100',
      })
      expect(await lines(none)).toEqual([])
    })

    it('an empty budget: no source year, a source year without entries, null', async () => {
      await actuals()
      const empty = await call('budget:create', { year: 2030, name: 'Kosong' })
      expect(empty).toEqual({
        ok: true,
        budget: {
          id: NANOID,
          year: 2030,
          name: 'Kosong',
          income: '0',
          expense: '0',
          accounts: grid({}),
        },
      })
      const fromEmpty = await create({ year: 2030, name: 'Dari 2020', fromActualYear: 2020 })
      const fromNull = await create({
        year: 2030,
        name: 'Null',
        fromActualYear: null,
        growthPct: '5',
      })
      expect(await lines(fromEmpty)).toEqual([])
      expect(await lines(fromNull)).toEqual([])
      expect(await count('budgets')).toBe(3)
    })

    it('refuses a blank name and a clashing name (case-insensitive, same year) without writing', async () => {
      await chart()
      await create({ year: 2027, name: 'Rencana' })
      const before = await count('audit_log')
      expect(
        await invokeOutcome(backend, 'budget:create', { year: 2027, name: '   ' }, ADMIN_WINDOW)
      ).toEqual({ kind: 'failure', message: 'budget_name_required' })
      expect(
        await invokeOutcome(
          backend,
          'budget:create',
          { year: 2027, name: ' rencana ', fromActualYear: 2026 },
          ADMIN_WINDOW
        )
      ).toEqual({ kind: 'failure', message: 'budget_name_taken' })
      expect(await count('budgets')).toBe(1)
      expect(await count('budget_lines')).toBe(0)
      expect(await count('audit_log')).toBe(before)
      // The same name in another year is fine; 80 characters is the limit.
      await create({ year: 2028, name: 'RENCANA' })
      await create({ year: 2028, name: 'n'.repeat(80) })
      expect(await count('budgets')).toBe(3)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('budget:create', [
        {},
        { name: 'X' },
        { year: 2027 },
        { year: 1999, name: 'X' },
        { year: 2101, name: 'X' },
        { year: 2027.5, name: 'X' },
        { year: '2027', name: 'X' },
        { year: 2027, name: '' },
        { year: 2027, name: 'n'.repeat(81) },
        { year: 2027, name: 5 },
        { year: 2027, name: 'X', fromActualYear: 1999 },
        { year: 2027, name: 'X', fromActualYear: 2101 },
        { year: 2027, name: 'X', fromActualYear: 2026.5 },
        { year: 2027, name: 'X', growthPct: '' },
        { year: 2027, name: 'X', growthPct: '10%' },
        { year: 2027, name: 'X', growthPct: '+10' },
        { year: 2027, name: 'X', growthPct: '1e2' },
        { year: 2027, name: 'X', growthPct: 10 },
        { year: 2027, name: 'X', growthPct: '.5' },
      ])
      expect(await count('budgets')).toBe(0)
    })
  })

  // ── budget:list / budget:get ─────────────────────────────────────────────

  describe('budget:list and budget:get', () => {
    it('lists by year descending, then name case-insensitively, with totals', async () => {
      await actuals()
      const plan = await create({
        year: 2027,
        name: 'Rencana 2027',
        fromActualYear: 2026,
        growthPct: '10',
      })
      const zeta = await create({ year: 2027, name: 'Zeta' })
      const hemat = await create({
        year: 2027,
        name: 'hemat',
        fromActualYear: 2026,
        growthPct: '-12.5',
      })
      const old = await create({ year: 2026, name: 'Aktual', fromActualYear: 2026 })
      const res = await call('budget:list', {}, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        budgets: [
          { id: hemat, year: 2027, name: 'hemat', income: '2623', expense: '8752' },
          { id: plan, year: 2027, name: 'Rencana 2027', income: '3298', expense: '11000' },
          { id: zeta, year: 2027, name: 'Zeta', income: '0', expense: '0' },
          { id: old, year: 2026, name: 'Aktual', income: '2998', expense: '10000' },
        ],
      })
      expect(Object.keys((res.budgets as object[])[0] as object)).toEqual([
        'id',
        'year',
        'name',
        'income',
        'expense',
      ])
      expect(await call('budget:get', { id: old }, STAFF_WINDOW)).toEqual({
        ok: true,
        budget: {
          id: old,
          year: 2026,
          name: 'Aktual',
          income: '2998',
          expense: '10000',
          accounts: grid({
            sales: months({ 1: '1001', 2: '2000' }),
            returns: months({ 3: '-3' }),
            cogs: months({ 1: '1500' }),
            salary: months({ 2: '7500', 12: '300' }),
          }),
        },
      })
    })

    it('an empty list; an unknown id fails', async () => {
      expect(await call('budget:list', {})).toEqual({ ok: true, budgets: [] })
      expect(await invokeOutcome(backend, 'budget:get', { id: 'nope' }, ADMIN_WINDOW)).toEqual({
        kind: 'failure',
        message: 'budget_not_found: nope',
      })
    })

    it('REAL: the totals and the actual figures are summed as floating point', async () => {
      await chart()
      // Actual of one month summed in SQL REAL: 2^53 + 1 becomes 2^53.
      await post(local(2028, 6, 10), ACC.salary, ACC.kas, '9007199254740993')
      const id = await create({ year: 2029, name: 'Besar', fromActualYear: 2028 })
      expect(await lines(id)).toEqual([
        { account_id: ACC.salary, month: 6, amount: '9007199254740992' },
      ])
      const saved = await call('budget:saveLines', {
        budgetId: id,
        accounts: [{ accountId: ACC.sales, months: months({ 1: '9007199254740993', 2: '1' }) }],
      })
      // The grid keeps the stored strings; the totals lose the odd units.
      expect(saved.budget).toMatchObject({
        income: '9007199254740992',
        expense: '9007199254740992',
      })
      expect(
        (saved.budget as { accounts: Array<{ months: string[] }> }).accounts[0]?.months.slice(0, 2)
      ).toEqual(['9007199254740993', '1'])
      // vsActual works on the strings with Decimal: exact.
      const report = await call('budget:vsActual', { budgetId: id, month: 2 })
      expect((report.report as { totals: Envelope }).totals.income).toEqual({
        budgetYtd: '9007199254740994',
        actualYtd: '0',
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('budget:get', [{}, { id: '' }, { id: 5 }, null])
      await expectInvalid('budget:list', [null, 'x'])
    })
  })

  // ── budget:saveLines ─────────────────────────────────────────────────────

  describe('budget:saveLines', () => {
    it('replaces only the given accounts, rounds half-up, skips zeros, bumps updated_at, audits', async () => {
      await actuals()
      const id = await create({
        year: 2027,
        name: 'Rencana',
        fromActualYear: 2026,
        growthPct: '10',
      })
      await backend.setNow(T0 + 60)
      const res = await call(
        'budget:saveLines',
        {
          budgetId: id,
          accounts: [
            {
              accountId: ACC.sales,
              months: [
                '1.5',
                '-2.5',
                '0.4',
                '0',
                '1000000000000',
                '0',
                '0',
                '0',
                '0',
                '0',
                '0',
                '0.5',
              ],
            },
            { accountId: ACC.cogs, months: Z12 },
          ],
        },
        STAFF_WINDOW
      )
      expect(res).toEqual({
        ok: true,
        budget: {
          id,
          year: 2027,
          name: 'Rencana',
          income: '999999999997',
          expense: '9350',
          accounts: grid({
            sales: months({ 1: '2', 2: '-3', 5: '1000000000000', 12: '1' }),
            returns: months({ 3: '-3' }),
            salary: months({ 2: '8250', 12: '330' }),
          }),
        },
      })
      expect(await lines(id)).toEqual([
        { account_id: ACC.sales, month: 1, amount: '2' },
        { account_id: ACC.sales, month: 2, amount: '-3' },
        { account_id: ACC.sales, month: 5, amount: '1000000000000' },
        { account_id: ACC.sales, month: 12, amount: '1' },
        { account_id: ACC.returns, month: 3, amount: '-3' },
        { account_id: ACC.salary, month: 2, amount: '8250' },
        { account_id: ACC.salary, month: 12, amount: '330' },
        { account_id: ACC.old, month: 4, amount: '770' },
      ])
      expect(await backend.sql('SELECT created_at, updated_at FROM budgets')).toEqual([
        { created_at: T0, updated_at: T0 + 60 },
      ])
      expect((await auditRows(backend, 'budget')).slice(1)).toEqual([
        {
          entity: 'budget',
          entity_id: id,
          action: 'update',
          actor_user_id: staffId,
          before_json: null,
          after_json: '{"accounts":2}',
          ts_utc: T0 + 60,
        },
      ])
      // An empty request still touches the budget and is audited.
      await backend.setNow(T0 + 120)
      expect((await call('budget:saveLines', { budgetId: id, accounts: [] })).ok).toBe(true)
      expect(await backend.sql('SELECT updated_at FROM budgets')).toEqual([
        { updated_at: T0 + 120 },
      ])
      expect((await auditRows(backend, 'budget')).map((r) => [r.action, r.after_json])).toEqual([
        ['create', '{"year":2027,"name":"Rencana"}'],
        ['update', '{"accounts":2}'],
        ['update', '{"accounts":0}'],
      ])
    })

    it('the same account twice: the last one wins', async () => {
      await chart()
      const id = await create({ year: 2027, name: 'Dua' })
      await call('budget:saveLines', {
        budgetId: id,
        accounts: [
          { accountId: ACC.salary, months: months({ 1: '5' }) },
          { accountId: ACC.salary, months: months({ 2: '7' }) },
        ],
      })
      expect(await lines(id)).toEqual([{ account_id: ACC.salary, month: 2, amount: '7' }])
    })

    it('an asset, inactive or unknown account rolls the whole request back', async () => {
      await actuals()
      const id = await create({
        year: 2027,
        name: 'Rencana',
        fromActualYear: 2026,
        growthPct: '10',
      })
      const before = await lines(id)
      const audits = await count('audit_log')
      for (const bad of [ACC.kas, ACC.old, 'ghost']) {
        const out = await invokeOutcome(
          backend,
          'budget:saveLines',
          {
            budgetId: id,
            accounts: [
              { accountId: ACC.sales, months: months({ 1: '999' }) },
              { accountId: bad, months: months({ 1: '1' }) },
            ],
          },
          ADMIN_WINDOW
        )
        expect(out, bad).toEqual({ kind: 'failure', message: `account_not_budgetable: ${bad}` })
      }
      expect(await lines(id)).toEqual(before)
      expect(await backend.sql('SELECT updated_at FROM budgets')).toEqual([{ updated_at: T0 }])
      expect(await count('audit_log')).toBe(audits)
      expect(
        await invokeOutcome(
          backend,
          'budget:saveLines',
          { budgetId: 'nope', accounts: [] },
          ADMIN_WINDOW
        )
      ).toEqual({ kind: 'failure', message: 'budget_not_found: nope' })
    })

    it('rejects malformed requests', async () => {
      await chart()
      const id = await create({ year: 2027, name: 'V' })
      const ok = { accountId: ACC.sales, months: Z12 }
      await expectInvalid('budget:saveLines', [
        {},
        { budgetId: id },
        { accounts: [] },
        { budgetId: '', accounts: [] },
        { budgetId: id, accounts: [{ accountId: '', months: Z12 }] },
        { budgetId: id, accounts: [{ accountId: ACC.sales }] },
        { budgetId: id, accounts: [{ accountId: ACC.sales, months: Z12.slice(1) }] },
        { budgetId: id, accounts: [{ accountId: ACC.sales, months: [...Z12, '0'] }] },
        { budgetId: id, accounts: [{ accountId: ACC.sales, months: months({ 1: '' }) }] },
        { budgetId: id, accounts: [{ accountId: ACC.sales, months: months({ 1: '1,5' }) }] },
        { budgetId: id, accounts: [{ accountId: ACC.sales, months: months({ 1: '1e3' }) }] },
        { budgetId: id, accounts: [{ accountId: ACC.sales, months: months({ 1: '+1' }) }] },
        {
          budgetId: id,
          accounts: [{ accountId: ACC.sales, months: Z12.map((z, i) => (i === 0 ? 1 : z)) }],
        },
        { budgetId: id, accounts: Array.from({ length: 1001 }, () => ok) },
        { budgetId: id, accounts: ok },
      ])
      expect(await count('budget_lines')).toBe(0)
      // 1000 entries is the limit.
      expect(
        (
          await call('budget:saveLines', {
            budgetId: id,
            accounts: Array.from({ length: 1000 }, () => ok),
          })
        ).ok
      ).toBe(true)
    })
  })

  // ── budget:delete ────────────────────────────────────────────────────────

  describe('budget:delete', () => {
    it('deletes the budget and its lines, audited; a second delete fails', async () => {
      await actuals()
      const id = await create({ year: 2027, name: 'Buang', fromActualYear: 2026 })
      const keep = await create({ year: 2027, name: 'Simpan', fromActualYear: 2026 })
      await backend.setNow(T0 + 5)
      const res = await call('budget:delete', { id }, STAFF_WINDOW)
      expect(res).toEqual({ ok: true })
      expect(Object.keys(res)).toEqual(['ok'])
      expect(await backend.sql('SELECT id FROM budgets')).toEqual([{ id: keep }])
      expect(await lines(id)).toEqual([])
      expect((await lines(keep)).length).toBe(7)
      expect((await auditRows(backend, 'budget')).at(-1)).toEqual({
        entity: 'budget',
        entity_id: id,
        action: 'delete',
        actor_user_id: staffId,
        before_json: null,
        after_json: null,
        ts_utc: T0 + 5,
      })
      expect(await invokeOutcome(backend, 'budget:delete', { id }, ADMIN_WINDOW)).toEqual({
        kind: 'failure',
        message: `budget_not_found: ${id}`,
      })
      expect(await invokeOutcome(backend, 'budget:get', { id }, ADMIN_WINDOW)).toEqual({
        kind: 'failure',
        message: `budget_not_found: ${id}`,
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('budget:delete', [{}, { id: '' }, { id: 1 }])
    })
  })

  // ── budget:vsActual ──────────────────────────────────────────────────────

  describe('budget:vsActual', () => {
    it('month and year to date against the ledger, used % to one decimal', async () => {
      await actuals()
      const id = await create({ year: 2026, name: 'Aktual', fromActualYear: 2026 })
      await call('budget:saveLines', {
        budgetId: id,
        accounts: [
          { accountId: ACC.cogs, months: months({ 1: '16', 2: '8' }) },
          { accountId: ACC.salary, months: months({ 2: '8000', 12: '300' }) },
        ],
      })
      const res = await call('budget:vsActual', { budgetId: id, month: 2 }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        report: {
          budgetId: id,
          year: 2026,
          month: 2,
          rows: [
            {
              accountId: ACC.sales,
              code: '4100',
              name: 'Penjualan',
              type: 'revenue',
              budgetMonth: '2000',
              actualMonth: '2000',
              budgetYtd: '3001',
              actualYtd: '3001',
              varianceYtd: '0',
              usedPct: '100.0',
            },
            {
              accountId: ACC.returns,
              code: '4200',
              name: 'Retur Penjualan',
              type: 'revenue',
              budgetMonth: '0',
              actualMonth: '0',
              budgetYtd: '0',
              actualYtd: '0',
              varianceYtd: '0',
              usedPct: null,
            },
            {
              accountId: ACC.cogs,
              code: '5100',
              name: 'HPP',
              type: 'expense',
              budgetMonth: '8',
              actualMonth: '0',
              budgetYtd: '24',
              actualYtd: '1500',
              varianceYtd: '1476',
              usedPct: '6250.0',
            },
            {
              accountId: ACC.salary,
              code: '6100',
              name: 'Beban Gaji',
              type: 'expense',
              budgetMonth: '8000',
              actualMonth: '7500',
              budgetYtd: '8000',
              actualYtd: '7500',
              varianceYtd: '-500',
              usedPct: '93.8',
            },
          ],
          totals: {
            income: { budgetYtd: '3001', actualYtd: '3001' },
            expense: { budgetYtd: '8024', actualYtd: '9000' },
            profit: { budgetYtd: '-5023', actualYtd: '-5999' },
          },
        },
      })
      expect(Object.keys(res.report as object)).toEqual([
        'budgetId',
        'year',
        'month',
        'rows',
        'totals',
      ])
      expect(Object.keys((res.report as { rows: object[] }).rows[0] as object)).toEqual([
        'accountId',
        'code',
        'name',
        'type',
        'budgetMonth',
        'actualMonth',
        'budgetYtd',
        'actualYtd',
        'varianceYtd',
        'usedPct',
      ])
    })

    it('half-up used %, a row with actual but no budget, and an unbudgeted silent account', async () => {
      await actuals()
      const id = await create({ year: 2027, name: 'Baru' })
      await call('budget:saveLines', {
        budgetId: id,
        accounts: [
          { accountId: ACC.salary, months: months({ 1: '71104' }) },
          { accountId: ACC.sales, months: months({ 3: '10' }) },
        ],
      })
      // 2027: only the Jan 1 00:00 salary entry (4444) is actual.
      const res = await call('budget:vsActual', { budgetId: id, month: 1 })
      expect((res.report as { rows: Envelope[] }).rows).toEqual([
        {
          accountId: ACC.sales,
          code: '4100',
          name: 'Penjualan',
          type: 'revenue',
          budgetMonth: '0',
          actualMonth: '0',
          budgetYtd: '0',
          actualYtd: '0',
          varianceYtd: '0',
          usedPct: null,
        },
        {
          accountId: ACC.salary,
          code: '6100',
          name: 'Beban Gaji',
          type: 'expense',
          budgetMonth: '71104',
          actualMonth: '4444',
          budgetYtd: '71104',
          actualYtd: '4444',
          varianceYtd: '-66660',
          // 4444 / 71104 = 6.25 % → 6.3 (half-up)
          usedPct: '6.3',
        },
      ])
      // Actual without budget: the inactive account is never listed.
      await post(local(2027, 1, 9), ACC.old, ACC.kas, '50')
      await post(local(2027, 1, 9), ACC.cogs, ACC.kas, '50')
      const again = await call('budget:vsActual', { budgetId: id, month: 12 })
      expect(
        (again.report as { rows: Envelope[] }).rows.map((r) => [
          r.accountId,
          r.budgetYtd,
          r.actualYtd,
          r.usedPct,
        ])
      ).toEqual([
        [ACC.sales, '10', '0', '0.0'],
        [ACC.cogs, '0', '50', null],
        [ACC.salary, '71104', '4444', '6.3'],
      ])
    })

    it('an unknown budget fails; malformed requests are refused', async () => {
      expect(
        await invokeOutcome(
          backend,
          'budget:vsActual',
          { budgetId: 'nope', month: 3 },
          ADMIN_WINDOW
        )
      ).toEqual({ kind: 'failure', message: 'budget_not_found: nope' })
      await expectInvalid('budget:vsActual', [
        {},
        { budgetId: 'x' },
        { month: 1 },
        { budgetId: '', month: 1 },
        { budgetId: 'x', month: 0 },
        { budgetId: 'x', month: 13 },
        { budgetId: 'x', month: 1.5 },
        { budgetId: 'x', month: '1' },
      ])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    it('every channel needs a signed-in window', async () => {
      for (const [channel, payload] of Object.entries(PAYLOADS)) {
        expect(guard(await call(channel, payload, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await count('budgets')).toBe(0)
    })

    it('every channel passes the guard for staff', async () => {
      for (const [channel, payload] of Object.entries(PAYLOADS)) {
        // A thrown handler error (kind 'failure') also means the guard let it through.
        const out = await invokeOutcome(backend, channel, payload, STAFF_WINDOW)
        const code = out.kind === 'envelope' ? out.value.code : undefined
        expect(['FORBIDDEN', 'UNAUTHENTICATED'], channel).not.toContain(code)
      }
    })

    it('budgets are company-wide: staff edits and deletes a budget an admin made', async () => {
      await chart()
      const id = await create({ year: 2027, name: 'Milik Admin' })
      expect(
        (
          await call(
            'budget:saveLines',
            { budgetId: id, accounts: [{ accountId: ACC.sales, months: months({ 1: '5' }) }] },
            STAFF_WINDOW
          )
        ).ok
      ).toBe(true)
      expect(await call('budget:delete', { id }, STAFF_WINDOW)).toEqual({ ok: true })
      expect((await auditRows(backend, 'budget')).map((r) => [r.action, r.actor_user_id])).toEqual([
        ['create', rootId],
        ['update', staffId],
        ['delete', staffId],
      ])
    })
  })
})
