/**
 * AuditLogPage tests (plan todo 30).
 *
 * Covers the brief's five cases:
 *   (a) non-admin user → 403 toast + redirect to dashboard
 *   (b) admin user → rows render in the DataTable
 *   (c) entity filter → audit:list called with the entity payload
 *   (d) CSV export button fires (ReportToolbar reuse)
 *   (e) "View raw" dialog opens with the pretty JSON
 *
 * `window.api` is mutated onto the test window (never reassigned —
 * see learnings.md T17 gotcha 3). The fake ErpApi is built per-case so
 * `mockResolvedValueOnce` queues line up with the renderer's calls.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProvider } from '../src/renderer/auth/AuthContext'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { RouteProvider, RouteView } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'

const ADMIN_USER = { id: 'admin-1', username: 'root', role: 'admin' as const }
const STAFF_USER = { id: 'staff-1', username: 'staff', role: 'user' as const }
const TOKEN = 'admin-token'

interface FakeApiOverrides {
  auditList?: ReturnType<typeof vi.fn>
  auditListEntities?: ReturnType<typeof vi.fn>
  validateSession?: ReturnType<typeof vi.fn>
}

function buildFakeApi(overrides: FakeApiOverrides = {}): ErpApi {
  return {
    auditList:
      overrides.auditList ?? vi.fn(async () => ({ ok: true as const, rows: [], total: 0 })),
    auditListEntities:
      overrides.auditListEntities ?? vi.fn(async () => ({ ok: true as const, entities: [] })),
    validateSession:
      overrides.validateSession ?? vi.fn(async () => ({ ok: true as const, user: ADMIN_USER })),
  } as unknown as ErpApi
}

/** Build an API whose `validateSession` returns the user under test. */
function buildApiForUser(
  user: { id: string; username: string; role: 'admin' | 'user' },
  overrides: FakeApiOverrides = {}
): ErpApi {
  return buildFakeApi({
    ...overrides,
    validateSession: vi.fn(async () => ({ ok: true as const, user })),
  })
}

function mountPage(opts: {
  locale?: 'id' | 'en'
  api?: ErpApi
  user?: { id: string; username: string; role: 'admin' | 'user' } | null
}) {
  const user = opts.user ?? ADMIN_USER
  // Default to an API whose validateSession returns the user under
  // test (matches the behaviour the AuthContext expects when it
  // re-hydrates from localStorage on boot).
  const api = opts.api ?? buildApiForUser(user)
  const w = window as Window & { api?: ErpApi }
  w.api = api
  window.localStorage.setItem('erp.session', TOKEN)
  window.localStorage.setItem('erp.sessionUser', JSON.stringify(user))
  window.localStorage.setItem('erp.sessionExpiresAt', String(Date.now() + 3600_000))

  return render(
    <LocaleProvider {...(opts.locale !== undefined ? { initialLocale: opts.locale } : {})}>
      <ToastRoot>
        <AuthProvider>
          <RouteProvider initialRoute="auditLog">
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

describe('AuditLogPage — admin gate (todo 30a)', () => {
  it('non-admin user is redirected to the dashboard + a 403 toast appears', async () => {
    const api = buildApiForUser(STAFF_USER)
    mountPage({
      api,
      user: STAFF_USER,
      locale: 'en',
    })

    // Wait for the redirect to settle.
    await waitFor(() => {
      expect(document.querySelector('[data-testid="route-view-dashboard"]')).toBeInTheDocument()
    })

    // 403 toast was rendered with the destructive variant.
    await waitFor(() => {
      expect(screen.queryByText('Access denied')).toBeInTheDocument()
    })

    // The audit page itself never mounted its DataTable.
    expect(screen.queryByTestId('audit-log-page')).toBeNull()

    // The audit handler was NEVER called server-side (the page
    // shouldn't have fetched anything for a non-admin).
    expect(api.auditList).not.toHaveBeenCalled()
    expect(api.auditListEntities).not.toHaveBeenCalled()
  })

  it('admin user renders the audit log page with rows', async () => {
    const api = buildFakeApi({
      auditList: vi.fn(async () => ({
        ok: true as const,
        rows: [
          {
            id: 'a-1',
            actorUserId: 'admin-1',
            actorUsername: 'root',
            entity: 'users',
            entityId: 'u-1',
            action: 'create',
            beforeJson: null,
            afterJson: JSON.stringify({ id: 'u-1', username: 'alice' }),
            tsUtc: 1_700_000_000,
          },
          {
            id: 'a-2',
            actorUserId: null,
            actorUsername: null,
            entity: 'system',
            entityId: 'boot',
            action: 'login',
            beforeJson: null,
            afterJson: null,
            tsUtc: 1_700_000_001,
          },
        ],
        total: 2,
      })),
      auditListEntities: vi.fn(async () => ({
        ok: true as const,
        entities: ['system', 'users'],
      })),
    })

    mountPage({ api, locale: 'en' })

    const page = await screen.findByTestId('audit-log-page')
    expect(page).toBeInTheDocument()

    // Rows render via the DataTable (testid data-table-row-{idx}).
    expect(await screen.findByTestId('data-table-row-0')).toBeInTheDocument()
    expect(screen.getByTestId('data-table-row-1')).toBeInTheDocument()

    // Sorted DESC by ts_utc, so the newer system-login row is first.
    const row0 = screen.getByTestId('data-table-row-0')
    // Readable entity label + the username from the snapshot (not the raw id).
    expect(within(row0).getByText('User')).toBeInTheDocument()
    expect(within(row0).getByText('alice')).toBeInTheDocument()
    expect(within(row0).getByText('Create')).toBeInTheDocument()
    expect(within(row0).getByText('root')).toBeInTheDocument()

    const row1 = screen.getByTestId('data-table-row-1')
    expect(within(row1).getByText('System')).toBeInTheDocument()
    expect(within(row1).getByText('Login')).toBeInTheDocument()

    // Plural header renders through ICU.
    expect(screen.getByTestId('audit-total')).toHaveTextContent('2 entries')
  })
})

describe('AuditLogPage — stock audit actions (save/post/void)', () => {
  it('offers save, post and void in the action filter and refetches with the chosen action', async () => {
    const auditList = vi.fn(async () => ({
      ok: true as const,
      rows: [],
      total: 0,
    }))
    const api = buildFakeApi({ auditList })
    mountPage({ api, locale: 'en' })

    await screen.findByTestId('audit-log-page')
    await waitFor(() => {
      expect(auditList).toHaveBeenCalled()
    })

    await userEvent.click(screen.getByTestId('audit-filter-action'))
    for (const action of ['save', 'post', 'void']) {
      expect(await screen.findByTestId(`audit-filter-action-option-${action}`)).toBeInTheDocument()
    }

    await userEvent.click(screen.getByTestId('audit-filter-action-option-post'))
    await waitFor(() => {
      const calls = auditList.mock.calls as unknown as Array<[Record<string, unknown>]>
      expect(calls[calls.length - 1]?.[0]?.action).toBe('post')
    })
  })

  it('renders translated labels and the matching badge variant for save, post and void rows', async () => {
    const rows = [
      {
        id: 'a-save',
        actorUserId: 'admin-1',
        actorUsername: 'root',
        entity: 'users',
        entityId: 'u-1',
        action: 'save',
        beforeJson: null,
        afterJson: null,
        tsUtc: 1_700_000_000,
      },
      {
        id: 'a-post',
        actorUserId: 'admin-1',
        actorUsername: 'root',
        entity: 'users',
        entityId: 'u-1',
        action: 'post',
        beforeJson: null,
        afterJson: null,
        tsUtc: 1_700_000_001,
      },
      {
        id: 'a-void',
        actorUserId: 'admin-1',
        actorUsername: 'root',
        entity: 'users',
        entityId: 'u-1',
        action: 'void',
        beforeJson: null,
        afterJson: null,
        tsUtc: 1_700_000_002,
      },
    ]
    const api = buildFakeApi({
      auditList: vi.fn(async () => ({ ok: true as const, rows, total: rows.length })),
    })
    mountPage({ api, locale: 'en' })

    await screen.findByTestId('data-table-row-2')
    // Rows render in the server order the mock returns: save, post, void.
    const saveRow = screen.getByTestId('data-table-row-0')
    const postRow = screen.getByTestId('data-table-row-1')
    const voidRow = screen.getByTestId('data-table-row-2')

    expect(within(saveRow).getByText('Saved')).toBeInTheDocument()
    expect(within(saveRow).getByTestId('audit-row-action')).toHaveClass('bg-blue-50')
    expect(within(postRow).getByText('Posted')).toBeInTheDocument()
    expect(within(postRow).getByTestId('audit-row-action')).toHaveClass('bg-emerald-50')
    expect(within(voidRow).getByText('Voided')).toBeInTheDocument()
    expect(within(voidRow).getByTestId('audit-row-action')).toHaveClass('bg-destructive')
    // The raw translation key must not leak into the table.
    expect(screen.queryByText('auditLog.action.void')).toBeNull()
  })
})

describe('AuditLogPage — entity filter (todo 30c)', () => {
  it('selecting an entity from the dropdown re-calls audit:list with the entity payload', async () => {
    const auditList = vi.fn(async () => ({
      ok: true as const,
      rows: [],
      total: 0,
    }))
    const api = buildFakeApi({
      auditList,
      auditListEntities: vi.fn(async () => ({
        ok: true as const,
        entities: ['users', 'sales_orders'],
      })),
    })
    mountPage({ api, locale: 'en' })

    await screen.findByTestId('audit-log-page')

    // Wait for the initial empty-filter fetch to settle.
    await waitFor(() => {
      expect(auditList).toHaveBeenCalled()
    })

    // Open the entity Select and pick "users".
    await userEvent.click(screen.getByTestId('audit-filter-entity'))
    const usersOption = await screen.findByTestId('audit-filter-entity-option-users')
    await userEvent.click(usersOption)

    // The page re-fetches with the entity filter populated.
    await waitFor(() => {
      expect(auditList).toHaveBeenCalled()
      const calls = auditList.mock.calls as unknown as Array<[Record<string, unknown>]>
      const lastArg = calls[calls.length - 1]?.[0]
      expect(lastArg?.entity).toBe('users')
    })
  })
})

describe('AuditLogPage — CSV export (todo 30d)', () => {
  it('clicking the CSV button triggers the export toolbar wiring', async () => {
    const api = buildFakeApi({
      auditList: vi.fn(async () => ({
        ok: true as const,
        rows: [
          {
            id: 'a-1',
            actorUserId: 'admin-1',
            actorUsername: 'root',
            entity: 'users',
            entityId: 'u-1',
            action: 'create',
            beforeJson: null,
            afterJson: null,
            tsUtc: 1_700_000_000,
          },
        ],
        total: 1,
      })),
    })
    mountPage({ api, locale: 'en' })

    await screen.findByTestId('audit-log-page')
    // Toolbar renders a CSV button with the data-testid pattern.
    const csvBtn = await screen.findByTestId('report-toolbar-csv-audit-log')
    expect(csvBtn).toBeInTheDocument()
    // Clicking it should NOT throw even in jsdom (URL.createObjectURL
    // is stubbed by the browser env / happy-dom if present, and our
    // tsconfig is jsdom — verify the click survives the call).
    await userEvent.click(csvBtn)
  })
})

describe('AuditLogPage — before/after diff (todo 30e)', () => {
  it('the Details button opens a field diff with the raw JSON one click away', async () => {
    const api = buildFakeApi({
      auditList: vi.fn(async () => ({
        ok: true as const,
        rows: [
          {
            id: 'a-1',
            actorUserId: 'admin-1',
            actorUsername: 'root',
            entity: 'users',
            entityId: 'u-1',
            action: 'update',
            beforeJson: JSON.stringify({ username: 'alice', role: 'user', isActive: true }),
            afterJson: JSON.stringify({ username: 'alicia', role: 'user', isActive: true }),
            tsUtc: 1_700_000_000,
          },
        ],
        total: 1,
      })),
    })
    mountPage({ api, locale: 'en' })

    await screen.findByTestId('audit-log-page')
    const row0 = await screen.findByTestId('data-table-row-0')
    expect(row0).toHaveTextContent('1 field changed: Username')

    await userEvent.click(screen.getByTestId('audit-row-detail-a-1'))
    const dialog = await screen.findByTestId('audit-diff-dialog')
    const changed = within(dialog).getByTestId('audit-diff-row-username')
    expect(changed).toHaveAttribute('data-changed', 'true')
    expect(changed).toHaveTextContent('alice')
    expect(changed).toHaveTextContent('alicia')
    // Unchanged fields are hidden until "Show all fields".
    expect(within(dialog).queryByTestId('audit-diff-row-role')).toBeNull()
    await userEvent.click(within(dialog).getByTestId('audit-diff-toggle-all'))
    expect(within(dialog).getByTestId('audit-diff-row-isActive')).toHaveTextContent('Yes')

    await userEvent.click(within(dialog).getByTestId('audit-diff-toggle-raw'))
    const json = await screen.findByTestId('audit-raw-json')
    expect(json.textContent).toContain('alicia')
    expect(json.textContent).toMatch(/"username"/)
  })
})

describe('AuditLogPage — readable records + layout', () => {
  it('shows document numbers instead of ids, links documents, keeps pagination in the card footer', async () => {
    const api = buildFakeApi({
      auditList: vi.fn(async () => ({
        ok: true as const,
        rows: [
          {
            id: 'a-9',
            actorUserId: 'admin-1',
            actorUsername: 'root',
            entity: 'sales_invoice',
            entityId: 'Xy7_nanoid_123456',
            action: 'create',
            beforeJson: null,
            afterJson: JSON.stringify({
              documentNumber: 'INV-001/2026',
              customerName: 'PT Maju',
              status: 'draft',
            }),
            tsUtc: 1_700_000_000,
          },
        ],
        total: 250,
      })),
    })
    mountPage({ api, locale: 'id' })
    const row = await screen.findByTestId('data-table-row-0')
    expect(row).toHaveTextContent('Faktur Penjualan')
    const subject = within(row).getByTestId('audit-row-subject')
    expect(subject).toHaveTextContent('INV-001/2026 · PT Maju')
    expect(subject.tagName).toBe('BUTTON')
    expect(row).not.toHaveTextContent('Xy7_nanoid_123456')

    const card = screen.getByTestId('audit-log-table-card')
    const pager = within(card).getByTestId('audit-pagination')
    expect(pager).toHaveTextContent('1–1 dari 250')
    expect(within(pager).getByTestId('audit-pagination-next')).not.toBeDisabled()
    expect(screen.getByTestId('audit-total')).toHaveTextContent('250 entri')
  })
})
