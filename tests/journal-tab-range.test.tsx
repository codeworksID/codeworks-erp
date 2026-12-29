/**
 * Journal tab with only the newest entries loaded: a date range fetches what
 * it needs, once, and a failure stays visible.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { JournalTab } from '../src/renderer/pages/accounting/JournalTab'
import type { JournalEntry } from '../src/shared/ipc'

const at = (month: number, day: number) =>
  Math.floor(new Date(2027, month - 1, day).getTime() / 1000)
const entry = (id: string, tsUtc: number): JournalEntry =>
  ({ id, tsUtc, memo: id, refType: null, refId: null, createdAt: 1, lines: [] }) as never

function show(onLoadOlder: (from: number | null) => Promise<void>) {
  render(
    <LocaleProvider initialLocale="en">
      <JournalTab
        entries={[entry('new', at(6, 30)), entry('old', at(6, 1))]}
        accounts={[]}
        loading={false}
        hasOlder
        onLoadOlder={onLoadOlder}
        onNew={vi.fn()}
        onEdit={vi.fn()}
      />
    </LocaleProvider>
  )
}
const pick = (which: number, value: string) => {
  const input = document.querySelectorAll('input[type="date"]')[which]
  if (!input) throw new Error('no date field')
  fireEvent.change(input, { target: { value } })
}

describe('journal date range', () => {
  it('fetches nothing for days that are loaded', async () => {
    const load = vi.fn(async () => {})
    show(load)
    pick(0, '2027-06-02')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(load).not.toHaveBeenCalled()
    expect(screen.queryByTestId('accounting-journal-older')).toBeNull()
  })

  it('asks once for older days, the oldest loaded day included, and keeps saying so', async () => {
    const load = vi.fn(async () => {})
    show(load)
    pick(0, '2027-06-01')
    await waitFor(() => expect(load).toHaveBeenCalledWith(at(6, 1)))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(load).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('accounting-journal-older')).toBeInTheDocument()
  })

  it('an end date alone needs everything', async () => {
    const load = vi.fn(async () => {})
    show(load)
    pick(1, '2027-06-15')
    await waitFor(() => expect(load).toHaveBeenCalledWith(null))
  })
})
