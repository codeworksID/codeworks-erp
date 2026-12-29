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
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import { BackupPage } from '../src/renderer/pages/backup/BackupPage'
import { RouteProvider } from '../src/renderer/router'
import { useRestoreNotice } from '../src/renderer/state/restoreNotice'
import type { ErpApi } from '../src/shared/erp-api'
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

describe('restore notice', () => {
  function Notice({ isAdmin = true }: { isAdmin?: boolean }) {
    useRestoreNotice(isAdmin)
    return null
  }
  const show = (success: boolean, at: number, isAdmin = true) => {
    const getRestoreLastResult = vi.fn(async () => ({
      ok: true as const,
      lastRestore: success ? { success, at } : { success, at, reason: 'corrupt_snapshot' },
    }))
    ;(window as Window & { api?: ErpApi }).api = buildFakeApi({ getRestoreLastResult })
    const view = render(
      <LocaleProvider initialLocale="en">
        <ToastRoot>
          <Notice isAdmin={isAdmin} />
        </ToastRoot>
      </LocaleProvider>
    )
    return { ...view, getRestoreLastResult }
  }

  beforeEach(() => window.localStorage.clear())

  it('says once, on the first screen, that the data was restored', async () => {
    const at = Date.now() - 60_000
    const first = show(true, at)
    expect((await screen.findAllByText('Your data was restored')).length).toBeGreaterThan(0)
    first.unmount()
    const second = show(true, at)
    await waitFor(() => expect(second.getRestoreLastResult).toHaveBeenCalled())
    expect(screen.queryByText('Your data was restored')).toBeNull()
  })

  it('says when it failed, and stays quiet about old results and for staff', async () => {
    const failed = show(false, Date.now())
    expect((await screen.findAllByText('The restore did not work')).length).toBeGreaterThan(0)
    failed.unmount()
    const old = show(true, 1_722_000_000_000)
    await waitFor(() => expect(old.getRestoreLastResult).toHaveBeenCalled())
    expect(screen.queryByText('Your data was restored')).toBeNull()
    old.unmount()
    expect(show(true, Date.now() + 1, false).getRestoreLastResult).not.toHaveBeenCalled()
  })
})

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
    expect(banner.textContent).toMatch(/Data restored on/)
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
    expect(banner.textContent).toMatch(/The backup file is damaged or incomplete/)
    expect(banner.textContent).toMatch(/Nothing was changed/)
  })

  it('says whom to sign in as after a backup of another PC', async () => {
    mountPanel({
      api: buildFakeApi({
        getRestoreLastResult: vi.fn(async () => ({
          ok: true as const,
          lastRestore: { success: true, at: 1_722_000_000_000, signInAs: 'boss' },
        })),
      }),
    })
    const note = await screen.findByTestId('restore-sign-in-as')
    expect(note.textContent).toMatch(/Sign in as boss .*Settings > Users/)
  })
})
