/**
 * Help engine: spotlight tour, help panel (F1 / page topic), dashboard
 * getting-started checklist and the once-per-user welcome dialog.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GettingStartedCard } from '../src/renderer/help/GettingStartedCard'
import { HelpProvider, useHelp } from '../src/renderer/help/HelpContext'
import { TourOverlay } from '../src/renderer/help/TourOverlay'
import type { TourStep } from '../src/renderer/help/types'
import { WelcomeGate } from '../src/renderer/help/WelcomeGate'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { RouteProvider, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

vi.mock('../src/renderer/auth/AuthContext', () => ({
  useOptionalAuth: () => ({ user: { id: 'u1', username: 'owner', role: 'admin' } }),
}))

const STATUS = {
  companyProfile: true,
  customers: 3,
  suppliers: 0,
  items: 0,
  purchases: 0,
  invoices: 0,
  backups: 0,
  suppressWelcome: false,
}

function installApi(opts: { status?: Partial<typeof STATUS>; settings?: Record<string, string> }) {
  const settings = opts.settings ?? {}
  const api = {
    getOnboardingStatus: vi.fn(async () => ({
      ok: true as const,
      status: { ...STATUS, ...opts.status },
    })),
    getSettings: vi.fn(async () => ({
      ok: true as const,
      settings: Object.entries(settings).map(([key, value]) => ({ key, value, updatedAt: 0 })),
    })),
    setSetting: vi.fn(async () => ({ ok: true as const, changed: true })),
  }
  ;(window as Window & { api?: ErpApi }).api = api as unknown as ErpApi
  return api
}

function CurrentRoute() {
  const { route, params } = useRoute()
  return (
    <output data-testid="route">
      {route} {params.action} {params.tab}
    </output>
  )
}

function wrap(children: ReactNode) {
  return render(
    <LocaleProvider initialLocale="en">
      <RouteProvider>
        <HelpProvider>{children}</HelpProvider>
      </RouteProvider>
    </LocaleProvider>
  )
}

/** jsdom has no layout: give elements with a data-testid a real-looking box. */
let rectSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const has = this.hasAttribute('data-testid') && this.dataset.testid?.startsWith('target-')
    return (
      has
        ? { top: 10, left: 10, width: 100, height: 30, right: 110, bottom: 40 }
        : {
            top: 0,
            left: 0,
            width: 0,
            height: 0,
            right: 0,
            bottom: 0,
          }
    ) as DOMRect
  })
})
afterEach(() => {
  rectSpy.mockRestore()
})

const STEPS: TourStep[] = [
  { titleKey: 'help.shell.welcome.title', bodyKey: 'help.shell.welcome.body' },
  { target: 'target-a', titleKey: 'help.shell.nav.title', bodyKey: 'help.shell.nav.body' },
  {
    target: 'target-missing',
    titleKey: 'help.shell.search.title',
    bodyKey: 'help.shell.search.body',
  },
  { target: 'target-b', titleKey: 'help.shell.user.title', bodyKey: 'help.shell.user.body' },
]

describe('TourOverlay', () => {
  function mountTour(onClose: (completed: boolean) => void) {
    return render(
      <LocaleProvider initialLocale="en">
        <div data-testid="target-a">A</div>
        <div data-testid="target-b">B</div>
        <TourOverlay steps={STEPS} onClose={onClose} />
      </LocaleProvider>
    )
  }

  it('skips steps whose target is missing and walks to Finish', async () => {
    const onClose = vi.fn()
    mountTour(onClose)
    expect(await screen.findByText('Step 1 of 3')).toBeInTheDocument()
    expect(screen.queryByTestId('tour-spotlight')).toBeNull()
    fireEvent.click(screen.getByTestId('tour-next'))
    expect(screen.getByTestId('tour-title')).toHaveTextContent('The main menu')
    expect(screen.getByTestId('tour-spotlight')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('tour-next'))
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Your account')
    fireEvent.click(screen.getByTestId('tour-back'))
    expect(screen.getByTestId('tour-title')).toHaveTextContent('The main menu')
    fireEvent.click(screen.getByTestId('tour-next'))
    expect(screen.getByTestId('tour-next')).toHaveTextContent('Finish')
    fireEvent.click(screen.getByTestId('tour-next'))
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('Esc and Skip close without completing; arrow keys navigate', async () => {
    const onClose = vi.fn()
    mountTour(onClose)
    await screen.findByText('Step 1 of 3')
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByText('Step 2 of 3')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledWith(false)
    fireEvent.click(screen.getByTestId('tour-skip'))
    expect(onClose).toHaveBeenLastCalledWith(false)
  })
})

describe('HelpPanel', () => {
  function Opener() {
    const { openHelp } = useHelp()
    return (
      <button type="button" data-testid="open-help" onClick={openHelp}>
        ?
      </button>
    )
  }

  it('shows the current page tutorial and toggles with F1', async () => {
    installApi({})
    wrap(<Opener />)
    fireEvent.click(screen.getByTestId('open-help'))
    expect(await screen.findByTestId('help-panel')).toBeInTheDocument()
    expect(screen.getByTestId('help-panel-title')).toHaveTextContent('Dashboard')
    expect(screen.getByTestId('help-section-0')).toHaveTextContent('Reading the dashboard')
    expect(screen.getByTestId('help-start-page-tour')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'F1' })
    await waitFor(() => expect(screen.queryByTestId('help-panel')).toBeNull())
    fireEvent.keyDown(window, { key: 'F1' })
    expect(await screen.findByTestId('help-panel')).toBeInTheDocument()
  })
})

describe('GettingStartedCard', () => {
  it('ticks steps off from real data and shows progress', async () => {
    installApi({})
    wrap(<GettingStartedCard />)
    expect(await screen.findByTestId('getting-started-card')).toBeInTheDocument()
    expect(screen.getByTestId('getting-started-progress')).toHaveTextContent('2 of 7 done')
    expect(screen.getByTestId('getting-started-step-customer')).toHaveAttribute('data-done', 'true')
    expect(screen.getByTestId('getting-started-step-supplier')).toHaveAttribute(
      'data-done',
      'false'
    )
    expect(screen.queryByTestId('getting-started-go-customer')).toBeNull()
    expect(screen.getByTestId('getting-started-go-supplier')).toBeInTheDocument()
  })

  it('a backup the app made by itself is not claimed as the user’s own step', async () => {
    installApi({ status: { backups: 1 } })
    wrap(<GettingStartedCard />)
    const step = await screen.findByTestId('getting-started-step-backup')
    expect(step).toHaveAttribute('data-done', 'true')
    expect(step).toHaveTextContent('The app makes one every night by itself')
    expect(step).not.toHaveTextContent('Make your first backup')
  })

  it('hiding it saves the preference', async () => {
    const api = installApi({})
    wrap(<GettingStartedCard />)
    fireEvent.click(await screen.findByTestId('getting-started-hide'))
    expect(screen.queryByTestId('getting-started-card')).toBeNull()
    expect(api.setSetting).toHaveBeenCalledWith({
      key: 'onboarding.checklist_dismissed',
      value: '1',
    })
  })

  it('stays hidden when dismissed or when everything is done', async () => {
    const api = installApi({ settings: { 'onboarding.checklist_dismissed': '1' } })
    const { unmount } = wrap(<GettingStartedCard />)
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByTestId('getting-started-card')).toBeNull()
    unmount()

    const api2 = installApi({
      status: { suppliers: 1, items: 1, purchases: 1, invoices: 1, backups: 1 },
    })
    wrap(<GettingStartedCard />)
    await waitFor(() => expect(api2.getOnboardingStatus).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByTestId('getting-started-card')).toBeNull()
  })
})

describe('WelcomeGate', () => {
  it('greets a user once; skipping marks it seen', async () => {
    const api = installApi({})
    wrap(<WelcomeGate />)
    expect(await screen.findByTestId('welcome-dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('welcome-skip'))
    await waitFor(() => expect(screen.queryByTestId('welcome-dialog')).toBeNull())
    expect(api.setSetting).toHaveBeenCalledWith({ key: 'onboarding.tour_seen.u1', value: '1' })
  })

  it('stays away when already seen or suppressed (e2e)', async () => {
    const api = installApi({ settings: { 'onboarding.tour_seen.u1': '1' } })
    const { unmount } = wrap(<WelcomeGate />)
    await waitFor(() => expect(api.getOnboardingStatus).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByTestId('welcome-dialog')).toBeNull()
    unmount()

    const api2 = installApi({ status: { suppressWelcome: true } })
    wrap(<WelcomeGate />)
    await waitFor(() => expect(api2.getOnboardingStatus).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByTestId('welcome-dialog')).toBeNull()
  })

  it('opens the sales page for a first invoice and marks the welcome seen', async () => {
    const api = installApi({})
    wrap(
      <>
        <WelcomeGate />
        <CurrentRoute />
      </>
    )
    fireEvent.click(await screen.findByTestId('welcome-invoice'))
    expect(screen.getByTestId('route')).toHaveTextContent('sales new invoices')
    expect(screen.queryByTestId('tour-overlay')).toBeNull()
    expect(api.setSetting).toHaveBeenCalledWith({ key: 'onboarding.tour_seen.u1', value: '1' })
  })

  it('"Take the tour" starts the welcome tour', async () => {
    installApi({})
    wrap(<WelcomeGate />)
    fireEvent.click(await screen.findByTestId('welcome-start-tour'))
    expect(await screen.findByTestId('tour-overlay')).toBeInTheDocument()
    expect(screen.getByTestId('tour-title')).toHaveTextContent('Welcome aboard')
  })
})
