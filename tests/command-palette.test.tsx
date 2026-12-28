/**
 * CommandPalette — quick actions open module routes with `{ action }`
 * params, admin-only entries are hidden from staff, global search hits
 * are grouped + keyboard-navigable and open detail routes, and the copy
 * is translated.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ErpApi } from '../src/preload'
import { CommandPalette, matchesQuery } from '../src/renderer/components/CommandPalette'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { RouteProvider, useRoute } from '../src/renderer/router'

function Probe() {
  const { route, params } = useRoute()
  return <span data-testid="probe">{`${route} ${JSON.stringify(params)}`}</span>
}

function mount(opts: {
  isAdmin: boolean
  locale?: 'id' | 'en'
  globalSearch?: ReturnType<typeof vi.fn>
}) {
  const w = window as Window & { api?: ErpApi }
  w.api = {
    globalSearch:
      opts.globalSearch ??
      vi.fn(async () => ({
        ok: true,
        groups: [
          {
            entity: 'invoice',
            hits: [
              {
                entity: 'invoice',
                id: 'inv-1',
                title: 'INV-001/2026',
                subtitle: 'PT Maju Jaya',
                status: 'posted',
                route: 'invoiceDetail',
              },
            ],
          },
          {
            entity: 'customer',
            hits: [
              {
                entity: 'customer',
                id: 'c-1',
                title: 'PT Maju Jaya',
                subtitle: 'CUST-001',
                status: null,
                route: 'customerDetail',
              },
            ],
          },
        ],
      })),
  } as unknown as ErpApi
  const onOpenChange = vi.fn()
  render(
    <LocaleProvider initialLocale={opts.locale ?? 'id'}>
      <RouteProvider initialRoute="dashboard">
        <CommandPalette
          open
          onOpenChange={onOpenChange}
          isAdmin={opts.isAdmin}
          isDark={false}
          onToggleTheme={() => {}}
          onLogout={() => {}}
        />
        <Probe />
      </RouteProvider>
    </LocaleProvider>
  )
  return { onOpenChange, api: w.api as unknown as { globalSearch: ReturnType<typeof vi.fn> } }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('CommandPalette — actions & visibility', () => {
  it('admins see Pengguna, Profil Perusahaan and Item Terhapus', async () => {
    mount({ isAdmin: true })
    expect(await screen.findByTestId('command-item-nav-users')).toHaveTextContent('Pengguna')
    expect(screen.getByTestId('command-item-nav-companyProfile')).toBeInTheDocument()
    expect(screen.getByTestId('command-item-nav-trash')).toHaveTextContent('Item Terhapus')
    expect(screen.getByTestId('command-item-nav-auditLog')).toBeInTheDocument()
  })

  it('staff never see admin-only entries (trash, users, settings, backup, audit)', async () => {
    mount({ isAdmin: false })
    await screen.findByTestId('command-palette-list')
    for (const key of ['users', 'companyProfile', 'trash', 'settings', 'backup', 'auditLog']) {
      expect(screen.queryByTestId(`command-item-nav-${key}`)).toBeNull()
    }
    expect(screen.getByTestId('command-item-nav-customers')).toBeInTheDocument()
  })

  it('"Faktur Baru" opens the sales route with { action: new, tab: invoices }', async () => {
    const { onOpenChange } = mount({ isAdmin: false })
    await userEvent.click(await screen.findByTestId('command-item-act-new-invoice'))
    expect(screen.getByTestId('probe')).toHaveTextContent('sales {"action":"new","tab":"invoices"}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('quick actions for receivables / reports use the route-param convention', async () => {
    mount({ isAdmin: false })
    await userEvent.click(await screen.findByTestId('command-item-act-receive-payment'))
    expect(screen.getByTestId('probe')).toHaveTextContent('customers {"action":"receivePayment"}')
  })

  it('filters actions by typed words (Indonesian)', async () => {
    mount({ isAdmin: false, globalSearch: vi.fn(async () => ({ ok: true, groups: [] })) })
    await userEvent.type(await screen.findByTestId('command-palette-input'), 'laba rugi')
    expect(await screen.findByTestId('command-item-act-report-pl')).toHaveTextContent(
      'Laporan Laba Rugi'
    )
    expect(screen.queryByTestId('command-item-act-new-invoice')).toBeNull()
  })

  it('is fully translated in ID mode', async () => {
    mount({ isAdmin: true })
    const dialog = await screen.findByTestId('command-palette-dialog')
    expect(within(dialog).getByText('Aksi cepat')).toBeInTheDocument()
    expect(dialog.textContent).not.toMatch(/Overview|Modules|Navigate:|Switch to Dark Mode/)
  })
})

describe('CommandPalette — global search', () => {
  it('groups hits by entity with translated status and opens the detail route with Enter', async () => {
    const { api } = mount({ isAdmin: false })
    const input = await screen.findByTestId('command-palette-input')
    await userEvent.type(input, 'maju')

    await waitFor(() => expect(api.globalSearch).toHaveBeenCalledWith({ query: 'maju', limit: 5 }))
    const invoiceGroup = await screen.findByTestId('command-group-search:invoice')
    expect(invoiceGroup).toHaveTextContent('Faktur Penjualan')
    expect(invoiceGroup).toHaveTextContent('INV-001/2026')
    expect(invoiceGroup).not.toHaveTextContent('posted')
    expect(screen.getByTestId('command-group-search:customer')).toHaveTextContent('Pelanggan')

    // First item (the invoice hit) is active → ArrowDown moves to the customer → Enter opens it.
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(screen.getByTestId('probe')).toHaveTextContent('customerDetail {"id":"c-1"}')
  })

  it('does not search for a single character', async () => {
    const { api } = mount({ isAdmin: false })
    await userEvent.type(await screen.findByTestId('command-palette-input'), 'm')
    await new Promise((r) => setTimeout(r, 300))
    expect(api.globalSearch).not.toHaveBeenCalled()
  })
})

describe('matchesQuery', () => {
  it('requires every word and ignores diacritics/case', () => {
    expect(matchesQuery({ title: 'Faktur Baru', keywords: 'invoice' }, 'faktur inv')).toBe(true)
    expect(matchesQuery({ title: 'Faktur Baru' }, 'tagihan')).toBe(false)
    expect(matchesQuery({ title: 'Pelanggan Baru' }, '')).toBe(true)
  })
})
