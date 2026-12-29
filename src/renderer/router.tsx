/**
 * router — minimal client-side route map + hooks + view.
 *
 * WHY NOT react-router: this is a single-window Electron renderer with a
 * flat, enumerable set of screens. A `useState`-backed route map gives us
 * breadcrumbs, sidebar selection, params and history without a new
 * dependency.
 *
 * Single source of truth: `ROUTES` (definitions) + `SIDEBAR` (grouping).
 * AppShell consumes both to render the nav + breadcrumb, so adding a page
 * = one entry in `ROUTES` (+ its key in a `SIDEBAR` section if it is in the nav).
 *
 * ── API for pages ────────────────────────────────────────────────────────
 *   const { route, params, navigate, back, canGoBack } = useRoute()
 *   navigate('sales')                                // plain route
 *   navigate('invoiceDetail', { id: invoice.id })    // typed params (required)
 *   back()                                           // history pop (Alt+Left too)
 *
 *   useBreadcrumbLabel(`${t('route.invoiceDetail')} ${doc.documentNumber}`)
 *     → topbar shows "Penjualan › Faktur INV-001/2026"
 *
 *   const guard = useUnsavedChangesGuard(isDirty)
 *     → sidebar / palette / back / navigate() ask "discard changes?" while
 *       dirty, and `beforeunload` is armed. After a successful save call
 *       `guard.allowNextNavigation()` before navigating away in the same tick.
 *
 * Detail routes (`hidden: true`) never appear in the sidebar; they declare
 * a `parent` route that stays highlighted in the nav and is the clickable
 * breadcrumb section.
 */
import { useOptionalAuth } from '@renderer/auth/AuthContext'
import {
  AccountingIcon,
  AssetsIcon,
  AttendanceIcon,
  AuditLogIcon,
  BackupIcon,
  BankIcon,
  CashierIcon,
  CompanyProfileIcon,
  ConstructionIcon,
  CrmIcon,
  CustomersIcon,
  DashboardIcon,
  DeletedItemsIcon,
  ExpensesIcon,
  type Icon,
  InventoryIcon,
  LeaveIcon,
  ManufacturingIcon,
  PayrollIcon,
  ProjectsIcon,
  PurchasingIcon,
  ReportsIcon,
  SalesIcon,
  SettingsIcon,
  SuppliersIcon,
  UsersIcon,
} from '@renderer/components/icons'
import { ConfirmDialog } from '@renderer/components/ui/confirm-dialog'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useOptionalT, useT } from '@renderer/i18n/LocaleProvider'
import { AccountingPage } from '@renderer/pages/accounting/AccountingPage'
import { AssetsPage } from '@renderer/pages/assets/AssetsPage'
import { AuditLogPage } from '@renderer/pages/audit/AuditLogPage'
import { BackupPage } from '@renderer/pages/backup/BackupPage'
import { BankPage } from '@renderer/pages/bank/BankPage'
import { CrmPage } from '@renderer/pages/crm/CrmPage'
import { DashboardPage } from '@renderer/pages/dashboard/DashboardPage'
import { AttendancePage } from '@renderer/pages/hr/AttendancePage'
import { ExpensesPage } from '@renderer/pages/hr/ExpensesPage'
import { LeavePage } from '@renderer/pages/hr/LeavePage'
import { InventoryPage } from '@renderer/pages/inventory/InventoryPage'
import { ItemDetailPage } from '@renderer/pages/inventory/ItemDetailPage'
import { ManufacturingPage } from '@renderer/pages/manufacturing/ManufacturingPage'
import { CustomerDetailPage } from '@renderer/pages/masters/CustomerDetailPage'
import { CustomersPage } from '@renderer/pages/masters/Customers'
import { SupplierDetailPage } from '@renderer/pages/masters/SupplierDetailPage'
import { SuppliersPage } from '@renderer/pages/masters/Suppliers'
import { PayrollPage } from '@renderer/pages/payroll/PayrollPage'
import { PosPage } from '@renderer/pages/pos/PosPage'
import { ConstructionPage, ProjectsPage } from '@renderer/pages/projects/ProjectsPage'
import { BillDetailPage } from '@renderer/pages/purchasing/BillDetailPage'
import { DebitNoteDetailPage } from '@renderer/pages/purchasing/DebitNoteDetailPage'
import { PoDetailPage } from '@renderer/pages/purchasing/PoDetailPage'
import { PurchasingPage } from '@renderer/pages/purchasing/PurchasingPage'
import { ReportsPage } from '@renderer/pages/reports/ReportsPage'
import { CreditNoteDetailPage } from '@renderer/pages/sales/CreditNoteDetailPage'
import { InvoiceDetailPage } from '@renderer/pages/sales/InvoiceDetailPage'
import { OrderDetailPage } from '@renderer/pages/sales/OrderDetailPage'
import { QuoteDetailPage } from '@renderer/pages/sales/QuoteDetailPage'
import { SalesPage } from '@renderer/pages/sales/SalesPage'
import { CompanyProfilePage } from '@renderer/pages/settings/CompanyProfilePage'
import { SettingsPage } from '@renderer/pages/settings/SettingsPage'
import { UsersPage } from '@renderer/pages/settings/UsersPage'
import { RecentlyDeletedPage } from '@renderer/pages/trash/RecentlyDeletedPage'
import { useCompanies } from '@renderer/state/Companies'
import { useModules } from '@renderer/state/Modules'
import { holdUnload, markAsking } from '@renderer/state/unsaved'
import type { SelectableModuleId } from '@shared/modules'
import {
  type ComponentType,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'

/**
 * Module ids drive sidebar visibility and route access: a module that is
 * not enabled for this install (`useModules().isEnabled`, from the
 * module picker) shows no nav entry, and its routes
 * send the user back to the dashboard.
 */
export type ModuleId =
  | 'dashboard'
  | 'inventory'
  | 'sales'
  | 'purchasing'
  | 'masters'
  | 'accounting'
  | 'reports'
  | 'auditLog'
  | 'settings'
  | 'trash'
  | SelectableModuleId

/**
 * Params per route. Routes absent from this map take no params.
 * Add an entry here when a new route needs params — `navigate()` then
 * requires them at compile time.
 */
export interface RouteParamMap {
  customerDetail: { id: string }
  supplierDetail: { id: string }
  itemDetail: { id: string }
  invoiceDetail: { id: string }
  billDetail: { id: string }
  quoteDetail: { id: string }
  orderDetail: { id: string }
  poDetail: { id: string }
  creditNoteDetail: { id: string }
  debitNoteDetail: { id: string }
}

/**
 * OPTIONAL params accepted by module (list) routes — used by quick
 * actions (command palette, dashboard shortcuts) to open a form or tab:
 *
 *   navigate('sales', { action: 'new', tab: 'invoices' })   // Faktur Baru
 *   navigate('purchasing', { action: 'new', tab: 'bills' }) // Tagihan Baru
 *   navigate('customers', { action: 'new' })                // Pelanggan Baru
 *   navigate('customers', { action: 'receivePayment' })     // Terima Pembayaran
 *   navigate('suppliers', { action: 'payBills' })           // Bayar Tagihan
 *   navigate('inventory', { action: 'new' })                // Barang Baru
 *   navigate('reports', { tab: 'profitLoss' })              // Laporan Laba Rugi
 *   navigate('accounting', { action: 'new', tab: 'journal' }) // Jurnal Baru
 *
 * Pages read them with `useRouteParams('sales')` (every field optional).
 * Plain `navigate('sales')` keeps working.
 */
export interface ModuleRouteParams {
  /** 'new' opens the create form; module-specific verbs ('receivePayment', 'payBills'). */
  action?: string
  /** Tab to show first (page-specific tab value, e.g. 'invoices', 'bills', 'profitLoss'). */
  tab?: string
  /** Prefill a target document for a deep-linked dialog (landed costs). */
  targetType?: 'goods_receipt' | 'vendor_bill'
  targetId?: string
}

export interface OptionalRouteParamMap {
  manufacturing: ModuleRouteParams
  sales: ModuleRouteParams
  purchasing: ModuleRouteParams
  customers: ModuleRouteParams
  suppliers: ModuleRouteParams
  inventory: ModuleRouteParams
  reports: ModuleRouteParams
  accounting: ModuleRouteParams
}

/** Route keys that accept optional params. */
export type OptionalParamRouteKey = keyof OptionalRouteParamMap

/** Every navigable screen. */
export type RouteKey =
  | 'dashboard'
  | 'inventory'
  | 'sales'
  | 'purchasing'
  | 'customers'
  | 'suppliers'
  | 'accounting'
  | 'bank'
  | 'assets'
  | 'pos'
  | 'projects'
  | 'construction'
  | 'manufacturing'
  | 'crm'
  | 'attendance'
  | 'leave'
  | 'expenses'
  | 'payroll'
  | 'reports'
  | 'auditLog'
  | 'trash'
  | 'settings'
  | 'backup'
  | 'users'
  | 'companyProfile'
  | keyof RouteParamMap

/** Route keys that require params. */
export type ParamRouteKey = keyof RouteParamMap

/** Route keys that take no params (sidebar entries, breadcrumb parents). */
export type ParamlessRouteKey = Exclude<RouteKey, ParamRouteKey>

/** The params a route takes (`undefined` for param-less routes). */
export type RouteParamsOf<K extends RouteKey> = K extends ParamRouteKey
  ? RouteParamMap[K]
  : undefined

/** Loose params shape exposed by `useRoute().params` (all strings). */
export type RouteParams = Readonly<Record<string, string>>

/** Rest-args helper: param routes REQUIRE params, others forbid them. */
export type NavigateArgs<K extends RouteKey> = K extends ParamRouteKey
  ? [params: RouteParamMap[K]]
  : K extends OptionalParamRouteKey
    ? [params?: OptionalRouteParamMap[K]]
    : [params?: undefined]

/**
 * `navigate('sales')`, `navigate('invoiceDetail', { id })`. Assignable to
 * the legacy `(key: RouteKey) => void` shape used by older callers.
 */
export type NavigateFn = <K extends RouteKey>(key: K, ...args: NavigateArgs<K>) => void

export interface RouteDef {
  /** Stable key used by `navigate()` + `data-testid`. */
  key: RouteKey
  /** Module this screen belongs to (drives visibility filtering). */
  module: ModuleId
  /** i18n key for THIS page's own label (breadcrumb leaf + sidebar text). */
  labelKey: string
  /**
   * i18n key for the parent section shown as the breadcrumb prefix.
   * Omitted for top-level sections where the page label IS the section.
   */
  sectionKey?: string | undefined
  /** Icon for the sidebar entry, also used by the command palette. */
  icon: Icon
  /** The screen to render. */
  component: ComponentType
  /** True for "coming soon" placeholders. */
  stub?: boolean | undefined
  /**
   * Hidden for non-admins in the sidebar AND refused by RouteView
   * (defense in depth; main enforces the IPC policy regardless).
   */
  adminOnly?: boolean | undefined
  /** Needs an administrator of the main company (install-wide screens). */
  homeAdminOnly?: boolean | undefined
  /** Never shown in the sidebar (detail pages). */
  hidden?: boolean | undefined
  /** Route highlighted in the sidebar + clickable breadcrumb section for hidden routes. */
  parent?: ParamlessRouteKey | undefined
}

/** The route table. Visible routes are ordered like the sidebar. */
export const ROUTES: readonly RouteDef[] = [
  {
    key: 'dashboard',
    module: 'dashboard',
    labelKey: 'nav.dashboard',
    icon: DashboardIcon,
    component: DashboardPage,
  },
  {
    key: 'pos',
    module: 'pos',
    labelKey: 'nav.pos',
    sectionKey: 'nav.section.selling',
    icon: CashierIcon,
    component: PosPage,
  },
  {
    key: 'inventory',
    module: 'inventory',
    labelKey: 'nav.inventory',
    sectionKey: 'nav.section.buying',
    icon: InventoryIcon,
    component: InventoryPage,
  },
  {
    key: 'sales',
    module: 'sales',
    labelKey: 'nav.sales',
    sectionKey: 'nav.section.selling',
    icon: SalesIcon,
    component: SalesPage,
  },
  {
    key: 'purchasing',
    module: 'purchasing',
    labelKey: 'nav.purchasing',
    sectionKey: 'nav.section.buying',
    icon: PurchasingIcon,
    component: PurchasingPage,
  },
  {
    key: 'customers',
    module: 'masters',
    labelKey: 'masters.customers',
    sectionKey: 'nav.section.selling',
    icon: CustomersIcon,
    component: CustomersPage,
  },
  {
    key: 'suppliers',
    module: 'masters',
    labelKey: 'masters.suppliers',
    sectionKey: 'nav.section.buying',
    icon: SuppliersIcon,
    component: SuppliersPage,
  },
  {
    key: 'accounting',
    module: 'accounting',
    labelKey: 'nav.accounting',
    sectionKey: 'nav.section.finance',
    icon: AccountingIcon,
    component: AccountingPage,
  },
  {
    key: 'bank',
    module: 'bank',
    labelKey: 'nav.bank',
    sectionKey: 'nav.section.finance',
    icon: BankIcon,
    component: BankPage,
  },
  {
    key: 'assets',
    module: 'assets',
    labelKey: 'nav.assets',
    sectionKey: 'nav.section.finance',
    icon: AssetsIcon,
    component: AssetsPage,
  },
  {
    key: 'projects',
    module: 'projects',
    labelKey: 'nav.projects',
    sectionKey: 'nav.section.operations',
    icon: ProjectsIcon,
    component: ProjectsPage,
  },
  {
    key: 'construction',
    module: 'construction',
    labelKey: 'nav.construction',
    sectionKey: 'nav.section.operations',
    icon: ConstructionIcon,
    component: ConstructionPage,
  },
  {
    key: 'manufacturing',
    module: 'manufacturing',
    labelKey: 'nav.manufacturing',
    sectionKey: 'nav.section.operations',
    icon: ManufacturingIcon,
    component: ManufacturingPage,
  },
  {
    key: 'crm',
    module: 'crm',
    labelKey: 'nav.crm',
    sectionKey: 'nav.section.selling',
    icon: CrmIcon,
    component: CrmPage,
  },
  {
    key: 'attendance',
    module: 'hr',
    labelKey: 'nav.attendance',
    sectionKey: 'nav.section.people',
    icon: AttendanceIcon,
    component: AttendancePage,
  },
  {
    key: 'leave',
    module: 'hr',
    labelKey: 'nav.leave',
    sectionKey: 'nav.section.people',
    icon: LeaveIcon,
    component: LeavePage,
  },
  {
    key: 'expenses',
    module: 'hr',
    labelKey: 'nav.expenses',
    sectionKey: 'nav.section.people',
    icon: ExpensesIcon,
    component: ExpensesPage,
  },
  {
    key: 'payroll',
    module: 'payroll',
    labelKey: 'nav.payroll',
    sectionKey: 'nav.section.people',
    icon: PayrollIcon,
    component: PayrollPage,
    adminOnly: true,
  },
  {
    key: 'reports',
    module: 'reports',
    labelKey: 'nav.reports',
    sectionKey: 'nav.section.finance',
    icon: ReportsIcon,
    component: ReportsPage,
  },
  {
    key: 'auditLog',
    module: 'auditLog',
    labelKey: 'nav.auditLog',
    sectionKey: 'nav.section.system',
    icon: AuditLogIcon,
    component: AuditLogPage,
    adminOnly: true,
  },
  {
    key: 'trash',
    module: 'trash',
    labelKey: 'nav.trash',
    sectionKey: 'nav.section.system',
    icon: DeletedItemsIcon,
    component: RecentlyDeletedPage,
    adminOnly: true,
  },
  {
    key: 'settings',
    module: 'settings',
    labelKey: 'nav.settings',
    sectionKey: 'nav.section.system',
    icon: SettingsIcon,
    component: SettingsPage,
    adminOnly: true,
  },
  {
    key: 'companyProfile',
    module: 'settings',
    labelKey: 'route.companyProfile',
    sectionKey: 'nav.section.system',
    icon: CompanyProfileIcon,
    component: CompanyProfilePage,
    adminOnly: true,
  },
  {
    key: 'users',
    module: 'settings',
    labelKey: 'route.users',
    sectionKey: 'nav.section.system',
    icon: UsersIcon,
    component: UsersPage,
    adminOnly: true,
  },
  {
    key: 'backup',
    module: 'settings',
    labelKey: 'backup.title',
    sectionKey: 'nav.section.system',
    icon: BackupIcon,
    component: BackupPage,
    adminOnly: true,
    homeAdminOnly: true,
  },
  // ── Detail routes (hidden from the sidebar) ──────────────────────────
  {
    key: 'customerDetail',
    module: 'masters',
    labelKey: 'route.customerDetail',
    sectionKey: 'masters.customers',
    icon: CustomersIcon,
    component: CustomerDetailPage,
    hidden: true,
    parent: 'customers',
  },
  {
    key: 'supplierDetail',
    module: 'masters',
    labelKey: 'route.supplierDetail',
    sectionKey: 'masters.suppliers',
    icon: SuppliersIcon,
    component: SupplierDetailPage,
    hidden: true,
    parent: 'suppliers',
  },
  {
    key: 'itemDetail',
    module: 'inventory',
    labelKey: 'route.itemDetail',
    sectionKey: 'nav.inventory',
    icon: InventoryIcon,
    component: ItemDetailPage,
    hidden: true,
    parent: 'inventory',
  },
  {
    key: 'invoiceDetail',
    module: 'sales',
    labelKey: 'route.invoiceDetail',
    sectionKey: 'nav.sales',
    icon: SalesIcon,
    component: InvoiceDetailPage,
    hidden: true,
    parent: 'sales',
  },
  {
    key: 'quoteDetail',
    module: 'sales',
    labelKey: 'route.quoteDetail',
    sectionKey: 'nav.sales',
    icon: SalesIcon,
    component: QuoteDetailPage,
    hidden: true,
    parent: 'sales',
  },
  {
    key: 'orderDetail',
    module: 'sales',
    labelKey: 'route.orderDetail',
    sectionKey: 'nav.sales',
    icon: SalesIcon,
    component: OrderDetailPage,
    hidden: true,
    parent: 'sales',
  },
  {
    key: 'creditNoteDetail',
    module: 'sales',
    labelKey: 'route.creditNoteDetail',
    sectionKey: 'nav.sales',
    icon: SalesIcon,
    component: CreditNoteDetailPage,
    hidden: true,
    parent: 'sales',
  },
  {
    key: 'debitNoteDetail',
    module: 'purchasing',
    labelKey: 'route.debitNoteDetail',
    sectionKey: 'nav.purchasing',
    icon: PurchasingIcon,
    component: DebitNoteDetailPage,
    hidden: true,
    parent: 'purchasing',
  },
  {
    key: 'billDetail',
    module: 'purchasing',
    labelKey: 'route.billDetail',
    sectionKey: 'nav.purchasing',
    icon: PurchasingIcon,
    component: BillDetailPage,
    hidden: true,
    parent: 'purchasing',
  },
  {
    key: 'poDetail',
    module: 'purchasing',
    labelKey: 'route.poDetail',
    sectionKey: 'nav.purchasing',
    icon: PurchasingIcon,
    component: PoDetailPage,
    hidden: true,
    parent: 'purchasing',
  },
]

const ROUTE_BY_KEY: ReadonlyMap<RouteKey, RouteDef> = new Map(ROUTES.map((r) => [r.key, r]))

/** Look up a route definition by key (always defined for a valid RouteKey). */
export function getRouteDef(key: RouteKey): RouteDef {
  const def = ROUTE_BY_KEY.get(key)
  // ROUTES covers every RouteKey; the fallback keeps the return type total.
  return def ?? (ROUTES[0] as RouteDef)
}

/** The route highlighted in the sidebar for `key` (its parent for detail routes). */
export function getNavRouteKey(key: RouteKey): RouteKey {
  return getRouteDef(key).parent ?? key
}

/** First route key, used as the initial location. */
export const DEFAULT_ROUTE: RouteKey = 'dashboard'

/** Max history entries kept for `back()`. */
export const HISTORY_LIMIT = 50

/**
 * The sidebar, grouped by the work people do. A section without a visible
 * page (module off, admin only) does not show. The first one has no heading.
 */
export interface SidebarSection {
  id: 'home' | 'selling' | 'buying' | 'operations' | 'finance' | 'people' | 'system'
  labelKey?: string
  routes: readonly RouteKey[]
}

export const SIDEBAR: readonly SidebarSection[] = [
  { id: 'home', routes: ['dashboard'] },
  {
    id: 'selling',
    labelKey: 'nav.section.selling',
    routes: ['pos', 'sales', 'customers', 'crm'],
  },
  {
    id: 'buying',
    labelKey: 'nav.section.buying',
    routes: ['purchasing', 'suppliers', 'inventory'],
  },
  {
    id: 'operations',
    labelKey: 'nav.section.operations',
    routes: ['manufacturing', 'projects', 'construction'],
  },
  {
    id: 'finance',
    labelKey: 'nav.section.finance',
    routes: ['accounting', 'bank', 'assets', 'reports'],
  },
  {
    id: 'people',
    labelKey: 'nav.section.people',
    routes: ['attendance', 'leave', 'expenses', 'payroll'],
  },
  {
    id: 'system',
    labelKey: 'nav.section.system',
    routes: ['settings', 'companyProfile', 'users', 'backup', 'auditLog', 'trash'],
  },
]

/** One history entry. */
export interface Location {
  route: RouteKey
  params: RouteParams
}

export interface RouteContextValue {
  /** Active route key. */
  route: RouteKey
  /** Active route params (`{}` for param-less routes). */
  params: RouteParams
  /** Active route definition (label/section/icon/component). */
  def: RouteDef
  /** Navigate (guarded by `useUnsavedChangesGuard`). */
  navigate: NavigateFn
  /**
   * Navigate from the menu: choosing the page that is already open leaves
   * the form that covers it (guarded too).
   */
  navigateFromMenu: (key: ParamlessRouteKey) => void
  /** Goes up when the open page is started afresh. */
  visit: number
  /** Go to the previous history entry (guarded). No-op when empty. */
  back: () => void
  /** True when `back()` has somewhere to go. */
  canGoBack: boolean
  /** Breadcrumb leaf override set by the page via `useBreadcrumbLabel`. */
  breadcrumbLabel: string | null
  /** Low-level setter behind `useBreadcrumbLabel` (prefer the hook). */
  setBreadcrumbLabel: (label: string | null) => void
  /** Low-level guard registry behind `useUnsavedChangesGuard` (prefer the hook). */
  registerGuard: (id: string, entry: GuardEntry) => () => void
}

/** A registered unsaved-changes guard. Mutable so the hook can update it without re-registering. */
export interface GuardEntry {
  dirty: boolean
  message?: string | undefined
  /** When true, the next guarded navigation passes once. */
  bypassOnce: boolean
}

const RouteContext = createContext<RouteContextValue | null>(null)

export interface RouteProviderProps {
  children: ReactNode
  /** Initial route (defaults to the dashboard). */
  initialRoute?: RouteKey | undefined
  /** Initial params for `initialRoute` (tests / deep links). */
  initialParams?: RouteParams | undefined
}

function sameLocation(a: Location, b: Location): boolean {
  if (a.route !== b.route) return false
  const ak = Object.keys(a.params)
  const bk = Object.keys(b.params)
  return ak.length === bk.length && ak.every((k) => a.params[k] === b.params[k])
}

/**
 * Holds the active location + history. Wraps the shell once (AppShell).
 * Renders the "discard unsaved changes?" dialog when a guard blocks.
 */
export function RouteProvider({ children, initialRoute, initialParams }: RouteProviderProps) {
  const t = useOptionalT()
  const [location, setLocation] = useState<Location>({
    route: initialRoute ?? DEFAULT_ROUTE,
    params: initialParams ?? {},
  })
  const [history, setHistory] = useState<Location[]>([])
  const [breadcrumbLabel, setBreadcrumbLabel] = useState<string | null>(null)
  const [pending, setPending] = useState<{ run: () => void; message: string | undefined } | null>(
    null
  )
  const [visit, setVisit] = useState(0)
  const guards = useRef(new Map<string, GuardEntry>())
  const locationRef = useRef(location)
  locationRef.current = location

  const historyRef = useRef(history)
  historyRef.current = history

  /** Run `action` unless a dirty guard blocks it (then ask first). */
  const guarded = useCallback((action: () => void) => {
    const blocking = [...guards.current.values()].find((g) => g.dirty && !g.bypassOnce)
    if (blocking) {
      setPending({ run: action, message: blocking.message })
      return
    }
    for (const g of guards.current.values()) g.bypassOnce = false
    action()
  }, [])

  const navigate = useCallback<NavigateFn>(
    (key, ...args) => {
      const next: Location = { route: key, params: { ...((args[0] ?? {}) as RouteParams) } }
      guarded(() => {
        const current = locationRef.current
        if (sameLocation(current, next)) return
        const h = [...historyRef.current, current].slice(-HISTORY_LIMIT)
        historyRef.current = h
        locationRef.current = next
        setHistory(h)
        setBreadcrumbLabel(null)
        setLocation(next)
      })
    },
    [guarded]
  )

  const navigateFromMenu = useCallback(
    (key: ParamlessRouteKey) => {
      // Only forms register a guard; a page without one keeps its state
      // (the till's cart, a filtered list).
      const formOpen = guards.current.size > 0
      if (formOpen && sameLocation(locationRef.current, { route: key, params: {} })) {
        guarded(() => {
          setBreadcrumbLabel(null)
          setVisit((n) => n + 1)
        })
      } else navigate(key)
    },
    [guarded, navigate]
  )

  const back = useCallback(() => {
    if (historyRef.current.length === 0) return
    guarded(() => {
      const h = historyRef.current
      const prev = h[h.length - 1]
      if (!prev) return
      historyRef.current = h.slice(0, -1)
      locationRef.current = prev
      setHistory(historyRef.current)
      setBreadcrumbLabel(null)
      setLocation(prev)
    })
  }, [guarded])

  const registerGuard = useCallback((id: string, entry: GuardEntry) => {
    guards.current.set(id, entry)
    return () => {
      if (guards.current.get(id) === entry) guards.current.delete(id)
    }
  }, [])

  const asking = pending !== null
  useEffect(() => {
    if (!asking) return
    markAsking(true)
    return () => markAsking(false)
  }, [asking])

  const value = useMemo<RouteContextValue>(
    () => ({
      route: location.route,
      params: location.params,
      def: getRouteDef(location.route),
      navigate,
      navigateFromMenu,
      visit,
      back,
      canGoBack: history.length > 0,
      breadcrumbLabel,
      setBreadcrumbLabel,
      registerGuard,
    }),
    [
      location,
      navigate,
      navigateFromMenu,
      visit,
      back,
      history.length,
      breadcrumbLabel,
      registerGuard,
    ]
  )

  return (
    <RouteContext.Provider value={value}>
      {children}
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
        title={t('ui.unsaved.title')}
        description={pending?.message ?? t('ui.unsaved.body')}
        confirmLabel={t('ui.unsaved.discard')}
        cancelLabel={t('ui.unsaved.stay')}
        variant="destructive"
        testId="unsaved-changes-dialog"
        onConfirm={() => {
          const run = pending?.run
          setPending(null)
          // The user chose to discard: run the navigation without re-checking.
          for (const g of guards.current.values()) g.bypassOnce = false
          run?.()
        }}
      />
    </RouteContext.Provider>
  )
}

/** Read the active route. Throws outside a `RouteProvider` (wiring bug). */
export function useRoute(): RouteContextValue {
  const ctx = useContext(RouteContext)
  if (!ctx) throw new Error('useRoute must be used inside <RouteProvider>')
  return ctx
}

/** Like `useRoute()` but returns null outside a provider (isolated page tests). */
export function useOptionalRoute(): RouteContextValue | null {
  return useContext(RouteContext)
}

/**
 * Typed params for the current route, e.g. `useRouteParams('invoiceDetail').id`.
 * Returns `{}`-shaped params when rendered outside a provider or on a
 * different route, so read fields defensively.
 */
export function useRouteParams<K extends ParamRouteKey | OptionalParamRouteKey>(
  _key: K
): Partial<(RouteParamMap & OptionalRouteParamMap)[K]> {
  const ctx = useContext(RouteContext)
  return (ctx?.params ?? {}) as Partial<(RouteParamMap & OptionalRouteParamMap)[K]>
}

/**
 * Set the breadcrumb leaf for the current page (e.g. "Faktur INV-001/2026").
 * Pass null/undefined/'' to keep the route's default label. Cleared on unmount
 * and on every navigation. No-op outside a RouteProvider.
 */
export function useBreadcrumbLabel(label: string | null | undefined): void {
  const ctx = useContext(RouteContext)
  const set = ctx?.setBreadcrumbLabel
  useEffect(() => {
    if (!set) return
    set(label ? label : null)
    return () => set(null)
  }, [set, label])
}

export interface UnsavedChangesGuard {
  /** Let the next navigation through without asking (call right after saving). */
  allowNextNavigation: () => void
}

/**
 * Block in-app navigation (sidebar, palette, back, `navigate()`) with a
 * confirm dialog while `isDirty`, and arm `beforeunload` for window
 * reloads/closes. Outside a RouteProvider only `beforeunload` applies.
 *
 * @example
 * const guard = useUnsavedChangesGuard(form.isDirty, unsavedMessage)
 * const onSave = async () => { await save(); guard.allowNextNavigation(); navigate('sales') }
 */
export function useUnsavedChangesGuard(isDirty: boolean, message?: string): UnsavedChangesGuard {
  const ctx = useContext(RouteContext)
  const register = ctx?.registerGuard
  const id = useId()
  const entryRef = useRef<GuardEntry>({ dirty: isDirty, message, bypassOnce: false })
  // Keep the live entry current on every render (read synchronously by the provider).
  entryRef.current.dirty = isDirty
  entryRef.current.message = message

  useEffect(() => {
    if (!register) return
    return register(id, entryRef.current)
  }, [register, id])

  useEffect(() => {
    if (!isDirty || typeof window === 'undefined') return
    const onBeforeUnload = (e: Event) => {
      if (!entryRef.current.bypassOnce) holdUnload(e)
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [isDirty])

  return useMemo(
    () => ({
      allowNextNavigation: () => {
        entryRef.current.bypassOnce = true
      },
    }),
    []
  )
}

/**
 * Renders the active route's component. `adminOnly` routes are refused
 * here too (not just hidden in the sidebar): a non-admin who reaches one
 * is sent back to the dashboard with an "Access denied" toast and the
 * page never mounts. Main enforces the same policy server-side anyway.
 *
 * The page is keyed by route + params, so `invoiceDetail {id:A}` →
 * `{id:B}` remounts with fresh state.
 */
export function RouteView({ isAdmin }: { isAdmin?: boolean } = {}) {
  const { def, route, params, navigate, visit } = useRoute()
  const auth = useOptionalAuth()
  const toastCtx = useOptionalToast()
  const t = useT()
  const modules = useModules()
  const { isHomeAdmin } = useCompanies()
  const moduleOff = !modules.loading && !modules.isEnabled(def.module)

  // A module switched off has no screens to show.
  useEffect(() => {
    if (moduleOff) navigate(DEFAULT_ROUTE)
  }, [moduleOff, navigate])
  const authLoading = isAdmin === undefined && auth?.status === 'loading'
  const admin = isAdmin ?? auth?.user?.role === 'admin'
  const allowed = admin && (def.homeAdminOnly !== true || isHomeAdmin)
  const forbidden = def.adminOnly === true && !allowed && !authLoading

  useEffect(() => {
    if (!forbidden) return
    toastCtx?.toast?.({
      title: t('common.accessDenied'),
      description: t('common.adminOnly'),
      variant: 'destructive',
    })
    navigate(DEFAULT_ROUTE)
  }, [forbidden, navigate, t, toastCtx])

  if (def.adminOnly === true && (authLoading || forbidden)) {
    return (
      <div
        className="min-h-0 flex-1"
        data-testid={forbidden ? `route-forbidden-${route}` : `route-pending-${route}`}
      />
    )
  }
  if (moduleOff) {
    return <div className="min-h-0 flex-1" data-testid={`route-module-off-${route}`} />
  }
  const Page = def.component
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      data-testid={`route-view-${route}`}
    >
      <Page key={`${route}:${JSON.stringify(params)}:${visit}`} />
    </div>
  )
}
