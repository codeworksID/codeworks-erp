/**
 * RestorePanel renderer tests (plan todo 28f).
 *
 *   - the Restore button opens the confirmation dialog;
 *   - confirming calls `restore:request` with the snapshot path;
 *   - the lastResult banner renders success + failure.
 *
 * window.api is MUTATED onto `window` (never reassigned — see the T17
 * gotcha in learnings.md). Every fake returns a happy payload even when
 * the test focuses on a different interaction.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ErpApi } from '../src/preload'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { BackupPage } from '../src/renderer/pages/backup/BackupPage'
import { RouteProvider } from '../src/renderer/router'
import type { SnapshotMeta } from '../src/shared/ipc'

interface FakeApiOverrides {
  listBackups?: ReturnType<typeof vi.fn>
  requestRestore?: ReturnType<typeof vi.fn>
  getRestoreLastResult?: ReturnType<typeof vi.fn>
}

function buildFakeApi(overrides: FakeApiOverrides = {}): ErpApi {
  const api = {
    listBackups:
      overrides.listBackups ?? vi.fn(async () => ({ ok: true as const, snapshots: [] as never[] })),
    requestRestore: overrides.requestRestore ?? vi.fn(async () => ({ ok: true as const })),
    getRestoreLastResult:
      overrides.getRestoreLastResult ??
      vi.fn(async () => ({ ok: true as const, lastRestore: null })),
    // Minimal members the page does NOT touch, but ErpApi requires.
    createBackupNow: vi.fn(),
    pruneBackups: vi.fn(),
    listRestorePending: vi.fn(),
    // Module channels (the off-site backup panel): not available here.
    call: vi.fn(async () => ({ ok: false as const, code: 'UNAVAILABLE', message: '' })),
  }
  return api as unknown as ErpApi
}

function mountPanel(opts: { api?: ErpApi } = {}) {
  const w = window as Window & { api?: ErpApi }
  w.api = opts.api ?? buildFakeApi()
  window.localStorage.clear()
  return render(
    <LocaleProvider initialLocale="en">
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

describe('RestorePanel — restore list (todo 28f)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('Restore button opens the confirmation dialog', async () => {
    mountPanel({
      api: buildFakeApi({
        listBackups: vi.fn(async () => ({ ok: true as const, snapshots: [sampleSnapshot] })),
      }),
    })

    const row = await screen.findByTestId('backup-row-1')
    expect(row).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('restore-button-1'))

    expect(await screen.findByTestId('restore-confirm-dialog')).toBeInTheDocument()
  })

  it('confirming calls restore:request with the snapshot path', async () => {
    const requestRestore = vi.fn(async () => ({ ok: true as const }))
    mountPanel({
      api: buildFakeApi({
        listBackups: vi.fn(async () => ({ ok: true as const, snapshots: [sampleSnapshot] })),
        requestRestore,
      }),
    })

    await screen.findByTestId('backup-row-1')
    await userEvent.click(screen.getByTestId('restore-button-1'))
    await screen.findByTestId('restore-confirm-dialog')

    await userEvent.click(screen.getByTestId('restore-confirm-submit'))

    await waitFor(() => {
      // Only the snapshot NAME crosses IPC; main resolves it in userData/backups.
      expect(requestRestore).toHaveBeenCalledWith({ snapshotName: 'erp-20260905-030000.zip' })
    })
  })

  it('renders a success banner when lastRestore succeeded', async () => {
    mountPanel({
      api: buildFakeApi({
        getRestoreLastResult: vi.fn(async () => ({
          ok: true as const,
          lastRestore: { success: true, at: 1_722_000_000_000 },
        })),
      }),
    })

    const banner = await screen.findByTestId('restore-banner')
    expect(banner).toHaveAttribute('data-success', 'true')
    expect(banner.textContent).toMatch(/Database restored from/)
    // Local date format, not toLocaleString()/ISO.
    expect(banner.textContent).toMatch(/2024/)
  })

  it('renders a failure banner with the reason when lastRestore failed', async () => {
    mountPanel({
      api: buildFakeApi({
        getRestoreLastResult: vi.fn(async () => ({
          ok: true as const,
          lastRestore: { success: false, at: 1_722_000_000_000, reason: 'corrupt_snapshot' },
        })),
      }),
    })

    const banner = await screen.findByTestId('restore-banner')
    expect(banner).toHaveAttribute('data-success', 'false')
    expect(banner.textContent).toMatch(/corrupt_snapshot/)
  })
})
