/**
 * Shared UI primitives: Combobox, MoneyInput, StatusBadge, Field + cells,
 * DateRangePicker, FilterChips, ConfirmDialog.
 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
  deriveDisplayStatus,
  StatusBadge,
  statusLabel,
} from '../src/renderer/components/StatusBadge'
import {
  Combobox,
  type ComboboxOption,
  filterOptions,
} from '../src/renderer/components/ui/combobox'
import { ConfirmDialog } from '../src/renderer/components/ui/confirm-dialog'
import {
  computeDatePreset,
  type DateRange,
  DateRangePicker,
} from '../src/renderer/components/ui/date-range-picker'
import { FilterChips } from '../src/renderer/components/ui/filter-chips'
import { MoneyInput } from '../src/renderer/components/ui/money-input'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { DateCell, Field, MoneyCell, QtyCell } from '../src/renderer/pages/shared/Field'

function withLocale(ui: React.ReactNode, locale: 'id' | 'en' = 'id') {
  return render(<LocaleProvider initialLocale={locale}>{ui}</LocaleProvider>)
}

const MANY: ComboboxOption[] = Array.from({ length: 1500 }, (_, i) => ({
  value: `c${i}`,
  label: `Customer ${i}`,
  description: `CUST-${String(i).padStart(4, '0')}`,
}))

function ControlledCombobox(props: {
  options?: ComboboxOption[]
  onCreateNew?: (q: string) => void
  onPick?: (v: string) => void
}) {
  const [value, setValue] = useState('')
  return (
    <Combobox
      options={props.options ?? MANY}
      value={value}
      onChange={(v) => {
        setValue(v)
        props.onPick?.(v)
      }}
      placeholder="Pilih pelanggan"
      {...(props.onCreateNew ? { onCreateNew: props.onCreateNew } : {})}
    />
  )
}

describe('Combobox', () => {
  it('filterOptions matches label, description and value, diacritic-insensitive', () => {
    const opts = [
      { value: 'a', label: 'Café Jaya', description: 'CUST-0001' },
      { value: 'b', label: 'Toko Makmur' },
    ]
    expect(filterOptions(opts, 'cafe').map((o) => o.value)).toEqual(['a'])
    expect(filterOptions(opts, '0001').map((o) => o.value)).toEqual(['a'])
    expect(filterOptions(opts, 'toko mak').map((o) => o.value)).toEqual(['b'])
    expect(filterOptions(opts, '')).toHaveLength(2)
  })

  it('caps rendered rows for 1000+ options and filters by typing', async () => {
    const user = userEvent.setup()
    withLocale(<ControlledCombobox />)
    await user.click(screen.getByTestId('combobox'))
    expect(screen.getAllByRole('option')).toHaveLength(100)
    expect(screen.getByTestId('combobox-truncated')).toHaveTextContent('100 dari 1500')
    await user.type(screen.getByTestId('combobox-search'), 'Customer 1499')
    const opts = screen.getAllByRole('option')
    expect(opts).toHaveLength(1)
    expect(opts[0]).toHaveTextContent('CUST-1499')
  })

  it('keyboard: ArrowDown + Enter selects; trigger shows the label', async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    withLocale(<ControlledCombobox onPick={onPick} />)
    await user.click(screen.getByTestId('combobox'))
    const search = screen.getByTestId('combobox-search')
    await user.type(search, 'Customer 1')
    await user.keyboard('{ArrowDown}{Enter}')
    // matches: "Customer 1", "Customer 10", ... → second match is c10
    expect(onPick).toHaveBeenCalledWith('c10')
    expect(screen.getByTestId('combobox')).toHaveTextContent('Customer 10')
  })

  it('clicking an option selects it; empty text shows when nothing matches', async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    withLocale(<ControlledCombobox options={MANY.slice(0, 3)} onPick={onPick} />)
    await user.click(screen.getByTestId('combobox'))
    await user.type(screen.getByTestId('combobox-search'), 'zzz')
    expect(screen.getByText('Tidak ada hasil')).toBeInTheDocument()
    await user.clear(screen.getByTestId('combobox-search'))
    await user.click(screen.getByTestId('combobox-option-c2'))
    expect(onPick).toHaveBeenCalledWith('c2')
  })

  it('onCreateNew renders "+ Tambah baru" and receives the query', async () => {
    const user = userEvent.setup()
    const onCreate = vi.fn()
    withLocale(<ControlledCombobox options={MANY.slice(0, 3)} onCreateNew={onCreate} />)
    await user.click(screen.getByTestId('combobox'))
    await user.type(screen.getByTestId('combobox-search'), 'PT Baru')
    const create = screen.getByTestId('combobox-create')
    expect(create).toHaveTextContent('+ Tambah baru')
    await user.click(create)
    expect(onCreate).toHaveBeenCalledWith('PT Baru')
  })
})

function ControlledMoney({ onValue }: { onValue: (v: string) => void }) {
  const [v, setV] = useState('1500000.0000')
  return (
    <MoneyInput
      value={v}
      onChange={(next) => {
        setV(next)
        onValue(next)
      }}
      currency="IDR"
      data-testid="money"
    />
  )
}

describe('MoneyInput', () => {
  function Cost(props: { start: string; currency?: string; onValue: (v: string) => void }) {
    const [v, setV] = useState(props.start)
    return (
      <MoneyInput
        value={v}
        onChange={(next) => {
          setV(next)
          props.onValue(next)
        }}
        currency={props.currency}
        data-testid="cost"
      />
    )
  }

  it('reads 15.000 as fifteen thousand in rupiah, whatever the language', async () => {
    // "base" is the company's currency: IDR until a region says otherwise.
    for (const [locale, currency, want] of [
      ['en', 'IDR', '15000'],
      ['en', 'base', '15000'],
      ['id', 'base', '15000'],
      ['en', 'USD', '15'],
    ] as const) {
      const onValue = vi.fn()
      const { unmount } = withLocale(
        <Cost start="" currency={currency} onValue={onValue} />,
        locale
      )
      await userEvent.type(screen.getByTestId('cost'), '15.000')
      await userEvent.tab()
      expect(onValue, `${locale} ${currency}`).toHaveBeenLastCalledWith(want)
      unmount()
    }
  })

  it('reads a narrow column in its currency without showing the prefix', async () => {
    const onValue = vi.fn()
    withLocale(
      <MoneyInput value="" onChange={onValue} currency="IDR" hideCurrency data-testid="m" />,
      'en'
    )
    expect(screen.queryByText('Rp')).toBeNull()
    await userEvent.type(screen.getByTestId('m'), '15.000')
    expect(onValue).toHaveBeenLastCalledWith('15000')
  })

  it('leaves a stored value with decimals alone and still lets one be typed', async () => {
    const onValue = vi.fn()
    const { unmount } = withLocale(<Cost start="234.567" currency="base" onValue={onValue} />, 'en')
    await userEvent.click(screen.getByTestId('cost'))
    await userEvent.tab()
    expect(onValue).not.toHaveBeenCalled()
    expect(screen.getByTestId('cost')).toHaveValue('234.567')
    unmount()
    withLocale(<Cost start="" currency="base" onValue={onValue} />, 'id')
    await userEvent.type(screen.getByTestId('cost'), '234,567')
    await userEvent.tab()
    expect(onValue).toHaveBeenLastCalledWith('234.567')
  })

  it('formats on blur, raw while focused, emits canonical strings', async () => {
    const user = userEvent.setup()
    const onValue = vi.fn()
    withLocale(<ControlledMoney onValue={onValue} />)
    const input = screen.getByTestId('money') as HTMLInputElement
    expect(input.value).toBe('1.500.000')
    await user.click(input)
    expect(input.value).toBe('1500000')
    await user.clear(input)
    await user.type(input, '2.750.000,50')
    expect(onValue).toHaveBeenLastCalledWith('2750000.5')
    await user.tab()
    expect(input.value).toBe('2.750.000,5')
  })

  it('accepts en-style input and reverts invalid text on blur', async () => {
    const user = userEvent.setup()
    const onValue = vi.fn()
    withLocale(<ControlledMoney onValue={onValue} />)
    const input = screen.getByTestId('money') as HTMLInputElement
    await user.click(input)
    await user.clear(input)
    await user.type(input, '1,234,567.25')
    expect(onValue).toHaveBeenLastCalledWith('1234567.25')
    await user.clear(input)
    expect(onValue).toHaveBeenLastCalledWith('')
    await user.type(input, 'abc')
    await user.tab()
    expect(input.value).toBe('')
  })

  it('focusing selects the amount so typing replaces it (UAT-06)', async () => {
    const user = userEvent.setup()
    const onValue = vi.fn()
    withLocale(<ControlledMoney onValue={onValue} />)
    const input = screen.getByTestId('money') as HTMLInputElement
    // A plain focus: the raw-text swap must not leave the caret at the end.
    act(() => input.focus())
    expect(input.value).toBe('1500000')
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length])
    await user.keyboard('750000')
    expect(input.value).toBe('750000')
    expect(onValue).toHaveBeenLastCalledWith('750000')
  })

  it('rejects negatives unless allowed', () => {
    const onChange = vi.fn()
    withLocale(<MoneyInput value="" onChange={onChange} data-testid="m" />)
    const input = screen.getByTestId('m')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '-5' } })
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('StatusBadge', () => {
  const now = new Date(2026, 9, 12)

  it('derives partial / paid / overdue from posted docs', () => {
    expect(deriveDisplayStatus({ status: 'posted', amountPaid: '100.0000', total: '500' })).toBe(
      'partial'
    )
    expect(deriveDisplayStatus({ status: 'posted', amountPaid: '500', total: '500.0000' })).toBe(
      'paid'
    )
    expect(
      deriveDisplayStatus({ status: 'posted', amountPaid: '0', dueDate: '2026-10-11', now })
    ).toBe('overdue')
    expect(
      deriveDisplayStatus({ status: 'posted', amountPaid: '0', dueDate: '2026-10-12', now })
    ).toBe('posted')
    expect(deriveDisplayStatus({ status: 'draft', amountPaid: '5', dueDate: '2020-01-01' })).toBe(
      'draft'
    )
  })

  it('renders translated labels with a data-status hook', () => {
    withLocale(
      <>
        <StatusBadge status="posted" amountPaid="10" total="100" />
        <StatusBadge status="posted" amountPaid="0" dueDate="2026-10-01" now={now} />
        <StatusBadge status="paid" />
        <StatusBadge status="mystery" />
      </>
    )
    const badges = screen.getAllByTestId('status-badge')
    expect(badges.map((b) => b.getAttribute('data-status'))).toEqual([
      'partial',
      'overdue',
      'paid',
      'mystery',
    ])
    expect(badges[0]).toHaveTextContent('Sebagian Dibayar')
    expect(badges[1]).toHaveTextContent('Jatuh Tempo')
    expect(badges[2]).toHaveTextContent('Lunas')
    expect(badges[3]).toHaveTextContent('mystery')
  })

  it('statusLabel works with any t()', () => {
    const t = (k: string) => `T:${k}`
    expect(statusLabel('void', t)).toBe('T:status.void')
    expect(statusLabel('toString', t)).toBe('toString')
  })

  it('english labels', () => {
    withLocale(<StatusBadge status="invoiced" />, 'en')
    expect(screen.getByTestId('status-badge')).toHaveTextContent('Invoiced')
  })
})

describe('Field + cells', () => {
  it('links label → control, marks required, wires the error message', () => {
    withLocale(
      <Field label="Nama" required error="Nama wajib diisi">
        <input data-testid="ctl" />
      </Field>
    )
    const ctl = screen.getByTestId('ctl')
    expect(screen.getByLabelText(/Nama/)).toBe(ctl)
    expect(ctl).toHaveAttribute('aria-invalid', 'true')
    expect(ctl).toHaveAttribute('aria-required', 'true')
    const describedBy = ctl.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy ?? '')).toHaveTextContent('Nama wajib diisi')
    expect(screen.getByRole('alert')).toHaveTextContent('Nama wajib diisi')
  })

  it('render-prop children receive the control props; child props win', () => {
    withLocale(
      <>
        <Field label="Kode">{(p) => <input data-testid="rp" {...p} />}</Field>
        <Field label="Email">
          <input data-testid="own" id="my-id" />
        </Field>
      </>
    )
    expect(screen.getByLabelText('Kode')).toBe(screen.getByTestId('rp'))
    expect(screen.getByTestId('own').id).toBe('my-id')
    expect(screen.getByLabelText('Email')).toBe(screen.getByTestId('own'))
  })

  it('MoneyCell / QtyCell / DateCell format with the locale', () => {
    withLocale(
      <>
        <MoneyCell value="1500000.0000" />
        <QtyCell value="1.5000" unit="pcs" />
        <DateCell value={Math.floor(new Date(2026, 9, 12).getTime() / 1000)} />
        <DateCell value={null} />
      </>
    )
    expect(screen.getByTestId('money-cell')).toHaveTextContent('Rp 1.500.000')
    expect(screen.getByTestId('money-cell')).toHaveClass('text-right', 'tabular-nums')
    expect(screen.getByTestId('qty-cell')).toHaveTextContent('1,5 pcs')
    const dates = screen.getAllByTestId('date-cell')
    expect(dates[0]).toHaveTextContent('12 Okt 2026')
    expect(dates[1]).toHaveTextContent('–')
  })
})

describe('DateRangePicker', () => {
  const now = new Date(2026, 9, 12)

  it('computes presets in local dates', () => {
    expect(computeDatePreset('today', now)).toEqual({ from: '2026-10-12', to: '2026-10-12' })
    expect(computeDatePreset('last7', now)).toEqual({ from: '2026-10-06', to: '2026-10-12' })
    expect(computeDatePreset('thisMonth', now)).toEqual({ from: '2026-10-01', to: '2026-10-31' })
    expect(computeDatePreset('lastMonth', now)).toEqual({ from: '2026-09-01', to: '2026-09-30' })
    expect(computeDatePreset('thisYear', now)).toEqual({ from: '2026-01-01', to: '2026-12-31' })
    expect(computeDatePreset('lastMonth', new Date(2026, 0, 15))).toEqual({
      from: '2025-12-01',
      to: '2025-12-31',
    })
  })

  it('preset buttons + inputs emit ranges; active preset is pressed', () => {
    const onChange = vi.fn()
    const value: DateRange = { from: '2026-10-01', to: '2026-10-31' }
    withLocale(<DateRangePicker value={value} onChange={onChange} now={now} />)
    expect(screen.getByTestId('date-range-preset-thisMonth')).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(screen.getByTestId('date-range-preset-today')).toHaveTextContent('Hari ini')
    fireEvent.click(screen.getByTestId('date-range-preset-lastMonth'))
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-09-01', to: '2026-09-30' })
    fireEvent.change(screen.getByTestId('date-range-from'), { target: { value: '2026-10-05' } })
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-10-05', to: '2026-10-31' })
  })

  it('compact: one dropdown names the period instead of a row of buttons', () => {
    const picker = (value: DateRange) => (
      <LocaleProvider initialLocale="en">
        <DateRangePicker compact value={value} onChange={() => {}} now={now} />
      </LocaleProvider>
    )
    const { rerender } = render(picker({ from: '', to: '' }))
    const period = screen.getByTestId('date-range-presets')
    expect(period).toHaveTextContent('Any date')
    expect(screen.queryByTestId('date-range-preset-today')).toBeNull()
    rerender(picker({ from: '2026-10-01', to: '2026-10-31' }))
    expect(period).toHaveTextContent('This month')
    rerender(picker({ from: '2026-10-05', to: '' }))
    expect(period).toHaveTextContent('Custom dates')
  })
})

describe('FilterChips', () => {
  it('toggles values and "Semua" clears', () => {
    const onChange = vi.fn()
    const { rerender } = withLocale(
      <FilterChips
        options={[
          { value: 'draft', label: 'Draf', count: 2 },
          { value: 'paid', label: 'Lunas' },
        ]}
        value={[]}
        onChange={onChange}
      />
    )
    expect(screen.getByTestId('filter-chips-all')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByTestId('filter-chips-draft'))
    expect(onChange).toHaveBeenLastCalledWith(['draft'])
    rerender(
      <LocaleProvider initialLocale="id">
        <FilterChips
          options={[
            { value: 'draft', label: 'Draf' },
            { value: 'paid', label: 'Lunas' },
          ]}
          value={['draft']}
          onChange={onChange}
        />
      </LocaleProvider>
    )
    fireEvent.click(screen.getByTestId('filter-chips-paid'))
    expect(onChange).toHaveBeenLastCalledWith(['draft', 'paid'])
    fireEvent.click(screen.getByTestId('filter-chips-draft'))
    expect(onChange).toHaveBeenLastCalledWith([])
    fireEvent.click(screen.getByTestId('filter-chips-all'))
    expect(onChange).toHaveBeenLastCalledWith([])
  })
})

describe('ConfirmDialog', () => {
  it('confirm awaits the async handler; cancel closes', async () => {
    let resolve: () => void = () => {}
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolve = r
        })
    )
    const onOpenChange = vi.fn()
    withLocale(
      <ConfirmDialog open title="Hapus?" onOpenChange={onOpenChange} onConfirm={onConfirm} />
    )
    const confirm = screen.getByTestId('confirm-dialog-confirm')
    expect(confirm).toHaveTextContent('Konfirmasi')
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(confirm).toBeDisabled()
    await act(async () => resolve())
    expect(confirm).not.toBeDisabled()
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
