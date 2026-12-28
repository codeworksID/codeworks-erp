/**
 * ProductionPlanTab (manufacturing screens, D12): the plan renders its two
 * tables from `production:plan`, a buy row without a supplier cannot be
 * picked, "Create work orders" sends the edited quantity to
 * `production:createWorkOrders`, and a `NO_ACTIVE_BOM` refusal shows its
 * translated message instead of crashing the tab.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import type { PlanBuy, PlanMake } from '../src/renderer/pages/manufacturing/manufacturingShared'
import { ProductionPlanTab } from '../src/renderer/pages/manufacturing/ProductionPlanTab'
import { RouteProvider, useRoute } from '../src/renderer/router'

type W = { api?: Record<string, unknown> }

const WAREHOUSE = 'wh-main'

const MAKE: PlanMake = {
  itemId: 'i-finished',
  sku: 'BRG-JADI-1',
  itemName: 'Bearing assembly',
  uom: 'pcs',
  level: 1,
  onHand: '2.0000',
  openWorkOrders: '0.0000',
  reserved: '0.0000',
  salesOrderDemand: '6.0000',
  dependentDemand: '0.0000',
  reorderLevel: '4.0000',
  reorderQty: '10.0000',
  suggestedQty: '4.0000',
}

/** A buy row the plan returned without a supplier: it must stay unpickable. */
const BUY: PlanBuy = {
  itemId: 'i-raw',
  sku: 'BRG-MENTAH-1',
  itemName: 'Baja batang',
  uom: 'kg',
  onHand: '0.0000',
  onOrder: '0.0000',
  reserved: '0.0000',
  dependentDemand: '8.0000',
  suggestedQty: '8.0000',
  supplierId: null,
  supplierName: null,
}

const PLAN = { ok: true as const, warehouseId: WAREHOUSE, workOrders: [MAKE], purchases: [BUY] }

interface ApiOptions {
  /** The answer of `production:createWorkOrders`. */
  createWorkOrders?: unknown
  /** The answer of `reorder:createPurchaseOrders`. */
  createPurchaseOrders?: unknown
}

/** `window.api` whose `call` answers the plan channels and records payloads. */
function setApi(options: ApiOptions = {}) {
  const call = vi.fn(async (channel: string, _request?: unknown) => {
    if (channel === 'production:plan') return PLAN
    if (channel === 'production:createWorkOrders')
      return options.createWorkOrders ?? { ok: true as const, workOrderIds: ['wo-1'] }
    if (channel === 'reorder:createPurchaseOrders')
      return options.createPurchaseOrders ?? { ok: true as const, purchaseOrderIds: ['po-1'] }
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = {
    call,
    listWarehouses: vi.fn(async () => ({
      ok: true,
      warehouses: [
        { id: WAREHOUSE, code: 'MAIN', name: 'Gudang Utama', isDefault: true, isSystem: true },
      ],
    })),
    getDefaultWarehouse: vi.fn(async () => ({
      ok: true,
      warehouse: { id: WAREHOUSE, code: 'MAIN', name: 'Gudang Utama', isDefault: true },
    })),
    listSuppliers: vi.fn(async () => ({ ok: true, suppliers: [] })),
  }
  return call
}

function Probe() {
  const { route } = useRoute()
  return <span data-testid="route-probe">{route}</span>
}

function mount() {
  return render(
    <LocaleProvider initialLocale="en">
      <RouteProvider initialRoute="manufacturing">
        <ToastRoot>
          <ProductionPlanTab />
          <Probe />
        </ToastRoot>
      </RouteProvider>
    </LocaleProvider>
  )
}

/** The payload of one recorded `call(channel, request)`. */
function payloadOf(call: ReturnType<typeof setApi>, channel: string): Record<string, unknown> {
  const invocation = call.mock.calls.find((c) => c[0] === channel)
  return (invocation?.[1] ?? {}) as Record<string, unknown>
}

afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

describe('ProductionPlanTab', () => {
  it('renders both tables and refuses to pick a buy row without a supplier', async () => {
    const call = setApi()
    mount()

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('production:plan', {
        includeSalesOrders: true,
        includeReorder: true,
      })
    )
    expect(await screen.findByTestId('production-plan-make-pick-i-finished')).toBeInTheDocument()
    expect(screen.getByText('Bearing assembly')).toBeInTheDocument()
    expect(screen.getByText('Baja batang')).toBeInTheDocument()
    // No supplier on the row: its checkbox is disabled and unchecked.
    const buyPick = screen.getByTestId('production-plan-buy-pick-i-raw') as HTMLInputElement
    expect(buyPick.disabled).toBe(true)
    expect(buyPick.checked).toBe(false)
    fireEvent.click(buyPick)
    expect(buyPick.checked).toBe(false)
    expect(screen.queryByTestId('production-plan-error')).toBeNull()
  })

  it('sends the edited quantity to production:createWorkOrders and links the drafts', async () => {
    const call = setApi()
    mount()

    const makePick = (await screen.findByTestId(
      'production-plan-make-pick-i-finished'
    )) as HTMLInputElement
    const qty = screen.getByTestId('production-plan-make-qty-i-finished') as HTMLInputElement
    expect(qty.value).toBe('4.0000')

    fireEvent.click(makePick)
    fireEvent.change(qty, { target: { value: '7.5' } })
    expect(makePick.checked).toBe(true)

    fireEvent.click(screen.getByTestId('production-plan-create-work-orders'))

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('production:createWorkOrders', {
        warehouseId: WAREHOUSE,
        issuedAtUtc: expect.any(Number),
        lines: [{ itemId: 'i-finished', qty: '7.5' }],
      })
    )
    // The edited quantity really travelled; the plan was read back afterwards.
    expect(payloadOf(call, 'production:createWorkOrders').lines).toEqual([
      { itemId: 'i-finished', qty: '7.5' },
    ])
    expect(await screen.findByTestId('production-plan-work-orders-link')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('production-plan-work-orders-link'))
    expect(screen.getByTestId('route-probe')).toHaveTextContent('manufacturing')
  })

  it('sends the buy rows with a supplier to reorder:createPurchaseOrders', async () => {
    const call = vi.fn(async (channel: string) => {
      if (channel === 'production:plan')
        return {
          ...PLAN,
          purchases: [{ ...BUY, supplierId: 'sup-1', supplierName: 'PT Pemasok' }],
        }
      if (channel === 'reorder:createPurchaseOrders')
        return { ok: true as const, purchaseOrderIds: ['po-9'] }
      throw new Error(`unexpected channel ${channel}`)
    })
    ;(window as unknown as W).api = {
      call,
      listWarehouses: vi.fn(async () => ({
        ok: true,
        warehouses: [
          { id: WAREHOUSE, code: 'MAIN', name: 'Gudang Utama', isDefault: true, isSystem: true },
        ],
      })),
      getDefaultWarehouse: vi.fn(async () => ({
        ok: true,
        warehouse: { id: WAREHOUSE, code: 'MAIN', name: 'Gudang Utama', isDefault: true },
      })),
      listSuppliers: vi.fn(async () => ({
        ok: true,
        suppliers: [{ id: 'sup-1', name: 'PT Pemasok', code: 'SUP-1' }],
      })),
    }
    mount()

    const buyPick = (await screen.findByTestId(
      'production-plan-buy-pick-i-raw'
    )) as HTMLInputElement
    expect(buyPick.disabled).toBe(false)
    fireEvent.click(buyPick)
    fireEvent.change(screen.getByTestId('production-plan-buy-qty-i-raw'), {
      target: { value: '12' },
    })

    fireEvent.click(screen.getByTestId('production-plan-create-purchase-orders'))

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('reorder:createPurchaseOrders', {
        lines: [{ itemId: 'i-raw', warehouseId: WAREHOUSE, qty: '12', supplierId: 'sup-1' }],
      })
    )
    expect(await screen.findByTestId('production-plan-po-link-po-9')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('production-plan-po-link-po-9'))
    expect(screen.getByTestId('route-probe')).toHaveTextContent('poDetail')
  })

  it('shows the translated message when the create is refused with NO_ACTIVE_BOM', async () => {
    const call = setApi({
      createWorkOrders: {
        ok: false as const,
        code: 'NO_ACTIVE_BOM',
        message: 'no_active_bom: BRG-JADI-1',
      },
    })
    mount()

    fireEvent.click(await screen.findByTestId('production-plan-make-pick-i-finished'))
    fireEvent.click(screen.getByTestId('production-plan-create-work-orders'))

    // The refusal copy reaches the toast, not a crash and not the raw code.
    expect(
      await screen.findByText('This item has no active bill of materials.')
    ).toBeInTheDocument()
    expect(screen.queryByText('no_active_bom: BRG-JADI-1')).toBeNull()
    expect(screen.queryByTestId('production-plan-work-orders-link')).toBeNull()
    // Nothing was created, so the plan is not re-read after the refusal.
    await waitFor(() =>
      expect(call.mock.calls.filter((c) => c[0] === 'production:createWorkOrders')).toHaveLength(1)
    )
  })

  it('shows the tab error state when production:plan is refused', async () => {
    const call = vi.fn(async (channel: string) => {
      if (channel === 'production:plan')
        return { ok: false as const, code: 'NOT_FOUND', message: 'warehouse_not_found: ghost' }
      throw new Error(`unexpected channel ${channel}`)
    })
    ;(window as unknown as W).api = {
      call,
      listWarehouses: vi.fn(async () => ({ ok: true, warehouses: [] })),
      getDefaultWarehouse: vi.fn(async () => ({
        ok: true,
        warehouse: { id: WAREHOUSE, code: 'MAIN', name: 'Gudang Utama', isDefault: true },
      })),
      listSuppliers: vi.fn(async () => ({ ok: true, suppliers: [] })),
    }
    mount()

    const banner = await screen.findByTestId('production-plan-error')
    expect(banner).toHaveAttribute('role', 'alert')
    expect(banner).toHaveTextContent('That record no longer exists.')
    // No tables contradicting the banner.
    expect(screen.queryByTestId('production-plan-make')).toBeNull()
    expect(screen.queryByTestId('production-plan-buy')).toBeNull()
  })

  it('asks for the plan again with the switches turned off', async () => {
    const call = setApi()
    mount()

    await screen.findByTestId('production-plan-make-pick-i-finished')
    fireEvent.click(screen.getByTestId('production-plan-include-sales-orders'))
    fireEvent.click(screen.getByTestId('production-plan-include-reorder'))

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('production:plan', {
        includeSalesOrders: false,
        includeReorder: false,
      })
    )
  })
})
