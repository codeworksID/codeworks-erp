/**
 * Parity — cash & bank accounts (cashAccounts:*) and bank reconciliation
 * (bank:*).
 *
 * Runs against the Rust core.
 *
 * Covered:
 *   - cashAccounts:list registers 1100 Kas / 1110 Bank on read, the ledger
 *     balance is a REAL sum of debit − credit with no FX, inactive rows only
 *     on request, a deactivated 1100 makes every read fail;
 *   - cashAccounts:create: next free 11xx code (1101..1199), text cleanup,
 *     both audit rows, all-codes-taken conflict rolls back;
 *   - cashAccounts:update: merge rules, balance guard, audit before/after,
 *     deactivating a system account commits yet answers ACCOUNT_INVALID;
 *   - importStatement: 4-dp half-up amounts, duplicate skipping (also inside
 *     one batch), atomic failure, audit;
 *   - listStatement / listBookLines (void rules), autoMatch (window, closest
 *     gap, ties, greedy order), match / unmatch error order,
 *     recordFromStatement (both directions, period lock, account checks),
 *     deleteStatementLine, summary;
 *   - request validation and the IPC guard (auth, role).
 *
 * Statement dates sit at 12:00 UTC so the period-lock cases hold in every
 * zone from UTC-8 to UTC+14.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ADMIN_WINDOW,
  DAY,
  insertAccount,
  invokeOutcome,
  STAFF_WINDOW,
  signInBoth,
} from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'

const NANOID = /^[A-Za-z0-9_-]{21}$/
/** 2027-01-05T12:00:00Z. */
const D = T0 - 10 * DAY + 4 * 3600
/** Last second of the local day of T0: what "today" means for a balance. */
const TODAY_END = Math.floor(new Date(T0 * 1000).setHours(24, 0, 0, 0) / 1000) - 1
const GUEST_WINDOW = 3
const REV = 'acc-rev'
const EXP = 'acc-exp'

const BANK_CHANNELS = [
  'bank:importStatement',
  'bank:listStatement',
  'bank:listBookLines',
  'bank:autoMatch',
  'bank:match',
  'bank:unmatch',
  'bank:recordFromStatement',
  'bank:deleteStatementLine',
  'bank:summary',
] as const

function guard(res: Envelope): { ok: unknown; code: unknown } {
  return { ok: res.ok, code: res.code }
}

describe.each(BACKENDS)('bank ($name backend)', (backend) => {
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

  // ── helpers ──────────────────────────────────────────────────────────────

  function call(channel: string, payload: unknown, sender: number = ADMIN_WINDOW) {
    return backend.invoke(channel, payload, sender)
  }

  async function idOf(code: string): Promise<string> {
    const rows = await backend.sql<{ id: string }>(
      'SELECT id FROM chart_of_accounts WHERE code = ?',
      [code]
    )
    const id = rows[0]?.id
    if (!id) throw new Error(`no account ${code}`)
    return id
  }

  /** Registers Kas / Bank (via list) and adds a revenue and an expense account. */
  async function setup(): Promise<{ kas: string; bank: string }> {
    const res = await call('cashAccounts:list', {})
    expect(res.ok).toBe(true)
    await insertAccount(backend, { id: REV, code: '4100', name: 'Pendapatan', type: 'revenue' })
    await insertAccount(backend, { id: EXP, code: '6100', name: 'Biaya Bank', type: 'expense' })
    return { kas: await idOf('1100'), bank: await idOf('1110') }
  }

  /**
   * One two-line entry: `amount` (signed) on `accountId`, the opposite on
   * `counter`. The line on `accountId` is `<id>-a`, the counter line `<id>-b`.
   */
  async function entry(
    id: string,
    ts: number,
    accountId: string,
    amount: string,
    opts: {
      memo?: string
      refType?: string | null
      refId?: string | null
      deletedAt?: number | null
      counter?: string
      currency?: string
      rate?: string
    } = {}
  ): Promise<void> {
    await backend.exec(
      'INSERT INTO journal_entries (id, ts_utc, memo, ref_type, ref_id, deleted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        ts,
        opts.memo ?? `memo ${id}`,
        opts.refType ?? null,
        opts.refId ?? null,
        opts.deletedAt ?? null,
        ts,
      ]
    )
    const negative = amount.startsWith('-')
    const abs = negative ? amount.slice(1) : amount
    const lines: Array<[string, string, string, string]> = [
      [`${id}-a`, accountId, negative ? '0' : abs, negative ? abs : '0'],
      [`${id}-b`, opts.counter ?? REV, negative ? abs : '0', negative ? '0' : abs],
    ]
    for (const [lineId, acct, debit, credit] of lines) {
      await backend.exec(
        `INSERT INTO journal_entry_lines (id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [lineId, id, acct, debit, credit, opts.currency ?? 'IDR', opts.rate ?? '1', ts]
      )
    }
  }

  type Row = { date: number; description: string; reference?: string | null; amount: string }

  /** Imports rows and returns the new statement line ids in insertion order. */
  async function importRows(
    accountId: string,
    rows: Row[],
    sender: number = ADMIN_WINDOW
  ): Promise<string[]> {
    const res = await call('bank:importStatement', { accountId, rows }, sender)
    if (res.ok !== true) throw new Error(`import failed: ${JSON.stringify(res)}`)
    const ids = await backend.sql<{ id: string }>(
      'SELECT id FROM bank_statement_lines WHERE import_id = ? ORDER BY rowid',
      [res.importId]
    )
    return ids.map((r) => r.id)
  }

  async function matchedTo(statementLineId: string): Promise<string | null> {
    const rows = await backend.sql<{ j: string | null }>(
      'SELECT journal_line_id AS j FROM bank_statement_lines WHERE id = ?',
      [statementLineId]
    )
    return rows[0]?.j ?? null
  }

  async function auditRows(entity: string) {
    const rows = await backend.sql<{
      actor_user_id: string | null
      entity_id: string
      action: string
      before_json: string | null
      after_json: string | null
      ts_utc: number
    }>(
      'SELECT actor_user_id, entity_id, action, before_json, after_json, ts_utc FROM audit_log WHERE entity = ? ORDER BY rowid',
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

  async function auditCount(): Promise<number> {
    const rows = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')
    return rows[0]?.n ?? -1
  }

  async function count(table: string): Promise<number> {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    return rows[0]?.n ?? -1
  }

  async function expectInvalid(channel: string, payloads: unknown[], sender = ADMIN_WINDOW) {
    for (const p of payloads) {
      const res = await call(channel, p, sender)
      expect(guard(res), JSON.stringify(p).slice(0, 200)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
  }

  function cash(
    accountId: string,
    code: string,
    name: string,
    kind: 'cash' | 'bank',
    extra: Partial<{
      bankName: string | null
      accountNumber: string | null
      isActive: boolean
      balance: string
    }> = {}
  ) {
    return {
      accountId,
      code,
      name,
      kind,
      bankName: extra.bankName ?? null,
      accountNumber: extra.accountNumber ?? null,
      isActive: extra.isActive ?? true,
      balance: extra.balance ?? '0.0000',
    }
  }

  // ── cashAccounts:list ────────────────────────────────────────────────────

  describe('cashAccounts:list', () => {
    it('registers 1100 Kas and 1110 Bank on the first read, idempotently, with no audit', async () => {
      expect(await count('chart_of_accounts')).toBe(0)
      const before = await auditCount()
      const res = await call('cashAccounts:list', {}, STAFF_WINDOW)
      const kas = await idOf('1100')
      const bank = await idOf('1110')
      expect(kas).toMatch(NANOID)
      expect(bank).toMatch(NANOID)
      expect(res).toEqual({
        ok: true,
        asOf: TODAY_END,
        accounts: [cash(kas, '1100', 'Kas', 'cash'), cash(bank, '1110', 'Bank', 'bank')],
      })
      expect(
        await backend.sql(
          'SELECT code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at FROM chart_of_accounts ORDER BY code'
        )
      ).toEqual([
        {
          code: '1100',
          name: 'Kas',
          type: 'asset',
          parent_id: null,
          is_active: 1,
          created_by_user_id: null,
          created_at: T0,
          updated_at: T0,
        },
        {
          code: '1110',
          name: 'Bank',
          type: 'asset',
          parent_id: null,
          is_active: 1,
          created_by_user_id: null,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(
        await backend.sql(
          'SELECT account_id, kind, bank_name, account_number, created_at FROM cash_accounts ORDER BY kind'
        )
      ).toEqual([
        { account_id: bank, kind: 'bank', bank_name: null, account_number: null, created_at: T0 },
        { account_id: kas, kind: 'cash', bank_name: null, account_number: null, created_at: T0 },
      ])
      await backend.setNow(T0 + 500)
      expect(await call('cashAccounts:list', { includeInactive: true })).toEqual(res)
      expect(await count('cash_accounts')).toBe(2)
      expect(await count('chart_of_accounts')).toBe(2)
      expect(await auditCount()).toBe(before)
    })

    it('reuses an existing 1100 account with its own name', async () => {
      await insertAccount(backend, {
        id: 'own-kas',
        code: '1100',
        name: 'Kas Besar',
        type: 'asset',
      })
      const res = await call('cashAccounts:list', {})
      expect((res.accounts as Array<{ accountId: string; name: string }>)[0]).toEqual(
        cash('own-kas', '1100', 'Kas Besar', 'cash')
      )
    })

    it('balance is the REAL sum of debit − credit over live entries, any currency, voids included', async () => {
      const { kas, bank } = await setup()
      await entry('e1', D, bank, '1234.5678')
      await entry('e2', D + DAY, bank, '-0.1234')
      // A USD line counts at face value: no FX conversion.
      await entry('e3', D, bank, '10', { currency: 'USD', rate: '15000' })
      await entry('e4', D, bank, '999', { deletedAt: T0 })
      await entry('e5', D, bank, '500', { refType: 'payment_received', refId: 'p1' })
      await entry('e6', D, bank, '-500', { refType: 'payment_received_void', refId: 'p1' })
      await entry('e7', D, kas, '-2500.5')
      const res = await call('cashAccounts:list', {})
      expect(res).toEqual({
        ok: true,
        asOf: TODAY_END,
        accounts: [
          cash(kas, '1100', 'Kas', 'cash', { balance: '-2500.5000' }),
          cash(bank, '1110', 'Bank', 'bank', { balance: '1244.4444' }),
        ],
      })
    })

    it('lists inactive accounts only with includeInactive, ordered by code', async () => {
      const { kas, bank } = await setup()
      const created = await call('cashAccounts:create', { name: 'Kas Kecil', kind: 'cash' })
      const petty = (created.account as { accountId: string }).accountId
      expect((await call('cashAccounts:update', { accountId: petty, isActive: false })).ok).toBe(
        true
      )
      const active = [cash(kas, '1100', 'Kas', 'cash'), cash(bank, '1110', 'Bank', 'bank')]
      expect(await call('cashAccounts:list', {})).toEqual({
        ok: true,
        asOf: TODAY_END,
        accounts: active,
      })
      expect(await call('cashAccounts:list', { includeInactive: false })).toEqual({
        ok: true,
        asOf: TODAY_END,
        accounts: active,
      })
      expect(await call('cashAccounts:list', { includeInactive: true })).toEqual({
        ok: true,
        asOf: TODAY_END,
        accounts: [
          cash(kas, '1100', 'Kas', 'cash'),
          cash(petty, '1101', 'Kas Kecil', 'cash', { isActive: false }),
          cash(bank, '1110', 'Bank', 'bank'),
        ],
      })
    })

    it('fails with ACCOUNT_INVALID once 1100 is deactivated (and so does every bank read)', async () => {
      const { kas, bank } = await setup()
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '1100'")
      const err = { ok: false, code: 'ACCOUNT_INVALID', message: `account_inactive: ${kas}` }
      expect(await call('cashAccounts:list', {})).toEqual(err)
      expect(await call('cashAccounts:list', { includeInactive: true })).toEqual(err)
      expect(await call('bank:listStatement', { accountId: bank })).toEqual(err)
      expect(await call('bank:summary', { accountId: bank, asOf: T0 })).toEqual(err)
    })

    it('rejects a malformed request', async () => {
      await expectInvalid('cashAccounts:list', [
        { includeInactive: 'yes' },
        { includeInactive: 1 },
        null,
      ])
    })
  })

  // ── cashAccounts:create ──────────────────────────────────────────────────

  describe('cashAccounts:create', () => {
    it('creates the next 11xx asset account, registers it, and audits both rows', async () => {
      const res = await call('cashAccounts:create', { name: '  Kas Kecil  ', kind: 'cash' })
      const id = (res.account as { accountId: string }).accountId
      expect(id).toMatch(NANOID)
      const account = cash(id, '1101', 'Kas Kecil', 'cash')
      expect(res).toEqual({ ok: true, account })
      // The system accounts were registered on the way.
      expect(
        await backend.sql('SELECT code, created_by_user_id FROM chart_of_accounts ORDER BY code')
      ).toEqual([
        { code: '1100', created_by_user_id: null },
        { code: '1101', created_by_user_id: rootId },
        { code: '1110', created_by_user_id: null },
      ])
      expect(
        await backend.sql(
          'SELECT id, name, type, parent_id, is_active, created_at, updated_at FROM chart_of_accounts WHERE code = ?',
          ['1101']
        )
      ).toEqual([
        {
          id,
          name: 'Kas Kecil',
          type: 'asset',
          parent_id: null,
          is_active: 1,
          created_at: T0,
          updated_at: T0,
        },
      ])
      expect(
        await backend.sql(
          'SELECT kind, bank_name, account_number, created_at FROM cash_accounts WHERE account_id = ?',
          [id]
        )
      ).toEqual([{ kind: 'cash', bank_name: null, account_number: null, created_at: T0 }])
      expect(await auditRows('account')).toEqual([
        {
          actor: rootId,
          entityId: id,
          action: 'create',
          before: null,
          after: {
            id,
            code: '1101',
            name: 'Kas Kecil',
            type: 'asset',
            parentId: null,
            isActive: true,
            createdAt: T0,
            updatedAt: T0,
          },
          ts: T0,
        },
      ])
      expect(await auditRows('cash_account')).toEqual([
        { actor: rootId, entityId: id, action: 'create', before: null, after: account, ts: T0 },
      ])
    })

    it('trims bank details and stores blanks as null', async () => {
      const a = await call('cashAccounts:create', {
        name: 'BCA Giro',
        kind: 'bank',
        bankName: '  BCA  ',
        accountNumber: '',
      })
      const b = await call('cashAccounts:create', {
        name: 'x'.repeat(120),
        kind: 'bank',
        bankName: null,
        accountNumber: ` ${'9'.repeat(58)} `,
      })
      const c = await call('cashAccounts:create', {
        name: 'Mandiri',
        kind: 'bank',
        bankName: '   ',
        accountNumber: null,
      })
      expect(a).toEqual({
        ok: true,
        account: cash((a.account as { accountId: string }).accountId, '1101', 'BCA Giro', 'bank', {
          bankName: 'BCA',
        }),
      })
      expect(b).toEqual({
        ok: true,
        account: cash(
          (b.account as { accountId: string }).accountId,
          '1102',
          'x'.repeat(120),
          'bank',
          {
            accountNumber: '9'.repeat(58),
          }
        ),
      })
      expect(c).toEqual({
        ok: true,
        account: cash((c.account as { accountId: string }).accountId, '1103', 'Mandiri', 'bank'),
      })
      expect(
        await backend.sql(
          "SELECT c.kind, c.bank_name, c.account_number FROM cash_accounts c JOIN chart_of_accounts a ON a.id = c.account_id WHERE a.code IN ('1101','1102','1103') ORDER BY a.code"
        )
      ).toEqual([
        { kind: 'bank', bank_name: 'BCA', account_number: null },
        { kind: 'bank', bank_name: null, account_number: '9'.repeat(58) },
        { kind: 'bank', bank_name: null, account_number: null },
      ])
    })

    it('skips every code already used by any account, 1110 included', async () => {
      for (const n of [1101, 1102, 1103, 1104, 1105, 1106, 1107, 1108, 1109]) {
        await insertAccount(backend, {
          id: `used-${n}`,
          code: String(n),
          name: `Used ${n}`,
          type: n % 2 === 0 ? 'liability' : 'asset',
        })
      }
      const first = await call('cashAccounts:create', { name: 'A', kind: 'cash' })
      const second = await call('cashAccounts:create', { name: 'B', kind: 'bank' })
      expect((first.account as { code: string }).code).toBe('1111')
      expect((second.account as { code: string }).code).toBe('1112')
    })

    it('answers BANK_CONFLICT when 1101..1199 are all taken and rolls everything back', async () => {
      const values: string[] = []
      for (let n = 1101; n <= 1199; n++) {
        if (n === 1110) continue
        values.push(`('u${n}', '${n}', 'Used ${n}', 'asset', 0, 0)`)
      }
      await backend.exec(
        `INSERT INTO chart_of_accounts (id, code, name, type, created_at, updated_at) VALUES ${values.join(', ')}`
      )
      const before = await auditCount()
      expect(await call('cashAccounts:create', { name: 'Full', kind: 'cash' })).toEqual({
        ok: false,
        code: 'BANK_CONFLICT',
        message: 'no_free_cash_account_code',
      })
      // ensureCashAccounts ran inside the rolled-back transaction.
      expect(await count('chart_of_accounts')).toBe(98)
      expect(await count('cash_accounts')).toBe(0)
      expect(await auditCount()).toBe(before)
    })

    it('rejects a blank name after trimming and writes nothing', async () => {
      const before = await auditCount()
      expect(await call('cashAccounts:create', { name: '   ', kind: 'bank' })).toEqual({
        ok: false,
        code: 'BANK_INVALID_INPUT',
        message: 'name_required',
      })
      expect(await count('chart_of_accounts')).toBe(0)
      expect(await count('cash_accounts')).toBe(0)
      expect(await auditCount()).toBe(before)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('cashAccounts:create', [
        { name: '', kind: 'cash' },
        { name: 'x'.repeat(121), kind: 'cash' },
        { name: 'A', kind: 'savings' },
        { name: 'A' },
        { kind: 'cash' },
        { name: 5, kind: 'cash' },
        { name: 'A', kind: 'bank', bankName: 'x'.repeat(121) },
        { name: 'A', kind: 'bank', accountNumber: '1'.repeat(61) },
        { name: 'A', kind: 'bank', accountNumber: 123 },
      ])
      expect(await count('cash_accounts')).toBe(0)
    })
  })

  // ── cashAccounts:update ──────────────────────────────────────────────────

  describe('cashAccounts:update', () => {
    it('answers BANK_NOT_FOUND for an unknown id or a non-cash ledger account', async () => {
      await setup()
      expect(await call('cashAccounts:update', { accountId: 'nope', name: 'X' })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: 'cash_account_not_found: nope',
      })
      expect(await call('cashAccounts:update', { accountId: REV, isActive: false })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: `cash_account_not_found: ${REV}`,
      })
    })

    it('merges the given fields, trims text, toggles isActive and audits before/after', async () => {
      const created = await call('cashAccounts:create', {
        name: 'BCA',
        kind: 'bank',
        bankName: 'BCA',
        accountNumber: '123',
      })
      const id = (created.account as { accountId: string }).accountId
      await backend.setNow(T0 + 60)
      const off = await call('cashAccounts:update', {
        accountId: id,
        name: '  BCA Giro ',
        accountNumber: null,
        isActive: false,
      })
      const offAccount = cash(id, '1101', 'BCA Giro', 'bank', { bankName: 'BCA', isActive: false })
      expect(off).toEqual({ ok: true, account: offAccount })
      expect(
        await backend.sql(
          'SELECT name, is_active, created_at, updated_at FROM chart_of_accounts WHERE id = ?',
          [id]
        )
      ).toEqual([{ name: 'BCA Giro', is_active: 0, created_at: T0, updated_at: T0 + 60 }])

      const on = await call('cashAccounts:update', { accountId: id, isActive: true })
      const onAccount = { ...offAccount, isActive: true }
      expect(on).toEqual({ ok: true, account: onAccount })

      const blank = await call('cashAccounts:update', {
        accountId: id,
        bankName: '   ',
        accountNumber: ' 0099 ',
      })
      const blankAccount = { ...onAccount, bankName: null, accountNumber: '0099' }
      expect(blank).toEqual({ ok: true, account: blankAccount })

      const audits = (await auditRows('cash_account')).filter((a) => a.action === 'update')
      const createdAccount = cash(id, '1101', 'BCA', 'bank', {
        bankName: 'BCA',
        accountNumber: '123',
      })
      expect(audits).toEqual([
        {
          actor: rootId,
          entityId: id,
          action: 'update',
          before: createdAccount,
          after: offAccount,
          ts: T0 + 60,
        },
        {
          actor: rootId,
          entityId: id,
          action: 'update',
          before: offAccount,
          after: onAccount,
          ts: T0 + 60,
        },
        {
          actor: rootId,
          entityId: id,
          action: 'update',
          before: onAccount,
          after: blankAccount,
          ts: T0 + 60,
        },
      ])
      // The ledger account itself gets no audit row of its own on update.
      expect((await auditRows('account')).map((a) => a.action)).toEqual(['create'])
    })

    it('an empty update rewrites nothing visible but still audits', async () => {
      const { bank } = await setup()
      const res = await call('cashAccounts:update', { accountId: bank })
      expect(res).toEqual({ ok: true, account: cash(bank, '1110', 'Bank', 'bank') })
      expect(await auditRows('cash_account')).toEqual([
        {
          actor: rootId,
          entityId: bank,
          action: 'update',
          before: cash(bank, '1110', 'Bank', 'bank'),
          after: cash(bank, '1110', 'Bank', 'bank'),
          ts: T0,
        },
      ])
    })

    it('rejects a blank name and changes nothing', async () => {
      const { bank } = await setup()
      const before = await auditCount()
      expect(
        await call('cashAccounts:update', { accountId: bank, name: '  ', isActive: false })
      ).toEqual({ ok: false, code: 'BANK_INVALID_INPUT', message: 'name_required' })
      expect(
        await backend.sql('SELECT name, is_active FROM chart_of_accounts WHERE id = ?', [bank])
      ).toEqual([{ name: 'Bank', is_active: 1 }])
      expect(await auditCount()).toBe(before)
    })

    it('refuses to deactivate an account holding money, but allows other edits', async () => {
      await setup()
      const created = await call('cashAccounts:create', { name: 'Kas Toko', kind: 'cash' })
      const id = (created.account as { accountId: string }).accountId
      await entry('e1', D, id, '0.0001')
      expect(await call('cashAccounts:update', { accountId: id, isActive: false })).toEqual({
        ok: false,
        code: 'BANK_CONFLICT',
        message: 'cash_account_has_balance',
      })
      const renamed = await call('cashAccounts:update', { accountId: id, name: 'Kas Toko 2' })
      expect(renamed).toEqual({
        ok: true,
        account: cash(id, '1101', 'Kas Toko 2', 'cash', { balance: '0.0001' }),
      })
      // Once the balance nets to zero it may be deactivated.
      await entry('e2', D, id, '-0.0001')
      const off = await call('cashAccounts:update', { accountId: id, isActive: false })
      expect(off).toEqual({
        ok: true,
        account: cash(id, '1101', 'Kas Toko 2', 'cash', { isActive: false }),
      })
    })

    it('deactivating 1110 commits but answers ACCOUNT_INVALID and writes no audit', async () => {
      const { bank } = await setup()
      const before = await auditCount()
      expect(
        await call('cashAccounts:update', { accountId: bank, name: 'Bank Lama', isActive: false })
      ).toEqual({ ok: false, code: 'ACCOUNT_INVALID', message: `account_inactive: ${bank}` })
      expect(
        await backend.sql('SELECT name, is_active FROM chart_of_accounts WHERE id = ?', [bank])
      ).toEqual([{ name: 'Bank Lama', is_active: 0 }])
      expect(await auditCount()).toBe(before)
      expect(await call('cashAccounts:list', {})).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: `account_inactive: ${bank}`,
      })
    })

    it('rejects malformed requests', async () => {
      const { bank } = await setup()
      await expectInvalid('cashAccounts:update', [
        { accountId: '' },
        { name: 'X' },
        { accountId: bank, name: '' },
        { accountId: bank, name: 'x'.repeat(121) },
        { accountId: bank, bankName: 'x'.repeat(121) },
        { accountId: bank, accountNumber: '1'.repeat(61) },
        { accountId: bank, isActive: 'no' },
        { accountId: bank, isActive: null },
      ])
    })
  })

  // ── bank:importStatement ─────────────────────────────────────────────────

  describe('bank:importStatement', () => {
    it('imports rows with cleaned text and 4-dp amounts, tagged with the import id, and audits', async () => {
      const { bank } = await setup()
      const res = await call(
        'bank:importStatement',
        {
          accountId: bank,
          rows: [
            { date: D + 2 * DAY, description: '', reference: '', amount: '00012' },
            {
              date: D,
              description: '  Setoran tunai ',
              reference: ' REF-1 ',
              amount: '1500000',
            },
            { date: D + DAY, description: 'Biaya admin', amount: '-6500.5' },
          ],
        },
        STAFF_WINDOW
      )
      const importId = res.importId as string
      expect(importId).toMatch(NANOID)
      expect(res).toEqual({ ok: true, importId, imported: 3, duplicates: 0 })
      const rows = await backend.sql<Record<string, unknown>>(
        'SELECT id, account_id, tx_date, description, reference, amount, journal_line_id, import_id, created_at FROM bank_statement_lines ORDER BY rowid'
      )
      for (const r of rows) expect(r.id).toMatch(NANOID)
      expect(rows.map(({ id: _id, ...rest }) => rest)).toEqual([
        {
          account_id: bank,
          tx_date: D + 2 * DAY,
          description: '',
          reference: null,
          amount: '12.0000',
          journal_line_id: null,
          import_id: importId,
          created_at: T0,
        },
        {
          account_id: bank,
          tx_date: D,
          description: 'Setoran tunai',
          reference: 'REF-1',
          amount: '1500000.0000',
          journal_line_id: null,
          import_id: importId,
          created_at: T0,
        },
        {
          account_id: bank,
          tx_date: D + DAY,
          description: 'Biaya admin',
          reference: null,
          amount: '-6500.5000',
          journal_line_id: null,
          import_id: importId,
          created_at: T0,
        },
      ])
      expect(await auditRows('bank_statement')).toEqual([
        {
          actor: staffId,
          entityId: importId,
          action: 'create',
          before: null,
          after: { accountId: bank, imported: 3, duplicates: 0 },
          ts: T0,
        },
      ])
    })

    it('rounds amounts half away from zero to 4 dp (a sub-unit amount becomes an unsigned zero)', async () => {
      const { bank } = await setup()
      const amounts = [
        '0.00005',
        '-0.00005',
        '1.23455',
        '-1.23454',
        '0.00004',
        '-0.00004',
        '-007.1',
      ]
      await importRows(
        bank,
        amounts.map((amount, i) => ({ date: D + i, description: `r${i}`, amount }))
      )
      const rows = await backend.sql<{ amount: string }>(
        'SELECT amount FROM bank_statement_lines ORDER BY tx_date'
      )
      expect(rows.map((r) => r.amount)).toEqual([
        '0.0001',
        '-0.0001',
        '1.2346',
        '-1.2345',
        '0.0000',
        '0.0000',
        '-7.1000',
      ])
    })

    it('skips rows already imported for the account, also inside one batch', async () => {
      const { kas, bank } = await setup()
      const first = await call('bank:importStatement', {
        accountId: bank,
        rows: [
          { date: D, description: 'A', amount: '100' },
          { date: D, description: 'B', reference: 'R1', amount: '-5' },
        ],
      })
      expect(first).toMatchObject({ ok: true, imported: 2, duplicates: 0 })
      const second = await call('bank:importStatement', {
        accountId: bank,
        rows: [
          { date: D, description: ' A ', reference: '', amount: '100.00' },
          { date: D, description: 'B', reference: ' R1', amount: '-5.0000' },
          { date: D, description: 'B', reference: 'R2', amount: '-5' },
          { date: D, description: 'B', reference: 'R2', amount: '-5' },
          { date: D + DAY, description: 'A', amount: '100' },
          { date: D, description: 'a', amount: '100' },
        ],
      })
      const secondId = second.importId as string
      expect(second).toEqual({ ok: true, importId: secondId, imported: 3, duplicates: 3 })
      // Another account is a separate statement.
      const other = await call('bank:importStatement', {
        accountId: kas,
        rows: [{ date: D, description: 'A', amount: '100' }],
      })
      expect(other).toMatchObject({ ok: true, imported: 1, duplicates: 0 })
      // A batch of nothing but duplicates is still audited.
      const none = await call('bank:importStatement', {
        accountId: bank,
        rows: [{ date: D, description: 'A', amount: '100' }],
      })
      expect(none).toEqual({ ok: true, importId: none.importId, imported: 0, duplicates: 1 })
      expect(none.importId).toMatch(NANOID)
      expect(
        await backend.sql<{ n: number }>(
          'SELECT COUNT(*) AS n FROM bank_statement_lines WHERE import_id = ?',
          [none.importId]
        )
      ).toEqual([{ n: 0 }])
      expect((await auditRows('bank_statement')).map((a) => [a.entityId, a.after])).toEqual([
        [first.importId, { accountId: bank, imported: 2, duplicates: 0 }],
        [secondId, { accountId: bank, imported: 3, duplicates: 3 }],
        [other.importId, { accountId: kas, imported: 1, duplicates: 0 }],
        [none.importId, { accountId: bank, imported: 0, duplicates: 1 }],
      ])
      expect(await count('bank_statement_lines')).toBe(6)
    })

    it('rejects a zero amount and imports nothing from that batch', async () => {
      const { bank } = await setup()
      const before = await auditCount()
      for (const amount of ['0', '-0.0000', '000']) {
        expect(
          await call('bank:importStatement', {
            accountId: bank,
            rows: [
              { date: D, description: 'ok', amount: '10' },
              { date: D, description: 'zero', amount },
            ],
          })
        ).toEqual({ ok: false, code: 'BANK_INVALID_INPUT', message: `invalid_amount: ${amount}` })
      }
      expect(await count('bank_statement_lines')).toBe(0)
      expect(await auditCount()).toBe(before)
    })

    it('answers BANK_NOT_FOUND for an unknown or non-cash account, but imports into an inactive one', async () => {
      await setup()
      const rows = [{ date: D, description: 'x', amount: '1' }]
      expect(await call('bank:importStatement', { accountId: 'ghost', rows })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: 'cash_account_not_found: ghost',
      })
      expect(await call('bank:importStatement', { accountId: REV, rows })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: `cash_account_not_found: ${REV}`,
      })
      const created = await call('cashAccounts:create', { name: 'Lama', kind: 'bank' })
      const id = (created.account as { accountId: string }).accountId
      await call('cashAccounts:update', { accountId: id, isActive: false })
      expect(await call('bank:importStatement', { accountId: id, rows })).toMatchObject({
        ok: true,
        imported: 1,
        duplicates: 0,
      })
    })

    it('accepts 5000 rows and the longest texts', async () => {
      const { bank } = await setup()
      const rows: Row[] = []
      for (let i = 0; i < 5000; i++) rows.push({ date: D + i, description: `r${i}`, amount: '1' })
      rows[0] = { date: D, description: 'd'.repeat(300), reference: 'r'.repeat(120), amount: '1' }
      const res = await call('bank:importStatement', { accountId: bank, rows })
      expect(res).toMatchObject({ ok: true, imported: 5000, duplicates: 0 })
      expect(
        await backend.sql(
          'SELECT length(description) AS d, length(reference) AS r FROM bank_statement_lines WHERE tx_date = ?',
          [D]
        )
      ).toEqual([{ d: 300, r: 120 }])
    })

    it('rejects malformed requests', async () => {
      const { bank } = await setup()
      const row = { date: D, description: 'x', amount: '1' }
      const many = Array.from({ length: 5001 }, (_, i) => ({ ...row, date: D + i }))
      await expectInvalid('bank:importStatement', [
        { accountId: bank, rows: [] },
        { accountId: bank, rows: many },
        { accountId: '', rows: [row] },
        { rows: [row] },
        { accountId: bank, rows: [{ ...row, date: -1 }] },
        { accountId: bank, rows: [{ ...row, date: 1.5 }] },
        { accountId: bank, rows: [{ ...row, date: String(D) }] },
        { accountId: bank, rows: [{ ...row, description: 'x'.repeat(301) }] },
        { accountId: bank, rows: [{ ...row, description: undefined }] },
        { accountId: bank, rows: [{ ...row, reference: 'x'.repeat(121) }] },
        ...['1e5', ' 1', '1.', '.5', '+1', '1,5', '', 'abc', '--1'].map((amount) => ({
          accountId: bank,
          rows: [{ ...row, amount }],
        })),
        { accountId: bank, rows: [{ ...row, amount: 1 }] },
      ])
      expect(await count('bank_statement_lines')).toBe(0)
    })
  })

  // ── bank:listStatement ───────────────────────────────────────────────────

  describe('bank:listStatement', () => {
    it('lists the account rows by date then import order, with an inclusive range', async () => {
      const { kas, bank } = await setup()
      const [s1, s2, s3, s4] = await importRows(bank, [
        { date: D + 2 * DAY, description: 'third', amount: '3' },
        { date: D, description: 'first', reference: 'R', amount: '1' },
        { date: D, description: 'first-b', amount: '-1.5' },
        { date: D + DAY, description: 'second', amount: '2' },
      ])
      await importRows(kas, [{ date: D, description: 'kas', amount: '9' }])
      const line = (
        id: string | undefined,
        txDate: number,
        description: string,
        amount: string,
        reference: string | null = null
      ) => ({
        id,
        accountId: bank,
        txDate,
        description,
        reference,
        amount,
        journalLineId: null,
        matchedMemo: null,
        matchedDate: null,
      })
      const all = [
        line(s2, D, 'first', '1.0000', 'R'),
        line(s3, D, 'first-b', '-1.5000'),
        line(s4, D + DAY, 'second', '2.0000'),
        line(s1, D + 2 * DAY, 'third', '3.0000'),
      ]
      expect(await call('bank:listStatement', { accountId: bank }, STAFF_WINDOW)).toEqual({
        ok: true,
        lines: all,
      })
      expect(
        await call('bank:listStatement', { accountId: bank, from: D + DAY, to: D + 2 * DAY })
      ).toEqual({ ok: true, lines: all.slice(2) })
      expect(await call('bank:listStatement', { accountId: bank, to: D })).toEqual({
        ok: true,
        lines: all.slice(0, 2),
      })
      expect(await call('bank:listStatement', { accountId: bank, from: D + 1 })).toEqual({
        ok: true,
        lines: all.slice(2),
      })
      expect(await call('bank:listStatement', { accountId: bank, from: D + 1, to: D })).toEqual({
        ok: true,
        lines: [],
      })
    })

    it('shows the matched entry memo and date, even after that entry is deleted', async () => {
      const { bank } = await setup()
      await entry('e1', D - 3600, bank, '250', { memo: 'Setoran pelanggan' })
      const [s1, s2] = await importRows(bank, [
        { date: D, description: 'in', amount: '250' },
        { date: D, description: 'other', amount: '7' },
      ])
      expect(await call('bank:match', { statementLineId: s1, journalLineId: 'e1-a' })).toEqual({
        ok: true,
      })
      const matched = {
        id: s1,
        accountId: bank,
        txDate: D,
        description: 'in',
        reference: null,
        amount: '250.0000',
        journalLineId: 'e1-a',
        matchedMemo: 'Setoran pelanggan',
        matchedDate: D - 3600,
      }
      const unmatched = {
        id: s2,
        accountId: bank,
        txDate: D,
        description: 'other',
        reference: null,
        amount: '7.0000',
        journalLineId: null,
        matchedMemo: null,
        matchedDate: null,
      }
      expect(await call('bank:listStatement', { accountId: bank })).toEqual({
        ok: true,
        lines: [matched, unmatched],
      })
      await backend.exec('UPDATE journal_entries SET deleted_at = ? WHERE id = ?', [T0, 'e1'])
      expect(await call('bank:listStatement', { accountId: bank })).toEqual({
        ok: true,
        lines: [matched, unmatched],
      })
    })

    it('answers BANK_NOT_FOUND for an unknown account and rejects malformed requests', async () => {
      const { bank } = await setup()
      expect(await call('bank:listStatement', { accountId: 'ghost' })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: 'cash_account_not_found: ghost',
      })
      await expectInvalid('bank:listStatement', [
        { accountId: '' },
        {},
        { accountId: bank, from: -1 },
        { accountId: bank, to: 1.5 },
        { accountId: bank, from: '0' },
      ])
    })
  })

  // ── bank:listBookLines ───────────────────────────────────────────────────

  describe('bank:listBookLines', () => {
    it('lists live lines on the account by date then line order, signed debit − credit', async () => {
      const { kas, bank } = await setup()
      await entry('e1', D, bank, '100000', {
        memo: 'Penjualan',
        refType: 'sales_invoice',
        refId: 'inv-1',
      })
      await entry('e2', D - DAY, bank, '-2500.5', { memo: 'Manual', counter: EXP })
      await entry('e3', D - DAY, bank, '77', { deletedAt: T0 })
      await entry('e4', D, kas, '5')
      // One entry with two lines on the bank account (both listed, line order).
      await backend.exec(
        'INSERT INTO journal_entries (id, ts_utc, memo, ref_type, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ['e5', D + DAY, 'Pindah', null, null, D]
      )
      for (const [id, debit, credit] of [
        ['e5-x', '10', '0'],
        ['e5-y', '0', '4.25'],
      ]) {
        await backend.exec(
          `INSERT INTO journal_entry_lines (id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked, created_at)
           VALUES (?, 'e5', ?, ?, ?, 'IDR', '1', ?)`,
          [id, bank, debit, credit, D]
        )
      }
      await backend.exec(
        `INSERT INTO journal_entry_lines (id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked, created_at)
         VALUES ('e5-z', 'e5', ?, '0', '5.75', 'IDR', '1', ?)`,
        [REV, D]
      )
      const book = (
        lineId: string,
        entryId: string,
        tsUtc: number,
        memo: string,
        amount: string,
        refType: string | null = null,
        refId: string | null = null
      ) => ({
        journalLineId: lineId,
        journalEntryId: entryId,
        tsUtc,
        memo,
        refType,
        refId,
        amount,
        statementLineId: null,
      })
      const all = [
        book('e2-a', 'e2', D - DAY, 'Manual', '-2500.5000'),
        book('e1-a', 'e1', D, 'Penjualan', '100000.0000', 'sales_invoice', 'inv-1'),
        book('e5-x', 'e5', D + DAY, 'Pindah', '10.0000'),
        book('e5-y', 'e5', D + DAY, 'Pindah', '-4.2500'),
      ]
      expect(await call('bank:listBookLines', { accountId: bank }, STAFF_WINDOW)).toEqual({
        ok: true,
        lines: all,
      })
      expect(await call('bank:listBookLines', { accountId: bank, from: D, to: D })).toEqual({
        ok: true,
        lines: all.slice(1, 2),
      })
      expect(await call('bank:listBookLines', { accountId: bank, from: D + 1 })).toEqual({
        ok: true,
        lines: all.slice(2),
      })
      expect(await call('bank:listBookLines', { accountId: bank, to: D - 1 })).toEqual({
        ok: true,
        lines: all.slice(0, 1),
      })
    })

    it('leaves out *_void entries and every entry with a live void of the same ref', async () => {
      const { kas, bank } = await setup()
      // Voided pair: both out.
      await entry('p1', D, bank, '500', { refType: 'payment_received', refId: 'p1' })
      await entry('p1v', D + 1, bank, '-500', { refType: 'payment_received_void', refId: 'p1' })
      // Void entry deleted: the original is back, the void stays out.
      await entry('p2', D, bank, '600', { refType: 'payment_received', refId: 'p2' })
      await entry('p2v', D + 1, bank, '-600', {
        refType: 'payment_received_void',
        refId: 'p2',
        deletedAt: T0,
      })
      // LIKE is case-insensitive.
      await entry('p3', D, bank, '700', { refType: 'manual_VOID', refId: 'p3' })
      // No underscore before "void", or not at the end: kept.
      await entry('p4', D, bank, '800', { refType: 'xvoid', refId: 'p4' })
      await entry('p5', D, bank, '900', { refType: 'a_void_b', refId: 'p5' })
      // Void of a different ref id: kept.
      await entry('p6', D, bank, '1000', { refType: 'sales_invoice', refId: 's6' })
      await entry('p6v', D, REV, '-1000', {
        refType: 'sales_invoice_void',
        refId: 's7',
        counter: EXP,
      })
      // A live void on another account still hides the original here.
      await entry('p7', D, bank, '1100', { refType: 'custom', refId: 'c1' })
      await entry('p7v', D, kas, '-1100', { refType: 'custom_void', refId: 'c1' })
      // Null ref ids never pair up.
      await entry('p8', D, bank, '1200', { refType: 'adj', refId: null })
      await entry('p8v', D, kas, '-1200', { refType: 'adj_void', refId: null })
      // Case matters for the pairing (= is case-sensitive).
      await entry('p9', D, bank, '1300', { refType: 'Fee', refId: 'f1' })
      await entry('p9v', D, kas, '-1300', { refType: 'fee_void', refId: 'f1' })
      const res = await call('bank:listBookLines', { accountId: bank })
      expect(res.ok).toBe(true)
      expect((res.lines as Array<{ journalLineId: string }>).map((l) => l.journalLineId)).toEqual([
        'p2-a',
        'p4-a',
        'p5-a',
        'p6-a',
        'p8-a',
        'p9-a',
      ])
    })

    it('reports the statement line a book line is matched with', async () => {
      const { bank } = await setup()
      await entry('e1', D, bank, '42')
      const [s1] = await importRows(bank, [{ date: D, description: 'x', amount: '42' }])
      await call('bank:match', { statementLineId: s1, journalLineId: 'e1-a' })
      const res = await call('bank:listBookLines', { accountId: bank })
      expect(res).toEqual({
        ok: true,
        lines: [
          {
            journalLineId: 'e1-a',
            journalEntryId: 'e1',
            tsUtc: D,
            memo: 'memo e1',
            refType: null,
            refId: null,
            amount: '42.0000',
            statementLineId: s1,
          },
        ],
      })
    })

    it('answers BANK_NOT_FOUND for an unknown account and rejects malformed requests', async () => {
      const { bank } = await setup()
      expect(await call('bank:listBookLines', { accountId: EXP })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: `cash_account_not_found: ${EXP}`,
      })
      await expectInvalid('bank:listBookLines', [
        { accountId: '' },
        { accountId: bank, from: -5 },
        { accountId: bank, to: 'x' },
      ])
    })
  })

  // ── bank:autoMatch ───────────────────────────────────────────────────────

  describe('bank:autoMatch', () => {
    it('matches by exact amount within ±5 days, closest first, skipping ties', async () => {
      const { bank } = await setup()
      const W = 5 * DAY
      await entry('b1', D + W, bank, '100') // exactly at the window edge
      await entry('b2', D + W + DAY, bank, '200') // one day outside
      await entry('b3a', D - DAY, bank, '300') // tie …
      await entry('b3b', D + DAY, bank, '300') // … equally close
      await entry('b4a', D + 2 * DAY, bank, '400')
      await entry('b4b', D - DAY, bank, '400') // closest
      await entry('b5', D, bank, '50') // opposite sign
      await entry('b6', D + 3 * DAY, bank, '500')
      await entry('b8', D - W, bank, '-800.5')
      const [s1, s2, s3, s4, s5, s6, s7, s8] = await importRows(bank, [
        { date: D, description: 's1', amount: '100' },
        { date: D, description: 's2', amount: '200' },
        { date: D, description: 's3', amount: '300' },
        { date: D, description: 's4', amount: '400' },
        { date: D, description: 's5', amount: '-50' },
        { date: D, description: 's6', amount: '500' },
        // Same amount and the exact date of b6, but s6 is earlier and takes it.
        { date: D + 3 * DAY, description: 's7', amount: '500' },
        { date: D, description: 's8', amount: '-800.50' },
      ])
      const before = await auditCount()
      expect(await call('bank:autoMatch', { accountId: bank }, STAFF_WINDOW)).toEqual({
        ok: true,
        matched: 4,
      })
      const got: Array<string | null> = []
      for (const s of [s1, s2, s3, s4, s5, s6, s7, s8]) got.push(await matchedTo(s as string))
      expect(got).toEqual(['b1-a', null, null, 'b4b-a', null, 'b6-a', null, 'b8-a'])
      expect(await auditCount()).toBe(before)
      expect(await call('bank:autoMatch', { accountId: bank })).toEqual({ ok: true, matched: 0 })
    })

    it('a statement row earlier in date order is matched first', async () => {
      const { bank } = await setup()
      await entry('b1', D, bank, '10')
      // Imported first but dated later: s-late would be closer, yet s-early runs first.
      const [late, early] = await importRows(bank, [
        { date: D, description: 'late', amount: '10' },
        { date: D - 4 * DAY, description: 'early', amount: '10' },
      ])
      expect(await call('bank:autoMatch', { accountId: bank })).toEqual({ ok: true, matched: 1 })
      expect(await matchedTo(early as string)).toBe('b1-a')
      expect(await matchedTo(late as string)).toBe(null)
    })

    it('leaves matched rows, matched lines, voided and other-account lines alone', async () => {
      const { kas, bank } = await setup()
      await entry('m1', D, bank, '10')
      await entry('m2', D, bank, '10')
      await entry('v1', D, bank, '20', { refType: 'payment_made', refId: 'pm' })
      await entry('v1v', D + 1, bank, '-20', { refType: 'payment_made_void', refId: 'pm' })
      await entry('k1', D, kas, '30')
      await entry('d1', D, bank, '40', { deletedAt: T0 })
      const [a, b, c, d, e] = await importRows(bank, [
        { date: D, description: 'a', amount: '10' },
        { date: D, description: 'b', amount: '10' },
        { date: D, description: 'c', amount: '20' },
        { date: D, description: 'd', amount: '30' },
        { date: D, description: 'e', amount: '40' },
      ])
      await call('bank:match', { statementLineId: a, journalLineId: 'm1-a' })
      expect(await call('bank:autoMatch', { accountId: bank })).toEqual({ ok: true, matched: 1 })
      expect(await matchedTo(a as string)).toBe('m1-a')
      expect(await matchedTo(b as string)).toBe('m2-a')
      expect(await matchedTo(c as string)).toBe(null)
      expect(await matchedTo(d as string)).toBe(null)
      expect(await matchedTo(e as string)).toBe(null)
    })

    it('answers 0 for an empty account, BANK_NOT_FOUND for an unknown one, and validates', async () => {
      const { kas } = await setup()
      expect(await call('bank:autoMatch', { accountId: kas })).toEqual({ ok: true, matched: 0 })
      expect(await call('bank:autoMatch', { accountId: 'ghost' })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: 'cash_account_not_found: ghost',
      })
      await expectInvalid('bank:autoMatch', [{ accountId: '' }, {}, { accountId: 7 }])
    })
  })

  // ── bank:match ───────────────────────────────────────────────────────────

  describe('bank:match', () => {
    it('matches any date with an equal amount, writing no audit', async () => {
      const { bank } = await setup()
      await backend.exec(
        'INSERT INTO journal_entries (id, ts_utc, memo, created_at) VALUES (?, ?, ?, ?)',
        ['e1', D - 90 * DAY, 'lama', D]
      )
      await backend.exec(
        `INSERT INTO journal_entry_lines (id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked, created_at)
         VALUES ('e1-a', 'e1', ?, '100.5', '0', 'IDR', '1', ?), ('e1-b', 'e1', ?, '0', '100.5', 'IDR', '1', ?)`,
        [bank, D, REV, D]
      )
      const [s1] = await importRows(bank, [{ date: D, description: 'x', amount: '100.50' }])
      const before = await auditCount()
      expect(
        await call('bank:match', { statementLineId: s1, journalLineId: 'e1-a' }, STAFF_WINDOW)
      ).toEqual({ ok: true })
      expect(await matchedTo(s1 as string)).toBe('e1-a')
      expect(await auditCount()).toBe(before)
    })

    it('checks statement, then its match, then the book line, its match, then the amount', async () => {
      const { kas, bank } = await setup()
      await entry('e1', D, bank, '100')
      await entry('e2', D, bank, '-100')
      await entry('e3', D, bank, '55')
      await entry('k1', D, kas, '100')
      await entry('v1', D, bank, '100', { refType: 'payment_received', refId: 'x' })
      await entry('v1v', D, bank, '-100', { refType: 'payment_received_void', refId: 'x' })
      await entry('dd', D, bank, '100', { deletedAt: T0 })
      const [s1, s2, s3] = await importRows(bank, [
        { date: D, description: 'one', amount: '100' },
        { date: D, description: 'two', amount: '100' },
        { date: D, description: 'three', amount: '77' },
      ])
      await call('bank:match', { statementLineId: s2, journalLineId: 'e3-a' }).then((r) =>
        expect(r).toEqual({ ok: false, code: 'BANK_INVALID_INPUT', message: 'amounts_differ' })
      )
      await backend.exec('UPDATE bank_statement_lines SET journal_line_id = ? WHERE id = ?', [
        'e3-a',
        s3,
      ])
      const cases: Array<[Record<string, string>, string, string]> = [
        [
          { statementLineId: 'nope', journalLineId: 'nope' },
          'BANK_NOT_FOUND',
          'statement_line_not_found: nope',
        ],
        [
          { statementLineId: s3 as string, journalLineId: 'nope' },
          'BANK_CONFLICT',
          'statement_line_already_matched',
        ],
        [
          { statementLineId: s1 as string, journalLineId: 'nope' },
          'BANK_NOT_FOUND',
          'book_line_not_found: nope',
        ],
        [
          { statementLineId: s1 as string, journalLineId: 'k1-a' },
          'BANK_NOT_FOUND',
          'book_line_not_found: k1-a',
        ],
        [
          { statementLineId: s1 as string, journalLineId: 'v1-a' },
          'BANK_NOT_FOUND',
          'book_line_not_found: v1-a',
        ],
        [
          { statementLineId: s1 as string, journalLineId: 'dd-a' },
          'BANK_NOT_FOUND',
          'book_line_not_found: dd-a',
        ],
        [
          { statementLineId: s1 as string, journalLineId: 'e1-b' },
          'BANK_NOT_FOUND',
          'book_line_not_found: e1-b',
        ],
        [
          { statementLineId: s1 as string, journalLineId: 'e3-a' },
          'BANK_CONFLICT',
          'book_line_already_matched',
        ],
        [
          { statementLineId: s1 as string, journalLineId: 'e2-a' },
          'BANK_INVALID_INPUT',
          'amounts_differ',
        ],
      ]
      for (const [payload, code, message] of cases) {
        expect(await call('bank:match', payload), JSON.stringify(payload)).toEqual({
          ok: false,
          code,
          message,
        })
      }
      expect(await matchedTo(s1 as string)).toBe(null)
      expect(await matchedTo(s2 as string)).toBe(null)
      expect(await call('bank:match', { statementLineId: s1, journalLineId: 'e1-a' })).toEqual({
        ok: true,
      })
      // The same book line cannot take a second statement row.
      expect(await call('bank:match', { statementLineId: s2, journalLineId: 'e1-a' })).toEqual({
        ok: false,
        code: 'BANK_CONFLICT',
        message: 'book_line_already_matched',
      })
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('bank:match', [
        { statementLineId: '', journalLineId: 'x' },
        { statementLineId: 'x', journalLineId: '' },
        { statementLineId: 'x' },
        {},
      ])
    })
  })

  // ── bank:unmatch ─────────────────────────────────────────────────────────

  describe('bank:unmatch', () => {
    it('clears a match, keeps the ledger entry, and is a no-op on an unmatched row', async () => {
      const { bank } = await setup()
      await entry('e1', D, bank, '10')
      const [s1] = await importRows(bank, [{ date: D, description: 'x', amount: '10' }])
      await call('bank:match', { statementLineId: s1, journalLineId: 'e1-a' })
      const before = await auditCount()
      expect(await call('bank:unmatch', { statementLineId: s1 }, STAFF_WINDOW)).toEqual({
        ok: true,
      })
      expect(await matchedTo(s1 as string)).toBe(null)
      expect(await call('bank:unmatch', { statementLineId: s1 })).toEqual({ ok: true })
      expect(await backend.sql('SELECT id, deleted_at FROM journal_entries')).toEqual([
        { id: 'e1', deleted_at: null },
      ])
      expect(await auditCount()).toBe(before)
    })

    it('keeps the entry booked from the statement after unmatching', async () => {
      const { bank } = await setup()
      const [s1] = await importRows(bank, [{ date: D, description: 'fee', amount: '-10' }])
      const rec = await call('bank:recordFromStatement', {
        statementLineId: s1,
        counterAccountId: EXP,
      })
      expect(rec.ok).toBe(true)
      expect(await call('bank:unmatch', { statementLineId: s1 })).toEqual({ ok: true })
      expect(await backend.sql('SELECT id, deleted_at FROM journal_entries')).toEqual([
        { id: rec.journalEntryId, deleted_at: null },
      ])
      const book = await call('bank:listBookLines', { accountId: bank })
      expect(
        (book.lines as Array<{ statementLineId: string | null; amount: string }>).map((l) => [
          l.amount,
          l.statementLineId,
        ])
      ).toEqual([['-10.0000', null]])
    })

    it('answers BANK_NOT_FOUND for an unknown row and validates', async () => {
      expect(await call('bank:unmatch', { statementLineId: 'nope' })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: 'statement_line_not_found: nope',
      })
      await expectInvalid('bank:unmatch', [{ statementLineId: '' }, {}])
    })
  })

  // ── bank:recordFromStatement ─────────────────────────────────────────────

  describe('bank:recordFromStatement', () => {
    it('books money out as Dr counter / Cr cash, dated the statement, and matches it', async () => {
      const { bank } = await setup()
      const [s1] = await importRows(bank, [
        { date: D, description: 'Biaya admin bulanan', amount: '-6500.5' },
      ])
      const res = await call(
        'bank:recordFromStatement',
        { statementLineId: s1, counterAccountId: EXP },
        STAFF_WINDOW
      )
      const entryId = res.journalEntryId as string
      expect(entryId).toMatch(NANOID)
      expect(res).toEqual({ ok: true, journalEntryId: entryId })
      expect(
        await backend.sql(
          'SELECT id, ts_utc, memo, ref_type, ref_id, posted_by_user_id, deleted_at, created_at FROM journal_entries'
        )
      ).toEqual([
        {
          id: entryId,
          ts_utc: D,
          memo: 'Biaya admin bulanan',
          ref_type: 'bank_statement',
          ref_id: s1,
          posted_by_user_id: staffId,
          deleted_at: null,
          created_at: T0,
        },
      ])
      const lines = await backend.sql<{
        id: string
        account_id: string
        debit: string
        credit: string
        currency_code: string
        fx_rate_locked: string
      }>(
        'SELECT id, account_id, debit, credit, currency_code, fx_rate_locked FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY rowid',
        [entryId]
      )
      expect(lines.map(({ id: _id, ...rest }) => rest)).toEqual([
        {
          account_id: bank,
          debit: '0.0000',
          credit: '6500.5000',
          currency_code: 'IDR',
          fx_rate_locked: '1',
        },
        {
          account_id: EXP,
          debit: '6500.5000',
          credit: '0.0000',
          currency_code: 'IDR',
          fx_rate_locked: '1',
        },
      ])
      expect(await matchedTo(s1 as string)).toBe(lines[0]?.id)
      expect(await auditRows('journal_entry')).toEqual([
        {
          actor: staffId,
          entityId: entryId,
          action: 'create',
          before: null,
          after: {
            id: entryId,
            tsUtc: D,
            memo: 'Biaya admin bulanan',
            refType: 'bank_statement',
            refId: s1,
            lines: [
              {
                accountId: bank,
                debit: '0.0000',
                credit: '6500.5000',
                currencyCode: 'IDR',
                fxRateLocked: '1',
              },
              {
                accountId: EXP,
                debit: '6500.5000',
                credit: '0.0000',
                currencyCode: 'IDR',
                fxRateLocked: '1',
              },
            ],
          },
          ts: T0,
        },
      ])
      const list = await call('bank:listStatement', { accountId: bank })
      expect(list.lines).toEqual([
        {
          id: s1,
          accountId: bank,
          txDate: D,
          description: 'Biaya admin bulanan',
          reference: null,
          amount: '-6500.5000',
          journalLineId: lines[0]?.id,
          matchedMemo: 'Biaya admin bulanan',
          matchedDate: D,
        },
      ])
      expect(await call('cashAccounts:list', {})).toMatchObject({
        ok: true,
        accounts: [{ code: '1100' }, { code: '1110', balance: '-6500.5000' }],
      })
    })

    it('books money in as Dr cash / Cr counter with a trimmed memo, blank memo falls back', async () => {
      const { kas, bank } = await setup()
      const [s1, s2, s3] = await importRows(bank, [
        { date: D, description: 'Bunga', amount: '1234.5678' },
        { date: D + DAY, description: 'Transfer masuk', amount: '50' },
        { date: D + 2 * DAY, description: '', amount: '1' },
      ])
      const r1 = await call('bank:recordFromStatement', {
        statementLineId: s1,
        counterAccountId: REV,
        memo: '  Bunga Januari  ',
      })
      const r2 = await call('bank:recordFromStatement', {
        statementLineId: s2,
        counterAccountId: kas,
        memo: '   ',
      })
      const r3 = await call('bank:recordFromStatement', {
        statementLineId: s3,
        counterAccountId: REV,
      })
      expect([r1.ok, r2.ok, r3.ok]).toEqual([true, true, true])
      const rows = await backend.sql(
        `SELECT e.memo, e.ts_utc, l.account_id, l.debit, l.credit
         FROM journal_entries e JOIN journal_entry_lines l ON l.journal_entry_id = e.id
         ORDER BY e.ts_utc, l.rowid`
      )
      expect(rows).toEqual([
        {
          memo: 'Bunga Januari',
          ts_utc: D,
          account_id: bank,
          debit: '1234.5678',
          credit: '0.0000',
        },
        { memo: 'Bunga Januari', ts_utc: D, account_id: REV, debit: '0.0000', credit: '1234.5678' },
        {
          memo: 'Transfer masuk',
          ts_utc: D + DAY,
          account_id: bank,
          debit: '50.0000',
          credit: '0.0000',
        },
        {
          memo: 'Transfer masuk',
          ts_utc: D + DAY,
          account_id: kas,
          debit: '0.0000',
          credit: '50.0000',
        },
        { memo: '', ts_utc: D + 2 * DAY, account_id: bank, debit: '1.0000', credit: '0.0000' },
        { memo: '', ts_utc: D + 2 * DAY, account_id: REV, debit: '0.0000', credit: '1.0000' },
      ])
      expect(await call('bank:summary', { accountId: bank, asOf: D + 3 * DAY })).toEqual({
        ok: true,
        summary: {
          accountId: bank,
          asOf: D + 3 * DAY,
          bookBalance: '1285.5678',
          unmatchedBook: { count: 0, total: '0.0000' },
          unmatchedStatement: { count: 0, total: '0.0000' },
          expectedStatementBalance: '1285.5678',
        },
      })
    })

    it('checks the row, its match, the counter account, then the period lock', async () => {
      const { bank } = await setup()
      await insertAccount(backend, { id: 'acc-off', code: '6200', name: 'Tutup', type: 'expense' })
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE id = 'acc-off'")
      await entry('e1', D, bank, '-10', { counter: EXP })
      const [s1, s2] = await importRows(bank, [
        { date: D, description: 'fee', amount: '-10' },
        { date: D, description: 'done', amount: '-10' },
      ])
      await call('bank:match', { statementLineId: s2, journalLineId: 'e1-a' })
      const before = await auditCount()
      const cases: Array<[Record<string, string>, string, string]> = [
        [
          { statementLineId: 'nope', counterAccountId: 'ghost' },
          'BANK_NOT_FOUND',
          'statement_line_not_found: nope',
        ],
        [
          { statementLineId: s2 as string, counterAccountId: bank },
          'BANK_CONFLICT',
          'statement_line_already_matched',
        ],
        [
          { statementLineId: s1 as string, counterAccountId: bank },
          'BANK_INVALID_INPUT',
          'counter_account_is_the_cash_account',
        ],
        [
          { statementLineId: s1 as string, counterAccountId: 'ghost' },
          'ACCOUNT_INVALID',
          'account_not_found: ghost',
        ],
        [
          { statementLineId: s1 as string, counterAccountId: 'acc-off' },
          'ACCOUNT_INVALID',
          'account_inactive: acc-off',
        ],
      ]
      for (const [payload, code, message] of cases) {
        expect(await call('bank:recordFromStatement', payload), JSON.stringify(payload)).toEqual({
          ok: false,
          code,
          message,
        })
      }
      // Close the books through the day after the statement date.
      await backend.exec(
        "INSERT INTO settings (key, value, updated_at) VALUES ('accounting.closed_through_date', '2027-01-06', 0)"
      )
      // The account check still comes first.
      expect(
        await call('bank:recordFromStatement', { statementLineId: s1, counterAccountId: 'acc-off' })
      ).toEqual({ ok: false, code: 'ACCOUNT_INVALID', message: 'account_inactive: acc-off' })
      expect(
        await call('bank:recordFromStatement', { statementLineId: s1, counterAccountId: EXP })
      ).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: 'period_closed: 2027-01-05T12:00:00.000Z is on/before closed date 2027-01-06',
      })
      expect(await count('journal_entries')).toBe(1)
      expect(await matchedTo(s1 as string)).toBe(null)
      expect(await auditCount()).toBe(before)
      // An earlier close leaves the date open.
      await backend.exec(
        "UPDATE settings SET value = '2027-01-03' WHERE key = 'accounting.closed_through_date'"
      )
      const ok = await call('bank:recordFromStatement', {
        statementLineId: s1,
        counterAccountId: EXP,
      })
      expect(ok).toEqual({ ok: true, journalEntryId: ok.journalEntryId })
    })

    it('fails on an inactive cash account with ACCOUNT_INVALID', async () => {
      await setup()
      const created = await call('cashAccounts:create', { name: 'Lama', kind: 'bank' })
      const id = (created.account as { accountId: string }).accountId
      const [s1] = await importRows(id, [{ date: D, description: 'x', amount: '5' }])
      await call('cashAccounts:update', { accountId: id, isActive: false })
      expect(
        await call('bank:recordFromStatement', { statementLineId: s1, counterAccountId: REV })
      ).toEqual({ ok: false, code: 'ACCOUNT_INVALID', message: `account_inactive: ${id}` })
    })

    it('a row that rounded to zero cannot be booked (the handler throws)', async () => {
      const { bank } = await setup()
      const [s1] = await importRows(bank, [{ date: D, description: 'tiny', amount: '0.00004' }])
      const out = await invokeOutcome(
        backend,
        'bank:recordFromStatement',
        { statementLineId: s1, counterAccountId: REV },
        ADMIN_WINDOW
      )
      expect(out).toEqual({
        kind: 'failure',
        message: 'line_must_be_single_sided: line 0 has both/neither debit+credit > 0',
      })
      expect(await count('journal_entries')).toBe(0)
      expect(await matchedTo(s1 as string)).toBe(null)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('bank:recordFromStatement', [
        { statementLineId: '', counterAccountId: REV },
        { statementLineId: 'x', counterAccountId: '' },
        { statementLineId: 'x' },
        { statementLineId: 'x', counterAccountId: REV, memo: 'm'.repeat(301) },
        { statementLineId: 'x', counterAccountId: REV, memo: null },
      ])
    })
  })

  // ── bank:deleteStatementLine ─────────────────────────────────────────────

  describe('bank:deleteStatementLine', () => {
    it('hard-deletes an unmatched row without audit; a matched row is refused', async () => {
      const { bank } = await setup()
      await entry('e1', D, bank, '10')
      const [s1, s2] = await importRows(bank, [
        { date: D, description: 'keep', amount: '10' },
        { date: D, description: 'wrong', amount: '99' },
      ])
      await call('bank:match', { statementLineId: s1, journalLineId: 'e1-a' })
      const before = await auditCount()
      expect(await call('bank:deleteStatementLine', { statementLineId: s1 })).toEqual({
        ok: false,
        code: 'BANK_CONFLICT',
        message: 'statement_line_matched',
      })
      expect(await call('bank:deleteStatementLine', { statementLineId: s2 }, STAFF_WINDOW)).toEqual(
        { ok: true }
      )
      expect(await backend.sql('SELECT id FROM bank_statement_lines')).toEqual([{ id: s1 }])
      expect(await call('bank:deleteStatementLine', { statementLineId: s2 })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: `statement_line_not_found: ${s2}`,
      })
      expect(await auditCount()).toBe(before)
      // Unmatched, it can go; the same row can then be imported again.
      await call('bank:unmatch', { statementLineId: s1 })
      expect(await call('bank:deleteStatementLine', { statementLineId: s1 })).toEqual({ ok: true })
      expect(
        await call('bank:importStatement', {
          accountId: bank,
          rows: [{ date: D, description: 'keep', amount: '10' }],
        })
      ).toMatchObject({ ok: true, imported: 1, duplicates: 0 })
      expect(await count('journal_entries')).toBe(1)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('bank:deleteStatementLine', [{ statementLineId: '' }, {}, { id: 'x' }])
    })
  })

  // ── bank:summary ─────────────────────────────────────────────────────────

  describe('bank:summary', () => {
    it('reconciles book and statement up to asOf (inclusive), voids in the balance only', async () => {
      const { bank } = await setup()
      await entry('e1', D - 5 * DAY, bank, '1000000', { refType: 'sales_invoice', refId: 'i1' })
      await entry('e2', D - 2 * DAY, bank, '-250000', { counter: EXP })
      await entry('e3', D - 3 * DAY, bank, '400000', { refType: 'payment_received', refId: 'r1' })
      await entry('e3v', D - DAY, bank, '-400000', {
        refType: 'payment_received_void',
        refId: 'r1',
      })
      await entry('e4', D + 3 * DAY, bank, '70000')
      await entry('e5', D, bank, '-0.25', { counter: EXP })
      await entry('e6', D - DAY, bank, '123', { deletedAt: T0 })
      const [s1] = await importRows(bank, [
        { date: D - 5 * DAY, description: 'setoran', amount: '1000000' },
        { date: D - DAY, description: 'biaya', amount: '-6500' },
        { date: D + 2 * DAY, description: 'nanti', amount: '9999' },
        { date: D, description: 'bunga', amount: '12.5' },
      ])
      await call('bank:match', { statementLineId: s1, journalLineId: 'e1-a' })
      expect(await call('bank:summary', { accountId: bank, asOf: D }, STAFF_WINDOW)).toEqual({
        ok: true,
        summary: {
          accountId: bank,
          asOf: D,
          bookBalance: '749999.7500',
          unmatchedBook: { count: 2, total: '-250000.2500' },
          unmatchedStatement: { count: 2, total: '-6487.5000' },
          expectedStatementBalance: '993512.5000',
        },
      })
      expect(await call('bank:summary', { accountId: bank, asOf: D - DAY })).toEqual({
        ok: true,
        summary: {
          accountId: bank,
          asOf: D - DAY,
          bookBalance: '750000.0000',
          unmatchedBook: { count: 1, total: '-250000.0000' },
          unmatchedStatement: { count: 1, total: '-6500.0000' },
          expectedStatementBalance: '993500.0000',
        },
      })
    })

    it('is all zero for an empty account and asOf 0', async () => {
      const { kas } = await setup()
      expect(await call('bank:summary', { accountId: kas, asOf: 0 })).toEqual({
        ok: true,
        summary: {
          accountId: kas,
          asOf: 0,
          bookBalance: '0.0000',
          unmatchedBook: { count: 0, total: '0.0000' },
          unmatchedStatement: { count: 0, total: '0.0000' },
          expectedStatementBalance: '0.0000',
        },
      })
    })

    it('answers BANK_NOT_FOUND for an unknown account and validates', async () => {
      const { bank } = await setup()
      expect(await call('bank:summary', { accountId: 'ghost', asOf: T0 })).toEqual({
        ok: false,
        code: 'BANK_NOT_FOUND',
        message: 'cash_account_not_found: ghost',
      })
      await expectInvalid('bank:summary', [
        { accountId: bank },
        { accountId: bank, asOf: -1 },
        { accountId: bank, asOf: 1.5 },
        { accountId: '', asOf: T0 },
        { accountId: bank, asOf: String(T0) },
      ])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    const payloads: Record<string, unknown> = {
      'cashAccounts:list': {},
      'cashAccounts:create': { name: 'X', kind: 'cash' },
      'cashAccounts:update': { accountId: 'x', name: 'Y' },
      'bank:importStatement': {
        accountId: 'x',
        rows: [{ date: 1, description: 'd', amount: '1' }],
      },
      'bank:listStatement': { accountId: 'x' },
      'bank:listBookLines': { accountId: 'x' },
      'bank:autoMatch': { accountId: 'x' },
      'bank:match': { statementLineId: 's', journalLineId: 'j' },
      'bank:unmatch': { statementLineId: 's' },
      'bank:recordFromStatement': { statementLineId: 's', counterAccountId: 'c' },
      'bank:deleteStatementLine': { statementLineId: 's' },
      'bank:summary': { accountId: 'x', asOf: 0 },
    }

    it('every channel needs a signed-in window', async () => {
      for (const [channel, payload] of Object.entries(payloads)) {
        expect(guard(await call(channel, payload, GUEST_WINDOW)), channel).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
        })
      }
      expect(await count('cash_accounts')).toBe(0)
    })

    it('creating and updating cash accounts is admin only; staff may use reconciliation', async () => {
      const { bank } = await setup()
      for (const channel of ['cashAccounts:create', 'cashAccounts:update']) {
        expect(guard(await call(channel, payloads[channel], STAFF_WINDOW)), channel).toEqual({
          ok: false,
          code: 'FORBIDDEN',
        })
      }
      expect(
        await call('cashAccounts:update', { accountId: bank, name: 'Hacked' }, STAFF_WINDOW)
      ).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(await backend.sql('SELECT name FROM chart_of_accounts WHERE id = ?', [bank])).toEqual([
        { name: 'Bank' },
      ])
      expect((await call('bank:autoMatch', { accountId: bank }, STAFF_WINDOW)).ok).toBe(true)
    })

    it('bank:* and cashAccounts:* pass the guard', async () => {
      await setup()
      for (const channel of [...BANK_CHANNELS, 'cashAccounts:create', 'cashAccounts:update']) {
        const code = guard(await call(channel, payloads[channel])).code
        expect(['FORBIDDEN', 'UNAUTHENTICATED'], channel).not.toContain(code)
      }
      expect((await call('cashAccounts:list', {}, STAFF_WINDOW)).ok).toBe(true)
      // cashAccounts:create added 'X' next to Kas and Bank.
      expect(await count('cash_accounts')).toBe(3)
    })
  })
})
