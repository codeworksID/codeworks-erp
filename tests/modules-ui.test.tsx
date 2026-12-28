/**
 * Settings › Modules (the module picker) and the modules provider.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { ModulesTab } from '../src/renderer/pages/settings/ModulesTab'
import { ModulesProvider, useModules } from '../src/renderer/state/Modules'

function fakeApi(opts: { disabled?: string[] } = {}) {
  // Remembers the saved choice like main's settings table does.
  let stored: string | null = opts.disabled ? JSON.stringify(opts.disabled) : null
  return {
    getSettings: vi.fn(async () => ({
      ok: true,
      settings: stored === null ? [] : [{ key: 'modules.disabled', value: stored, updatedAt: 0 }],
    })),
    setSetting: vi.fn(async (req: { key: string; value: string | null }) => {
      stored = req.value
      return { ok: true, changed: true }
    }),
  }
}

function Probe() {
  const m = useModules()
  return (
    <span data-testid="probe">
      {['sales', 'purchasing', 'dashboard', 'pos']
        .map((id) => `${id}:${m.isEnabled(id)}`)
        .join(' ')}
    </span>
  )
}

function mount(api: ReturnType<typeof fakeApi>) {
  ;(window as unknown as { api: unknown }).api = api
  return render(
    <LocaleProvider initialLocale="en">
      <ModulesProvider>
        <ModulesTab />
        <Probe />
      </ModulesProvider>
    </LocaleProvider>
  )
}

afterEach(() => {
  delete (window as unknown as { api?: unknown }).api
})

describe('Settings › Modules', () => {
  it('every module is on by default and every switch can be used', async () => {
    mount(fakeApi())
    const sales = (await screen.findByTestId('module-switch-sales')) as HTMLInputElement
    await waitFor(() => expect(sales.disabled).toBe(false))
    expect(sales.checked).toBe(true)
    expect((screen.getByTestId('module-switch-pos') as HTMLInputElement).disabled).toBe(false)
    expect(screen.getByTestId('probe')).toHaveTextContent(
      'sales:true purchasing:true dashboard:true pos:true'
    )
  })

  it('a saved choice is read back: a switched-off module stays off', async () => {
    mount(fakeApi({ disabled: ['sales'] }))
    await waitFor(() =>
      expect((screen.getByTestId('module-switch-sales') as HTMLInputElement).checked).toBe(false)
    )
    expect(screen.getByTestId('probe')).toHaveTextContent('sales:false purchasing:true')
  })

  it('switching a module off saves the choice and hides it', async () => {
    const api = fakeApi()
    mount(api)
    const purchasing = (await screen.findByTestId('module-switch-purchasing')) as HTMLInputElement
    await waitFor(() => expect(purchasing.disabled).toBe(false))
    fireEvent.click(purchasing)
    await waitFor(() =>
      expect(api.setSetting).toHaveBeenCalledWith({
        key: 'modules.disabled',
        value: '["purchasing"]',
      })
    )
    await waitFor(() =>
      expect(screen.getByTestId('probe')).toHaveTextContent('purchasing:false dashboard:true')
    )
  })
})
