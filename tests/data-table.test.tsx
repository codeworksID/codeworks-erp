/**
 * DataTable tests — TanStack Table + TanStack Virtual.
 *
 * Covers the plan's acceptance criteria for todo 6:
 *   - Renders 1000 rows and clicking row 42 calls `onRowClick` with
 *     that row's data.
 *   - Empty `data` prop renders a container (the empty state) without
 *     throwing.
 *
 * Why we don't fight virtualization in jsdom: TanStack Virtual
 * requires `clientHeight` to decide which rows render, but jsdom has
 * no layout engine so `clientHeight` is always 0. The DataTable
 * detects this and falls back to rendering every row directly (same
 * DOM shape, no virtualization math). That fallback is what makes the
 * 1000-row acceptance test deterministic — and is also a sensible
 * production path for any container that hasn't measured yet.
 */
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { fireEvent, render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DataTable, ROW_HEIGHT_PX } from '../src/renderer/components/DataTable'

interface Row {
  id: number
  label: string
}

function makeRows(n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({ id: i, label: `Row ${i}` }))
}

const helper = legacyCreateColumnHelper<Row>()
const COLUMNS = [
  helper.accessor('id', { header: 'ID' }),
  helper.accessor('label', { header: 'Label' }),
]

describe('DataTable', () => {
  it('renders the empty state container when data is []', () => {
    const { container } = render(<DataTable<Row> columns={COLUMNS} data={[]} />)
    const empty = container.querySelector('[role="status"]')
    expect(empty).not.toBeNull()
    expect(empty?.textContent).toBeTruthy()
  })

  it('exposes a stable rowHeight of 36px', () => {
    expect(ROW_HEIGHT_PX).toBe(36)
  })

  it('renders 1000 rows and clicking row 42 calls onRowClick with row 42', () => {
    const rows = makeRows(1000)
    const onRowClick = vi.fn()

    const { container } = render(
      <DataTable<Row>
        columns={COLUMNS}
        data={rows}
        onRowClick={onRowClick}
        ariaLabel="Test table"
      />
    )

    // The non-virtualized fallback fires when clientHeight is 0
    // (jsdom). It renders every row with a stable testid.
    const row = container.querySelector('[data-testid="data-table-row-42"]') as HTMLElement | null
    expect(row).not.toBeNull()
    if (row) fireEvent.click(row)

    expect(onRowClick).toHaveBeenCalledTimes(1)
    expect(onRowClick).toHaveBeenCalledWith(rows[42])
  })

  it('renders the header row with all column labels', () => {
    const { container } = render(<DataTable<Row> columns={COLUMNS} data={makeRows(5)} />)
    // jsdom path uses ARIA div roles; production path uses <thead><th>.
    const headers =
      container.querySelectorAll('thead th').length > 0
        ? container.querySelectorAll('thead th')
        : container.querySelectorAll('[role="columnheader"]')
    expect(headers.length).toBe(COLUMNS.length)
    const headerText = Array.from(headers)
      .map((h) => h.textContent ?? '')
      .join(' ')
    expect(headerText).toContain('ID')
    expect(headerText).toContain('Label')
  })

  it('filters rows when text is typed into the filter input', () => {
    const rows = [
      { id: 1, label: 'Alpha Widget' },
      { id: 2, label: 'Beta Gizmo' },
      { id: 3, label: 'Gamma Gadget' },
    ]
    const { container, getByTestId } = render(<DataTable<Row> columns={COLUMNS} data={rows} />)

    const input = getByTestId('data-table-filter-input')
    expect(input).toBeInTheDocument()

    // Initially all 3 rows rendered
    expect(container.querySelector('[data-testid="data-table-row-0"]')).toHaveTextContent(
      'Alpha Widget'
    )
    expect(container.querySelector('[data-testid="data-table-row-1"]')).toHaveTextContent(
      'Beta Gizmo'
    )
    expect(container.querySelector('[data-testid="data-table-row-2"]')).toHaveTextContent(
      'Gamma Gadget'
    )

    // Type filter for Beta
    fireEvent.change(input, { target: { value: 'Beta' } })

    // Only 1 row matches
    expect(container.querySelector('[data-testid="data-table-row-0"]')).toHaveTextContent(
      'Beta Gizmo'
    )
    expect(container.querySelector('[data-testid="data-table-row-1"]')).toBeNull()

    // Clear filter
    fireEvent.click(getByTestId('data-table-filter-clear'))
    expect(container.querySelector('[data-testid="data-table-row-0"]')).toHaveTextContent(
      'Alpha Widget'
    )
    expect(container.querySelector('[data-testid="data-table-row-1"]')).toHaveTextContent(
      'Beta Gizmo'
    )
  })
})
