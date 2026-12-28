// biome-ignore-all lint/a11y/useSemanticElements: rows are virtualized outside <table>, so ARIA roles carry the table structure.
// biome-ignore-all lint/a11y/noRedundantRoles: rows are virtualized outside <table>, so ARIA roles carry the table structure.
// biome-ignore-all lint/a11y/noStaticElementInteractions: rows are virtualized outside <table>, so ARIA roles carry the table structure.
// biome-ignore-all lint/a11y/noNoninteractiveTabindex: rows are virtualized outside <table>, so ARIA roles carry the table structure.
/**
 * DataTable — TanStack Table v9 + TanStack Virtual.
 *
 * Generic over the row type `T`. Rows are virtualized, so 10k+ rows stay
 * smooth; under jsdom (no layout) it falls back to rendering every row with
 * the same `data-testid`s.
 *
 * ── Props worth knowing ─────────────────────────────────────────────────
 *   height            fixed px height. Omit to FILL the parent: put the table
 *                     in a `flex flex-col min-h-0` container (RouteView is
 *                     one) and it takes the remaining space (min `minHeight`,
 *                     capped by `maxHeight` so non-flex parents stay virtualized).
 *   filterFn          external filter (status chips, date range) applied
 *                     before the search box. Or pass pre-filtered `data`.
 *   onVisibleRowsChange  receives the rows currently shown (external filter +
 *                     search + sort) — feed it to CSV/PDF export.
 *   loading           skeleton rows instead of the empty state.
 *   emptyState / emptyDescription / emptyAction  empty-state copy + CTA button.
 *
 * ── Column meta ─────────────────────────────────────────────────────────
 *   helper.accessor('total', { header: t('sales.total'), meta: { align: 'right' } })
 *   `align: 'right'` (or `numeric: true`) right-aligns header + cells;
 *   `label` names the column in the sort footer when `header` is not a string.
 *   `grow` (default 1) is the share of free width an unsized column takes, so
 *   a name column can get more room than a phone column.
 *
 * Stable test ids: data-table-scroll, data-table-row-{i}, data-table-filter-input,
 * data-table-filter-clear, data-table-loading, data-table-empty-action.
 */
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import { useRootFontSize } from '@renderer/lib/useRootFontSize'
import { cn } from '@renderer/lib/utils'
import { flexRender, type RowData, type SortingState } from '@tanstack/react-table'
import {
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  type LegacyColumnDef,
  useLegacyTable,
} from '@tanstack/react-table/legacy'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUp, ArrowUpDown, Inbox, Search, X } from 'lucide-react'
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

/** Row height at the default root font size; it scales with the window. */
export const ROW_HEIGHT_PX = 36
/** Kept for callers that size containers explicitly; no longer the default. */
export const DEFAULT_CONTAINER_HEIGHT_PX = 480
/** Minimum scroll-area height in fill mode. */
export const DEFAULT_MIN_HEIGHT_PX = 240
/** Fill-mode cap so a non-flex parent never un-virtualizes a huge list. */
export const DEFAULT_MAX_HEIGHT = 'max(320px, calc(100vh - 240px))'

/** Per-column display hints read from `columnDef.meta`. */
export interface DataTableColumnMeta {
  align?: 'left' | 'center' | 'right' | undefined
  /** Shorthand for align: 'right' + tabular numbers. */
  numeric?: boolean | undefined
  /** Human label for the sort footer when `header` is not a plain string. */
  label?: string | undefined
  /** Flex-grow weight for a column without a fixed `size` (default 1). */
  grow?: number | undefined
}

export interface DataTableEmptyAction {
  label: ReactNode
  onClick: () => void
  icon?: ReactNode
}

export interface DataTableProps<T extends RowData> {
  // biome-ignore lint/suspicious/noExplicitAny: TanStack's column helper types require `any` to mix column value types.
  columns: LegacyColumnDef<T, any>[]
  data: T[]
  onRowClick?: (row: T) => void
  /** Fixed scroll-area height in px. Omit to fill the parent. */
  height?: number
  /** Fill mode: minimum scroll-area height (px). */
  minHeight?: number
  /** Fill mode: CSS max-height of the scroll area ('none' to uncap). */
  maxHeight?: string
  className?: string
  ariaLabel?: string
  /** Empty-state title (default "Belum ada data"). */
  emptyState?: ReactNode
  /** Empty-state sub-text. */
  emptyDescription?: ReactNode
  /** Empty-state call-to-action button (e.g. "+ Buat Faktur"). */
  emptyAction?: DataTableEmptyAction
  /** Show the loading skeleton instead of rows/empty state. */
  loading?: boolean
  showFilter?: boolean
  filterPlaceholder?: string
  title?: string
  subtitle?: string
  headerAction?: ReactNode
  /** Filters shown inside the table's own bar, left of the search box and
   *  above `headerAction`, so a list has one toolbar instead of three rows. */
  filters?: ReactNode
  /** External filter applied before the search box. */
  filterFn?: (row: T) => boolean
  /** Rows currently visible (filterFn + search + sort), for exports. */
  onVisibleRowsChange?: (rows: T[]) => void
  /** Show the "Showing x of y rows" footer (default true). Turn off when
   *  the page has its own pager, so two counts never disagree. */
  showFooter?: boolean
}

function metaOf(columnDef: unknown): DataTableColumnMeta {
  return ((columnDef as { meta?: DataTableColumnMeta }).meta ?? {}) as DataTableColumnMeta
}

function alignOf(columnDef: unknown): 'left' | 'center' | 'right' {
  const meta = metaOf(columnDef)
  if (meta.align) return meta.align
  return meta.numeric ? 'right' : 'left'
}

/**
 * Column widths in rem, so they scale with the window like everything else.
 * `size` is written in px at the default root font size.
 */
const remOf = (px: number): string => `${px / 16}rem`

/** An unsized column shares the free width, but never cuts an amount short. */
function minWidthOf(columnDef: unknown): number {
  if (alignOf(columnDef) === 'right') return 136
  return (metaOf(columnDef).grow ?? 1) >= 2 ? 200 : 116
}

function cellSize(columnDef: unknown, size: number | undefined): CSSProperties {
  if (size) return { width: remOf(size), flex: `0 0 ${remOf(size)}`, minWidth: 0 }
  return {
    flex: `${metaOf(columnDef).grow ?? 1} 1 0%`,
    minWidth: remOf(minWidthOf(columnDef)),
  }
}

const TEXT_ALIGN = { left: 'text-left', center: 'text-center', right: 'text-right' } as const
const JUSTIFY = { left: 'justify-start', center: 'justify-center', right: 'justify-end' } as const

function shallowEqualRows<T>(a: readonly T[] | null, b: readonly T[]): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export function DataTable<T extends RowData>({
  columns,
  data,
  onRowClick,
  height,
  minHeight = DEFAULT_MIN_HEIGHT_PX,
  maxHeight = DEFAULT_MAX_HEIGHT,
  className,
  ariaLabel,
  emptyState,
  emptyDescription,
  emptyAction,
  loading = false,
  showFilter = true,
  filterPlaceholder,
  title,
  subtitle,
  headerAction,
  filters,
  filterFn,
  onVisibleRowsChange,
  showFooter = true,
}: DataTableProps<T>) {
  const t = useOptionalT()
  const [sorting, setSorting] = useState<SortingState>([])
  const [globalFilter, setGlobalFilter] = useState<string>('')
  const scrollRef = useRef<HTMLDivElement>(null)
  const rowHeight = Math.round((ROW_HEIGHT_PX / 16) * useRootFontSize())
  /** True while rows are hidden below the fold; adds a shadow above the footer. */
  const [moreBelow, setMoreBelow] = useState(false)
  const [hasLayout, setHasLayout] = useState<boolean>(true)
  /** Rows settle in once, when data first arrives; not on sort or scroll. */
  const [entering, setEntering] = useState(true)

  const fill = height === undefined
  const scrollStyle = fill ? { minHeight, maxHeight } : { height }
  const scrollFillCls = fill ? 'min-h-0 flex-1' : ''

  // Detect user-specified sizes so TanStack's 150px default never forces widths.
  const userSpecifiedSizes = useMemo(() => {
    const map = new Map<string, number>()
    for (const col of columns) {
      const def = col as { id?: unknown; accessorKey?: unknown; size?: unknown }
      const id = def.id ?? def.accessorKey
      if (id && typeof def.size === 'number') {
        map.set(String(id), def.size)
      }
    }
    return map
  }, [columns])

  const filteredData = useMemo(() => (filterFn ? data.filter(filterFn) : data), [data, filterFn])

  const table = useLegacyTable<T>({
    data: filteredData,
    columns,
    state: { sorting, globalFilter },
    onSortingChange: setSorting,
    onGlobalFilterChange: setGlobalFilter,
    globalFilterFn: (row, _columnId, filterValue) => {
      const search = String(filterValue ?? '')
        .toLowerCase()
        .trim()
      if (!search) return true
      return Object.values(row.original as Record<string, unknown>).some((val) => {
        if (val === null || val === undefined) return false
        return String(val).toLowerCase().includes(search)
      })
    },
    getCoreRowModel: getCoreRowModel<T>(),
    getSortedRowModel: getSortedRowModel<T>(),
    getFilteredRowModel: getFilteredRowModel<T>(),
  })

  const rows = table.getRowModel().rows
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 8,
  })

  // Below this the table scrolls sideways instead of squeezing its columns.
  const tableMinWidth = remOf(
    table
      .getVisibleLeafColumns()
      .reduce((sum, col) => sum + (userSpecifiedSizes.get(col.id) ?? minWidthOf(col.columnDef)), 0)
  )

  // Rows were measured at the old size; lay them out again at the new one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the height changes.
  useLayoutEffect(() => virtualizer.measure(), [rowHeight])

  // Report visible rows (only when the set actually changes → no render loops).
  const lastEmitted = useRef<T[] | null>(null)
  const onVisibleRef = useRef(onVisibleRowsChange)
  onVisibleRef.current = onVisibleRowsChange
  useEffect(() => {
    if (!onVisibleRef.current) return
    const visible = rows.map((r) => r.original as T)
    if (shallowEqualRows(lastEmitted.current, visible)) return
    lastEmitted.current = visible
    onVisibleRef.current(visible)
  })

  const measureScroll = useCallback(() => {
    const box = scrollRef.current
    if (box) setMoreBelow(box.scrollHeight - box.scrollTop - box.clientHeight > 1)
  }, [])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => {
      setHasLayout(el.clientHeight > 0)
      measureScroll()
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [measureScroll])

  const columnLabel = (id: string): string => {
    const col = table.getAllLeafColumns().find((c) => c.id === id)
    if (!col) return id
    const meta = metaOf(col.columnDef)
    if (meta.label) return meta.label
    const header = (col.columnDef as { header?: unknown }).header
    return typeof header === 'string' ? header : id
  }

  // Loading: the table's own shape, so nothing jumps when the rows arrive.
  if (loading) {
    return (
      <div
        ref={scrollRef}
        className={cn(
          'overflow-hidden rounded-xl border border-border/80 bg-card shadow-xs',
          fill && 'min-h-0 flex-1',
          className
        )}
        style={scrollStyle}
        role="status"
        aria-busy="true"
        aria-live="polite"
        data-testid="data-table-loading"
      >
        <span className="sr-only">{t('ui.table.loading')}</span>
        <div
          className={cn(
            'flex justify-end border-b border-border px-4',
            filters ? 'h-34 items-start pt-3 xl:h-26' : 'h-13 items-center'
          )}
        >
          {filters && <Skeleton className="mr-auto h-7 w-1/2" />}
          <Skeleton className="h-8 w-48 sm:w-64" />
        </div>
        <div className="flex h-10 items-center gap-8 border-b border-border bg-muted px-4">
          {columns.slice(0, 6).map((_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton columns.
            <Skeleton key={i} className="h-3 max-w-24 flex-1" />
          ))}
        </div>
        {Array.from({ length: 9 }, (_, row) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton rows.
            key={row}
            className="flex items-center gap-8 border-b border-border/40 px-4"
            style={{ height: rowHeight, opacity: 1 - row * 0.1 }}
          >
            {columns.slice(0, 6).map((_, i) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton columns.
                key={i}
                className="flex-1"
              >
                <Skeleton
                  className="h-3"
                  style={{ width: `${[72, 88, 54, 64, 80, 46][(row + i) % 6]}%` }}
                />
              </div>
            ))}
          </div>
        ))}
      </div>
    )
  }

  // Empty data state
  if (data.length === 0) {
    return (
      <div
        ref={scrollRef}
        className={cn(
          'settle flex flex-col items-center justify-center gap-3 rounded-xl border border-border/80 bg-card p-8 text-sm text-muted-foreground shadow-xs',
          fill && 'min-h-0 flex-1',
          className
        )}
        style={scrollStyle}
        role="status"
        aria-live="polite"
        data-testid="data-table-scroll"
      >
        <div className="flex size-11 items-center justify-center rounded-xl border bg-card text-primary shadow-xs">
          <Inbox className="h-5 w-5" />
        </div>
        <div className="text-center">
          <p className="font-semibold text-foreground text-sm">
            {emptyState ?? t('ui.table.emptyTitle')}
          </p>
          <p className="text-xs text-muted-foreground mt-0.5">
            {emptyDescription ?? t('ui.table.emptyBody')}
          </p>
        </div>
        {emptyAction && (
          <Button size="sm" onClick={emptyAction.onClick} data-testid="data-table-empty-action">
            {emptyAction.icon}
            {emptyAction.label}
          </Button>
        )}
      </div>
    )
  }

  const safePlaceholder =
    filterPlaceholder && !(filterPlaceholder.includes('.') && !filterPlaceholder.includes(' '))
      ? filterPlaceholder
      : t('ui.table.searchPlaceholder')

  const renderToolbar = () => {
    if (!title && !subtitle && !showFilter && !headerAction && !filters) return null
    return (
      <div
        data-testid="data-table-toolbar"
        className={cn(
          'flex shrink-0 gap-x-6 gap-y-2 border-b border-border px-4',
          filters
            ? 'flex-col py-3 xl:flex-row xl:items-start'
            : 'min-h-13 flex-wrap items-center py-2'
        )}
      >
        {filters && <div className="min-w-0 flex-1">{filters}</div>}
        {title && (
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
            {subtitle && <p className="truncate text-xs text-muted-foreground">{subtitle}</p>}
          </div>
        )}
        <div
          className={cn(
            'ml-auto flex gap-2',
            filters
              ? 'shrink-0 items-center max-xl:w-full max-xl:justify-between xl:flex-col-reverse xl:items-end'
              : 'items-center'
          )}
        >
          {headerAction}
          {showFilter && (
            <div className="flex h-8.5 w-48 items-center gap-2 rounded-lg border border-input bg-card px-2.5 text-muted-foreground focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20 sm:w-64">
              <Search aria-hidden className="size-3.5 shrink-0" />
              <input
                type="text"
                value={globalFilter}
                onChange={(e) => setGlobalFilter(e.target.value)}
                placeholder={safePlaceholder}
                aria-label={safePlaceholder}
                className="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                data-testid="data-table-filter-input"
              />
              {globalFilter && (
                <button
                  type="button"
                  onClick={() => setGlobalFilter('')}
                  className="shrink-0 rounded p-0.5 hover:bg-muted hover:text-foreground"
                  aria-label={t('ui.table.clearSearch')}
                  data-testid="data-table-filter-clear"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    )
  }

  const renderFooter = () => (
    <div className="flex h-10 shrink-0 items-center gap-4 px-4 text-xs text-muted-foreground">
      <span className="tabular-nums" data-testid="data-table-footer-count">
        {t('ui.table.showing', { shown: rows.length, total: data.length })}
      </span>
      {sorting[0] && (
        <span className="ml-auto hidden sm:inline" data-testid="data-table-sort-info">
          {t(sorting[0].desc ? 'ui.table.sortedDesc' : 'ui.table.sortedAsc', {
            column: columnLabel(sorting[0].id),
          })}
        </span>
      )}
    </div>
  )

  const noMatch = (
    <div className="grid justify-items-center gap-1 px-6 py-12 text-center">
      <Search aria-hidden className="mb-2 size-6 text-muted-foreground" />
      <p className="text-sm font-semibold text-foreground">
        {globalFilter
          ? t('ui.table.noMatchSearch', { query: globalFilter })
          : t('ui.table.noMatchFilter')}
      </p>
      <p className="text-xs text-muted-foreground">{t('ui.table.noMatchHint')}</p>
      {globalFilter && (
        <button
          type="button"
          onClick={() => setGlobalFilter('')}
          className="mt-3 h-8 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-muted"
        >
          {t('ui.table.clearSearch')}
        </button>
      )}
    </div>
  )

  const renderSortButton = (
    header: ReturnType<typeof table.getHeaderGroups>[number]['headers'][number]
  ) => {
    const canSort = header.column.getCanSort()
    const sorted = header.column.getIsSorted()
    const align = alignOf(header.column.columnDef)
    const label = (
      <span
        className="truncate"
        title={
          typeof header.column.columnDef.header === 'string'
            ? header.column.columnDef.header
            : undefined
        }
      >
        {flexRender(header.column.columnDef.header, header.getContext())}
      </span>
    )
    if (!canSort) return label
    const SortIcon = sorted === 'asc' ? ArrowUp : sorted === 'desc' ? ArrowDown : ArrowUpDown
    const icon = (
      <SortIcon
        aria-hidden
        className={cn('size-3.5 shrink-0', sorted ? 'text-primary' : 'text-muted-foreground/90')}
      />
    )
    // Numbers line up on the right edge, so their arrow goes before the label.
    return (
      <button
        type="button"
        onClick={header.column.getToggleSortingHandler()}
        className={cn(
          'flex max-w-full items-center gap-1 hover:text-foreground',
          JUSTIFY[align],
          sorted && 'text-foreground'
        )}
      >
        {align === 'right' && icon}
        {label}
        {align !== 'right' && icon}
      </button>
    )
  }

  const ariaSort = (
    header: ReturnType<typeof table.getHeaderGroups>[number]['headers'][number]
  ) => {
    const sorted = header.column.getIsSorted()
    if (sorted === 'asc') return 'ascending' as const
    if (sorted === 'desc') return 'descending' as const
    return header.column.getCanSort() ? ('none' as const) : undefined
  }

  const shell = (children: ReactNode) => (
    <div
      className={cn(
        'flex min-h-0 flex-col rounded-xl border border-border/80 bg-card text-card-foreground shadow-xs overflow-hidden transition-all',
        fill && 'flex-1',
        className
      )}
    >
      {renderToolbar()}
      {children}
      <div
        aria-hidden
        className={cn(
          'relative z-30 h-px shrink-0 transition-shadow',
          showFooter && 'bg-border',
          moreBelow && 'shadow-[0_-3px_8px_1px_rgb(0_0_0/0.16)]'
        )}
      />
      {showFooter && renderFooter()}
    </div>
  )

  // Non-virtualized fallback (jsdom and zero-height containers)
  if (!hasLayout) {
    return shell(
      <div
        ref={scrollRef}
        onScroll={measureScroll}
        className={cn('relative w-full overflow-auto', scrollFillCls)}
        style={scrollStyle}
        data-testid="data-table-scroll"
      >
        <table
          className="w-full min-w-full table-fixed border-collapse text-left text-sm"
          aria-label={ariaLabel}
        >
          <thead className="sticky top-0 z-20 w-full bg-muted border-b border-border">
            {table.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id} className="w-full">
                {headerGroup.headers.map((header) => {
                  const size = userSpecifiedSizes.get(header.column.id)
                  const align = alignOf(header.column.columnDef)
                  return (
                    <th
                      key={header.id}
                      scope="col"
                      style={size ? { width: remOf(size) } : undefined}
                      className={cn(
                        'h-10 px-4 align-middle text-xs font-semibold text-muted-foreground',
                        TEXT_ALIGN[align]
                      )}
                      aria-sort={ariaSort(header)}
                    >
                      {header.isPlaceholder ? null : renderSortButton(header)}
                    </th>
                  )
                })}
              </tr>
            ))}
          </thead>
          <tbody className="divide-y divide-border/40">
            {rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length}>{noMatch}</td>
              </tr>
            ) : (
              rows.map((row, idx) => (
                <tr
                  key={row.id}
                  aria-rowindex={idx + 2}
                  data-index={idx}
                  data-testid={`data-table-row-${idx}`}
                  onClick={onRowClick ? () => onRowClick(row.original as T) : undefined}
                  onKeyDown={
                    onRowClick
                      ? (e) => {
                          // A key pressed on a button inside the row belongs to that button.
                          if (e.target !== e.currentTarget) return
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            onRowClick(row.original as T)
                          }
                        }
                      : undefined
                  }
                  tabIndex={onRowClick ? 0 : undefined}
                  className={cn(
                    'group transition-colors duration-150 hover:bg-accent/60 focus:outline-none focus-visible:bg-accent',
                    onRowClick && 'cursor-pointer'
                  )}
                  style={{ height: rowHeight }}
                >
                  {row.getVisibleCells().map((cell) => {
                    const size = userSpecifiedSizes.get(cell.column.id)
                    const align = alignOf(cell.column.columnDef)
                    return (
                      <td
                        key={cell.id}
                        style={size ? { width: remOf(size) } : undefined}
                        className={cn(
                          'px-4 align-middle text-[0.8125rem] text-foreground',
                          TEXT_ALIGN[align],
                          align === 'right' && 'tabular-nums'
                        )}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    )
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    )
  }

  // Virtualized table layout
  return shell(
    <div
      ref={scrollRef}
      onScroll={measureScroll}
      className={cn('relative w-full overflow-auto', scrollFillCls)}
      style={scrollStyle}
      data-testid="data-table-scroll"
      // The rows are laid out outside <table>, so the roles say what is what.
      role="table"
      aria-label={ariaLabel}
      aria-rowcount={rows.length + 1}
    >
      <table
        className="w-full border-collapse text-left text-sm"
        style={{ minWidth: tableMinWidth }}
        role="presentation"
      >
        <thead
          role="rowgroup"
          className="sticky top-0 z-20 block w-full min-w-full bg-muted border-b border-border"
        >
          {table.getHeaderGroups().map((headerGroup) => (
            <tr
              key={headerGroup.id}
              role="row"
              aria-rowindex={1}
              className="flex w-full min-w-full items-center"
            >
              {headerGroup.headers.map((header) => {
                const size = userSpecifiedSizes.get(header.column.id)
                const align = alignOf(header.column.columnDef)
                return (
                  <th
                    key={header.id}
                    scope="col"
                    role="columnheader"
                    style={cellSize(header.column.columnDef, size)}
                    className={cn(
                      'h-10 px-4 align-middle text-xs font-semibold text-muted-foreground truncate flex items-center',
                      TEXT_ALIGN[align],
                      JUSTIFY[align]
                    )}
                    aria-sort={ariaSort(header)}
                  >
                    {header.isPlaceholder ? null : renderSortButton(header)}
                  </th>
                )
              })}
            </tr>
          ))}
        </thead>
        <tbody aria-hidden>
          <tr style={{ height: virtualizer.getTotalSize() }}>
            <td colSpan={columns.length} style={{ padding: 0, border: 'none' }} />
          </tr>
        </tbody>
      </table>

      {rows.length === 0 ? (
        noMatch
      ) : (
        <div
          className="pointer-events-none absolute left-0 top-10 w-full"
          style={{ height: virtualizer.getTotalSize(), minWidth: tableMinWidth }}
          role="rowgroup"
        >
          <div
            className={cn('relative w-full min-w-full', entering && 'rows-enter')}
            role="presentation"
            style={{ height: virtualizer.getTotalSize() }}
            onAnimationEnd={(e) => {
              if (e.target === e.currentTarget) setEntering(false)
            }}
          >
            {virtualizer.getVirtualItems().map((vRow) => {
              const row = rows[vRow.index]
              if (!row) return null
              const content = row.getVisibleCells().map((cell) => {
                const size = userSpecifiedSizes.get(cell.column.id)
                const align = alignOf(cell.column.columnDef)
                return (
                  <div
                    key={cell.id}
                    role="cell"
                    style={cellSize(cell.column.columnDef, size)}
                    className={cn(
                      // A plain <span> value cell ellipsizes instead of being
                      // clipped mid-letter by the cell's overflow.
                      'truncate px-4 text-[0.8125rem] text-foreground flex items-center [&>span]:min-w-0 [&>span]:truncate',
                      TEXT_ALIGN[align],
                      JUSTIFY[align],
                      align === 'right' && 'tabular-nums'
                    )}
                  >
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </div>
                )
              })
              const sharedProps = {
                role: 'row',
                'aria-rowindex': vRow.index + 2,
                'data-index': vRow.index,
                'data-testid': `data-table-row-${vRow.index}`,
                className: cn(
                  'group pointer-events-auto absolute inset-x-0 flex w-full min-w-full items-center border-b border-border/40 text-left transition-colors duration-150 hover:bg-accent/60 focus:outline-none focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                  onRowClick && 'cursor-pointer'
                ),
                style: {
                  height: rowHeight,
                  width: '100%',
                  minWidth: '100%',
                  display: 'flex',
                  transform: `translateY(${vRow.start}px)`,
                },
              }
              if (onRowClick) {
                return (
                  <div
                    key={row.id}
                    {...sharedProps}
                    tabIndex={0}
                    onClick={() => onRowClick(row.original as T)}
                    onKeyDown={(e) => {
                      // A key pressed on a button inside the row belongs to that button.
                      if (e.target !== e.currentTarget) return
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onRowClick(row.original as T)
                      }
                    }}
                  >
                    {content}
                  </div>
                )
              }
              return (
                <div key={row.id} {...sharedProps}>
                  {content}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
