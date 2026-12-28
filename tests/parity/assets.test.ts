/**
 * Parity — fixed assets (assets:*): register, rename, monthly straight-line
 * depreciation and disposal, with their ledger postings.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - assets:create: exact envelope and key order, FA-#### numbering (max
 *     scan, not a sequence), text cleanup, 4-dp half-up money strings, the
 *     optional purchase entry (Dr 1600 / Cr cash, bank or 3100), every
 *     refusal and that it writes nothing (bar the Kas / Bank quirk);
 *   - assets:update: merge rules, audit before / after, staff allowed;
 *   - assets:runDepreciation: first month = the month after acquisition in
 *     Jakarta time (UTC+7, fixed — not the machine zone), entries dated
 *     05:00 UTC on the last day of the month, half-up monthly charge, the
 *     final month takes the remainder, the clamp when rounding runs ahead,
 *     all-or-nothing on a closed period, audit only when something posted;
 *   - assets:dispose: catch-up depreciation to the month before, gain /
 *     loss / break-even lines, zero lines dropped, refusals;
 *   - assets:list / assets:get: order, schedule, book value;
 *   - request validation and the IPC guard (auth, admin).
 *
 * Every date sits well inside a day or month in every zone from UTC-12 to
 * UTC+14, except the Jakarta month-boundary cases, which do not depend on
 * the machine zone at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_WINDOW, invokeOutcome, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Envelope, T0 } from './harness'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-assets')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

const NANOID = expect.stringMatching(/^[A-Za-z0-9_-]{21}$/)
const GUEST_WINDOW = 3

/** Unix seconds of a UTC wall time. */
const utc = (y: number, m: number, d: number, h = 0, min = 0, s = 0) =>
  Math.floor(Date.UTC(y, m - 1, d, h, min, s) / 1000)

/** 2026-06-10 05:00 UTC (12:00 Jakarta): period 2026-06, first charge 2026-07. */
const ACQ = utc(2026, 6, 10, 5)
/** Entry date of a depreciation month: 05:00 UTC on its last day. */
const monthEnd = (y: number, m: number) => Math.floor(Date.UTC(y, m, 0, 5) / 1000)

const ASSET_KEYS = [
  'id',
  'code',
  'name',
  'category',
  'acquiredAt',
  'cost',
  'salvageValue',
  'usefulLifeMonths',
  'status',
  'disposedAt',
  'disposalProceeds',
  'notes',
  'accumulated',
  'bookValue',
  'depreciatedThrough',
  'monthlyAmount',
]

const CHANNELS = [
  'assets:list',
  'assets:get',
  'assets:create',
  'assets:update',
  'assets:runDepreciation',
  'assets:dispose',
] as const

const SAMPLE: Record<(typeof CHANNELS)[number], unknown> = {
  'assets:list': {},
  'assets:get': { id: 'x' },
  'assets:create': { name: 'X', acquiredAt: ACQ, cost: '1', usefulLifeMonths: 1 },
  'assets:update': { id: 'x', name: 'Y' },
  'assets:runDepreciation': { through: '2027-01' },
  'assets:dispose': { id: 'x', disposedAt: ACQ, proceeds: '0' },
}

interface AssetShape {
  id: string
  code: string
  name: string
  category: string | null
  acquiredAt: number
  cost: string
  salvageValue: string
  usefulLifeMonths: number
  status: 'active' | 'disposed'
  disposedAt: number | null
  disposalProceeds: string | null
  notes: string | null
  accumulated: string
  bookValue: string
  depreciatedThrough: string | null
  monthlyAmount: string
}

function shape(over: Partial<AssetShape> & Pick<AssetShape, 'id' | 'code' | 'name'>): AssetShape {
  return {
    category: null,
    acquiredAt: ACQ,
    cost: '1000.0000',
    salvageValue: '0.0000',
    usefulLifeMonths: 3,
    status: 'active',
    disposedAt: null,
    disposalProceeds: null,
    notes: null,
    accumulated: '0.0000',
    bookValue: '1000.0000',
    depreciatedThrough: null,
    monthlyAmount: '333.3300',
    ...over,
  }
}

describe.each(BACKENDS)('assets ($name backend)', (backend) => {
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

  async function create(payload: Record<string, unknown>, sender = ADMIN_WINDOW) {
    const res = await call(
      'assets:create',
      { acquiredAt: ACQ, cost: '1000', usefulLifeMonths: 3, ...payload },
      sender
    )
    if (res.ok !== true) throw new Error(`create failed: ${JSON.stringify(res)}`)
    return res.asset as AssetShape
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

  async function count(table: string): Promise<number> {
    const rows = await backend.sql<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    return rows[0]?.n ?? -1
  }

  async function counts() {
    return {
      assets: await count('fixed_assets'),
      depreciation: await count('fixed_asset_depreciation'),
      entries: await count('journal_entries'),
      lines: await count('journal_entry_lines'),
      audit: await count('audit_log'),
    }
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

  /** Every journal entry (by date, then insertion) with its lines by account code. */
  async function journal() {
    const entries = await backend.sql<{
      id: string
      ts_utc: number
      memo: string
      ref_type: string | null
      ref_id: string | null
      posted_by_user_id: string | null
      deleted_at: number | null
      created_at: number
    }>(
      'SELECT id, ts_utc, memo, ref_type, ref_id, posted_by_user_id, deleted_at, created_at FROM journal_entries ORDER BY ts_utc, rowid'
    )
    const out = []
    for (const e of entries) {
      const lines = await backend.sql(
        `SELECT a.code AS code, l.debit AS debit, l.credit AS credit, l.currency_code AS currency,
                l.fx_rate_locked AS rate, l.original_currency_code AS origCurrency,
                l.original_amount AS origAmount, l.created_at AS createdAt
           FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id = l.account_id
          WHERE l.journal_entry_id = ? ORDER BY a.code, l.debit DESC`,
        [e.id]
      )
      out.push({ ...e, lines })
    }
    return out
  }

  function line(code: string, debit: string, credit: string) {
    return {
      code,
      debit,
      credit,
      currency: 'IDR',
      rate: '1',
      origCurrency: null,
      origAmount: null,
      createdAt: T0,
    }
  }

  async function schedule(assetId: string) {
    return backend.sql(
      'SELECT period, amount, journal_entry_id AS entry, created_at FROM fixed_asset_depreciation WHERE asset_id = ? ORDER BY period',
      [assetId]
    )
  }

  async function expectInvalid(channel: string, payloads: unknown[], sender = ADMIN_WINDOW) {
    const before = await counts()
    for (const p of payloads) {
      const res = await call(channel, p, sender)
      expect({ ok: res.ok, code: res.code }, JSON.stringify(p)?.slice(0, 200)).toEqual({
        ok: false,
        code: 'IPC_VALIDATION_FAILED',
      })
    }
    expect(await counts()).toEqual(before)
  }

  function invalidInput(message: string): Envelope {
    return { ok: false, code: 'ASSET_INVALID_INPUT', message }
  }

  // ── assets:create ────────────────────────────────────────────────────────

  describe('assets:create', () => {
    it('registers without a purchase entry, trimming text, and audits the shape', async () => {
      const res = await call('assets:create', {
        name: '  Laptop Kantor  ',
        category: '  Elektronik ',
        acquiredAt: ACQ,
        cost: '15000000',
        salvageValue: '3000000',
        usefulLifeMonths: 48,
        notes: '   ',
      })
      const asset = (res.asset ?? {}) as AssetShape
      expect(asset.id).toEqual(NANOID)
      const expected = shape({
        id: asset.id,
        code: 'FA-0001',
        name: 'Laptop Kantor',
        category: 'Elektronik',
        cost: '15000000.0000',
        salvageValue: '3000000.0000',
        usefulLifeMonths: 48,
        bookValue: '15000000.0000',
        monthlyAmount: '250000.0000',
      })
      expect(res).toEqual({ ok: true, asset: expected })
      expect(Object.keys(res)).toEqual(['ok', 'asset'])
      expect(Object.keys(asset)).toEqual(ASSET_KEYS)

      const ids = { a: await idOf('1600'), acc: await idOf('1690'), exp: await idOf('5950') }
      expect(
        await backend.sql(
          `SELECT id, code, name, category, acquired_at, cost, salvage_value, useful_life_months, asset_account_id,
                  accumulated_account_id, expense_account_id, acquisition_entry_id, status, disposed_at,
                  disposal_proceeds, disposal_entry_id, notes, created_at, updated_at FROM fixed_assets`
        )
      ).toEqual([
        {
          id: asset.id,
          code: 'FA-0001',
          name: 'Laptop Kantor',
          category: 'Elektronik',
          acquired_at: ACQ,
          cost: '15000000.0000',
          salvage_value: '3000000.0000',
          useful_life_months: 48,
          asset_account_id: ids.a,
          accumulated_account_id: ids.acc,
          expense_account_id: ids.exp,
          acquisition_entry_id: null,
          status: 'active',
          disposed_at: null,
          disposal_proceeds: null,
          disposal_entry_id: null,
          notes: null,
          created_at: T0,
          updated_at: T0,
        },
      ])
      // Only the three asset accounts are registered; no cash accounts, no entry.
      expect(
        await backend.sql(
          'SELECT code, name, type, is_active, created_at FROM chart_of_accounts ORDER BY code'
        )
      ).toEqual([
        { code: '1600', name: 'Aset Tetap', type: 'asset', is_active: 1, created_at: T0 },
        {
          code: '1690',
          name: 'Akumulasi Penyusutan',
          type: 'asset',
          is_active: 1,
          created_at: T0,
        },
        { code: '5950', name: 'Beban Penyusutan', type: 'expense', is_active: 1, created_at: T0 },
      ])
      expect(await count('journal_entries')).toBe(0)
      expect(await count('cash_accounts')).toBe(0)
      expect(await auditRows('fixed_asset')).toEqual([
        {
          actor: rootId,
          entityId: asset.id,
          action: 'create',
          before: null,
          after: expected,
          ts: T0,
        },
      ])
    })

    it('numbers FA-0001, FA-0002 and continues after the highest FA- code', async () => {
      const a = await create({ name: 'A' })
      const b = await create({ name: 'B' }, STAFF_WINDOW)
      expect([a.code, b.code]).toEqual(['FA-0001', 'FA-0002'])
      await backend.exec("UPDATE fixed_assets SET code = 'FA-0041' WHERE id = ?", [a.id])
      await backend.exec("UPDATE fixed_assets SET code = 'FA-x9' WHERE id = ?", [b.id])
      expect((await create({ name: 'C' })).code).toBe('FA-0042')
      await backend.exec("UPDATE fixed_assets SET code = 'FA-9999' WHERE id = ?", [a.id])
      expect((await create({ name: 'D' })).code).toBe('FA-10000')
      await backend.exec("UPDATE fixed_assets SET code = 'ZZ-' || rowid WHERE code LIKE 'FA-%'")
      expect((await create({ name: 'E' })).code).toBe('FA-0001')
      // Staff may register (authenticated channel); the actor is recorded.
      expect((await auditRows('fixed_asset'))[1]).toMatchObject({ actor: staffId, entityId: b.id })
    })

    it('books the purchase against Kas, Bank or Modal: Dr 1600 / Cr funding at cost', async () => {
      const kas = await create({ name: 'Mobil', cost: '250000000', fundingAccountCode: '1100' })
      const bank = await create({
        name: 'Server',
        cost: '1000000.00005',
        acquiredAt: ACQ + 60,
        fundingAccountCode: '1110',
      })
      const modal = await create({
        name: 'Gedung',
        cost: '987654321987.65',
        salvageValue: '0.01',
        usefulLifeMonths: 600,
        acquiredAt: ACQ + 120,
        fundingAccountCode: '3100',
      })
      expect(bank).toMatchObject({ cost: '1000000.0001', monthlyAmount: '333333.3300' })
      expect(modal).toMatchObject({
        cost: '987654321987.6500',
        salvageValue: '0.0100',
        bookValue: '987654321987.6500',
        monthlyAmount: '1646090536.6500',
      })
      const entries = await journal()
      expect(entries).toEqual([
        {
          id: NANOID,
          ts_utc: ACQ,
          memo: 'Fixed asset Mobil',
          ref_type: 'fixed_asset',
          ref_id: kas.id,
          posted_by_user_id: rootId,
          deleted_at: null,
          created_at: T0,
          lines: [
            line('1100', '0.0000', '250000000.0000'),
            line('1600', '250000000.0000', '0.0000'),
          ],
        },
        {
          id: NANOID,
          ts_utc: ACQ + 60,
          memo: 'Fixed asset Server',
          ref_type: 'fixed_asset',
          ref_id: bank.id,
          posted_by_user_id: rootId,
          deleted_at: null,
          created_at: T0,
          lines: [line('1110', '0.0000', '1000000.0001'), line('1600', '1000000.0001', '0.0000')],
        },
        {
          id: NANOID,
          ts_utc: ACQ + 120,
          memo: 'Fixed asset Gedung',
          ref_type: 'fixed_asset',
          ref_id: modal.id,
          posted_by_user_id: rootId,
          deleted_at: null,
          created_at: T0,
          lines: [
            line('1600', '987654321987.6500', '0.0000'),
            line('3100', '0.0000', '987654321987.6500'),
          ],
        },
      ])
      expect(
        await backend.sql('SELECT acquisition_entry_id AS e FROM fixed_assets ORDER BY code')
      ).toEqual(entries.map((e) => ({ e: e.id })))
      // The ledger post writes its own journal_entry audit row first.
      expect(
        (await auditRows('journal_entry')).map((r) => ({ id: r.entityId, action: r.action }))
      ).toEqual(entries.map((e) => ({ id: e.id, action: 'create' })))
    })

    it('rounds money half-up to 4 dp and the monthly charge half-up to 2 dp', async () => {
      const a = await create({ name: 'A', cost: '1.00005', salvageValue: '0.00004' })
      expect(a).toMatchObject({
        cost: '1.0001',
        salvageValue: '0.0000',
        monthlyAmount: '0.3300',
        bookValue: '1.0001',
      })
      const b = await create({ name: 'B', cost: '100.05', usefulLifeMonths: 2 })
      expect(b.monthlyAmount).toBe('50.0300')
      const c = await create({ name: 'C', cost: '100.04', usefulLifeMonths: 8 })
      expect(c.monthlyAmount).toBe('12.5100')
      expect(
        await backend.sql('SELECT code, cost, salvage_value FROM fixed_assets ORDER BY code')
      ).toEqual([
        { code: 'FA-0001', cost: '1.0001', salvage_value: '0.0000' },
        { code: 'FA-0002', cost: '100.0500', salvage_value: '0.0000' },
        { code: 'FA-0003', cost: '100.0400', salvage_value: '0.0000' },
      ])
    })

    it('refuses bad amounts and names with ASSET_INVALID_INPUT, writing nothing', async () => {
      const base = { name: 'X', acquiredAt: ACQ, cost: '1000', usefulLifeMonths: 12 }
      const before = await counts()
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ name: '   ' }, 'name_required'],
        [{ cost: '0' }, 'invalid_cost: 0'],
        [{ cost: '0.0000' }, 'invalid_cost: 0.0000'],
        [{ salvageValue: '1000' }, 'salvage_not_below_cost'],
        [{ salvageValue: '1000.00001' }, 'salvage_not_below_cost'],
      ]
      for (const [over, message] of cases) {
        expect(await call('assets:create', { ...base, ...over })).toEqual(invalidInput(message))
      }
      expect(await counts()).toEqual(before)
      expect(await count('chart_of_accounts')).toBe(0)
    })

    it('refuses a funding account that is not an active cash account', async () => {
      const base = { name: 'X', acquiredAt: ACQ, cost: '1000', usefulLifeMonths: 12 }
      for (const code of ['9999', '1600']) {
        expect(await call('assets:create', { ...base, fundingAccountCode: code })).toEqual(
          invalidInput(`invalid_funding_account: ${code}`)
        )
      }
      // TS quirk: the cash-account lookup registers Kas / Bank (chart rows and
      // cash_accounts) even though the request is refused.
      expect(await backend.sql('SELECT code FROM chart_of_accounts ORDER BY code')).toEqual([
        { code: '1100' },
        { code: '1110' },
      ])
      expect(await count('cash_accounts')).toBe(2)
      // An inactive cash account is not offered.
      expect(await call('cashAccounts:create', { name: 'Kas Kecil', kind: 'cash' })).toMatchObject({
        ok: true,
        account: { code: '1101' },
      })
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '1101'")
      expect(await call('assets:create', { ...base, fundingAccountCode: '1101' })).toEqual(
        invalidInput('invalid_funding_account: 1101')
      )
      // TS quirk: an inactive Kas (1100) breaks every lookup instead.
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '1100'")
      expect(await call('assets:create', { ...base, fundingAccountCode: '1110' })).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: `account_inactive: ${await idOf('1100')}`,
      })
      expect(await count('fixed_assets')).toBe(0)
      expect(await count('journal_entries')).toBe(0)
      expect(await auditRows('fixed_asset')).toEqual([])
    })

    it('an inactive system account answers ACCOUNT_INVALID and rolls back', async () => {
      await create({ name: 'Seed' }) // registers 1600 / 1690 / 5950
      const base = { name: 'X', acquiredAt: ACQ, cost: '1000', usefulLifeMonths: 12 }
      const before = await counts()
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '1690'")
      expect(await call('assets:create', base)).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: `account_inactive: ${await idOf('1690')}`,
      })
      await backend.exec("UPDATE chart_of_accounts SET is_active = 1 WHERE code = '1690'")
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '1600'")
      expect(await call('assets:create', { ...base, fundingAccountCode: '1100' })).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: `account_inactive: ${await idOf('1600')}`,
      })
      await backend.exec("UPDATE chart_of_accounts SET is_active = 1 WHERE code = '1600'")
      expect(await call('assets:create', { ...base, fundingAccountCode: '3100' })).toMatchObject({
        ok: true,
      })
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '3100'")
      const afterOne = await counts()
      expect(await call('assets:create', { ...base, fundingAccountCode: '3100' })).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: `account_inactive: ${await idOf('3100')}`,
      })
      expect(await counts()).toEqual(afterOne)
      expect(afterOne.assets).toBe(before.assets + 1)
    })

    it('a purchase entry in a closed period is refused; an unfunded asset is not', async () => {
      expect(
        await call('accounting:closePeriod', { closedThroughDate: '2026-06-20' })
      ).toMatchObject({ ok: true })
      const before = await counts()
      const payload = {
        name: 'Lama',
        acquiredAt: ACQ,
        cost: '500',
        usefulLifeMonths: 5,
        fundingAccountCode: '1100',
      }
      expect(await call('assets:create', payload)).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: 'period_closed: 2026-06-10T05:00:00.000Z is on/before closed date 2026-06-20',
      })
      expect(await counts()).toEqual(before)
      // TS quirk: without a funding account nothing is posted, so the
      // closed period does not stop the registration.
      const res = await call('assets:create', { ...payload, fundingAccountCode: null })
      expect(res).toMatchObject({ ok: true, asset: { code: 'FA-0001', cost: '500.0000' } })
    })

    it('rejects malformed requests', async () => {
      const ok = { name: 'X', acquiredAt: ACQ, cost: '1', usefulLifeMonths: 1 }
      const without = (k: keyof typeof ok) => {
        const { [k]: _drop, ...rest } = ok
        return rest
      }
      await expectInvalid('assets:create', [
        null,
        'x',
        without('name'),
        without('acquiredAt'),
        without('cost'),
        without('usefulLifeMonths'),
        { ...ok, name: '' },
        { ...ok, name: 'n'.repeat(161) },
        { ...ok, name: 5 },
        { ...ok, category: 'c'.repeat(81) },
        { ...ok, category: 1 },
        { ...ok, notes: 'n'.repeat(501) },
        { ...ok, acquiredAt: -1 },
        { ...ok, acquiredAt: 1.5 },
        { ...ok, acquiredAt: '1' },
        { ...ok, cost: '-1' },
        { ...ok, cost: '1e3' },
        { ...ok, cost: '1.' },
        { ...ok, cost: '.5' },
        { ...ok, cost: ' 1' },
        { ...ok, cost: 1 },
        { ...ok, salvageValue: '-0' },
        { ...ok, salvageValue: null },
        { ...ok, usefulLifeMonths: 0 },
        { ...ok, usefulLifeMonths: 601 },
        { ...ok, usefulLifeMonths: 1.5 },
        { ...ok, usefulLifeMonths: '12' },
        { ...ok, fundingAccountCode: '11' },
        { ...ok, fundingAccountCode: '1234567' },
        { ...ok, fundingAccountCode: 'KAS' },
        { ...ok, fundingAccountCode: '' },
        { ...ok, fundingAccountCode: 1100 },
      ])
      // Boundaries that pass validation.
      for (const p of [
        { ...ok, name: 'n'.repeat(160), category: 'c'.repeat(80), notes: 'n'.repeat(500) },
        { ...ok, usefulLifeMonths: 600, acquiredAt: 0 },
      ]) {
        expect((await call('assets:create', p)).ok).toBe(true)
      }
    })
  })

  // ── assets:update ────────────────────────────────────────────────────────

  describe('assets:update', () => {
    it('merges name / category / notes, keeps the numbers, audits before and after', async () => {
      const a = await create({ name: 'Meja', category: 'Furnitur', notes: 'lama' })
      await backend.setNow(T0 + 90)
      const res = await call(
        'assets:update',
        { id: a.id, name: '  Meja Rapat ', notes: '  baru  ' },
        STAFF_WINDOW
      )
      const after = { ...a, name: 'Meja Rapat', notes: 'baru' }
      expect(res).toEqual({ ok: true, asset: after })
      expect(Object.keys(res.asset as object)).toEqual(ASSET_KEYS)
      expect(
        await backend.sql('SELECT name, category, notes, updated_at, created_at FROM fixed_assets')
      ).toEqual([
        {
          name: 'Meja Rapat',
          category: 'Furnitur',
          notes: 'baru',
          updated_at: T0 + 90,
          created_at: T0,
        },
      ])
      expect((await auditRows('fixed_asset')).slice(1)).toEqual([
        { actor: staffId, entityId: a.id, action: 'update', before: a, after, ts: T0 + 90 },
      ])

      // null and blank clear; an omitted field is kept.
      expect(await call('assets:update', { id: a.id, category: null, notes: '   ' })).toEqual({
        ok: true,
        asset: { ...after, category: null, notes: null },
      })
      expect(await call('assets:update', { id: a.id, category: ' Kantor ' })).toEqual({
        ok: true,
        asset: { ...after, category: 'Kantor', notes: null },
      })
      // An empty update still writes a row and an audit row.
      expect(await call('assets:update', { id: a.id })).toEqual({
        ok: true,
        asset: { ...after, category: 'Kantor', notes: null },
      })
      expect((await auditRows('fixed_asset')).map((r) => r.action)).toEqual([
        'create',
        'update',
        'update',
        'update',
        'update',
      ])
    })

    it('a disposed asset can still be renamed (TS quirk)', async () => {
      const a = await create({ name: 'Kursi' })
      expect(
        (await call('assets:dispose', { id: a.id, disposedAt: ACQ + 10, proceeds: '0' })).ok
      ).toBe(true)
      expect(await call('assets:update', { id: a.id, name: 'Kursi Bekas' })).toMatchObject({
        ok: true,
        asset: { name: 'Kursi Bekas', status: 'disposed', bookValue: '0.0000' },
      })
    })

    it('answers ASSET_NOT_FOUND and name_required, writing nothing', async () => {
      const a = await create({ name: 'Rak' })
      const before = await counts()
      expect(await call('assets:update', { id: 'nope', name: 'X' })).toEqual({
        ok: false,
        code: 'ASSET_NOT_FOUND',
        message: 'asset_not_found: nope',
      })
      expect(await call('assets:update', { id: a.id, name: '  ' })).toEqual(
        invalidInput('name_required')
      )
      expect(await counts()).toEqual(before)
      expect(await backend.sql('SELECT name, updated_at FROM fixed_assets')).toEqual([
        { name: 'Rak', updated_at: T0 },
      ])
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('assets:update', [
        null,
        {},
        { id: '' },
        { id: 1 },
        { id: 'x', name: '' },
        { id: 'x', name: 'n'.repeat(161) },
        { id: 'x', name: null },
        { id: 'x', category: 'c'.repeat(81) },
        { id: 'x', notes: 'n'.repeat(501) },
        { id: 'x', notes: 5 },
      ])
    })
  })

  // ── assets:runDepreciation ───────────────────────────────────────────────

  describe('assets:runDepreciation', () => {
    it('posts each missing month from the month after acquisition, last month takes the rest', async () => {
      const a = await create({ name: 'Mesin' })
      await backend.setNow(T0 + 30)
      expect(await call('assets:runDepreciation', { through: '2026-07' })).toEqual({
        ok: true,
        posted: 1,
        assets: 1,
      })
      await backend.setNow(T0 + 60)
      const res = await call('assets:runDepreciation', { through: '2027-12' })
      expect(res).toEqual({ ok: true, posted: 2, assets: 1 })
      expect(Object.keys(res)).toEqual(['ok', 'posted', 'assets'])

      const entries = await journal()
      const dep = (y: number, m: number, amount: string, at: number) => ({
        id: NANOID,
        ts_utc: monthEnd(y, m),
        memo: `Depreciation FA-0001 Mesin ${y}-${String(m).padStart(2, '0')}`,
        ref_type: 'fixed_asset_depreciation',
        ref_id: a.id,
        posted_by_user_id: rootId,
        deleted_at: null,
        created_at: at,
        lines: [
          { ...line('1690', '0.0000', amount), createdAt: at },
          { ...line('5950', amount, '0.0000'), createdAt: at },
        ],
      })
      expect(entries).toEqual([
        dep(2026, 7, '333.3300', T0 + 30),
        dep(2026, 8, '333.3300', T0 + 60),
        dep(2026, 9, '333.3400', T0 + 60),
      ])
      expect(entries.map((e) => e.ts_utc)).toEqual([
        utc(2026, 7, 31, 5),
        utc(2026, 8, 31, 5),
        utc(2026, 9, 30, 5),
      ])
      expect(await schedule(a.id)).toEqual([
        { period: '2026-07', amount: '333.3300', entry: entries[0]?.id, created_at: T0 + 30 },
        { period: '2026-08', amount: '333.3300', entry: entries[1]?.id, created_at: T0 + 60 },
        { period: '2026-09', amount: '333.3400', entry: entries[2]?.id, created_at: T0 + 60 },
      ])
      expect(await auditRows('fixed_asset_depreciation')).toEqual([
        {
          actor: rootId,
          entityId: '2026-07',
          action: 'create',
          before: null,
          after: { through: '2026-07', posted: 1, assets: 1 },
          ts: T0 + 30,
        },
        {
          actor: rootId,
          entityId: '2027-12',
          action: 'create',
          before: null,
          after: { through: '2027-12', posted: 2, assets: 1 },
          ts: T0 + 60,
        },
      ])
      expect(await auditRows('journal_entry')).toHaveLength(3)

      // Nothing left: no entries and no audit row.
      const before = await counts()
      expect(await call('assets:runDepreciation', { through: '2099-12' })).toEqual({
        ok: true,
        posted: 0,
        assets: 0,
      })
      expect(await counts()).toEqual(before)
      expect((await call('assets:get', { id: a.id })).asset).toMatchObject({
        accumulated: '1000.0000',
        bookValue: '0.0000',
        depreciatedThrough: '2026-09',
      })
    })

    it('counts assets that posted, in code order, skipping disposed ones', async () => {
      const a = await create({ name: 'A', cost: '1200', usefulLifeMonths: 12 })
      const b = await create({
        name: 'B',
        cost: '600',
        usefulLifeMonths: 6,
        acquiredAt: utc(2026, 9, 1, 5),
      })
      const c = await create({ name: 'C', cost: '300', usefulLifeMonths: 3 })
      expect(
        (await call('assets:dispose', { id: c.id, disposedAt: ACQ + 100, proceeds: '0' })).ok
      ).toBe(true)
      expect(await call('assets:runDepreciation', { through: '2026-09' })).toEqual({
        ok: true,
        posted: 3,
        assets: 1,
      })
      expect(await call('assets:runDepreciation', { through: '2026-11' })).toEqual({
        ok: true,
        posted: 4,
        assets: 2,
      })
      expect(await schedule(c.id)).toEqual([])
      expect((await schedule(b.id)).map((r) => (r as { period: string }).period)).toEqual([
        '2026-10',
        '2026-11',
      ])
      // Entries posted asset by asset (code order), month by month.
      const memos = (
        await backend.sql<{ memo: string }>(
          "SELECT memo FROM journal_entries WHERE ref_type = 'fixed_asset_depreciation' ORDER BY rowid"
        )
      ).map((r) => r.memo)
      expect(memos).toEqual([
        'Depreciation FA-0001 A 2026-07',
        'Depreciation FA-0001 A 2026-08',
        'Depreciation FA-0001 A 2026-09',
        'Depreciation FA-0001 A 2026-10',
        'Depreciation FA-0001 A 2026-11',
        'Depreciation FA-0002 B 2026-10',
        'Depreciation FA-0002 B 2026-11',
      ])
      expect(a.code).toBe('FA-0001')
    })

    it('rounds the monthly charge half-up and books the remainder in the final month', async () => {
      const a = await create({ name: 'Bor', cost: '100.05', usefulLifeMonths: 2 })
      const b = await create({
        name: 'Las',
        cost: '1000',
        salvageValue: '100',
        usefulLifeMonths: 7,
      })
      await call('assets:runDepreciation', { through: '2030-01' })
      expect((await schedule(a.id)).map((r) => (r as { amount: string }).amount)).toEqual([
        '50.0300',
        '50.0200',
      ])
      expect((await schedule(b.id)).map((r) => (r as { amount: string }).amount)).toEqual([
        '128.5700',
        '128.5700',
        '128.5700',
        '128.5700',
        '128.5700',
        '128.5700',
        '128.5800',
      ])
      expect((await call('assets:get', { id: b.id })).asset).toMatchObject({
        accumulated: '900.0000',
        bookValue: '100.0000',
        monthlyAmount: '128.5700',
        depreciatedThrough: '2027-01',
      })
    })

    it('clamps when the rounded charge runs ahead and stops at zero (no last month)', async () => {
      const a = await create({ name: 'Kecil', cost: '0.09', usefulLifeMonths: 6 })
      expect(await call('assets:runDepreciation', { through: '2030-01' })).toEqual({
        ok: true,
        posted: 5,
        assets: 1,
      })
      expect(await schedule(a.id)).toEqual([
        { period: '2026-07', amount: '0.0200', entry: NANOID, created_at: T0 },
        { period: '2026-08', amount: '0.0200', entry: NANOID, created_at: T0 },
        { period: '2026-09', amount: '0.0200', entry: NANOID, created_at: T0 },
        { period: '2026-10', amount: '0.0200', entry: NANOID, created_at: T0 },
        { period: '2026-11', amount: '0.0100', entry: NANOID, created_at: T0 },
      ])
      // TS quirk: the sixth month is never posted; later runs post nothing.
      expect(await call('assets:runDepreciation', { through: '2031-01' })).toEqual({
        ok: true,
        posted: 0,
        assets: 0,
      })
      expect((await call('assets:get', { id: a.id })).asset).toMatchObject({
        accumulated: '0.0900',
        bookValue: '0.0000',
        monthlyAmount: '0.0200',
        depreciatedThrough: '2026-11',
      })
    })

    it('takes the acquisition month in Jakarta time (UTC+7), whatever the machine zone', async () => {
      const late = await create({ name: 'Jan', acquiredAt: utc(2027, 1, 31, 16, 59, 59) })
      const early = await create({ name: 'Feb', acquiredAt: utc(2027, 1, 31, 17) })
      expect(await call('assets:runDepreciation', { through: '2027-02' })).toEqual({
        ok: true,
        posted: 1,
        assets: 1,
      })
      await call('assets:runDepreciation', { through: '2027-03' })
      expect(await schedule(late.id)).toMatchObject([{ period: '2027-02' }, { period: '2027-03' }])
      expect(await schedule(early.id)).toMatchObject([{ period: '2027-03' }])
      // December rolls into the next year; February ends on the 28th.
      const dec = await create({
        name: 'Des',
        acquiredAt: utc(2026, 11, 30, 17),
        usefulLifeMonths: 3,
      })
      await call('assets:runDepreciation', { through: '2027-03' })
      const rows = (await schedule(dec.id)) as Array<{ period: string; entry: string }>
      expect(rows.map((r) => r.period)).toEqual(['2027-01', '2027-02', '2027-03'])
      const ts = await backend.sql<{ ts_utc: number }>(
        `SELECT e.ts_utc FROM fixed_asset_depreciation d JOIN journal_entries e ON e.id = d.journal_entry_id
          WHERE d.asset_id = ? ORDER BY d.period`,
        [dec.id]
      )
      expect(ts.map((r) => r.ts_utc)).toEqual([
        utc(2027, 1, 31, 5),
        utc(2027, 2, 28, 5),
        utc(2027, 3, 31, 5),
      ])
    })

    it('a closed month rolls back the whole run (PERIOD_CLOSED)', async () => {
      // FA-0001 posts Oct..Dec (open) before FA-0002 hits July (closed).
      await create({ name: 'Baru', acquiredAt: utc(2026, 9, 10, 5), cost: '900' })
      await create({ name: 'Lama', cost: '900' })
      await call('accounting:closePeriod', { closedThroughDate: '2026-08-15' })
      const before = await counts()
      expect(await call('assets:runDepreciation', { through: '2026-12' })).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: 'period_closed: 2026-07-31T05:00:00.000Z is on/before closed date 2026-08-15',
      })
      expect(await counts()).toEqual(before)
      await call('accounting:closePeriod', { closedThroughDate: null })
      expect(await call('assets:runDepreciation', { through: '2026-12' })).toEqual({
        ok: true,
        posted: 6,
        assets: 2,
      })
    })

    it('an inactive expense account answers ACCOUNT_INVALID and rolls back', async () => {
      await create({ name: 'X' })
      await backend.exec("UPDATE chart_of_accounts SET is_active = 0 WHERE code = '5950'")
      const before = await counts()
      expect(await call('assets:runDepreciation', { through: '2026-12' })).toEqual({
        ok: false,
        code: 'ACCOUNT_INVALID',
        message: `account_inactive: ${await idOf('5950')}`,
      })
      expect(await counts()).toEqual(before)
    })

    it('rejects malformed requests', async () => {
      await expectInvalid('assets:runDepreciation', [
        null,
        {},
        { through: '' },
        { through: '2027-13' },
        { through: '2027-00' },
        { through: '2027-1' },
        { through: '27-01' },
        { through: '2027-01-01' },
        { through: 202701 },
      ])
    })
  })

  // ── assets:dispose ───────────────────────────────────────────────────────

  describe('assets:dispose', () => {
    it('catches up depreciation to the month before, then books a gain', async () => {
      const a = await create({ name: 'Truk', cost: '1200', usefulLifeMonths: 12 })
      await backend.setNow(T0 + 45)
      const disposedAt = utc(2026, 10, 20, 5)
      const res = await call('assets:dispose', {
        id: a.id,
        disposedAt,
        proceeds: '1000',
        cashAccountCode: '1100',
      })
      const expected = shape({
        id: a.id,
        code: 'FA-0001',
        name: 'Truk',
        cost: '1200.0000',
        usefulLifeMonths: 12,
        status: 'disposed',
        disposedAt,
        disposalProceeds: '1000.0000',
        accumulated: '300.0000',
        bookValue: '0.0000',
        depreciatedThrough: '2026-09',
        monthlyAmount: '100.0000',
      })
      expect(res).toEqual({ ok: true, asset: expected })
      expect(Object.keys(res.asset as object)).toEqual(ASSET_KEYS)

      const entries = await journal()
      expect(entries.map((e) => [e.memo, e.ts_utc])).toEqual([
        ['Depreciation FA-0001 Truk 2026-07', monthEnd(2026, 7)],
        ['Depreciation FA-0001 Truk 2026-08', monthEnd(2026, 8)],
        ['Depreciation FA-0001 Truk 2026-09', monthEnd(2026, 9)],
        ['Disposal FA-0001 Truk', disposedAt],
      ])
      const disposal = entries[3]
      const at = T0 + 45
      expect(disposal).toEqual({
        id: NANOID,
        ts_utc: disposedAt,
        memo: 'Disposal FA-0001 Truk',
        ref_type: 'fixed_asset_disposal',
        ref_id: a.id,
        posted_by_user_id: rootId,
        deleted_at: null,
        created_at: at,
        lines: [
          { ...line('1100', '1000.0000', '0.0000'), createdAt: at },
          { ...line('1600', '0.0000', '1200.0000'), createdAt: at },
          { ...line('1690', '300.0000', '0.0000'), createdAt: at },
          { ...line('4300', '0.0000', '100.0000'), createdAt: at },
        ],
      })
      expect(
        await backend.sql(
          'SELECT status, disposed_at, disposal_proceeds, disposal_entry_id, updated_at FROM fixed_assets'
        )
      ).toEqual([
        {
          status: 'disposed',
          disposed_at: disposedAt,
          disposal_proceeds: '1000.0000',
          disposal_entry_id: disposal?.id,
          updated_at: T0 + 45,
        },
      ])
      expect((await auditRows('fixed_asset')).slice(1)).toEqual([
        {
          actor: rootId,
          entityId: a.id,
          action: 'update',
          before: null,
          after: expected,
          ts: T0 + 45,
        },
      ])
      // The catch-up writes no fixed_asset_depreciation audit row.
      expect(await auditRows('fixed_asset_depreciation')).toEqual([])
      expect(await auditRows('journal_entry')).toHaveLength(4)
    })

    it('scrapping for nothing books the whole cost as a loss, dropping zero lines', async () => {
      const a = await create({ name: 'Printer', cost: '750.5' })
      const res = await call('assets:dispose', { id: a.id, disposedAt: ACQ + 3600, proceeds: '0' })
      expect(res).toMatchObject({
        ok: true,
        asset: {
          status: 'disposed',
          disposalProceeds: '0.0000',
          accumulated: '0.0000',
          bookValue: '0.0000',
          depreciatedThrough: null,
        },
      })
      const entries = await journal()
      expect(entries.map((e) => e.lines)).toEqual([
        [line('1600', '0.0000', '750.5000'), line('5960', '750.5000', '0.0000')],
      ])
      // A scrap needs no cash account and registers no Kas / Bank.
      expect(await count('cash_accounts')).toBe(0)
    })

    it('sale at book value: no gain or loss line; partial loss with large values', async () => {
      const a = await create({ name: 'A', cost: '1200', usefulLifeMonths: 12 })
      await call('assets:dispose', {
        id: a.id,
        disposedAt: utc(2026, 8, 5, 12),
        proceeds: '1100',
        cashAccountCode: '1110',
      })
      const b = await create({
        name: 'B',
        cost: '999999999999.9999',
        salvageValue: '0',
        usefulLifeMonths: 600,
      })
      await call('assets:dispose', {
        id: b.id,
        disposedAt: utc(2026, 8, 5, 12),
        proceeds: '500000000000',
        cashAccountCode: '1100',
      })
      const entries = (await journal()).filter((e) => e.ref_type === 'fixed_asset_disposal')
      expect(entries.map((e) => e.lines)).toEqual([
        [
          line('1110', '1100.0000', '0.0000'),
          line('1600', '0.0000', '1200.0000'),
          line('1690', '100.0000', '0.0000'),
        ],
        [
          line('1100', '500000000000.0000', '0.0000'),
          line('1600', '0.0000', '999999999999.9999'),
          line('1690', '1666666666.6700', '0.0000'),
          line('5960', '498333333333.3299', '0.0000'),
        ],
      ])
      expect(
        await backend.sql('SELECT code, disposal_proceeds FROM fixed_assets ORDER BY code')
      ).toEqual([
        { code: 'FA-0001', disposal_proceeds: '1100.0000' },
        { code: 'FA-0002', disposal_proceeds: '500000000000.0000' },
      ])
    })

    it('proceeds past 4 dp can unbalance the entry: the handler throws (TS quirk)', async () => {
      // The cash line is rounded (…0.0001) but the loss is taken from the
      // unrounded proceeds, so debits exceed credits by 0.0001.
      const a = await create({ name: 'B', cost: '999999999999.9999', usefulLifeMonths: 600 })
      await call('accounting:closePeriod', { closedThroughDate: null })
      expect(await count('cash_accounts')).toBe(0)
      await call('cashAccounts:list', {})
      const before = await counts()
      expect(
        await invokeOutcome(
          backend,
          'assets:dispose',
          {
            id: a.id,
            disposedAt: utc(2026, 8, 5, 12),
            proceeds: '500000000000.00005',
            cashAccountCode: '1100',
          },
          ADMIN_WINDOW
        )
      ).toEqual({
        kind: 'failure',
        message: 'unbalanced_journal: IDR debit=1000000000000.0000 credit=999999999999.9999',
      })
      // The catch-up month is rolled back with it.
      expect(await counts()).toEqual(before)
      expect(await backend.sql('SELECT status FROM fixed_assets')).toEqual([{ status: 'active' }])
    })

    it('keeps months already posted after the disposal month (TS quirk)', async () => {
      const a = await create({ name: 'A', cost: '1200', usefulLifeMonths: 12 })
      await call('assets:runDepreciation', { through: '2026-12' })
      const res = await call('assets:dispose', {
        id: a.id,
        disposedAt: utc(2026, 10, 20, 5),
        proceeds: '500',
        cashAccountCode: '1100',
      })
      expect(res).toMatchObject({
        ok: true,
        asset: { accumulated: '600.0000', depreciatedThrough: '2026-12' },
      })
      const disposal = (await journal()).find((e) => e.ref_type === 'fixed_asset_disposal')
      expect(disposal?.lines).toEqual([
        line('1100', '500.0000', '0.0000'),
        line('1600', '0.0000', '1200.0000'),
        line('1690', '600.0000', '0.0000'),
        line('5960', '100.0000', '0.0000'),
      ])
    })

    it('checks the asset, its status, the date, then the cash account; writes nothing', async () => {
      const a = await create({ name: 'A' })
      const done = await create({ name: 'B' })
      await call('assets:dispose', { id: done.id, disposedAt: ACQ, proceeds: '0' })
      const before = await counts()
      const cases: Array<[Record<string, unknown>, Envelope]> = [
        [
          { id: 'nope', disposedAt: ACQ, proceeds: '0' },
          { ok: false, code: 'ASSET_NOT_FOUND', message: 'asset_not_found: nope' },
        ],
        [
          { id: done.id, disposedAt: ACQ - 10, proceeds: '1' },
          { ok: false, code: 'ASSET_CONFLICT', message: 'asset_already_disposed' },
        ],
        [
          { id: a.id, disposedAt: ACQ - 1, proceeds: '1' },
          invalidInput('disposal_before_acquisition'),
        ],
        [{ id: a.id, disposedAt: ACQ, proceeds: '1' }, invalidInput('cash_account_required')],
        [
          { id: a.id, disposedAt: ACQ, proceeds: '0.0001', cashAccountCode: null },
          invalidInput('cash_account_required'),
        ],
      ]
      for (const [payload, envelope] of cases) {
        expect(await call('assets:dispose', payload)).toEqual(envelope)
      }
      expect(await counts()).toEqual(before)
      expect(await count('cash_accounts')).toBe(0)
      // A non-cash code is refused too (after registering Kas / Bank, TS quirk).
      expect(
        await call('assets:dispose', {
          id: a.id,
          disposedAt: ACQ,
          proceeds: '1',
          cashAccountCode: '1600',
        })
      ).toEqual(invalidInput('cash_account_required'))
      expect(await count('cash_accounts')).toBe(2)
      expect(await counts()).toEqual(before)
      // Disposing on the acquisition second itself is allowed.
      expect((await call('assets:dispose', { id: a.id, disposedAt: ACQ, proceeds: '0' })).ok).toBe(
        true
      )
    })

    it('a closed period rolls back the catch-up and the disposal', async () => {
      const a = await create({ name: 'A', cost: '1200', usefulLifeMonths: 12 })
      await call('accounting:closePeriod', { closedThroughDate: '2026-10-25' })
      const before = await counts()
      expect(
        await call('assets:dispose', {
          id: a.id,
          disposedAt: utc(2026, 10, 20, 5),
          proceeds: '0',
        })
      ).toEqual({
        ok: false,
        code: 'PERIOD_CLOSED',
        message: 'period_closed: 2026-07-31T05:00:00.000Z is on/before closed date 2026-10-25',
      })
      expect(await counts()).toEqual(before)
      expect(await backend.sql('SELECT status FROM fixed_assets')).toEqual([{ status: 'active' }])
    })

    it('rejects malformed requests', async () => {
      const ok = { id: 'x', disposedAt: ACQ, proceeds: '0' }
      await expectInvalid('assets:dispose', [
        null,
        {},
        { ...ok, id: '' },
        { disposedAt: ACQ, proceeds: '0' },
        { id: 'x', proceeds: '0' },
        { id: 'x', disposedAt: ACQ },
        { ...ok, disposedAt: -1 },
        { ...ok, disposedAt: 1.5 },
        { ...ok, proceeds: '-1' },
        { ...ok, proceeds: 0 },
        { ...ok, proceeds: 'abc' },
        { ...ok, cashAccountCode: '11' },
        { ...ok, cashAccountCode: 'x100' },
      ])
    })
  })

  // ── assets:list / assets:get ─────────────────────────────────────────────

  describe('assets:list / assets:get', () => {
    it('lists by code with live totals; empty register is an empty list', async () => {
      expect(await call('assets:list', {}, STAFF_WINDOW)).toEqual({ ok: true, assets: [] })
      const b = await create({ name: 'Beta', cost: '1200', usefulLifeMonths: 12 })
      const a = await create({ name: 'Alpha', cost: '600', usefulLifeMonths: 6 })
      await backend.exec("UPDATE fixed_assets SET code = 'FA-0000' WHERE id = ?", [a.id])
      await call('assets:runDepreciation', { through: '2026-08' })
      await call('assets:dispose', { id: b.id, disposedAt: utc(2026, 9, 15, 5), proceeds: '0' })
      const res = await call('assets:list', {}, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        assets: [
          shape({
            id: a.id,
            code: 'FA-0000',
            name: 'Alpha',
            cost: '600.0000',
            usefulLifeMonths: 6,
            accumulated: '200.0000',
            bookValue: '400.0000',
            depreciatedThrough: '2026-08',
            monthlyAmount: '100.0000',
          }),
          shape({
            id: b.id,
            code: 'FA-0001',
            name: 'Beta',
            cost: '1200.0000',
            usefulLifeMonths: 12,
            status: 'disposed',
            disposedAt: utc(2026, 9, 15, 5),
            disposalProceeds: '0.0000',
            accumulated: '200.0000',
            bookValue: '0.0000',
            depreciatedThrough: '2026-08',
            monthlyAmount: '100.0000',
          }),
        ],
      })
      expect(Object.keys(res)).toEqual(['ok', 'assets'])
    })

    it('get adds the posted schedule in period order', async () => {
      const a = await create({ name: 'Mesin' })
      await call('assets:runDepreciation', { through: '2026-08' })
      const entries = await journal()
      const res = await call('assets:get', { id: a.id }, STAFF_WINDOW)
      expect(res).toEqual({
        ok: true,
        asset: {
          ...shape({
            id: a.id,
            code: 'FA-0001',
            name: 'Mesin',
            accumulated: '666.6600',
            bookValue: '333.3400',
            depreciatedThrough: '2026-08',
          }),
          schedule: [
            { period: '2026-07', amount: '333.3300', journalEntryId: entries[0]?.id },
            { period: '2026-08', amount: '333.3300', journalEntryId: entries[1]?.id },
          ],
        },
      })
      expect(Object.keys(res.asset as object)).toEqual([...ASSET_KEYS, 'schedule'])
      expect(
        Object.keys(((res.asset as { schedule: object[] }).schedule[0] ?? {}) as object)
      ).toEqual(['period', 'amount', 'journalEntryId'])
    })

    it('get answers ASSET_NOT_FOUND; both validate', async () => {
      expect(await call('assets:get', { id: 'missing' })).toEqual({
        ok: false,
        code: 'ASSET_NOT_FOUND',
        message: 'asset_not_found: missing',
      })
      await expectInvalid('assets:get', [null, {}, { id: '' }, { id: 7 }])
      await expectInvalid('assets:list', [null, 'x', 5])
    })
  })

  // ── access ───────────────────────────────────────────────────────────────

  describe('access', () => {
    it('every channel needs a signed-in window', async () => {
      for (const channel of CHANNELS) {
        expect(await call(channel, SAMPLE[channel], GUEST_WINDOW)).toEqual({
          ok: false,
          code: 'UNAUTHENTICATED',
          reason: 'UNAUTHENTICATED',
          message: `Sign in required for "${channel}"`,
        })
      }
    })

    it('runDepreciation and dispose are admin only; staff may read, create and update', async () => {
      const a = await create({ name: 'A' })
      const before = await counts()
      for (const [channel, payload] of [
        ['assets:runDepreciation', { through: '2027-01' }],
        ['assets:dispose', { id: a.id, disposedAt: ACQ, proceeds: '0' }],
      ] as const) {
        expect(await call(channel, payload, STAFF_WINDOW)).toEqual({
          ok: false,
          code: 'FORBIDDEN',
          reason: 'FORBIDDEN',
          message: `Administrator role required for "${channel}"`,
        })
      }
      expect(await counts()).toEqual(before)
      expect((await call('assets:list', {}, STAFF_WINDOW)).ok).toBe(true)
      expect((await call('assets:get', { id: a.id }, STAFF_WINDOW)).ok).toBe(true)
    })

    it('every channel passes the guard', async () => {
      const a = await create({ name: 'A' })
      for (const channel of CHANNELS) {
        const payload =
          channel === 'assets:get' || channel === 'assets:update' || channel === 'assets:dispose'
            ? { ...(SAMPLE[channel] as object), id: a.id }
            : SAMPLE[channel]
        const res = await call(channel, payload)
        expect(['FORBIDDEN', 'UNAUTHENTICATED'], channel).not.toContain(res.code)
      }
    })
  })
})
