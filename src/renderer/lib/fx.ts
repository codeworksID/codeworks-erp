/**
 * Renderer FX helpers. Main is the source of truth for the rate a
 * document locks (`fx:quote` for new documents, `fxRateLocked` /
 * `*Base` fields on saved invoices and bills); these helpers only
 * preview base-currency equivalents with decimal.js — never JS floats.
 */

import { useBaseCurrency } from '@renderer/state/Region'
import Decimal from 'decimal.js'
import { useEffect, useState } from 'react'

export interface FxQuoteState {
  /** IDR per 1 unit of the currency; null when no rate is recorded. */
  rate: string | null
  asOfUtc: number | null
  loading: boolean
}

/**
 * The rate a new document in `currency` would lock right now. Re-fetches
 * when the currency changes; the base currency resolves to 1 without an IPC round trip.
 */
export function useFxQuote(currency: string): FxQuoteState {
  const baseCurrency = useBaseCurrency()
  const [state, setState] = useState<FxQuoteState>({ rate: null, asOfUtc: null, loading: false })

  useEffect(() => {
    if (!currency || currency === baseCurrency) {
      setState({ rate: '1', asOfUtc: null, loading: false })
      return
    }
    let cancelled = false
    setState({ rate: null, asOfUtc: null, loading: true })
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (!api?.getFxQuote) {
      setState({ rate: null, asOfUtc: null, loading: false })
      return
    }
    api
      .getFxQuote({ currency })
      .then((res) => {
        if (!cancelled) setState({ rate: res.rate, asOfUtc: res.asOfUtc, loading: false })
      })
      .catch(() => {
        if (!cancelled) setState({ rate: null, asOfUtc: null, loading: false })
      })
    return () => {
      cancelled = true
    }
  }, [currency, baseCurrency])

  return state
}

/** A usable positive rate string, or null (blank, garbage, ≤ 0). */
export function parseRate(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim().replace(',', '.')
  if (trimmed === '') return null
  try {
    const d = new Decimal(trimmed)
    return d.isFinite() && d.gt(0) ? d.toString() : null
  } catch {
    return null
  }
}

/** Convert a document-currency amount to IDR; null when it can't be converted. */
export function toIdr(
  amount: string | number | null | undefined,
  rate: string | null | undefined
): string | null {
  const r = parseRate(rate ?? null)
  if (r === null || amount === null || amount === undefined || amount === '') return null
  try {
    return new Decimal(amount).mul(r).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toString()
  } catch {
    return null
  }
}
