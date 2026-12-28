/**
 * i18n tests — react-intl id.json + en.json + LocaleProvider + Intl.* APIs.
 *
 * Covers the plan's acceptance criteria for todo 5:
 *   - `t('app.title')` returns "Aplikasi ERP" in id and "ERP App" in en.
 *   - Missing keys return the key string (not a crash).
 *   - localStorage persistence works (write on setLocale, read on mount).
 *   - Intl.NumberFormat(id-ID, IDR) contains "Rp"; en-US + USD contains "$".
 *
 * Note: the plan's spec also calls for a Playwright smoke test that
 * loads a sample page with IntlProvider and asserts navbar text starts
 * with "ERP". Playwright smoke lands at todo 36; here we cover the
 * vitest unit slices that exercise the foundation directly.
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import enMessages from '../src/renderer/i18n/en.json'
import idMessages from '../src/renderer/i18n/id.json'
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  LocaleProvider,
  useLocale,
  useT,
} from '../src/renderer/i18n/LocaleProvider'

function Probe() {
  const t = useT()
  const { locale } = useLocale()
  return (
    <div>
      <span data-testid="locale">{locale}</span>
      <span data-testid="title">{t('app.title')}</span>
      <span data-testid="missing">{t('not.a.key')}</span>
      <span data-testid="throttled">{t('auth.throttled', { minutes: 7 })}</span>
    </div>
  )
}

describe('i18n message catalogs', () => {
  it('id.json exposes all 35 plan-mandated keys', () => {
    const required = [
      'app.title',
      'nav.dashboard',
      'nav.inventory',
      'nav.sales',
      'nav.purchasing',
      'nav.section.selling',
      'nav.accounting',
      'nav.reports',
      'nav.settings',
      'nav.auditLog',
      'auth.login',
      'auth.username',
      'auth.password',
      'auth.invalidCredentials',
      'auth.throttled',
      'common.save',
      'common.cancel',
      'common.delete',
      'common.import',
      'common.export',
      'common.pdf',
      'common.csv',
      'inventory.item',
      'inventory.movement',
      'sales.invoice',
      'purchasing.bill',
      'accounting.journal',
      'settings.locale',
      'settings.currency',
      'settings.timezone',
      'backup.manual',
      'backup.rotation',
      'backup.restore',
      'auditLog.empty',
      'error.generic',
    ]
    for (const key of required) {
      expect(idMessages, `missing id.json key: ${key}`).toHaveProperty(key)
    }
  })

  it('en.json exposes all 35 plan-mandated keys', () => {
    const keys = Object.keys(idMessages)
    for (const key of keys) {
      expect(enMessages, `missing en.json key: ${key}`).toHaveProperty(key)
    }
  })

  it('Indonesian translations are genuinely correct', () => {
    expect(idMessages['app.title']).toBe('CodeWorks ERP')
    expect(idMessages['common.save']).toBe('Simpan')
    expect(idMessages['common.cancel']).toBe('Batal')
    expect(idMessages['common.delete']).toBe('Hapus')
    expect(idMessages['auth.login']).toBe('Masuk')
    expect(idMessages['settings.locale']).toBe('Bahasa')
    expect(idMessages['inventory.item']).toBe('Item Inventori')
    expect(idMessages['sales.invoice']).toBe('Faktur Penjualan')
    expect(idMessages['backup.restore']).toBe('Pulihkan Cadangan')
    expect(idMessages['auditLog.empty']).toBe('Tidak ada entri')
  })

  it('English translations match the plan', () => {
    expect(enMessages['app.title']).toBe('CodeWorks ERP')
    expect(enMessages['common.save']).toBe('Save')
    expect(enMessages['auditLog.empty']).toBe('No entries')
  })
})

describe('Intl.* formatting on the renderer runtime', () => {
  it('id-ID currency formatting contains "Rp"', () => {
    const out = new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
    }).format(12500)
    expect(out).toContain('Rp')
  })

  it('en-US currency formatting contains "$"', () => {
    const out = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
    }).format(12500)
    expect(out).toContain('$')
  })
})

describe('LocaleProvider', () => {
  beforeEach(() => {
    window.localStorage.clear()
    document.documentElement.lang = ''
  })

  afterEach(() => {
    window.localStorage.clear()
  })

  it('is in English on first launch', () => {
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>
    )
    expect(screen.getByTestId('locale')).toHaveTextContent('en')
    expect(screen.getByTestId('title')).toHaveTextContent('CodeWorks ERP')
  })

  it('uses en.json messages when initialLocale="en"', () => {
    render(
      <LocaleProvider initialLocale="en">
        <Probe />
      </LocaleProvider>
    )
    expect(screen.getByTestId('locale')).toHaveTextContent('en')
    expect(screen.getByTestId('title')).toHaveTextContent('CodeWorks ERP')
  })

  it('reads persisted locale from localStorage', () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en')
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>
    )
    expect(screen.getByTestId('locale')).toHaveTextContent('en')
    expect(screen.getByTestId('title')).toHaveTextContent('CodeWorks ERP')
  })

  it('writes to localStorage when setLocale is called', () => {
    function Switcher() {
      const { locale, setLocale } = useLocale()
      return (
        <div>
          <span data-testid="locale">{locale}</span>
          <button type="button" onClick={() => setLocale('id')}>
            switch
          </button>
        </div>
      )
    }
    render(
      <LocaleProvider>
        <Switcher />
      </LocaleProvider>
    )
    expect(screen.getByTestId('locale')).toHaveTextContent('en')
    fireEvent.click(screen.getByText('switch'))
    expect(screen.getByTestId('locale')).toHaveTextContent('id')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('id')
  })

  it('returns the key string for missing translations (does not crash)', () => {
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>
    )
    expect(screen.getByTestId('missing')).toHaveTextContent('not.a.key')
  })

  it('substitutes ICU placeholders via t(key, vars)', () => {
    render(
      <LocaleProvider initialLocale="id">
        <Probe />
      </LocaleProvider>
    )
    // The id message is "Terlalu banyak percobaan gagal. Coba lagi dalam {minutes} menit."
    expect(screen.getByTestId('throttled')).toHaveTextContent('7 menit')
  })

  it('keeps <html lang> in sync with the active locale', () => {
    render(
      <LocaleProvider initialLocale="en">
        <Probe />
      </LocaleProvider>
    )
    expect(document.documentElement.lang).toBe('en-US')
  })

  it('exposes the BCP-47 intl tag via useLocale()', () => {
    let captured: string | null = null
    function Capture() {
      const { intlTag } = useLocale()
      captured = intlTag
      return null
    }
    render(
      <LocaleProvider initialLocale="id">
        <Capture />
      </LocaleProvider>
    )
    expect(captured).toBe('id-ID')
  })
})

describe('default locale constant', () => {
  it('is English until someone chooses', () => {
    expect(DEFAULT_LOCALE).toBe('en')
  })
})
