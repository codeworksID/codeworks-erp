/**
 * Post-merge UAT (plan post-merge-uat): the purchase-request screen only
 * offers Submit, Delete and Cancel on a request to the person who asked
 * for it and to an administrator. Everyone still sees every request.
 */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const authState: { user: { id: string; username: string; role: 'admin' | 'user' } | null } = {
  user: null,
}

vi.mock('@renderer/auth/AuthContext', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/renderer/auth/AuthContext')>()
  return { ...real, useOptionalAuth: () => ({ user: authState.user }) }
})

const { RequestsTab } = await import('../../src/renderer/pages/purchasing/RequestsTab')
const { LocaleProvider } = await import('../../src/renderer/i18n/LocaleProvider')

function mount() {
  render(
    <LocaleProvider initialLocale="en">
      <RequestsTab suppliers={[]} />
    </LocaleProvider>
  )
}

function request(over: Record<string, unknown>) {
  return {
    id: 'pr-1',
    documentNumber: 'PR-001/2026',
    status: 'draft',
    requestedByUserId: 'u-ani',
    requestedByName: 'ani',
    createdAtUtc: 1_780_000_000,
    neededByUtc: null,
    note: null,
    estimatedTotal: '60000',
    decidedByName: null,
    decidedAtUtc: null,
    decisionNote: null,
    purchaseOrderId: null,
    purchaseOrderNumber: null,
    lines: [
      {
        id: 'l1',
        itemId: 'i1',
        sku: 'KOPI',
        name: 'Kopi',
        uom: 'pcs',
        qty: '2',
        estUnitCost: '30000',
        note: null,
      },
    ],
    ...over,
  }
}

const rows = [
  request({ id: 'pr-ani-draft', documentNumber: 'PR-001/2026' }),
  request({
    id: 'pr-ani-sub',
    documentNumber: 'PR-002/2026',
    status: 'submitted',
  }),
  request({
    id: 'pr-budi-draft',
    documentNumber: 'PR-003/2026',
    requestedByUserId: 'u-budi',
    requestedByName: 'budi',
  }),
]

beforeEach(() => {
  const call = vi.fn(async (channel: string) => {
    if (channel === 'purchaseRequests:list') return { ok: true, requests: rows }
    if (channel === 'purchaseRequests:getConfig') return { ok: true, autoApproveLimit: null }
    return { ok: true }
  })
  ;(window as unknown as { api: unknown }).api = {
    call,
    listInventoryItems: vi.fn(async () => ({ ok: true, items: [] })),
  }
})

afterEach(() => {
  authState.user = null
  vi.restoreAllMocks()
})

async function openRow(number: string) {
  const row = await screen.findByTestId(`request-row-${number}`)
  await userEvent.click(row)
  // The action row is the next table row.
  return row.nextElementSibling as HTMLElement
}

describe('UAT: purchase request actions follow the requester', () => {
  it("a regular user sees every request but no actions on someone else's", async () => {
    authState.user = { id: 'u-budi', username: 'budi', role: 'user' }
    mount()
    const other = await openRow('PR-001/2026')
    expect(within(other).queryByTestId('request-submit')).toBeNull()
    expect(within(other).queryByRole('button', { name: /^delete$/i })).toBeNull()

    const otherSubmitted = await openRow('PR-002/2026')
    expect(within(otherSubmitted).queryByRole('button', { name: /cancel request/i })).toBeNull()

    const own = await openRow('PR-003/2026')
    expect(within(own).getByTestId('request-submit')).toBeTruthy()
    expect(within(own).getByRole('button', { name: /^delete$/i })).toBeTruthy()
  })

  it('an administrator gets the actions on every request', async () => {
    authState.user = { id: 'u-root', username: 'root', role: 'admin' }
    mount()
    const draft = await openRow('PR-001/2026')
    expect(within(draft).getByTestId('request-submit')).toBeTruthy()
    const submitted = await openRow('PR-002/2026')
    expect(within(submitted).getByTestId('request-approve')).toBeTruthy()
    expect(within(submitted).getByRole('button', { name: /cancel request/i })).toBeTruthy()
    expect(screen.getAllByTestId(/^request-row-/)).toHaveLength(3)
  })
})
