/**
 * LotsTab (stock tracking plan TODO 10): the lots table renders every lot
 * with its expiry badge, and a failing `lots:list` shows the error state
 * instead of crashing the tab.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { LotsTab } from '../src/renderer/pages/inventory/LotsTab'
import type { LotRow } from '../src/shared/ipc-modules/stock'

type W = { api?: Record<string, unknown> }

const WAREHOUSES = [
  { id: 'w1', code: 'MAIN', name: 'Gudang Utama', isDefault: true, isSystem: true },
  { id: 'w2', code: 'GDG2', name: 'Gudang Dua', isDefault: false, isSystem: false },
]

const LOTS: LotRow[] = [
  {
    id: 'lot-old',
    itemId: 'i1',
    sku: 'BRG-1',
    itemName: 'Bearing 6204',
    lotNo: 'LOT-0001',
    expiryDate: '2026-01-15',
    mfgDate: '2025-01-15',
    qty: '12.0000',
    status: 'expired',
  },
  {
    id: 'lot-new',
    itemId: 'i2',
    sku: 'BRG-2',
    itemName: 'Belt V-13',
    lotNo: 'LOT-0002',
    expiryDate: '2027-06-30',
    mfgDate: null,
    qty: '4.0000',
    status: 'ok',
  },
]

/** `window.api` with `call` answering `lots:*` from the given result. */
function setApi(callResult: unknown) {
  const call = vi.fn(async (channel: string) => {
    if (channel === 'lots:list') return callResult
    if (channel === 'lots:trace')
      return { ok: false as const, code: 'NOT_FOUND', message: 'lot_not_found' }
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = {
    call,
    listWarehouses: vi.fn(async () => ({ ok: true, warehouses: WAREHOUSES })),
    getDefaultWarehouse: vi.fn(async () => ({ ok: true, warehouse: WAREHOUSES[0] })),
  }
  return call
}

function mount() {
  return render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <LotsTab warehouses={WAREHOUSES} />
      </ToastRoot>
    </LocaleProvider>
  )
}

/** `window.api` whose `lots:list` calls stay pending until resolved by the test. */
function setDeferredListApi() {
  const pending: Array<{ query: unknown; resolve: (value: unknown) => void }> = []
  const call = vi.fn(async (channel: string, request: unknown) => {
    if (channel === 'lots:list') {
      return new Promise((resolve) => {
        pending.push({ query: request, resolve })
      })
    }
    if (channel === 'lots:trace')
      return { ok: false as const, code: 'NOT_FOUND', message: 'lot_not_found' }
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = {
    call,
    listWarehouses: vi.fn(async () => ({ ok: true, warehouses: WAREHOUSES })),
    getDefaultWarehouse: vi.fn(async () => ({ ok: true, warehouse: WAREHOUSES[0] })),
  }
  return { call, pending }
}

afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

describe('LotsTab', () => {
  it('lists both lots and marks the expired one', async () => {
    const call = setApi({ ok: true, lots: LOTS })
    mount()

    await waitFor(() => expect(call).toHaveBeenCalledWith('lots:list', {}))
    expect(await screen.findByText('LOT-0001')).toBeInTheDocument()
    expect(screen.getByText('LOT-0002')).toBeInTheDocument()
    // The expired badge text and its colour variant.
    expect(await screen.findByTestId('lot-status-expired')).toHaveTextContent('Expired')
    expect(screen.getByTestId('lot-status-expired')).toHaveAttribute('data-status', 'expired')
    expect(screen.getByTestId('lot-status-ok')).toHaveTextContent('OK')
    expect(screen.queryByTestId('lots-error')).toBeNull()
  })

  it('sends the warehouse, expiring and empty filters to lots:list', async () => {
    const call = setApi({ ok: true, lots: LOTS })
    mount()
    await waitFor(() => expect(call).toHaveBeenCalledWith('lots:list', {}))

    fireEvent.click(screen.getByTestId('lots-filter-expiring'))
    await waitFor(() =>
      expect(call).toHaveBeenLastCalledWith('lots:list', { expiringWithinDays: 30 })
    )

    fireEvent.click(screen.getByTestId('lots-filter-empty'))
    await waitFor(() =>
      expect(call).toHaveBeenLastCalledWith('lots:list', {
        expiringWithinDays: 30,
        includeEmpty: true,
      })
    )
  })

  it('shows the error state when lots:list fails', async () => {
    const call = setApi({ ok: false, code: 'NOT_FOUND', message: 'x' })
    mount()

    await waitFor(() => expect(call).toHaveBeenCalledWith('lots:list', {}))
    const alert = await screen.findByTestId('lots-error')
    expect(alert).toBeInTheDocument()
    expect(screen.getByTestId('lots-error-message')).toHaveTextContent('x')
    expect(screen.queryByText('LOT-0001')).toBeNull()
    // Still usable: the reload control is there and re-queries.
    fireEvent.click(screen.getByTestId('lots-reload'))
    await waitFor(() => expect(call).toHaveBeenCalledTimes(2))
  })

  it('ignores an older lots:list response that arrives after a newer filter', async () => {
    const { pending } = setDeferredListApi()
    mount()

    await waitFor(() => expect(pending).toHaveLength(1))
    expect(pending[0]?.query).toEqual({})

    fireEvent.click(screen.getByTestId('lots-filter-expiring'))
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[1]?.query).toEqual({ expiringWithinDays: 30 })

    const filtered = LOTS.filter((l) => l.status !== 'expired')
    await act(async () => {
      pending[1]?.resolve({ ok: true, lots: filtered })
    })
    expect(await screen.findByText('LOT-0002')).toBeInTheDocument()
    expect(screen.getByTestId('lots-reload')).toBeEnabled()

    await act(async () => {
      pending[0]?.resolve({ ok: true, lots: LOTS })
    })
    expect(screen.queryByText('LOT-0001')).toBeNull()
    expect(screen.getByText('LOT-0002')).toBeInTheDocument()
    expect(screen.getByTestId('lots-reload')).toBeEnabled()
  })

  it('keeps loading until the latest lots:list request settles', async () => {
    const { pending } = setDeferredListApi()
    mount()

    await waitFor(() => expect(pending).toHaveLength(1))
    fireEvent.click(screen.getByTestId('lots-filter-expiring'))
    await waitFor(() => expect(pending).toHaveLength(2))

    await act(async () => {
      pending[0]?.resolve({ ok: true, lots: LOTS })
    })
    expect(screen.queryByText('LOT-0001')).toBeNull()
    expect(screen.getByTestId('lots-reload')).toBeDisabled()

    await act(async () => {
      pending[1]?.resolve({ ok: true, lots: LOTS.filter((l) => l.status !== 'expired') })
    })
    expect(await screen.findByText('LOT-0002')).toBeInTheDocument()
    expect(screen.getByTestId('lots-reload')).toBeEnabled()
  })
})
