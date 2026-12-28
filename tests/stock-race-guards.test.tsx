/**
 * Stock tracking race guards (TODO 10 repair): a late response for an older
 * reorder filter or lot detail must never overwrite newer state, and the
 * loading flag settles only when the latest request answers.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { LotDetailDrawer } from '../src/renderer/pages/inventory/LotDetailDrawer'
import { ReorderTab } from '../src/renderer/pages/inventory/ReorderTab'
import { RouteProvider } from '../src/renderer/router'
import type { LotDetail, ReorderRule, ReorderSuggestion } from '../src/shared/ipc-modules/stock'

type W = { api?: Record<string, unknown> }

const WAREHOUSES = [
  { id: 'w1', code: 'AW', name: 'Alpha Warehouse', isDefault: true, isSystem: false },
  { id: 'w2', code: 'BW', name: 'Beta Warehouse', isDefault: false, isSystem: false },
]

const RULE_OLD: ReorderRule = {
  itemId: 'item-old',
  sku: 'RULE-OLD',
  itemName: 'Old Rule Item',
  warehouseId: 'w1',
  warehouseCode: 'AW',
  warehouseName: 'Alpha Warehouse',
  reorderLevel: '5.0000',
  reorderQty: '10.0000',
}

const RULE_NEW: ReorderRule = {
  itemId: 'item-new',
  sku: 'RULE-NEW',
  itemName: 'New Rule Item',
  warehouseId: 'w2',
  warehouseCode: 'BW',
  warehouseName: 'Beta Warehouse',
  reorderLevel: '2.0000',
  reorderQty: '4.0000',
}

const SUG_OLD: ReorderSuggestion = {
  itemId: 'item-old',
  sku: 'SUG-OLD',
  itemName: 'Old Suggestion Item',
  uom: 'pcs',
  warehouseId: 'w1',
  warehouseCode: 'AW',
  warehouseName: 'Alpha Warehouse',
  onHand: '1.0000',
  onOrder: '0.0000',
  reorderLevel: '5.0000',
  reorderQty: '10.0000',
  suggestedQty: '4.0000',
  supplierId: null,
  supplierName: null,
}

const SUG_NEW: ReorderSuggestion = {
  itemId: 'item-new',
  sku: 'SUG-NEW',
  itemName: 'New Suggestion Item',
  uom: 'pcs',
  warehouseId: 'w2',
  warehouseCode: 'BW',
  warehouseName: 'Beta Warehouse',
  onHand: '0.0000',
  onOrder: '0.0000',
  reorderLevel: '2.0000',
  reorderQty: '4.0000',
  suggestedQty: '2.0000',
  supplierId: null,
  supplierName: null,
}

const LOT_A: LotDetail = {
  id: 'lot-a',
  itemId: 'item-a',
  sku: 'SKU-A',
  itemName: 'Item A',
  lotNo: 'LOT-A',
  expiryDate: null,
  mfgDate: null,
  qty: '5.0000',
  status: 'ok',
  levels: [
    { warehouseId: 'w1', warehouseCode: 'AW', warehouseName: 'Alpha Warehouse', qty: '5.0000' },
  ],
}

const LOT_B: LotDetail = {
  id: 'lot-b',
  itemId: 'item-b',
  sku: 'SKU-B',
  itemName: 'Item B',
  lotNo: 'LOT-B',
  expiryDate: null,
  mfgDate: null,
  qty: '7.0000',
  status: 'ok',
  levels: [
    { warehouseId: 'w2', warehouseCode: 'BW', warehouseName: 'Beta Warehouse', qty: '7.0000' },
  ],
}

/** `window.api` whose reorder loads stay pending until resolved by the test. */
function setReorderApi() {
  const pending: Array<{
    channel: string
    request: unknown
    resolve: (value: unknown) => void
  }> = []
  const call = vi.fn(async (channel: string, request: unknown) => {
    if (channel === 'reorder:listRules' || channel === 'reorder:suggestions') {
      return new Promise((resolve) => {
        pending.push({ channel, request, resolve })
      })
    }
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = {
    call,
    listInventoryItems: vi.fn(async () => ({ ok: true, items: [] })),
    listSuppliers: vi.fn(async () => ({ ok: true, suppliers: [] })),
  }
  return { call, pending }
}

/** `window.api` whose reorder loads answer at once and records rule saves. */
function setReorderValidationApi(suggestions: ReorderSuggestion[]) {
  const call = vi.fn(async (channel: string) => {
    if (channel === 'reorder:listRules') return { ok: true as const, rules: [RULE_OLD] }
    if (channel === 'reorder:suggestions') return { ok: true as const, suggestions }
    if (channel === 'reorder:saveRule') return { ok: true as const }
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = {
    call,
    listInventoryItems: vi.fn(async () => ({ ok: true, items: [] })),
    listSuppliers: vi.fn(async () => ({ ok: true, suppliers: [] })),
  }
  return { call }
}

function mountReorder() {
  return render(
    <LocaleProvider initialLocale="en">
      <RouteProvider initialRoute="inventory">
        <ReorderTab warehouses={WAREHOUSES} defaultWarehouseId="w1" />
      </RouteProvider>
    </LocaleProvider>
  )
}

/** Pick the second warehouse so the tab issues another reorder load. */
function pickBetaWarehouse() {
  fireEvent.keyDown(screen.getByTestId('reorder-warehouse'), { key: 'b' })
}

/** `window.api` whose `lots:trace` calls stay pending until resolved by the test. */
function setDrawerApi() {
  const pending: Array<{ lotId: string; resolve: (value: unknown) => void }> = []
  const call = vi.fn(async (channel: string, request: unknown) => {
    if (channel === 'lots:trace') {
      const lotId = (request as { lotId?: string }).lotId ?? ''
      return new Promise((resolve) => {
        pending.push({ lotId, resolve })
      })
    }
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = { call }
  return { call, pending }
}

function drawerTree(lotId: string | null) {
  return (
    <LocaleProvider initialLocale="en">
      <LotDetailDrawer lotId={lotId} onClose={() => {}} />
    </LocaleProvider>
  )
}

afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

describe('ReorderTab load race', () => {
  it('ignores an older rules/suggestions load after a newer filter answers', async () => {
    const { pending } = setReorderApi()
    mountReorder()

    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[0]?.channel).toBe('reorder:listRules')
    expect(pending[0]?.request).toEqual({})
    expect(pending[1]?.channel).toBe('reorder:suggestions')
    expect(pending[1]?.request).toEqual({})

    pickBetaWarehouse()
    await waitFor(() => expect(pending).toHaveLength(4))
    expect(pending[2]?.request).toEqual({ warehouseId: 'w2' })
    expect(pending[3]?.request).toEqual({ warehouseId: 'w2' })

    // The newer filtered load answers first.
    await act(async () => {
      pending[2]?.resolve({ ok: true, rules: [RULE_NEW] })
      pending[3]?.resolve({ ok: true, suggestions: [SUG_NEW] })
    })
    expect(await screen.findByText('RULE-NEW')).toBeInTheDocument()
    expect(screen.getByTestId('reorder-pick-item-new-w2')).toBeInTheDocument()
    expect(screen.getByTestId('reorder-reload')).toBeEnabled()

    // The initial unfiltered load answers late and must not overwrite.
    await act(async () => {
      pending[0]?.resolve({ ok: true, rules: [RULE_OLD] })
      pending[1]?.resolve({ ok: true, suggestions: [SUG_OLD] })
    })
    expect(screen.queryByText('RULE-OLD')).toBeNull()
    expect(screen.queryByTestId('reorder-pick-item-old-w1')).toBeNull()
    expect(screen.getByText('RULE-NEW')).toBeInTheDocument()
    expect(screen.getByTestId('reorder-pick-item-new-w2')).toBeInTheDocument()
    expect(screen.getByTestId('reorder-reload')).toBeEnabled()
  })

  it('keeps loading until the latest rules/suggestions load settles', async () => {
    const { pending } = setReorderApi()
    mountReorder()
    await waitFor(() => expect(pending).toHaveLength(2))

    pickBetaWarehouse()
    await waitFor(() => expect(pending).toHaveLength(4))

    await act(async () => {
      pending[0]?.resolve({ ok: true, rules: [RULE_OLD] })
      pending[1]?.resolve({ ok: true, suggestions: [SUG_OLD] })
    })
    expect(screen.queryByText('RULE-OLD')).toBeNull()
    expect(screen.getByTestId('reorder-reload')).toBeDisabled()

    await act(async () => {
      pending[2]?.resolve({ ok: true, rules: [RULE_NEW] })
      pending[3]?.resolve({ ok: true, suggestions: [SUG_NEW] })
    })
    expect(await screen.findByText('RULE-NEW')).toBeInTheDocument()
    expect(screen.getByTestId('reorder-pick-item-new-w2')).toBeInTheDocument()
    expect(screen.getByTestId('reorder-reload')).toBeEnabled()
  })
})

describe('ReorderTab quantity validation', () => {
  it('rejects a zero rule quantity and accepts a positive decimal', async () => {
    const { call } = setReorderValidationApi([])
    const ruleSaves = () => call.mock.calls.filter(([channel]) => channel === 'reorder:saveRule')
    mountReorder()

    fireEvent.click(await screen.findByTestId('rule-edit-item-old'))
    const qtyInput = screen.getByTestId('reorder-rule-qty')
    expect(qtyInput).toHaveValue('10.0000')

    fireEvent.change(qtyInput, { target: { value: '0.0000' } })
    fireEvent.click(screen.getByTestId('reorder-rule-save'))
    expect(screen.getByTestId('reorder-rule-qty')).toHaveAttribute('aria-invalid', 'true')
    expect(ruleSaves()).toHaveLength(0)

    fireEvent.change(screen.getByTestId('reorder-rule-qty'), { target: { value: '-1' } })
    fireEvent.click(screen.getByTestId('reorder-rule-save'))
    expect(ruleSaves()).toHaveLength(0)

    fireEvent.change(screen.getByTestId('reorder-rule-qty'), { target: { value: '1,5' } })
    fireEvent.click(screen.getByTestId('reorder-rule-save'))
    await waitFor(() => expect(ruleSaves()).toHaveLength(1))
    expect(call).toHaveBeenCalledWith(
      'reorder:saveRule',
      expect.objectContaining({ itemId: 'item-old', warehouseId: 'w1', reorderQty: '1.5' })
    )
  })

  it('flags an order quantity of zero or negative and clears it for a positive decimal', async () => {
    setReorderValidationApi([SUG_NEW])
    mountReorder()

    const input = await screen.findByTestId('reorder-qty-item-new-w2')
    expect(input).toHaveValue('2.0000')
    expect(screen.queryByTestId('reorder-qty-invalid')).toBeNull()

    fireEvent.change(input, { target: { value: '0.0000' } })
    expect(screen.getByTestId('reorder-qty-invalid')).toBeInTheDocument()
    expect(input).toHaveAttribute('aria-invalid', 'true')

    fireEvent.change(input, { target: { value: '-2' } })
    expect(screen.getByTestId('reorder-qty-invalid')).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '1.25' } })
    expect(screen.queryByTestId('reorder-qty-invalid')).toBeNull()
    expect(input).not.toHaveAttribute('aria-invalid')
  })
})

describe('LotDetailDrawer lot switch race', () => {
  it('ignores the previous lot trace when it resolves after the new lot', async () => {
    const { pending } = setDrawerApi()
    const { rerender } = render(drawerTree('lot-a'))
    await waitFor(() => expect(pending).toHaveLength(1))
    expect(pending[0]?.lotId).toBe('lot-a')

    rerender(drawerTree('lot-b'))
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[1]?.lotId).toBe('lot-b')

    await act(async () => {
      pending[1]?.resolve({ ok: true, lot: LOT_B, movements: [] })
    })
    expect(await screen.findByText('LOT-B')).toBeInTheDocument()
    expect(screen.getByTestId('lot-detail-item')).toHaveTextContent('Item B (SKU-B)')
    expect(screen.queryByTestId('lot-detail-loading')).toBeNull()

    await act(async () => {
      pending[0]?.resolve({ ok: true, lot: LOT_A, movements: [] })
    })
    expect(screen.queryByText('LOT-A')).toBeNull()
    expect(screen.getByText('LOT-B')).toBeInTheDocument()
    expect(screen.getByTestId('lot-detail-item')).toHaveTextContent('Item B (SKU-B)')
    expect(screen.queryByTestId('lot-detail-loading')).toBeNull()
  })
})
