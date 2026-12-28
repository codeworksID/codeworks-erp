/**
 * Bilingual behaviour beyond the message catalogs:
 *   - first launch is in English until a language is chosen,
 *   - the pre-sign-in language switch,
 *   - seeded account / warehouse names follow the UI language unless renamed,
 *   - printed-document default wording follows the UI language unless customised.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SEED_CHART_ACCOUNTS } from '../src/main/accounting/service'
import type { ErpApi } from '../src/preload'
import { LanguageSwitch } from '../src/renderer/components/LanguageSwitch'
import { LOCALE_STORAGE_KEY, LocaleProvider, useLocale } from '../src/renderer/i18n/LocaleProvider'
import {
  DEFAULT_TEMPLATE_CONFIG,
  localizeTemplateConfig,
} from '../src/renderer/lib/documentTemplateConfig'
import {
  DEFAULT_ACCOUNT_NAMES,
  localizeAccountName,
  localizeWarehouseLabel,
  localizeWarehouseName,
} from '../src/shared/defaultNames'

function Probe() {
  const { locale } = useLocale()
  return <span data-testid="locale">{locale}</span>
}

beforeEach(() => window.localStorage.clear())
afterEach(() => {
  window.localStorage.clear()
  Reflect.deleteProperty(window, 'api')
})

describe('first launch language', () => {
  it('is English on a new install, whatever language Windows is in', async () => {
    const healthcheck = vi.fn(async () => ({
      ok: true as const,
      appVersion: 'x',
      runtime: 'main' as const,
      systemLanguage: 'id-ID',
    }))
    ;(window as Window & { api?: ErpApi }).api = { healthcheck } as unknown as ErpApi
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>
    )
    expect(screen.getByTestId('locale')).toHaveTextContent('en')
    expect(healthcheck).not.toHaveBeenCalled()
  })

  it('keeps the language chosen before', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'id')
    const healthcheck = vi.fn()
    ;(window as Window & { api?: ErpApi }).api = { healthcheck } as unknown as ErpApi
    render(
      <LocaleProvider>
        <Probe />
      </LocaleProvider>
    )
    expect(screen.getByTestId('locale')).toHaveTextContent('id')
    expect(healthcheck).not.toHaveBeenCalled()
  })
})

describe('LanguageSwitch', () => {
  it('switches and persists the language', async () => {
    render(
      <LocaleProvider initialLocale="id">
        <LanguageSwitch />
        <Probe />
      </LocaleProvider>
    )
    await userEvent.click(screen.getByTestId('language-switch'))
    expect(screen.getByTestId('language-option-id')).toHaveAttribute('aria-checked', 'true')
    await userEvent.click(screen.getByTestId('language-option-en'))
    await waitFor(() => expect(screen.getByTestId('locale')).toHaveTextContent('en'))
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
  })
})

describe('default record names', () => {
  it('covers every seeded account, with the seeded Indonesian name', () => {
    for (const a of SEED_CHART_ACCOUNTS) {
      expect(DEFAULT_ACCOUNT_NAMES[a.code]?.id).toBe(a.name)
    }
  })

  it('translates still-default names and keeps renamed ones', () => {
    expect(localizeAccountName('1200', 'Piutang Usaha', 'en')).toBe('Accounts Receivable')
    expect(localizeAccountName('1200', 'Accounts Receivable', 'id')).toBe('Piutang Usaha')
    expect(localizeAccountName('1200', 'Piutang Dagang', 'en')).toBe('Piutang Dagang')
    expect(localizeAccountName('6100', 'Beban Iklan', 'en')).toBe('Beban Iklan')
    expect(localizeWarehouseName('MAIN', 'Main Warehouse', 'id')).toBe('Gudang Utama')
    expect(localizeWarehouseName('MAIN', 'Gudang Pusat', 'en')).toBe('Gudang Pusat')
    expect(localizeWarehouseName('SBY', 'Main Warehouse', 'id')).toBe('Main Warehouse')
    expect(localizeWarehouseLabel('Main Warehouse', 'id')).toBe('Gudang Utama')
    expect(localizeWarehouseLabel('Gudang Surabaya', 'en')).toBe('Gudang Surabaya')
  })
})

describe('printed document wording', () => {
  it('default wording follows the language; customised text is kept', () => {
    const en = localizeTemplateConfig(DEFAULT_TEMPLATE_CONFIG, 'en')
    expect(en.labels.salesInvoiceTitle).toBe('SALES INVOICE')
    expect(en.labels.customerLabel).toBe('Bill To')
    expect(en.terms.footerNote).toBe('Thank you for your business and your trust.')
    expect(localizeTemplateConfig(en, 'id').labels.salesInvoiceTitle).toBe('FAKTUR PENJUALAN')

    const custom = {
      ...DEFAULT_TEMPLATE_CONFIG,
      labels: { ...DEFAULT_TEMPLATE_CONFIG.labels, salesInvoiceTitle: 'INVOICE / FAKTUR' },
    }
    expect(localizeTemplateConfig(custom, 'en').labels.salesInvoiceTitle).toBe('INVOICE / FAKTUR')
    // Non-text sections are untouched.
    expect(en.styling).toEqual(DEFAULT_TEMPLATE_CONFIG.styling)
  })
})
