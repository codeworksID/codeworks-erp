/**
 * Currency arithmetic + FX refresh (plan todo 11).
 *
 * All monetary math runs through decimal.js — rates and amounts are
 * TEXT in the DB and Decimal in memory, never binary floats.
 *
 * RATE SEMANTICS (locked; Wave-3 sales/purchasing/accounting todos
 * 19/20/22 consume this):
 *
 *   `fx_rates.rate` = "how many quote_currency per 1 base_currency".
 *
 *   e.g. a row (base USD → quote IDR, rate '15800') means
 *   1 USD = 15800 IDR. `convertAmount` therefore multiplies the
 *   base-currency amount by the rate:
 *
 *     100.00 USD × 15800 = 1,580,000.00 IDR
 *
 * Refresh (design D10): `refreshFxRates` never calls the network by
 * itself — the shell injects its HTTP client through `setFxHttpGet`
 * (Electron wires `fetch`, Tauri wires `ureq`). Without that seam it
 * rejects with `fx_provider_not_configured`; with it, one
 * `https://api.frankfurter.dev/v1/latest?base=<BASE>` GET is answered
 * fully validated before anything is written. A provider injected via
 * `setFxProviderForTests` (test-only) still wins over the seam.
 * `FX_PROVIDER` values other than unset/'stub' still reject with
 * `not_implemented`. No timer ever calls the provider.
 *
 * BASE CURRENCY: the books are kept in the company's base currency
 * (`region/service.ts#baseCurrency`). A document in another currency stores
 * `fx_rate_locked` = base units per 1 document unit (i.e. the `fx_rates`
 * row base=<doc ccy>, quote=<base ccy>). `toBase` converts with that rate;
 * every journal amount, inventory cost and aging total is expressed in the
 * base currency.
 */
import Decimal from 'decimal.js'
import { nanoid } from 'nanoid'
import { getDb } from '../db/connection'
import { baseCurrency } from '../region/service'

/** One rate quote returned by an injected FX provider. */
export interface FxQuote {
  base: string
  quote: string
  rate: string
}

/** Test-only provider seam (null in production → refresh is refused). */
let injectedProvider: (() => FxQuote[]) | null = null

/** TEST-ONLY: inject (or clear with null) the provider `refreshFxRates` uses. */
export function setFxProviderForTests(provider: (() => FxQuote[]) | null): void {
  injectedProvider = provider
}

/** One shell HTTP answer (design D10): status + raw body, transport is the host's. */
export interface FxHttpResponse {
  status: number
  body: string
}

/** The shell's HTTP client. Rejections are transport failures. */
export type FxHttpGet = (url: string) => Promise<FxHttpResponse>

/** Shell HTTP seam (null → `fx_provider_not_configured`). */
let httpGet: FxHttpGet | null = null

/**
 * Install (or clear with null) the shell's HTTP client. Electron wires
 * `fetch` at boot (`src/main/index.ts`); tests install a fake. This is the
 * ONLY way the provider is ever reached — no timer calls it.
 */
export function setFxHttpGet(fn: FxHttpGet | null): void {
  httpGet = fn
}

/** Frankfurter's latest-rates URL for a base currency (D10). */
export function frankfurterUrl(base: string): string {
  return `https://api.frankfurter.dev/v1/latest?base=${base}`
}

const NOT_CONFIGURED = 'fx_provider_not_configured: no FX rate provider is configured'
const UNREACHABLE = 'fx_provider_unreachable: could not reach the rate provider'
const BAD_RESPONSE = 'fx_provider_bad_response: the rate provider sent an unexpected answer'

/**
 * UTC-midnight unix seconds of a strict `YYYY-MM-DD` date, or null when the
 * text is not that shape or names a day the calendar does not have (e.g.
 * `2027-02-30`). Years 0000-0099 are refused: `Date.UTC` maps them to
 * 1900-1999, which would silently move the rate.
 */
function utcMidnightSeconds(text: unknown): number | null {
  if (typeof text !== 'string') return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const ms = Date.UTC(year, month - 1, day)
  const at = new Date(ms)
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) {
    return null
  }
  return Math.floor(ms / 1000)
}

/** A validated provider answer: the base, the date and every rate. */
interface ProviderAnswer {
  base: string
  asOfUtc: number
  rates: Record<string, number>
}

/**
 * Check a Frankfurter body in the plan's fixed order (D10 / todo 12):
 * rates shape -> every rate value (active or not) -> the date -> the base.
 * Throws the exact failure message on the first broken check; returns
 * nothing at all until the whole answer is acceptable.
 */
function validateProviderBody(body: string, base: string): ProviderAnswer {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error(BAD_RESPONSE)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(BAD_RESPONSE)
  }
  const record = parsed as Record<string, unknown>
  const rates = record.rates
  if (typeof rates !== 'object' || rates === null || Array.isArray(rates)) {
    throw new Error(BAD_RESPONSE)
  }
  const entries = Object.entries(rates as Record<string, unknown>)
  for (const [, value] of entries) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error(BAD_RESPONSE)
    }
  }
  const asOfUtc = utcMidnightSeconds(record.date)
  if (asOfUtc === null || record.base !== base) throw new Error(BAD_RESPONSE)
  return { base, asOfUtc, rates: rates as Record<string, number> }
}

/** Success shape returned by the stub refresh. */
export interface FxRefreshResult {
  ok: true
  rowsWritten: number
  source: string
}

/** Wrap any string|number into a Decimal without throwing on blanks. */
export function toDecimal(value: string | number): Decimal {
  return new Decimal(typeof value === 'number' ? value.toString() : value)
}

/**
 * Convert an amount from `fromCurrency` (base) to `toCurrency` (quote)
 * using `rate` (quote per 1 base). Result is a 2-dp string.
 *
 * `fromCurrency`/`toCurrency` are informational (documented intent);
 * the arithmetic only needs `amount` and `rate`.
 */
export function convertAmount(input: {
  amount: string | number
  fromCurrency: string
  toCurrency: string
  rate: string | number
}): string {
  return toDecimal(input.amount).mul(toDecimal(input.rate)).toFixed(2)
}

/**
 * Refresh FX rates on request (the only caller is `fx:refresh`).
 *
 * Order (design D10): an injected test provider wins; then the shell HTTP
 * seam or `fx_provider_not_configured`; then one GET. Failures throw with
 * the verbatim message and write nothing — every check runs before the
 * first INSERT. Success writes each ACTIVE non-base currency present in
 * `rates`, in code order, with `INSERT OR IGNORE` (idempotent per
 * base/quote/as_of bucket) and source 'frankfurter'.
 */
export async function refreshFxRates(
  nowUtc: number = Math.floor(Date.now() / 1000)
): Promise<FxRefreshResult> {
  const provider = process.env.FX_PROVIDER ?? 'stub'
  if (provider !== 'stub') {
    throw new Error(`not_implemented: FX_PROVIDER=${provider} is not available in V1`)
  }

  const db = getDb()
  if (injectedProvider) {
    const stmt = db.prepare(
      'INSERT OR IGNORE INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES (?, ?, ?, ?, ?, ?)'
    )
    let rowsWritten = 0
    for (const q of injectedProvider()) {
      const rate = toDecimal(q.rate)
      if (!rate.isFinite() || rate.lte(0)) throw new Error(`invalid_rate: ${q.rate}`)
      rowsWritten += stmt.run(nanoid(), q.base, q.quote, rate.toString(), nowUtc, 'stub').changes
    }
    return { ok: true, rowsWritten, source: 'stub' }
  }

  if (!httpGet) throw new Error(NOT_CONFIGURED)
  const base = baseCurrency(db)
  let answer: FxHttpResponse
  try {
    answer = await httpGet(frankfurterUrl(base))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message === 'not_configured') throw new Error(NOT_CONFIGURED)
    throw new Error(UNREACHABLE)
  }

  // 1-2. Status before the body is parsed: 404/422 name a bad base.
  if (answer.status === 404 || answer.status === 422) {
    throw new Error(`fx_base_unsupported: ${base}`)
  }
  if (answer.status !== 200) throw new Error(BAD_RESPONSE)

  // 3-5. Shape, every rate value and the date, all before any write.
  const checked = validateProviderBody(answer.body, base)

  // 6. An answer with no active, non-base currency in `rates` names a base
  // the provider does not quote.
  const active = db
    .prepare('SELECT code FROM currencies WHERE is_active = 1 AND code <> ? ORDER BY code')
    .all(base) as Array<{ code: string }>
  const wanted = active.filter((row) => Object.hasOwn(checked.rates, row.code))
  if (wanted.length === 0) throw new Error(`fx_base_unsupported: ${base}`)

  const insert = db.prepare(
    'INSERT OR IGNORE INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source) VALUES (?, ?, ?, ?, ?, ?)'
  )
  let rowsWritten = 0
  for (const row of wanted) {
    const value = checked.rates[row.code] as number
    // Same text JS gives for the parsed Number (design D10), not a Decimal form.
    rowsWritten += insert.run(
      nanoid(),
      checked.base,
      row.code,
      String(value),
      checked.asOfUtc,
      'frankfurter'
    ).changes
  }
  return { ok: true, rowsWritten, source: 'frankfurter' }
}

/** Thrown when a foreign-currency document has no usable rate. */
export class FxRateMissingError extends Error {
  constructor(readonly currencyCode: string) {
    super(`fx_rate_missing: no ${currencyCode}->${baseCurrency()} rate; pass fxRateLocked`)
    this.name = 'FxRateMissingError'
  }
}

/**
 * Resolve the rate to lock on a document in `currencyCode`:
 *   - base currency → '1' (a supplied rate other than 1 is rejected)
 *   - explicit `provided` rate → validated (> 0) and used verbatim
 *   - otherwise the newest `fx_rates` row at/before `atUtc` for
 *     (ccy → base), or the inverse of a (base → ccy) row
 * Throws `FxRateMissingError` when nothing is available — a foreign
 * document is never silently booked at 1:1.
 */
export function resolveLockedRate(
  currencyCode: string,
  provided?: string | null,
  atUtc: number = Math.floor(Date.now() / 1000)
): string {
  if (currencyCode === baseCurrency()) {
    if (provided !== undefined && provided !== null && !toDecimal(provided).equals(1)) {
      throw new Error(`invalid_fx_rate: base-currency documents must use rate 1`)
    }
    return '1'
  }
  if (provided !== undefined && provided !== null) {
    const r = toDecimal(provided)
    if (!r.isFinite() || r.lte(0)) throw new Error(`invalid_fx_rate: ${provided}`)
    return r.toString()
  }
  const found = findRateToBase(currencyCode, atUtc)
  if (found) return found.rate
  throw new FxRateMissingError(currencyCode)
}

export interface RateToBase {
  /** Base units (IDR) per 1 unit of the currency. */
  rate: string
  asOfUtc: number
  source: string | null
}

/**
 * Non-throwing lookup of the rate a document in `currencyCode` would lock
 * at `atUtc`: base currency → 1; else the newest (ccy → base) row at/before
 * `atUtc`, or the inverse of a (base → ccy) row; null when none exists.
 * Used by `resolveLockedRate` and by the renderer (`fx:quote`) so forms
 * can show the rate — and IDR equivalents — before the document is saved.
 */
export function findRateToBase(
  currencyCode: string,
  atUtc: number = Math.floor(Date.now() / 1000)
): RateToBase | null {
  const db = getDb()
  const base = baseCurrency(db)
  if (currencyCode === base) return { rate: '1', asOfUtc: 0, source: 'base' }
  const stmt = db.prepare(
    `SELECT rate, as_of_utc, source FROM fx_rates WHERE base_currency = ? AND quote_currency = ? AND as_of_utc <= ?
     ORDER BY as_of_utc DESC LIMIT 1`
  )
  type Row = { rate: string; as_of_utc: number; source: string | null }
  const direct = stmt.get(currencyCode, base, atUtc) as Row | undefined
  const inverse = stmt.get(base, currencyCode, atUtc) as Row | undefined
  // Prefer whichever row is newer; a direct row wins a tie.
  if (direct && (!inverse || direct.as_of_utc >= inverse.as_of_utc)) {
    return {
      rate: toDecimal(direct.rate).toString(),
      asOfUtc: direct.as_of_utc,
      source: direct.source,
    }
  }
  if (inverse && toDecimal(inverse.rate).gt(0)) {
    return {
      rate: new Decimal(1).div(toDecimal(inverse.rate)).toDecimalPlaces(10).toString(),
      asOfUtc: inverse.as_of_utc,
      source: inverse.source,
    }
  }
  return null
}

/** Convert a document-currency amount to base currency (4 dp, half-up). */
export function toBase(amount: string | Decimal, rate: string): Decimal {
  const a = amount instanceof Decimal ? amount : toDecimal(amount)
  return a.mul(toDecimal(rate)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
}

export type SetManualRateResult =
  | {
      ok: true
      rate: {
        id: string
        baseCurrency: string
        quoteCurrency: string
        rate: string
        asOfUtc: number
        source: string
      }
    }
  | {
      ok: false
      reason: 'INVALID_RATE' | 'UNKNOWN_CURRENCY' | 'SAME_CURRENCY' | 'INVALID_DATE'
      message: string
    }

/**
 * Admin-entered exchange rate (`fx:setRate`). `rate` = quote units per
 * 1 base unit (same semantics as every `fx_rates` row). `date` is an
 * optional `YYYY-MM-DD` effective date at LOCAL midnight (the user's
 * calendar day — UTC midnight would be 07:00 in WIB, so a rate entered
 * "for today" would not apply to documents created before 07:00). A
 * date of today or in the past applies immediately; default = now.
 * Re-entering a rate for the same pair + timestamp overwrites it.
 */
export function setManualRate(input: {
  base: string
  quote: string
  rate: string
  date?: string | undefined
  nowUtc?: number
}): SetManualRateResult {
  const base = input.base.trim().toUpperCase()
  const quote = input.quote.trim().toUpperCase()
  if (base === quote) {
    return { ok: false, reason: 'SAME_CURRENCY', message: 'base and quote must differ' }
  }
  let rate: Decimal
  try {
    rate = toDecimal(input.rate.trim())
  } catch {
    return { ok: false, reason: 'INVALID_RATE', message: `invalid rate: ${input.rate}` }
  }
  if (!rate.isFinite() || rate.lte(0)) {
    return { ok: false, reason: 'INVALID_RATE', message: 'rate must be a positive decimal' }
  }
  let asOfUtc = input.nowUtc ?? Math.floor(Date.now() / 1000)
  if (input.date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.date)
    const local = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null
    if (
      !m ||
      !local ||
      local.getFullYear() !== Number(m[1]) ||
      local.getMonth() !== Number(m[2]) - 1 ||
      local.getDate() !== Number(m[3])
    ) {
      return { ok: false, reason: 'INVALID_DATE', message: `invalid date: ${input.date}` }
    }
    asOfUtc = Math.floor(local.getTime() / 1000)
  }
  const db = getDb()
  const known = db
    .prepare('SELECT code FROM currencies WHERE code IN (?, ?)')
    .all(base, quote) as Array<{ code: string }>
  if (known.length < 2) {
    return { ok: false, reason: 'UNKNOWN_CURRENCY', message: `unknown currency: ${base}/${quote}` }
  }
  const id = nanoid()
  db.prepare(
    `INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source)
     VALUES (?, ?, ?, ?, ?, 'manual')
     ON CONFLICT(base_currency, quote_currency, as_of_utc)
     DO UPDATE SET rate = excluded.rate, source = 'manual'`
  ).run(id, base, quote, rate.toString(), asOfUtc)
  const row = db
    .prepare(
      'SELECT id FROM fx_rates WHERE base_currency = ? AND quote_currency = ? AND as_of_utc = ?'
    )
    .get(base, quote, asOfUtc) as { id: string }
  return {
    ok: true,
    rate: {
      id: row.id,
      baseCurrency: base,
      quoteCurrency: quote,
      rate: rate.toString(),
      asOfUtc,
      source: 'manual',
    },
  }
}
