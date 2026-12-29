/**
 * LotsDialog (src/renderer/components/documents/LotsDialog.tsx) — stock
 * tracking TODO 11.
 *
 * Covers: in-mode Save stays disabled until the entered lots add up to the
 * line qty; out-mode rows are pre-filled from `lots:suggest`; a serial line
 * whose qty is not 1 shows the serial-qty message and keeps Save disabled.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LotsDialog, type LotsEntry } from '../src/renderer/components/documents/LotsDialog'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import type { ErpApi } from '../src/shared/erp-api'

const ITEM = 'item-batch'
const SERIAL_ITEM = 'item-serial'
const WAREHOUSE = 'wh-1'

function lotRow(over: Record<string, unknown> = {}) {
  return {
    id: `lot-${Math.random().toString(36).slice(2, 8)}`,
    itemId: ITEM,
    sku: 'WIDGET',
    itemName: 'Widget',
    lotNo: 'LOT-A',
    expiryDate: null,
    mfgDate: null,
    qty: '10.0000',
    status: 'ok',
    ...over,
  }
}

interface FakeApiOptions {
  suggest?: (request: Record<string, unknown>) => unknown
  list?: (request: Record<string, unknown>) => unknown
  settings?: (request: Record<string, unknown>) => unknown
}

function installFakeApi(options: FakeApiOptions = {}) {
  const calls: Array<{ channel: string; request: unknown }> = []
  const setDocumentLots = vi.fn(async (_request: unknown) => ({ ok: true as const, lots: [] }))
  const api = {
    call: async (channel: string, request: unknown) => {
      calls.push({ channel, request })
      switch (channel) {
        case 'lots:suggest':
          return (
            options.suggest?.(request as Record<string, unknown>) ?? {
              ok: true,
              allocations: [],
              shortQty: '0',
            }
          )
        case 'lots:list':
          return (
            options.list?.(request as Record<string, unknown>) ?? {
              ok: true,
              lots: [lotRow()],
            }
          )
        case 'lots:getItemSettings':
          return (
            options.settings?.(request as Record<string, unknown>) ?? {
              ok: true,
              settings: {
                itemId: ITEM,
                tracking: 'batch',
                preferredSupplierId: null,
                weightKg: null,
              },
            }
          )
        case 'lots:forDocument':
          return { ok: true, lots: [] }
        case 'lots:setDocumentLots':
          return setDocumentLots(request)
        default:
          return { ok: false, code: 'NOT_IMPLEMENTED', message: channel }
      }
    },
  }
  ;(window as unknown as { api: unknown }).api = api as unknown as ErpApi
  return { calls, setDocumentLots }
}

function renderDialog(props: Partial<Parameters<typeof LotsDialog>[0]> = {}) {
  const onOpenChange = vi.fn()
  const onChange = vi.fn()
  const onClose = vi.fn()
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <LotsDialog
          docType="goods_receipt"
          docId="doc-1"
          lineId="line-1"
          itemId={ITEM}
          warehouseId={WAREHOUSE}
          qty="10"
          direction="in"
          tracking="batch"
          value={[]}
          onChange={onChange}
          onClose={onClose}
          {...props}
        />
      </ToastRoot>
    </LocaleProvider>
  )
  return { onChange, onClose, onOpenChange }
}

const qtyInput = (index: number) => screen.getByTestId(`lots-row-qty-${index}`) as HTMLInputElement
const lotInput = (index: number) =>
  screen.getByTestId(`lots-row-lotNo-${index}`) as HTMLInputElement
const saveButton = () => screen.getByTestId('lots-save') as HTMLButtonElement

function setQty(index: number, value: string) {
  fireEvent.change(qtyInput(index), { target: { value } })
}

function setLot(index: number, value: string) {
  fireEvent.change(lotInput(index), { target: { value } })
}

describe('LotsDialog in mode', () => {
  it('keeps Save disabled until the entered lots equal the line qty', async () => {
    installFakeApi()
    renderDialog({ qty: '10', direction: 'in', tracking: 'batch' })

    // One empty row is seeded; nothing entered yet.
    expect(saveButton().disabled).toBe(true)
    expect(screen.getByTestId('lots-error')).toBeTruthy()
    expect(screen.getByTestId('lots-total').textContent).toContain('Entered 0 of 10')

    // A lot number but a wrong total still cannot save.
    await act(async () => {
      setLot(0, 'LOT-A')
      setQty(0, '4')
    })
    expect(saveButton().disabled).toBe(true)
    expect(screen.getByTestId('lots-error').textContent).toContain('add up to 4')

    // A second row bringing the total to the line qty enables Save.
    fireEvent.click(screen.getByTestId('lots-add-row'))
    await act(async () => {
      setLot(1, 'LOT-B')
      setQty(1, '6')
    })
    await waitFor(() => expect(screen.queryByTestId('lots-error')).toBeNull())
    expect(saveButton().disabled).toBe(false)
    expect(screen.getByTestId('lots-total').textContent).toContain('Entered 10 of 10')
  })

  it('saves the whole document through lots:setDocumentLots and reports the entries', async () => {
    const { setDocumentLots } = installFakeApi()
    const { onChange, onClose } = renderDialog({ qty: '10', direction: 'in' })

    await act(async () => {
      setLot(0, 'LOT-A')
      setQty(0, '10')
    })
    await waitFor(() => expect(saveButton().disabled).toBe(false))

    fireEvent.click(saveButton())
    await waitFor(() => expect(setDocumentLots).toHaveBeenCalledTimes(1))

    const request = setDocumentLots.mock.calls[0]?.[0] as {
      docType: string
      docId: string
      lines: Array<{ lineId: string; lots: LotsEntry[] }>
    }
    expect(request).toMatchObject({ docType: 'goods_receipt', docId: 'doc-1' })
    expect(request.lines).toEqual([
      {
        lineId: 'line-1',
        lots: [{ lotNo: 'LOT-A', qty: '10', expiryDate: null, mfgDate: null }],
      },
    ])
    expect(onChange).toHaveBeenCalledWith([
      { lotNo: 'LOT-A', qty: '10', expiryDate: null, mfgDate: null },
    ])
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('rejects a duplicate lot number and keeps Save disabled', async () => {
    installFakeApi()
    renderDialog({ qty: '10', direction: 'in' })
    await act(async () => {
      setLot(0, 'LOT-A')
      setQty(0, '5')
    })
    fireEvent.click(screen.getByTestId('lots-add-row'))
    await act(async () => {
      setLot(1, 'LOT-A')
      setQty(1, '5')
    })
    await waitFor(() => expect(screen.getByTestId('lots-error').textContent).toContain('LOT-A'))
    expect(saveButton().disabled).toBe(true)
  })
})

describe('LotsDialog out mode', () => {
  it('pre-fills its rows from lots:suggest and lists lots from lots:list', async () => {
    const { calls } = installFakeApi({
      suggest: () => ({
        ok: true,
        allocations: [
          { lotId: 'lot-1', lotNo: 'LOT-OLD', expiryDate: '2026-01-01', qty: '6.0000' },
          { lotId: 'lot-2', lotNo: 'LOT-NEW', expiryDate: '2027-01-01', qty: '4.0000' },
        ],
        shortQty: '0',
      }),
      list: () => ({
        ok: true,
        lots: [
          lotRow({ id: 'lot-1', lotNo: 'LOT-OLD', qty: '6.0000', expiryDate: '2026-01-01' }),
          lotRow({ id: 'lot-2', lotNo: 'LOT-NEW', qty: '4.0000', expiryDate: '2027-01-01' }),
        ],
      }),
    })
    renderDialog({ direction: 'out', qty: '10' })

    await waitFor(() => expect(screen.getByTestId('lots-row-1')).toBeTruthy())
    expect(calls.some((c) => c.channel === 'lots:suggest')).toBe(true)
    expect(calls.some((c) => c.channel === 'lots:list')).toBe(true)

    // Both suggested lots are pre-filled, in FEFO order, and add up to 10.
    const picker0 = screen.getByTestId('lots-row-lotNo-0') as HTMLSelectElement
    const picker1 = screen.getByTestId('lots-row-lotNo-1') as HTMLSelectElement
    expect(picker0.value).toBe('LOT-OLD')
    expect(picker1.value).toBe('LOT-NEW')
    expect(screen.getByTestId('lots-total').textContent).toContain('Entered 10 of 10')
    await waitFor(() => expect(saveButton().disabled).toBe(false))
  })

  it('flags an expired lot with a red badge but still lets it be picked', async () => {
    installFakeApi({
      suggest: () => ({
        ok: true,
        allocations: [
          { lotId: 'lot-1', lotNo: 'LOT-OLD', expiryDate: '2020-01-01', qty: '10.0000' },
        ],
        shortQty: '0',
      }),
      list: () => ({
        ok: true,
        lots: [
          lotRow({
            id: 'lot-1',
            lotNo: 'LOT-OLD',
            qty: '10.0000',
            expiryDate: '2020-01-01',
            status: 'expired',
          }),
        ],
      }),
    })
    renderDialog({ direction: 'out', qty: '10' })

    await waitFor(() => expect(screen.getByTestId('lots-row-expired-0')).toBeTruthy())
    expect(screen.getByTestId('lots-row-expired-0').textContent).toContain('Expired')
    // Warn-only: the expired lot still saves.
    await waitFor(() => expect(saveButton().disabled).toBe(false))
  })

  it('does not re-fetch the suggestion after the operator clears every row', async () => {
    const { calls } = installFakeApi({
      suggest: () => ({
        ok: true,
        allocations: [{ lotId: 'lot-1', lotNo: 'LOT-OLD', expiryDate: null, qty: '10.0000' }],
        shortQty: '0',
      }),
    })
    renderDialog({ direction: 'out', qty: '10' })
    await waitFor(() => expect(screen.getByTestId('lots-row-0')).toBeTruthy())

    fireEvent.click(screen.getByTestId('lots-row-remove-0'))
    await waitFor(() => expect(screen.getByTestId('lots-empty')).toBeTruthy())
    expect(calls.filter((c) => c.channel === 'lots:suggest')).toHaveLength(1)
    expect(saveButton().disabled).toBe(true)
  })
})

describe('LotsDialog serial mode', () => {
  it('shows the serial-qty message for a qty-2 entry and keeps Save disabled', async () => {
    const { setDocumentLots } = installFakeApi({
      settings: () => ({
        ok: true,
        settings: {
          itemId: SERIAL_ITEM,
          tracking: 'serial',
          preferredSupplierId: null,
          weightKg: null,
        },
      }),
      list: () => ({
        ok: true,
        lots: [
          lotRow({ id: 'lot-1', lotNo: 'SN-1', qty: '2.0000' }),
          lotRow({ id: 'lot-2', lotNo: 'SN-2', qty: '1.0000' }),
        ],
      }),
    })
    // A malformed entry: one serial row carrying two units (what main
    // rejects with SERIAL_QTY).
    renderDialog({
      itemId: SERIAL_ITEM,
      direction: 'out',
      tracking: 'serial',
      qty: '2',
      value: [{ lotNo: 'SN-1', qty: '2', expiryDate: null, mfgDate: null }],
    })

    await waitFor(() => expect(screen.getByTestId('lots-row-0')).toBeTruthy())
    expect(qtyInput(0).value).toBe('2')
    expect(qtyInput(0).disabled).toBe(true)
    await waitFor(() =>
      expect(screen.getByTestId('lots-error').textContent).toContain('quantity 1')
    )
    expect(saveButton().disabled).toBe(true)

    // Even picking the second serial cannot rescue the bad row.
    fireEvent.change(screen.getByTestId('lots-row-lotNo-0'), { target: { value: 'SN-2' } })
    await waitFor(() => expect(screen.getByTestId('lots-error')).toBeTruthy())
    expect(saveButton().disabled).toBe(true)
    expect(setDocumentLots).not.toHaveBeenCalled()
  })

  it('shows the serial-qty message when a serial line quantity is fractional', async () => {
    installFakeApi()
    renderDialog({ itemId: SERIAL_ITEM, direction: 'in', tracking: 'serial', qty: '1.5' })

    await waitFor(() => expect(screen.getByTestId('lots-error')).toBeTruthy())
    expect(screen.getByTestId('lots-error').textContent).toContain('whole number')
    expect(saveButton().disabled).toBe(true)
  })

  it('saves two serial rows of one unit each', async () => {
    const { setDocumentLots } = installFakeApi()
    renderDialog({ itemId: SERIAL_ITEM, direction: 'in', tracking: 'serial', qty: '2' })

    await waitFor(() => expect(screen.getByTestId('lots-row-0')).toBeTruthy())
    fireEvent.click(screen.getByTestId('lots-add-row'))
    await act(async () => {
      setLot(0, 'SN-1')
      setLot(1, 'SN-2')
    })
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    expect(qtyInput(0).value).toBe('1')
    expect(qtyInput(1).value).toBe('1')

    fireEvent.click(saveButton())
    await waitFor(() => expect(setDocumentLots).toHaveBeenCalledTimes(1))
    const request = setDocumentLots.mock.calls[0]?.[0] as {
      lines: Array<{ lots: LotsEntry[] }>
    }
    expect(request.lines[0]?.lots).toEqual([
      { lotNo: 'SN-1', qty: '1', expiryDate: null, mfgDate: null },
      { lotNo: 'SN-2', qty: '1', expiryDate: null, mfgDate: null },
    ])
  })
})
