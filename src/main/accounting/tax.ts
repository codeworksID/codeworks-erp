/**
 * Document totals + tax computation, shared by every sales /
 * purchasing document (quotes, SOs, invoices, POs, bills).
 *
 * PPN RULE (matches e-Faktur practice):
 *   - Tax is computed at DOCUMENT level, per distinct tax rate, on the
 *     DPP (Dasar Pengenaan Pajak = Σ qty × unit price of the lines at
 *     that rate) — NOT summed from per-line rounded taxes.
 *   - IDR documents: each rate group's tax is rounded DOWN to whole
 *     rupiah (ROUND_DOWN, 0 dp), as the e-Faktur system truncates.
 *   - Any other currency: rounded half-up to 2 dp.
 *   - Line display stays consistent with the header: each line's tax is
 *     its share rounded the same way, and the LAST line of each rate
 *     group absorbs the rounding remainder, so Σ line totals === total.
 *
 * GLOBAL-READY EXTENSION (plan global-ready, design D5):
 *   - `opts` carries the document's inclusive flag, the company's tax
 *     rounding and its base currency; omitted it is today's behaviour
 *     (exclusive, round down, IDR base).
 *   - The rounding decimals come from the currency catalogue
 *     (`src/shared/data/currencies.json`), never from an argument.
 *   - Lines may carry a `taxKey` (a tax code); lines under different
 *     keys stay in separate groups even at the same rate.
 *   - Inclusive prices: the line gross is the tax-inclusive amount; the
 *     group's tax is roundTax(G × r / (100 + r)) on the group's gross
 *     and each line's share is its own rounded share with the last line
 *     absorbing the remainder.
 *
 * OUT OF SCOPE (deliberately): DPP Nilai Lain (the 11/12 "other value"
 * base used since the 12% PPN change), line/header discounts, PPnBM and
 * withholding (PPh) — the stored DPP is always the plain line subtotal.
 *
 * All values are decimal.js; stored strings are canonical 4 dp.
 */
import Decimal from 'decimal.js'
import { currencyDecimals } from '../../shared/reference'
import { toDecimal } from '../fx/rates'

export const MONEY_DP = 4

export interface TaxableLineInput {
  qty: string
  unitPrice: string
  taxRate?: string | undefined
  taxKey?: string | undefined
}

/** Per-document rounding / inclusivity options (design D5). */
export interface TaxOptions {
  pricesIncludeTax: boolean
  rounding: 'down' | 'half_up'
  baseCurrency: string
}

export interface ComputedLine {
  qty: Decimal
  unitPrice: Decimal
  taxRate: Decimal
  /** The line's tax-code group key, when it used a code. */
  taxKey?: string | undefined
  /** qty × unitPrice (DPP share, or the gross when prices include tax). */
  subtotal: Decimal
  /** Allocated share of the document-level tax. */
  tax: Decimal
  /** subtotal + tax. */
  total: Decimal
}

export interface ComputedTotals {
  lines: ComputedLine[]
  subtotal: Decimal
  taxAmount: Decimal
  total: Decimal
}

const DEFAULT_OPTIONS: TaxOptions = {
  pricesIncludeTax: false,
  rounding: 'down',
  baseCurrency: 'IDR',
}

function parseNonNegative(value: string, field: string): Decimal {
  let d: Decimal
  try {
    d = toDecimal(value)
  } catch {
    throw new Error(`invalid_${field}: ${value}`)
  }
  if (!d.isFinite() || d.isNegative()) throw new Error(`invalid_${field}: ${value}`)
  return d
}

function roundHalfUp(amount: Decimal, dp: number): Decimal {
  return amount.toDecimalPlaces(dp, Decimal.ROUND_HALF_UP)
}

function roundDown(amount: Decimal, dp: number): Decimal {
  return amount.toDecimalPlaces(dp, Decimal.ROUND_DOWN)
}

/** Round a tax amount per the currency and the company's rule.
 *
 * `down` applies only to the base currency; every other document rounds
 * half-up, both to the currency's catalogue decimals.
 */
export function roundTax(
  amount: Decimal,
  currencyCode: string,
  opts: Pick<TaxOptions, 'rounding' | 'baseCurrency'> = DEFAULT_OPTIONS
): Decimal {
  const dp = currencyDecimals(currencyCode)
  if (opts.rounding === 'down' && currencyCode === opts.baseCurrency) {
    return roundDown(amount, dp)
  }
  return roundHalfUp(amount, dp)
}

/** Compute document totals with the document-level tax rule. */
export function computeDocumentTotals(
  currencyCode: string,
  input: TaxableLineInput[],
  opts: TaxOptions = DEFAULT_OPTIONS
): ComputedTotals {
  const options: TaxOptions = { ...DEFAULT_OPTIONS, ...opts }
  const lines: ComputedLine[] = input.map((l) => {
    const qty = parseNonNegative(l.qty, 'qty')
    if (qty.isZero()) throw new Error(`invalid_qty: ${l.qty}`)
    const unitPrice = parseNonNegative(l.unitPrice, 'unit_price')
    const taxRate = parseNonNegative(l.taxRate ?? '0', 'tax_rate')
    if (taxRate.gt(100)) throw new Error(`invalid_tax_rate: ${l.taxRate}`)
    const subtotal = qty.mul(unitPrice)
    return {
      qty,
      unitPrice,
      taxRate,
      taxKey: l.taxKey,
      subtotal,
      tax: new Decimal(0),
      total: subtotal,
    }
  })

  // Group by rate / tax key (a code keeps equal rates in separate
  // groups) → document-level tax per group, in first-appearance order.
  const groups = new Map<string, number[]>()
  lines.forEach((l, i) => {
    const key = l.taxKey !== undefined ? `${l.taxKey}\u0000${l.taxRate}` : l.taxRate.toString()
    const g = groups.get(key) ?? []
    g.push(i)
    groups.set(key, g)
  })

  let taxAmount = new Decimal(0)
  for (const idxs of groups.values()) {
    const rate = (lines[idxs[0] as number] as ComputedLine).taxRate
    if (rate.isZero()) continue

    if (options.pricesIncludeTax) {
      // The line subtotals are tax-inclusive grosses: back out the tax.
      let gross = new Decimal(0)
      for (const i of idxs) gross = gross.plus((lines[i] as ComputedLine).subtotal)
      const factor = rate.div(rate.plus(100))
      const groupTax = roundTax(gross.mul(factor), currencyCode, options)
      taxAmount = taxAmount.plus(groupTax)
      // Allocate to lines; the last line takes the remainder.
      let allocated = new Decimal(0)
      idxs.forEach((i, pos) => {
        const line = lines[i] as ComputedLine
        const share =
          pos === idxs.length - 1
            ? groupTax.minus(allocated)
            : roundTax(line.subtotal.mul(factor), currencyCode, options)
        allocated = allocated.plus(share)
        line.tax = share
        line.subtotal = line.subtotal.minus(share)
        line.total = line.subtotal.plus(share)
      })
      continue
    }

    let dpp = new Decimal(0)
    for (const i of idxs) dpp = dpp.plus((lines[i] as ComputedLine).subtotal)
    const groupTax = roundTax(dpp.mul(rate).div(100), currencyCode, options)
    taxAmount = taxAmount.plus(groupTax)
    // Allocate to lines; the last line takes the remainder.
    let allocated = new Decimal(0)
    idxs.forEach((i, pos) => {
      const line = lines[i] as ComputedLine
      const share =
        pos === idxs.length - 1
          ? groupTax.minus(allocated)
          : roundTax(line.subtotal.mul(rate).div(100), currencyCode, options)
      allocated = allocated.plus(share)
      line.tax = share
      line.total = line.subtotal.plus(share)
    })
  }

  let subtotal = new Decimal(0)
  // (An empty line list is valid: it yields zero totals.)
  for (const l of lines) subtotal = subtotal.plus(l.subtotal)
  return { lines, subtotal, taxAmount, total: subtotal.plus(taxAmount) }
}

export function money(value: Decimal): string {
  return value.toFixed(MONEY_DP)
}
