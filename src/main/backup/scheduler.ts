/**
 * Nightly auto-backup scheduler (plan todo 27).
 *
 * Wraps `createSnapshot` + `pruneSnapshots` in a single-shot timer that
 * fires at a target hour-of-day (default 03:00 local) and re-arms after
 * each fire. The renderer never invokes this — it runs in the main
 * process and is started once at boot (src/main/index.ts) and stopped
 * on `before-quit` to mirror the lifecycle of the audit-writer.
 *
 * Design choice — `setTimeout` + re-arm instead of `node-cron`:
 *   - The plan text says "node-cron OR setInterval if cron is rejected".
 *     `node-cron` is a ~50 KB native dep for one daily trigger we can
 *     express in 4 lines of `setTimeout` + `msUntilNextHour`. No new
 *     dep, no platform-specific crontab parsing, no timezone surprises
 *     beyond `Date` (which already handles DST/local correctly for the
 *     "next HH:00" computation).
 *   - Re-arming AFTER each fire (not one big 24h `setInterval`) means a
 *     missed/long fire can't drift the schedule — the next fire is
 *     always computed from the actual `now` at the moment the prior
 *     fire completes.
 *
 * The `now` + `setTimeout` knobs are injectable so tests can drive the
 * scheduler with vitest fake timers without touching real wall time.
 */
import type Database from 'better-sqlite3'
import { createSnapshot, listSnapshots, pruneSnapshots } from './snapshot'

/** A catch-up backup runs at start when the newest snapshot is older than this. */
export const CATCH_UP_AFTER_MS = 24 * 60 * 60 * 1000

/** Pure helper — milliseconds until the next occurrence of `hour` (0-23) local. */
export function msUntilNextHour(hour: number, now: Date): number {
  const target = new Date(now)
  target.setHours(hour, 0, 0, 0)
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1)
  }
  return target.getTime() - now.getTime()
}

/** Schedule knobs the caller injects. */
export interface BackupSchedulerDeps {
  /** Resolver for the live DB handle (lazy — matches `getDb()` shape). */
  getDb: () => Database.Database
  /** Snapshot destination directory. Created if missing by `createSnapshot`. */
  destDir: string
  /** Hour-of-day (local, 0-23) to fire. Defaults to 3 (03:00 local). */
  hour?: number | undefined
  /** Receives any throw raised by `createSnapshot`/`pruneSnapshots`. */
  onError?: ((err: unknown) => void) | undefined
  /** Nightly (`auto`) generations to retain on each prune. Defaults to 7. Manual backups are never rotated. */
  keep?: number | undefined
  /**
   * Run a catch-up backup at start when the newest snapshot (any kind)
   * is older than 24h or there is none (the machine was off at 03:00).
   * Defaults to true.
   */
  catchUp?: boolean | undefined
  /** Runs after each successful snapshot (the off-site copy). Must not throw. */
  afterSnapshot?: ((snapshotZip: string) => Promise<void>) | undefined
}

/** Test-only injection surface (kept tiny on purpose). */
export interface BackupSchedulerOptions {
  /** Override "now" (defaults to a fresh `new Date()` at arm-time). */
  now?: Date | undefined
}

/** Returned handle — `stop()` is the only runtime API the host needs. */
export interface BackupSchedulerHandle {
  stop: () => void
}

/**
 * Arm the scheduler. The first fire is at the next occurrence of
 * `hour` (default 03:00); after each fire — successful OR failed — the
 * next occurrence is recomputed from "now" (re-armed in `finally`, so a
 * failing snapshot can never silently stop nightly backups).
 *
 * When `catchUp` is on (default), a backup also runs right away if the
 * newest snapshot is older than {@link CATCH_UP_AFTER_MS}.
 */
export function startBackupScheduler(
  deps: BackupSchedulerDeps,
  options: BackupSchedulerOptions = {}
): BackupSchedulerHandle {
  const hour = deps.hour ?? 3
  const keep = deps.keep ?? 7
  const onError = deps.onError
  let stopped = false
  let running: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  /**
   * One backup run: createSnapshot → pruneSnapshots (sequential, so a
   * snapshot that failed never triggers a prune that would delete a
   * generation it has no replacement for). Never rejects.
   */
  const runBackup = (): Promise<void> => {
    if (running !== undefined) return running
    const run = (async () => {
      try {
        const meta = await createSnapshot({
          db: deps.getDb(),
          destDir: deps.destDir,
          kind: 'auto',
        })
        if (stopped) return
        await deps.afterSnapshot?.(meta.path)
        await pruneSnapshots({ dir: deps.destDir, keep, kind: 'auto' })
      } catch (err) {
        // Synchronous throws (e.g. getDb() before init) land here too.
        onError?.(err)
      }
    })()
    running = run.finally(() => {
      running = undefined
    })
    return running
  }

  const fire = (): void => {
    if (stopped) return
    void runBackup().finally(() => arm(new Date()))
  }

  const arm = (now: Date): void => {
    if (stopped) return
    const ms = msUntilNextHour(hour, now)
    timer = setTimeout(fire, ms)
  }

  const startNow = options.now ?? new Date()
  arm(startNow)

  if (deps.catchUp !== false) {
    void (async () => {
      try {
        const snapshots = await listSnapshots({ dir: deps.destDir, kind: 'all' })
        const newest = snapshots[0]?.createdAt
        if (stopped) return
        if (newest === undefined || startNow.getTime() - newest > CATCH_UP_AFTER_MS) {
          await runBackup()
        }
      } catch (err) {
        onError?.(err)
      }
    })()
  }

  return {
    stop: () => {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    },
  }
}
