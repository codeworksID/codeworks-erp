/**
 * UI follow-ups: period lock control, settings
 * exchange-rate form, display-currency save failure.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { PeriodLockControl } from '../src/renderer/pages/accounting/PeriodLockControl'
import { SettingsPage } from '../src/renderer/pages/settings/SettingsPage'
import { RouteProvider } from '../src/renderer/router'
import { DisplayCurrencyProvider, useDisplayCurrency } from '../src/renderer/state/DisplayCurrency'

type W = { api?: Record<string, unknown> }
const setApi = (api: Record<string, unknown>) => {
  ;(window as unknown as W).api = api
}

function wrap(node: React.ReactNode, locale: 'en' | 'id' = 'en') {
  return render(
    <LocaleProvider initialLocale={locale}>
      <ToastRoot>{node}</ToastRoot>
    </LocaleProvider>
  )
}

afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

describe('PeriodLockControl', () => {
  it('loads the closed-through date and closes a new period', async () => {
    const closePeriod = vi.fn(async () => ({ ok: true, closedThroughDate: '2026-06-30' }))
    setApi({
      getClosedPeriod: vi.fn(async () => ({ ok: true, closedThroughDate: '2026-03-31' })),
      closePeriod,
    })
    wrap(<PeriodLockControl />)
    const input = (await screen.findByTestId('period-lock-date')) as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('2026-03-31'))
    fireEvent.change(input, { target: { value: '2026-06-30' } })
    await userEvent.click(screen.getByTestId('period-lock-save'))
    // Closing the books asks for confirmation first.
    expect(closePeriod).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByTestId('period-lock-confirm-confirm'))
    await waitFor(() =>
      expect(closePeriod).toHaveBeenCalledWith({ closedThroughDate: '2026-06-30' })
    )
    expect(await screen.findByText(/Books closed through 30 Jun 2026/i)).toBeInTheDocument()
    expect(screen.getByTestId('period-lock-status')).toHaveTextContent('Closed through 30 Jun 2026')
  })

  it('maps ACCOUNTING_PERIOD_CLOSED-style failures to a clear toast', async () => {
    setApi({
      getClosedPeriod: vi.fn(async () => ({ ok: true, closedThroughDate: null })),
      closePeriod: vi.fn(async () => ({
        ok: false,
        code: 'ACCOUNTING_PERIOD_CLOSED',
        message: 'period_closed',
      })),
    })
    wrap(<PeriodLockControl />)
    fireEvent.change(await screen.findByTestId('period-lock-date'), {
      target: { value: '2026-01-31' },
    })
    await userEvent.click(screen.getByTestId('period-lock-save'))
    await userEvent.click(await screen.findByTestId('period-lock-confirm-confirm'))
    expect(await screen.findByText(/closed accounting period/i)).toBeInTheDocument()
  })
})

describe('Settings — exchange rates', () => {
  it('saves a manual rate via setFxRate and refreshes the table', async () => {
    const setFxRate = vi.fn(async () => ({
      ok: true,
      rate: {
        id: 'r1',
        baseCurrency: 'USD',
        quoteCurrency: 'IDR',
        rate: '16250',
        asOfUtc: 1,
        source: 'manual',
      },
    }))
    const listFxRates = vi.fn(async () => ({ ok: true, rates: [] }))
    setApi({
      getSettings: vi.fn(async () => ({ ok: true, settings: [] })),
      setSetting: vi.fn(async () => ({ ok: true })),
      listFxRates,
      refreshFxRates: vi.fn(),
      listSequences: vi.fn(async () => ({ ok: true, sequences: [] })),
      setFxRate,
    })
    wrap(
      <RouteProvider initialRoute="settings">
        <SettingsPage />
      </RouteProvider>
    )
    await userEvent.click(screen.getByTestId('tab-fxRates'))
    fireEvent.change(await screen.findByTestId('fx-set-rate-value'), { target: { value: '16250' } })
    await userEvent.click(screen.getByTestId('fx-set-rate-save'))
    await waitFor(() =>
      expect(setFxRate).toHaveBeenCalledWith({ base: 'USD', quote: 'IDR', rate: '16250' })
    )
    await waitFor(() => expect(listFxRates.mock.calls.length).toBeGreaterThanOrEqual(2))
  })

  it('explains fx_provider_not_configured on refresh', async () => {
    setApi({
      getSettings: vi.fn(async () => ({ ok: true, settings: [] })),
      listFxRates: vi.fn(async () => ({ ok: true, rates: [] })),
      refreshFxRates: vi.fn(async () => {
        throw new Error('fx_provider_not_configured: no FX rate provider is configured')
      }),
      listSequences: vi.fn(async () => ({ ok: true, sequences: [] })),
    })
    wrap(
      <RouteProvider initialRoute="settings">
        <SettingsPage />
      </RouteProvider>
    )
    await userEvent.click(screen.getByTestId('tab-fxRates'))
    await userEvent.click(await screen.findByTestId('fx-refresh-button'))
    expect(await screen.findByText(/Enter rates manually/)).toBeInTheDocument()
  })
})

describe('DisplayCurrency — save failure', () => {
  function Probe() {
    const { setCurrency } = useDisplayCurrency()
    return (
      <button type="button" onClick={() => void setCurrency('IDR')}>
        save
      </button>
    )
  }

  it('toasts when settings:set rejects the write', async () => {
    setApi({
      getSettings: vi.fn(async () => ({ ok: true, settings: [] })),
      setSetting: vi.fn(async () => ({ ok: false, reason: 'FORBIDDEN', message: 'admin only' })),
    })
    wrap(
      <DisplayCurrencyProvider>
        <Probe />
      </DisplayCurrencyProvider>
    )
    await userEvent.click(screen.getByText('save'))
    expect(await screen.findByText('Failed to save the display currency')).toBeInTheDocument()
  })
})
