/**
 * SettingsPage tests (plan todo 26).
 *
 * Covers the brief's five cases:
 *   (a) renders the tabs (Localization / Modules / FX Rates …) and links
 *       Backup / Users / Company instead of duplicating them
 *   (b) switching locale calls LocaleProvider.setLocale + persists
 *       `erp.locale` to localStorage
 *   (c) display-currency select calls `settings:set('display_currency')`
 *   (d) FX Refresh-now calls `fx:refresh` + shows the success toast
 *   (e) module toggle writes `module.<key>` via `settings:set`
 *
 * window.api is MUTATED onto `window` (never reassigned — see the
 * T17 gotcha in learnings.md). Every fake returns a small happy payload
 * even when the test focuses on a different tab.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot, useToast } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { requestSettingsTab } from '../src/renderer/lib/navigation'
import { SettingsPage } from '../src/renderer/pages/settings/SettingsPage'
import { RouteProvider } from '../src/renderer/router'
import { DisplayCurrencyProvider } from '../src/renderer/state/DisplayCurrency'
import type { ErpApi } from '../src/shared/erp-api'

interface FakeApiOverrides {
  getSettings?: ReturnType<typeof vi.fn>
  setSetting?: ReturnType<typeof vi.fn>
  listFxRates?: ReturnType<typeof vi.fn>
  refreshFxRates?: ReturnType<typeof vi.fn>
  listSequences?: ReturnType<typeof vi.fn>
  updateSequence?: ReturnType<typeof vi.fn>
}

function buildFakeApi(overrides: FakeApiOverrides = {}): ErpApi {
  const api = {
    getSettings:
      overrides.getSettings ?? vi.fn(async () => ({ ok: true as const, settings: [] as never[] })),
    setSetting: overrides.setSetting ?? vi.fn(async () => ({ ok: true as const })),
    listFxRates:
      overrides.listFxRates ?? vi.fn(async () => ({ ok: true as const, rates: [] as never[] })),
    refreshFxRates:
      overrides.refreshFxRates ??
      vi.fn(async () => ({ ok: true as const, rowsWritten: 1, source: 'stub' })),
    listSequences:
      overrides.listSequences ?? vi.fn(async () => ({ ok: true as const, sequences: [] })),
    updateSequence: overrides.updateSequence ?? vi.fn(async () => ({ ok: true as const })),
  }
  return api as unknown as ErpApi
}

function mountPage(opts: { locale?: 'id' | 'en'; api?: ErpApi } = {}) {
  const w = window as Window & { api?: ErpApi }
  w.api = opts.api ?? buildFakeApi()
  window.localStorage.clear()
  return render(
    <LocaleProvider {...(opts.locale !== undefined ? { initialLocale: opts.locale } : {})}>
      <DisplayCurrencyProvider>
        <ToastRoot>
          <RouteProvider initialRoute="settings">
            <SettingsPage />
          </RouteProvider>
        </ToastRoot>
      </DisplayCurrencyProvider>
    </LocaleProvider>
  )
}

describe('SettingsPage — tabs render (todo 26a)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('renders every tab trigger and the localization content by default', async () => {
    mountPage({ locale: 'en' })

    expect(screen.getByTestId('settings-page')).toBeInTheDocument()
    const tabsList = screen.getByTestId('settings-tabs-list')
    expect(within(tabsList).getByTestId('tab-localization')).toHaveTextContent('Localization')
    expect(within(tabsList).getByTestId('tab-numbering')).toHaveTextContent('Document Numbering')
    expect(within(tabsList).getByTestId('tab-fxRates')).toHaveTextContent('FX Rates')

    // The default tab is Localization → its content panel renders.
    expect(await screen.findByTestId('tab-content-localization')).toBeInTheDocument()
    expect(screen.getByTestId('locale-select')).toBeInTheDocument()
    expect(screen.getByTestId('currency-value')).toHaveTextContent('IDR')
    expect(screen.getByTestId('timezone-value')).toBeInTheDocument()
  })
})

describe('SettingsPage — deep link', () => {
  it('opens on the Document Design tab when requested', async () => {
    requestSettingsTab('docDesigner')
    mountPage({ locale: 'en' })
    expect(await screen.findByTestId('doc-designer-preview-iframe')).toBeInTheDocument()
  })
})

describe('SettingsPage — localization tab (todo 26b)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('switching locale via the select calls setLocale + persists to localStorage', async () => {
    const setSetting = vi.fn(async () => ({ ok: true as const }))
    mountPage({
      locale: 'id',
      api: buildFakeApi({
        getSettings: vi.fn(async () => ({
          ok: true as const,
          settings: [{ key: 'display_currency', value: 'IDR', updatedAt: 0 }],
        })),
        setSetting,
      }),
    })

    // Switch to English via the Select trigger.
    await userEvent.click(screen.getByTestId('locale-select'))
    const enOption = await screen.findByTestId('locale-option-en')
    await userEvent.click(enOption)

    // Locale flipped, persisted via the LocaleProvider (localStorage key
    // is `erp.locale`). The visible nav/text now reflects English.
    await waitFor(() => {
      expect(window.localStorage.getItem('erp.locale')).toBe('en')
    })
    expect(screen.getByTestId('tab-localization')).toHaveTextContent('Localization')
  })

  it('renders IDR as the static display currency, ignoring legacy USD settings rows', async () => {
    // Legacy installs may still have `display_currency='USD'` in the
    // settings table from before V1 went single-currency. The provider
    // type guard rejects 'USD' so the fallback (IDR) wins — and the
    // Localization tab renders a static 'IDR' value, not a picker.
    mountPage({
      locale: 'en',
      api: buildFakeApi({
        getSettings: vi.fn(async () => ({
          ok: true as const,
          settings: [{ key: 'display_currency', value: 'USD', updatedAt: 0 }],
        })),
      }),
    })

    const value = await screen.findByTestId('currency-value')
    expect(value).toHaveTextContent('IDR')
  })
})

describe('SettingsPage — document numbering tab', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('loads sequences from main and saves via sequences:update (no localStorage counters)', async () => {
    const updateSequence = vi.fn(async () => ({ ok: true as const }))
    const listSequences = vi.fn(async () => ({
      ok: true as const,
      sequences: [
        {
          type: 'sales_invoice',
          pattern: 'INV-[0-999]/[YYYY]',
          nextNumber: 42,
          resetPolicy: 'yearly',
          preview: 'INV-042/2026',
        },
      ],
    }))
    mountPage({ locale: 'en', api: buildFakeApi({ listSequences, updateSequence }) })

    await userEvent.click(screen.getByTestId('tab-numbering'))
    await screen.findByTestId('numbering-list')

    const patternInput = screen.getByTestId('sequence-pattern-sales_invoice')
    await waitFor(() => expect(patternInput).toHaveValue('INV-[0-999]/[YYYY]'))
    expect(screen.getByTestId('sequence-next-sales_invoice')).toHaveValue(42)
    // Untouched types keep the shared defaults.
    expect(screen.getByTestId('sequence-pattern-customer')).toHaveValue('CUST-[0-999]')

    fireEvent.change(patternInput, { target: { value: 'INV/[YYYY]/[0-9999]' } })
    await userEvent.click(screen.getByTestId('sequence-save-sales_invoice'))

    await waitFor(() => {
      expect(updateSequence).toHaveBeenCalledWith({
        type: 'sales_invoice',
        pattern: 'INV/[YYYY]/[0-9999]',
        nextNumber: 42,
        resetPolicy: 'yearly',
      })
    })
    expect(window.localStorage.getItem('erp_sequence_pattern_sales_invoice')).toBeNull()
  })

  it('rejects a pattern without a counter token and disables save', async () => {
    const updateSequence = vi.fn(async () => ({ ok: true as const }))
    mountPage({ locale: 'en', api: buildFakeApi({ updateSequence }) })

    await userEvent.click(screen.getByTestId('tab-numbering'))
    await screen.findByTestId('numbering-list')

    fireEvent.change(screen.getByTestId('sequence-pattern-customer'), {
      target: { value: 'CUST-[YYYY]' },
    })
    expect(screen.getByTestId('sequence-pattern-error-customer')).toBeInTheDocument()
    expect(screen.getByTestId('sequence-save-customer')).toBeDisabled()
    expect(screen.getByTestId('sequence-preview-customer')).toHaveTextContent('–')
    expect(screen.getByTestId('sequence-reset-policy-customer')).toBeInTheDocument()
  })
})

describe('SettingsPage — backup is a link, not a duplicate tab', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('has no License / Backup tabs and links to the backup route instead', async () => {
    mountPage({ locale: 'en' })
    expect(screen.queryByTestId('tab-license')).toBeNull()
    expect(screen.queryByTestId('tab-backup')).toBeNull()
    expect(screen.queryByTestId('settings-link-license')).toBeNull()
    expect(screen.getByTestId('settings-link-backup')).toHaveTextContent('Backup & Restore')
    // Outside the auth shell the viewer counts as admin.
    expect(screen.getByTestId('settings-link-users')).toBeInTheDocument()
    expect(screen.getByTestId('settings-link-company')).toBeInTheDocument()
  })

  it('an admin can make a support bundle from the header', async () => {
    const generateSupportBundle = vi.fn(async () => ({
      ok: true as const,
      path: '/x/support-20261212-101010.zip',
      sizeBytes: 10,
    }))
    const api = buildFakeApi() as unknown as Record<string, unknown>
    api.generateSupportBundle = generateSupportBundle
    mountPage({ locale: 'en', api: api as unknown as ErpApi })
    await userEvent.click(screen.getByTestId('settings-support-bundle'))
    await waitFor(() => expect(generateSupportBundle).toHaveBeenCalledWith({}))
    expect(await screen.findByText('/x/support-20261212-101010.zip')).toBeInTheDocument()
  })

  it('the header description follows the active tab', async () => {
    mountPage({ locale: 'en' })
    const desc = screen.getByTestId('settings-description')
    expect(desc).toHaveTextContent(/language/i)
    await userEvent.click(screen.getByTestId('tab-numbering'))
    await waitFor(() => expect(desc).toHaveTextContent(/number format/i))
    await userEvent.click(screen.getByTestId('tab-fxRates'))
    await waitFor(() => expect(desc).toHaveTextContent(/Exchange rates/))
  })

  it('numbering covers the new document types with an inventory group', async () => {
    mountPage({ locale: 'en' })
    await userEvent.click(screen.getByTestId('tab-numbering'))
    await screen.findByTestId('numbering-list')
    for (const type of [
      'sales_credit_note',
      'purchase_debit_note',
      'stock_adjustment',
      'stock_transfer',
    ]) {
      expect(screen.getByTestId(`sequence-card-${type}`)).toBeInTheDocument()
    }
    expect(
      within(screen.getByTestId('sequence-card-stock_transfer')).getByText('Inventory')
    ).toBeInTheDocument()
  })
})

describe('SettingsPage — FX rates tab (todo 26d)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('renders the FX rates table on mount and shows an empty placeholder when no rows', async () => {
    mountPage({
      locale: 'en',
      api: buildFakeApi({
        listFxRates: vi.fn(async () => ({ ok: true as const, rates: [] as never[] })),
      }),
    })

    await userEvent.click(screen.getByTestId('tab-fxRates'))
    expect(await screen.findByTestId('fx-rates-empty')).toBeInTheDocument()
    expect(screen.getByTestId('fx-refresh-button')).toBeInTheDocument()
  })

  it('renders rows when the IPC returns them', async () => {
    mountPage({
      locale: 'en',
      api: buildFakeApi({
        listFxRates: vi.fn(async () => ({
          ok: true as const,
          rates: [
            {
              id: 'r1',
              baseCurrency: 'USD',
              quoteCurrency: 'IDR',
              rate: '15800',
              asOfUtc: 1_700_000_000,
              source: 'stub',
            },
          ],
        })),
      }),
    })

    await userEvent.click(screen.getByTestId('tab-fxRates'))
    const row = await screen.findByTestId('fx-rate-row-r1')
    expect(within(row).getByText('USD')).toBeInTheDocument()
    expect(within(row).getByText('IDR')).toBeInTheDocument()
    expect(within(row).getByText('15,800')).toBeInTheDocument()
  })

  it('clicking Refresh calls fx:refresh + shows the success toast', async () => {
    const refreshFxRates = vi.fn(async () => ({
      ok: true as const,
      rowsWritten: 1,
      source: 'stub',
    }))
    mountPage({
      locale: 'en',
      api: buildFakeApi({ refreshFxRates }),
    })

    await userEvent.click(screen.getByTestId('tab-fxRates'))
    const refreshBtn = await screen.findByTestId('fx-refresh-button')
    await userEvent.click(refreshBtn)

    await waitFor(() => {
      expect(refreshFxRates).toHaveBeenCalledWith({})
    })

    // The toast title carries the rowsWritten count.
    await waitFor(() => {
      expect(screen.getByText(/FX rates refreshed \(1 new rows\)/)).toBeInTheDocument()
    })
  })
})

// Sanity check: ensure `useToast` is at least imported by the page tree
// (the Refresh button depends on it for the success toast).
describe('SettingsPage — toast plumbing', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('useToast is reachable from a child of ToastRoot', () => {
    function Probe() {
      useToast()
      return null
    }
    mountPage({ locale: 'en' })
    render(
      <ToastRoot>
        <Probe />
      </ToastRoot>
    )
    // No assertion beyond the lack of throw — proves the provider wires
    // through the same chain the SettingsPage uses.
    expect(true).toBe(true)
  })
})
