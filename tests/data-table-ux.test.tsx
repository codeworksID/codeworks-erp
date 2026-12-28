/**
 * DataTable upgrades: external filterFn, onVisibleRowsChange, numeric
 * alignment via column meta, translated strings, sort footer label,
 * loading skeleton, empty-state CTA.
 */
import { legacyCreateColumnHelper } from '@tanstack/react-table/legacy'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DataTable } from '../src/renderer/components/DataTable'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'

interface Row {
  id: number
  name: string
  total: string
  status: string
}

const ROWS: Row[] = [
  { id: 1, name: 'Alpha', total: '300', status: 'paid' },
  { id: 2, name: 'Beta', total: '100', status: 'draft' },
  { id: 3, name: 'Gamma', total: '200', status: 'paid' },
]

const helper = legacyCreateColumnHelper<Row>()
const COLUMNS = [
  helper.accessor('name', { header: 'Nama' }),
  helper.accessor('total', { header: 'Total', meta: { align: 'right' } }),
]

function mount(ui: React.ReactNode, locale: 'id' | 'en' = 'id') {
  return render(<LocaleProvider initialLocale={locale}>{ui}</LocaleProvider>)
}

describe('DataTable — upgrades', () => {
  it('applies filterFn and reports visible rows (filter + search)', () => {
    const onVisible = vi.fn()
    mount(
      <DataTable<Row>
        columns={COLUMNS}
        data={ROWS}
        filterFn={(r) => r.status === 'paid'}
        onVisibleRowsChange={onVisible}
      />
    )
    expect(screen.getByTestId('data-table-row-0')).toHaveTextContent('Alpha')
    expect(screen.getByTestId('data-table-row-1')).toHaveTextContent('Gamma')
    expect(screen.queryByTestId('data-table-row-2')).toBeNull()
    expect(onVisible).toHaveBeenLastCalledWith([ROWS[0], ROWS[2]])
    fireEvent.change(screen.getByTestId('data-table-filter-input'), { target: { value: 'gam' } })
    expect(onVisible).toHaveBeenLastCalledWith([ROWS[2]])
    expect(screen.getByTestId('data-table-footer-count')).toHaveTextContent(
      'Menampilkan 1 dari 3 baris'
    )
  })

  it('does not re-emit when the visible set is unchanged', () => {
    const onVisible = vi.fn()
    const { rerender } = mount(
      <DataTable<Row> columns={COLUMNS} data={ROWS} onVisibleRowsChange={onVisible} />
    )
    const calls = onVisible.mock.calls.length
    rerender(
      <LocaleProvider initialLocale="id">
        <DataTable<Row> columns={COLUMNS} data={ROWS} onVisibleRowsChange={onVisible} />
      </LocaleProvider>
    )
    expect(onVisible.mock.calls.length).toBe(calls)
  })

  it('right-aligns numeric columns and labels the sort footer with the header', () => {
    mount(<DataTable<Row> columns={COLUMNS} data={ROWS} />, 'en')
    const headers = document.querySelectorAll('thead th')
    expect(headers[1]).toHaveClass('text-right')
    const firstRowCells = screen.getByTestId('data-table-row-0').querySelectorAll('td')
    expect(firstRowCells[1]).toHaveClass('text-right', 'tabular-nums')
    const totalHeaderButton = headers[1]?.querySelector('button') as HTMLButtonElement
    fireEvent.click(totalHeaderButton)
    expect(screen.getByTestId('data-table-sort-info')).toHaveTextContent('Sorted by Total')
  })

  it('shows a filter-specific no-match state when filterFn hides everything', () => {
    mount(<DataTable<Row> columns={COLUMNS} data={ROWS} filterFn={() => false} />)
    expect(screen.getByText('Tidak ada data yang cocok dengan filter')).toBeInTheDocument()
  })

  it('loading skeleton is distinct from the empty state', () => {
    mount(<DataTable<Row> columns={COLUMNS} data={[]} loading />)
    expect(screen.getByTestId('data-table-loading')).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryByTestId('data-table-scroll')).toBeNull()
  })

  it('empty state with call-to-action', () => {
    const onCreate = vi.fn()
    mount(
      <DataTable<Row>
        columns={COLUMNS}
        data={[]}
        emptyState="Belum ada faktur"
        emptyAction={{ label: '+ Buat Faktur', onClick: onCreate }}
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Belum ada faktur')
    fireEvent.click(screen.getByTestId('data-table-empty-action'))
    expect(onCreate).toHaveBeenCalledTimes(1)
  })

  it('translates built-in copy (en)', () => {
    mount(<DataTable<Row> columns={COLUMNS} data={[]} />, 'en')
    expect(screen.getByRole('status')).toHaveTextContent('No data yet')
  })

  it('keyboard Enter on a row opens it', () => {
    const onRowClick = vi.fn()
    mount(<DataTable<Row> columns={COLUMNS} data={ROWS} onRowClick={onRowClick} />)
    fireEvent.keyDown(screen.getByTestId('data-table-row-1'), { key: 'Enter' })
    expect(onRowClick).toHaveBeenCalledWith(ROWS[1])
  })
})
