/**
 * Fixed assets (module `assets`).
 *
 * Register: cost, salvage value and useful life (months). Optionally the
 * purchase is booked at registration — Dr the asset account / Cr the
 * funding account (a cash / bank account, or 3100 Modal for assets
 * brought into the business); without a funding account the purchase is
 * assumed to be in the books already.
 *
 * Depreciation: straight line, (cost − salvage) / life per month,
 * starting the month after acquisition. `runDepreciation(through)` posts
 * each missing month up to `through` for every active asset — Dr 5950
 * Beban Penyusutan / Cr 1690 Akumulasi Penyusutan, dated the last day of
 * the month — one journal entry per asset-month, so a closed period
 * stops the run instead of being skipped. The final month takes the
 * rounding remainder, so the total is exactly cost − salvage.
 *
 * Disposal: depreciates up to the month before, then Dr Akumulasi + Dr
 * the cash account (proceeds) / Cr the asset at cost; the difference is
 * a gain (4300 Pendapatan Lain-lain) or a loss (5960 Rugi Pelepasan Aset).
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { postJournalEntry, requireSystemAccount } from '../accounting/service'
import { money } from '../accounting/tax'
import { audit } from '../audit/writer'
import { getCurrentActorUserId } from '../auth/actor-context'
import { cashAccountIdForCode } from '../bank/service'
import { getDb } from '../db/connection'
import { toDecimal } from '../fx/rates'
import { baseCurrency, regionTimezone } from '../region/service'

export const ASSET_ACCOUNT_CODES = {
  asset: '1600',
  accumulated: '1690',
  expense: '5950',
  gain: '4300',
  loss: '5960',
  equity: '3100',
} as const

export class AssetError extends Error {
  constructor(
    readonly code: 'ASSET_NOT_FOUND' | 'ASSET_INVALID_INPUT' | 'ASSET_CONFLICT',
    message: string
  ) {
    super(message)
    this.name = 'AssetError'
  }
}

export interface FixedAsset {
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
  /** Depreciation posted so far. */
  accumulated: string
  /** cost − accumulated (0 once disposed). */
  bookValue: string
  /** Last posted period ('YYYY-MM') or null. */
  depreciatedThrough: string | null
  /** Monthly charge (the last month may differ by rounding). */
  monthlyAmount: string
}

export interface DepreciationRow {
  period: string
  amount: string
  journalEntryId: string
}

const nowUtc = () => Math.floor(Date.now() / 1000)
const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/

/** `YYYY-MM` of a timestamp in the region's time zone. */
export function periodOf(tsUtc: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: regionTimezone(),
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date(tsUtc * 1000))
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '1970'
  return `${part('year')}-${part('month')}`
}

function addMonths(period: string, n: number): string {
  const m = PERIOD_RE.exec(period)
  if (!m) throw new AssetError('ASSET_INVALID_INPUT', `invalid_period: ${period}`)
  const total = Number(m[1]) * 12 + Number(m[2]) - 1 + n
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`
}

/** Noon (Jakarta) on the last day of a period, as unix seconds. */
export function periodEndUtc(period: string): number {
  const m = PERIOD_RE.exec(period)
  if (!m) throw new AssetError('ASSET_INVALID_INPUT', `invalid_period: ${period}`)
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]), 0, 5) / 1000)
}

interface AssetRow {
  id: string
  code: string
  name: string
  category: string | null
  acquired_at: number
  cost: string
  salvage_value: string
  useful_life_months: number
  asset_account_id: string
  accumulated_account_id: string
  expense_account_id: string
  status: string
  disposed_at: number | null
  disposal_proceeds: string | null
  notes: string | null
}

const ASSET_COLUMNS =
  'id, code, name, category, acquired_at, cost, salvage_value, useful_life_months, asset_account_id, accumulated_account_id, expense_account_id, status, disposed_at, disposal_proceeds, notes'

function depreciable(r: AssetRow): Decimal {
  return toDecimal(r.cost).minus(toDecimal(r.salvage_value))
}

function monthly(r: AssetRow): Decimal {
  return depreciable(r).div(r.useful_life_months).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
}

function postedRows(assetId: string): DepreciationRow[] {
  return (
    getDb()
      .prepare(
        'SELECT period, amount, journal_entry_id FROM fixed_asset_depreciation WHERE asset_id = ? ORDER BY period ASC'
      )
      .all(assetId) as Array<{ period: string; amount: string; journal_entry_id: string }>
  ).map((r) => ({ period: r.period, amount: r.amount, journalEntryId: r.journal_entry_id }))
}

function toShape(r: AssetRow): FixedAsset {
  const rows = postedRows(r.id)
  const accumulated = rows.reduce((s, x) => s.plus(toDecimal(x.amount)), new Decimal(0))
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    category: r.category,
    acquiredAt: r.acquired_at,
    cost: money(toDecimal(r.cost)),
    salvageValue: money(toDecimal(r.salvage_value)),
    usefulLifeMonths: r.useful_life_months,
    status: r.status === 'disposed' ? 'disposed' : 'active',
    disposedAt: r.disposed_at,
    disposalProceeds: r.disposal_proceeds,
    notes: r.notes,
    accumulated: money(accumulated),
    bookValue: money(
      r.status === 'disposed' ? new Decimal(0) : toDecimal(r.cost).minus(accumulated)
    ),
    depreciatedThrough: rows.at(-1)?.period ?? null,
    monthlyAmount: money(monthly(r)),
  }
}

function readRow(id: string): AssetRow {
  const row = getDb().prepare(`SELECT ${ASSET_COLUMNS} FROM fixed_assets WHERE id = ?`).get(id) as
    | AssetRow
    | undefined
  if (!row) throw new AssetError('ASSET_NOT_FOUND', `asset_not_found: ${id}`)
  return row
}

export function listAssets(): FixedAsset[] {
  return (
    getDb()
      .prepare(`SELECT ${ASSET_COLUMNS} FROM fixed_assets ORDER BY code ASC`)
      .all() as AssetRow[]
  ).map(toShape)
}

export function getAsset(id: string): FixedAsset & { schedule: DepreciationRow[] } {
  const row = readRow(id)
  return { ...toShape(row), schedule: postedRows(id) }
}

function positive(value: string, field: string, allowZero = false): Decimal {
  let d: Decimal
  try {
    d = toDecimal(value)
  } catch {
    throw new AssetError('ASSET_INVALID_INPUT', `invalid_${field}: ${value}`)
  }
  if (!d.isFinite() || d.isNegative() || (!allowZero && d.isZero())) {
    throw new AssetError('ASSET_INVALID_INPUT', `invalid_${field}: ${value}`)
  }
  return d
}

function nextCode(): string {
  const rows = getDb()
    .prepare("SELECT code FROM fixed_assets WHERE code LIKE 'FA-%'")
    .all() as Array<{
    code: string
  }>
  const max = rows.reduce((m, r) => Math.max(m, Number(r.code.slice(3)) || 0), 0)
  return `FA-${String(max + 1).padStart(4, '0')}`
}

/**
 * Register an asset. `fundingAccountCode` books the purchase now: a cash
 * / bank account code (paid), or '3100' (brought in as owner's capital).
 */
export function createAsset(input: {
  name: string
  category?: string | null
  acquiredAt: number
  cost: string
  salvageValue?: string
  usefulLifeMonths: number
  fundingAccountCode?: string | null
  notes?: string | null
}): FixedAsset {
  const name = input.name.trim()
  if (!name) throw new AssetError('ASSET_INVALID_INPUT', 'name_required')
  const cost = positive(input.cost, 'cost')
  const salvage = positive(input.salvageValue ?? '0', 'salvage_value', true)
  if (salvage.gte(cost)) throw new AssetError('ASSET_INVALID_INPUT', 'salvage_not_below_cost')
  if (
    !Number.isInteger(input.usefulLifeMonths) ||
    input.usefulLifeMonths < 1 ||
    input.usefulLifeMonths > 600
  ) {
    throw new AssetError('ASSET_INVALID_INPUT', `invalid_useful_life: ${input.usefulLifeMonths}`)
  }
  let fundingAccountId: string | null = null
  if (input.fundingAccountCode) {
    fundingAccountId =
      input.fundingAccountCode === ASSET_ACCOUNT_CODES.equity
        ? requireSystemAccount(ASSET_ACCOUNT_CODES.equity)
        : cashAccountIdForCode(input.fundingAccountCode)
    if (fundingAccountId === null) {
      throw new AssetError(
        'ASSET_INVALID_INPUT',
        `invalid_funding_account: ${input.fundingAccountCode}`
      )
    }
  }
  const db = getDb()
  const id = nanoid()
  const now = nowUtc()
  db.transaction(() => {
    const assetAccount = requireSystemAccount(ASSET_ACCOUNT_CODES.asset)
    let entryId: string | null = null
    if (fundingAccountId) {
      const amount = money(cost)
      entryId = postJournalEntry({
        tsUtc: input.acquiredAt,
        memo: `Fixed asset ${name}`,
        refType: 'fixed_asset',
        refId: id,
        postedByUserId: getCurrentActorUserId(),
        lines: [
          { accountId: assetAccount, debit: amount, credit: '0', currencyCode: baseCurrency(db) },
          {
            accountId: fundingAccountId,
            debit: '0',
            credit: amount,
            currencyCode: baseCurrency(db),
          },
        ],
      }).id
    }
    db.prepare(
      `INSERT INTO fixed_assets (id, code, name, category, acquired_at, cost, salvage_value, useful_life_months,
         asset_account_id, accumulated_account_id, expense_account_id, acquisition_entry_id, status, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`
    ).run(
      id,
      nextCode(),
      name,
      input.category?.trim() || null,
      Math.trunc(input.acquiredAt),
      money(cost),
      money(salvage),
      input.usefulLifeMonths,
      assetAccount,
      requireSystemAccount(ASSET_ACCOUNT_CODES.accumulated),
      requireSystemAccount(ASSET_ACCOUNT_CODES.expense),
      entryId,
      input.notes?.trim() || null,
      now,
      now
    )
  })()
  const created = toShape(readRow(id))
  audit({ entity: 'fixed_asset', entityId: id, action: 'create', after: created })
  return created
}

/** Rename / recategorise / annotate (the numbers are fixed once registered). */
export function updateAsset(input: {
  id: string
  name?: string
  category?: string | null
  notes?: string | null
}): FixedAsset {
  const before = readRow(input.id)
  const name = input.name === undefined ? before.name : input.name.trim()
  if (!name) throw new AssetError('ASSET_INVALID_INPUT', 'name_required')
  getDb()
    .prepare(
      'UPDATE fixed_assets SET name = ?, category = ?, notes = ?, updated_at = ? WHERE id = ?'
    )
    .run(
      name,
      input.category === undefined ? before.category : input.category?.trim() || null,
      input.notes === undefined ? before.notes : input.notes?.trim() || null,
      nowUtc(),
      input.id
    )
  const after = toShape(readRow(input.id))
  audit({
    entity: 'fixed_asset',
    entityId: input.id,
    action: 'update',
    before: toShape(before),
    after,
  })
  return after
}

/** Post the missing months of one asset up to `through` (inclusive). */
function depreciateAsset(row: AssetRow, through: string): number {
  const db = getDb()
  const rows = postedRows(row.id)
  const done = rows.length
  let posted = rows.reduce((s, x) => s.plus(toDecimal(x.amount)), new Decimal(0))
  const total = depreciable(row)
  const first = addMonths(periodOf(row.acquired_at), 1)
  const per = monthly(row)
  let count = 0
  for (let i = done; i < row.useful_life_months; i++) {
    const period = addMonths(first, i)
    if (period > through) break
    const last = i === row.useful_life_months - 1
    const amount = last ? total.minus(posted) : Decimal.min(per, total.minus(posted))
    if (amount.lte(0)) break
    const value = money(amount)
    const entry = postJournalEntry({
      tsUtc: periodEndUtc(period),
      memo: `Depreciation ${row.code} ${row.name} ${period}`,
      refType: 'fixed_asset_depreciation',
      refId: row.id,
      postedByUserId: getCurrentActorUserId(),
      lines: [
        {
          accountId: row.expense_account_id,
          debit: value,
          credit: '0',
          currencyCode: baseCurrency(db),
        },
        {
          accountId: row.accumulated_account_id,
          debit: '0',
          credit: value,
          currencyCode: baseCurrency(db),
        },
      ],
    })
    db.prepare(
      'INSERT INTO fixed_asset_depreciation (id, asset_id, period, amount, journal_entry_id, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(nanoid(), row.id, period, value, entry.id, nowUtc())
    posted = posted.plus(amount)
    count += 1
  }
  return count
}

/**
 * Post every active asset's missing depreciation up to `through`
 * ('YYYY-MM', inclusive). All or nothing: a closed period rolls the
 * whole run back (PERIOD_CLOSED).
 */
export function runDepreciation(input: { through: string }): { posted: number; assets: number } {
  if (!PERIOD_RE.test(input.through)) {
    throw new AssetError('ASSET_INVALID_INPUT', `invalid_period: ${input.through}`)
  }
  const db = getDb()
  let posted = 0
  let assets = 0
  db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT ${ASSET_COLUMNS} FROM fixed_assets WHERE status = 'active' ORDER BY code ASC`
      )
      .all() as AssetRow[]
    for (const row of rows) {
      const n = depreciateAsset(row, input.through)
      posted += n
      if (n > 0) assets += 1
    }
  })()
  if (posted > 0) {
    audit({
      entity: 'fixed_asset_depreciation',
      entityId: input.through,
      action: 'create',
      after: { through: input.through, posted, assets },
    })
  }
  return { posted, assets }
}

/**
 * Dispose of (sell or scrap) an asset on `disposedAt`. Depreciation is
 * brought up to the month before; proceeds (0 for scrapping) go into
 * `cashAccountCode`.
 */
export function disposeAsset(input: {
  id: string
  disposedAt: number
  proceeds: string
  cashAccountCode?: string | null
}): FixedAsset {
  const row = readRow(input.id)
  if (row.status !== 'active') throw new AssetError('ASSET_CONFLICT', 'asset_already_disposed')
  if (input.disposedAt < row.acquired_at) {
    throw new AssetError('ASSET_INVALID_INPUT', 'disposal_before_acquisition')
  }
  const proceeds = positive(input.proceeds, 'proceeds', true)
  let cashId: string | null = null
  if (proceeds.gt(0)) {
    cashId = input.cashAccountCode ? cashAccountIdForCode(input.cashAccountCode) : null
    if (cashId === null) throw new AssetError('ASSET_INVALID_INPUT', 'cash_account_required')
  }
  const db = getDb()
  db.transaction(() => {
    depreciateAsset(row, addMonths(periodOf(input.disposedAt), -1))
    const accumulated = postedRows(row.id).reduce(
      (s, x) => s.plus(toDecimal(x.amount)),
      new Decimal(0)
    )
    const cost = toDecimal(row.cost)
    const result = proceeds.plus(accumulated).minus(cost) // > 0 gain, < 0 loss
    const line = (accountId: string, debit: Decimal, credit: Decimal) => ({
      accountId,
      debit: money(debit),
      credit: money(credit),
      currencyCode: baseCurrency(),
    })
    const zero = new Decimal(0)
    const lines = [
      line(row.accumulated_account_id, accumulated, zero),
      line(row.asset_account_id, zero, cost),
    ]
    if (cashId && proceeds.gt(0)) lines.push(line(cashId, proceeds, zero))
    if (result.gt(0)) lines.push(line(requireSystemAccount(ASSET_ACCOUNT_CODES.gain), zero, result))
    if (result.lt(0))
      lines.push(line(requireSystemAccount(ASSET_ACCOUNT_CODES.loss), result.abs(), zero))
    const entry = postJournalEntry({
      tsUtc: input.disposedAt,
      memo: `Disposal ${row.code} ${row.name}`,
      refType: 'fixed_asset_disposal',
      refId: row.id,
      postedByUserId: getCurrentActorUserId(),
      lines: lines.filter((l) => l.debit !== '0.0000' || l.credit !== '0.0000'),
    })
    db.prepare(
      "UPDATE fixed_assets SET status = 'disposed', disposed_at = ?, disposal_proceeds = ?, disposal_entry_id = ?, updated_at = ? WHERE id = ? AND status = 'active'"
    ).run(input.disposedAt, money(proceeds), entry.id, nowUtc(), row.id)
  })()
  const after = toShape(readRow(row.id))
  audit({ entity: 'fixed_asset', entityId: row.id, action: 'update', after })
  return after
}
