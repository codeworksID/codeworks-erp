/**
 * BackupPage tests (plan todo 27).
 *
 * Covers the brief's four renderer cases:
 *   (a) "Backup now" calls `backup:createNow` + shows a success toast
 *       carrying the snapshot path
 *   (b) the snapshot list renders rows (createdAt / sizeBytes / sha256
 *       truncated / path)
 *   (c) "Prune old" calls `backup:prune` + refreshes the list
 *   (d) a failed `backup:createNow` shows an error toast
 *
 * window.api is MUTATED onto `window` (never reassigned — see the T17
 * gotcha in learnings.md). The page also calls `listBackups` on mount,
 * so every fake returns a small happy payload even when the test
 * focuses on a different interaction.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { BackupPage } from '../src/renderer/pages/backup/BackupPage'
import { RouteProvider } from '../src/renderer/router'
import type { ErpApi } from '../src/shared/erp-api'
import type { SnapshotMeta } from '../src/shared/ipc'

interface FakeApiOverrides {
  createBackupNow?: ReturnType<typeof vi.fn>
  listBackups?: ReturnType<typeof vi.fn>
  pruneBackups?: ReturnType<typeof vi.fn>
}

function buildFakeApi(overrides: FakeApiOverrides = {}): ErpApi {
  const api = {
    createBackupNow:
      overrides.createBackupNow ??
      vi.fn(async () => ({
        ok: true as const,
        meta: {
          ok: true as const,
          path: '/backups/erp-20260905-030000.zip',
          sizeBytes: 1234,
          sha256: 'a'.repeat(64),
          createdAt: 1_700_000_000_000,
        },
      })),
    listBackups:
      overrides.listBackups ?? vi.fn(async () => ({ ok: true as const, snapshots: [] as never[] })),
    pruneBackups: overrides.pruneBackups ?? vi.fn(async () => ({ ok: true as const, deleted: [] })),
    getRestoreLastResult: vi.fn(async () => ({ ok: true as const, lastRestore: null })),
    requestRestore: vi.fn(async () => ({ ok: true as const })),
    listRestorePending: vi.fn(async () => ({ ok: true as const, pending: false })),
    // Module channels (the off-site backup panel): not available here.
    call: vi.fn(async () => ({ ok: false as const, code: 'UNAVAILABLE', message: '' })),
  }
  return api as unknown as ErpApi
}

function mountPage(opts: { locale?: 'id' | 'en'; api?: ErpApi } = {}) {
  const w = window as Window & { api?: ErpApi }
  w.api = opts.api ?? buildFakeApi()
  window.localStorage.clear()
  return render(
    <LocaleProvider {...(opts.locale !== undefined ? { initialLocale: opts.locale } : {})}>
      <ToastRoot>
        <RouteProvider initialRoute="backup">
          <BackupPage />
        </RouteProvider>
      </ToastRoot>
    </LocaleProvider>
  )
}

const sampleSnapshot: SnapshotMeta = {
  ok: true,
  path: '/backups/erp-20260905-030000.zip',
  sizeBytes: 42_000,
  sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  createdAt: 1_722_000_000_000,
}

describe('BackupPage — manual backup (todo 27a)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('"Backup now" calls backup:createNow + shows a success toast with the path', async () => {
    const createBackupNow = vi.fn(async () => ({
      ok: true as const,
      meta: sampleSnapshot,
    }))
    mountPage({
      locale: 'en',
      api: buildFakeApi({ createBackupNow }),
    })

    await userEvent.click(screen.getByTestId('backup-now-button'))

    await waitFor(() => {
      expect(createBackupNow).toHaveBeenCalledWith({})
    })

    // Success toast carries the snapshot path.
    await waitFor(() => {
      expect(screen.getByText(/erp-20260905-030000\.zip/)).toBeInTheDocument()
    })
  })

  it('keeps warning while the latest backup lacks a company, and marks that backup', async () => {
    mountPage({
      locale: 'en',
      api: buildFakeApi({
        listBackups: vi.fn(async () => ({
          ok: true as const,
          snapshots: [{ ...sampleSnapshot, missing: ['Beta'] }],
          problem: { at: sampleSnapshot.createdAt, missing: ['Beta'] },
        })),
      }),
    })
    expect((await screen.findByTestId('backup-problem')).textContent).toMatch(
      /Not in the latest backup: Beta/
    )
    expect(screen.getByTestId('backup-missing-1').textContent).toBe('Without Beta')
  })

  it('shows that the nightly backup failed, in words', async () => {
    mountPage({
      locale: 'en',
      api: buildFakeApi({
        listBackups: vi.fn(async () => ({
          ok: true as const,
          snapshots: [],
          problem: { at: sampleSnapshot.createdAt, reason: 'disk_full' },
        })),
      }),
    })
    const banner = await screen.findByTestId('backup-problem')
    expect(banner.textContent).toMatch(/No backup was made on/)
    expect(banner.textContent).toMatch(/The disk is full/)
  })

  it('a failed backup:createNow shows an error toast', async () => {
    const createBackupNow = vi.fn(async () => ({
      ok: false as const,
      reason: 'disk full',
    }))
    mountPage({
      locale: 'en',
      api: buildFakeApi({ createBackupNow }),
    })

    await userEvent.click(screen.getByTestId('backup-now-button'))

    await waitFor(() => {
      expect(createBackupNow).toHaveBeenCalledWith({})
    })

    await waitFor(() => {
      expect(screen.getByText(/disk full/)).toBeInTheDocument()
    })
  })
})

describe('BackupPage — snapshot list (todo 27b)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('renders snapshot rows with createdAt / sizeBytes / truncated sha256 / path', async () => {
    const listBackups = vi.fn(async () => ({
      ok: true as const,
      snapshots: [sampleSnapshot],
    }))
    mountPage({
      locale: 'en',
      api: buildFakeApi({ listBackups }),
    })

    const row = await screen.findByTestId('backup-row-1')

    // sizeBytes present (42000 → "41.0 KB"), date in the local format.
    expect(within(row).getByText(/41\.0 KB/)).toBeInTheDocument()
    expect(within(row).getByText(/Jul 2024/)).toBeInTheDocument()
    // Technical details are hidden until "Detail" is opened.
    expect(screen.queryByText(/0123456789abcdef0123/)).toBeNull()
    await userEvent.click(within(row).getByTestId('backup-detail-1'))
    const detail = await screen.findByTestId('backup-detail-row-1')
    expect(within(detail).getAllByText(/erp-20260905-030000\.zip/).length).toBeGreaterThan(0)
    expect(within(detail).getByText(sampleSnapshot.sha256)).toBeInTheDocument()
    // One table only (backup + restore merged).
    expect(screen.getAllByRole('table')).toHaveLength(1)
    expect(within(row).getByTestId('restore-button-1')).toBeInTheDocument()
  })

  it('renders an empty state when no snapshots exist', async () => {
    mountPage({
      locale: 'en',
      api: buildFakeApi({ listBackups: vi.fn(async () => ({ ok: true as const, snapshots: [] })) }),
    })

    expect(await screen.findByTestId('backup-empty')).toBeInTheDocument()
  })
})

describe('BackupPage — prune (todo 27c)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('"Prune old" calls backup:prune + refreshes the list', async () => {
    // The first call returns the sample snapshot and every later call (the
    // post-prune refresh) returns empty.
    let calls = 0
    const listBackups = vi.fn(async () => {
      calls += 1
      return calls <= 1
        ? { ok: true as const, snapshots: [sampleSnapshot] }
        : { ok: true as const, snapshots: [] }
    })
    const pruneBackups = vi.fn(async () => ({ ok: true as const, deleted: ['/backups/old.zip'] }))

    mountPage({
      locale: 'en',
      api: buildFakeApi({ listBackups, pruneBackups }),
    })

    // Initial list renders 1 row.
    await screen.findByTestId('backup-row-1')

    await userEvent.click(screen.getByTestId('backup-prune-button'))

    await waitFor(() => {
      expect(pruneBackups).toHaveBeenCalledWith({})
    })

    // After prune, the list was re-fetched and the row is gone.
    await waitFor(() => {
      expect(screen.getByTestId('backup-empty')).toBeInTheDocument()
    })
  })
})
