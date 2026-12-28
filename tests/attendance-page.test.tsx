/**
 * AttendancePage: a linked user can clock in, an unlinked one gets a
 * notice, a punch file is previewed and imported, and corrections keep
 * the stored seconds and roll a night shift over to the next day.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { AttendancePage } from '../src/renderer/pages/hr/AttendancePage'
import { timesOf } from '../src/renderer/pages/hr/RecordDialog'
import type { AttendanceRecord } from '../src/shared/ipc-modules/hr'
import { zonedClock } from '../src/shared/zoned-time'

type W = { api?: Record<string, unknown> }
const EMPLOYEE = { id: 'e1', code: 'EMP-1', name: 'Budi', position: null }

function setApi(answers: Record<string, unknown>) {
  const call = vi.fn(async (channel: string, _request: unknown) => {
    if (channel in answers) return answers[channel]
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = { call }
  return call
}

function mount() {
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <AttendancePage />
      </ToastRoot>
    </LocaleProvider>
  )
}

afterEach(() => {
  delete (window as unknown as W).api
})

describe('AttendancePage', () => {
  it('clocks a linked user in', async () => {
    const call = setApi({
      'hr:me': { ok: true, employee: EMPLOYEE },
      'attendance:list': { ok: true, records: [] },
      'attendance:clockIn': { ok: true, record: {} },
    })
    mount()
    fireEvent.click(await screen.findByTestId('hr-clock-in'))
    await waitFor(() => expect(call).toHaveBeenCalledWith('attendance:clockIn', {}))
  })

  it('tells an unlinked user to ask an administrator', async () => {
    setApi({ 'hr:me': { ok: true, employee: null } })
    mount()
    expect(await screen.findByTestId('hr-not-linked')).toHaveTextContent('not linked')
    expect(screen.queryByTestId('hr-clock-in')).toBeNull()
  })

  it('previews a punch file, imports it and lists what was skipped', async () => {
    const call = setApi({
      'hr:me': { ok: true, employee: null },
      'attendance:importPunches': {
        ok: true,
        created: 1,
        updated: 0,
        unchanged: 0,
        skippedCount: 1,
        skipped: [{ row: 2, code: 'invalid_row', reason: 'time' }],
      },
    })
    mount()
    const user = userEvent.setup()
    await user.click(screen.getByTestId('hr-tab-import'))
    const text = 'employee_code,date,time\nEMP-1,2027-01-04,08:01\nEMP-1,2027-01-04,99:99'
    const file = new File([text], 'punches.csv', { type: 'text/csv' })
    file.text = async () => text
    fireEvent.change(await screen.findByTestId('hr-import-file'), { target: { files: [file] } })
    await user.click(await screen.findByTestId('hr-import-run'))
    expect(await screen.findByTestId('hr-import-result')).toHaveTextContent(
      'Row 2: the time must look like 08:01'
    )
    expect(call).toHaveBeenCalledWith('attendance:importPunches', {
      rows: [
        { employeeCode: 'EMP-1', date: '2027-01-04', time: '08:01' },
        { employeeCode: 'EMP-1', date: '2027-01-04', time: '99:99' },
      ],
    })
  })
})

describe('timesOf', () => {
  const clock = zonedClock('Asia/Jakarta')
  const at = (iso: string) => Date.parse(iso) / 1000

  it('reads the times in the company time zone', () => {
    expect(timesOf(clock, null, '2027-01-04', '08:00', '17:00')).toEqual({
      clockInUtc: at('2027-01-04T01:00:00Z'),
      clockOutUtc: at('2027-01-04T10:00:00Z'),
    })
    expect(timesOf(clock, null, '2027-01-04', '08:00', '').clockOutUtc).toBeNull()
  })

  it('puts a clock-out before the clock-in on the next day', () => {
    expect(timesOf(clock, null, '2027-01-31', '22:00', '06:00').clockOutUtc).toBe(
      at('2027-01-31T23:00:00Z')
    )
  })

  it('keeps the seconds of a time that was not edited', () => {
    const record = {
      clockInUtc: at('2027-01-04T01:00:37Z'),
      clockOutUtc: at('2027-01-04T10:00:12Z'),
    } as AttendanceRecord
    expect(timesOf(clock, record, '2027-01-04', '08:00', '18:00')).toEqual({
      clockInUtc: record.clockInUtc,
      clockOutUtc: at('2027-01-04T11:00:00Z'),
    })
  })
})
