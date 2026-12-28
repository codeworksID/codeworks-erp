/**
 * Inventory operations UI (R-Masters): stock count (draft → count →
 * review → post), warehouse transfers, warehouse management, the item
 * form's price / minimum fields, deep-link params and the item stock card.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { lineDiff } from '../src/renderer/pages/inventory/AdjustmentsTab'
import { InventoryPage } from '../src/renderer/pages/inventory/InventoryPage'
import { ItemDetailPage } from '../src/renderer/pages/inventory/ItemDetailPage'
import { stockTotalsFromResponse } from '../src/renderer/pages/inventory/ItemsTab'
import { docRouteFor, inventoryErrorMessage } from '../src/renderer/pages/inventory/inventoryShared'
import { RouteProvider, useRoute } from '../src/renderer/router'

type W = { api?: Record<string, unknown> }
const setApi = (api: Record<string, unknown>) => {
  ;(window as unknown as W).api = api
}
afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

const WH = [
  { id: 'w1', code: 'MAIN', name: 'Gudang Utama', isDefault: true, isSystem: true },
  { id: 'w2', code: 'GDG2', name: 'Gudang Dua', isDefault: false, isSystem: false },
]
const ITEM = {
  id: 'i1',
  sku: 'BRG-1',
  name: 'Bearing',
  uom: 'pcs',
  defaultCost: '10000',
  sellPrice: '15000',
  minQty: '5',
  isActive: true,
}

function baseApi(extra: Record<string, unknown> = {}) {
  return {
    listWarehouses: vi.fn(async () => ({ ok: true, warehouses: WH })),
    getDefaultWarehouse: vi.fn(async () => ({ ok: true, warehouse: WH[0] })),
    listInventoryItems: vi.fn(async () => ({ ok: true, items: [ITEM] })),
    listStockLevels: vi.fn(async () => ({
      ok: true,
      levels: [
        {
          itemId: 'i1',
          warehouseId: 'w1',
          qty: '3.0000',
          avgCost: '10000',
          sku: 'BRG-1',
          name: 'Bearing',
          uom: 'pcs',
          minQty: '5',
          stockValue: '30000.0000',
          isLow: true,
        },
      ],
      totals: [
        {
          itemId: 'i1',
          sku: 'BRG-1',
          name: 'Bearing',
          uom: 'pcs',
          qty: '3.0000',
          avgCost: '10000',
          stockValue: '30000.0000',
          minQty: '5',
          isLow: true,
        },
      ],
    })),
    listStockAdjustments: vi.fn(async () => ({ ok: true, adjustments: [] })),
    listStockTransfers: vi.fn(async () => ({ ok: true, transfers: [] })),
    peekSequence: vi.fn(async () => ({ ok: true, code: 'ITEM-002' })),
    ...extra,
  }
}

function Probe() {
  const { route, params } = useRoute()
  return <span data-testid="probe">{`${route}:${params.id ?? ''}`}</span>
}

function wrap(node: ReactNode, key = 'inventory', params?: Record<string, string>) {
  return render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <RouteProvider initialRoute={key as never} {...(params ? { initialParams: params } : {})}>
          {node}
          <Probe />
        </RouteProvider>
      </ToastRoot>
    </LocaleProvider>
  )
}

const adjustment = (status: 'draft' | 'posted', counted = '3.0000') => ({
  id: 'a1',
  documentNumber: status === 'posted' ? 'ADJ-001' : null,
  warehouseId: 'w1',
  warehouseName: 'Gudang Utama',
  kind: 'opname',
  reason: null,
  status,
  postedAtUtc: status === 'posted' ? 1_790_000_000 : null,
  createdByUserId: null,
  createdAt: 1_790_000_000,
  updatedAt: 1_790_000_000,
  lineCount: 1,
  totalValueDiff: '0',
  lines: [
    {
      id: 'l1',
      itemId: 'i1',
      sku: 'BRG-1',
      name: 'Bearing',
      uom: 'pcs',
      systemQty: '3.0000',
      countedQty: counted,
      diffQty: '0',
      unitCost: '10000',
      valueDiff: '0',
    },
  ],
})

describe('inventory helpers', () => {
  it('lineDiff computes difference and value; invalid input is flagged', () => {
    const r = lineDiff({ systemQty: '3', counted: '1,5', unitCost: '10000' })
    expect(r.valid).toBe(true)
    expect(r.diff.toFixed()).toBe('-1.5')
    expect(r.value.toFixed()).toBe('-15000')
    expect(lineDiff({ systemQty: '3', counted: 'abc', unitCost: '1' }).valid).toBe(false)
  })

  it('stock totals fall back to summing levels; doc links map to detail routes', () => {
    const totals = stockTotalsFromResponse({
      levels: [
        { itemId: 'x', qty: '2', avgCost: '5', minQty: '4' },
        { itemId: 'x', qty: '1', avgCost: '5', minQty: '4' },
      ],
    })
    expect(totals.x).toEqual({ qty: '3', stockValue: '15.0000', isLow: true })
    expect(docRouteFor('sales_invoice')).toBe('invoiceDetail')
    expect(docRouteFor('vendor_bill')).toBe('billDetail')
    expect(docRouteFor('stock_adjustment')).toBeNull()
    const t = (k: string) => k
    expect(
      inventoryErrorMessage(t, {
        code: 'INVENTORY_INVALID_INPUT',
        message: 'transfer_same_warehouse',
      })
    ).toBe('inventory.err.sameWarehouse')
    expect(inventoryErrorMessage(t, { code: 'X', message: 'insufficient_stock: i1' })).toBe(
      'inventory.err.insufficient'
    )
  })
})

describe('InventoryPage — items tab', () => {
  it('flags low stock, shows the stock value and opens the item detail on row click', async () => {
    setApi(baseApi())
    wrap(<InventoryPage />)
    expect(await screen.findByTestId('inventory-low-i1')).toHaveTextContent('Low stock')
    expect(screen.getByTestId('inventory-total-value')).toHaveTextContent('Rp 30,000')
    await userEvent.click(within(screen.getByTestId('data-table-row-0')).getByText('Bearing'))
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('itemDetail:i1'))
  })

  it("action 'new' opens the item form with selling price and minimum stock", async () => {
    const createInventoryItem = vi.fn(async () => ({ ok: true, item: { ...ITEM, id: 'i2' } }))
    setApi(baseApi({ createInventoryItem }))
    wrap(<InventoryPage />, 'inventory', { action: 'new' })
    const name = await screen.findByTestId('inventory-name-input')
    fireEvent.change(name, { target: { value: 'Baut' } })
    fireEvent.change(screen.getByTestId('inventory-minqty-input'), { target: { value: '2,5' } })
    const price = screen.getByTestId('inventory-sellprice-input')
    fireEvent.focus(price)
    fireEvent.change(price, { target: { value: '7500' } })
    fireEvent.blur(price)
    await userEvent.click(screen.getByTestId('inventory-create'))
    await waitFor(() =>
      expect(createInventoryItem).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Baut', sellPrice: '7500', minQty: '2.5' })
      )
    )
  })
})

describe('InventoryPage — stock count', () => {
  it('creates a whole-warehouse opname draft, saves counts and posts after confirmation', async () => {
    const createStockAdjustment = vi.fn(async () => ({ ok: true, adjustment: adjustment('draft') }))
    const updateStockAdjustment = vi.fn(async () => ({
      ok: true,
      adjustment: adjustment('draft', '1.0000'),
    }))
    const postStockAdjustment = vi.fn(async () => ({
      ok: true,
      adjustment: adjustment('posted', '1.0000'),
    }))
    setApi(
      baseApi({
        createStockAdjustment,
        updateStockAdjustment,
        postStockAdjustment,
        getStockAdjustment: vi.fn(async () => ({ ok: true, adjustment: adjustment('draft') })),
      })
    )
    wrap(<InventoryPage />, 'inventory', { tab: 'adjustments' })
    await userEvent.click(await screen.findByTestId('adjustment-new-opname'))
    await screen.findByTestId('adjustment-create-dialog')
    await waitFor(() => expect(screen.getByTestId('adjustment-create-submit')).toBeEnabled())
    await userEvent.click(screen.getByTestId('adjustment-create-submit'))
    await waitFor(() =>
      expect(createStockAdjustment).toHaveBeenCalledWith(
        expect.objectContaining({
          warehouseId: 'w1',
          kind: 'opname',
          wholeWarehouse: true,
          lines: [],
        })
      )
    )
    const count = await screen.findByTestId('adjustment-count-i1')
    fireEvent.change(count, { target: { value: '1' } })
    expect(screen.getByTestId('adjustment-diff-i1')).toHaveTextContent('-2')
    expect(screen.getByTestId('adjustment-summary')).toHaveTextContent('-Rp 20,000')
    await userEvent.click(screen.getByTestId('adjustment-post'))
    await userEvent.click(await screen.findByTestId('adjustment-post-confirm-confirm'))
    await waitFor(() => expect(postStockAdjustment).toHaveBeenCalledWith({ id: 'a1' }))
    expect(updateStockAdjustment).toHaveBeenCalledWith({
      id: 'a1',
      reason: null,
      lines: [{ itemId: 'i1', countedQty: '1' }],
    })
  })
})

describe('InventoryPage — transfers and warehouses', () => {
  it('blocks a transfer above the available qty and posts a valid one', async () => {
    const transfer = {
      id: 't1',
      documentNumber: 'TRF-1',
      fromWarehouseId: 'w1',
      fromWarehouseName: 'Gudang Utama',
      toWarehouseId: 'w2',
      toWarehouseName: 'Gudang Dua',
      status: 'draft',
      note: null,
      postedAtUtc: null,
      createdByUserId: null,
      createdAt: 1,
      updatedAt: 1,
      lineCount: 1,
      lines: [],
    }
    const createStockTransfer = vi.fn(async () => ({ ok: true, transfer }))
    const postStockTransfer = vi.fn(async () => ({
      ok: true,
      transfer: { ...transfer, status: 'posted' },
    }))
    setApi(baseApi({ createStockTransfer, postStockTransfer }))
    wrap(<InventoryPage />, 'inventory', { tab: 'transfers' })
    await waitFor(() => expect(screen.getByTestId('transfer-new')).toBeEnabled())
    await userEvent.click(screen.getByTestId('transfer-new'))
    await screen.findByTestId('transfer-create-dialog')
    await userEvent.click(screen.getByTestId('transfer-line-item-0'))
    await userEvent.click(await screen.findByTestId('transfer-line-item-0-option-i1'))
    fireEvent.change(screen.getByTestId('transfer-line-qty-0'), { target: { value: '9' } })
    await waitFor(() =>
      expect(screen.getByTestId('transfer-disabled-reason')).toHaveTextContent(/marked in red/)
    )
    expect(screen.getByTestId('transfer-save-post')).toBeDisabled()
    fireEvent.change(screen.getByTestId('transfer-line-qty-0'), { target: { value: '2' } })
    await userEvent.click(screen.getByTestId('transfer-save-post'))
    await waitFor(() =>
      expect(createStockTransfer).toHaveBeenCalledWith({
        fromWarehouseId: 'w1',
        toWarehouseId: 'w2',
        note: null,
        lines: [{ itemId: 'i1', qty: '2' }],
      })
    )
    expect(postStockTransfer).toHaveBeenCalledWith({ id: 't1' })
  })

  it('opens Edit prefilled and calls updateStockTransfer; no Edit/Delete on posted rows', async () => {
    const draftTransfer = {
      id: 't1',
      documentNumber: 'TRF-1',
      fromWarehouseId: 'w1',
      fromWarehouseName: 'Gudang Utama',
      toWarehouseId: 'w2',
      toWarehouseName: 'Gudang Dua',
      status: 'draft' as const,
      note: 'initial note',
      postedAtUtc: null,
      createdByUserId: null,
      createdAt: 1,
      updatedAt: 1,
      lineCount: 1,
      lines: [
        {
          id: 'l1',
          itemId: 'i1',
          sku: 'BRG-1',
          name: 'Bearing',
          uom: 'pcs',
          qty: '2.0000',
        },
      ],
    }
    const updatedTransfer = { ...draftTransfer, note: 'edited' }
    const listStockTransfers = vi.fn(async () => ({ ok: true, transfers: [draftTransfer] }))
    const getStockTransfer = vi.fn(async () => ({ ok: true, transfer: draftTransfer }))
    const updateStockTransfer = vi.fn(async () => ({ ok: true, transfer: updatedTransfer }))
    const deleteStockTransfer = vi.fn(async () => ({ ok: true as const }))
    setApi(
      baseApi({
        listStockTransfers,
        getStockTransfer,
        updateStockTransfer,
        deleteStockTransfer,
      })
    )
    wrap(<InventoryPage />, 'inventory', { tab: 'transfers' })
    // Open the detail dialog by clicking the first row.
    await screen.findByText('TRF-1')
    await userEvent.click(screen.getByText('TRF-1'))
    const detail = await screen.findByTestId('transfer-detail')
    // Draft row exposes Edit + Delete.
    expect(within(detail).getByTestId('transfer-edit')).toBeInTheDocument()
    expect(within(detail).getByTestId('transfer-delete')).toBeInTheDocument()
    // Switch to the edit dialog and verify it pre-fills from getStockTransfer.
    await userEvent.click(within(detail).getByTestId('transfer-edit'))
    await waitFor(() => expect(getStockTransfer).toHaveBeenCalledWith({ id: 't1' }))
    const editDialog = await screen.findByTestId('transfer-edit-dialog')
    expect(within(editDialog).getByDisplayValue('initial note')).toBeInTheDocument()
    // Bump qty and click Update.
    fireEvent.change(within(editDialog).getByTestId('transfer-line-qty-0'), {
      target: { value: '2' },
    })
    await userEvent.click(within(editDialog).getByTestId('transfer-update'))
    await waitFor(() =>
      expect(updateStockTransfer).toHaveBeenCalledWith({
        id: 't1',
        fromWarehouseId: 'w1',
        toWarehouseId: 'w2',
        note: 'initial note',
        lines: [{ itemId: 'i1', qty: '2' }],
      })
    )
  })

  it('does not render Edit / Delete on a posted transfer', async () => {
    const postedTransfer = {
      id: 'p1',
      documentNumber: 'TRF-POSTED',
      fromWarehouseId: 'w1',
      fromWarehouseName: 'Gudang Utama',
      toWarehouseId: 'w2',
      toWarehouseName: 'Gudang Dua',
      status: 'posted' as const,
      note: null,
      postedAtUtc: 1,
      createdByUserId: null,
      createdAt: 1,
      updatedAt: 1,
      lineCount: 1,
      lines: [
        {
          id: 'l1',
          itemId: 'i1',
          sku: 'BRG-1',
          name: 'Bearing',
          uom: 'pcs',
          qty: '2.0000',
        },
      ],
    }
    const listStockTransfers = vi.fn(async () => ({ ok: true, transfers: [postedTransfer] }))
    const getStockTransfer = vi.fn(async () => ({ ok: true, transfer: postedTransfer }))
    setApi(baseApi({ listStockTransfers, getStockTransfer }))
    wrap(<InventoryPage />, 'inventory', { tab: 'transfers' })
    await screen.findByText('TRF-POSTED')
    await userEvent.click(screen.getByText('TRF-POSTED'))
    const detail = await screen.findByTestId('transfer-detail')
    expect(within(detail).queryByTestId('transfer-edit')).toBeNull()
    expect(within(detail).queryByTestId('transfer-delete')).toBeNull()
    // Post button is still available on posted rows? No — it's draft-only.
    expect(within(detail).queryByTestId('transfer-post')).toBeNull()
  })

  it('Delete confirms and calls deleteStockTransfer', async () => {
    const draftTransfer = {
      id: 't2',
      documentNumber: 'TRF-2',
      fromWarehouseId: 'w1',
      fromWarehouseName: 'Gudang Utama',
      toWarehouseId: 'w2',
      toWarehouseName: 'Gudang Dua',
      status: 'draft' as const,
      note: null,
      postedAtUtc: null,
      createdByUserId: null,
      createdAt: 1,
      updatedAt: 1,
      lineCount: 1,
      lines: [
        {
          id: 'l1',
          itemId: 'i1',
          sku: 'BRG-1',
          name: 'Bearing',
          uom: 'pcs',
          qty: '2.0000',
        },
      ],
    }
    const listStockTransfers = vi.fn(async () => ({ ok: true, transfers: [draftTransfer] }))
    const getStockTransfer = vi.fn(async () => ({ ok: true, transfer: draftTransfer }))
    const deleteStockTransfer = vi.fn(async () => ({ ok: true as const }))
    setApi(baseApi({ listStockTransfers, getStockTransfer, deleteStockTransfer }))
    wrap(<InventoryPage />, 'inventory', { tab: 'transfers' })
    await screen.findByText('TRF-2')
    await userEvent.click(screen.getByText('TRF-2'))
    const detail = await screen.findByTestId('transfer-detail')
    await userEvent.click(within(detail).getByTestId('transfer-delete'))
    const confirm = await screen.findByTestId('transfer-delete-confirm')
    await userEvent.click(within(confirm).getByTestId('transfer-delete-confirm-confirm'))
    await waitFor(() => expect(deleteStockTransfer).toHaveBeenCalledWith({ id: 't2' }))
  })

  it('creates a warehouse and maps a duplicate code to the field', async () => {
    const createWarehouse = vi.fn().mockResolvedValueOnce({
      ok: false,
      code: 'INVENTORY_DUPLICATE_CODE',
      message: 'warehouse_code_exists: GDG2',
    })
    setApi(baseApi({ createWarehouse }))
    wrap(<InventoryPage />, 'inventory', { tab: 'warehouses' })
    expect(await screen.findByTestId('warehouse-card-w1')).toHaveTextContent('Default')
    await userEvent.click(screen.getByTestId('warehouse-new'))
    fireEvent.change(await screen.findByTestId('warehouse-code'), { target: { value: 'gdg2' } })
    fireEvent.change(screen.getByTestId('warehouse-name'), { target: { value: 'Cabang' } })
    await userEvent.click(screen.getByTestId('warehouse-save'))
    await waitFor(() =>
      expect(createWarehouse).toHaveBeenCalledWith({
        code: 'GDG2',
        name: 'Cabang',
        isDefault: false,
      })
    )
    expect(await screen.findByText('That warehouse code is already used.')).toBeInTheDocument()
  })
})

describe('ItemDetailPage — stock card', () => {
  it('renders summary, opening / closing and links movements to their documents', async () => {
    const getStockCard = vi.fn(async () => ({
      ok: true,
      card: {
        itemId: 'i1',
        sku: 'BRG-1',
        name: 'Bearing',
        uom: 'pcs',
        warehouseId: null,
        from: null,
        to: null,
        openingQty: '1',
        openingValue: '10000',
        closingQty: '3',
        closingValue: '30000',
        rows: [
          {
            movementId: 'm1',
            tsUtc: 1_790_000_000,
            warehouseId: 'w1',
            qtyIn: '5',
            qtyOut: '0',
            unitCost: '10000',
            value: '50000',
            runningQty: '6',
            runningValue: '60000',
            avgCost: '10000',
            refType: 'vendor_bill',
            refId: 'b1',
            linkType: 'vendor_bill',
            linkId: 'b1',
            documentNumber: 'BILL-7',
          },
          {
            movementId: 'm2',
            tsUtc: 1_790_100_000,
            warehouseId: 'w1',
            qtyIn: '0',
            qtyOut: '3',
            unitCost: '10000',
            value: '-30000',
            runningQty: '3',
            runningValue: '30000',
            avgCost: '10000',
            refType: 'stock_adjustment',
            refId: 'a1',
            linkType: 'stock_adjustment',
            linkId: 'a1',
            documentNumber: 'ADJ-1',
          },
        ],
      },
    }))
    setApi(baseApi({ getStockCard }))
    wrap(<ItemDetailPage />, 'itemDetail', { id: 'i1' })
    expect(await screen.findByTestId('item-name')).toHaveTextContent('Bearing')
    await waitFor(() =>
      expect(screen.getByTestId('item-stat-qty-value')).toHaveTextContent('3 pcs')
    )
    expect(screen.getByTestId('item-stat-price-value')).toHaveTextContent('Rp 15,000')
    expect(await screen.findByTestId('stock-card-opening')).toHaveTextContent('Rp 10,000')
    expect(screen.getByTestId('stock-card-closing')).toHaveTextContent('Rp 30,000')
    const m2 = await screen.findByTestId('stock-card-row-m2')
    expect(within(m2).getByText('Stock adjustment')).toBeInTheDocument()
    expect(within(m2).queryByRole('button')).toBeNull()
    await userEvent.click(within(screen.getByTestId('stock-card-row-m1')).getByText('BILL-7'))
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('billDetail:b1'))
  })
})
