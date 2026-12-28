/**
 * LocaleProvider — renderer-side i18n context for react-intl.
 *
 * Responsibilities:
 *   - Holds the active `locale` in React state.
 *   - Persists user choice in `localStorage["erp.locale"]` so the choice
 *     survives reloads. On first launch (nothing stored) it is
 *     English; the first setup step offers every language.
 *   - Selects the right message catalog and wires react-intl's
 *     `IntlProvider` so any descendant `useIntl()` consumer resolves
 *     to the chosen messages.
 *   - Exposes a `useLocale()` hook (for components that need the raw
 *     locale tag — e.g. for `<html lang>` or `Intl.NumberFormat`) and
 *     a `useT()` hook returning a typed `t(key, vars?)` helper for
 *     ICU placeholders like `{days}` or `{minutes}`.
 *
 * Why a thin wrapper instead of using `useIntl()` directly:
 *   - Single source of truth for the locale (state, persistence, default).
 *   - `useT()` returns a function with a known shape (`string`), so
 *     screens don't have to deal with `ReactNode` from `FormattedMessage`.
 *   - Missing-key behavior is deterministic: we return the key string
 *     (matches the plan's "missing translation returns the key, not a
 *     crash" requirement) and never throw.
 *
 * We intentionally avoid importing the full ICU data file react-intl
 * ships with — `Intl.NumberFormat` and `Intl.DateTimeFormat` come from
 * the renderer's Chromium runtime, so locale-aware number/date
 * formatting works out of the box for `id-ID` and `en-US` without a
 * polyfill.
 */

import { isUiLocale, LOCALE_TAGS, type UiLocale } from '@shared/locales'
import { IntlMessageFormat } from 'intl-messageformat'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import { IntlProvider } from 'react-intl'
import { regionSnapshot, subscribeRegion } from '../state/Region'
import { setActiveLanguage } from './active'
import { MESSAGES } from './catalog'
import { catalogForRegion } from './regionCatalog'

/**
 * Substitution variables for `t(key, vars)`. Restricted to the shapes
 * the message files actually use (numbers + strings) so the local
 * placeholder replacer stays type-safe and we don't need the heavier
 * `MessageFormatPrimitiveValue` type from react-intl internals.
 */
export type TranslationVars = Readonly<Record<string, string | number>>

/** Supported UI locales (see `src/shared/locales.ts`). */
export type Locale = UiLocale

/** True for a value that names one of the supported UI locales. */
export const isLocale = isUiLocale

/** localStorage key under which the user-chosen locale is persisted. */
export const LOCALE_STORAGE_KEY = 'erp.locale'

/** Locale to use on first launch (before the user has picked anything). */
export const DEFAULT_LOCALE: Locale = 'en'

/** Default BCP 47 formatter locale for each UI language (design D8). */
export const DEFAULT_FORMAT_LOCALE = LOCALE_TAGS

export const FORMAT_LOCALE_KEY = 'format.locale'

/**
 * BCP-47 language tags used by `Intl.NumberFormat` / `Intl.DateTimeFormat`.
 * Kept in sync with `Locale`.
 */
const INTL_TAG = LOCALE_TAGS

/**
 * ICU constructs that need a real MessageFormat (plural/select/number…).
 * Plain `{var}` messages skip it: cheaper, and it keeps apostrophes in
 * ordinary copy ("don't") from being treated as ICU quote characters.
 */
const ICU_COMPLEX = /\{\s*\w+\s*,\s*(plural|select|selectordinal|number|date|time)\s*[,}]/

const formatterCache = new Map<string, IntlMessageFormat>()

/**
 * Resolve `key` in `catalog` and substitute `vars`.
 *   - missing key → the key itself (never throws);
 *   - ICU plural/select messages → intl-messageformat
 *     ("{count, plural, =0 {No entries} other {# entries}}");
 *   - plain messages → cheap `{name}` replacement (unknown names stay as-is).
 * Exported for tests and non-React callers.
 */
export function translate(
  catalog: Readonly<Record<string, string>>,
  intlTag: string,
  key: string,
  vars?: TranslationVars
): string {
  const template = catalog[key]
  if (template === undefined) return key
  if (ICU_COMPLEX.test(template)) {
    const cacheKey = `${intlTag}\u0000${template}`
    try {
      let fmt = formatterCache.get(cacheKey)
      if (!fmt) {
        fmt = new IntlMessageFormat(template, intlTag)
        formatterCache.set(cacheKey, fmt)
      }
      const out = fmt.format(vars ?? {})
      return Array.isArray(out) ? out.join('') : String(out)
    } catch {
      // Missing variable / malformed ICU: fall through to the simple path.
    }
  }
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const v = vars[name]
    return v === undefined || v === null ? `{${name}}` : String(v)
  })
}

/** The stored choice, or null on first launch. */
function readStoredLocale(): Locale | null {
  if (typeof window === 'undefined' || !window.localStorage) return null
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (isLocale(raw)) return raw
  } catch {
    // localStorage may throw in privacy-mode browsers; ignore and default.
  }
  return null
}

/** Read the persisted locale, falling back to the default on first launch. */
function readPersistedLocale(): Locale {
  return readStoredLocale() ?? DEFAULT_LOCALE
}

/** Persist a locale choice, swallowing quota / privacy errors. */
function writePersistedLocale(locale: Locale): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale)
  } catch {
    // Quota exceeded / disabled storage. The next reload will fall back
    // to DEFAULT_LOCALE — not a fatal condition.
  }
}

export interface LocaleContextValue {
  /** Current locale tag (short form: "id", "en", "de", …). */
  locale: Locale
  /** BCP-47 tag for Intl.* APIs ("id-ID", "en-US", "es-ES", …). */
  intlTag: string
  /** BCP-47 tag used for number/money formatting (`format.locale`). */
  formatLocale: string
  /** Change the active locale. Persists to localStorage immediately. */
  setLocale: (locale: Locale) => void
  /** Update the number-format locale in memory (the caller persists the setting). */
  setFormatLocale: (tag: string) => void
  /**
   * Translate a message id. Missing ids return the id string so a typo
   * surfaces visually instead of crashing.
   */
  t: (key: string, vars?: TranslationVars) => string
}

const LocaleContext = createContext<LocaleContextValue | null>(null)

export interface LocaleProviderProps {
  children: ReactNode
  /**
   * Optional initial locale override (test-only escape hatch). In
   * production this should be left undefined so the provider reads
   * the persisted choice itself.
   */
  initialLocale?: Locale
}

/**
 * Top-level provider — wrap the renderer once inside `main.tsx`.
 */
export function LocaleProvider({ children, initialLocale }: LocaleProviderProps) {
  const [locale, setLocaleState] = useState<Locale>(() => initialLocale ?? readPersistedLocale())
  const [formatLocale, setFormatLocaleState] = useState<string | null>(null)
  // Keep <html lang> in sync so screen readers and the browser's own
  // locale-aware defaults stay correct. Runs once per locale change.
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = INTL_TAG[locale]
    }
  }, [locale])

  // Tell main, so the next launch's native date pickers use this language
  // too (Chromium's --lang can only be set before the window opens).
  useEffect(() => {
    if (typeof window === 'undefined') return
    window.api?.setUiLocale?.({ locale })?.catch(() => {})
  }, [locale])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const api = window.api
    if (typeof api?.getSettings !== 'function') return
    let cancelled = false
    void api
      .getSettings({})
      .then((res) => {
        if (cancelled || !res.ok) return
        const found = res.settings.find((setting) => setting.key === FORMAT_LOCALE_KEY)
        if (found?.value) setFormatLocaleState(found.value)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const setLocale = useCallback((next: Locale) => {
    writePersistedLocale(next)
    setLocaleState(next)
  }, [])

  const setFormatLocale = useCallback((tag: string) => {
    setFormatLocaleState(tag)
  }, [])

  const effectiveFormatLocale = formatLocale ?? DEFAULT_FORMAT_LOCALE[locale]

  const region = useSyncExternalStore(subscribeRegion, regionSnapshot)
  const catalog = useMemo(() => catalogForRegion(MESSAGES[locale], region), [locale, region])

  const value = useMemo<LocaleContextValue>(() => {
    const t: LocaleContextValue['t'] = (key, vars) =>
      translate(catalog, INTL_TAG[locale], key, vars)
    setActiveLanguage(t, locale)
    return {
      locale,
      intlTag: INTL_TAG[locale],
      formatLocale: effectiveFormatLocale,
      setLocale,
      setFormatLocale,
      t,
    }
  }, [locale, catalog, setLocale, setFormatLocale, effectiveFormatLocale])

  return (
    <LocaleContext.Provider value={value}>
      <IntlProvider
        locale={INTL_TAG[locale]}
        defaultLocale={INTL_TAG[DEFAULT_LOCALE]}
        messages={catalog as Record<string, string>}
        // react-intl's onError fires for missing messages / bad ICU; we
        // deliberately want a "missing key returns the key" behavior, so
        // we silence react-intl's console warning for missing keys (the
        // fallback works correctly — `<intl:...>` tags render the key).
        onError={() => {
          // No-op: intentional. Tests assert missing-key behavior.
        }}
      >
        {children}
      </IntlProvider>
    </LocaleContext.Provider>
  )
}

/**
 * Read the locale context. Throws if used outside a `LocaleProvider`
 * (programming error — should never happen if the renderer is wired
 * correctly in `main.tsx`).
 */
export function useLocale(): LocaleContextValue {
  const ctx = useContext(LocaleContext)
  if (!ctx) {
    throw new Error('useLocale must be used inside <LocaleProvider>')
  }
  return ctx
}

/**
 * Like `useLocale()` but returns null outside a provider instead of
 * throwing — for shared primitives (formatters, router dialogs) that may
 * render in isolated tests.
 */
export function useOptionalLocale(): LocaleContextValue | null {
  return useContext(LocaleContext)
}

/**
 * Translation helper that works without a provider: falls back to the
 * Indonesian catalog (the primary locale) so isolated renders still show
 * real copy instead of raw keys.
 */
export function useOptionalT(): LocaleContextValue['t'] {
  const ctx = useContext(LocaleContext)
  return ctx?.t ?? fallbackT
}

const fallbackT: LocaleContextValue['t'] = (key, vars) =>
  translate(MESSAGES[DEFAULT_LOCALE], INTL_TAG[DEFAULT_LOCALE], key, vars)

/**
 * Typed translation helper. Returns the `t(key, vars?)` function from
 * the active locale, ready to call inside any component.
 */
export function useT(): LocaleContextValue['t'] {
  const { t } = useLocale()
  return t
}
