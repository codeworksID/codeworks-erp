/**
 * Widget configuration for the customizable dashboard.
 *
 * Copy (labels, descriptions, default titles) lives in the `dashboard`
 * i18n module under `dash.source.<id>.*` / `dash.chart.<id>`; a widget
 * with an empty `title` shows the translated default title, so switching
 * the language re-labels the default layout.
 */

export type WidgetDataSource =
  | 'financials'
  | 'customers'
  | 'suppliers'
  | 'sales_pipeline'
  | 'inventory'
  | 'cash_flow_aging'
  | 'recent_activity'
  | 'notifications'

/** `area_line` is kept as the persisted id for the (straight) line chart. */
export type WidgetChartType = 'area_line' | 'bar_chart' | 'pie_donut' | 'data_table' | 'kpi_metric'

export type WidgetColSpan = 4 | 6 | 8 | 12

export interface DashboardWidgetConfig {
  id: string
  /** Custom title; '' = the translated default for the data source. */
  title: string
  dataSource: WidgetDataSource
  chartType: WidgetChartType
  colSpan: WidgetColSpan
}

export const DATA_SOURCES: readonly WidgetDataSource[] = [
  'financials',
  'cash_flow_aging',
  'notifications',
  'recent_activity',
  'customers',
  'suppliers',
  'sales_pipeline',
  'inventory',
]

export const CHART_TYPES: readonly WidgetChartType[] = [
  'bar_chart',
  'area_line',
  'pie_donut',
  'data_table',
  'kpi_metric',
]

export const SUPPORTED_CHARTS: Record<WidgetDataSource, readonly WidgetChartType[]> = {
  financials: ['bar_chart', 'area_line', 'kpi_metric', 'data_table'],
  customers: ['bar_chart', 'pie_donut', 'data_table', 'kpi_metric'],
  suppliers: ['bar_chart', 'pie_donut', 'data_table', 'kpi_metric'],
  sales_pipeline: ['pie_donut', 'bar_chart', 'data_table', 'kpi_metric'],
  inventory: ['data_table', 'bar_chart', 'pie_donut', 'kpi_metric'],
  cash_flow_aging: ['bar_chart', 'data_table', 'kpi_metric'],
  recent_activity: ['data_table'],
  notifications: ['data_table'],
}

export const COL_SPANS: readonly WidgetColSpan[] = [4, 6, 8, 12]

export const DEFAULT_WIDGETS: DashboardWidgetConfig[] = [
  {
    id: 'widget-financial-growth',
    title: '',
    dataSource: 'financials',
    chartType: 'bar_chart',
    colSpan: 8,
  },
  {
    id: 'widget-notifications',
    title: '',
    dataSource: 'notifications',
    chartType: 'data_table',
    colSpan: 4,
  },
  {
    id: 'widget-recent-transactions',
    title: '',
    dataSource: 'recent_activity',
    chartType: 'data_table',
    colSpan: 8,
  },
  {
    id: 'widget-aging-comparison',
    title: '',
    dataSource: 'cash_flow_aging',
    chartType: 'bar_chart',
    colSpan: 4,
  },
  {
    id: 'widget-top-customers',
    title: '',
    dataSource: 'customers',
    chartType: 'bar_chart',
    colSpan: 6,
  },
  {
    id: 'widget-sales-pipeline',
    title: '',
    dataSource: 'sales_pipeline',
    chartType: 'pie_donut',
    colSpan: 6,
  },
  {
    id: 'widget-inventory-valuation',
    title: '',
    dataSource: 'inventory',
    chartType: 'data_table',
    colSpan: 12,
  },
]

export const STORAGE_KEY = 'erp_dashboard_widgets_v3'
const LEGACY_STORAGE_KEY = 'erp_dashboard_widgets_v2'

/** Hardcoded English/Indonesian default titles from the v2 layout — cleared on load. */
const LEGACY_DEFAULT_TITLES = new Set([
  'Financial Performance & Growth Curve',
  'Cash Flow & Aging',
  'Recent Commercial Transactions',
  'Sales Status & Pipeline',
  'Inventory & Valuation',
  'Pertumbuhan & Kinerja Keuangan',
  'Top Pelanggan Komersial',
  'Distribusi Pembelian Pemasok',
  'Pipeline & Status Penjualan',
  'Valuasi & Kesehatan Inventaris',
  'Umur Piutang & Hutang Usaha',
  'Aktivitas Transaksi Terkini',
])

function isWidget(v: unknown): v is DashboardWidgetConfig {
  if (!v || typeof v !== 'object') return false
  const w = v as Record<string, unknown>
  return (
    typeof w.id === 'string' &&
    typeof w.dataSource === 'string' &&
    (DATA_SOURCES as readonly string[]).includes(w.dataSource) &&
    typeof w.chartType === 'string' &&
    (CHART_TYPES as readonly string[]).includes(w.chartType) &&
    (COL_SPANS as readonly number[]).includes(w.colSpan as number)
  )
}

/** Normalize a stored widget list (drops unknown entries, fixes unsupported chart types). */
export function normalizeWidgets(raw: unknown): DashboardWidgetConfig[] | null {
  if (!Array.isArray(raw)) return null
  const out = raw.filter(isWidget).map((w) => {
    const supported = SUPPORTED_CHARTS[w.dataSource]
    return {
      id: w.id,
      title: typeof w.title === 'string' && !LEGACY_DEFAULT_TITLES.has(w.title) ? w.title : '',
      dataSource: w.dataSource,
      chartType: supported.includes(w.chartType) ? w.chartType : (supported[0] ?? 'data_table'),
      colSpan: w.colSpan,
    }
  })
  return out.length > 0 ? out : null
}

function readJson(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as unknown) : null
  } catch {
    return null
  }
}

/**
 * Saved layout, or the defaults. A v2 layout is migrated once: legacy
 * default titles are cleared and the notifications panel is added.
 */
export function loadSavedWidgets(): DashboardWidgetConfig[] {
  if (typeof window === 'undefined') return DEFAULT_WIDGETS
  const current = normalizeWidgets(readJson(STORAGE_KEY))
  if (current) return current
  const legacy = normalizeWidgets(readJson(LEGACY_STORAGE_KEY))
  if (legacy) {
    const migrated = legacy.some((w) => w.dataSource === 'notifications')
      ? legacy
      : [...legacy.slice(0, 1), DEFAULT_WIDGETS[1] as DashboardWidgetConfig, ...legacy.slice(1)]
    saveWidgetsToStorage(migrated)
    return migrated
  }
  return DEFAULT_WIDGETS
}

export function saveWidgetsToStorage(widgets: DashboardWidgetConfig[]): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(widgets))
  } catch {
    // Storage disabled / quota: the layout just won't persist.
  }
}
