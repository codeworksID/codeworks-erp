/**
 * ItemFormDialog stock tracking settings (TODO 10 repair):
 *   - a TRACKING_LOCKED settings refusal keeps the error and the user's draft
 *     even when the parent replaces the item prop (ItemDetailPage onSaved->setItem),
 *   - a failed or misshapen lots:getItemSettings answer shows an error and
 *     blocks saving instead of falling back to none/null/null.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { ItemFormDialog } from '../src/renderer/pages/inventory/ItemFormDialog'
import type { InventoryItem } from '../src/shared/ipc'
import type { ItemSettings } from '../src/shared/ipc-modules/stock'

type W = { api?: Record<string, unknown> }

const ITEM: InventoryItem = {
  id: 'i1',
  sku: 'BRG-1',
  name: 'Bearing 6204',
  uom: 'pcs',
  defaultCost: '10.0000',
  sellPrice: '15.0000',
  minQty: null,
  isActive: true,
  efakturOpt: null,
  efakturCode: null,
  efakturUnit: null,
  itemType: 'stock',
  expenseAccountId: null,
  barcode: null,
}

const STORED_SETTINGS: ItemSettings = {
  itemId: 'i1',
  tracking: 'batch',
  preferredSupplierId: 'sup-old',
  weightKg: '2.5000',
}

const SUPPLIERS = [
  { id: 'sup-old', code: 'S-OLD', name: 'Old Supplier' },
  { id: 'sup-new', code: 'S-NEW', name: 'New Supplier' },
]

const SETTINGS_LOAD_FAILED = 'Could not load the stock tracking settings. Try again before saving.'
const TRACKING_LOCKED_TEXT = 'Tracking cannot change while this item still has stock.'

interface FakeOptions {
  settingsResponse: unknown
  setSettings?: (request: Record<string, unknown>) => unknown
  updateItem?: (request: Record<string, unknown>) => InventoryItem
}

/** `window.api` for the dialog, with explicit settings responses. */
function setFormApi(opts: FakeOptions) {
  const setSettingsCalls: Record<string, unknown>[] = []
  const updateInventoryItem = vi.fn(async (request: Record<string, unknown>) => {
    const item = opts.updateItem
      ? opts.updateItem(request)
      : {
          ...ITEM,
          name: typeof request.name === 'string' ? request.name : ITEM.name,
          sku: typeof request.sku === 'string' ? request.sku : ITEM.sku,
        }
    return { ok: true as const, item }
  })
  const call = vi.fn(async (channel: string, request: Record<string, unknown>) => {
    if (channel === 'lots:getItemSettings') return opts.settingsResponse
    if (channel === 'lots:setItemSettings') {
      setSettingsCalls.push(request)
      if (opts.setSettings) return opts.setSettings(request)
      return { ok: true as const, settings: { ...STORED_SETTINGS, ...request } }
    }
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = {
    call,
    listAccounts: vi.fn(async () => ({ accounts: [] })),
    listSuppliers: vi.fn(async () => ({ ok: true, suppliers: SUPPLIERS })),
    updateInventoryItem,
    createInventoryItem: vi.fn(async () => ({ ok: true as const, item: ITEM })),
  }
  return { call, updateInventoryItem, setSettingsCalls }
}

/**
 * Replicates ItemDetailPage's wiring: `onSaved` stores the saved item in
 * parent state, which rerenders the dialog with a fresh `item` object.
 */
function Harness({ initial, saved }: { initial: InventoryItem; saved: InventoryItem[] }) {
  const [item, setItem] = useState<InventoryItem | null>(initial)
  const [open, setOpen] = useState(true)
  return (
    <LocaleProvider initialLocale="en">
      <span data-testid="parent-item-name">{item?.name ?? ''}</span>
      <span data-testid="dialog-open">{open ? 'open' : 'closed'}</span>
      <ItemFormDialog
        open={open}
        onOpenChange={setOpen}
        item={item}
        onSaved={(it) => {
          saved.push(it)
          setItem(it)
        }}
      />
    </LocaleProvider>
  )
}

/** Pick a tracking mode with the closed-trigger typeahead key. */
function typeTracking(key: string) {
  fireEvent.keyDown(screen.getByTestId('stock-tracking-select'), { key })
}

/** Pick a tracking mode from the opened Radix menu (resets typeahead too). */
function pickTracking(optionText: string) {
  fireEvent.keyDown(screen.getByTestId('stock-tracking-select'), { key: 'ArrowDown' })
  const option = Array.from(document.querySelectorAll('[role="option"]')).find(
    (el) => el.textContent?.trim() === optionText
  )
  expect(option).toBeDefined()
  if (option) fireEvent.keyDown(option, { key: 'Enter' })
}

afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

describe('ItemFormDialog stock settings', () => {
  it('keeps the TRACKING_LOCKED error and draft across the parent item rerender, then saves on retry', async () => {
    const saved: InventoryItem[] = []
    const { call, updateInventoryItem, setSettingsCalls } = setFormApi({
      settingsResponse: { ok: true, settings: STORED_SETTINGS },
      setSettings: (request) => {
        if (request.tracking !== 'batch') {
          return { ok: false as const, code: 'TRACKING_LOCKED', message: 'tracking_locked: i1' }
        }
        return {
          ok: true as const,
          settings: {
            itemId: request.itemId,
            tracking: request.tracking,
            preferredSupplierId: request.preferredSupplierId ?? null,
            weightKg: request.weightKg ?? null,
          },
        }
      },
      updateItem: (request) => ({
        ...ITEM,
        name: typeof request.name === 'string' ? request.name : ITEM.name,
        sku: typeof request.sku === 'string' ? request.sku : ITEM.sku,
      }),
    })

    render(<Harness initial={ITEM} saved={saved} />)

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('lots:getItemSettings', { itemId: 'i1' })
      expect(screen.getByTestId('stock-weight-input')).toHaveValue('2.5')
      expect(screen.getByTestId('stock-tracking-select')).toHaveTextContent('Batch or lot')
      expect(screen.getByTestId('stock-preferred-supplier')).toHaveTextContent('Old Supplier')
    })

    // Edit the item + stock preferences and try a locked tracking change.
    act(() => {
      fireEvent.change(screen.getByTestId('inventory-name-input'), {
        target: { value: 'Bearing 6204 Pro' },
      })
      fireEvent.change(screen.getByTestId('stock-weight-input'), { target: { value: '3.5' } })
    })
    fireEvent.click(screen.getByTestId('stock-preferred-supplier'))
    fireEvent.click(screen.getByTestId('stock-preferred-supplier-option-sup-new'))
    typeTracking('s')
    expect(screen.getByTestId('stock-tracking-select')).toHaveTextContent('Serial number')

    fireEvent.click(screen.getByTestId('inventory-create'))

    // ItemDetailPage's setItem gives the dialog a fresh item identity; the
    // refusal, the field error and the user's draft must survive that rerender.
    await waitFor(() => {
      expect(setSettingsCalls).toHaveLength(1)
      expect(saved).toHaveLength(1)
      const alerts = Array.from(document.querySelectorAll('[role="alert"]')).filter((el) =>
        el.textContent?.includes(TRACKING_LOCKED_TEXT)
      )
      expect(alerts).toHaveLength(2)
    })
    expect(setSettingsCalls[0]).toEqual({
      itemId: 'i1',
      tracking: 'serial',
      preferredSupplierId: 'sup-new',
      weightKg: '3.5',
    })
    expect(screen.getByTestId('stock-tracking-select')).toHaveTextContent('Serial number')
    expect(screen.getByTestId('stock-preferred-supplier')).toHaveTextContent('New Supplier')
    expect(screen.getByTestId('stock-weight-input')).toHaveValue('3.5')
    expect(screen.getByTestId('parent-item-name')).toHaveTextContent('Bearing 6204 Pro')

    // Switch to an allowed tracking mode and retain the entered supplier + weight.
    pickTracking('Batch or lot')
    expect(screen.getByTestId('stock-tracking-select')).toHaveTextContent('Batch or lot')
    fireEvent.click(screen.getByTestId('inventory-create'))

    await waitFor(() => {
      expect(setSettingsCalls).toHaveLength(2)
      expect(screen.getByTestId('dialog-open')).toHaveTextContent('closed')
    })
    expect(setSettingsCalls[1]).toEqual({
      itemId: 'i1',
      tracking: 'batch',
      preferredSupplierId: 'sup-new',
      weightKg: '3.5',
    })
    expect(screen.queryByTestId('inventory-create')).toBeNull()
    expect(screen.getByTestId('parent-item-name')).toHaveTextContent('Bearing 6204 Pro')
    expect(saved).toHaveLength(2)
    expect(updateInventoryItem).toHaveBeenCalledTimes(2)
  })

  it('updates the parent item and closes on a normal full-success save', async () => {
    const saved: InventoryItem[] = []
    const { updateInventoryItem } = setFormApi({
      settingsResponse: { ok: true, settings: STORED_SETTINGS },
      updateItem: (request) => ({
        ...ITEM,
        name: typeof request.name === 'string' ? request.name : ITEM.name,
      }),
    })

    render(<Harness initial={ITEM} saved={saved} />)

    await waitFor(() =>
      expect(screen.getByTestId('stock-tracking-select')).toHaveTextContent('Batch or lot')
    )
    fireEvent.change(screen.getByTestId('inventory-name-input'), {
      target: { value: 'Bearing Renamed' },
    })
    fireEvent.click(screen.getByTestId('inventory-create'))

    await waitFor(() => {
      expect(updateInventoryItem).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'i1', name: 'Bearing Renamed' })
      )
      expect(screen.getByTestId('dialog-open')).toHaveTextContent('closed')
    })
    expect(screen.getByTestId('parent-item-name')).toHaveTextContent('Bearing Renamed')
    expect(saved).toHaveLength(1)
    expect(screen.queryByTestId('inventory-create')).toBeNull()
  })

  it.each([
    ['an error envelope', { ok: false, code: 'INTERNAL', message: 'boom' }],
    ['a misshapen success envelope', { ok: true }],
  ])(
    'shows an error and blocks save when lots:getItemSettings returns %s',
    async (_label, settingsResponse) => {
      const saved: InventoryItem[] = []
      const { call, updateInventoryItem } = setFormApi({ settingsResponse })
      render(<Harness initial={ITEM} saved={saved} />)

      await waitFor(() => {
        expect(call).toHaveBeenCalledWith('lots:getItemSettings', { itemId: 'i1' })
        expect(screen.getByRole('alert')).toHaveTextContent(SETTINGS_LOAD_FAILED)
      })
      expect(screen.getByTestId('inventory-create')).toBeDisabled()

      const form = screen.getByTestId('inventory-create').closest('form')
      expect(form).not.toBeNull()
      if (form) {
        fireEvent.keyDown(form, { key: 's', ctrlKey: true })
        fireEvent.submit(form)
      }
      expect(updateInventoryItem).not.toHaveBeenCalled()
      expect(saved).toHaveLength(0)
      expect(screen.getByTestId('dialog-open')).toHaveTextContent('open')
    }
  )
})
