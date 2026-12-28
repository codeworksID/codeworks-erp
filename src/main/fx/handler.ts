/**
 * FX IPC handlers — list + manual refresh (plan todo 26).
 *
 * `fx:listRates` is a thin read of the `fx_rates` table (newest
 * first). `fx:refresh` delegates to the existing
 * `refreshFxRates()` (todo 11) so the Settings ▸ FX Rates tab can
 * trigger a manual refresh without touching main-side internals.
 *
 * The renderer only needs `{ rowsWritten, source }` for the toast —
 * the fresh rows it reads via the follow-up `fx:listRates` after the
 * await resolves. No raw error envelope: the existing `refreshFxRates`
 * already throws on a non-stub provider (the plan's `not_implemented`
 * guard); that error propagates through the IPC layer as a
 * rejected promise and the renderer catches it for a red toast.
 *
 * Audit: refresh is a write that mutates a financial reference table.
 * Each refresh emits an `audit_log` row
 * (`entity='fx_rates'`, `action='update'`, `entity_id='refresh'`)
 * with the `{ rowsWritten, source, asOfUtc }` snapshot. This is the
 * first FX-touching audit verb; the existing audit CHECK already
 * permits `update` for any entity so no schema change is needed.
 */
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'
import { baseCurrency } from '../region/service'
import { findRateToBase, refreshFxRates, type SetManualRateResult, setManualRate } from './rates'

export interface FxRateRow {
  id: string
  baseCurrency: string
  quoteCurrency: string
  rate: string
  asOfUtc: number
  source: string | null
}

interface FxRateDbRow {
  id: string
  base_currency: string
  quote_currency: string
  rate: string
  as_of_utc: number
  source: string | null
}

function toRate(row: FxRateDbRow): FxRateRow {
  return {
    id: row.id,
    baseCurrency: row.base_currency,
    quoteCurrency: row.quote_currency,
    rate: row.rate,
    asOfUtc: row.as_of_utc,
    source: row.source,
  }
}

/**
 * Return the most recent `fx_rates` rows (newest first).
 * `limit` is bounded by the IPC schema (max 500) so a runaway
 * call can't pull the whole table.
 */
export function handleFxListRates(input: { limit?: number }): FxRateRow[] {
  const db = getDb()
  const limit = input.limit ?? 100
  const rows = db
    .prepare(
      'SELECT id, base_currency, quote_currency, rate, as_of_utc, source FROM fx_rates ORDER BY as_of_utc DESC, id ASC LIMIT ?'
    )
    .all(limit) as FxRateDbRow[]
  return rows.map(toRate)
}

/**
 * Trigger a manual FX refresh. Returns the refresh summary
 * (`{ ok, rowsWritten, source }`) the renderer uses for its toast.
 *
 * The audit row records the refresh intent + outcome so the audit
 * trail captures who last refreshed rates and when.
 */
export async function handleFxRefresh(input: {
  actorUserId?: string | null
}): Promise<{ ok: true; rowsWritten: number; source: string }> {
  const result = await refreshFxRates()
  audit({
    actorUserId: input.actorUserId ?? null,
    entity: 'fx_rates',
    entityId: 'refresh',
    action: 'update',
    before: null,
    after: { rowsWritten: result.rowsWritten, source: result.source },
  })
  return result
}

/**
 * Admin-only `fx:setRate`: record a manual exchange rate so foreign-
 * currency documents can resolve `fx_rate_locked` (no provider in V1).
 * Audited as `fx_rates/create` with the stored row.
 */
export function handleFxSetRate(input: {
  base: string
  quote: string
  rate: string
  date?: string | undefined
}): SetManualRateResult {
  const result = setManualRate(input)
  if (result.ok) {
    audit({
      actorUserId: null,
      entity: 'fx_rates',
      entityId: result.rate.id,
      action: 'create',
      before: null,
      after: result.rate,
    })
  }
  return result
}

/** `fx:quote` — the rate a new document in `currency` would lock now. */
export function handleFxQuote(input: { currency: string }): {
  ok: true
  currency: string
  baseCurrency: string
  rate: string | null
  asOfUtc: number | null
  source: string | null
} {
  const currency = input.currency.trim().toUpperCase()
  const found = findRateToBase(currency)
  return {
    ok: true,
    currency,
    baseCurrency: baseCurrency(),
    rate: found?.rate ?? null,
    asOfUtc: found ? found.asOfUtc : null,
    source: found?.source ?? null,
  }
}
