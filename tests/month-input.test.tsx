/** MonthInput: the browser's own picker, or two lists where there is none (macOS). */
import { MonthInput } from '@renderer/components/ui/month-input'
import { LocaleProvider } from '@renderer/i18n/LocaleProvider'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

function show(value: string) {
  const onValueChange = vi.fn()
  render(
    <LocaleProvider initialLocale="en">
      <MonthInput
        value={value}
        onValueChange={onValueChange}
        aria-label="Through"
        data-testid="m"
      />
    </LocaleProvider>
  )
  return onValueChange
}

afterEach(() => vi.restoreAllMocks())

describe('MonthInput', () => {
  it('uses the month picker of the browser', () => {
    const changed = show('2026-03')
    const input = screen.getByTestId('m') as HTMLInputElement
    expect(input.type).toBe('month')
    fireEvent.change(input, { target: { value: '2026-04' } })
    expect(changed).toHaveBeenCalledWith('2026-04')
  })

  it('offers lists where the browser has no month picker', async () => {
    vi.spyOn(HTMLInputElement.prototype, 'type', 'get').mockReturnValue('text')
    const changed = show('2009-03')
    expect(screen.getByRole('combobox', { name: 'Through: Month' }).textContent).toBe('March')
    const user = userEvent.setup()
    await user.click(screen.getByTestId('m'))
    await user.click(screen.getByRole('option', { name: 'December' }))
    expect(changed).toHaveBeenLastCalledWith('2009-12')
    await user.click(screen.getByTestId('m-year'))
    await user.click(screen.getByRole('option', { name: '2010' }))
    expect(changed).toHaveBeenLastCalledWith('2010-03')
  })
})
