/**
 * Region — the company's base currency, time zone and fiscal year in the
 * renderer (plan global-ready, design D2).
 *
 * The provider hydrates once after sign-in by calling `region:get`, then
 * exposes the snapshot to descendants. Until that round trip resolves (and
 * when the company never configured a region) the effective Indonesian
 * defaults apply, so an unset region renders exactly as before.
 *
 * Pure helpers that are called outside React (print templates, import
 * templates, journal links) read the module-level snapshot through
 * `baseCurrency()`; the provider keeps it in sync.
 */
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react'

export interface RegionSnapshot {
  country: string
  baseCurrency: string
  timezone: string
  fiscalYearStartMonth: number
  configured: boolean
  loading: boolean
  taxLabel: string
  taxIdLabel: string
}

/** Effective region when `company.region` is missing (design D2). */
export const DEFAULT_REGION: RegionSnapshot = {
  country: 'ID',
  baseCurrency: 'IDR',
  timezone: 'Asia/Jakarta',
  fiscalYearStartMonth: 1,
  configured: false,
  loading: true,
  taxLabel: 'PPN',
  taxIdLabel: 'NPWP',
}

let activeCountry = DEFAULT_REGION.country
let activeBaseCurrency = DEFAULT_REGION.baseCurrency
let activeTaxLabel = DEFAULT_REGION.taxLabel
let activeTaxIdLabel = DEFAULT_REGION.taxIdLabel

const listeners = new Set<() => void>()
let snapshot: RegionSnapshot = DEFAULT_REGION

/** The current region for `useSyncExternalStore` above the provider. */
export function regionSnapshot(): RegionSnapshot {
  return snapshot
}

export function subscribeRegion(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The base currency for callers outside the React tree. */
export function baseCurrency(): string {
  return activeBaseCurrency
}

/** The tax label for callers outside the React tree. */
export function taxLabel(): string {
  return activeTaxLabel
}

/** The tax-id label for callers outside the React tree. */
export function taxIdLabel(): string {
  return activeTaxIdLabel
}

/** The effective region country for callers outside the React tree. */
export function regionCountry(): string {
  return activeCountry
}

/** Read the company's region and tell everyone outside the provider. */
export async function loadRegion(): Promise<RegionSnapshot | null> {
  try {
    const res = await window.api.call('region:get', {})
    if (!res.ok) return null
    activeCountry = res.country
    activeBaseCurrency = res.baseCurrency
    activeTaxLabel = res.taxLabel
    activeTaxIdLabel = res.taxIdLabel
    snapshot = {
      country: res.country,
      baseCurrency: res.baseCurrency,
      timezone: res.timezone,
      fiscalYearStartMonth: res.fiscalYearStartMonth,
      configured: res.configured,
      loading: false,
      taxLabel: res.taxLabel,
      taxIdLabel: res.taxIdLabel,
    }
    for (const listener of listeners) listener()
    return snapshot
  } catch {
    return null
  }
}

const RegionContext = createContext<RegionSnapshot>(DEFAULT_REGION)

export function RegionProvider({ children }: { children: ReactNode }) {
  const [region, setRegion] = useState<RegionSnapshot>(DEFAULT_REGION)

  useEffect(() => {
    let cancelled = false
    void loadRegion().then((next) => {
      if (cancelled) return
      // A missing channel (unit tests) keeps the Indonesian defaults.
      setRegion((prev) => next ?? { ...prev, loading: false })
    })
    return () => {
      cancelled = true
    }
  }, [])

  return <RegionContext.Provider value={region}>{children}</RegionContext.Provider>
}

export function useRegion(): RegionSnapshot {
  return useContext(RegionContext)
}

/** The base currency, re-rendering when the region loads or changes. */
export function useBaseCurrency(): string {
  return useContext(RegionContext).baseCurrency
}
