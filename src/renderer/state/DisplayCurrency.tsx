/**
 * DisplayCurrency — renderer-side context for the user's preferred
 * display currency (ISO 4217, currently IDR only).
 *
 * Source of truth is the `settings` table (key=`display_currency`,
 * stored via `settings:set`). The provider hydrates once on mount by
 * reading the snapshot through `window.api.getSettings`, then exposes
 * `currency` + `setCurrency` to descendants. Renderer pages that
 * render monetary values can call `useDisplayCurrency()` to format
 * amounts in the right unit; today nothing in the UI writes the value
 * (V1 is single-currency), but the hook + provider stay so a future
 * multi-currency release can wire the picker back without an API
 * rewrite.
 *
 * Why a context (not a global constant): the value is per-user (each
 * account has its own preferred display currency) and changes
 * asynchronously (the IPC roundtrip). A context + a small hook gives
 * us a single subscription point + automatic re-renders on change.
 *
 * Legacy handling: earlier installs may still have a
 * `display_currency='USD'` row in `settings`. The `isDisplayCurrency`
 * type guard rejects 'USD', so the provider silently falls back to
 * the default (IDR) — no migration script needed.
 */

import { useOptionalToast } from '@renderer/components/ui/toast'
import { useT } from '@renderer/i18n/LocaleProvider'
import { plainError } from '@renderer/lib/plainError'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'

export const DISPLAY_CURRENCY_SETTING_KEY = 'display_currency'

/** V1 is single-currency: only IDR is supported. */
export const DISPLAY_CURRENCY_OPTIONS = ['IDR'] as const

export type DisplayCurrency = (typeof DISPLAY_CURRENCY_OPTIONS)[number]

export const DEFAULT_DISPLAY_CURRENCY: DisplayCurrency = 'IDR'

/** Type guard — keeps the public surface narrow. */
export function isDisplayCurrency(value: unknown): value is DisplayCurrency {
  return (
    typeof value === 'string' && (DISPLAY_CURRENCY_OPTIONS as readonly string[]).includes(value)
  )
}

export interface DisplayCurrencyContextValue {
  currency: DisplayCurrency
  setCurrency: (next: DisplayCurrency) => Promise<void>
  /** True until the initial snapshot has been read. */
  loading: boolean
}

const DisplayCurrencyContext = createContext<DisplayCurrencyContextValue | null>(null)

export interface DisplayCurrencyProviderProps {
  children: ReactNode
}

/**
 * Wraps the renderer once (anywhere above SettingsPage). On mount it
 * calls `window.api.getSettings`, finds the `display_currency` entry,
 * and stores its value. Until the read resolves, `loading=true` and
 * `currency` defaults to IDR; consumers that can't tolerate an
 * intermediate state should check `loading` before rendering.
 */
export function DisplayCurrencyProvider({ children }: DisplayCurrencyProviderProps) {
  const [currency, setCurrencyState] = useState<DisplayCurrency>(DEFAULT_DISPLAY_CURRENCY)
  const t = useT()
  const { toast } = useOptionalToast() ?? {}
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await window.api.getSettings({})
        if (cancelled) return
        const entry = res.settings.find((s) => s.key === DISPLAY_CURRENCY_SETTING_KEY)
        if (entry && entry.value !== null && isDisplayCurrency(entry.value)) {
          setCurrencyState(entry.value)
        }
      } catch {
        // Swallow — a missing IPC channel in tests means we stay on
        // the default. Production surfaces the error in the boot log.
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const setCurrency = useCallback(
    async (next: DisplayCurrency) => {
      let previous: DisplayCurrency = DEFAULT_DISPLAY_CURRENCY
      setCurrencyState((prev) => {
        previous = prev
        return next
      })
      let failure: string | null = null
      try {
        const res = await window.api.setSetting({ key: DISPLAY_CURRENCY_SETTING_KEY, value: next })
        if (!res.ok) failure = res.message
      } catch (err) {
        failure = plainError(err)
      }
      if (failure !== null) {
        // Roll back the optimistic update and tell the user the save failed.
        setCurrencyState(previous)
        toast?.({
          title: t('settings.currencySaveFailed'),
          description: failure,
          variant: 'destructive',
        })
      }
    },
    [t, toast]
  )

  const value = useMemo<DisplayCurrencyContextValue>(
    () => ({ currency, setCurrency, loading }),
    [currency, setCurrency, loading]
  )

  return <DisplayCurrencyContext.Provider value={value}>{children}</DisplayCurrencyContext.Provider>
}

/**
 * Read the display currency. Throws if used outside
 * `<DisplayCurrencyProvider>` — wiring bugs should surface loudly.
 */
export function useDisplayCurrency(): DisplayCurrencyContextValue {
  const ctx = useContext(DisplayCurrencyContext)
  if (!ctx) {
    throw new Error('useDisplayCurrency must be used inside <DisplayCurrencyProvider>')
  }
  return ctx
}
