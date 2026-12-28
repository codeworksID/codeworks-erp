/**
 * Parity — accounting:* edge cases (see accounting.test.ts for the main
 * behaviour).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - request validation for every channel (IPC_VALIDATION_FAILED, nothing
 *     written) and the exact schema limits that are still accepted;
 *   - decimal corners: 4-dp half-up storage, the decimal.js 20-significant-
 *     digit sums used by the balance check, '-0';
 *   - FX corners: inverse rates, direct-vs-inverse ties, FX errors winning
 *     over other refusals, the edit path looking rates up at NOW;
 *   - refusal precedence for post and edit;
 *   - TypeScript quirks the port must copy: impossible close dates that
 *     JavaScript rolls over, no type-change / parent-cycle checks, AR / AP
 *     anchor found by a loose name match, edits of a bank-matched entry,
 *     staff cannot read the closed period;
 *   - guard order (admin role, auth before validation).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertAccount,
  insertBill,
  insertCustomer,
  insertInvoice,
  insertJournal,
  insertPaymentReceived,
  insertSalesOrder,
  insertSupplier,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Backend, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const UNKNOWN_WINDOW = 3

type Line = Record<string, unknown>
type Entry = Record<string, unknown> & { lines: Line[] }

function localMidnight(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000)
}

function jl(
  accountId: string,
  debit: string,
  credit: string,
  currencyCode = 'IDR',
  fxRateLocked?: string
): Record<string, string> {
  return {
    accountId,
    debit,
    credit,
    currencyCode,
    ...(fxRateLocked !== undefined ? { fxRateLocked } : {}),
  }
}

const PAIR = [jl('acc-exp', '1', '0'), jl('acc-cash', '0', '1')]

async function seedChart(backend: Backend): Promise<void> {
  await insertAccount(backend, { id: 'acc-cash', code: '1100', name: 'Kas', type: 'asset' })
  await insertAccount(backend, { id: 'acc-bank', code: '1110', name: 'Bank', type: 'asset' })
  await insertAccount(backend, { id: 'acc-cap', code: '3100', name: 'Modal', type: 'equity' })
  await insertAccount(backend, { id: 'acc-rev', code: '4100', name: 'Pendapatan', type: 'revenue' })
  await insertAccount(backend, { id: 'acc-exp', code: '5900', name: 'Beban', type: 'expense' })
}

async function counts(backend: Backend): Promise<Record<string, number>> {
  const [row] = await backend.sql<Record<string, number>>(
    `SELECT (SELECT COUNT(*) FROM chart_of_accounts) AS accounts,
            (SELECT COUNT(*) FROM journal_entries) AS entries,
            (SELECT COUNT(*) FROM journal_entry_lines) AS lines,
            (SELECT COUNT(*) FROM audit_log) AS audits,
            (SELECT COUNT(*) FROM settings) AS settings`
  )
  return row as Record<string, number>
}

async function addRate(
  backend: Backend,
  id: string,
  base: string,
  quote: string,
  rate: string,
  asOf: number
): Promise<void> {
  await backend.exec(
    "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES (?, ?, ?, ?, ?, 'manual')",
    [id, base, quote, rate, asOf]
  )
}

describe.each(BACKENDS)('accounting corners ($name backend)', (backend) => {
  beforeEach(async () => {
    await backend.start()
    await backend.setNow(T0)
    await signInBoth(backend)
  })

  afterEach(async () => {
    await backend.stop()
  })

  const call = (channel: string, payload: unknown, sender = STAFF_WINDOW) =>
    backend.invoke(`accounting:${channel}`, payload, sender)

  async function postOk(payload: Record<string, unknown>): Promise<Entry> {
    const res = await call('postJournalEntry', payload)
    if (res.ok !== true) throw new Error(`post failed: ${JSON.stringify(res)}`)
    return res.entry as Entry
  }

  // ── Validation ───────────────────────────────────────────────────────

  describe('request validation', () => {
    const line = jl('acc-exp', '1', '0')
    const other = jl('acc-cash', '0', '1')
    const post = (patch: Record<string, unknown>) => ({
      tsUtc: T0,
      memo: 'x',
      lines: [line, other],
      ...patch,
    })
    const withLine = (patch: Record<string, unknown>) =>
      post({ lines: [{ ...line, ...patch }, other] })
    const cases: Array<[string, string, unknown, number?]> = [
      ['listAccounts', 'limit -1', { limit: -1 }],
      ['listAccounts', 'offset 1.5', { offset: 1.5 }],
      ['listAccounts', 'includeInactive string', { includeInactive: 'yes' }],
      ['createAccount', 'empty code', { code: '', name: 'x', type: 'asset' }],
      ['createAccount', 'empty name', { code: '1', name: '', type: 'asset' }],
      ['createAccount', 'empty type', { code: '1', name: 'x', type: '' }],
      ['createAccount', 'missing name', { code: '1', type: 'asset' }],
      ['createAccount', 'empty parentId', { code: '1', name: 'x', type: 'asset', parentId: '' }],
      ['updateAccount', 'empty id', { id: '' }],
      ['updateAccount', 'empty name', { id: 'acc-cash', name: '' }],
      ['updateAccount', 'empty type', { id: 'acc-cash', type: '' }],
      ['updateAccount', 'empty parentId', { id: 'acc-cash', parentId: '' }],
      ['deactivateAccount', 'missing id', {}],
      ['postJournalEntry', 'one line', post({ lines: [line] })],
      ['postJournalEntry', 'no lines', post({ lines: [] })],
      [
        'postJournalEntry',
        '501 lines',
        post({ lines: Array.from({ length: 501 }, (_, i) => (i % 2 ? other : line)) }),
      ],
      ['postJournalEntry', 'negative tsUtc', post({ tsUtc: -1 })],
      ['postJournalEntry', 'fractional tsUtc', post({ tsUtc: T0 + 0.5 })],
      ['postJournalEntry', 'string tsUtc', post({ tsUtc: String(T0) })],
      ['postJournalEntry', 'empty memo', post({ memo: '' })],
      ['postJournalEntry', 'missing memo', { tsUtc: T0, lines: [line, other] }],
      ['postJournalEntry', 'empty refType', post({ refType: '' })],
      ['postJournalEntry', 'empty refId', post({ refId: '' })],
      ['postJournalEntry', 'exponent debit', withLine({ debit: '1e5' })],
      ['postJournalEntry', 'negative debit', withLine({ debit: '-1' })],
      ['postJournalEntry', 'hex debit', withLine({ debit: '0x10' })],
      ['postJournalEntry', 'blank debit', withLine({ debit: '' })],
      ['postJournalEntry', 'padded debit', withLine({ debit: ' 1' })],
      ['postJournalEntry', 'numeric debit', withLine({ debit: 1 })],
      ['postJournalEntry', '11 decimals', withLine({ debit: '1.12345678901' })],
      ['postJournalEntry', '16 integer digits', withLine({ debit: '1234567890123456' })],
      ['postJournalEntry', 'trailing dot', withLine({ debit: '1.' })],
      ['postJournalEntry', 'negative credit', withLine({ debit: '0', credit: '-0.5' })],
      ['postJournalEntry', 'zero fxRateLocked', withLine({ fxRateLocked: '0' })],
      ['postJournalEntry', 'zero fxRateLocked 0.000', withLine({ fxRateLocked: '0.000' })],
      ['postJournalEntry', 'negative fxRateLocked', withLine({ fxRateLocked: '-1' })],
      ['postJournalEntry', 'empty currency', withLine({ currencyCode: '' })],
      ['postJournalEntry', 'empty accountId', withLine({ accountId: '' })],
      [
        'postJournalEntry',
        'missing credit',
        post({ lines: [{ accountId: 'a', debit: '1', currencyCode: 'IDR' }, other] }),
      ],
      ['updateJournalEntry', 'missing id', { memo: 'x', lines: [line, other] }],
      ['updateJournalEntry', 'empty memo', { id: 'x', memo: '', lines: [line, other] }],
      ['updateJournalEntry', 'one line', { id: 'x', memo: 'x', lines: [line] }],
      [
        'updateJournalEntry',
        'negative tsUtc',
        { id: 'x', memo: 'x', tsUtc: -1, lines: [line, other] },
      ],
      [
        'updateJournalEntry',
        'bad debit',
        { id: 'x', memo: 'x', lines: [{ ...line, debit: 'abc' }, other] },
      ],
      ['listJournalEntries', 'limit -1', { limit: -1 }],
      ['listJournalEntries', 'empty accountId', { accountId: '' }],
      [
        'listJournalEntries',
        'unknown docType',
        { document: { docType: 'sales_order', docId: 'x' } },
      ],
      ['listJournalEntries', 'empty docId', { document: { docType: 'sales_invoice', docId: '' } }],
      ['getJournalEntry', 'empty id', { id: '' }],
      ['getAccountBalance', 'missing asOf', { accountId: 'acc-cash' }],
      ['getAccountBalance', 'negative asOf', { accountId: 'acc-cash', asOf: -1 }],
      ['getAccountBalance', 'empty accountId', { accountId: '', asOf: T0 }],
      ['getARAgings', 'missing asOf', {}],
      ['getARAgings', 'fractional asOf', { asOf: 1.5 }],
      ['getAPAgings', 'missing asOf', {}],
      ['getAPAgings', 'string asOf', { asOf: 'now' }],
      ['getTrialBalance', 'negative asOf', { asOf: -1 }],
      ['closePeriod', 'missing date', {}, ADMIN_WINDOW],
      ['closePeriod', 'short month', { closedThroughDate: '2027-1-05' }, ADMIN_WINDOW],
      ['closePeriod', 'slashes', { closedThroughDate: '2027/01/05' }, ADMIN_WINDOW],
      ['closePeriod', 'padded', { closedThroughDate: ' 2027-01-05' }, ADMIN_WINDOW],
      ['closePeriod', 'datetime', { closedThroughDate: '2027-01-05T00:00' }, ADMIN_WINDOW],
      ['closePeriod', 'empty', { closedThroughDate: '' }, ADMIN_WINDOW],
    ]

    it('refuses every malformed payload with IPC_VALIDATION_FAILED and writes nothing', async () => {
      await seedChart(backend)
      const before = await counts(backend)
      for (const [channel, label, payload, sender] of cases) {
        const res = await call(channel, payload, sender ?? STAFF_WINDOW)
        expect({ channel, label, ok: res.ok, code: res.code }).toEqual({
          channel,
          label,
          ok: false,
          code: 'IPC_VALIDATION_FAILED',
        })
      }
      expect(await counts(backend)).toEqual(before)
    })

    it('a malformed payload from a window with no session is UNAUTHENTICATED first', async () => {
      const res = await call('postJournalEntry', { memo: '' }, UNKNOWN_WINDOW)
      expect({ ok: res.ok, code: res.code }).toEqual({ ok: false, code: 'UNAUTHENTICATED' })
    })

    it('accepts exactly 500 lines', async () => {
      await seedChart(backend)
      const lines = Array.from({ length: 500 }, (_, i) =>
        i % 2 === 0 ? jl('acc-exp', '0.01', '0') : jl('acc-cash', '0', '0.01')
      )
      const entry = await postOk({ tsUtc: T0, memo: 'besar', lines })
      expect(entry.lines).toHaveLength(500)
      expect(await counts(backend)).toMatchObject({ entries: 1, lines: 500 })
    })
  })

  // ── Decimal corners ──────────────────────────────────────────────────

  describe('amounts', () => {
    beforeEach(async () => {
      await seedChart(backend)
    })

    it('stores amounts at 4 dp rounded half-up, even when a side rounds to zero', async () => {
      const entry = await postOk({
        tsUtc: T0,
        memo: 'x',
        lines: [
          jl('acc-exp', '10.12345', '0'),
          jl('acc-exp', '0.00004', '0'),
          jl('acc-cash', '0', '10.12349'),
          jl('acc-bank', '007.5', '0'),
          jl('acc-cap', '0', '7.5'),
        ],
      })
      expect(entry.lines.map((l) => [l.debit, l.credit])).toEqual([
        ['10.1235', '0.0000'],
        ['0.0000', '0.0000'],
        ['0.0000', '10.1235'],
        ['7.5000', '0.0000'],
        ['0.0000', '7.5000'],
      ])
    })

    it('the balance check runs on the raw amounts, not the stored ones', async () => {
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-exp', '10.00001', '0'), jl('acc-cash', '0', '10')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_UNBALANCED_JOURNAL',
        message: 'unbalanced_journal: IDR debit=10.0000 credit=10.0000',
      })
    })

    it('sums at 20 significant digits: huge amounts differing past that count as balanced', async () => {
      const entry = await postOk({
        tsUtc: T0,
        memo: 'x',
        lines: [
          jl('acc-exp', '999999999999999.9999999999', '0'),
          jl('acc-cash', '0', '999999999999999.999999999'),
        ],
      })
      expect(entry.lines.map((l) => [l.debit, l.credit])).toEqual([
        ['1000000000000000.0000', '0.0000'],
        ['0.0000', '1000000000000000.0000'],
      ])
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [
            jl('acc-exp', '999999999999999.99999', '0'),
            jl('acc-cash', '0', '999999999999999.99998'),
          ],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_UNBALANCED_JOURNAL',
        message: 'unbalanced_journal: IDR debit=1000000000000000.0000 credit=1000000000000000.0000',
      })
    })

    it("'-0' passes the schema but is refused as an invalid line amount", async () => {
      const before = await counts(backend)
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-exp', '1', '-0'), jl('acc-cash', '0', '1')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: 'invalid_line_amount: line 0 amount -0 must be a finite, non-negative decimal',
      })
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-exp', '1', '0'), jl('acc-cash', '-0.00', '1')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: 'invalid_line_amount: line 1 amount -0.00 must be a finite, non-negative decimal',
      })
      expect(await counts(backend)).toEqual(before)
    })

    it('balances and the trial balance round at 4 dp half-up away from zero', async () => {
      await insertJournal(backend, {
        id: 'je-1',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'm',
        lines: [
          { id: 'l1', accountId: 'acc-exp', debit: '0.00005' },
          { id: 'l2', accountId: 'acc-cash', credit: '0.00005' },
        ],
      })
      expect(await call('getAccountBalance', { accountId: 'acc-exp', asOf: T0 })).toEqual({
        ok: true,
        balance: '0.0001',
      })
      expect(await call('getAccountBalance', { accountId: 'acc-cash', asOf: T0 })).toEqual({
        ok: true,
        balance: '-0.0001',
      })
      const tb = await call('getTrialBalance', { asOf: T0 })
      expect(tb).toMatchObject({ totalDebit: '0.0001', totalCredit: '0.0001', isBalanced: true })
    })

    it('a base-currency fixture line counts at face value whatever its stored rate; a blank foreign rate counts as 1', async () => {
      await insertJournal(backend, {
        id: 'je-1',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'm',
        lines: [
          { id: 'l1', accountId: 'acc-cash', debit: '100', rate: '2' },
          { id: 'l2', accountId: 'acc-cap', credit: '100', rate: '2' },
          { id: 'l3', accountId: 'acc-bank', debit: '5', currency: 'USD', rate: '' },
          { id: 'l4', accountId: 'acc-rev', credit: '5', currency: 'USD', rate: '' },
        ],
      })
      expect(await call('getAccountBalance', { accountId: 'acc-cash', asOf: T0 })).toEqual({
        ok: true,
        balance: '100.0000',
      })
      expect(await call('getAccountBalance', { accountId: 'acc-bank', asOf: T0 })).toEqual({
        ok: true,
        balance: '5.0000',
      })
    })
  })

  // ── FX ───────────────────────────────────────────────────────────────

  describe('fx rates', () => {
    beforeEach(async () => {
      await seedChart(backend)
    })

    const usd = (rate?: string) => [
      jl('acc-bank', '1', '0', 'USD', rate),
      jl('acc-rev', '0', '1', 'USD', rate),
    ]

    it('an explicit rate is normalised and kept at full precision', async () => {
      const entry = await postOk({ tsUtc: T0, memo: 'x', lines: usd('0015000.123456789') })
      expect(entry.lines.map((l) => l.fxRateLocked)).toEqual(['15000.123456789', '15000.123456789'])
    })

    it('an inverse rate is inverted to 10 dp; the newer of direct / inverse wins, a tie goes to direct', async () => {
      await addRate(backend, 'inv-old', 'IDR', 'USD', '0.00006667', T0 - 10 * DAY)
      const inverse = await postOk({ tsUtc: T0, memo: 'x', lines: usd() })
      expect(inverse.lines[0]?.fxRateLocked).toBe('14999.2500374981')
      await addRate(backend, 'dir-older', 'USD', 'IDR', '15100', T0 - 20 * DAY)
      expect((await postOk({ tsUtc: T0, memo: 'x', lines: usd() })).lines[0]?.fxRateLocked).toBe(
        '14999.2500374981'
      )
      await addRate(backend, 'dir-tie', 'USD', 'IDR', '15200', T0 - 10 * DAY)
      expect((await postOk({ tsUtc: T0, memo: 'x', lines: usd() })).lines[0]?.fxRateLocked).toBe(
        '15200'
      )
      await addRate(backend, 'inv-new', 'IDR', 'USD', '0.0000625', T0 - DAY)
      expect((await postOk({ tsUtc: T0, memo: 'x', lines: usd() })).lines[0]?.fxRateLocked).toBe(
        '16000'
      )
    })

    it('a rate dated exactly at the entry time is used', async () => {
      await addRate(backend, 'r1', 'USD', 'IDR', '15000', T0 - DAY)
      await addRate(backend, 'r2', 'USD', 'IDR', '15900', T0)
      expect((await postOk({ tsUtc: T0, memo: 'x', lines: usd() })).lines[0]?.fxRateLocked).toBe(
        '15900'
      )
      expect(
        (await postOk({ tsUtc: T0 - 1, memo: 'x', lines: usd() })).lines[0]?.fxRateLocked
      ).toBe('15000')
    })

    it('an unknown currency without a rate fails on the missing rate, not the currency', async () => {
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-bank', '1', '0', 'EUR'), jl('acc-rev', '0', '1', 'EUR')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: 'fx_rate_missing: no EUR->IDR rate; pass fxRateLocked',
      })
    })

    it('the FX lookup runs before the balance and account checks', async () => {
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('ghost', '1', '1'), jl('acc-rev', '0', '9', 'USD')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: 'fx_rate_missing: no USD->IDR rate; pass fxRateLocked',
      })
    })

    it('an edit looks the rate up at the new date, or at NOW when tsUtc is omitted', async () => {
      await addRate(backend, 'r1', 'USD', 'IDR', '15000', T0 - 40 * DAY)
      await addRate(backend, 'r2', 'USD', 'IDR', '16000', T0 - 5 * DAY)
      const entry = await postOk({ tsUtc: T0 - 30 * DAY, memo: 'x', lines: usd() })
      expect(entry.lines[0]?.fxRateLocked).toBe('15000')
      const keepDate = await call('updateJournalEntry', { id: entry.id, memo: 'y', lines: usd() })
      expect((keepDate.entry as Entry).tsUtc).toBe(T0 - 30 * DAY)
      expect((keepDate.entry as Entry).lines.map((l) => l.fxRateLocked)).toEqual(['16000', '16000'])
      const withDate = await call('updateJournalEntry', {
        id: entry.id,
        memo: 'z',
        tsUtc: T0 - 30 * DAY,
        lines: usd(),
      })
      expect((withDate.entry as Entry).lines.map((l) => l.fxRateLocked)).toEqual(['15000', '15000'])
    })

    it('on edit the FX lookup runs before the entry is even looked up', async () => {
      expect(await call('updateJournalEntry', { id: 'nope', memo: 'x', lines: usd() })).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: 'fx_rate_missing: no USD->IDR rate; pass fxRateLocked',
      })
    })
  })

  // ── Refusal precedence ───────────────────────────────────────────────

  describe('refusal order', () => {
    beforeEach(async () => {
      await seedChart(backend)
      await backend.exec('UPDATE chart_of_accounts SET is_active = 0 WHERE id = ?', ['acc-cap'])
      await call('closePeriod', { closedThroughDate: '2027-01-20' }, ADMIN_WINDOW)
    })

    it('post: shape, then balance, then accounts, then currency, then period', async () => {
      const post = (lines: unknown[]) => call('postJournalEntry', { tsUtc: T0, memo: 'x', lines })
      expect((await post([jl('ghost', '1', '1'), jl('ghost', '0', '5')])).code).toBe(
        'ACCOUNTING_LINE_MUST_BE_SINGLE_SIDED'
      )
      expect((await post([jl('ghost', '1', '0'), jl('ghost', '0', '5')])).code).toBe(
        'ACCOUNTING_UNBALANCED_JOURNAL'
      )
      expect(await post([jl('acc-cap', '1', '0'), jl('ghost', '0', '1')])).toEqual({
        ok: false,
        code: 'ACCOUNTING_ACCOUNT_INACTIVE',
        message: 'account_inactive: acc-cap',
      })
      expect(
        await post([jl('acc-exp', '1', '0', 'EUR', '2'), jl('acc-cash', '0', '1', 'EUR', '2')])
      ).toEqual({ ok: false, code: 'ACCOUNTING_INVALID_INPUT', message: 'unknown_currency: EUR' })
      expect((await post(PAIR)).code).toBe('ACCOUNTING_PERIOD_CLOSED')
    })

    it('edit: missing entry, then immutability, then lines, then the old date', async () => {
      await insertJournal(backend, {
        id: 'je-sys',
        ts: T0 + 10 * DAY,
        refType: 'sales_invoice_void',
        refId: 'inv-x',
        lines: [
          { id: 's1', accountId: 'acc-cash', debit: '1' },
          { id: 's2', accountId: 'acc-rev', credit: '1' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-closed',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'm',
        lines: [
          { id: 'c1', accountId: 'acc-cash', debit: '1' },
          { id: 'c2', accountId: 'acc-rev', credit: '1' },
        ],
      })
      const bad = [jl('ghost', '1', '1'), jl('ghost', '0', '1')]
      expect(await call('updateJournalEntry', { id: 'nope', memo: 'x', lines: bad })).toMatchObject(
        {
          code: 'ACCOUNTING_INVALID_INPUT',
          message: 'journal_entry_not_found: nope',
        }
      )
      expect(await call('updateJournalEntry', { id: 'je-sys', memo: 'x', lines: bad })).toEqual({
        ok: false,
        code: 'ACCOUNTING_ENTRY_IMMUTABLE',
        message:
          'journal_entry_immutable: entry je-sys was generated by sales_invoice_void; void the source document instead',
      })
      expect(
        (await call('updateJournalEntry', { id: 'je-closed', memo: 'x', lines: bad })).code
      ).toBe('ACCOUNTING_LINE_MUST_BE_SINGLE_SIDED')
      expect(
        await call('updateJournalEntry', {
          id: 'je-closed',
          memo: 'x',
          tsUtc: T0 + 30 * DAY,
          lines: PAIR,
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_PERIOD_CLOSED',
        message: `period_closed: ${new Date((T0 - DAY) * 1000).toISOString()} is on/before closed date 2027-01-20`,
      })
    })
  })

  // ── Accounts: checks the TypeScript app does not make ────────────────

  describe('chart of accounts quirks', () => {
    beforeEach(async () => {
      await seedChart(backend)
    })

    it('changes the type of an account that already has postings', async () => {
      await postOk({
        tsUtc: T0,
        memo: 'x',
        lines: [jl('acc-exp', '5', '0'), jl('acc-cash', '0', '5')],
      })
      const res = await call('updateAccount', { id: 'acc-exp', type: 'liability' })
      expect((res.account as { type: string }).type).toBe('liability')
      const tb = await call('getTrialBalance', {})
      expect(
        (tb.rows as Array<Record<string, unknown>>).find((r) => r.accountId === 'acc-exp')
      ).toEqual({
        accountId: 'acc-exp',
        code: '5900',
        name: 'Beban',
        type: 'liability',
        isActive: true,
        debit: '5.0000',
        credit: '0.0000',
        balance: '5.0000',
      })
    })

    it('accepts a parent cycle and a self-parent', async () => {
      expect((await call('updateAccount', { id: 'acc-cash', parentId: 'acc-bank' })).ok).toBe(true)
      expect((await call('updateAccount', { id: 'acc-bank', parentId: 'acc-cash' })).ok).toBe(true)
      expect(await call('updateAccount', { id: 'acc-rev', parentId: 'acc-rev' })).toMatchObject({
        ok: true,
        account: { id: 'acc-rev', parentId: 'acc-rev' },
      })
      expect(
        await backend.sql(
          "SELECT id, parent_id FROM chart_of_accounts WHERE id IN ('acc-cash', 'acc-bank', 'acc-rev') ORDER BY id"
        )
      ).toEqual([
        { id: 'acc-bank', parent_id: 'acc-cash' },
        { id: 'acc-cash', parent_id: 'acc-bank' },
        { id: 'acc-rev', parent_id: 'acc-rev' },
      ])
    })

    it('the type is checked before the id exists, and before the code is unique', async () => {
      expect(await call('updateAccount', { id: 'nope', type: 'bogus' })).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_ACCOUNT_TYPE',
        message: 'invalid_account_type: bogus',
      })
      expect(await call('createAccount', { code: '1100', name: 'x', type: 'bogus' })).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_ACCOUNT_TYPE',
        message: 'invalid_account_type: bogus',
      })
    })

    it('an inactive account keeps its code, can still be renamed, and stays inactive', async () => {
      await call('deactivateAccount', { id: 'acc-exp' })
      expect(await call('createAccount', { code: '5900', name: 'x', type: 'expense' })).toEqual({
        ok: false,
        code: 'ACCOUNTING_ACCOUNT_CODE_EXISTS',
        message: 'account_code_exists: 5900',
      })
      expect(await call('updateAccount', { id: 'acc-exp', name: 'Beban Lama' })).toMatchObject({
        ok: true,
        account: { name: 'Beban Lama', isActive: false },
      })
    })

    it('codes are unique case-sensitively', async () => {
      expect((await call('createAccount', { code: 'kas-a', name: 'x', type: 'asset' })).ok).toBe(
        true
      )
      expect((await call('createAccount', { code: 'KAS-A', name: 'y', type: 'asset' })).ok).toBe(
        true
      )
    })

    it('a deactivated account with postings keeps its balance and its trial-balance row', async () => {
      await postOk({
        tsUtc: T0,
        memo: 'x',
        lines: [jl('acc-exp', '5', '0'), jl('acc-cash', '0', '5')],
      })
      await call('deactivateAccount', { id: 'acc-exp' })
      expect(await call('getAccountBalance', { accountId: 'acc-exp', asOf: T0 })).toEqual({
        ok: true,
        balance: '5.0000',
      })
      const tb = await call('getTrialBalance', {})
      expect(
        (tb.rows as Array<{ accountId: string; isActive: boolean }>).filter((r) => !r.isActive)
      ).toEqual([
        expect.objectContaining({ accountId: 'acc-exp', isActive: false, balance: '5.0000' }),
      ])
      expect((await call('listAccounts', {})).accounts as Array<{ id: string }>).not.toContainEqual(
        expect.objectContaining({ id: 'acc-exp' })
      )
    })
  })

  // ── Journal corners ──────────────────────────────────────────────────

  describe('journal corners', () => {
    beforeEach(async () => {
      await seedChart(backend)
    })

    it('a non-system ref type resolves its document link; refType without refId stays unlinked', async () => {
      await insertCustomer(backend, { id: 'c1', code: 'C1', name: 'Alpha', at: 0 })
      await insertSalesOrder(backend, {
        id: 'so-1',
        customerId: 'c1',
        number: 'SO-001',
        status: 'confirmed',
        createdAt: 0,
      })
      const linked = await postOk({
        tsUtc: T0,
        memo: 'x',
        refType: 'sales_order',
        refId: 'so-1',
        lines: PAIR,
      })
      expect(linked).toMatchObject({
        refType: 'sales_order',
        refId: 'so-1',
        linkType: 'sales_order',
        linkId: 'so-1',
        documentNumber: 'SO-001',
      })
      const missingDoc = await postOk({
        tsUtc: T0,
        memo: 'x',
        refType: 'sales_order',
        refId: 'so-ghost',
        lines: PAIR,
      })
      expect(missingDoc).toMatchObject({
        linkType: 'sales_order',
        linkId: 'so-ghost',
        documentNumber: null,
      })
      const noId = await postOk({ tsUtc: T0, memo: 'x', refType: 'sales_order', lines: PAIR })
      expect(noId).toMatchObject({
        refType: 'sales_order',
        refId: null,
        linkType: null,
        linkId: null,
      })
      const upper = await postOk({
        tsUtc: T0,
        memo: 'x',
        refType: 'SALES_INVOICE',
        refId: 'so-1',
        lines: PAIR,
      })
      expect(upper).toMatchObject({ refType: 'SALES_INVOICE', linkType: null })
    })

    it('one account may appear on both sides of an entry', async () => {
      const entry = await postOk({
        tsUtc: T0,
        memo: 'x',
        lines: [jl('acc-cash', '3', '0'), jl('acc-cash', '0', '3')],
      })
      expect(entry.lines).toHaveLength(2)
      expect(await call('getAccountBalance', { accountId: 'acc-cash', asOf: T0 })).toEqual({
        ok: true,
        balance: '0.0000',
      })
    })

    it('the account filter returns every line of a matching entry', async () => {
      await postOk({
        tsUtc: T0,
        memo: 'x',
        lines: [jl('acc-exp', '1', '0'), jl('acc-bank', '2', '0'), jl('acc-cash', '0', '3')],
      })
      const res = await call('listJournalEntries', { accountId: 'acc-bank' })
      const entries = res.entries as Entry[]
      expect(entries).toHaveLength(1)
      expect(entries[0]?.lines.map((l) => l.accountId).sort()).toEqual([
        'acc-bank',
        'acc-cash',
        'acc-exp',
      ])
    })

    it('system lines read back with their original currency and amount', async () => {
      await insertJournal(backend, {
        id: 'je-sys',
        ts: T0,
        refType: 'vendor_bill',
        refId: 'bill-ghost',
        lines: [
          { id: 'a', accountId: 'acc-exp', debit: '150000' },
          { id: 'b', accountId: 'acc-cash', credit: '150000' },
        ],
      })
      await backend.exec(
        "UPDATE journal_entry_lines SET original_currency_code = 'USD', original_amount = '10.0000', fx_rate_locked = '15000' WHERE journal_entry_id = 'je-sys'"
      )
      const got = await call('getJournalEntry', { id: 'je-sys' })
      expect(got).toMatchObject({
        ok: true,
        entry: {
          refType: 'vendor_bill',
          linkType: 'vendor_bill',
          linkId: 'bill-ghost',
          documentNumber: null,
          lines: [
            {
              id: 'a',
              originalCurrencyCode: 'USD',
              originalAmount: '10.0000',
              fxRateLocked: '15000',
            },
            {
              id: 'b',
              originalCurrencyCode: 'USD',
              originalAmount: '10.0000',
              fxRateLocked: '15000',
            },
          ],
        },
      })
    })

    it('an edit keeps the ref type and re-resolves the link', async () => {
      await insertCustomer(backend, { id: 'c1', code: 'C1', name: 'Alpha', at: 0 })
      await insertSalesOrder(backend, {
        id: 'so-1',
        customerId: 'c1',
        number: 'SO-001',
        status: 'confirmed',
        createdAt: 0,
      })
      const entry = await postOk({
        tsUtc: T0,
        memo: 'x',
        refType: 'sales_order',
        refId: 'so-1',
        lines: PAIR,
      })
      const res = await call('updateJournalEntry', { id: entry.id, memo: 'y', lines: PAIR })
      expect(res.entry).toMatchObject({
        refType: 'sales_order',
        refId: 'so-1',
        linkType: 'sales_order',
        documentNumber: 'SO-001',
      })
    })

    it('a document listing includes a non-system entry whose ref id equals the document id', async () => {
      await insertCustomer(backend, { id: 'c1', code: 'C1', name: 'Alpha', at: 0 })
      await insertInvoice(backend, {
        id: 'inv-1',
        customerId: 'c1',
        number: 'INV-001',
        total: '10',
        status: 'posted',
        postedAt: T0 - 5 * DAY,
        createdAt: T0 - 5 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'pay-1',
        customerId: 'c1',
        invoiceId: 'inv-1',
        amount: '10',
        paidAt: T0 - DAY,
      })
      const j = (id: string, ts: number, refType: string, refId: string) =>
        insertJournal(backend, {
          id,
          ts,
          refType,
          refId,
          lines: [
            { id: `${id}-1`, accountId: 'acc-cash', debit: '1' },
            { id: `${id}-2`, accountId: 'acc-rev', credit: '1' },
          ],
        })
      await j('je-inv', T0 - 5 * DAY, 'sales_invoice', 'inv-1')
      await j('je-so', T0 - 4 * DAY, 'sales_order', 'inv-1')
      await j('je-manual-pay', T0 - 3 * DAY, 'manual', 'pay-1')
      await j('je-pay', T0 - 2 * DAY, 'payment_received', 'pay-1')
      const res = await call('listJournalEntries', {
        document: { docType: 'sales_invoice', docId: 'inv-1' },
      })
      expect((res.entries as Entry[]).map((e) => [e.id, e.linkType, e.documentNumber])).toEqual([
        ['je-inv', 'sales_invoice', 'INV-001'],
        ['je-so', 'sales_order', null],
        ['je-pay', 'sales_invoice', 'INV-001'],
      ])
    })

    it('an empty ledger lists nothing and the trial balance of an empty chart is balanced', async () => {
      expect(await call('listJournalEntries', {})).toEqual({ ok: true, entries: [] })
      await backend.exec('DELETE FROM chart_of_accounts')
      expect(await call('getTrialBalance', { asOf: 0 })).toEqual({
        ok: true,
        asOf: 0,
        baseCurrency: 'IDR',
        rows: [],
        totalDebit: '0.0000',
        totalCredit: '0.0000',
        isBalanced: true,
      })
    })

    it('an inactive account with activity netting to zero still shows in the trial balance', async () => {
      await insertJournal(backend, {
        id: 'je-1',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'm',
        lines: [
          { id: 'a', accountId: 'acc-cap', debit: '5' },
          { id: 'b', accountId: 'acc-cap', credit: '5' },
        ],
      })
      await backend.exec('UPDATE chart_of_accounts SET is_active = 0 WHERE id = ?', ['acc-cap'])
      const tb = await call('getTrialBalance', {})
      expect(
        (tb.rows as Array<Record<string, unknown>>).find((r) => r.accountId === 'acc-cap')
      ).toEqual({
        accountId: 'acc-cap',
        code: '3100',
        name: 'Modal',
        type: 'equity',
        isActive: false,
        debit: '5.0000',
        credit: '5.0000',
        balance: '0.0000',
      })
    })
  })

  // ── Bank-matched lines ───────────────────────────────────────────────

  describe('bank reconciliation link', () => {
    it('editing an entry whose line is matched to a bank statement line fails and changes nothing', async () => {
      await seedChart(backend)
      const entry = await postOk({
        tsUtc: T0 - DAY,
        memo: 'Setoran',
        lines: [jl('acc-bank', '100', '0'), jl('acc-cap', '0', '100')],
      })
      const bankLine = entry.lines[0] as Line
      await backend.exec(
        "INSERT INTO cash_accounts (account_id, kind, created_at) VALUES ('acc-bank', 'bank', 0)"
      )
      await backend.exec(
        `INSERT INTO bank_statement_lines (id, account_id, tx_date, description, reference, amount, journal_line_id, import_id, created_at)
         VALUES ('bsl-1', 'acc-bank', ?, 'Setoran', NULL, '100', ?, 'imp-1', 0)`,
        [T0 - DAY, bankLine.id]
      )
      const linesBefore = await backend.sql('SELECT * FROM journal_entry_lines ORDER BY rowid')
      const before = await counts(backend)
      expect(
        await call('updateJournalEntry', {
          id: entry.id,
          memo: 'Koreksi',
          lines: [jl('acc-bank', '90', '0'), jl('acc-cap', '0', '90')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: 'FOREIGN KEY constraint failed',
      })
      expect(await counts(backend)).toEqual(before)
      expect(await backend.sql('SELECT * FROM journal_entry_lines ORDER BY rowid')).toEqual(
        linesBefore
      )
      expect(await backend.sql('SELECT memo FROM journal_entries')).toEqual([{ memo: 'Setoran' }])
      expect(await backend.sql('SELECT journal_line_id FROM bank_statement_lines')).toEqual([
        { journal_line_id: bankLine.id },
      ])
    })
  })

  // ── Agings ───────────────────────────────────────────────────────────

  describe('aging corners', () => {
    async function arInvoice(
      accountId: string,
      id: string,
      total: string,
      dueAt: number,
      ts = T0 - 50 * DAY
    ) {
      await insertInvoice(backend, {
        id,
        customerId: 'c1',
        number: `INV-${id}`,
        total,
        status: 'posted',
        postedAt: ts,
        dueAt,
        createdAt: ts,
      })
      await insertJournal(backend, {
        id: `je-${id}`,
        ts,
        refType: 'sales_invoice',
        refId: id,
        lines: [
          { id: `${id}-ar`, accountId, debit: total },
          { id: `${id}-rev`, accountId: 'acc-rev', credit: total },
        ],
      })
    }

    beforeEach(async () => {
      await insertAccount(backend, {
        id: 'acc-rev',
        code: '4100',
        name: 'Pendapatan',
        type: 'revenue',
      })
      await insertAccount(backend, { id: 'acc-cash', code: '1100', name: 'Kas', type: 'asset' })
      await insertCustomer(backend, { id: 'c1', code: 'C1', name: 'Alpha', at: 0 })
    })

    it('without code 1200 the AR anchor is the lowest-coded account named like a receivable', async () => {
      await insertAccount(backend, {
        id: 'acc-ar-b',
        code: '1250',
        name: 'Piutang Karyawan',
        type: 'asset',
      })
      await insertAccount(backend, {
        id: 'acc-ar-a',
        code: '1210',
        name: 'Trade RECEIVABLE',
        type: 'asset',
      })
      await arInvoice('acc-ar-a', 'a', '100', T0 + DAY)
      await arInvoice('acc-ar-b', 'b', '200', T0 + DAY)
      expect(await call('getARAgings', { asOf: T0 })).toMatchObject({
        aging: { total: '100.0000', counts: { current: 1 } },
      })
    })

    it("the name match is loose: an account named '... solar ...' becomes the AR anchor", async () => {
      await insertAccount(backend, {
        id: 'acc-fuel',
        code: '5600',
        name: 'Beban Solar Mobil',
        type: 'expense',
      })
      await arInvoice('acc-fuel', 'fuel', '75', T0 - 2 * DAY)
      expect(await call('getARAgings', { asOf: T0 })).toMatchObject({
        aging: { total: '75.0000', counts: { b0_30: 1 } },
      })
    })

    it('code 1200 wins over a name match, and an inactive anchor is still used', async () => {
      await insertAccount(backend, { id: 'acc-ar', code: '1200', name: 'Akun AR', type: 'asset' })
      await insertAccount(backend, {
        id: 'acc-pt',
        code: '1150',
        name: 'Piutang Lain',
        type: 'asset',
      })
      await backend.exec('UPDATE chart_of_accounts SET is_active = 0 WHERE id = ?', ['acc-ar'])
      await arInvoice('acc-ar', 'x', '10', T0 + DAY)
      await arInvoice('acc-pt', 'y', '20', T0 + DAY)
      expect(await call('getARAgings', { asOf: T0 })).toMatchObject({ aging: { total: '10.0000' } })
    })

    it('an entry dated exactly at asOf counts; overpaid and orphan documents are skipped', async () => {
      await insertAccount(backend, {
        id: 'acc-ar',
        code: '1200',
        name: 'Piutang Usaha',
        type: 'asset',
      })
      await arInvoice('acc-ar', 'same-ts', '40', T0 + DAY, T0)
      await arInvoice('acc-ar', 'over', '100', T0 - DAY)
      await insertPaymentReceived(backend, {
        id: 'pay-over',
        customerId: 'c1',
        invoiceId: 'over',
        amount: '150',
        paidAt: T0 - DAY,
      })
      await insertJournal(backend, {
        id: 'je-pay-over',
        ts: T0 - DAY,
        refType: 'payment_received',
        refId: 'pay-over',
        lines: [
          { id: 'po-c', accountId: 'acc-cash', debit: '150' },
          { id: 'po-a', accountId: 'acc-ar', credit: '150' },
        ],
      })
      // An invoice entry whose document row does not exist, and a payment
      // entry whose payment row does not exist.
      await insertJournal(backend, {
        id: 'je-orphan',
        ts: T0 - DAY,
        refType: 'sales_invoice',
        refId: 'inv-ghost',
        lines: [
          { id: 'o-a', accountId: 'acc-ar', debit: '999' },
          { id: 'o-r', accountId: 'acc-rev', credit: '999' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-orphan-pay',
        ts: T0 - DAY,
        refType: 'payment_received',
        refId: 'pay-ghost',
        lines: [
          { id: 'op-c', accountId: 'acc-cash', credit: '5' },
          { id: 'op-a', accountId: 'acc-ar', debit: '5' },
        ],
      })
      expect(await call('getARAgings', { asOf: T0 })).toEqual({
        ok: true,
        aging: {
          asOf: T0,
          baseCurrency: 'IDR',
          buckets: {
            current: '40.0000',
            b0_30: '0.0000',
            b31_60: '0.0000',
            b61_90: '0.0000',
            b90Plus: '0.0000',
          },
          counts: { current: 1, b0_30: 0, b31_60: 0, b61_90: 0, b90Plus: 0 },
          total: '40.0000',
        },
      })
      expect(await call('getARAgings', { asOf: T0 - 1 })).toMatchObject({
        aging: { total: '0.0000' },
      })
    })

    it('AP: fallback by name, debit notes reduce the bill, a void clears it', async () => {
      await insertAccount(backend, {
        id: 'acc-ap',
        code: '2190',
        name: 'Accounts Payable',
        type: 'liability',
      })
      await insertAccount(backend, {
        id: 'acc-inv',
        code: '1300',
        name: 'Persediaan',
        type: 'asset',
      })
      await insertSupplier(backend, { id: 's1', code: 'S1', name: 'Gamma', at: 0 })
      const bill = async (id: string, total: string, dueAt: number) => {
        await insertBill(backend, {
          id,
          supplierId: 's1',
          number: `B-${id}`,
          total,
          status: 'posted',
          postedAt: T0 - 50 * DAY,
          dueAt,
          createdAt: T0 - 50 * DAY,
        })
        await insertJournal(backend, {
          id: `je-${id}`,
          ts: T0 - 50 * DAY,
          refType: 'vendor_bill',
          refId: id,
          lines: [
            { id: `${id}-i`, accountId: 'acc-inv', debit: total },
            { id: `${id}-a`, accountId: 'acc-ap', credit: total },
          ],
        })
      }
      await bill('b1', '1000', T0 - 45 * DAY)
      await bill('b2', '500', T0 - 5 * DAY)
      await backend.exec(
        `INSERT INTO purchase_debit_notes (id, document_number, supplier_id, bill_id, currency_code, fx_rate_locked,
           subtotal, tax_amount, total, status, issued_at_utc, posted_at_utc, created_at, updated_at)
         VALUES ('dn-1', 'DN-1', 's1', 'b1', 'IDR', '1', '300', '0', '300', 'posted', ?, ?, ?, ?)`,
        [T0 - DAY, T0 - DAY, T0 - DAY, T0 - DAY]
      )
      await insertJournal(backend, {
        id: 'je-dn',
        ts: T0 - DAY,
        refType: 'purchase_debit_note',
        refId: 'dn-1',
        lines: [
          { id: 'dn-a', accountId: 'acc-ap', debit: '300' },
          { id: 'dn-i', accountId: 'acc-inv', credit: '300' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-b2-void',
        ts: T0 - DAY,
        refType: 'vendor_bill_void',
        refId: 'b2',
        lines: [
          { id: 'v-a', accountId: 'acc-ap', debit: '500' },
          { id: 'v-i', accountId: 'acc-inv', credit: '500' },
        ],
      })
      expect(await call('getAPAgings', { asOf: T0 })).toEqual({
        ok: true,
        aging: {
          asOf: T0,
          baseCurrency: 'IDR',
          buckets: {
            current: '0.0000',
            b0_30: '0.0000',
            b31_60: '700.0000',
            b61_90: '0.0000',
            b90Plus: '0.0000',
          },
          counts: { current: 0, b0_30: 0, b31_60: 1, b61_90: 0, b90Plus: 0 },
          total: '700.0000',
        },
      })
    })
  })

  // ── Period corners ───────────────────────────────────────────────────

  describe('period corners', () => {
    beforeEach(async () => {
      await seedChart(backend)
    })

    it("a month JavaScript rolls over is accepted and stored verbatim ('2027-13-01' closes through 2028-01-01)", async () => {
      expect(await call('closePeriod', { closedThroughDate: '2027-13-01' }, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: '2027-13-01',
      })
      expect(await call('getClosedPeriod', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: '2027-13-01',
      })
      expect(await call('postJournalEntry', { tsUtc: T0, memo: 'x', lines: PAIR })).toEqual({
        ok: false,
        code: 'ACCOUNTING_PERIOD_CLOSED',
        message: `period_closed: ${new Date(T0 * 1000).toISOString()} is on/before closed date 2027-13-01`,
      })
      const cutoff = localMidnight('2028-01-02')
      expect(
        (await call('postJournalEntry', { tsUtc: cutoff - 1, memo: 'x', lines: PAIR })).code
      ).toBe('ACCOUNTING_PERIOD_CLOSED')
      expect((await call('postJournalEntry', { tsUtc: cutoff, memo: 'x', lines: PAIR })).ok).toBe(
        true
      )
    })

    it("month 00 is accepted too ('2027-00-10' closes through 2026-12-10)", async () => {
      expect(await call('closePeriod', { closedThroughDate: '2027-00-10' }, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: '2027-00-10',
      })
      const cutoff = localMidnight('2026-12-11')
      expect(
        (await call('postJournalEntry', { tsUtc: cutoff - 1, memo: 'x', lines: PAIR })).code
      ).toBe('ACCOUNTING_PERIOD_CLOSED')
      expect((await call('postJournalEntry', { tsUtc: cutoff, memo: 'x', lines: PAIR })).ok).toBe(
        true
      )
    })

    it('a malformed stored value reads as open and does not lock anything', async () => {
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('accounting.closed_through_date', '10/01/2027', 0)"
      )
      expect(await call('getClosedPeriod', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: null,
      })
      expect((await call('postJournalEntry', { tsUtc: 0, memo: 'x', lines: PAIR })).ok).toBe(true)
      await call('closePeriod', { closedThroughDate: '2027-01-01' }, ADMIN_WINDOW)
      const [audit] = await backend.sql<{ before_json: string }>(
        "SELECT before_json FROM audit_log WHERE entity = 'accounting_period'"
      )
      expect(JSON.parse(audit?.before_json ?? '')).toEqual({ closedThroughDate: null })
    })

    it('closing the same date twice writes two audit rows', async () => {
      await call('closePeriod', { closedThroughDate: '2027-01-01' }, ADMIN_WINDOW)
      await call('closePeriod', { closedThroughDate: '2027-01-01' }, ADMIN_WINDOW)
      const rows = await backend.sql<{ before_json: string; after_json: string }>(
        "SELECT before_json, after_json FROM audit_log WHERE entity = 'accounting_period' ORDER BY rowid"
      )
      expect(rows.map((r) => [JSON.parse(r.before_json), JSON.parse(r.after_json)])).toEqual([
        [{ closedThroughDate: null }, { closedThroughDate: '2027-01-01' }],
        [{ closedThroughDate: '2027-01-01' }, { closedThroughDate: '2027-01-01' }],
      ])
    })

    it('the lock does not touch reads, account changes or system-entry refusals', async () => {
      await insertJournal(backend, {
        id: 'je-old',
        ts: T0 - 30 * DAY,
        refType: 'manual',
        refId: 'm',
        lines: [
          { id: 'a', accountId: 'acc-cash', debit: '7' },
          { id: 'b', accountId: 'acc-rev', credit: '7' },
        ],
      })
      await call('closePeriod', { closedThroughDate: '2099-12-31' }, ADMIN_WINDOW)
      expect(await call('getAccountBalance', { accountId: 'acc-cash', asOf: T0 })).toEqual({
        ok: true,
        balance: '7.0000',
      })
      expect((await call('createAccount', { code: '9999', name: 'x', type: 'asset' })).ok).toBe(
        true
      )
      expect((await call('deactivateAccount', { id: 'acc-cap' })).ok).toBe(true)
      expect(
        (
          await call('postJournalEntry', {
            tsUtc: T0,
            memo: 'x',
            refType: 'vendor_bill',
            lines: PAIR,
          })
        ).code
      ).toBe('ACCOUNTING_SYSTEM_REF_TYPE')
      expect(
        (await call('postJournalEntry', { tsUtc: T0 + 365 * DAY, memo: 'x', lines: PAIR })).code
      ).toBe('ACCOUNTING_PERIOD_CLOSED')
    })
  })

  // ── Guard order ──────────────────────────────────────────────────────

  describe('guard', () => {
    it('every accounting channel passes the guard', async () => {
      const channels: Array<[string, unknown, number]> = [
        ['createAccount', { code: '1', name: 'x', type: 'asset' }, STAFF_WINDOW],
        ['updateAccount', { id: 'x' }, STAFF_WINDOW],
        ['deactivateAccount', { id: 'x' }, STAFF_WINDOW],
        ['postJournalEntry', { tsUtc: T0, memo: 'x', lines: PAIR }, STAFF_WINDOW],
        ['updateJournalEntry', { id: 'x', memo: 'x', lines: PAIR }, STAFF_WINDOW],
        ['listJournalEntries', {}, STAFF_WINDOW],
        ['getJournalEntry', { id: 'x' }, STAFF_WINDOW],
        ['getAccountBalance', { accountId: 'x', asOf: T0 }, STAFF_WINDOW],
        ['getARAgings', { asOf: T0 }, STAFF_WINDOW],
        ['getAPAgings', { asOf: T0 }, STAFF_WINDOW],
        ['getTrialBalance', {}, STAFF_WINDOW],
        ['closePeriod', { closedThroughDate: null }, ADMIN_WINDOW],
        ['getClosedPeriod', {}, ADMIN_WINDOW],
      ]
      for (const [channel, payload, sender] of channels) {
        const res = await call(channel, payload, sender)
        expect(['FORBIDDEN', 'UNAUTHENTICATED'], channel).not.toContain(res.code)
      }
      // createAccount went through: both windows list the new account.
      for (const sender of [STAFF_WINDOW, ADMIN_WINDOW]) {
        const list = await call('listAccounts', {}, sender)
        expect(list.ok).toBe(true)
        expect((list.accounts as unknown[]).length).toBe(1)
      }
    })

    it('staff on an admin channel gets FORBIDDEN', async () => {
      for (const channel of ['closePeriod', 'getClosedPeriod']) {
        const res = await call(
          channel,
          channel === 'closePeriod' ? { closedThroughDate: null } : {}
        )
        expect({ channel, ok: res.ok, code: res.code }).toEqual({
          channel,
          ok: false,
          code: 'FORBIDDEN',
        })
      }
    })

    it('staff can use every non-period channel', async () => {
      await seedChart(backend)
      expect((await call('createAccount', { code: '1', name: 'x', type: 'asset' })).ok).toBe(true)
      expect((await call('getTrialBalance', {})).ok).toBe(true)
      expect((await call('getARAgings', { asOf: T0 })).ok).toBe(true)
      expect((await call('getAPAgings', { asOf: T0 })).ok).toBe(true)
      expect((await call('listJournalEntries', {})).ok).toBe(true)
    })
  })
})
