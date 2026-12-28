/**
 * CommandPalette — global Ctrl+K palette: quick actions, navigation and
 * record search.
 *
 *   - Empty query: Aksi cepat (Faktur Baru, Tagihan Baru, Pelanggan Baru,
 *     Terima Pembayaran, Laporan Laba Rugi…), Navigasi, Sistem (admin
 *     entries only for admins), Preferensi.
 *   - Typing filters those and, from 2 characters, runs `search:global`
 *     (debounced). Hits are grouped by entity (Pelanggan, Faktur…), show a
 *     translated status and open their detail route.
 *   - ↑/↓ (Home/End) move across every group, Enter opens, Esc closes.
 *
 * Quick actions open forms through optional route params, e.g.
 * `navigate('sales', { action: 'new', tab: 'invoices' })` — see
 * `ModuleRouteParams` in router.tsx for the convention pages implement.
 */
import {
  CustomersIcon,
  type Icon,
  InventoryIcon,
  PurchasingIcon,
  SalesIcon,
  SuppliersIcon,
} from '@renderer/components/icons'
import { statusLabel } from '@renderer/components/StatusBadge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { useLocale, useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { entityLabel } from '@renderer/pages/audit/entityLabels'
import { getRouteDef, type NavigateArgs, type RouteKey, useRoute } from '@renderer/router'
import { useCompanies } from '@renderer/state/Companies'
import type { SearchHit } from '@shared/ipc'
import { LOCALE_NAMES, UI_LOCALES } from '@shared/locales'
import {
  ArrowRight,
  BookOpen,
  CreditCard,
  FileBarChart,
  FilePlus2,
  FileText,
  Globe,
  Loader2,
  LogOut,
  type LucideIcon,
  Moon,
  PackagePlus,
  Receipt,
  Search,
  Sun,
  UserPlus,
  Wallet,
} from 'lucide-react'
import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'

export interface CommandPaletteProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  isAdmin: boolean
  onLogout?: () => void
  isDark: boolean
  onToggleTheme: () => void
}

/** Module icons come from our own set, everything else from Lucide. */
type PaletteIcon = Icon | LucideIcon

type GroupId = 'actions' | 'navigation' | 'system' | 'preferences' | `search:${string}`

export interface PaletteItem {
  id: string
  group: GroupId
  title: string
  subtitle?: string | undefined
  /** Extra words matched by the filter (not shown). */
  keywords?: string | undefined
  icon: PaletteIcon
  status?: string | null | undefined
  onSelect: () => void
}

/** Minimum characters before `search:global` runs. */
export const SEARCH_MIN_CHARS = 2
const SEARCH_DEBOUNCE_MS = 200

const HIT_ICON: Readonly<Record<SearchHit['entity'], PaletteIcon>> = {
  customer: CustomersIcon,
  supplier: SuppliersIcon,
  item: InventoryIcon,
  invoice: FileText,
  bill: Receipt,
  quote: FileText,
  order: SalesIcon,
  purchase_order: PurchasingIcon,
  credit_note: FileText,
  debit_note: Receipt,
}

function normalize(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
}

/** Every query word must appear in the title / subtitle / keywords. */
export function matchesQuery(
  item: Pick<PaletteItem, 'title' | 'subtitle' | 'keywords'>,
  query: string
): boolean {
  const words = normalize(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const hay = normalize(`${item.title} ${item.subtitle ?? ''} ${item.keywords ?? ''}`)
  return words.every((w) => hay.includes(w))
}

export function CommandPalette({
  open,
  onOpenChange,
  isAdmin,
  onLogout,
  isDark,
  onToggleTheme,
}: CommandPaletteProps) {
  const t = useT()
  const { navigate } = useRoute()
  const { isHomeAdmin } = useCompanies()
  const { locale, setLocale } = useLocale()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [hits, setHits] = useState<SearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  const routeTitle = useCallback((key: RouteKey) => t(getRouteDef(key).labelKey), [t])

  const staticItems = useMemo<PaletteItem[]>(() => {
    const go =
      <K extends RouteKey>(key: K, ...args: NavigateArgs<K>) =>
      () =>
        navigate(key, ...args)
    const items: PaletteItem[] = [
      {
        id: 'act-new-invoice',
        group: 'actions',
        title: t('palette.action.newInvoice'),
        subtitle: routeTitle('sales'),
        keywords: 'invoice faktur jual',
        icon: FilePlus2,
        onSelect: go('sales', { action: 'new', tab: 'invoices' }),
      },
      {
        id: 'act-new-bill',
        group: 'actions',
        title: t('palette.action.newBill'),
        subtitle: routeTitle('purchasing'),
        keywords: 'bill tagihan beli',
        icon: Receipt,
        onSelect: go('purchasing', { action: 'new', tab: 'bills' }),
      },
      {
        id: 'act-receive-payment',
        group: 'actions',
        title: t('palette.action.receivePayment'),
        subtitle: routeTitle('customers'),
        keywords: 'payment pembayaran piutang',
        icon: Wallet,
        onSelect: go('customers', { action: 'receivePayment' }),
      },
      {
        id: 'act-pay-bills',
        group: 'actions',
        title: t('palette.action.payBills'),
        subtitle: routeTitle('suppliers'),
        keywords: 'payment pembayaran hutang',
        icon: CreditCard,
        onSelect: go('suppliers', { action: 'payBills' }),
      },
      {
        id: 'act-new-customer',
        group: 'actions',
        title: t('palette.action.newCustomer'),
        subtitle: routeTitle('customers'),
        keywords: 'customer pelanggan',
        icon: UserPlus,
        onSelect: go('customers', { action: 'new' }),
      },
      {
        id: 'act-new-supplier',
        group: 'actions',
        title: t('palette.action.newSupplier'),
        subtitle: routeTitle('suppliers'),
        keywords: 'supplier pemasok vendor',
        icon: UserPlus,
        onSelect: go('suppliers', { action: 'new' }),
      },
      {
        id: 'act-new-item',
        group: 'actions',
        title: t('palette.action.newItem'),
        subtitle: routeTitle('inventory'),
        keywords: 'item barang produk',
        icon: PackagePlus,
        onSelect: go('inventory', { action: 'new' }),
      },
      {
        id: 'act-new-journal',
        group: 'actions',
        title: t('palette.action.newJournal'),
        subtitle: routeTitle('accounting'),
        keywords: 'journal jurnal',
        icon: BookOpen,
        onSelect: go('accounting', { action: 'new', tab: 'journal' }),
      },
      {
        id: 'act-report-pl',
        group: 'actions',
        title: t('palette.action.profitLoss'),
        subtitle: routeTitle('reports'),
        keywords: 'profit loss laba rugi',
        icon: FileBarChart,
        onSelect: go('reports', { tab: 'profitLoss' }),
      },
      {
        id: 'act-report-bs',
        group: 'actions',
        title: t('palette.action.balanceSheet'),
        subtitle: routeTitle('reports'),
        keywords: 'balance sheet neraca',
        icon: FileBarChart,
        onSelect: go('reports', { tab: 'balanceSheet' }),
      },
    ]

    const nav: Array<{ key: RouteKey; desc: string }> = [
      { key: 'dashboard', desc: 'palette.desc.dashboard' },
      { key: 'sales', desc: 'palette.desc.sales' },
      { key: 'purchasing', desc: 'palette.desc.purchasing' },
      { key: 'inventory', desc: 'palette.desc.inventory' },
      { key: 'customers', desc: 'palette.desc.customers' },
      { key: 'suppliers', desc: 'palette.desc.suppliers' },
      { key: 'accounting', desc: 'palette.desc.accounting' },
      { key: 'reports', desc: 'palette.desc.reports' },
    ]
    for (const n of nav) {
      items.push({
        id: `nav-${n.key}`,
        group: 'navigation',
        title: routeTitle(n.key),
        subtitle: t(n.desc),
        icon: getRouteDef(n.key).icon,
        onSelect: go(n.key),
      })
    }

    const system: Array<{ key: RouteKey; desc: string; admin: boolean }> = [
      { key: 'users', desc: 'palette.desc.users', admin: true },
      { key: 'companyProfile', desc: 'palette.desc.companyProfile', admin: true },
      { key: 'settings', desc: 'palette.desc.settings', admin: true },
      { key: 'auditLog', desc: 'palette.desc.auditLog', admin: true },
      { key: 'trash', desc: 'palette.desc.trash', admin: true },
      { key: 'backup', desc: 'palette.desc.backup', admin: true },
    ]
    for (const s of system) {
      if (s.admin && !isAdmin) continue
      if (getRouteDef(s.key).homeAdminOnly === true && !isHomeAdmin) continue
      items.push({
        id: `nav-${s.key}`,
        group: 'system',
        title: routeTitle(s.key),
        subtitle: t(s.desc),
        icon: getRouteDef(s.key).icon,
        onSelect: go(s.key),
      })
    }

    items.push(
      {
        id: 'act-theme',
        group: 'preferences',
        title: isDark ? t('palette.pref.lightMode') : t('palette.pref.darkMode'),
        subtitle: t('palette.pref.themeDesc'),
        keywords: 'theme tema',
        icon: isDark ? Sun : Moon,
        onSelect: onToggleTheme,
      },
      ...UI_LOCALES.filter((code) => code !== locale).map((code) => ({
        id: `act-locale-${code}`,
        group: 'preferences' as const,
        title: LOCALE_NAMES[code],
        subtitle: t('palette.pref.languageDesc'),
        keywords: 'language bahasa idioma langue sprache 语言 言語 भाषा',
        icon: Globe,
        onSelect: () => setLocale(code),
      }))
    )
    if (onLogout) {
      items.push({
        id: 'act-logout',
        group: 'preferences',
        title: t('nav.logout'),
        subtitle: t('palette.pref.logoutDesc'),
        icon: LogOut,
        onSelect: onLogout,
      })
    }
    return items
  }, [
    t,
    routeTitle,
    navigate,
    isAdmin,
    isHomeAdmin,
    isDark,
    onToggleTheme,
    locale,
    setLocale,
    onLogout,
  ])

  // Debounced global search.
  useEffect(() => {
    const q = query.trim()
    if (!open || q.length < SEARCH_MIN_CHARS || typeof window.api?.globalSearch !== 'function') {
      setHits([])
      setSearching(false)
      setSearchError(false)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      void window.api
        .globalSearch({ query: q.slice(0, 100), limit: 5 })
        .then((res) => {
          if (cancelled) return
          setHits(res.groups.flatMap((g) => g.hits))
          setSearchError(false)
        })
        .catch(() => {
          if (cancelled) return
          setHits([])
          setSearchError(true)
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [query, open])

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim()
    const filtered = staticItems.filter((i) => matchesQuery(i, q))
    const hitItems: PaletteItem[] = hits.map((h) => ({
      id: `hit-${h.entity}-${h.id}`,
      group: `search:${h.entity}`,
      title: h.title,
      subtitle: h.subtitle ?? undefined,
      icon: HIT_ICON[h.entity] ?? FileText,
      status: h.status,
      onSelect: () => navigate(h.route, { id: h.id }),
    }))
    // Records first when searching; actions/navigation first otherwise.
    return q ? [...hitItems, ...filtered] : filtered
  }, [staticItems, hits, query, navigate])

  const groups = useMemo(() => {
    const out: Array<{
      id: GroupId
      label: string
      items: Array<{ item: PaletteItem; index: number }>
    }> = []
    items.forEach((item, index) => {
      let g = out.find((x) => x.id === item.group)
      if (!g) {
        const label = item.group.startsWith('search:')
          ? entityLabel(item.group.slice('search:'.length), t)
          : t(`palette.group.${item.group}`)
        g = { id: item.group, label, items: [] }
        out.push(g)
      }
      g.items.push({ item, index })
    })
    return out
  }, [items, t])

  useEffect(() => {
    if (open) {
      setQuery('')
      setActive(0)
      setHits([])
      const timer = window.setTimeout(() => inputRef.current?.focus(), 30)
      return () => window.clearTimeout(timer)
    }
  }, [open])

  // Keep the highlight in range and in view.
  useEffect(() => {
    if (active >= items.length) setActive(items.length === 0 ? 0 : items.length - 1)
  }, [items.length, active])
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  const run = (item: PaletteItem) => {
    onOpenChange(false)
    item.onSelect()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (items.length === 0) return
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        setActive((i) => (i + 1) % items.length)
        break
      case 'ArrowUp':
        e.preventDefault()
        setActive((i) => (i - 1 + items.length) % items.length)
        break
      case 'Home':
        e.preventDefault()
        setActive(0)
        break
      case 'End':
        e.preventDefault()
        setActive(items.length - 1)
        break
      case 'Enter': {
        e.preventDefault()
        const target = items[active]
        if (target) run(target)
        break
      }
    }
  }

  const q = query.trim()
  const activeId = items[active] ? `${listId}-${active}` : undefined

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        guard={false}
        className="overflow-hidden rounded-xl border-border/80 p-0 shadow-2xl sm:max-w-xl"
        data-testid="command-palette-dialog"
      >
        <DialogTitle className="sr-only">{t('palette.title')}</DialogTitle>
        <DialogDescription className="sr-only">{t('palette.description')}</DialogDescription>
        <div className="flex items-center gap-3 border-b border-border/70 bg-muted/20 px-4 py-3">
          {searching ? (
            <Loader2 className="size-5 shrink-0 animate-spin text-primary" aria-hidden />
          ) : (
            <Search className="size-5 shrink-0 text-primary" aria-hidden />
          )}
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActive(0)
            }}
            onKeyDown={onKeyDown}
            aria-label={t('palette.placeholder')}
            placeholder={t('palette.placeholder')}
            className="flex-1 bg-transparent text-sm font-medium text-foreground outline-none placeholder:text-muted-foreground"
            data-testid="command-palette-input"
          />
        </div>

        <div
          ref={listRef}
          id={listId}
          className="max-h-96 overflow-y-auto p-2"
          role="listbox"
          aria-label={t('palette.results')}
          data-testid="command-palette-list"
        >
          {items.length === 0 ? (
            <div
              className="py-8 text-center text-sm text-muted-foreground"
              data-testid="command-palette-empty"
            >
              {searching
                ? t('palette.searching')
                : searchError
                  ? t('palette.searchFailed')
                  : t('palette.noResults', { query: q })}
            </div>
          ) : (
            groups.map((g) => (
              // biome-ignore lint/a11y/useSemanticElements: ARIA listbox groups must be role="group" (a fieldset is not valid inside a listbox).
              <div
                key={g.id}
                role="group"
                aria-label={g.label}
                className="mb-1"
                data-testid={`command-group-${g.id}`}
              >
                <div className="px-3 pb-1 pt-2 text-[0.6875rem] font-semibold text-muted-foreground">
                  {g.label}
                </div>
                {g.items.map(({ item, index }) => {
                  const Icon = item.icon
                  const selected = index === active
                  return (
                    // biome-ignore lint/a11y/useFocusableInteractive: aria-activedescendant pattern — focus stays in the input.
                    // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard selection is handled on the input.
                    <div
                      key={item.id}
                      id={`${listId}-${index}`}
                      role="option"
                      aria-selected={selected}
                      data-index={index}
                      onMouseMove={() => index !== active && setActive(index)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => run(item)}
                      className={cn(
                        'flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors',
                        selected
                          ? 'bg-primary/10 text-primary'
                          : 'text-foreground hover:bg-muted/50'
                      )}
                      data-testid={`command-item-${item.id}`}
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <div
                          className={cn(
                            'flex size-8 shrink-0 items-center justify-center rounded-md border',
                            selected
                              ? 'border-primary/30 bg-primary/15 text-primary'
                              : 'border-border/60 bg-background text-foreground/80'
                          )}
                        >
                          <Icon className="size-4" aria-hidden />
                        </div>
                        <div className="flex min-w-0 flex-col">
                          <span className="truncate font-medium">{item.title}</span>
                          {item.subtitle && (
                            <span className="truncate text-xs font-normal text-muted-foreground">
                              {item.subtitle}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {item.status && (
                          <span className="rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground">
                            {statusLabel(item.status, t)}
                          </span>
                        )}
                        {selected && <ArrowRight className="size-3.5 text-primary" aria-hidden />}
                      </div>
                    </div>
                  )
                })}
              </div>
            ))
          )}
          {q.length > 0 && q.length < SEARCH_MIN_CHARS && (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {t('palette.typeMore', { n: SEARCH_MIN_CHARS })}
            </p>
          )}
        </div>

        <div className="flex items-center gap-3 border-t border-border/60 bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <kbd className="rounded border bg-background px-1 font-mono text-[0.6875rem]">↑</kbd>
            <kbd className="rounded border bg-background px-1 font-mono text-[0.6875rem]">↓</kbd>
            {t('palette.hint.move')}
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded border bg-background px-1 font-mono text-[0.6875rem]">↵</kbd>
            {t('palette.hint.open')}
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded border bg-background px-1 font-mono text-[0.6875rem]">Esc</kbd>
            {t('palette.hint.close')}
          </span>
        </div>
      </DialogContent>
    </Dialog>
  )
}
