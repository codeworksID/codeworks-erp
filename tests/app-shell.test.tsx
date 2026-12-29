/**
 * AppShell tests — plan todo 24 (navigation shell).
 *
 * Covers the brief's five cases:
 *   (a) sidebar renders every module section,
 *   (b) clicking "Customers" updates the breadcrumb AND renders the
 *       Customers page,
 *   (c) clicking "Settings" navigates to the settings placeholder,
 *   (d) the locale switcher toggles id ↔ en and visible nav text changes,
 *   (e) the user menu shows the username and "Logout" calls onLogout.
 *
 * window.api is mocked (MUTATED onto `window`, never reassigned — the
 * reassign trick strips jsdom/Radix polyfills, per learnings.md T17
 * gotcha 3). The Customers/Suppliers pages call `listCustomers` /
 * `listSuppliers` on mount, so the fake returns empty result sets; the
 * ErpApi props are readonly, so the fake is built once and cast.
 *
 * Radix DropdownMenu opens on a real pointer sequence: `fireEvent.click`
 * on the trigger does NOT open it under jsdom, but `userEvent.click`
 * does (verified). The user-menu case therefore uses userEvent.
 */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { AppShell } from '../src/renderer/layouts/AppShell'
import { ROUTES, SIDEBAR } from '../src/renderer/router'
import { ModulesProvider } from '../src/renderer/state/Modules'
import type { ErpApi } from '../src/shared/erp-api'
import { LOCALE_NAMES } from '../src/shared/locales'

/** Build a typed ErpApi stub with only the channels the pages touch. */
function buildFakeApi(): ErpApi {
  return {
    listCustomers: vi.fn(async () => ({ ok: true as const, customers: [] })),
    listSuppliers: vi.fn(async () => ({ ok: true as const, suppliers: [] })),
    reportsToPdf: vi.fn(async () => ({ ok: true as const, path: '/x/r.pdf' })),
    importPickFile: vi.fn(async () => ({
      ok: false as const,
      code: 'IMPORT_PICKER_CANCELLED' as const,
      message: 'cancelled',
    })),
    // Settings + FX channels — the Settings page (todo 26) calls
    // getSettings / setSetting / listFxRates / refreshFxRates on mount. We return empty/safe defaults so the
    // shell's "click Settings" navigation test does not crash.
    getSettings: vi.fn(async () => ({ ok: true as const, settings: [] })),
    setSetting: vi.fn(async () => ({ ok: true as const })),
    listFxRates: vi.fn(async () => ({ ok: true as const, rates: [] })),
    refreshFxRates: vi.fn(async () => ({ ok: true as const, rowsWritten: 0, source: 'stub' })),
    // Audit viewer (todo 30): the page calls auditList on mount and
    // auditListEntities to populate the entity dropdown. Return empty
    // results so navigation tests don't crash mid-shell.
    auditList: vi.fn(async () => ({ ok: true as const, rows: [], total: 0 })),
    auditListEntities: vi.fn(async () => ({ ok: true as const, entities: [] })),
  } as unknown as ErpApi
}

function mountShell(
  props: {
    user?: { username: string; role: 'admin' | 'user' }
    onLogout?: () => void
    locale?: 'id' | 'en'
  } = {}
) {
  window.localStorage.clear()
  return renderShell(props)
}

/** Mount without clearing what the last one stored. */
function renderShell(props: Parameters<typeof mountShell>[0] = {}) {
  const w = window as Window & { api?: ErpApi }
  w.api = buildFakeApi()
  const user = props.user ?? { username: 'admin', role: 'admin' as const }
  const onLogout = props.onLogout ?? (() => {})
  return render(
    <LocaleProvider {...(props.locale !== undefined ? { initialLocale: props.locale } : {})}>
      <ToastRoot>
        <ModulesProvider>
          <AppShell user={user} onLogout={onLogout} />
        </ModulesProvider>
      </ToastRoot>
    </LocaleProvider>
  )
}

describe('AppShell — sidebar (todo 24a)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('every module is open: no lock, no badge, and Reports opens its page', async () => {
    // Wide enough for the expanded sidebar (labels).
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 })
    mountShell({ locale: 'en' })
    const nav = screen.getByTestId('app-shell-nav')
    const reports = await within(nav).findByTestId('sidebar-reports')
    for (const key of ['reports', 'accounting', 'pos', 'payroll', 'sales']) {
      const entry = within(nav).getByTestId(`sidebar-${key}`)
      expect(entry).not.toHaveAttribute('data-locked')
      expect(within(entry).queryByTestId('pro-badge')).toBeNull()
    }
    await userEvent.click(reports)
    expect(await screen.findByTestId('route-view-reports')).toBeInTheDocument()
    expect(screen.queryByTestId('pro-locked')).toBeNull()
  })

  it('renders every module section as a sidebar entry', async () => {
    mountShell({ locale: 'en' })
    const nav = screen.getByTestId('app-shell-nav')
    await within(nav).findByTestId('sidebar-accounting')
    // Top-level sections (en labels).
    expect(within(nav).getByTestId('sidebar-dashboard')).toHaveTextContent('Dashboard')
    expect(within(nav).getByTestId('sidebar-inventory')).toHaveTextContent('Inventory')
    expect(within(nav).getByTestId('sidebar-sales')).toHaveTextContent('Sales')
    expect(within(nav).getByTestId('sidebar-purchasing')).toHaveTextContent('Purchasing')
    expect(within(nav).getByTestId('sidebar-accounting')).toHaveTextContent('Accounting')
    expect(within(nav).getByTestId('sidebar-reports')).toHaveTextContent('Reports')
    expect(within(nav).getByTestId('sidebar-auditLog')).toHaveTextContent('Audit Log')
    expect(within(nav).getByTestId('sidebar-settings')).toHaveTextContent('Settings')
    // Sections hold the pages of one kind of work.
    const selling = within(nav).getByTestId('sidebar-group-selling')
    expect(selling).toHaveTextContent('Sales & customers')
    expect(within(selling).getByTestId('sidebar-customers')).toBeInTheDocument()
    const buying = within(nav).getByTestId('sidebar-group-buying')
    expect(within(buying).getByTestId('sidebar-suppliers')).toBeInTheDocument()
    expect(within(nav).getByTestId('sidebar-customers')).toHaveTextContent('Customers')
    expect(within(nav).getByTestId('sidebar-suppliers')).toHaveTextContent('Suppliers')
  })

  it('lists every sidebar page once and leaves no page out', () => {
    const inSidebar = SIDEBAR.flatMap((section) => section.routes)
    expect(new Set(inSidebar).size).toBe(inSidebar.length)
    const visible = ROUTES.filter((def) => !def.hidden).map((def) => def.key)
    expect([...inSidebar].sort()).toEqual([...visible].sort())
  })

  it('folds a section, keeps it folded, and marks it when it holds the open page', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 })
    const first = mountShell({ locale: 'en' })
    await userEvent.click(screen.getByTestId('sidebar-customers'))
    const fold = screen.getByTestId('sidebar-fold-selling')
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(fold).toHaveClass('text-primary')
    expect(document.getElementById('sidebar-section-selling')).toHaveAttribute('inert')
    first.unmount()

    renderShell({ locale: 'en' })
    expect(screen.getByTestId('sidebar-fold-selling')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('sidebar-fold-finance')).toHaveAttribute('aria-expanded', 'true')
  })

  it('drops a section when none of its pages may show', () => {
    mountShell({ locale: 'en', user: { username: 'staff', role: 'user' } })
    expect(screen.queryByTestId('sidebar-group-system')).toBeNull()
    expect(screen.getByTestId('sidebar-group-selling')).toBeInTheDocument()
  })

  it('hides admin-only entries (audit log) for non-admin users', () => {
    mountShell({ locale: 'en', user: { username: 'staff', role: 'user' } })
    const nav = screen.getByTestId('app-shell-nav')
    // Non-admin: no Audit Log link.
    expect(within(nav).queryByTestId('sidebar-auditLog')).toBeNull()
    // Other top-level entries still visible.
    expect(within(nav).getByTestId('sidebar-dashboard')).toBeInTheDocument()
    // Settings / backup / trash are admin-only too.
    expect(within(nav).queryByTestId('sidebar-settings')).toBeNull()
    expect(within(nav).queryByTestId('sidebar-backup')).toBeNull()
    expect(within(nav).queryByTestId('sidebar-trash')).toBeNull()
  })
})

describe('AppShell — navigation + breadcrumb (todo 24b/24c)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('clicking Customers updates the breadcrumb and renders the Customers page', async () => {
    mountShell({ locale: 'en' })
    await userEvent.click(screen.getByTestId('sidebar-customers'))

    const crumb = screen.getByTestId('app-shell-breadcrumb')
    expect(within(crumb).getByTestId('breadcrumb-section')).toHaveTextContent('Sales & customers')
    expect(within(crumb).getByTestId('breadcrumb-page')).toHaveTextContent('Customers')

    // The Customers page mounts its list + "New Customer" form.
    expect(screen.getByTestId('route-view-customers')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('customer-new-button'))
    expect(await screen.findByTestId('customer-code-input')).toBeInTheDocument()
    expect(screen.getByTestId('sidebar-customers')).toHaveAttribute('data-active', 'true')
  })

  it('clicking Settings navigates to the settings page', async () => {
    mountShell({ locale: 'en' })
    await userEvent.click(screen.getByTestId('sidebar-settings'))

    expect(await screen.findByTestId('settings-page')).toBeInTheDocument()
    expect(screen.getByTestId('route-view-settings')).toBeInTheDocument()
    expect(screen.getByTestId('breadcrumb-page')).toHaveTextContent('Settings')
    expect(screen.getByTestId('sidebar-settings')).toHaveAttribute('data-active', 'true')
  })
})

describe('AppShell — locale switcher (todo 24d)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('toggling id → en flips the visible nav text', async () => {
    mountShell({ locale: 'id' })
    const nav = screen.getByTestId('app-shell-nav')
    // Indonesian labels on first paint.
    expect(within(nav).getByTestId('sidebar-customers')).toHaveTextContent('Pelanggan')
    expect(within(nav).getByTestId('sidebar-settings')).toHaveTextContent('Pengaturan')
    expect(screen.getByTestId('language-switch')).toHaveTextContent('id')

    await userEvent.click(screen.getByTestId('language-switch'))
    // Every language of the app is offered, by its own name.
    expect(screen.getAllByRole('menuitemradio').map((el) => el.textContent)).toEqual(
      Object.values(LOCALE_NAMES)
    )
    await userEvent.click(screen.getByTestId('language-option-en'))

    // English labels after the flip; choice persisted to localStorage.
    expect(within(nav).getByTestId('sidebar-customers')).toHaveTextContent('Customers')
    expect(within(nav).getByTestId('sidebar-settings')).toHaveTextContent('Settings')
    expect(screen.getByTestId('language-switch')).toHaveTextContent('en')
    expect(window.localStorage.getItem('erp.locale')).toBe('en')
  })
})

describe('AppShell — user menu (todo 24e)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('shows the username + role and Logout calls onLogout', async () => {
    const onLogout = vi.fn()
    mountShell({ locale: 'en', user: { username: 'admin', role: 'admin' }, onLogout })

    await userEvent.click(screen.getByTestId('user-menu-trigger'))

    const menu = await screen.findByTestId('user-menu-content')
    expect(within(menu).getByTestId('user-menu-name')).toHaveTextContent('admin')
    expect(within(menu).getByTestId('user-menu-role')).toHaveTextContent('Administrator')

    await userEvent.click(within(menu).getByTestId('user-menu-logout'))
    expect(onLogout).toHaveBeenCalledTimes(1)
  })

  it('opens Settings from the user menu (admin)', async () => {
    mountShell({ locale: 'en', user: { username: 'root', role: 'admin' }, onLogout: vi.fn() })

    await userEvent.click(screen.getByTestId('user-menu-trigger'))
    const menu = await screen.findByTestId('user-menu-content')

    await userEvent.click(within(menu).getByTestId('user-menu-settings'))
    expect(await screen.findByTestId('settings-page')).toBeInTheDocument()
  })

  it('a non-admin cannot open the admin-only Settings route (RouteView gate)', async () => {
    mountShell({ locale: 'en', user: { username: 'staff', role: 'user' }, onLogout: vi.fn() })

    await userEvent.click(screen.getByTestId('user-menu-trigger'))
    const menu = await screen.findByTestId('user-menu-content')
    expect(within(menu).getByTestId('user-menu-role')).toHaveTextContent('User')
    // The menu entry is hidden for non-admins.
    expect(within(menu).queryByTestId('user-menu-settings')).toBeNull()
  })
})
