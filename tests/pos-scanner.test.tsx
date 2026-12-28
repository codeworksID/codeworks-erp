/**
 * The till's scanner status: reading Windows' device list, guessing the
 * scanner, and what the cashier sees as it is plugged in, pulled out and used.
 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describeDevice, parseKeyboardList } from '../src/main/pos/scanner'
import type { ErpApi } from '../src/preload'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { ScannerStatus } from '../src/renderer/pages/pos/ScannerStatus'
import { useScanner } from '../src/renderer/pages/pos/useScanner'
import type { PosDeviceInfo } from '../src/shared/ipc-modules/pos'

describe('reading the device list', () => {
  it('reads each present device once, in a fixed order', () => {
    const text = [
      '',
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\kbdhid\\Enum',
      '    Count    REG_DWORD    0x4',
      '    0    REG_SZ    HID\\VID_3151&PID_4015&MI_01&Col03\\a&1&0&0002',
      '    1    REG_SZ    HID\\VID_3151&PID_4015&MI_00\\a&2&0&0000',
      '    2    REG_SZ    HID\\Vid_05e0&Pid_1200\\7&3&0&0000',
      '    3    REG_SZ    HID\\{00001124-0000-1000-8000-00805f9b34fb}_VID&000204e8_PID&7021\\8&4&0&0000',
    ].join('\r\n')
    expect(parseKeyboardList(text)).toEqual([
      { id: '04E8:7021', connection: 'bluetooth' },
      { id: '05E0:1200', connection: 'usb' },
      { id: '3151:4015', connection: 'usb' },
    ])
  })

  it('guesses a scanner from the maker or the name', () => {
    const usb = (id: string) => ({ id, connection: 'usb' as const })
    expect(describeDevice(usb('05E0:1200'), null)).toMatchObject({
      name: 'Zebra',
      likelyScanner: true,
    })
    expect(describeDevice(usb('1234:0001'), 'USB BarCode Reader').likelyScanner).toBe(true)
    expect(describeDevice(usb('3151:4015'), 'MonsGeek Keyboard').likelyScanner).toBe(false)
    expect(describeDevice(usb('3151:4015'), null)).toMatchObject({
      name: null,
      likelyScanner: false,
    })
  })
})

const KEYBOARD: PosDeviceInfo = {
  id: '3151:4015',
  connection: 'usb',
  name: 'Office keyboard',
  likelyScanner: false,
}
const ZEBRA: PosDeviceInfo = {
  id: '05E0:1200',
  connection: 'usb',
  name: 'Zebra DS2208',
  likelyScanner: true,
}
const CHEAP: PosDeviceInfo = { ...KEYBOARD, id: '1A2C:0001', name: 'HID device' }

let plugged: PosDeviceInfo[]
let supported: boolean

function Till() {
  const search = useRef<HTMLInputElement>(null)
  return (
    <>
      <input ref={search} data-testid="search" />
      <ScannerStatus scanner={useScanner()} onClosed={() => search.current?.focus()} />
    </>
  )
}

const settle = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

async function mount() {
  render(
    <LocaleProvider initialLocale="en">
      <Till />
    </LocaleProvider>
  )
  await settle()
}

const button = () => screen.getByTestId('pos-scanner')

/** Press the keys of `code` and Enter, `gap` ms apart. */
function keys(code: string, gap: number) {
  const input = screen.getByTestId('pos-scanner-test')
  let at = 1000
  const press = (key: string) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true })
    Object.defineProperty(e, 'timeStamp', { value: at })
    fireEvent(input, e)
    at += gap
  }
  for (const c of code) press(c)
  fireEvent.change(input, { target: { value: code } })
  press('Enter')
  fireEvent.submit(input)
}

describe('scanner status on the till', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    window.localStorage.clear()
    plugged = [KEYBOARD]
    supported = true
    ;(window as Window & { api?: ErpApi }).api = {
      call: vi.fn(async () => ({ ok: true, supported, devices: plugged })),
    } as unknown as ErpApi
  })
  afterEach(() => vi.useRealTimers())

  it('finds a known scanner by itself, then shows it unplugged and back', async () => {
    plugged = [KEYBOARD, ZEBRA]
    await mount()
    expect(button().textContent).toBe('Zebra DS2208 · Connected')
    plugged = [KEYBOARD]
    await settle(3000)
    expect(button().textContent).toBe('Zebra DS2208 · Not connected')
    plugged = [KEYBOARD, ZEBRA]
    await settle(3000)
    expect(button().textContent).toBe('Zebra DS2208 · Connected')
  })

  it('never takes an ordinary keyboard for a scanner', async () => {
    await mount()
    expect(button().textContent).toBe('No scanner found')
    expect(window.localStorage.getItem('erp.pos.scanner')).toBeNull()
  })

  it('marks a newly plugged device; picking it is remembered on this computer', async () => {
    await mount()
    fireEvent.click(button())
    plugged = [KEYBOARD, CHEAP]
    await settle(3000)
    const row = screen.getByTestId('pos-scanner-device-1A2C:0001')
    expect(row.textContent).toContain('Just connected')
    expect(screen.getByTestId('pos-scanner-device-3151:4015').textContent).not.toContain('Just')
    fireEvent.click(row)
    expect(button().textContent).toBe('HID device · Connected')
    expect(JSON.parse(window.localStorage.getItem('erp.pos.scanner') ?? '')).toMatchObject({
      id: '1A2C:0001',
    })
  })

  it('tells a scan from typing', async () => {
    await mount()
    fireEvent.click(button())
    keys('8991234567890', 160)
    expect(screen.getByTestId('pos-scanner-result').textContent).toContain('as slowly as typing')
    expect(button().textContent).toBe('No scanner found')
    keys('8991234567890', 12)
    expect(screen.getByTestId('pos-scanner-result').textContent).toBe(
      'Scan received: 8991234567890'
    )
    expect(button().textContent).toBe('Scanner working')
  })

  it('puts the cursor back in the search box, so the next scan lands there', async () => {
    await mount()
    fireEvent.click(button())
    await settle()
    fireEvent.keyDown(screen.getByTestId('pos-scanner-dialog'), { key: 'Escape' })
    await settle(500)
    expect(screen.queryByTestId('pos-scanner-dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByTestId('search'))
  })

  it('offers only the test where devices cannot be listed', async () => {
    supported = false
    plugged = []
    await mount()
    expect(button().textContent).toBe('Test the scanner')
    fireEvent.click(button())
    expect(screen.queryByText('Which device is the scanner?')).toBeNull()
  })
})
