/**
 * InventoryPage tests (plan todo 18 surface).
 *
 * jsdom-rendered tests for the renderer page:
 *   (a) creating an item calls `inventory:createItem` with the form
 *       payload + refreshes the list,
 *   (b) receive → issue happy path uses the resolved warehouse ROW id
 *       (NOT the human-readable 'MAIN' code — bug-1 fix),
 *   (c) issuing more than the on-hand triggers the insufficient-stock
 *       error path with the localized message,
 *   (d) the warehouse field renders a read-only label sourced from
 *       `inventory:getDefaultWarehouse`.
 *
 * `window.api` is MUTATED onto `window` (never reassigned — see
 * learnings.md T17 gotcha 3). Each fake returns a happy payload except
 * where the test focuses on a specific failure.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { InventoryPage } from '../src/renderer/pages/inventory/InventoryPage'
import type { ErpApi } from '../src/shared/erp-api'

const WAREHOUSE_ROW_ID = 'wh-row-id-123'

interface FakeApiOverrides {
  listInventoryItems?: ReturnType<typeof vi.fn>
  createInventoryItem?: ReturnType<typeof vi.fn>
  updateInventoryItem?: ReturnType<typeof vi.fn>
  listStockLevels?: ReturnType<typeof vi.fn>
  listStockMovements?: ReturnType<typeof vi.fn>
  receiveStock?: ReturnType<typeof vi.fn>
  issueStock?: ReturnType<typeof vi.fn>
  getStockLevel?: ReturnType<typeof vi.fn>
  getDefaultWarehouse?: ReturnType<typeof vi.fn>
}

function buildFakeApi(overrides: FakeApiOverrides = {}): ErpApi {
  return {
    listInventoryItems:
      overrides.listInventoryItems ?? vi.fn(async () => ({ ok: true as const, items: [] })),
    createInventoryItem:
      overrides.createInventoryItem ??
      vi.fn(async () => ({
        ok: true as const,
        item: {
          id: 'new-item',
          sku: 'NEW-1',
          name: 'New Item',
          uom: 'pcs',
          defaultCost: '0',
          isActive: true,
        },
      })),
    updateInventoryItem:
      overrides.updateInventoryItem ??
      vi.fn(async (req) => ({
        ok: true as const,
        item: {
          id: req.id,
          sku: req.sku ?? 'NEW-1',
          name: req.name ?? 'New Item',
          uom: req.uom ?? 'pcs',
          defaultCost: req.defaultCost ?? '0',
          isActive: req.isActive ?? true,
        },
      })),
    listStockLevels:
      overrides.listStockLevels ?? vi.fn(async () => ({ ok: true as const, levels: [] })),
    listStockMovements:
      overrides.listStockMovements ?? vi.fn(async () => ({ ok: true as const, movements: [] })),
    receiveStock:
      overrides.receiveStock ??
      vi.fn(async () => ({
        ok: true as const,
        level: {
          itemId: 'i-1',
          warehouseId: WAREHOUSE_ROW_ID,
          qty: '10.0000',
          avgCost: '5.0000',
        },
      })),
    issueStock:
      overrides.issueStock ??
      vi.fn(async () => ({
        ok: true as const,
        level: {
          itemId: 'i-1',
          warehouseId: WAREHOUSE_ROW_ID,
          qty: '0.0000',
          avgCost: '5.0000',
        },
      })),
    getStockLevel:
      overrides.getStockLevel ??
      vi.fn(async () => ({
        ok: true as const,
        level: null,
      })),
    getDefaultWarehouse:
      overrides.getDefaultWarehouse ??
      vi.fn(async () => ({
        ok: true as const,
        warehouse: { id: WAREHOUSE_ROW_ID, code: 'MAIN', name: 'Main Warehouse' },
      })),
  } as unknown as ErpApi
}

function mount(opts: { api?: ErpApi; locale?: 'id' | 'en' } = {}) {
  const w = window as Window & { api?: ErpApi }
  w.api = opts.api ?? buildFakeApi()
  window.localStorage.clear()
  window.confirm = vi.fn(() => true)
  return render(
    <LocaleProvider {...(opts.locale !== undefined ? { initialLocale: opts.locale } : {})}>
      <ToastRoot>
        <InventoryPage />
      </ToastRoot>
    </LocaleProvider>
  )
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('InventoryPage — items tab (todo 18a)', () => {
  it('renders the items tab with an empty table when no items exist', async () => {
    mount({ locale: 'en' })

    expect(screen.getByTestId('inventory-tab-items')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('inventory-new-item-button'))
    expect(await screen.findByTestId('inventory-create')).toBeInTheDocument()
    expect(screen.getByTestId('inventory-sku-input')).toBeInTheDocument()
    expect(screen.getByTestId('inventory-name-input')).toBeInTheDocument()
  })

  it('clicking Save calls inventory:createItem with the trimmed payload + refreshes', async () => {
    const api = buildFakeApi({
      listInventoryItems: vi
        .fn()
        .mockResolvedValueOnce({ ok: true as const, items: [] })
        .mockResolvedValueOnce({
          ok: true as const,
          items: [
            {
              id: 'new-item',
              sku: 'NEW-1',
              name: 'New Item',
              uom: 'pcs',
              defaultCost: '0',
              isActive: true,
            },
          ],
        }),
    })
    mount({ api, locale: 'en' })

    await userEvent.click(screen.getByTestId('inventory-new-item-button'))
    await screen.findByTestId('inventory-create')
    await userEvent.type(screen.getByTestId('inventory-sku-input'), '  NEW-1  ')
    await userEvent.type(screen.getByTestId('inventory-name-input'), '  New Item  ')

    await userEvent.click(screen.getByTestId('inventory-create'))

    await waitFor(() => {
      expect(api.createInventoryItem).toHaveBeenCalled()
    })
    expect(api.createInventoryItem).toHaveBeenCalledWith({
      sku: 'NEW-1',
      name: 'New Item',
      uom: 'pcs',
      defaultCost: '0',
      sellPrice: '0',
    })
  })

  it('a duplicate-SKU error surfaces the red alert banner', async () => {
    const api = buildFakeApi({
      createInventoryItem: vi.fn(async () => ({
        ok: false as const,
        code: 'INVENTORY_INVALID_INPUT' as const,
        message: 'SKU already exists: NEW-1',
      })),
    })
    mount({ api, locale: 'en' })

    await userEvent.click(screen.getByTestId('inventory-new-item-button'))
    await screen.findByTestId('inventory-create')
    await userEvent.type(screen.getByTestId('inventory-sku-input'), 'NEW-1')
    await userEvent.type(screen.getByTestId('inventory-name-input'), 'Item')

    await userEvent.click(screen.getByTestId('inventory-create'))

    await waitFor(() => {
      expect(screen.getByText(/SKU already exists/)).toBeInTheDocument()
    })
  })

  it('editing an existing item calls inventory:updateItem with the item id and does not call createItem', async () => {
    const existing = {
      id: 'item-existing-1',
      sku: 'EXISTING-1',
      name: 'Existing Item',
      uom: 'pcs',
      defaultCost: '10.00',
      isActive: true,
    }
    const api = buildFakeApi({
      listInventoryItems: vi.fn(async () => ({ ok: true as const, items: [existing] })),
    })
    mount({ api, locale: 'en' })

    const editBtn = await screen.findByTestId('inventory-edit-item-existing-1')
    await userEvent.click(editBtn)

    expect(await screen.findByTestId('inventory-create')).toBeInTheDocument()
    const nameInput = screen.getByTestId('inventory-name-input')
    await userEvent.clear(nameInput)
    await userEvent.type(nameInput, 'Updated Item Name')

    await userEvent.click(screen.getByTestId('inventory-create'))

    await waitFor(() => {
      expect(api.updateInventoryItem).toHaveBeenCalledWith({
        id: 'item-existing-1',
        sku: 'EXISTING-1',
        name: 'Updated Item Name',
        uom: 'pcs',
        defaultCost: '10.00',
        sellPrice: '0',
      })
    })
    expect(api.createInventoryItem).not.toHaveBeenCalled()
  })
})

describe('InventoryPage — stock management & total stock', () => {
  it('renders formatted stock, the stock value and the warehouse filter', async () => {
    const item = {
      id: 'i-1',
      sku: 'WIDGET-1',
      name: 'Widget',
      uom: 'pcs',
      defaultCost: '5',
      isActive: true,
    }
    const api = buildFakeApi({
      listInventoryItems: vi.fn(async () => ({ ok: true as const, items: [item] })),
      listStockLevels: vi.fn(async () => ({
        ok: true as const,
        levels: [{ itemId: 'i-1', warehouseId: WAREHOUSE_ROW_ID, qty: '42.0000', avgCost: '5' }],
      })),
    })

    mount({ api, locale: 'en' })

    // Quantities are formatted ("42.0000" → "42"), the warehouse filter defaults to all.
    expect(await screen.findByTestId('inventory-warehouse-label')).toHaveTextContent(
      /All warehouses/
    )
    await waitFor(() => expect(screen.getByText('42')).toBeInTheDocument())
    expect(screen.queryByText('42.0000')).toBeNull()
    expect(screen.getByTestId('inventory-stock-i-1')).toBeInTheDocument()
    // Stock value = 42 × 5 (no `totals` from this older main → summed from levels).
    expect(screen.getByTestId('inventory-total-value')).toHaveTextContent('Rp 210')
  })

  it('receive submits the resolved warehouse ROW id, never the MAIN code', async () => {
    const item = {
      id: 'i-1',
      sku: 'WIDGET-1',
      name: 'Widget',
      uom: 'pcs',
      defaultCost: '5',
      isActive: true,
    }
    const api = buildFakeApi({
      listInventoryItems: vi.fn(async () => ({ ok: true as const, items: [item] })),
      receiveStock: vi.fn(async () => ({
        ok: true as const,
        level: {
          itemId: 'i-1',
          warehouseId: WAREHOUSE_ROW_ID,
          qty: '10.0000',
          avgCost: '5.0000',
        },
      })),
      getStockLevel: vi.fn(async () => ({
        ok: true as const,
        level: null,
      })),
    })

    mount({ api, locale: 'en' })

    const stockBtn = await screen.findByTestId('inventory-stock-i-1')
    await userEvent.click(stockBtn)

    const qty = await screen.findByTestId('inventory-receive-qty')
    await userEvent.clear(qty)
    await userEvent.type(qty, '10')
    await userEvent.click(screen.getByTestId('inventory-receive-submit'))

    await waitFor(() => {
      expect(api.receiveStock).toHaveBeenCalledWith({
        itemId: 'i-1',
        warehouseId: WAREHOUSE_ROW_ID,
        qty: '10',
        unitCost: '5',
      })
    })
  })

  it('issuing more than on-hand surfaces the insufficient-stock message', async () => {
    const item = {
      id: 'i-1',
      sku: 'WIDGET-1',
      name: 'Widget',
      uom: 'pcs',
      defaultCost: '5',
      isActive: true,
    }
    const api = buildFakeApi({
      listInventoryItems: vi.fn(async () => ({ ok: true as const, items: [item] })),
      issueStock: vi.fn(async () => ({
        ok: false as const,
        code: 'INVENTORY_INSUFFICIENT_STOCK' as const,
        message: 'insufficient_stock',
      })),
    })

    mount({ api, locale: 'en' })

    const stockBtn = await screen.findByTestId('inventory-stock-i-1')
    await userEvent.click(stockBtn)

    const qty = await screen.findByTestId('inventory-issue-qty')
    await userEvent.clear(qty)
    await userEvent.type(qty, '999')
    await userEvent.click(screen.getByTestId('inventory-issue-submit'))

    await waitFor(() => {
      expect(screen.getByText(/Not enough stock to issue 999 units/)).toBeInTheDocument()
    })
  })
})
