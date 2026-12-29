/** The till: a barcode nobody knows must not spoil the scans after it. */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { PosPage } from '../src/renderer/pages/pos/PosPage'

const ITEM = {
  id: 'i1',
  sku: 'KOPI',
  barcode: '899100',
  name: 'Kopi',
  uom: 'pcs',
  sellPrice: '5000',
  itemType: 'stock',
  onHand: '10',
}

afterEach(() => {
  delete (window as unknown as { api?: unknown }).api
})

function mount() {
  const queries: string[] = []
  const call = vi.fn(async (channel: string, request: { query?: string }) => {
    if (channel === 'pos:currentShift') {
      return { ok: true, shift: { id: 's', number: 'SHIFT-1', salesCount: 0, salesTotal: '0' } }
    }
    if (channel === 'pos:findItems') {
      queries.push(request.query ?? '')
      if (request.query === 'BOOM') throw new Error('disk')
      return { ok: true, items: request.query === '899100' ? [ITEM] : [] }
    }
    if (channel === 'pos:scannerStatus') return { ok: true, supported: false, devices: [] }
    return { ok: false, code: 'X', message: 'x' }
  })
  const none = vi.fn(async () => ({ ok: false, settings: [] }))
  ;(window as unknown as { api: unknown }).api = new Proxy({} as Record<string, unknown>, {
    get: (_t, prop) => (prop === 'then' ? undefined : prop === 'call' ? call : none),
  })
  render(
    <LocaleProvider initialLocale="en">
      <ToastRoot>
        <PosPage />
      </ToastRoot>
    </LocaleProvider>
  )
  return queries
}

it('the scan after an unknown or failed one replaces it', async () => {
  const queries = mount()
  const box = await screen.findByTestId('pos-scan')
  await userEvent.click(box)
  await userEvent.keyboard('000111{Enter}')
  expect((await screen.findAllByText(/000111/)).length).toBeGreaterThan(0)
  expect(box).toHaveFocus()
  await userEvent.keyboard('BOOM{Enter}')
  await waitFor(() => expect(queries).toContain('BOOM'))
  await userEvent.keyboard('899100{Enter}')
  expect(await screen.findByTestId('pos-qty-KOPI')).toHaveTextContent('1')
  expect(queries).toEqual(['000111', 'BOOM', '899100'])
  expect(box).toHaveValue('')
})
