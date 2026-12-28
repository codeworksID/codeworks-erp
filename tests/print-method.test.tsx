/**
 * Print method setting: main resolves the stored choice (else the platform
 * default), the key is allow-listed, and Settings → Printing saves it.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolvePrintMethod } from '../src/main/ipc/reports-handler'
import { checkSettingWrite } from '../src/main/settings/allowlist'
import type { ErpApi } from '../src/preload'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { defaultPrintMethod, PrintingCard } from '../src/renderer/pages/settings/PrintingCard'

vi.mock('electron', () => ({
  app: { getPath: () => '' },
  BrowserWindow: class {},
  session: {},
  shell: {},
}))

afterEach(() => {
  Reflect.deleteProperty(window, 'api')
})

describe('print method', () => {
  it('stored choice wins; otherwise macOS → dialog, others → system PDF app', () => {
    expect(resolvePrintMethod('dialog', 'win32')).toBe('dialog')
    expect(resolvePrintMethod('system', 'darwin')).toBe('system')
    expect(resolvePrintMethod(null, 'win32')).toBe('system')
    expect(resolvePrintMethod('', 'linux')).toBe('system')
    expect(resolvePrintMethod(undefined, 'darwin')).toBe('dialog')
    expect(resolvePrintMethod('bogus', 'darwin')).toBe('dialog')
    expect(defaultPrintMethod('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')).toBe('dialog')
    expect(defaultPrintMethod('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('system')
  })

  it('the setting key is allow-listed with two values', () => {
    expect(checkSettingWrite('print.method', 'system', 'user')).toEqual({ ok: true })
    expect(checkSettingWrite('print.method', 'dialog', 'admin')).toEqual({ ok: true })
    expect(checkSettingWrite('print.method', 'printer-1', 'admin')).toMatchObject({
      ok: false,
      reason: 'INVALID_VALUE',
    })
  })

  it('Settings → Printing shows the stored choice and saves a new one', async () => {
    const setSetting = vi.fn(async () => ({ ok: true as const, changed: true }))
    ;(window as Window & { api?: ErpApi }).api = {
      getSettings: vi.fn(async () => ({
        ok: true as const,
        settings: [{ key: 'print.method', value: 'system', updatedAt: 0 }],
      })),
      setSetting,
    } as unknown as ErpApi
    render(
      <LocaleProvider initialLocale="en">
        <PrintingCard />
      </LocaleProvider>
    )
    await waitFor(() => expect(screen.getByTestId('print-method-system')).toBeChecked())
    fireEvent.click(screen.getByTestId('print-method-dialog'))
    await waitFor(() => expect(screen.getByTestId('print-method-dialog')).toBeChecked())
    expect(setSetting).toHaveBeenCalledWith({ key: 'print.method', value: 'dialog' })
    expect(screen.getByText('Open in my PDF app')).toBeInTheDocument()
  })
})
