/**
 * Topbar notifications bell: attention badge, popover list with
 * translated titles, click-through to detail routes, quiet fallback when
 * the channel is unavailable.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NotificationsBell } from '../src/renderer/components/notifications/NotificationsBell'
import {
  attentionCount,
  sortNotifications,
} from '../src/renderer/components/notifications/NotificationsList'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { RouteProvider, useRoute } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'
import type { Notification } from '../src/shared/ipc'

const LIST: Notification[] = [
  {
    kind: 'lowStock',
    severity: 'warning',
    count: 2,
    total: null,
    entries: [
      {
        id: 'it-1',
        refType: 'item',
        label: 'Kopi',
        sublabel: 'SKU-1',
        amount: null,
        dateUtc: null,
        days: null,
        qty: '3.0000',
      },
    ],
  },
  {
    kind: 'staleDrafts',
    severity: 'info',
    count: 4,
    total: null,
    entries: [],
  },
  {
    kind: 'overdueInvoices',
    severity: 'critical',
    count: 1,
    total: '750000.0000',
    entries: [
      {
        id: 'inv-1',
        refType: 'sales_invoice',
        label: 'INV-001/2026',
        sublabel: 'PT Maju',
        amount: '750000.0000',
        dateUtc: 1,
        days: 12,
      },
    ],
  },
]

function Probe() {
  const { route, params } = useRoute()
  return <span data-testid="route-probe">{`${route}:${params.id ?? ''}`}</span>
}

function mount(api: unknown) {
  ;(window as unknown as { api?: unknown }).api = api
  render(
    <LocaleProvider initialLocale="id">
      <RouteProvider initialRoute="dashboard">
        <NotificationsBell />
        <Probe />
      </RouteProvider>
    </LocaleProvider>
  )
}

afterEach(() => vi.restoreAllMocks())

describe('notifications helpers', () => {
  it('counts warning + critical only and sorts most severe first', () => {
    expect(attentionCount(LIST)).toBe(3)
    expect(sortNotifications(LIST).map((n) => n.kind)).toEqual([
      'overdueInvoices',
      'lowStock',
      'staleDrafts',
    ])
  })
})

describe('NotificationsBell', () => {
  it('shows a badge and lists translated groups; an entry opens its document', async () => {
    const listNotifications = vi.fn(async () => ({
      ok: true as const,
      generatedAt: 1,
      notifications: LIST,
    }))
    mount({ listNotifications } as unknown as Partial<ErpApi>)
    expect(await screen.findByTestId('notifications-bell-badge')).toHaveTextContent('3')
    await userEvent.click(screen.getByTestId('notifications-bell'))
    const popover = await screen.findByTestId('notifications-popover')
    expect(popover).toHaveTextContent('1 faktur lewat jatuh tempo')
    expect(popover).toHaveTextContent('2 barang stoknya menipis')
    expect(popover).toHaveTextContent('sisa 3')
    expect(popover).toHaveTextContent('4 draf lebih dari 7 hari')
    await userEvent.click(screen.getByTestId('notification-entry-inv-1'))
    expect(screen.getByTestId('route-probe')).toHaveTextContent('invoiceDetail:inv-1')
    await waitFor(() =>
      expect(screen.queryByTestId('notifications-popover')).not.toBeInTheDocument()
    )
  })

  it('"Lihat semua" goes to the module list', async () => {
    const listNotifications = vi.fn(async () => ({
      ok: true as const,
      generatedAt: 1,
      notifications: LIST,
    }))
    mount({ listNotifications } as unknown as Partial<ErpApi>)
    await userEvent.click(await screen.findByTestId('notifications-bell'))
    await userEvent.click(await screen.findByTestId('notification-more-lowStock'))
    expect(screen.getByTestId('route-probe')).toHaveTextContent('inventory:')
  })

  it('renders quietly without the channel (no badge, empty state)', async () => {
    mount({} as Partial<ErpApi>)
    await userEvent.click(screen.getByTestId('notifications-bell'))
    expect(await screen.findByTestId('bell-notifications-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('notifications-bell-badge')).not.toBeInTheDocument()
  })
})
