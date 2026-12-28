/**
 * BomsTab (manufacturing screens): the bills-of-materials table renders
 * every recipe `boms:list` returns with its component count, and a failing
 * `boms:list` shows the tab's error state instead of crashing it.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { BomsTab } from '../src/renderer/pages/manufacturing/BomsTab'
import type { BomSummary } from '../src/renderer/pages/manufacturing/manufacturingShared'

type W = { api?: Record<string, unknown> }

const BOMS: BomSummary[] = [
  {
    id: 'bom-1',
    itemId: 'i-finished',
    sku: 'BRG-JADI-1',
    itemName: 'Bearing assembly',
    uom: 'pcs',
    outputQty: '1.0000',
    labourCost: '25000.0000',
    overheadCost: '7500.0000',
    isActive: true,
    lineCount: 3,
  },
]

/** `window.api` whose `call` answers `boms:list` with `listResult`. */
function setApi(listResult: unknown) {
  const call = vi.fn(async (channel: string) => {
    if (channel === 'boms:list') return listResult
    throw new Error(`unexpected channel ${channel}`)
  })
  ;(window as unknown as W).api = { call }
  return call
}

function mount() {
  return render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <BomsTab />
      </ToastRoot>
    </LocaleProvider>
  )
}

afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

describe('BomsTab', () => {
  it('lists the bill of materials with its sku and component count', async () => {
    const call = setApi({ ok: true, boms: BOMS })
    mount()

    await waitFor(() => expect(call).toHaveBeenCalledWith('boms:list', {}))
    // The one recipe shows: its sku and the number of components it holds.
    expect(await screen.findByTestId('bom-sku-0')).toHaveTextContent('BRG-JADI-1')
    expect(screen.getByText('Bearing assembly')).toBeInTheDocument()
    expect(screen.getByTestId('bom-lines-0')).toHaveTextContent('3')
    expect(screen.getByTestId('bom-status-active')).toHaveTextContent('Active')
    expect(screen.getByTestId('boms-count')).toHaveTextContent('1')
    expect(screen.queryByTestId('boms-error')).toBeNull()
  })

  it('asks for the inactive recipes too once the switch is on', async () => {
    const call = setApi({ ok: true, boms: BOMS })
    mount()

    await waitFor(() => expect(call).toHaveBeenCalledWith('boms:list', {}))
    fireEvent.click(screen.getByTestId('boms-include-inactive'))

    await waitFor(() => expect(call).toHaveBeenCalledWith('boms:list', { includeInactive: true }))
  })

  it('shows the error state when boms:list is refused', async () => {
    const call = setApi({ ok: false, code: 'NOT_FOUND', message: 'x' })
    mount()

    await waitFor(() => expect(call).toHaveBeenCalledWith('boms:list', {}))
    // The refusal reaches the tab's own alert as translated copy, not a crash.
    expect(await screen.findByTestId('boms-error')).toBeInTheDocument()
    expect(screen.getByTestId('boms-error')).toHaveTextContent('That record no longer exists.')
    expect(screen.getByTestId('boms-error')).toHaveAttribute('role', 'alert')
    // No rows, and no empty state contradicting the banner.
    expect(screen.queryByTestId('bom-sku-0')).toBeNull()
    expect(screen.queryByTestId('data-table-scroll')).toBeNull()
    expect(screen.queryByText('No bills of materials yet')).toBeNull()
    // A retry after the refusal succeeds: the banner goes and rows appear.
    setApi({ ok: true, boms: BOMS })
    fireEvent.click(screen.getByTestId('boms-reload'))

    await waitFor(() => expect(screen.getByTestId('bom-sku-0')).toHaveTextContent('BRG-JADI-1'))
    expect(screen.queryByTestId('boms-error')).toBeNull()
  })
})
