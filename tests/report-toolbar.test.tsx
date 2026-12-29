/**
 * TDD tests for the ReportToolbar renderer component (plan todo 23).
 *
 * The toolbar wires two flows:
 *   (1) CSV: PapaParse.unparse → Blob → objectURL → <a>.click() to
 *       download `{filename}.csv`.
 *   (2) PDF: IPC `reports:toPdf` with a printable HTML the toolbar
 *       built from columns + rows. On `{ ok: false, reason, fallbackPath }`
 *       the toolbar surfaces a Toast that includes the fallback path.
 *
 * Contract under test:
 *   - Both buttons render with the i18n "Export" + "CSV" / "PDF" labels.
 *   - Clicking CSV creates a Blob containing every row's cell values
 *     (PapaParse.unparse header line + rows).
 *   - Clicking PDF sends the renderer's HTML through `api.reportsToPdf`
 *     and the HTML contains every row's data + every column header.
 *   - On `{ ok: false, reason: 'no_printers', fallbackPath }` the
 *     toolbar renders a Toast that mentions the fallback path.
 *   - On `{ ok: true, path }` the toolbar renders a "PDF saved" toast.
 *   - `buildPrintableHtml` escapes cell/header text so an injected
 *     label can't break out of its element.
 *
 * jsdom download mocking: `HTMLAnchorElement.prototype.click` is
 * stubbed so we don't navigate. `URL.createObjectURL` is stubbed to
 * return a constant; the Blob instance is captured for assertions.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildPrintableHtml,
  type ReportColumn,
  ReportToolbar,
} from '../src/renderer/components/ReportToolbar'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import type { ErpApi } from '../src/shared/erp-api'

interface Row {
  id: string
  code: string
  name: string
}

const COLUMNS: ReportColumn<Row>[] = [
  { header: 'Code', accessor: (r) => r.code },
  { header: 'Name', accessor: (r) => r.name },
]

const ROWS: Row[] = [
  { id: 'r1', code: 'C-001', name: 'Alice' },
  { id: 'r2', code: 'C-002', name: 'Bob' },
  { id: 'r3', code: 'C-003', name: 'Charlie' },
]

interface DownloadSpies {
  blobs: Blob[]
  revoked: string[]
  clickedDownloads: string[]
}

/** jsdom's Blob lacks `.text()`; FileReader is the supported read path. */
function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result))
    fr.onerror = () => reject(fr.error)
    fr.readAsText(blob)
  })
}

const ORIGINALS = {
  create: URL.createObjectURL,
  revoke: URL.revokeObjectURL,
  click: HTMLAnchorElement.prototype.click,
}

/** Spy on the browser download seam so we can capture the Blob + name. */
function installDownloadSpies(): DownloadSpies {
  const spies: DownloadSpies = { blobs: [], revoked: [], clickedDownloads: [] }
  URL.createObjectURL = vi.fn((input: Blob | MediaSource) => {
    if (input instanceof Blob) spies.blobs.push(input)
    return `blob:mock-${spies.blobs.length}`
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = vi.fn((url: string) => {
    spies.revoked.push(url)
  }) as typeof URL.revokeObjectURL
  HTMLAnchorElement.prototype.click = vi.fn(function mockClick(this: HTMLAnchorElement) {
    spies.clickedDownloads.push(this.download)
  }) as unknown as typeof HTMLAnchorElement.prototype.click
  return spies
}

/** Restore the browser originals after each test. */
function uninstallDownloadSpies(): void {
  URL.createObjectURL = ORIGINALS.create
  URL.revokeObjectURL = ORIGINALS.revoke
  HTMLAnchorElement.prototype.click = ORIGINALS.click
}

/** Build a typed ErpApi stub exposing only the channel the toolbar uses. */
function buildFakeApi(
  reportsToPdf: ErpApi['reportsToPdf'] = vi.fn(async () => ({
    ok: true as const,
    path: '/x/report.pdf',
  }))
): ErpApi {
  return { reportsToPdf } as unknown as ErpApi
}

/** Mount the toolbar inside LocaleProvider (en) + an optional ToastRoot. */
function mountToolbar(
  opts: { withToast?: boolean; api?: ErpApi; filename?: string; data?: Row[] } = {}
) {
  const api = opts.api ?? buildFakeApi()
  const w = window as Window & { api?: ErpApi }
  w.api = api
  const toolbar = (
    <ReportToolbar<Row>
      tableId="rows"
      columns={COLUMNS}
      data={opts.data ?? ROWS}
      {...(opts.filename !== undefined ? { filename: opts.filename } : {})}
    />
  )
  const utils = render(
    <LocaleProvider initialLocale="en">
      {opts.withToast ? <ToastRoot>{toolbar}</ToastRoot> : toolbar}
    </LocaleProvider>
  )
  return { api, ...utils }
}

describe('ReportToolbar — CSV export (todo 23)', () => {
  let spies: DownloadSpies

  beforeEach(() => {
    spies = installDownloadSpies()
  })

  afterEach(() => {
    uninstallDownloadSpies()
  })

  it('renders both Export CSV and Export PDF buttons with i18n labels', () => {
    mountToolbar()
    const csv = screen.getByTestId('report-toolbar-csv-rows')
    const pdf = screen.getByTestId('report-toolbar-pdf-rows')
    expect(csv).toHaveTextContent('Export')
    expect(csv).toHaveTextContent('CSV')
    expect(pdf).toHaveTextContent('Export')
    expect(pdf).toHaveTextContent('PDF')
  })

  it('CSV button builds a Blob containing every row + every header (PapaParse output)', async () => {
    mountToolbar({ filename: 'list' })
    await act(async () => {
      fireEvent.click(screen.getByTestId('report-toolbar-csv-rows'))
    })

    expect(spies.blobs).toHaveLength(1)
    const blob = spies.blobs[0]
    expect(blob).toBeDefined()
    expect(blob?.type).toMatch(/text\/csv/)
    const csv = await readBlobText(blob as Blob)
    expect(csv).toContain('Code')
    expect(csv).toContain('Name')
    expect(csv).toContain('C-001')
    expect(csv).toContain('Alice')
    expect(csv).toContain('Bob')
    expect(csv).toContain('Charlie')
    expect(spies.clickedDownloads).toEqual(['list.csv'])
  })

  it('CSV filename defaults to `{tableId}-{yyyymmdd-hhmm}.csv` when not provided', async () => {
    mountToolbar({})
    await act(async () => {
      fireEvent.click(screen.getByTestId('report-toolbar-csv-rows'))
    })
    expect(spies.clickedDownloads[0]).toMatch(/^rows-\d{8}-\d{4}\.csv$/)
  })

  it('nullish cell accessors serialize as empty strings (no "null" leaking into the CSV)', async () => {
    const cols: ReportColumn<Row>[] = [
      { header: 'Code', accessor: (r) => r.code },
      { header: 'Phone', accessor: () => null },
    ]
    const api = buildFakeApi()
    const w = window as Window & { api?: ErpApi }
    w.api = api
    render(
      <LocaleProvider initialLocale="en">
        <ReportToolbar<Row> tableId="rows" columns={cols} data={ROWS} filename="phone" />
      </LocaleProvider>
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId('report-toolbar-csv-rows'))
    })
    const csv = await readBlobText(spies.blobs[0] as Blob)
    expect(csv).not.toContain('null')
    expect(csv).toContain('Phone')
  })

  it('escapes formula-looking cells (= + - @) but leaves numeric strings intact', async () => {
    const cols: ReportColumn<Row>[] = [
      { header: 'Code', accessor: (r) => r.code },
      { header: 'Evil', accessor: () => '=HYPERLINK("http://evil","x")' },
      { header: 'At', accessor: () => '@SUM(A1)' },
      { header: 'Amount', accessor: () => '-1500.00' },
    ]
    const api = buildFakeApi()
    const w = window as Window & { api?: ErpApi }
    w.api = api
    render(
      <LocaleProvider initialLocale="en">
        <ReportToolbar<Row> tableId="rows" columns={cols} data={ROWS} filename="inject" />
      </LocaleProvider>
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId('report-toolbar-csv-rows'))
    })
    const csv = await readBlobText(spies.blobs[0] as Blob)
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"",""x"")"`)
    expect(csv).toContain("'@SUM(A1)")
    expect(csv).toContain(',-1500.00')
    expect(csv).not.toContain(',=HYPERLINK')
  })
})

describe('ReportToolbar — PDF export via IPC (todo 23)', () => {
  let spies: DownloadSpies

  beforeEach(() => {
    spies = installDownloadSpies()
  })

  afterEach(() => {
    uninstallDownloadSpies()
  })

  it('PDF button calls api.reportsToPdf with HTML that contains every header + every row', async () => {
    const api = buildFakeApi()
    mountToolbar({ api, filename: 'list' })
    await act(async () => {
      fireEvent.click(screen.getByTestId('report-toolbar-pdf-rows'))
    })
    await waitFor(() => {
      expect(api.reportsToPdf).toHaveBeenCalledTimes(1)
    })
    const call = (api.reportsToPdf as ReturnType<typeof vi.fn>).mock.calls[0]
    expect(call).toBeDefined()
    const req = call?.[0] as { html: string; filename: string }
    expect(req.filename).toBe('list')
    expect(req.html).toContain('<table')
    expect(req.html).toContain('<th style="text-align:left">Code</th>')
    expect(req.html).toContain('Name')
    expect(req.html).toContain('Alice')
    expect(req.html).toContain('Bob')
    expect(req.html).toContain('Charlie')
    // PDF click must NOT produce a CSV blob.
    expect(spies.blobs).toHaveLength(0)
  })

  it('on { ok: true, path } the toolbar renders a "PDF saved" toast containing the path', async () => {
    const api = buildFakeApi(
      vi.fn(async () => ({
        ok: true as const,
        path: '/Users/test/exports/list.pdf',
      }))
    )
    mountToolbar({ api, withToast: true, filename: 'list' })
    await act(async () => {
      fireEvent.click(screen.getByTestId('report-toolbar-pdf-rows'))
    })
    await waitFor(() => {
      expect(screen.getAllByText(/list\.pdf/).length).toBeGreaterThan(0)
    })
    expect(screen.getByText('PDF saved')).toBeInTheDocument()
  })

  it('a list too long for a PDF says to filter or use CSV, and is not sent', async () => {
    const toPdf = vi.fn()
    const long: Row[] = [{ id: 'r1', code: 'C-001', name: 'x'.repeat(2_000_000) }]
    mountToolbar({ api: buildFakeApi(toPdf), withToast: true, data: long })
    await act(async () => {
      fireEvent.click(screen.getByTestId('report-toolbar-pdf-rows'))
    })
    expect(await screen.findByText(/CSV\.$/)).toBeInTheDocument()
    expect(toPdf).not.toHaveBeenCalled()
  })

  it('on { ok: false, reason: "no_printers", fallbackPath } the toast mentions the fallback HTML path', async () => {
    const api = buildFakeApi(
      vi.fn(async () => ({
        ok: false as const,
        reason: 'no_printers' as const,
        fallbackPath: '/Users/test/exports/list.html',
        message: 'no printers',
      }))
    )
    mountToolbar({ api, withToast: true, filename: 'list' })
    await act(async () => {
      fireEvent.click(screen.getByTestId('report-toolbar-pdf-rows'))
    })
    await waitFor(() => {
      expect(screen.getAllByText(/list\.html/).length).toBeGreaterThan(0)
    })
    expect(screen.getByText('PDF generator unavailable')).toBeInTheDocument()
    expect(spies.blobs).toHaveLength(0)
  })

  it('on { ok: false, reason: "pdf_timeout" } the toolbar surfaces the fallback path toast (no crash)', async () => {
    const api = buildFakeApi(
      vi.fn(async () => ({
        ok: false as const,
        reason: 'pdf_timeout' as const,
        fallbackPath: '/Users/test/exports/list.html',
        message: 'timeout',
      }))
    )
    mountToolbar({ api, withToast: true, filename: 'list' })
    await act(async () => {
      fireEvent.click(screen.getByTestId('report-toolbar-pdf-rows'))
    })
    await waitFor(() => {
      expect(api.reportsToPdf).toHaveBeenCalledTimes(1)
    })
    await waitFor(() => {
      expect(screen.getAllByText(/list\.html/).length).toBeGreaterThan(0)
    })
  })
})

describe('buildPrintableHtml — escaping (todo 23)', () => {
  it('escapes header labels so an injected label cannot break out of <th>', () => {
    const evilColumns: ReportColumn<Row>[] = [
      { header: '<script>alert(1)</script>', accessor: (r) => r.code },
      { header: 'normal', accessor: (r) => r.name },
    ]
    const out = buildPrintableHtml('title', evilColumns, ROWS)
    expect(out).not.toContain('<script>alert(1)</script>')
    expect(out).toContain('&lt;script&gt;')
  })

  it('escapes cell values so an injected cell cannot break out of <td>', () => {
    const cols: ReportColumn<Row>[] = [
      { header: 'Code', accessor: () => '<img src=x onerror=alert(1)>' },
    ]
    const out = buildPrintableHtml('title', cols, ROWS)
    expect(out).not.toContain('<img src=x onerror=alert(1)>')
    expect(out).toContain('&lt;img')
  })

  it('renders the translated meta line (row count + print time) and document language', () => {
    const out = buildPrintableHtml('Customers', COLUMNS, ROWS, {
      metaLine: '3 baris · dicetak 12 Okt 2026 10.00',
      lang: 'id',
    })
    expect(out).toContain('3 baris · dicetak 12 Okt 2026 10.00')
    expect(out).toContain('<html lang="id">')
    expect(out).toContain('<title>Customers</title>')
    expect(out).not.toContain('generated')
  })
})
