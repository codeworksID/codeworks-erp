/**
 * TDD gate for the nightly auto-rotate scheduler (plan todo 27).
 *
 * The scheduler is a thin timer wrapper over `createSnapshot` +
 * `pruneSnapshots` — its only nontrivial logic is the "ms until next
 * hour-of-day" math (which must handle before/after the hour and the
 * midnight rollover). Everything else (timer + re-arm + stop) is pure
 * glue that vitest fake timers cover cleanly.
 *
 * Why setTimeout + re-arm (and not `node-cron`):
 *   - The plan explicitly says "node-cron OR setInterval if cron is
 *     rejected". We pick the no-new-dep path: a setTimeout that
 *     schedules the next fire on completion. node-cron would add ~50 KB
 *     of native dep for one daily trigger we can express in 4 lines.
 *   - Re-arming after each fire (instead of one big setInterval covering
 *     24h) means a missed fire doesn't strand the schedule — the next
 *     fire is always computed from "now".
 *
 * Test design:
 *   - Pure `msUntilNextHour` math is tested directly (no timers, no I/O).
 *   - The scheduler integration uses `vi.mock` to stub the snapshot
 *     module — fake timers + real fs I/O don't mix (libuv runs on real
 *     wall time), and the actual snapshot/fs plumbing is covered by
 *     `tests/backup-concurrency.test.ts`. Here we only assert that the
 *     scheduler arms at the right delay, fires the right calls, re-arms,
 *     and stops.
 */
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

// Stub the snapshot module BEFORE importing the scheduler. The mocks
// resolve on the next microtask, which is enough for the scheduler's
// `.then(...)` chains to make progress under fake timers.
const createSnapshotMock = vi.fn(
  async (_args: { db: unknown; destDir: string; now?: Date | undefined }) => ({
    ok: true as const,
    path: '/fake/snapshot.zip',
    sizeBytes: 1,
    sha256: 'a'.repeat(64),
    createdAt: Date.now(),
  })
)
const pruneSnapshotsMock = vi.fn(async (_args: { dir: string; keep?: number }) => ({
  deleted: [] as string[],
}))

// Default: a fresh snapshot exists, so the boot catch-up does not fire.
const listSnapshotsMock = vi.fn(async (_args: { dir: string; kind?: string }) => [
  { ok: true as const, path: '/fake/recent.zip', sizeBytes: 1, sha256: 'a', createdAt: Date.now() },
])

vi.mock('../src/main/backup/snapshot', () => ({
  createSnapshot: createSnapshotMock,
  pruneSnapshots: pruneSnapshotsMock,
  listSnapshots: listSnapshotsMock,
}))

// Import AFTER the mock so the scheduler sees the stubbed exports.
const { msUntilNextHour, startBackupScheduler } = await import('../src/main/backup/scheduler')
type BackupSchedulerDeps = Parameters<typeof startBackupScheduler>[0]
type BackupSchedulerHandle = ReturnType<typeof startBackupScheduler>

const fakeDb = { open: true } as unknown as never

beforeEach(() => {
  createSnapshotMock.mockClear()
  pruneSnapshotsMock.mockClear()
  createSnapshotMock.mockResolvedValue({
    ok: true as const,
    path: '/fake/snapshot.zip',
    sizeBytes: 1,
    sha256: 'a'.repeat(64),
    createdAt: Date.now(),
  })
  pruneSnapshotsMock.mockResolvedValue({ deleted: [] })
  listSnapshotsMock.mockReset()
  listSnapshotsMock.mockImplementation(async () => [
    {
      ok: true as const,
      path: '/fake/recent.zip',
      sizeBytes: 1,
      sha256: 'a',
      createdAt: Date.now(),
    },
  ])
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('msUntilNextHour — pure math', () => {
  it('returns the ms until the target hour when "now" is BEFORE the target hour', () => {
    const now = new Date(2026, 8, 5, 1, 30, 0, 0)
    expect(msUntilNextHour(3, now)).toBe(90 * 60 * 1000)
  })

  it('returns the ms until tomorrow\'s target hour when "now" is AFTER the target hour', () => {
    const now = new Date(2026, 8, 5, 10, 0, 0, 0)
    expect(msUntilNextHour(3, now)).toBe(17 * 60 * 60 * 1000)
  })

  it('handles the midnight rollover (target 03:00, now 23:30 → 3.5h)', () => {
    const now = new Date(2026, 8, 5, 23, 30, 0, 0)
    expect(msUntilNextHour(3, now)).toBe(3 * 60 * 60 * 1000 + 30 * 60 * 1000)
  })

  it('treats "now exactly at the target hour" as the NEXT day\'s target hour (never fires immediately)', () => {
    const now = new Date(2026, 8, 5, 3, 0, 0, 0)
    expect(msUntilNextHour(3, now)).toBe(24 * 60 * 60 * 1000)
  })

  it('target hour 0 (= midnight) from 23:59 → ~1 minute', () => {
    const now = new Date(2026, 8, 5, 23, 59, 0, 0)
    const ms = msUntilNextHour(0, now)
    expect(ms).toBe(60 * 1000)
  })
})

describe('startBackupScheduler — fire + stop + re-arm', () => {
  let setTimeoutSpy: MockInstance

  beforeEach(() => {
    setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
  })

  afterEach(() => {
    setTimeoutSpy.mockRestore()
  })

  it('arms a timer at msUntilNextHour(3, now)', () => {
    const deps: BackupSchedulerDeps = {
      getDb: () => fakeDb,
      destDir: '/fake/dest',
      hour: 3,
    }
    const now = new Date(2026, 8, 5, 1, 30, 0, 0)
    vi.setSystemTime(now)

    const sched: BackupSchedulerHandle = startBackupScheduler(deps, { now })
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(5_400_000)
    sched.stop()
  })

  it('stop() clears the timer so no fire happens', async () => {
    const onError = vi.fn()
    const deps: BackupSchedulerDeps = {
      getDb: () => fakeDb,
      destDir: '/fake/dest',
      hour: 3,
      onError,
    }
    const now = new Date(2026, 8, 5, 1, 30, 0, 0)
    vi.setSystemTime(now)
    const sched = startBackupScheduler(deps, { now })

    sched.stop()
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)

    expect(createSnapshotMock).not.toHaveBeenCalled()
    expect(pruneSnapshotsMock).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('fires createSnapshot + pruneSnapshots(keep: 7) at the scheduled time', async () => {
    const onError = vi.fn()
    const deps: BackupSchedulerDeps = {
      getDb: () => fakeDb,
      destDir: '/fake/dest',
      hour: 3,
      onError,
    }
    const now = new Date(2026, 8, 5, 1, 30, 0, 0)
    vi.setSystemTime(now)
    const sched = startBackupScheduler(deps, { now })

    await vi.advanceTimersByTimeAsync(5_400_000)

    expect(createSnapshotMock).toHaveBeenCalledTimes(1)
    expect(createSnapshotMock.mock.calls[0]?.[0]).toMatchObject({
      destDir: '/fake/dest',
    })
    expect(pruneSnapshotsMock).toHaveBeenCalledTimes(1)
    expect(pruneSnapshotsMock.mock.calls[0]?.[0]).toEqual({
      dir: '/fake/dest',
      keep: 7,
      // Only nightly snapshots rotate; manual backups are never pruned here.
      kind: 'auto',
    })
    expect(createSnapshotMock.mock.calls[0]?.[0]).toMatchObject({ kind: 'auto' })
    expect(onError).not.toHaveBeenCalled()

    sched.stop()
  })

  it('onError is invoked when createSnapshot rejects', async () => {
    const onError = vi.fn()
    const err = new Error('simulated db failure')
    createSnapshotMock.mockRejectedValueOnce(err)
    pruneSnapshotsMock.mockClear()

    const deps: BackupSchedulerDeps = {
      getDb: () => fakeDb,
      destDir: '/fake/dest',
      hour: 3,
      onError,
    }
    const now = new Date(2026, 8, 5, 1, 30, 0, 0)
    vi.setSystemTime(now)
    const sched = startBackupScheduler(deps, { now })

    await vi.advanceTimersByTimeAsync(5_400_000)

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]?.[0]).toBe(err)
    // pruneSnapshots must NOT have been called — a failed snapshot
    // means we shouldn't delete what we just failed to write.
    expect(pruneSnapshotsMock).not.toHaveBeenCalled()

    sched.stop()
  })

  it('re-arms after a fire (next timer uses msUntilNextHour from the new "now")', async () => {
    const deps: BackupSchedulerDeps = {
      getDb: () => fakeDb,
      destDir: '/fake/dest',
      hour: 3,
    }
    const start = new Date(2026, 8, 5, 1, 30, 0, 0)
    vi.setSystemTime(start)
    const sched = startBackupScheduler(deps, { now: start })

    await vi.advanceTimersByTimeAsync(5_400_000)

    const lastCall = setTimeoutSpy.mock.calls.at(-1)
    expect(lastCall?.[1]).toBe(86_400_000)

    sched.stop()
  })

  it('re-arm still fires after a long fire (no drift)', async () => {
    const deps: BackupSchedulerDeps = {
      getDb: () => fakeDb,
      destDir: '/fake/dest',
      hour: 3,
    }
    const start = new Date(2026, 8, 5, 1, 30, 0, 0)
    vi.setSystemTime(start)
    const sched = startBackupScheduler(deps, { now: start })

    await vi.advanceTimersByTimeAsync(5_400_000)
    const lastCall = setTimeoutSpy.mock.calls.at(-1)
    expect(lastCall?.[1]).toBe(24 * 60 * 60 * 1000)

    sched.stop()
  })
})

describe('startBackupScheduler — failure re-arm + boot catch-up', () => {
  it('re-arms for the next night even when createSnapshot rejects', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    createSnapshotMock.mockRejectedValueOnce(new Error('disk full'))
    const onError = vi.fn()
    const start = new Date(2026, 8, 5, 1, 30, 0, 0)
    vi.setSystemTime(start)
    const sched = startBackupScheduler(
      { getDb: () => fakeDb, destDir: '/fake/dest', hour: 3, onError },
      { now: start }
    )

    await vi.advanceTimersByTimeAsync(5_400_000)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(setTimeoutSpy.mock.calls.at(-1)?.[1]).toBe(86_400_000)

    // And the next night fires again.
    await vi.advanceTimersByTimeAsync(86_400_000)
    expect(createSnapshotMock).toHaveBeenCalledTimes(2)
    sched.stop()
    setTimeoutSpy.mockRestore()
  })

  it('re-arms when getDb() throws synchronously', async () => {
    const onError = vi.fn()
    const start = new Date(2026, 8, 5, 1, 30, 0, 0)
    vi.setSystemTime(start)
    const sched = startBackupScheduler(
      {
        getDb: () => {
          throw new Error('DB not initialized')
        },
        destDir: '/fake/dest',
        hour: 3,
        onError,
        catchUp: false,
      },
      { now: start }
    )
    await vi.advanceTimersByTimeAsync(5_400_000)
    await vi.advanceTimersByTimeAsync(86_400_000)
    expect(onError).toHaveBeenCalledTimes(2)
    sched.stop()
  })

  it('runs a catch-up backup at start when the newest snapshot is older than 24h', async () => {
    const start = new Date(2026, 8, 5, 10, 0, 0, 0)
    vi.setSystemTime(start)
    listSnapshotsMock.mockImplementation(async () => [
      {
        ok: true as const,
        path: '/fake/old.zip',
        sizeBytes: 1,
        sha256: 'a',
        createdAt: start.getTime() - 25 * 60 * 60 * 1000,
      },
    ])
    const sched = startBackupScheduler(
      { getDb: () => fakeDb, destDir: '/fake/dest', hour: 3 },
      { now: start }
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(listSnapshotsMock.mock.calls[0]?.[0]).toEqual({ dir: '/fake/dest', kind: 'all' })
    expect(createSnapshotMock).toHaveBeenCalledTimes(1)
    expect(pruneSnapshotsMock).toHaveBeenCalledTimes(1)
    sched.stop()
  })

  it('runs a catch-up backup when no snapshot exists at all', async () => {
    listSnapshotsMock.mockImplementation(async () => [])
    const start = new Date(2026, 8, 5, 10, 0, 0, 0)
    vi.setSystemTime(start)
    const sched = startBackupScheduler(
      { getDb: () => fakeDb, destDir: '/fake/dest', hour: 3 },
      { now: start }
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(createSnapshotMock).toHaveBeenCalledTimes(1)
    sched.stop()
  })

  it('does not catch up when the newest snapshot is recent, or when catchUp is false', async () => {
    const start = new Date(2026, 8, 5, 10, 0, 0, 0)
    vi.setSystemTime(start)
    const a = startBackupScheduler(
      { getDb: () => fakeDb, destDir: '/fake/dest', hour: 3 },
      { now: start }
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(createSnapshotMock).not.toHaveBeenCalled()
    a.stop()

    listSnapshotsMock.mockClear()
    listSnapshotsMock.mockImplementation(async () => [])
    const b = startBackupScheduler(
      { getDb: () => fakeDb, destDir: '/fake/dest', hour: 3, catchUp: false },
      { now: start }
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(createSnapshotMock).not.toHaveBeenCalled()
    expect(listSnapshotsMock).not.toHaveBeenCalled()
    b.stop()
  })
})
