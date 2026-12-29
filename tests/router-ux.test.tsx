/**
 * Router: typed params, history/back, breadcrumb label, unsaved-changes
 * guard. Plus AppShell wiring (Back button, Alt+Left, detail breadcrumb,
 * collapsible sidebar, Users link).
 *
 * The harness uses a tiny probe instead of real pages so these tests do
 * not depend on page IPC; the AppShell cases mount the real shell with a
 * minimal window.api stub (dashboard calls are allowed to fail).
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { AppShell, SIDEBAR_STORAGE_KEY } from '../src/renderer/layouts/AppShell'
import {
  getNavRouteKey,
  getRouteDef,
  ROUTES,
  RouteProvider,
  RouteView,
  useBreadcrumbLabel,
  useRoute,
  useUnsavedChangesGuard,
} from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

function Probe() {
  const { route, params, navigate, back, canGoBack, breadcrumbLabel } = useRoute()
  return (
    <div>
      <span data-testid="route">{route}</span>
      <span data-testid="params">{JSON.stringify(params)}</span>
      <span data-testid="can-back">{String(canGoBack)}</span>
      <span data-testid="crumb">{breadcrumbLabel ?? ''}</span>
      <button type="button" onClick={() => navigate('invoiceDetail', { id: 'INV-1' })}>
        go-invoice
      </button>
      <button type="button" onClick={() => navigate('invoiceDetail', { id: 'INV-2' })}>
        go-invoice-2
      </button>
      <button type="button" onClick={() => navigate('sales')}>
        go-sales
      </button>
      <button type="button" onClick={back}>
        back
      </button>
    </div>
  )
}

function DirtyForm({ label }: { label?: string }) {
  const [dirty, setDirty] = useState(false)
  const guard = useUnsavedChangesGuard(dirty)
  const { navigate } = useRoute()
  useBreadcrumbLabel(label)
  return (
    <div>
      <button type="button" onClick={() => setDirty(true)}>
        make-dirty
      </button>
      <button
        type="button"
        onClick={() => {
          guard.allowNextNavigation()
          navigate('dashboard')
        }}
      >
        save-and-leave
      </button>
    </div>
  )
}

function mount(ui: React.ReactNode, locale: 'id' | 'en' = 'id') {
  return render(
    <LocaleProvider initialLocale={locale}>
      <RouteProvider initialRoute="sales">{ui}</RouteProvider>
    </LocaleProvider>
  )
}

describe('router — params + history', () => {
  it('navigate passes typed params; back() pops history', () => {
    mount(<Probe />)
    expect(screen.getByTestId('can-back')).toHaveTextContent('false')
    fireEvent.click(screen.getByText('go-invoice'))
    expect(screen.getByTestId('route')).toHaveTextContent('invoiceDetail')
    expect(screen.getByTestId('params')).toHaveTextContent('{"id":"INV-1"}')
    fireEvent.click(screen.getByText('go-invoice-2'))
    expect(screen.getByTestId('params')).toHaveTextContent('{"id":"INV-2"}')
    expect(screen.getByTestId('can-back')).toHaveTextContent('true')
    fireEvent.click(screen.getByText('back'))
    expect(screen.getByTestId('params')).toHaveTextContent('{"id":"INV-1"}')
    fireEvent.click(screen.getByText('back'))
    expect(screen.getByTestId('route')).toHaveTextContent('sales')
    expect(screen.getByTestId('can-back')).toHaveTextContent('false')
    // back() with empty history is a no-op
    fireEvent.click(screen.getByText('back'))
    expect(screen.getByTestId('route')).toHaveTextContent('sales')
  })

  it('navigating to the current location does not grow history', () => {
    mount(<Probe />)
    fireEvent.click(screen.getByText('go-sales'))
    expect(screen.getByTestId('can-back')).toHaveTextContent('false')
  })

  it('detail routes are hidden and map to their parent for the sidebar', () => {
    const details = ROUTES.filter((r) => r.hidden)
    expect(details.map((r) => r.key).sort()).toEqual(
      [
        'billDetail',
        'creditNoteDetail',
        'customerDetail',
        'debitNoteDetail',
        'invoiceDetail',
        'itemDetail',
        'orderDetail',
        'poDetail',
        'quoteDetail',
        'supplierDetail',
      ].sort()
    )
    expect(getNavRouteKey('invoiceDetail')).toBe('sales')
    expect(getNavRouteKey('poDetail')).toBe('purchasing')
    expect(getRouteDef('users').adminOnly).toBe(true)
    expect(getRouteDef('companyProfile').adminOnly).toBe(true)
  })

  it('detail routes pass their id param to the page', async () => {
    // invoiceDetail is the real page now (R-Sales); it asks main for the id it got.
    const getInvoice = vi.fn(async () => ({ ok: false, code: 'SALES_NOT_FOUND', message: 'x' }))
    ;(window as unknown as { api: unknown }).api = {
      getInvoice,
      listCustomers: vi.fn(async () => ({ ok: true, customers: [] })),
      listInventoryItems: vi.fn(async () => ({ ok: true, items: [] })),
    }
    render(
      <LocaleProvider initialLocale="id">
        <RouteProvider initialRoute="invoiceDetail" initialParams={{ id: 'abc-123' }}>
          <RouteView isAdmin />
        </RouteProvider>
      </LocaleProvider>
    )
    expect(await screen.findByTestId('invoice-detail-not-found')).toBeInTheDocument()
    expect(getInvoice).toHaveBeenCalledWith({ id: 'abc-123' })
  })
})

describe('router — breadcrumb label', () => {
  it('useBreadcrumbLabel sets and clears the label', () => {
    function Toggle() {
      const [show, setShow] = useState(true)
      return (
        <>
          {show && <DirtyForm label="Faktur INV-001/2026" />}
          <button type="button" onClick={() => setShow(false)}>
            unmount
          </button>
        </>
      )
    }
    mount(
      <>
        <Probe />
        <Toggle />
      </>
    )
    expect(screen.getByTestId('crumb')).toHaveTextContent('Faktur INV-001/2026')
    fireEvent.click(screen.getByText('unmount'))
    expect(screen.getByTestId('crumb')).toHaveTextContent('')
  })
})

describe('router — unsaved changes guard', () => {
  it('clean form navigates freely', () => {
    mount(
      <>
        <Probe />
        <DirtyForm />
      </>
    )
    fireEvent.click(screen.getByText('go-invoice'))
    expect(screen.getByTestId('route')).toHaveTextContent('invoiceDetail')
  })

  it('dirty form asks first; "Tetap di halaman" stays, "Buang perubahan" leaves', async () => {
    const user = userEvent.setup()
    mount(
      <>
        <Probe />
        <DirtyForm />
      </>
    )
    await user.click(screen.getByText('make-dirty'))
    await user.click(screen.getByText('go-invoice'))
    expect(screen.getByTestId('route')).toHaveTextContent('sales')
    const dialog = await screen.findByTestId('unsaved-changes-dialog')
    await user.click(within(dialog).getByTestId('unsaved-changes-dialog-cancel'))
    expect(screen.getByTestId('route')).toHaveTextContent('sales')

    await user.click(screen.getByText('go-invoice'))
    const again = await screen.findByTestId('unsaved-changes-dialog')
    expect(again).toHaveTextContent('Buang perubahan')
    await user.click(within(again).getByTestId('unsaved-changes-dialog-confirm'))
    expect(screen.getByTestId('route')).toHaveTextContent('invoiceDetail')
  })

  it('back() is guarded too, and allowNextNavigation bypasses once', async () => {
    const user = userEvent.setup()
    mount(
      <>
        <Probe />
        <DirtyForm />
      </>
    )
    await user.click(screen.getByText('go-invoice'))
    await user.click(screen.getByText('make-dirty'))
    await user.click(screen.getByText('back'))
    expect(await screen.findByTestId('unsaved-changes-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('route')).toHaveTextContent('invoiceDetail')
    await user.click(screen.getByTestId('unsaved-changes-dialog-cancel'))
    await user.click(screen.getByText('save-and-leave'))
    expect(screen.getByTestId('route')).toHaveTextContent('dashboard')
  })

  it('the menu entry of the open page leaves its form, asking first when it is dirty', async () => {
    const user = userEvent.setup()
    function ListWithForm() {
      const [form, setForm] = useState(false)
      const { navigateFromMenu } = useRoute()
      return (
        <>
          <button type="button" onClick={() => navigateFromMenu('sales')}>
            menu-sales
          </button>
          {form ? (
            <DirtyForm />
          ) : (
            <button type="button" onClick={() => setForm(true)}>
              new
            </button>
          )}
        </>
      )
    }
    function Keyed() {
      return <ListWithForm key={useRoute().visit} />
    }
    render(
      <LocaleProvider initialLocale="en">
        <RouteProvider initialRoute="sales">
          <Keyed />
        </RouteProvider>
      </LocaleProvider>
    )
    await user.click(screen.getByText('new'))
    await user.click(screen.getByText('menu-sales'))
    expect(screen.getByText('new')).toBeInTheDocument()

    await user.click(screen.getByText('new'))
    await user.click(screen.getByText('make-dirty'))
    await user.click(screen.getByText('menu-sales'))
    await user.click(await screen.findByTestId('unsaved-changes-dialog-cancel'))
    expect(screen.queryByText('new')).toBeNull()
    await user.click(screen.getByText('menu-sales'))
    await user.click(await screen.findByTestId('unsaved-changes-dialog-confirm'))
    expect(screen.getByText('new')).toBeInTheDocument()
  })

  it('arms beforeunload while dirty', () => {
    const add = vi.spyOn(window, 'addEventListener')
    mount(<DirtyForm />)
    expect(add.mock.calls.some(([type]) => type === 'beforeunload')).toBe(false)
    fireEvent.click(screen.getByText('make-dirty'))
    expect(add.mock.calls.some(([type]) => type === 'beforeunload')).toBe(true)
    const evt = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(evt)
    expect(evt.defaultPrevented).toBe(true)
    add.mockRestore()
  })
})

function buildFakeApi(): ErpApi {
  const empty = vi.fn(async () => ({ ok: true as const, customers: [], suppliers: [], rows: [] }))
  return new Proxy({} as Record<string, unknown>, {
    get: (_t, prop) => (prop === 'then' ? undefined : empty),
  }) as unknown as ErpApi
}

function mountShell(role: 'admin' | 'user' = 'admin') {
  ;(window as Window & { api?: ErpApi }).api = buildFakeApi()
  return render(
    <LocaleProvider initialLocale="id">
      <ToastRoot>
        <AppShell user={{ username: 'admin', role }} onLogout={() => {}} initialRoute="dashboard" />
      </ToastRoot>
    </LocaleProvider>
  )
}

describe('AppShell — UX additions', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('shows Pengguna under Sistem for admins only', () => {
    const { unmount } = mountShell('admin')
    const group = screen.getByTestId('sidebar-group-system')
    expect(within(group).getByTestId('sidebar-users')).toHaveTextContent('Pengguna')
    unmount()
    mountShell('user')
    expect(screen.queryByTestId('sidebar-users')).toBeNull()
  })

  it('removes the duplicate sidebar search box (topbar one stays)', () => {
    mountShell()
    const sidebar = screen.getByTestId('app-shell-sidebar')
    expect(within(sidebar).queryByText(/Ctrl\+K/)).toBeNull()
    expect(screen.getByTestId('topbar-search-button')).toHaveTextContent('Cari modul')
  })

  it('Back button appears after navigating and Alt+Left goes back', async () => {
    const user = userEvent.setup()
    mountShell()
    expect(screen.queryByTestId('topbar-back-button')).toBeNull()
    await user.click(screen.getByTestId('sidebar-users'))
    expect(screen.getByTestId('route-view-users')).toBeInTheDocument()
    expect(screen.getByTestId('breadcrumb-section')).toHaveTextContent('Sistem')
    expect(screen.getByTestId('breadcrumb-page')).toHaveTextContent('Pengguna')
    expect(screen.getByTestId('topbar-back-button')).toBeInTheDocument()
    act(() => {
      fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true })
    })
    expect(screen.getByTestId('route-view-dashboard')).toBeInTheDocument()
    expect(screen.queryByTestId('topbar-back-button')).toBeNull()
  })

  it('Ctrl+B toggles the sidebar and remembers the choice', () => {
    // jsdom is 1024px wide → auto-collapsed on mount.
    mountShell()
    const sidebar = screen.getByTestId('app-shell-sidebar')
    expect(sidebar).toHaveAttribute('data-collapsed', 'true')
    // Labels stay available to assistive tech (sr-only) and as tooltips.
    expect(screen.getByTestId('sidebar-dashboard')).toHaveTextContent('Dasbor')
    expect(screen.getByTestId('sidebar-dashboard')).toHaveAttribute('title')
    act(() => {
      fireEvent.keyDown(window, { key: 'b', ctrlKey: true })
    })
    expect(sidebar).toHaveAttribute('data-collapsed', 'false')
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('0')
    fireEvent.click(screen.getByTestId('sidebar-collapse-toggle'))
    expect(sidebar).toHaveAttribute('data-collapsed', 'true')
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('1')
  })
})
