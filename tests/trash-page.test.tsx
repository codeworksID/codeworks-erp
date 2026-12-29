/**
 * RecentlyDeletedPage tests.
 *
 * Validates:
 *   1. Aggregates soft-deleted items across modules (Items, Customers, Suppliers, Sales, Journals).
 *   2. Displays summary metric cards (Total, 7 Days, Master Data, Transactions).
 *   3. Filter tabs isolate entity rows.
 *   4. Restore button triggers window.api.restoreTrash.
 *   5. Eye button opens the pre-deletion snapshot modal.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProvider } from '../src/renderer/auth/AuthContext'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { RouteProvider, RouteView } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'
import type { TrashItem } from '../src/shared/ipc'

const ADMIN_USER = { id: 'admin-1', username: 'root', role: 'admin' as const }
const TOKEN = 'admin-token'

const MOCK_TRASH_ITEMS: TrashItem[] = [
  {
    id: 'item-101',
    entity: 'item',
    code: 'SKU-COFFEE-01',
    name: 'Arabica Coffee 250g',
    deletedAt: Math.floor(Date.now() / 1000) - 3600,
    deletedBy: 'admin',
    canRestore: true,
    details: { sku: 'SKU-COFFEE-01', name: 'Arabica Coffee 250g', price: 75000 },
  },
  {
    id: 'cust-202',
    entity: 'customer',
    code: 'CUST-ALPHA',
    name: 'PT Alpha Global',
    deletedAt: Math.floor(Date.now() / 1000) - 7200,
    deletedBy: 'supervisor',
    canRestore: true,
    details: { code: 'CUST-ALPHA', name: 'PT Alpha Global', email: 'alpha@example.com' },
  },
  {
    id: 'je-303',
    entity: 'journal_entry',
    code: 'JE-2026-009',
    name: 'Biaya Perlengkapan Kantor',
    deletedAt: Math.floor(Date.now() / 1000) - 86400 * 10,
    deletedBy: 'accountant',
    canRestore: true,
    details: { refId: 'JE-2026-009', memo: 'Biaya Perlengkapan Kantor', amount: 500000 },
  },
  {
    id: 'sq-404',
    entity: 'sales_quote',
    code: 'QT-001/2026',
    name: 'PT Beta Sejati',
    deletedAt: Math.floor(Date.now() / 1000) - 1800,
    deletedBy: 'admin',
    canRestore: true,
    details: { documentNumber: 'QT-001/2026', customerName: 'PT Beta Sejati', status: 'draft' },
  },
  {
    id: 'so-505',
    entity: 'sales_order',
    code: 'SO-001/2026',
    name: 'PT Gamma Makmur',
    deletedAt: Math.floor(Date.now() / 1000) - 900,
    deletedBy: 'admin',
    canRestore: true,
    details: {
      documentNumber: 'SO-001/2026',
      customerName: 'PT Gamma Makmur',
      status: 'draft',
    },
  },
]

interface FakeApiOverrides {
  listTrash?: ReturnType<typeof vi.fn>
  restoreTrash?: ReturnType<typeof vi.fn>
  validateSession?: ReturnType<typeof vi.fn>
}

function buildFakeApi(overrides: FakeApiOverrides = {}): ErpApi {
  return {
    listTrash:
      overrides.listTrash ?? vi.fn(async () => ({ ok: true as const, items: MOCK_TRASH_ITEMS })),
    restoreTrash:
      overrides.restoreTrash ?? vi.fn(async () => ({ ok: true as const, success: true })),
    validateSession:
      overrides.validateSession ?? vi.fn(async () => ({ ok: true as const, user: ADMIN_USER })),
  } as unknown as ErpApi
}

function mountPage(opts: { api?: ErpApi; locale?: 'id' | 'en' } = {}) {
  const api = opts.api ?? buildFakeApi()
  const w = window as Window & { api?: ErpApi }
  w.api = api
  window.localStorage.setItem('erp.session', TOKEN)
  window.localStorage.setItem('erp.sessionUser', JSON.stringify(ADMIN_USER))
  window.localStorage.setItem('erp.sessionExpiresAt', String(Date.now() + 3600_000))

  return render(
    <LocaleProvider
      {...(opts.locale !== undefined ? { initialLocale: opts.locale } : { initialLocale: 'id' })}
    >
      <ToastRoot>
        <AuthProvider>
          <RouteProvider initialRoute="trash">
            <RouteView />
          </RouteProvider>
        </AuthProvider>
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

describe('RecentlyDeletedPage (Cross-Menu Recycle Bin)', () => {
  it('renders deleted items with translated headers and module labels', async () => {
    const api = buildFakeApi()
    mountPage({ api })

    expect(await screen.findByRole('heading', { name: 'Sampah' })).toBeInTheDocument()
    expect(screen.queryByText(/Recently Deleted/)).toBeNull()

    await waitFor(() => {
      expect(screen.getByText('SKU-COFFEE-01')).toBeInTheDocument()
      expect(screen.getByText('CUST-ALPHA')).toBeInTheDocument()
      expect(screen.getByText('JE-2026-009')).toBeInTheDocument()
    })
    expect(screen.getByText('Kode / Nomor')).toBeInTheDocument()
    expect(screen.getByText('Dihapus oleh')).toBeInTheDocument()
    // Module chips carry counts; entity badges are translated.
    expect(screen.getByTestId('trash-filter-customer')).toHaveTextContent('Pelanggan')
    expect(screen.getAllByText('Entri Jurnal').length).toBeGreaterThan(0)

    expect(api.listTrash).toHaveBeenCalled()
  })

  it('says so when older deletions are left out', async () => {
    const all = buildFakeApi()
    const { unmount } = mountPage({ api: all })
    await screen.findByText('SKU-COFFEE-01')
    expect(screen.queryByTestId('trash-older-left-out')).toBeNull()
    unmount()

    mountPage({
      api: buildFakeApi({
        listTrash: vi.fn(async () => ({
          ok: true as const,
          items: MOCK_TRASH_ITEMS,
          olderLeftOut: true,
        })),
      }),
    })
    expect(await screen.findByTestId('trash-older-left-out')).toHaveTextContent('Log Audit')
  })

  it('filters by module chip', async () => {
    const user = userEvent.setup()
    const api = buildFakeApi()
    mountPage({ api })

    await waitFor(() => {
      expect(screen.getByText('SKU-COFFEE-01')).toBeInTheDocument()
    })

    await user.click(screen.getByTestId('trash-filter-customer'))

    await waitFor(() => {
      expect(screen.getByText('CUST-ALPHA')).toBeInTheDocument()
      expect(screen.queryByText('SKU-COFFEE-01')).not.toBeInTheDocument()
      expect(screen.queryByText('JE-2026-009')).not.toBeInTheDocument()
    })
  })

  it('restore asks for confirmation, then calls trash:restore', async () => {
    const user = userEvent.setup()
    const api = buildFakeApi({
      restoreTrash: vi.fn(async () => ({ ok: true as const, restored: true })),
    })
    mountPage({ api })

    await user.click(await screen.findByTestId('trash-restore-item-101'))
    expect(api.restoreTrash).not.toHaveBeenCalled()
    await user.click(await screen.findByTestId('trash-restore-confirm-confirm'))

    await waitFor(() =>
      expect(api.restoreTrash).toHaveBeenCalledWith({ entity: 'item', id: 'item-101' })
    )
    expect(await screen.findByText('Data berhasil dipulihkan')).toBeInTheDocument()
  })

  it('a restore conflict is explained in plain language', async () => {
    const user = userEvent.setup()
    const api = buildFakeApi({
      restoreTrash: vi.fn(async () => ({
        ok: false as const,
        error: 'restore_conflict: another active record already uses code "CUST-ALPHA"',
      })),
    })
    mountPage({ api })
    await user.click(await screen.findByTestId('trash-restore-cust-202'))
    await user.click(await screen.findByTestId('trash-restore-confirm-confirm'))
    expect(await screen.findByText(/Kode yang sama sudah dipakai/)).toBeInTheDocument()
  })

  it('lists deleted sales quotes and orders with their own module chips', async () => {
    const api = buildFakeApi()
    mountPage({ api })

    await waitFor(() => {
      expect(screen.getByText('QT-001/2026')).toBeInTheDocument()
      expect(screen.getByText('SO-001/2026')).toBeInTheDocument()
    })
    expect(screen.getByTestId('trash-filter-sales_quote')).toHaveTextContent('Penawaran Penjualan')
    expect(screen.getByTestId('trash-filter-sales_order')).toHaveTextContent('Pesanan Penjualan')
  })

  it('filters down to deleted sales orders via their module chip', async () => {
    const user = userEvent.setup()
    const api = buildFakeApi()
    mountPage({ api })

    await waitFor(() => expect(screen.getByText('SO-001/2026')).toBeInTheDocument())
    await user.click(screen.getByTestId('trash-filter-sales_order'))

    await waitFor(() => {
      expect(screen.getByText('SO-001/2026')).toBeInTheDocument()
      expect(screen.queryByText('QT-001/2026')).not.toBeInTheDocument()
      expect(screen.queryByText('JE-2026-009')).not.toBeInTheDocument()
    })
  })

  it('restores a deleted sales quote through trash:restore', async () => {
    const user = userEvent.setup()
    const api = buildFakeApi({
      restoreTrash: vi.fn(async () => ({ ok: true as const, restored: true })),
    })
    mountPage({ api })

    await user.click(await screen.findByTestId('trash-restore-sq-404'))
    expect(api.restoreTrash).not.toHaveBeenCalled()
    await user.click(await screen.findByTestId('trash-restore-confirm-confirm'))

    await waitFor(() =>
      expect(api.restoreTrash).toHaveBeenCalledWith({ entity: 'sales_quote', id: 'sq-404' })
    )
  })

  it('explains restore_party_deleted in plain language for sales documents', async () => {
    const user = userEvent.setup()
    const api = buildFakeApi({
      restoreTrash: vi.fn(async () => ({
        ok: false as const,
        error: 'restore_party_deleted: restore the customer first',
      })),
    })
    mountPage({ api })
    await user.click(await screen.findByTestId('trash-restore-so-505'))
    await user.click(await screen.findByTestId('trash-restore-confirm-confirm'))
    expect(
      await screen.findByText(
        'Pelanggan atau pemasok dokumen ini sudah dihapus. Pulihkan terlebih dahulu.'
      )
    ).toBeInTheDocument()
  })

  it('opens a readable snapshot dialog', async () => {
    const user = userEvent.setup()
    const api = buildFakeApi()
    mountPage({ api })

    await user.click(await screen.findByTestId('trash-snapshot-item-101'))

    const snap = await screen.findByTestId('trash-snapshot')
    expect(screen.getByText('Data sebelum dihapus')).toBeInTheDocument()
    expect(snap).toHaveTextContent('Arabica Coffee 250g')
    // Field labels are translated, not raw JSON keys.
    expect(snap).toHaveTextContent('Nama')
    expect(snap).not.toHaveTextContent('{')
  })

  it('shows a light empty state', async () => {
    const api = buildFakeApi({ listTrash: vi.fn(async () => ({ ok: true as const, items: [] })) })
    mountPage({ api })
    expect(await screen.findByText('Belum ada data yang dihapus')).toBeInTheDocument()
    expect(screen.queryByTestId('trash-filter-all')).toBeNull()
  })
})
