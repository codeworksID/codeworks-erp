/**
 * AppShell — navigation chrome: sidebar + topbar + routed page.
 *
 *   - Sidebar collapses to an icon rail (tooltips via `title`): toggle
 *     button or Ctrl+B. The choice is remembered in localStorage
 *     (`erp.sidebar.collapsed`); below 1366px wide it auto-collapses.
 *   - Topbar: Back button (when there is history; Alt+Left too),
 *     breadcrumb (detail pages show "Penjualan › Faktur INV-001/2026"
 *     via `useBreadcrumbLabel`), search (Ctrl+K), theme, locale, user menu.
 */

import { useOptionalAuth } from '@renderer/auth/AuthContext'
import { BrandMark } from '@renderer/components/BrandMark'
import { CommandPalette } from '@renderer/components/CommandPalette'
import { CompanySwitcher } from '@renderer/components/CompanySwitcher'
import { LanguageSwitch } from '@renderer/components/LanguageSwitch'
import { NotificationsBell } from '@renderer/components/notifications/NotificationsBell'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { HelpProvider, useOptionalHelp } from '@renderer/help/HelpContext'
import { WelcomeGate } from '@renderer/help/WelcomeGate'
import { useT } from '@renderer/i18n/LocaleProvider'
import { requestSettingsTab } from '@renderer/lib/navigation'
import { usePrintOpenedNotice } from '@renderer/lib/printNotice'
import { cn } from '@renderer/lib/utils'
import {
  getNavRouteKey,
  getRouteDef,
  type ParamlessRouteKey,
  type RouteKey,
  RouteProvider,
  RouteView,
  SIDEBAR,
  useRoute,
} from '@renderer/router'
import { CompaniesProvider, useCompanies } from '@renderer/state/Companies'
import { useModules } from '@renderer/state/Modules'
import { useRestoreNotice } from '@renderer/state/restoreNotice'
import { askToLeave } from '@renderer/state/unsaved'
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Download,
  LogOut,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  Sun,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { version as appVersion } from '../../../package.json'

/** Expanded sidebar width (plan: 240px). */
export const SIDEBAR_WIDTH = '15rem'
/** Collapsed (icon rail) sidebar width. */
export const SIDEBAR_COLLAPSED_WIDTH = '4rem'
/** Fixed topbar height (plan: 56px). */
export const TOPBAR_HEIGHT = '3.5rem'
/** Below this window width the sidebar auto-collapses. */
export const SIDEBAR_AUTO_COLLAPSE_PX = 1366
/** localStorage key for the sidebar sections the user folded (JSON ids). */
export const SIDEBAR_FOLDED_KEY = 'erp.sidebar.folded'
/** localStorage key for the user's collapse choice ("1" | "0"). */
export const SIDEBAR_STORAGE_KEY = 'erp.sidebar.collapsed'

export interface ShellUser {
  username: string
  role: 'admin' | 'user'
}

export interface AppShellProps {
  user: ShellUser
  onLogout: () => void
  initialRoute?: RouteKey | undefined
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Storage disabled / quota: the preference just won't persist.
  }
}

function isNarrow(): boolean {
  return typeof window !== 'undefined' && window.innerWidth < SIDEBAR_AUTO_COLLAPSE_PX
}

/** Collapsed state: auto on narrow windows, else the remembered choice. */
function useSidebarCollapsed(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    if (isNarrow()) return true
    return readStorage(SIDEBAR_STORAGE_KEY) === '1'
  })

  useEffect(() => {
    let narrow = isNarrow()
    const onResize = () => {
      const now = isNarrow()
      if (now === narrow) return
      narrow = now
      setCollapsed(now ? true : readStorage(SIDEBAR_STORAGE_KEY) === '1')
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const toggle = useCallback(() => {
    setCollapsed((c) => {
      writeStorage(SIDEBAR_STORAGE_KEY, c ? '0' : '1')
      return !c
    })
  }, [])

  return [collapsed, toggle]
}

function readFolded(): ReadonlySet<string> {
  try {
    const ids: unknown = JSON.parse(readStorage(SIDEBAR_FOLDED_KEY) ?? '[]')
    return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

/** Sections the user folded; all are open at first. */
function useFoldedSections(): [ReadonlySet<string>, (id: string) => void] {
  const [folded, setFolded] = useState(readFolded)
  const toggle = useCallback((id: string) => {
    setFolded((old) => {
      const next = new Set(old)
      if (!next.delete(id)) next.add(id)
      writeStorage(SIDEBAR_FOLDED_KEY, JSON.stringify([...next]))
      return next
    })
  }, [])
  return [folded, toggle]
}

const UPDATE_POLL_MS = 15 * 60 * 1000

/** How the shortcuts are written on this computer. */
const MOD_KEY = /Mac/.test(navigator.userAgent) ? '⌘' : 'Ctrl+'

/** Admin-only update banner (plan todo 16, design D11). */
function UpdateBanner() {
  const t = useT()
  const [status, setStatus] = useState<{ state: string; version: string | null } | null>(null)
  const [installing, setInstalling] = useState(false)

  useEffect(() => {
    let cancelled = false
    const check = async () => {
      const api = typeof window !== 'undefined' ? window.api : undefined
      if (!api || typeof api.call !== 'function') return
      try {
        const res = await window.api.call('updates:getStatus', {})
        if (!cancelled) {
          setStatus(res.ok ? { state: res.state, version: res.version } : null)
        }
      } catch {
        // Updater unavailable: keep the banner hidden.
      }
    }
    void check()
    const timer = window.setInterval(() => void check(), UPDATE_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  if (status?.state !== 'ready' || status.version === null) return null

  async function onInstall() {
    if (installing || !(await askToLeave())) return
    setInstalling(true)
    try {
      await window.api.call('updates:install', {})
    } catch {
      setInstalling(false)
    }
  }

  return (
    <div
      className="flex items-center justify-between gap-3 border-b border-blue-200 bg-blue-50 px-4 py-2 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-100"
      data-testid="update-banner"
    >
      <span>{t('updates.ready', { version: status.version })}</span>
      <Button
        type="button"
        size="sm"
        onClick={() => void onInstall()}
        disabled={installing}
        data-testid="update-install"
      >
        <Download className="size-4" aria-hidden />
        {installing ? t('updates.installing') : t('updates.install')}
      </Button>
    </div>
  )
}

/** Unsaved work is asked about before `action` ends the screen. */
async function leaveThen(action: () => void) {
  if (await askToLeave()) action()
}

export function AppShell({ user, onLogout, initialRoute }: AppShellProps) {
  return (
    <RouteProvider {...(initialRoute !== undefined ? { initialRoute } : {})}>
      <CompaniesProvider>
        <HelpProvider>
          <Shell user={user} onLogout={() => void leaveThen(onLogout)} />
          <WelcomeGate />
        </HelpProvider>
      </CompaniesProvider>
    </RouteProvider>
  )
}

function Shell({ user, onLogout }: { user: ShellUser; onLogout: () => void }) {
  const isAdmin = user.role === 'admin'
  const { isHomeAdmin } = useCompanies()
  usePrintOpenedNotice()
  const t = useT()
  const { back } = useRoute()
  useRestoreNotice(isAdmin)
  const [commandOpen, setCommandOpen] = useState(false)
  const [collapsed, toggleCollapsed] = useSidebarCollapsed()
  // Messages sit beside the menu (`ToastViewport`).
  useEffect(() => {
    const { style } = document.documentElement
    style.setProperty('--sidebar-width', collapsed ? SIDEBAR_COLLAPSED_WIDTH : SIDEBAR_WIDTH)
    return () => {
      style.removeProperty('--sidebar-width')
    }
  }, [collapsed])
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false
    const saved = readStorage('erp.theme')
    if (saved) return saved === 'dark'
    return document.documentElement.classList.contains('dark')
  })

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark)
    writeStorage('erp.theme', isDark ? 'dark' : 'light')
  }, [isDark])

  const toggleTheme = () => setIsDark((prev) => !prev)

  // Global shortcuts: Ctrl/Cmd+K palette, Ctrl/Cmd+B sidebar, Alt+Left back.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase()
      if ((e.ctrlKey || e.metaKey) && !e.altKey && key === 'k') {
        e.preventDefault()
        setCommandOpen((prev) => !prev)
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && key === 'b') {
        e.preventDefault()
        toggleCollapsed()
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowLeft') {
        e.preventDefault()
        back()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [toggleCollapsed, back])

  return (
    <div className="relative flex h-screen w-full overflow-hidden bg-background text-foreground antialiased font-sans">
      <button
        type="button"
        onClick={() => document.getElementById('app-main')?.focus()}
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground"
      >
        {t('ui.skipToContent')}
      </button>
      <Sidebar isAdmin={isAdmin} collapsed={collapsed} onToggle={toggleCollapsed} />
      <div className="flex min-w-0 flex-1 flex-col">
        {isAdmin && isHomeAdmin && <UpdateBanner />}
        <Topbar
          user={user}
          onLogout={onLogout}
          onOpenSearch={() => setCommandOpen(true)}
          isDark={isDark}
          onToggleTheme={toggleTheme}
        />
        <main
          id="app-main"
          tabIndex={-1}
          className="data-appear flex min-h-0 flex-1 flex-col focus:outline-none"
          data-testid="app-shell-main"
        >
          <RouteView isAdmin={isAdmin} />
        </main>
      </div>

      <CommandPalette
        open={commandOpen}
        onOpenChange={setCommandOpen}
        isAdmin={isAdmin}
        onLogout={onLogout}
        isDark={isDark}
        onToggleTheme={toggleTheme}
      />
    </div>
  )
}

/** Left navigation rail. */
function Sidebar({
  isAdmin,
  collapsed,
  onToggle,
}: {
  isAdmin: boolean
  collapsed: boolean
  onToggle: () => void
}) {
  const t = useT()
  const { route, navigateFromMenu } = useRoute()
  const activeKey = getNavRouteKey(route)
  // One-person installs don't need a Users menu; it stays reachable from
  // Settings and comes back once a second account exists.
  const singleUser = useOptionalAuth()?.mode?.singleUser === true
  const { isEnabled } = useModules()
  const { isHomeAdmin } = useCompanies()
  const shown = (module: string) => isEnabled(module)
  const [folded, toggleFolded] = useFoldedSections()
  // Sidebar entries are always param-less routes.
  const go = (key: RouteKey) => navigateFromMenu(key as ParamlessRouteKey)

  return (
    <aside
      className="flex shrink-0 flex-col border-r border-border/80 bg-card select-none transition-[width] duration-300 ease-settle"
      style={{ width: collapsed ? SIDEBAR_COLLAPSED_WIDTH : SIDEBAR_WIDTH }}
      data-testid="app-shell-sidebar"
      data-collapsed={collapsed ? 'true' : 'false'}
      aria-label={t('app.title')}
    >
      {/* Brand Header */}
      <div
        className={cn(
          'flex items-center border-b border-border/80',
          collapsed ? 'justify-center px-2' : 'justify-between px-4'
        )}
        style={{ height: TOPBAR_HEIGHT }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <BrandMark className="size-8 shrink-0" />
          {!collapsed && (
            <div className="flex flex-col min-w-0">
              <span className="truncate text-sm font-bold tracking-tight text-foreground leading-tight">
                {t('app.title')}
              </span>
              <span className="text-[0.6875rem] font-medium text-primary">
                {t('shell.tagline')}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Nav items list */}
      <nav
        // `relative` keeps the visually hidden titles inside the scroll area;
        // without it they make the whole shell taller than the window.
        className={cn('relative flex-1 overflow-y-auto', collapsed ? 'p-2' : 'p-2.5')}
        data-testid="app-shell-nav"
      >
        {SIDEBAR.map((section, index) => {
          const pages = section.routes
            .map((k) => getRouteDef(k))
            .filter((def) => shown(def.module) && !def.hidden)
            .filter((def) => def.adminOnly !== true || isAdmin)
            .filter((def) => def.homeAdminOnly !== true || isHomeAdmin)
            .filter((def) => !(def.key === 'users' && singleUser && activeKey !== 'users'))
          if (pages.length === 0) return null

          const title = section.labelKey ? t(section.labelKey) : null
          const isFolded = !collapsed && title !== null && folded.has(section.id)
          const holdsActive = pages.some((def) => def.key === activeKey)
          const listId = `sidebar-section-${section.id}`
          return (
            <div
              key={section.id}
              className={cn(!collapsed && index > 0 && 'pt-3')}
              data-testid={`sidebar-group-${section.id}`}
            >
              {title !== null &&
                (collapsed ? (
                  <div className="mx-2 my-2 border-t border-border">
                    <span className="sr-only">{title}</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => toggleFolded(section.id)}
                    aria-expanded={!isFolded}
                    aria-controls={listId}
                    className={cn(
                      'group/section flex w-full items-center gap-2 rounded-md px-3 py-1 text-left text-xs font-medium transition-colors hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      isFolded && holdsActive ? 'text-primary' : 'text-muted-foreground'
                    )}
                    data-testid={`sidebar-fold-${section.id}`}
                  >
                    <span className="min-w-0 flex-1 truncate">{title}</span>
                    <ChevronDown
                      aria-hidden
                      className={cn(
                        'size-3.5 shrink-0 transition-[rotate,opacity] duration-200',
                        isFolded
                          ? '-rotate-90'
                          : 'opacity-0 group-hover/section:opacity-100 group-focus-visible/section:opacity-100'
                      )}
                    />
                  </button>
                ))}
              <div
                id={listId}
                inert={isFolded}
                className={cn(
                  'grid transition-[grid-template-rows] duration-200 ease-settle',
                  isFolded ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]'
                )}
              >
                <div className={cn('flex min-h-0 flex-col gap-0.5', isFolded && 'overflow-hidden')}>
                  {pages.map((def) => {
                    const Icon = def.icon
                    const active = activeKey === def.key
                    return (
                      <SidebarButton
                        key={def.key}
                        routeKey={def.key}
                        label={t(def.labelKey)}
                        active={active}
                        collapsed={collapsed}
                        onNavigate={go}
                        icon={
                          <Icon
                            className={cn(
                              'size-4 shrink-0 transition-colors duration-150',
                              active
                                ? 'text-primary'
                                : 'text-muted-foreground group-hover:text-foreground'
                            )}
                            aria-hidden
                          />
                        }
                      />
                    )
                  })}
                </div>
              </div>
            </div>
          )
        })}
      </nav>

      {/* Footer: collapse toggle + status */}
      <div
        className={cn(
          'border-t border-border/70 bg-muted/20 flex flex-col gap-2 text-xs',
          collapsed ? 'p-2 items-center' : 'p-3'
        )}
      >
        <button
          type="button"
          onClick={onToggle}
          title={`${collapsed ? t('shell.expandSidebar') : t('shell.collapseSidebar')} (${MOD_KEY}B)`}
          aria-label={collapsed ? t('shell.expandSidebar') : t('shell.collapseSidebar')}
          aria-expanded={!collapsed}
          className={cn(
            'flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            !collapsed && 'w-full'
          )}
          data-testid="sidebar-collapse-toggle"
        >
          {collapsed ? (
            <PanelLeftOpen className="size-4" aria-hidden />
          ) : (
            <>
              <PanelLeftClose className="size-4" aria-hidden />
              <span>{t('shell.collapseSidebar')}</span>
            </>
          )}
        </button>
        {!collapsed && (
          <div className="flex items-center justify-between px-1 text-[0.6875rem] text-muted-foreground">
            <span className="font-medium">{t('shell.localDb')}</span>
            <span className="text-[0.6875rem] text-muted-foreground">v{appVersion}</span>
          </div>
        )}
      </div>
    </aside>
  )
}

interface SidebarButtonProps {
  routeKey: RouteKey
  label: string
  active: boolean
  collapsed: boolean
  onNavigate: (key: RouteKey) => void
  icon?: ReactNode | undefined
}

function SidebarButton({
  routeKey,
  label,
  active,
  collapsed,
  onNavigate,
  icon,
}: SidebarButtonProps) {
  return (
    <button
      type="button"
      data-testid={`sidebar-${routeKey}`}
      data-active={active ? 'true' : 'false'}
      aria-current={active ? 'page' : undefined}
      title={collapsed ? label : undefined}
      onClick={() => onNavigate(routeKey)}
      className={cn(
        'group relative flex w-full items-center gap-2.5 rounded-md py-1.5 text-left text-sm font-medium transition-colors duration-150 before:absolute before:left-0 before:top-1/2 before:h-5 before:w-[3px] before:-translate-y-1/2 before:rounded-r-full before:bg-primary before:transition-[scale,opacity] before:duration-300 before:ease-settle',
        collapsed ? 'justify-center px-0' : 'px-3',
        'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        active
          ? 'bg-accent text-accent-foreground dark:text-primary font-semibold'
          : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground before:scale-y-0 before:opacity-0'
      )}
    >
      {icon}
      <span className={collapsed ? 'sr-only' : 'truncate'}>{label}</span>
    </button>
  )
}

/** Top bar: back + breadcrumb (left), search, theme, locale, user menu (right). */
function Topbar({
  user,
  onLogout,
  onOpenSearch,
  isDark,
  onToggleTheme,
}: {
  user: ShellUser
  onLogout: () => void
  onOpenSearch: () => void
  isDark: boolean
  onToggleTheme: () => void
}) {
  const { navigate, back, canGoBack } = useRoute()
  const t = useT()

  return (
    <header
      className="flex shrink-0 items-center justify-between gap-4 border-b border-border/80 bg-card px-5"
      style={{ height: TOPBAR_HEIGHT }}
      data-testid="app-shell-topbar"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {canGoBack && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={back}
            title={`${t('common.back')} (Alt+←)`}
            aria-label={t('common.back')}
            className="size-8 text-muted-foreground hover:text-foreground"
            data-testid="topbar-back-button"
          >
            <ArrowLeft className="size-4" />
          </Button>
        )}
        <Breadcrumb />
      </div>

      <div className="flex shrink-0 items-center gap-1.5 xl:gap-2.5">
        <button
          type="button"
          onClick={onOpenSearch}
          className="hidden md:flex items-center gap-2 rounded-md border border-border/70 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground hover:border-primary/40 hover:bg-muted/70 hover:text-foreground transition-all"
          data-testid="topbar-search-button"
        >
          <Search className="size-3.5 text-primary" />
          <span className="sr-only whitespace-nowrap xl:not-sr-only">{t('shell.search')}</span>
          <kbd className="hidden xl:ml-2 xl:inline rounded bg-background px-1.5 py-0.5 text-[0.6875rem] font-mono border border-border/60">
            {MOD_KEY}K
          </kbd>
        </button>

        <CompanySwitcher
          onManage={
            user.role === 'admin'
              ? () => {
                  requestSettingsTab('companies')
                  navigate('settings')
                }
              : undefined
          }
        />

        <NotificationsBell />

        <HelpButton />

        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onToggleTheme}
          title={isDark ? t('nav.theme.light') : t('nav.theme.dark')}
          aria-label={isDark ? t('nav.theme.light') : t('nav.theme.dark')}
          className="size-8 text-muted-foreground hover:text-foreground rounded-md"
          data-testid="theme-toggle-button"
        >
          {isDark ? (
            <Sun className="size-4 text-amber-400" />
          ) : (
            <Moon className="size-4 text-slate-600" />
          )}
        </Button>

        <LanguageSwitch />

        <div className="h-4 w-px bg-border/80" aria-hidden="true" />

        <UserMenu user={user} onLogout={onLogout} onOpenSettings={() => navigate('settings')} />
      </div>
    </header>
  )
}

/** (?) — opens the current page's tutorial (also F1). */
function HelpButton() {
  const t = useT()
  const help = useOptionalHelp()
  if (!help) return null
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      onClick={help.openHelp}
      title={`${t('help.button')} (F1)`}
      aria-label={t('help.button')}
      className="size-8 rounded-md text-muted-foreground hover:text-foreground"
      data-testid="topbar-help-button"
    >
      <CircleHelp className="size-4" />
    </Button>
  )
}

/**
 * "Section › Page". For detail routes the section is the parent list
 * (clickable) and the leaf is the page-provided label when set.
 */
function Breadcrumb() {
  const t = useT()
  const { def, navigate, breadcrumbLabel } = useRoute()
  const parent = def.parent
  const sectionText = def.sectionKey !== undefined ? t(def.sectionKey) : null
  return (
    <nav aria-label={t('shell.breadcrumb')} data-testid="app-shell-breadcrumb" className="min-w-0">
      <ol className="flex min-w-0 items-center gap-2 text-sm">
        {sectionText !== null && (
          <>
            <li
              className="shrink-0 font-medium text-muted-foreground transition-colors hover:text-foreground"
              data-testid="breadcrumb-section"
            >
              {parent ? (
                <button
                  type="button"
                  className="hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                  onClick={() => navigate(parent)}
                  data-testid="breadcrumb-parent-link"
                >
                  {sectionText}
                </button>
              ) : (
                sectionText
              )}
            </li>
            <li aria-hidden className="text-muted-foreground/60 flex items-center">
              <ChevronRight className="size-3.5" />
            </li>
          </>
        )}
        <li
          className="truncate font-semibold text-foreground tracking-tight"
          data-testid="breadcrumb-page"
          aria-current="page"
        >
          {breadcrumbLabel ?? t(def.labelKey)}
        </li>
      </ol>
    </nav>
  )
}

interface UserMenuProps {
  user: ShellUser
  onLogout: () => void
  onOpenSettings: () => void
}

function UserMenu({ user, onLogout, onOpenSettings }: UserMenuProps) {
  const t = useT()
  const displayName = user.username
  const roleLabel = t(`nav.role.${user.role}`)
  const initials = displayName.slice(0, 2).toUpperCase()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="gap-2.5 px-2 hover:bg-muted/60"
          data-testid="user-menu-trigger"
          aria-label={t('nav.userMenu')}
        >
          <div className="flex size-7 shrink-0 items-center justify-center rounded-full bg-blue-100 dark:bg-blue-900/60 text-primary font-bold text-xs border border-blue-200 dark:border-blue-800">
            {initials}
          </div>
          <div className="hidden sm:flex flex-col text-left leading-none">
            <span className="max-w-28 truncate text-xs font-semibold text-foreground">
              {displayName}
            </span>
            <span className="text-[0.6875rem] text-muted-foreground font-medium mt-0.5">
              {roleLabel}
            </span>
          </div>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56 p-1.5" data-testid="user-menu-content">
        <DropdownMenuLabel className="flex items-center gap-2.5 p-2">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary font-bold text-sm">
            {initials}
          </div>
          <div className="flex flex-col min-w-0">
            <span className="truncate text-sm font-semibold" data-testid="user-menu-name">
              {displayName}
            </span>
            <span className="text-xs text-muted-foreground" data-testid="user-menu-role">
              {roleLabel}
            </span>
          </div>
        </DropdownMenuLabel>
        {/* Settings is an admin-only route (RouteView refuses it too). */}
        {user.role === 'admin' && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={onOpenSettings}
              className="cursor-pointer gap-2 py-2"
              data-testid="user-menu-settings"
            >
              <Settings className="size-4 text-muted-foreground" aria-hidden />
              <span>{t('nav.settings')}</span>
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => onLogout()}
          className="cursor-pointer gap-2 py-2 text-destructive focus:text-destructive focus:bg-destructive/10"
          data-testid="user-menu-logout"
        >
          <LogOut className="size-4" aria-hidden />
          <span>{t('nav.logout')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
