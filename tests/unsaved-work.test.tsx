/**
 * Unsaved work is asked about once, and before anything changes: switching
 * company, signing out, closing the window and reopening a saved dialog.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CompanySwitcher } from '../src/renderer/components/CompanySwitcher'
import { ConfirmHost } from '../src/renderer/components/ui/confirm-host'
import { Dialog, DialogContent, DialogTitle } from '../src/renderer/components/ui/dialog'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { AppShell } from '../src/renderer/layouts/AppShell'
import { StockDialog } from '../src/renderer/pages/inventory/StockDialog'
import { CompaniesTab } from '../src/renderer/pages/settings/CompaniesTab'
import { RouteProvider, useUnsavedChangesGuard } from '../src/renderer/router'
import { installTauriApi } from '../src/renderer/src/tauri-api'
import { CompaniesProvider } from '../src/renderer/state/Companies'
import { askToLeave, letNextUnloadThrough } from '../src/renderer/state/unsaved'
import type { ErpApi } from '../src/shared/erp-api'

const closeHandlers = vi.hoisted(
  () => [] as ((e: { preventDefault: () => void }) => Promise<void>)[]
)
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async (handler: (typeof closeHandlers)[number]) => {
      closeHandlers.push(handler)
    },
  }),
}))

const ALPHA = {
  id: 1,
  name: 'Alpha',
  role: 'admin',
  isCurrent: true,
  country: 'ID',
  baseCurrency: 'IDR',
  available: true,
}
const BETA = { ...ALPHA, id: 2, name: 'Beta', isCurrent: false }

function DirtyForm() {
  useUnsavedChangesGuard(true)
  return null
}

function mount(node: ReactNode) {
  return render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        {node}
        <ConfirmHost />
      </ToastRoot>
    </LocaleProvider>
  )
}

function useApi(answers: Record<string, unknown>) {
  const call = vi.fn(async (channel: string, _request?: unknown) => answers[channel])
  const empty = vi.fn(async () => ({ ok: true, rows: [], settings: [] }))
  ;(window as unknown as { api: unknown }).api = new Proxy({} as Record<string, unknown>, {
    get: (_t, prop) => (prop === 'then' ? undefined : prop === 'call' ? call : empty),
  }) as unknown as ErpApi
  return call
}

/** True when a form or dialog still wants to be asked. */
function unloadBlocked(): boolean {
  const e = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(e)
  return e.defaultPrevented
}

beforeEach(() => {
  window.localStorage.clear()
  letNextUnloadThrough(false)
  window.location.hash = '#/sales'
})

describe('switching company', () => {
  const answers = {
    'companies:list': { ok: true, companies: [ALPHA, BETA] },
    'companies:switch': { ok: true, company: BETA },
  }
  const channels = (call: ReturnType<typeof useApi>) => call.mock.calls.map(([c]) => c)

  it('asks before the switch: staying changes nothing, leaving cannot be stopped', async () => {
    const call = useApi(answers)
    let blockedAtReload: boolean | null = null
    const reload = vi.fn(() => {
      blockedAtReload = unloadBlocked()
    })
    mount(
      <RouteProvider>
        <CompaniesProvider>
          <DirtyForm />
          <CompanySwitcher reload={reload} />
        </CompaniesProvider>
      </RouteProvider>
    )
    await userEvent.click(await screen.findByTestId('company-switcher'))
    await userEvent.click(screen.getByTestId('company-switcher-item-2'))
    await userEvent.click(await screen.findByTestId('confirm-action-cancel'))
    expect(channels(call)).not.toContain('companies:switch')
    expect(reload).not.toHaveBeenCalled()
    expect(window.location.hash).toBe('#/sales')
    expect(screen.queryByText(/Couldn't/)).toBeNull()

    await waitFor(() => expect(screen.getByTestId('company-switcher')).toBeEnabled())
    await userEvent.click(screen.getByTestId('company-switcher'))
    await userEvent.click(screen.getByTestId('company-switcher-item-2'))
    expect(channels(call)).not.toContain('companies:switch')
    await userEvent.click(await screen.findByTestId('confirm-action-confirm'))
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    expect(channels(call)).toContain('companies:switch')
    expect(blockedAtReload).toBe(false)
  })

  it('a refused switch keeps the form guarded', async () => {
    useApi({ ...answers, 'companies:switch': { ok: false, code: 'COMPANY_NOT_FOUND' } })
    mount(
      <CompaniesProvider>
        <DirtyForm />
        <CompaniesTab />
      </CompaniesProvider>
    )
    await userEvent.click(await screen.findByTestId('company-open-2'))
    await userEvent.click(await screen.findByTestId('confirm-action-confirm'))
    expect(await screen.findByText(/no longer have access/i)).toBeInTheDocument()
    expect(unloadBlocked()).toBe(true)
  })
})

function SavedDialog() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent data-testid="form" aria-describedby={undefined}>
          <DialogTitle>Form</DialogTitle>
          <input aria-label="name" />
          <button type="button" onClick={() => setOpen(false)}>
            save
          </button>
        </DialogContent>
      </Dialog>
    </>
  )
}

describe('dialogs', () => {
  it('forget what was typed once saved, and take part in closing while it is not', async () => {
    mount(<SavedDialog />)
    await userEvent.click(screen.getByText('open'))
    expect(unloadBlocked()).toBe(false)
    await userEvent.type(screen.getByLabelText('name'), 'x')
    expect(unloadBlocked()).toBe(true)
    await userEvent.click(screen.getByText('save'))
    expect(unloadBlocked()).toBe(false)

    await userEvent.click(screen.getByText('open'))
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByTestId('confirm-action')).toBeNull()
    expect(screen.queryByTestId('form')).toBeNull()
  })

  it('still ask on Escape after typing', async () => {
    mount(<SavedDialog />)
    await userEvent.click(screen.getByText('open'))
    await userEvent.type(screen.getByLabelText('name'), 'x')
    await userEvent.keyboard('{Escape}')
    expect(await screen.findByTestId('confirm-action')).toBeInTheDocument()
    expect(screen.getByTestId('form')).toBeInTheDocument()
  })

  it('a stock window that stays open has nothing unsaved after receiving', async () => {
    const level = { itemId: 'i1', warehouseId: 'w1', qty: '5.0000', avgCost: '10.0000' }
    ;(window as unknown as { api: unknown }).api = {
      getStockLevel: async () => ({ ok: true, level }),
      listStockMovements: async () => ({ ok: true, movements: [] }),
      receiveStock: async () => ({ ok: true, level }),
    }
    const item = { id: 'i1', sku: 'A', name: 'Item', uom: 'pcs', defaultCost: '10.0000' }
    const warehouse = { id: 'w1', code: 'W', name: 'Main', isDefault: true, isSystem: false }
    const onOpenChange = vi.fn()
    mount(
      <StockDialog
        open
        item={item as never}
        warehouses={[warehouse] as never}
        defaultWarehouseId="w1"
        onOpenChange={onOpenChange}
      />
    )
    await userEvent.type(await screen.findByTestId('inventory-receive-qty'), '5')
    expect(unloadBlocked()).toBe(true)
    await userEvent.click(screen.getByTestId('inventory-receive-submit'))
    await waitFor(() => expect(unloadBlocked()).toBe(false))
    // The first Escape closes the message about the receipt.
    await userEvent.keyboard('{Escape}{Escape}')
    expect(screen.queryByTestId('confirm-action')).toBeNull()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('askToLeave', () => {
  it('lets a clean app go, and asks only one question at a time', async () => {
    const { unmount } = mount(null)
    await expect(askToLeave()).resolves.toBe(true)
    unmount()
    mount(<DirtyForm />)
    let first: Promise<boolean> | undefined
    act(() => {
      first = askToLeave()
    })
    await expect(askToLeave()).resolves.toBe(false)
    expect(screen.getAllByTestId('confirm-action')).toHaveLength(1)
    fireEvent.click(screen.getByTestId('confirm-action-confirm'))
    await expect(first).resolves.toBe(true)
  })
})

describe('closing the window', () => {
  it('stays open for a half-typed dialog unless it is discarded', async () => {
    const w = window as unknown as Record<string, unknown>
    delete w.api
    w.__TAURI_INTERNALS__ = {}
    installTauriApi()
    delete w.__TAURI_INTERNALS__
    const close = closeHandlers.at(-1)
    mount(<SavedDialog />)
    await userEvent.click(screen.getByText('open'))
    await userEvent.type(screen.getByLabelText('name'), 'x')
    for (const [answer, stays] of [
      ['cancel', 1],
      ['confirm', 0],
    ] as const) {
      const preventDefault = vi.fn()
      let done: Promise<void> | undefined
      act(() => {
        done = close?.({ preventDefault })
      })
      await userEvent.click(await screen.findByTestId(`confirm-action-${answer}`))
      await done
      expect(preventDefault).toHaveBeenCalledTimes(stays)
    }
  })
})

describe('signing out', () => {
  it('asks when a form has unsaved changes', async () => {
    useApi({})
    const onLogout = vi.fn()
    mount(
      <>
        <DirtyForm />
        <AppShell user={{ username: 'admin', role: 'admin' }} onLogout={onLogout} />
      </>
    )
    await userEvent.click(screen.getByTestId('user-menu-trigger'))
    await userEvent.click(await screen.findByTestId('user-menu-logout'))
    await userEvent.click(await screen.findByTestId('confirm-action-cancel'))
    expect(onLogout).not.toHaveBeenCalled()
    await userEvent.click(screen.getByTestId('user-menu-trigger'))
    await userEvent.click(await screen.findByTestId('user-menu-logout'))
    await userEvent.click(await screen.findByTestId('confirm-action-confirm'))
    await waitFor(() => expect(onLogout).toHaveBeenCalledTimes(1))
  })
})
