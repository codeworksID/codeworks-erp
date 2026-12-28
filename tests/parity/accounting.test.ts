/**
 * Parity — accounting:* (chart of accounts, journal, balances, trial
 * balance, AR / AP agings, period lock).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered (main behaviour; edge cases live in accounting-corners.test.ts):
 *   - chart of accounts: create / update / deactivate / list with the exact
 *     envelopes, stored rows and audit rows (actor = the signed-in user);
 *   - journal posting: stored 4-dp amounts, locked FX rates (explicit and
 *     from fx_rates), per-currency balance check, every typed refusal, and
 *     a refused write changes nothing;
 *   - journal edits: lines replaced, id kept, audit before / after, system
 *     entries immutable, closed periods on the old and the new date;
 *   - reads: list (filters, paging, per-document timeline), get, balance;
 *   - trial balance and AR / AP agings at exact bucket boundaries;
 *   - period close / reopen and the guard rules (admin, signed in).
 *
 * Line order: get / list return lines ORDER BY id (random nanoids for
 * entries posted through the channel), so those tests compare lines sorted
 * by account and separately check the id order.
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
  insertPaymentMade,
  insertPaymentReceived,
  insertSupplier,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Backend, T0 } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const NANOID = expect.stringMatching(/^[A-Za-z0-9_-]{21}$/)
const ACCOUNT_KEYS = [
  'id',
  'code',
  'name',
  'type',
  'parentId',
  'isActive',
  'createdAt',
  'updatedAt',
]
const ENTRY_KEYS = [
  'id',
  'tsUtc',
  'memo',
  'refType',
  'refId',
  'linkType',
  'linkId',
  'documentNumber',
  'postedByUserId',
  'createdAt',
  'lines',
]
const LINE_KEYS = [
  'id',
  'journalEntryId',
  'accountId',
  'debit',
  'credit',
  'currencyCode',
  'fxRateLocked',
  'originalCurrencyCode',
  'originalAmount',
  'createdAt',
]
const UNKNOWN_WINDOW = 3

type Line = Record<string, unknown>
type Entry = Record<string, unknown> & { lines: Line[] }

/** Start of local day `date` + 1 (the period-lock cutoff for `date`). */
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

/** Expected manual line (no original currency), created at `at`. */
function manual(
  entryId: string,
  accountId: string,
  debit: string,
  credit: string,
  at: number,
  currencyCode = 'IDR',
  fxRateLocked = '1'
): Line {
  return {
    id: NANOID,
    journalEntryId: entryId,
    accountId,
    debit,
    credit,
    currencyCode,
    fxRateLocked,
    originalCurrencyCode: null,
    originalAmount: null,
    createdAt: at,
  }
}

function byAccount(lines: Line[]): Line[] {
  return [...lines].sort((a, b) =>
    `${a.accountId}|${a.debit}|${a.credit}`.localeCompare(`${b.accountId}|${b.debit}|${b.credit}`)
  )
}

function expectIdOrder(lines: Line[]): void {
  const ids = lines.map((l) => l.id as string)
  expect(ids).toEqual([...ids].sort())
}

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

async function auditRows(backend: Backend, entity: string) {
  const rows = await backend.sql<{
    actor_user_id: string | null
    entity: string
    entity_id: string
    action: string
    before_json: string | null
    after_json: string | null
    ts_utc: number
  }>(
    'SELECT actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc FROM audit_log WHERE entity = ? ORDER BY rowid',
    [entity]
  )
  return rows.map((r) => ({
    actor: r.actor_user_id,
    entityId: r.entity_id,
    action: r.action,
    before: r.before_json === null ? null : JSON.parse(r.before_json),
    after: r.after_json === null ? null : JSON.parse(r.after_json),
    ts: r.ts_utc,
  }))
}

describe.each(BACKENDS)('accounting ($name backend)', (backend) => {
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

  const call = (channel: string, payload: unknown, sender = STAFF_WINDOW) =>
    backend.invoke(`accounting:${channel}`, payload, sender)

  async function postOk(payload: Record<string, unknown>, sender = STAFF_WINDOW): Promise<Entry> {
    const res = await call('postJournalEntry', payload, sender)
    if (res.ok !== true) throw new Error(`post failed: ${JSON.stringify(res)}`)
    return res.entry as Entry
  }

  // ── Chart of accounts ────────────────────────────────────────────────

  describe('createAccount', () => {
    it('creates an account with the full shape, NULL creator and an audit row by the caller', async () => {
      const res = await call('createAccount', { code: '1100', name: 'Kas Kecil', type: 'asset' })
      expect(res).toEqual({
        ok: true,
        account: {
          id: NANOID,
          code: '1100',
          name: 'Kas Kecil',
          type: 'asset',
          parentId: null,
          isActive: true,
          createdAt: T0,
          updatedAt: T0,
        },
      })
      const account = res.account as Record<string, unknown>
      expect(Object.keys(account)).toEqual(ACCOUNT_KEYS)
      expect(
        await backend.sql(
          'SELECT id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at FROM chart_of_accounts'
        )
      ).toEqual([
        {
          id: account.id,
          code: '1100',
          name: 'Kas Kecil',
          type: 'asset',
          parent_id: null,
          is_active: 1,
          created_by_user_id: null,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(await auditRows(backend, 'account')).toEqual([
        {
          actor: staffId,
          entityId: account.id,
          action: 'create',
          before: null,
          after: account,
          ts: T0,
        },
      ])
    })

    it('keeps the code and name verbatim and stores a parent id without checking it exists', async () => {
      const res = await call('createAccount', {
        code: ' 1110 ',
        name: '  Bank BCA ',
        type: 'liability',
        parentId: 'no-such-parent',
      })
      expect(res).toEqual({
        ok: true,
        account: {
          id: NANOID,
          code: ' 1110 ',
          name: '  Bank BCA ',
          type: 'liability',
          parentId: 'no-such-parent',
          isActive: true,
          createdAt: T0,
          updatedAt: T0,
        },
      })
    })

    it('accepts every account type', async () => {
      const types = ['asset', 'liability', 'equity', 'revenue', 'expense']
      for (const [i, type] of types.entries()) {
        const res = await call('createAccount', { code: `${i + 1}000`, name: type, type })
        expect(res.ok).toBe(true)
        expect((res.account as { type: string }).type).toBe(type)
      }
    })

    it('refuses a duplicate code and writes nothing', async () => {
      await insertAccount(backend, { id: 'acc-cash', code: '1100', name: 'Kas', type: 'asset' })
      const before = await counts(backend)
      expect(await call('createAccount', { code: '1100', name: 'Lain', type: 'asset' })).toEqual({
        ok: false,
        code: 'ACCOUNTING_ACCOUNT_CODE_EXISTS',
        message: 'account_code_exists: 1100',
      })
      expect(await counts(backend)).toEqual(before)
    })

    it('refuses an unknown type (case-sensitive) and writes nothing', async () => {
      const before = await counts(backend)
      expect(await call('createAccount', { code: '1100', name: 'Kas', type: 'Asset' })).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_ACCOUNT_TYPE',
        message: 'invalid_account_type: Asset',
      })
      expect(await counts(backend)).toEqual(before)
    })
  })

  describe('updateAccount', () => {
    beforeEach(async () => {
      await insertAccount(backend, { id: 'acc-cash', code: '1100', name: 'Kas', type: 'asset' })
      await insertAccount(backend, { id: 'acc-parent', code: '1000', name: 'Aset', type: 'asset' })
    })

    it('updates name, type and parent, bumps updatedAt and audits before / after', async () => {
      const res = await call('updateAccount', {
        id: 'acc-cash',
        name: 'Kas Besar',
        type: 'expense',
        parentId: 'acc-parent',
      })
      const after = {
        id: 'acc-cash',
        code: '1100',
        name: 'Kas Besar',
        type: 'expense',
        parentId: 'acc-parent',
        isActive: true,
        createdAt: 0,
        updatedAt: T0,
      }
      expect(res).toEqual({ ok: true, account: after })
      expect(Object.keys(res.account as object)).toEqual(ACCOUNT_KEYS)
      expect(await auditRows(backend, 'account')).toEqual([
        {
          actor: staffId,
          entityId: 'acc-cash',
          action: 'update',
          before: { ...after, name: 'Kas', type: 'asset', parentId: null, updatedAt: 0 },
          after,
          ts: T0,
        },
      ])
    })

    it('keeps omitted fields, and parentId null clears the parent', async () => {
      await call('updateAccount', { id: 'acc-cash', parentId: 'acc-parent' })
      const res = await call('updateAccount', { id: 'acc-cash', parentId: null })
      expect(res).toEqual({
        ok: true,
        account: {
          id: 'acc-cash',
          code: '1100',
          name: 'Kas',
          type: 'asset',
          parentId: null,
          isActive: true,
          createdAt: 0,
          updatedAt: T0,
        },
      })
    })

    it('an update with no fields still bumps updatedAt and writes an audit row', async () => {
      const res = await call('updateAccount', { id: 'acc-cash' })
      expect((res.account as { updatedAt: number }).updatedAt).toBe(T0)
      const audits = await auditRows(backend, 'account')
      expect(audits).toHaveLength(1)
      expect(audits[0]?.before).toEqual({ ...(audits[0]?.after as object), updatedAt: 0 })
    })

    it('refuses an unknown id and an unknown type, writing nothing', async () => {
      const before = await counts(backend)
      expect(await call('updateAccount', { id: 'nope', name: 'X' })).toEqual({
        ok: false,
        code: 'ACCOUNTING_ACCOUNT_NOT_FOUND',
        message: 'account_not_found: nope',
      })
      expect(await call('updateAccount', { id: 'acc-cash', type: 'cash' })).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_ACCOUNT_TYPE',
        message: 'invalid_account_type: cash',
      })
      expect(await counts(backend)).toEqual(before)
    })
  })

  describe('deactivateAccount', () => {
    beforeEach(async () => {
      await insertAccount(backend, { id: 'acc-cash', code: '1100', name: 'Kas', type: 'asset' })
    })

    it('sets is_active = 0, bumps updated_at and audits an update', async () => {
      expect(await call('deactivateAccount', { id: 'acc-cash' })).toEqual({ ok: true })
      expect(
        await backend.sql('SELECT is_active, updated_at FROM chart_of_accounts WHERE id = ?', [
          'acc-cash',
        ])
      ).toEqual([{ is_active: 0, updated_at: T0 }])
      const base = {
        id: 'acc-cash',
        code: '1100',
        name: 'Kas',
        type: 'asset',
        parentId: null,
        createdAt: 0,
      }
      expect(await auditRows(backend, 'account')).toEqual([
        {
          actor: staffId,
          entityId: 'acc-cash',
          action: 'update',
          before: { ...base, isActive: true, updatedAt: 0 },
          after: { ...base, isActive: false, updatedAt: T0 },
          ts: T0,
        },
      ])
    })

    it('deactivating twice succeeds without a second audit row', async () => {
      await call('deactivateAccount', { id: 'acc-cash' })
      await backend.setNow(T0 + 60)
      expect(await call('deactivateAccount', { id: 'acc-cash' })).toEqual({ ok: true })
      expect(await auditRows(backend, 'account')).toHaveLength(1)
      expect(
        await backend.sql('SELECT updated_at FROM chart_of_accounts WHERE id = ?', ['acc-cash'])
      ).toEqual([{ updated_at: T0 }])
    })

    it('refuses an unknown id', async () => {
      expect(await call('deactivateAccount', { id: 'nope' })).toEqual({
        ok: false,
        code: 'ACCOUNTING_ACCOUNT_NOT_FOUND',
        message: 'account_not_found: nope',
      })
    })
  })

  describe('listAccounts', () => {
    beforeEach(async () => {
      await insertAccount(backend, { id: 'a-4', code: '4100', name: 'Pendapatan', type: 'revenue' })
      await insertAccount(backend, { id: 'a-1', code: '1100', name: 'Kas', type: 'asset' })
      await insertAccount(backend, { id: 'a-2', code: '2100', name: 'Hutang', type: 'liability' })
      await insertAccount(backend, { id: 'a-3', code: '3100', name: 'Modal', type: 'equity' })
      await backend.exec('UPDATE chart_of_accounts SET is_active = 0 WHERE id = ?', ['a-2'])
    })

    it('lists active accounts ordered by code with the full shape', async () => {
      const res = await call('listAccounts', {})
      expect(res).toEqual({
        ok: true,
        accounts: [
          {
            id: 'a-1',
            code: '1100',
            name: 'Kas',
            type: 'asset',
            parentId: null,
            isActive: true,
            createdAt: 0,
            updatedAt: 0,
          },
          {
            id: 'a-3',
            code: '3100',
            name: 'Modal',
            type: 'equity',
            parentId: null,
            isActive: true,
            createdAt: 0,
            updatedAt: 0,
          },
          {
            id: 'a-4',
            code: '4100',
            name: 'Pendapatan',
            type: 'revenue',
            parentId: null,
            isActive: true,
            createdAt: 0,
            updatedAt: 0,
          },
        ],
      })
      expect(Object.keys((res.accounts as object[])[0] as object)).toEqual(ACCOUNT_KEYS)
    })

    it('includeInactive adds inactive accounts; limit / offset page by code', async () => {
      const all = await call('listAccounts', { includeInactive: true })
      expect(
        (all.accounts as Array<{ id: string; isActive: boolean }>).map((a) => [a.id, a.isActive])
      ).toEqual([
        ['a-1', true],
        ['a-2', false],
        ['a-3', true],
        ['a-4', true],
      ])
      const page = await call('listAccounts', { includeInactive: true, limit: 2, offset: 1 })
      expect((page.accounts as Array<{ id: string }>).map((a) => a.id)).toEqual(['a-2', 'a-3'])
      const zero = await call('listAccounts', { limit: 0 })
      expect(zero).toEqual({ ok: true, accounts: [] })
      const past = await call('listAccounts', { offset: 10 })
      expect(past).toEqual({ ok: true, accounts: [] })
    })

    it('returns an empty list on an empty chart', async () => {
      await backend.exec('DELETE FROM chart_of_accounts')
      expect(await call('listAccounts', {})).toEqual({ ok: true, accounts: [] })
    })
  })

  // ── Journal posting ──────────────────────────────────────────────────

  describe('postJournalEntry', () => {
    beforeEach(async () => {
      await seedChart(backend)
    })

    it('posts a balanced entry: exact envelope, 4-dp stored amounts, poster = caller', async () => {
      const res = await call('postJournalEntry', {
        tsUtc: T0 - DAY,
        memo: 'Setoran modal',
        lines: [
          jl('acc-cash', '1000000', '0'),
          jl('acc-cap', '0', '1000000.5'),
          jl('acc-rev', '0.5', '0'),
        ],
      })
      expect(res.ok).toBe(true)
      const entry = res.entry as Entry
      expect(res).toEqual({
        ok: true,
        entry: {
          id: NANOID,
          tsUtc: T0 - DAY,
          memo: 'Setoran modal',
          refType: null,
          refId: null,
          linkType: null,
          linkId: null,
          documentNumber: null,
          postedByUserId: staffId,
          createdAt: T0,
          lines: [
            manual(entry.id as string, 'acc-cash', '1000000.0000', '0.0000', T0),
            manual(entry.id as string, 'acc-cap', '0.0000', '1000000.5000', T0),
            manual(entry.id as string, 'acc-rev', '0.5000', '0.0000', T0),
          ],
        },
      })
      expect(Object.keys(entry)).toEqual(ENTRY_KEYS)
      expect(Object.keys(entry.lines[0] as object)).toEqual(LINE_KEYS)
      expect(
        await backend.sql(
          'SELECT id, ts_utc, memo, ref_type, ref_id, posted_by_user_id, deleted_at, created_at FROM journal_entries'
        )
      ).toEqual([
        {
          id: entry.id,
          ts_utc: T0 - DAY,
          memo: 'Setoran modal',
          ref_type: null,
          ref_id: null,
          posted_by_user_id: staffId,
          deleted_at: null,
          created_at: T0,
        },
      ])
      expect(
        await backend.sql(
          `SELECT id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked,
                  original_currency_code, original_amount, created_at
           FROM journal_entry_lines ORDER BY rowid`
        )
      ).toEqual(
        entry.lines.map((l) => ({
          id: l.id,
          journal_entry_id: entry.id,
          account_id: l.accountId,
          debit: l.debit,
          credit: l.credit,
          currency_code: 'IDR',
          fx_rate_locked: '1',
          original_currency_code: null,
          original_amount: null,
          created_at: T0,
        }))
      )
    })

    it('audits the post with the caller as actor and the 4-dp lines', async () => {
      const entry = await postOk({
        tsUtc: T0,
        memo: 'Beban',
        refType: 'manual',
        refId: 'M-1',
        lines: [jl('acc-exp', '250.125', '0'), jl('acc-cash', '0', '250.125')],
      })
      expect(await auditRows(backend, 'journal_entry')).toEqual([
        {
          actor: staffId,
          entityId: entry.id,
          action: 'create',
          before: null,
          after: {
            id: entry.id,
            tsUtc: T0,
            memo: 'Beban',
            refType: 'manual',
            refId: 'M-1',
            lines: [
              {
                accountId: 'acc-exp',
                debit: '250.1250',
                credit: '0.0000',
                currencyCode: 'IDR',
                fxRateLocked: '1',
              },
              {
                accountId: 'acc-cash',
                debit: '0.0000',
                credit: '250.1250',
                currencyCode: 'IDR',
                fxRateLocked: '1',
              },
            ],
          },
          ts: T0,
        },
      ])
    })

    it('an admin post records the admin as poster', async () => {
      const entry = await postOk(
        { tsUtc: T0, memo: 'x', lines: [jl('acc-exp', '1', '0'), jl('acc-cash', '0', '1')] },
        ADMIN_WINDOW
      )
      expect(entry.postedByUserId).toBe(rootId)
    })

    it('a foreign line keeps an explicit rate (normalised) and balances per currency', async () => {
      const entry = await postOk({
        tsUtc: T0,
        memo: 'USD',
        lines: [
          jl('acc-bank', '10', '0', 'USD', '15000.50'),
          jl('acc-rev', '0', '10', 'USD', '16000'),
          jl('acc-cash', '5', '0'),
          jl('acc-rev', '0', '5', 'IDR', '1.000'),
        ],
      })
      expect(entry.lines.map((l) => [l.currencyCode, l.fxRateLocked, l.debit, l.credit])).toEqual([
        ['USD', '15000.5', '10.0000', '0.0000'],
        ['USD', '16000', '0.0000', '10.0000'],
        ['IDR', '1', '5.0000', '0.0000'],
        ['IDR', '1', '0.0000', '5.0000'],
      ])
    })

    it('a foreign line without a rate locks the newest fx_rates row at or before the entry date', async () => {
      await backend.exec(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('r1', 'USD', 'IDR', '15000.00', ?, 'manual'), ('r2', 'USD', 'IDR', '15500', ?, 'manual'), ('r3', 'USD', 'IDR', '17000', ?, 'manual')",
        [T0 - 30 * DAY, T0 - 10 * DAY, T0 - DAY]
      )
      const entry = await postOk({
        tsUtc: T0 - 5 * DAY,
        memo: 'USD',
        lines: [jl('acc-bank', '2', '0', 'USD'), jl('acc-rev', '0', '2', 'USD')],
      })
      expect(entry.lines.map((l) => l.fxRateLocked)).toEqual(['15500', '15500'])
      const older = await postOk({
        tsUtc: T0 - 20 * DAY,
        memo: 'USD',
        lines: [jl('acc-bank', '2', '0', 'USD'), jl('acc-rev', '0', '2', 'USD')],
      })
      expect(older.lines.map((l) => l.fxRateLocked)).toEqual(['15000', '15000'])
    })

    it('a foreign line falls back to the inverse of an IDR -> currency row', async () => {
      await backend.exec(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('r1', 'IDR', 'USD', '0.0000625', ?, 'manual')",
        [T0 - DAY]
      )
      const entry = await postOk({
        tsUtc: T0,
        memo: 'USD',
        lines: [jl('acc-bank', '1', '0', 'USD'), jl('acc-rev', '0', '1', 'USD')],
      })
      expect(entry.lines.map((l) => l.fxRateLocked)).toEqual(['16000', '16000'])
    })

    it('refuses a foreign line with no rate available, writing nothing', async () => {
      await backend.exec(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES ('r1', 'USD', 'IDR', '15000', ?, 'manual')",
        [T0 + DAY]
      )
      const before = await counts(backend)
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'USD',
          lines: [jl('acc-bank', '1', '0', 'USD'), jl('acc-rev', '0', '1', 'USD')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: 'fx_rate_missing: no USD->IDR rate; pass fxRateLocked',
      })
      expect(await counts(backend)).toEqual(before)
    })

    it('refuses an unbalanced entry with the per-currency totals', async () => {
      const before = await counts(backend)
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-cash', '100', '0'), jl('acc-rev', '0', '90.5')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_UNBALANCED_JOURNAL',
        message: 'unbalanced_journal: IDR debit=100.0000 credit=90.5000',
      })
      // Balanced in IDR terms but not per currency.
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-bank', '1', '0', 'USD', '15000'), jl('acc-rev', '0', '15000')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_UNBALANCED_JOURNAL',
        message: 'unbalanced_journal: USD debit=1.0000 credit=0.0000',
      })
      expect(await counts(backend)).toEqual(before)
    })

    it('refuses a line with both sides or neither side set', async () => {
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-cash', '10', '10'), jl('acc-rev', '0', '0')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_LINE_MUST_BE_SINGLE_SIDED',
        message: 'line_must_be_single_sided: line 0 has both/neither debit+credit > 0',
      })
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-cash', '10', '0'), jl('acc-rev', '0', '10'), jl('acc-exp', '0.000', '0')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_LINE_MUST_BE_SINGLE_SIDED',
        message: 'line_must_be_single_sided: line 2 has both/neither debit+credit > 0',
      })
    })

    it('refuses an unknown or inactive account and an unknown currency', async () => {
      await backend.exec('UPDATE chart_of_accounts SET is_active = 0 WHERE id = ?', ['acc-exp'])
      const before = await counts(backend)
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-cash', '1', '0'), jl('ghost', '0', '1')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_ACCOUNT_NOT_FOUND',
        message: 'account_not_found: ghost',
      })
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [jl('acc-exp', '1', '0'), jl('acc-cash', '0', '1')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_ACCOUNT_INACTIVE',
        message: 'account_inactive: acc-exp',
      })
      expect(
        await call('postJournalEntry', {
          tsUtc: T0,
          memo: 'x',
          lines: [
            jl('acc-cash', '1', '0', 'EUR', '17000'),
            jl('acc-rev', '0', '1', 'EUR', '17000'),
          ],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: 'unknown_currency: EUR',
      })
      expect(await counts(backend)).toEqual(before)
    })

    it('refuses a system ref type before anything else', async () => {
      for (const refType of ['sales_invoice', 'payment_made_void', 'stock_adjustment']) {
        expect(
          await call('postJournalEntry', {
            tsUtc: T0,
            memo: 'x',
            refType,
            lines: [jl('ghost', '1', '0'), jl('ghost', '0', '2')],
          })
        ).toEqual({
          ok: false,
          code: 'ACCOUNTING_SYSTEM_REF_TYPE',
          message: `system_ref_type: '${refType}' entries are generated by documents and cannot be posted manually`,
        })
      }
      expect(await backend.sql('SELECT id FROM journal_entries')).toEqual([])
    })

    // Quirk: the handler pins IDR lines to '1' before resolveLockedRate, so
    // a supplied rate other than 1 is silently ignored (not refused).
    it('a base-currency line ignores a supplied rate and locks 1', async () => {
      const entry = await postOk({
        tsUtc: T0,
        memo: 'x',
        lines: [jl('acc-cash', '1', '0', 'IDR', '2'), jl('acc-rev', '0', '1', 'IDR', '0.5')],
      })
      expect(entry.lines.map((l) => l.fxRateLocked)).toEqual(['1', '1'])
      expect(await backend.sql('SELECT fx_rate_locked FROM journal_entry_lines')).toEqual([
        { fx_rate_locked: '1' },
        { fx_rate_locked: '1' },
      ])
    })
  })

  // ── Journal edits ────────────────────────────────────────────────────

  describe('updateJournalEntry', () => {
    let entry: Entry

    beforeEach(async () => {
      await seedChart(backend)
      await backend.setNow(T0 - 3 * DAY)
      entry = await postOk({
        tsUtc: T0 - 3 * DAY,
        memo: 'Awal',
        lines: [jl('acc-exp', '100', '0'), jl('acc-cash', '0', '100')],
      })
      await backend.setNow(T0)
    })

    it('replaces memo, date and lines, keeps id / poster / createdAt and audits before / after', async () => {
      const res = await call(
        'updateJournalEntry',
        {
          id: entry.id,
          memo: 'Koreksi',
          tsUtc: T0 - 2 * DAY,
          lines: [jl('acc-exp', '60', '0'), jl('acc-bank', '40', '0'), jl('acc-cash', '0', '100')],
        },
        ADMIN_WINDOW
      )
      expect(res).toEqual({
        ok: true,
        entry: {
          id: entry.id,
          tsUtc: T0 - 2 * DAY,
          memo: 'Koreksi',
          refType: null,
          refId: null,
          linkType: null,
          linkId: null,
          documentNumber: null,
          postedByUserId: staffId,
          createdAt: T0 - 3 * DAY,
          lines: [
            manual(entry.id as string, 'acc-exp', '60.0000', '0.0000', T0),
            manual(entry.id as string, 'acc-bank', '40.0000', '0.0000', T0),
            manual(entry.id as string, 'acc-cash', '0.0000', '100.0000', T0),
          ],
        },
      })
      const newIds = (res.entry as Entry).lines.map((l) => l.id)
      for (const old of entry.lines) expect(newIds).not.toContain(old.id)
      expect(
        await backend.sql(
          'SELECT account_id, debit, credit FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY rowid',
          [entry.id]
        )
      ).toEqual([
        { account_id: 'acc-exp', debit: '60.0000', credit: '0.0000' },
        { account_id: 'acc-bank', debit: '40.0000', credit: '0.0000' },
        { account_id: 'acc-cash', debit: '0.0000', credit: '100.0000' },
      ])
      const audits = await auditRows(backend, 'journal_entry')
      expect(audits[1]).toEqual({
        actor: rootId,
        entityId: entry.id,
        action: 'update',
        before: {
          id: entry.id,
          tsUtc: T0 - 3 * DAY,
          memo: 'Awal',
          lines: [
            {
              accountId: 'acc-exp',
              debit: '100.0000',
              credit: '0.0000',
              currencyCode: 'IDR',
              fxRateLocked: '1',
            },
            {
              accountId: 'acc-cash',
              debit: '0.0000',
              credit: '100.0000',
              currencyCode: 'IDR',
              fxRateLocked: '1',
            },
          ],
        },
        after: {
          id: entry.id,
          tsUtc: T0 - 2 * DAY,
          memo: 'Koreksi',
          lines: [
            {
              accountId: 'acc-exp',
              debit: '60.0000',
              credit: '0.0000',
              currencyCode: 'IDR',
              fxRateLocked: '1',
            },
            {
              accountId: 'acc-bank',
              debit: '40.0000',
              credit: '0.0000',
              currencyCode: 'IDR',
              fxRateLocked: '1',
            },
            {
              accountId: 'acc-cash',
              debit: '0.0000',
              credit: '100.0000',
              currencyCode: 'IDR',
              fxRateLocked: '1',
            },
          ],
        },
        ts: T0,
      })
    })

    it('omitting tsUtc keeps the date', async () => {
      const res = await call('updateJournalEntry', {
        id: entry.id,
        memo: 'Memo saja',
        lines: [jl('acc-exp', '100', '0'), jl('acc-cash', '0', '100')],
      })
      expect((res.entry as Entry).tsUtc).toBe(T0 - 3 * DAY)
      expect((res.entry as Entry).memo).toBe('Memo saja')
    })

    it('refuses a missing or soft-deleted entry', async () => {
      const payload = { memo: 'x', lines: [jl('acc-exp', '1', '0'), jl('acc-cash', '0', '1')] }
      expect(await call('updateJournalEntry', { id: 'nope', ...payload })).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: 'journal_entry_not_found: nope',
      })
      await backend.exec('UPDATE journal_entries SET deleted_at = ? WHERE id = ?', [T0, entry.id])
      expect(await call('updateJournalEntry', { id: entry.id, ...payload })).toEqual({
        ok: false,
        code: 'ACCOUNTING_INVALID_INPUT',
        message: `journal_entry_not_found: ${entry.id}`,
      })
    })

    it('refuses to edit a system (document) entry', async () => {
      await insertJournal(backend, {
        id: 'je-sys',
        ts: T0 - DAY,
        refType: 'payment_received',
        refId: 'pay-1',
        lines: [
          { id: 'l1', accountId: 'acc-cash', debit: '5' },
          { id: 'l2', accountId: 'acc-rev', credit: '5' },
        ],
      })
      const before = await counts(backend)
      expect(
        await call('updateJournalEntry', {
          id: 'je-sys',
          memo: 'x',
          lines: [jl('acc-cash', '1', '0'), jl('acc-rev', '0', '1')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_ENTRY_IMMUTABLE',
        message:
          'journal_entry_immutable: entry je-sys was generated by payment_received; void the source document instead',
      })
      expect(await counts(backend)).toEqual(before)
    })

    it('runs the same line checks as posting and leaves the entry untouched on refusal', async () => {
      const before = await backend.sql('SELECT * FROM journal_entry_lines ORDER BY rowid')
      expect(
        await call('updateJournalEntry', {
          id: entry.id,
          memo: 'x',
          lines: [jl('acc-exp', '100', '0'), jl('acc-cash', '0', '99')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_UNBALANCED_JOURNAL',
        message: 'unbalanced_journal: IDR debit=100.0000 credit=99.0000',
      })
      expect(
        await call('updateJournalEntry', {
          id: entry.id,
          memo: 'x',
          lines: [jl('acc-exp', '1', '0'), jl('ghost', '0', '1')],
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_ACCOUNT_NOT_FOUND',
        message: 'account_not_found: ghost',
      })
      expect(await backend.sql('SELECT * FROM journal_entry_lines ORDER BY rowid')).toEqual(before)
      expect(await backend.sql('SELECT memo FROM journal_entries')).toEqual([{ memo: 'Awal' }])
    })
  })

  // ── Reads ────────────────────────────────────────────────────────────

  describe('listJournalEntries / getJournalEntry', () => {
    beforeEach(async () => {
      await seedChart(backend)
      await insertJournal(backend, {
        id: 'je-1',
        ts: T0 - 3 * DAY,
        refType: 'manual',
        refId: 'M-1',
        lines: [
          { id: 'l-1b', accountId: 'acc-cash', debit: '10' },
          { id: 'l-1a', accountId: 'acc-rev', credit: '10' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-2',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'M-2',
        lines: [
          { id: 'l-2a', accountId: 'acc-exp', debit: '7' },
          { id: 'l-2b', accountId: 'acc-bank', credit: '7' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-3',
        ts: T0 - 2 * DAY,
        refType: 'manual',
        refId: 'M-3',
        lines: [
          { id: 'l-3a', accountId: 'acc-cash', debit: '3' },
          { id: 'l-3b', accountId: 'acc-cap', credit: '3' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-del',
        ts: T0,
        refType: 'manual',
        refId: 'M-4',
        deletedAt: T0,
        lines: [
          { id: 'l-4a', accountId: 'acc-cash', debit: '1' },
          { id: 'l-4b', accountId: 'acc-rev', credit: '1' },
        ],
      })
    })

    it('lists live entries newest first, lines ordered by line id', async () => {
      const res = await call('listJournalEntries', {})
      const entries = res.entries as Entry[]
      expect(entries.map((e) => e.id)).toEqual(['je-2', 'je-3', 'je-1'])
      expect(entries[2]).toEqual({
        id: 'je-1',
        tsUtc: T0 - 3 * DAY,
        memo: 'fixture manual',
        refType: 'manual',
        refId: 'M-1',
        linkType: null,
        linkId: null,
        documentNumber: null,
        postedByUserId: null,
        createdAt: T0 - 3 * DAY,
        lines: [
          {
            id: 'l-1a',
            journalEntryId: 'je-1',
            accountId: 'acc-rev',
            debit: '0',
            credit: '10',
            currencyCode: 'IDR',
            fxRateLocked: '1',
            originalCurrencyCode: null,
            originalAmount: null,
            createdAt: T0 - 3 * DAY,
          },
          {
            id: 'l-1b',
            journalEntryId: 'je-1',
            accountId: 'acc-cash',
            debit: '10',
            credit: '0',
            currencyCode: 'IDR',
            fxRateLocked: '1',
            originalCurrencyCode: null,
            originalAmount: null,
            createdAt: T0 - 3 * DAY,
          },
        ],
      })
    })

    it('filters by account and pages with limit / offset', async () => {
      const cash = await call('listJournalEntries', { accountId: 'acc-cash' })
      expect((cash.entries as Entry[]).map((e) => e.id)).toEqual(['je-3', 'je-1'])
      const page = await call('listJournalEntries', { limit: 1, offset: 1 })
      expect((page.entries as Entry[]).map((e) => e.id)).toEqual(['je-3'])
      const cashPage = await call('listJournalEntries', {
        accountId: 'acc-cash',
        limit: 1,
        offset: 1,
      })
      expect((cashPage.entries as Entry[]).map((e) => e.id)).toEqual(['je-1'])
      expect(await call('listJournalEntries', { accountId: 'nope' })).toEqual({
        ok: true,
        entries: [],
      })
      expect(await call('listJournalEntries', { limit: 0 })).toEqual({ ok: true, entries: [] })
    })

    it('getJournalEntry returns the entry, and null for a missing or soft-deleted one', async () => {
      const res = await call('getJournalEntry', { id: 'je-2' })
      const listed = await call('listJournalEntries', { limit: 1 })
      expect(res).toEqual({ ok: true, entry: (listed.entries as Entry[])[0] })
      expect(await call('getJournalEntry', { id: 'nope' })).toEqual({ ok: true, entry: null })
      expect(await call('getJournalEntry', { id: 'je-del' })).toEqual({ ok: true, entry: null })
    })

    it('an entry posted through the channel reads back with the same lines (sorted by id)', async () => {
      const posted = await postOk({
        tsUtc: T0,
        memo: 'Baru',
        lines: [jl('acc-exp', '1', '0'), jl('acc-bank', '2', '0'), jl('acc-cash', '0', '3')],
      })
      const got = (await call('getJournalEntry', { id: posted.id })).entry as Entry
      expectIdOrder(got.lines)
      expect({ ...got, lines: byAccount(got.lines) }).toEqual({
        ...posted,
        lines: byAccount(posted.lines),
      })
      const listed = (
        (await call('listJournalEntries', { limit: 1 })).entries as Entry[]
      )[0] as Entry
      expectIdOrder(listed.lines)
      expect(listed).toEqual(got)
    })
  })

  describe('listJournalEntries for one document', () => {
    beforeEach(async () => {
      await seedChart(backend)
      await insertAccount(backend, { id: 'acc-ar', code: '1200', name: 'Piutang', type: 'asset' })
      await insertCustomer(backend, { id: 'c1', code: 'C1', name: 'Alpha', at: 0 })
      await insertInvoice(backend, {
        id: 'inv-1',
        customerId: 'c1',
        number: 'INV-001',
        total: '1000',
        status: 'posted',
        postedAt: T0 - 9 * DAY,
        dueAt: T0,
        createdAt: T0 - 9 * DAY,
      })
      await insertInvoice(backend, {
        id: 'inv-2',
        customerId: 'c1',
        number: 'INV-002',
        total: '50',
        status: 'posted',
        postedAt: T0 - 9 * DAY,
        createdAt: T0 - 9 * DAY,
      })
      await insertPaymentReceived(backend, {
        id: 'pay-1',
        customerId: 'c1',
        invoiceId: 'inv-1',
        amount: '400',
        paidAt: T0 - 5 * DAY,
      })
      const ar = (
        id: string,
        ts: number,
        refType: string,
        refId: string,
        debit: boolean,
        amount: string
      ) =>
        insertJournal(backend, {
          id,
          ts,
          refType,
          refId,
          lines: [
            {
              id: `${id}-a`,
              accountId: 'acc-ar',
              ...(debit ? { debit: amount } : { credit: amount }),
            },
            {
              id: `${id}-b`,
              accountId: 'acc-cash',
              ...(debit ? { credit: amount } : { debit: amount }),
            },
          ],
        })
      await ar('je-pay-void', T0 - 2 * DAY, 'payment_received_void', 'pay-1', true, '400')
      await ar('je-inv', T0 - 8 * DAY, 'sales_invoice', 'inv-1', true, '1000')
      await ar('je-pay', T0 - 5 * DAY, 'payment_received', 'pay-1', false, '400')
      await ar('je-inv-void', T0 - DAY, 'sales_invoice_void', 'inv-1', false, '1000')
      await ar('je-other', T0 - 7 * DAY, 'sales_invoice', 'inv-2', true, '50')
      await ar('je-manual', T0 - 6 * DAY, 'manual', 'inv-1', true, '1')
      await insertJournal(backend, {
        id: 'je-deleted',
        ts: T0 - 4 * DAY,
        refType: 'sales_invoice',
        refId: 'inv-1',
        deletedAt: T0,
        lines: [
          { id: 'x-a', accountId: 'acc-ar', debit: '1' },
          { id: 'x-b', accountId: 'acc-cash', credit: '1' },
        ],
      })
    })

    it('returns the posting, payments and voids oldest first with resolved links', async () => {
      const res = await call('listJournalEntries', {
        document: { docType: 'sales_invoice', docId: 'inv-1' },
      })
      const entries = res.entries as Entry[]
      expect(
        entries.map((e) => [e.id, e.refType, e.refId, e.linkType, e.linkId, e.documentNumber])
      ).toEqual([
        ['je-inv', 'sales_invoice', 'inv-1', 'sales_invoice', 'inv-1', 'INV-001'],
        ['je-pay', 'payment_received', 'pay-1', 'sales_invoice', 'inv-1', 'INV-001'],
        ['je-pay-void', 'payment_received_void', 'pay-1', 'sales_invoice', 'inv-1', 'INV-001'],
        ['je-inv-void', 'sales_invoice_void', 'inv-1', 'sales_invoice', 'inv-1', 'INV-001'],
      ])
      expect(entries[1]?.lines.map((l) => l.id)).toEqual(['je-pay-a', 'je-pay-b'])
    })

    it('ignores limit / offset / accountId and finds nothing for an unknown document', async () => {
      const res = await call('listJournalEntries', {
        limit: 1,
        offset: 3,
        accountId: 'nope',
        document: { docType: 'sales_invoice', docId: 'inv-1' },
      })
      expect((res.entries as Entry[]).map((e) => e.id)).toEqual([
        'je-inv',
        'je-pay',
        'je-pay-void',
        'je-inv-void',
      ])
      expect(
        await call('listJournalEntries', { document: { docType: 'sales_invoice', docId: 'nope' } })
      ).toEqual({ ok: true, entries: [] })
    })

    // Quirk: docType only picks the payments table; the entries are matched
    // by ref_id and resolved link, so a sales invoice id asked as a
    // vendor_bill still returns the invoice's own entries (not its payments).
    it('asking for a vendor_bill with a sales invoice id returns the invoice entries', async () => {
      const res = await call('listJournalEntries', {
        document: { docType: 'vendor_bill', docId: 'inv-1' },
      })
      expect(
        (res.entries as Entry[]).map((e) => [e.id, e.linkType, e.linkId, e.documentNumber])
      ).toEqual([
        ['je-inv', 'sales_invoice', 'inv-1', 'INV-001'],
        ['je-inv-void', 'sales_invoice', 'inv-1', 'INV-001'],
      ])
    })

    it('getJournalEntry resolves a payment entry to its invoice, not a manual one', async () => {
      const got = await call('getJournalEntry', { id: 'je-pay' })
      expect(got.entry).toMatchObject({
        refType: 'payment_received',
        refId: 'pay-1',
        linkType: 'sales_invoice',
        linkId: 'inv-1',
        documentNumber: 'INV-001',
      })
      const manualEntry = await call('getJournalEntry', { id: 'je-manual' })
      expect(manualEntry.entry).toMatchObject({
        linkType: null,
        linkId: null,
        documentNumber: null,
      })
    })
  })

  describe('getAccountBalance', () => {
    beforeEach(async () => {
      await seedChart(backend)
      await insertJournal(backend, {
        id: 'je-1',
        ts: T0 - 2 * DAY,
        refType: 'manual',
        refId: 'm1',
        lines: [
          { id: 'a1', accountId: 'acc-cash', debit: '1000' },
          { id: 'a2', accountId: 'acc-cap', credit: '1000' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-2',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'm2',
        lines: [
          { id: 'b1', accountId: 'acc-exp', debit: '250.5' },
          { id: 'b2', accountId: 'acc-cash', credit: '250.5' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-usd',
        ts: T0,
        refType: 'manual',
        refId: 'm3',
        lines: [
          { id: 'c1', accountId: 'acc-cash', debit: '2.5', currency: 'USD', rate: '15000.4' },
          { id: 'c2', accountId: 'acc-rev', credit: '2.5', currency: 'USD', rate: '15000.4' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-del',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'm4',
        deletedAt: T0,
        lines: [
          { id: 'd1', accountId: 'acc-cash', debit: '99999' },
          { id: 'd2', accountId: 'acc-rev', credit: '99999' },
        ],
      })
    })

    it('sums debit - credit at or before asOf, converting foreign lines with their locked rate', async () => {
      const bal = async (accountId: string, asOf: number) =>
        call('getAccountBalance', { accountId, asOf })
      expect(await bal('acc-cash', T0)).toEqual({ ok: true, balance: '38250.5000' })
      expect(await bal('acc-cash', T0 - 1)).toEqual({ ok: true, balance: '749.5000' })
      expect(await bal('acc-cash', T0 - DAY)).toEqual({ ok: true, balance: '749.5000' })
      expect(await bal('acc-cash', T0 - DAY - 1)).toEqual({ ok: true, balance: '1000.0000' })
      expect(await bal('acc-cash', T0 - 2 * DAY - 1)).toEqual({ ok: true, balance: '0.0000' })
      expect(await bal('acc-cap', T0)).toEqual({ ok: true, balance: '-1000.0000' })
      expect(await bal('acc-rev', T0)).toEqual({ ok: true, balance: '-37501.0000' })
      expect(await bal('ghost', T0)).toEqual({ ok: true, balance: '0.0000' })
    })
  })

  describe('getTrialBalance', () => {
    beforeEach(async () => {
      await seedChart(backend)
      await insertAccount(backend, { id: 'acc-old', code: '1300', name: 'Lama', type: 'asset' })
      await insertAccount(backend, { id: 'acc-used', code: '1400', name: 'Bekas', type: 'asset' })
      await backend.exec(
        "UPDATE chart_of_accounts SET is_active = 0 WHERE id IN ('acc-old', 'acc-used')"
      )
      await insertJournal(backend, {
        id: 'je-1',
        ts: T0 - 2 * DAY,
        refType: 'manual',
        refId: 'm1',
        lines: [
          { id: 'a1', accountId: 'acc-cash', debit: '1000' },
          { id: 'a2', accountId: 'acc-cap', credit: '1000' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-2',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'm2',
        lines: [
          { id: 'b1', accountId: 'acc-used', debit: '0.25' },
          { id: 'b2', accountId: 'acc-cash', credit: '0.25' },
          { id: 'b3', accountId: 'acc-bank', debit: '3', currency: 'USD', rate: '16000' },
          { id: 'b4', accountId: 'acc-rev', credit: '3', currency: 'USD', rate: '16000' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-future',
        ts: T0 + 1,
        refType: 'manual',
        refId: 'm3',
        lines: [
          { id: 'c1', accountId: 'acc-exp', debit: '5' },
          { id: 'c2', accountId: 'acc-cash', credit: '5' },
        ],
      })
    })

    it('lists every active account and inactive ones with activity, in base currency', async () => {
      const row = (
        accountId: string,
        code: string,
        name: string,
        type: string,
        isActive: boolean,
        debit: string,
        credit: string,
        balance: string
      ) => ({ accountId, code, name, type, isActive, debit, credit, balance })
      const res = await call('getTrialBalance', {})
      expect(res).toEqual({
        ok: true,
        asOf: T0,
        baseCurrency: 'IDR',
        rows: [
          row('acc-cash', '1100', 'Kas', 'asset', true, '1000.0000', '0.2500', '999.7500'),
          row('acc-bank', '1110', 'Bank', 'asset', true, '48000.0000', '0.0000', '48000.0000'),
          row('acc-used', '1400', 'Bekas', 'asset', false, '0.2500', '0.0000', '0.2500'),
          row('acc-cap', '3100', 'Modal', 'equity', true, '0.0000', '1000.0000', '-1000.0000'),
          row(
            'acc-rev',
            '4100',
            'Pendapatan',
            'revenue',
            true,
            '0.0000',
            '48000.0000',
            '-48000.0000'
          ),
          row('acc-exp', '5900', 'Beban', 'expense', true, '0.0000', '0.0000', '0.0000'),
        ],
        totalDebit: '49000.2500',
        totalCredit: '49000.2500',
        isBalanced: true,
      })
      expect(Object.keys(res)).toEqual([
        'ok',
        'asOf',
        'baseCurrency',
        'rows',
        'totalDebit',
        'totalCredit',
        'isBalanced',
      ])
      expect(Object.keys((res.rows as object[])[0] as object)).toEqual([
        'accountId',
        'code',
        'name',
        'type',
        'isActive',
        'debit',
        'credit',
        'balance',
      ])
    })

    it('honours an explicit asOf (inclusive) and reports an unbalanced ledger', async () => {
      const later = await call('getTrialBalance', { asOf: T0 + 1 })
      expect(later).toMatchObject({ asOf: T0 + 1, totalDebit: '49005.2500', isBalanced: true })
      const early = await call('getTrialBalance', { asOf: T0 - 2 * DAY })
      expect(early).toMatchObject({ totalDebit: '1000.0000', totalCredit: '1000.0000' })
      expect((early.rows as Array<{ accountId: string }>).map((r) => r.accountId)).toEqual([
        'acc-cash',
        'acc-bank',
        'acc-cap',
        'acc-rev',
        'acc-exp',
      ])
      await insertJournal(backend, {
        id: 'je-bad',
        ts: T0 - 3 * DAY,
        refType: 'manual',
        refId: 'bad',
        lines: [{ id: 'z1', accountId: 'acc-exp', debit: '1.5' }],
      })
      expect(await call('getTrialBalance', { asOf: T0 - 2 * DAY })).toMatchObject({
        totalDebit: '1001.5000',
        totalCredit: '1000.0000',
        isBalanced: false,
      })
    })
  })

  // ── Agings ───────────────────────────────────────────────────────────

  describe('getARAgings', () => {
    beforeEach(async () => {
      await insertAccount(backend, {
        id: 'acc-ar',
        code: '1200',
        name: 'Piutang Usaha',
        type: 'asset',
      })
      await insertAccount(backend, {
        id: 'acc-rev',
        code: '4100',
        name: 'Pendapatan',
        type: 'revenue',
      })
      await insertAccount(backend, { id: 'acc-cash', code: '1100', name: 'Kas', type: 'asset' })
      await insertCustomer(backend, { id: 'c1', code: 'C1', name: 'Alpha', at: 0 })
    })

    async function invoice(
      id: string,
      total: string,
      dueAt: number | null,
      entryTs = T0 - 100 * DAY
    ) {
      await insertInvoice(backend, {
        id,
        customerId: 'c1',
        number: `INV-${id}`,
        total,
        status: 'posted',
        postedAt: entryTs,
        dueAt,
        createdAt: entryTs,
      })
      await insertJournal(backend, {
        id: `je-${id}`,
        ts: entryTs,
        refType: 'sales_invoice',
        refId: id,
        lines: [
          { id: `${id}-ar`, accountId: 'acc-ar', debit: total },
          { id: `${id}-rev`, accountId: 'acc-rev', credit: total },
        ],
      })
    }

    it('buckets open invoices at the exact day boundaries', async () => {
      await invoice('due-now', '100', T0)
      await invoice('late-1s', '200', T0 - 1)
      await invoice('late-30d', '300', T0 - 30 * DAY)
      await invoice('late-30d1s', '400', T0 - 30 * DAY - 1)
      await invoice('late-60d', '500', T0 - 60 * DAY)
      await invoice('late-60d1s', '600', T0 - 60 * DAY - 1)
      await invoice('late-90d', '700', T0 - 90 * DAY)
      await invoice('late-90d1s', '800', T0 - 90 * DAY - 1)
      await invoice('future', '50', T0 + 10 * DAY)
      const res = await call('getARAgings', { asOf: T0 })
      expect(res).toEqual({
        ok: true,
        aging: {
          asOf: T0,
          baseCurrency: 'IDR',
          buckets: {
            current: '150.0000',
            b0_30: '500.0000',
            b31_60: '900.0000',
            b61_90: '1300.0000',
            b90Plus: '800.0000',
          },
          counts: { current: 2, b0_30: 2, b31_60: 2, b61_90: 2, b90Plus: 1 },
          total: '3650.0000',
        },
      })
      expect(Object.keys(res.aging as object)).toEqual([
        'asOf',
        'baseCurrency',
        'buckets',
        'counts',
        'total',
      ])
      expect(Object.keys((res.aging as { buckets: object }).buckets)).toEqual([
        'current',
        'b0_30',
        'b31_60',
        'b61_90',
        'b90Plus',
      ])
    })

    it('nets payments, payment voids, credit notes and invoice voids; skips settled, later and undated items', async () => {
      // Partly paid: 1000 - 400 = 600, 10 days late.
      await invoice('part', '1000', T0 - 10 * DAY)
      await insertPaymentReceived(backend, {
        id: 'pay-part',
        customerId: 'c1',
        invoiceId: 'part',
        amount: '400',
        paidAt: T0 - 5 * DAY,
      })
      await insertJournal(backend, {
        id: 'je-pay-part',
        ts: T0 - 5 * DAY,
        refType: 'payment_received',
        refId: 'pay-part',
        lines: [
          { id: 'pp-c', accountId: 'acc-cash', debit: '400' },
          { id: 'pp-a', accountId: 'acc-ar', credit: '400' },
        ],
      })
      // Fully paid, then the payment voided: open again (300), 40 days late.
      await invoice('reopen', '300', T0 - 40 * DAY)
      await insertPaymentReceived(backend, {
        id: 'pay-re',
        customerId: 'c1',
        invoiceId: 'reopen',
        amount: '300',
        paidAt: T0 - 5 * DAY,
        voidedAt: T0 - 2 * DAY,
      })
      await insertJournal(backend, {
        id: 'je-pay-re',
        ts: T0 - 5 * DAY,
        refType: 'payment_received',
        refId: 'pay-re',
        lines: [
          { id: 'pr-c', accountId: 'acc-cash', debit: '300' },
          { id: 'pr-a', accountId: 'acc-ar', credit: '300' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-pay-re-void',
        ts: T0 - 2 * DAY,
        refType: 'payment_received_void',
        refId: 'pay-re',
        lines: [
          { id: 'prv-c', accountId: 'acc-cash', credit: '300' },
          { id: 'prv-a', accountId: 'acc-ar', debit: '300' },
        ],
      })
      // Voided invoice: nets to zero.
      await invoice('voided', '700', T0 - 10 * DAY)
      await insertJournal(backend, {
        id: 'je-voided-void',
        ts: T0 - 3 * DAY,
        refType: 'sales_invoice_void',
        refId: 'voided',
        lines: [
          { id: 'vv-a', accountId: 'acc-ar', credit: '700' },
          { id: 'vv-r', accountId: 'acc-rev', debit: '700' },
        ],
      })
      // Posted after asOf: not yet on the books.
      await invoice('later', '900', T0 + 30 * DAY, T0 + DAY)
      // No due date: skipped.
      await invoice('nodue', '800', null)
      // Credit note against an invoice: 1000 - 250, current.
      await invoice('credited', '1000', T0 + 5 * DAY)
      await backend.exec(
        `INSERT INTO sales_credit_notes (id, document_number, customer_id, invoice_id, currency_code, fx_rate_locked,
           subtotal, tax_amount, total, status, issued_at_utc, posted_at_utc, created_at, updated_at)
         VALUES ('cn-1', 'CN-1', 'c1', 'credited', 'IDR', '1', '250', '0', '250', 'posted', ?, ?, ?, ?)`,
        [T0 - DAY, T0 - DAY, T0 - DAY, T0 - DAY]
      )
      await insertJournal(backend, {
        id: 'je-cn',
        ts: T0 - DAY,
        refType: 'sales_credit_note',
        refId: 'cn-1',
        lines: [
          { id: 'cn-r', accountId: 'acc-rev', debit: '250' },
          { id: 'cn-a', accountId: 'acc-ar', credit: '250' },
        ],
      })
      // Foreign-currency AR line converted with its locked rate: 2 x 15000.
      await insertInvoice(backend, {
        id: 'usd',
        customerId: 'c1',
        number: 'INV-usd',
        total: '2',
        currency: 'USD',
        rate: '15000',
        status: 'posted',
        postedAt: T0 - 100 * DAY,
        dueAt: T0 - 95 * DAY,
        createdAt: T0 - 100 * DAY,
      })
      await insertJournal(backend, {
        id: 'je-usd',
        ts: T0 - 100 * DAY,
        refType: 'sales_invoice',
        refId: 'usd',
        lines: [
          { id: 'u-a', accountId: 'acc-ar', debit: '2', currency: 'USD', rate: '15000' },
          { id: 'u-r', accountId: 'acc-rev', credit: '2', currency: 'USD', rate: '15000' },
        ],
      })
      // A deleted entry and a manual AR entry are ignored.
      await insertJournal(backend, {
        id: 'je-del',
        ts: T0 - DAY,
        refType: 'payment_received',
        refId: 'pay-part',
        deletedAt: T0,
        lines: [
          { id: 'del-c', accountId: 'acc-cash', debit: '600' },
          { id: 'del-a', accountId: 'acc-ar', credit: '600' },
        ],
      })
      await insertJournal(backend, {
        id: 'je-man',
        ts: T0 - DAY,
        refType: 'manual',
        refId: 'part',
        lines: [
          { id: 'man-c', accountId: 'acc-cash', debit: '600' },
          { id: 'man-a', accountId: 'acc-ar', credit: '600' },
        ],
      })

      expect(await call('getARAgings', { asOf: T0 })).toEqual({
        ok: true,
        aging: {
          asOf: T0,
          baseCurrency: 'IDR',
          buckets: {
            current: '750.0000',
            b0_30: '600.0000',
            b31_60: '300.0000',
            b61_90: '0.0000',
            b90Plus: '30000.0000',
          },
          counts: { current: 1, b0_30: 1, b31_60: 1, b61_90: 0, b90Plus: 1 },
          total: '31650.0000',
        },
      })
      // Before the payment void: 'reopen' is settled.
      const earlier = await call('getARAgings', { asOf: T0 - 3 * DAY })
      expect((earlier.aging as { counts: Record<string, number> }).counts).toEqual({
        current: 1,
        b0_30: 1,
        b31_60: 0,
        b61_90: 0,
        b90Plus: 1,
      })
    })

    it('returns zero buckets when there is no AR account', async () => {
      await backend.exec('DELETE FROM chart_of_accounts WHERE id = ?', ['acc-ar'])
      expect(await call('getARAgings', { asOf: T0 })).toEqual({
        ok: true,
        aging: {
          asOf: T0,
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
        },
      })
    })
  })

  describe('getAPAgings', () => {
    beforeEach(async () => {
      await insertAccount(backend, {
        id: 'acc-ap',
        code: '2100',
        name: 'Hutang Usaha',
        type: 'liability',
      })
      await insertAccount(backend, {
        id: 'acc-inv',
        code: '1300',
        name: 'Persediaan',
        type: 'asset',
      })
      await insertAccount(backend, { id: 'acc-cash', code: '1100', name: 'Kas', type: 'asset' })
      await insertSupplier(backend, { id: 's1', code: 'S1', name: 'Gamma', at: 0 })
    })

    async function bill(id: string, total: string, dueAt: number) {
      await insertBill(backend, {
        id,
        supplierId: 's1',
        number: `BILL-${id}`,
        total,
        status: 'posted',
        postedAt: T0 - 100 * DAY,
        dueAt,
        createdAt: T0 - 100 * DAY,
      })
      await insertJournal(backend, {
        id: `je-${id}`,
        ts: T0 - 100 * DAY,
        refType: 'vendor_bill',
        refId: id,
        lines: [
          { id: `${id}-inv`, accountId: 'acc-inv', debit: total },
          { id: `${id}-ap`, accountId: 'acc-ap', credit: total },
        ],
      })
    }

    it('buckets open bills (credit-normal) net of payments at the day boundaries', async () => {
      await bill('b-now', '100', T0 + 1)
      await bill('b-30', '200', T0 - 30 * DAY)
      await bill('b-31', '300', T0 - 30 * DAY - 1)
      await bill('b-61', '400', T0 - 61 * DAY)
      await bill('b-91', '500', T0 - 91 * DAY)
      await bill('b-paid', '600', T0 - 5 * DAY)
      await insertPaymentMade(backend, {
        id: 'pm-1',
        supplierId: 's1',
        billId: 'b-paid',
        amount: '600',
        paidAt: T0 - DAY,
      })
      await insertJournal(backend, {
        id: 'je-pm-1',
        ts: T0 - DAY,
        refType: 'payment_made',
        refId: 'pm-1',
        lines: [
          { id: 'pm1-ap', accountId: 'acc-ap', debit: '600' },
          { id: 'pm1-c', accountId: 'acc-cash', credit: '600' },
        ],
      })
      await insertPaymentMade(backend, {
        id: 'pm-2',
        supplierId: 's1',
        billId: 'b-91',
        amount: '125.5',
        paidAt: T0 - DAY,
      })
      await insertJournal(backend, {
        id: 'je-pm-2',
        ts: T0 - DAY,
        refType: 'payment_made',
        refId: 'pm-2',
        lines: [
          { id: 'pm2-ap', accountId: 'acc-ap', debit: '125.5' },
          { id: 'pm2-c', accountId: 'acc-cash', credit: '125.5' },
        ],
      })
      expect(await call('getAPAgings', { asOf: T0 })).toEqual({
        ok: true,
        aging: {
          asOf: T0,
          baseCurrency: 'IDR',
          buckets: {
            current: '100.0000',
            b0_30: '200.0000',
            b31_60: '300.0000',
            b61_90: '400.0000',
            b90Plus: '374.5000',
          },
          counts: { current: 1, b0_30: 1, b31_60: 1, b61_90: 1, b90Plus: 1 },
          total: '1374.5000',
        },
      })
    })

    it('with only an AP account the AR aging is empty', async () => {
      await bill('b-1', '100', T0 - DAY)
      expect(((await call('getARAgings', { asOf: T0 })).aging as { total: string }).total).toBe(
        '0.0000'
      )
      expect(((await call('getAPAgings', { asOf: T0 })).aging as { total: string }).total).toBe(
        '100.0000'
      )
    })
  })

  // ── Period lock ──────────────────────────────────────────────────────

  describe('closePeriod / getClosedPeriod', () => {
    it('starts open, closes with a settings row and an audit row, and reopens with null', async () => {
      expect(await call('getClosedPeriod', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: null,
      })
      expect(await call('closePeriod', { closedThroughDate: '2027-01-10' }, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: '2027-01-10',
      })
      expect(await call('getClosedPeriod', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: '2027-01-10',
      })
      expect(
        await backend.sql(
          "SELECT value, updated_at, updated_by_user_id FROM settings WHERE key = 'accounting.closed_through_date'"
        )
      ).toEqual([{ value: '2027-01-10', updated_at: T0, updated_by_user_id: rootId }])
      await backend.setNow(T0 + 60)
      expect(await call('closePeriod', { closedThroughDate: null }, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: null,
      })
      expect(await call('getClosedPeriod', {}, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: null,
      })
      expect(
        await backend.sql(
          "SELECT value, updated_at, updated_by_user_id FROM settings WHERE key = 'accounting.closed_through_date'"
        )
      ).toEqual([{ value: null, updated_at: T0 + 60, updated_by_user_id: rootId }])
      expect(await auditRows(backend, 'accounting_period')).toEqual([
        {
          actor: rootId,
          entityId: 'accounting.closed_through_date',
          action: 'update',
          before: { closedThroughDate: null },
          after: { closedThroughDate: '2027-01-10' },
          ts: T0,
        },
        {
          actor: rootId,
          entityId: 'accounting.closed_through_date',
          action: 'update',
          before: { closedThroughDate: '2027-01-10' },
          after: { closedThroughDate: null },
          ts: T0 + 60,
        },
      ])
    })

    it('refuses a date that does not exist, writing nothing', async () => {
      const before = await counts(backend)
      for (const date of ['2027-02-29', '2027-02-30', '2027-04-31', '2027-06-00']) {
        expect(await call('closePeriod', { closedThroughDate: date }, ADMIN_WINDOW)).toEqual({
          ok: false,
          code: 'ACCOUNTING_INVALID_INPUT',
          message: `invalid_date: ${date}`,
        })
      }
      expect(await counts(backend)).toEqual(before)
      expect(await call('closePeriod', { closedThroughDate: '2028-02-29' }, ADMIN_WINDOW)).toEqual({
        ok: true,
        closedThroughDate: '2028-02-29',
      })
    })

    it('blocks posting on or before the closed day (local cutoff) and allows the day after', async () => {
      await seedChart(backend)
      await call('closePeriod', { closedThroughDate: '2027-01-10' }, ADMIN_WINDOW)
      const cutoff = localMidnight('2027-01-11')
      const lines = [jl('acc-exp', '1', '0'), jl('acc-cash', '0', '1')]
      const before = await counts(backend)
      expect(await call('postJournalEntry', { tsUtc: cutoff - 1, memo: 'x', lines })).toEqual({
        ok: false,
        code: 'ACCOUNTING_PERIOD_CLOSED',
        message: `period_closed: ${new Date((cutoff - 1) * 1000).toISOString()} is on/before closed date 2027-01-10`,
      })
      expect(await call('postJournalEntry', { tsUtc: 0, memo: 'x', lines })).toEqual({
        ok: false,
        code: 'ACCOUNTING_PERIOD_CLOSED',
        message: 'period_closed: 1970-01-01T00:00:00.000Z is on/before closed date 2027-01-10',
      })
      expect(await counts(backend)).toEqual(before)
      const ok = await call('postJournalEntry', { tsUtc: cutoff, memo: 'x', lines })
      expect(ok.ok).toBe(true)
      await call('closePeriod', { closedThroughDate: null }, ADMIN_WINDOW)
      expect((await call('postJournalEntry', { tsUtc: cutoff - 1, memo: 'x', lines })).ok).toBe(
        true
      )
    })

    it('an edit is refused when the old or the new date is closed', async () => {
      await seedChart(backend)
      const lines = [jl('acc-exp', '1', '0'), jl('acc-cash', '0', '1')]
      const old = await postOk({ tsUtc: T0 - 20 * DAY, memo: 'old', lines })
      const fresh = await postOk({ tsUtc: T0 - 2 * DAY, memo: 'fresh', lines })
      await call('closePeriod', { closedThroughDate: '2027-01-05' }, ADMIN_WINDOW)
      const before = await counts(backend)
      expect(
        await call('updateJournalEntry', { id: old.id, memo: 'move', tsUtc: T0 - 2 * DAY, lines })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_PERIOD_CLOSED',
        message: `period_closed: ${new Date((T0 - 20 * DAY) * 1000).toISOString()} is on/before closed date 2027-01-05`,
      })
      expect(
        await call('updateJournalEntry', {
          id: fresh.id,
          memo: 'move',
          tsUtc: T0 - 20 * DAY,
          lines,
        })
      ).toEqual({
        ok: false,
        code: 'ACCOUNTING_PERIOD_CLOSED',
        message: `period_closed: ${new Date((T0 - 20 * DAY) * 1000).toISOString()} is on/before closed date 2027-01-05`,
      })
      expect(await counts(backend)).toEqual(before)
      expect((await call('updateJournalEntry', { id: fresh.id, memo: 'ok', lines })).ok).toBe(true)
    })
  })

  // ── Guard ────────────────────────────────────────────────────────────

  describe('access', () => {
    it('every channel refuses a window with no session', async () => {
      const payloads: Record<string, unknown> = {
        listAccounts: {},
        createAccount: { code: '1', name: 'x', type: 'asset' },
        updateAccount: { id: 'x' },
        deactivateAccount: { id: 'x' },
        postJournalEntry: { tsUtc: T0, memo: 'x', lines: [jl('a', '1', '0'), jl('b', '0', '1')] },
        updateJournalEntry: { id: 'x', memo: 'x', lines: [jl('a', '1', '0'), jl('b', '0', '1')] },
        listJournalEntries: {},
        getJournalEntry: { id: 'x' },
        getAccountBalance: { accountId: 'x', asOf: T0 },
        getARAgings: { asOf: T0 },
        getAPAgings: { asOf: T0 },
        getTrialBalance: {},
        closePeriod: { closedThroughDate: null },
        getClosedPeriod: {},
      }
      for (const [channel, payload] of Object.entries(payloads)) {
        const res = await call(channel, payload, UNKNOWN_WINDOW)
        expect({ channel, ok: res.ok, code: res.code }).toEqual({
          channel,
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
    })

    it('staff may not close the period or even read it', async () => {
      const close = await call('closePeriod', { closedThroughDate: '2027-01-10' })
      expect({ ok: close.ok, code: close.code }).toEqual({ ok: false, code: 'FORBIDDEN' })
      const read = await call('getClosedPeriod', {})
      expect({ ok: read.ok, code: read.code }).toEqual({ ok: false, code: 'FORBIDDEN' })
      expect(
        await backend.sql("SELECT key FROM settings WHERE key = 'accounting.closed_through_date'")
      ).toEqual([])
    })

    it('every channel passes the guard', async () => {
      await insertAccount(backend, { id: 'acc-cash', code: '1100', name: 'Kas', type: 'asset' })
      const list = await call('listAccounts', {})
      expect(list.ok).toBe(true)
      expect((list.accounts as unknown[]).length).toBe(1)
      for (const [channel, payload, sender] of [
        ['createAccount', { code: '2', name: 'x', type: 'asset' }, STAFF_WINDOW],
        [
          'postJournalEntry',
          { tsUtc: T0, memo: 'x', lines: [jl('a', '1', '0'), jl('b', '0', '1')] },
          STAFF_WINDOW,
        ],
        ['getTrialBalance', {}, STAFF_WINDOW],
        ['getARAgings', { asOf: T0 }, STAFF_WINDOW],
        ['closePeriod', { closedThroughDate: null }, ADMIN_WINDOW],
        ['getClosedPeriod', {}, ADMIN_WINDOW],
      ] as const) {
        const res = await call(channel, payload, sender)
        expect(['FORBIDDEN', 'UNAUTHENTICATED'], channel).not.toContain(res.code)
      }
      // createAccount went through; the journal named unknown accounts.
      expect(await counts(backend)).toMatchObject({ accounts: 2, entries: 0 })
    })
  })
})
