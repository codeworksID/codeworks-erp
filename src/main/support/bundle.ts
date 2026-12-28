/**
 * Support-bundle generator (plan todo 39).
 *
 * `generateSupportBundle()` collects the diagnostics a support engineer
 * needs into ONE timestamped zip under `userData/support/`:
 *
 *   - `audit-log.json`    — the last 100 `audit_log` rows, newest first,
 *     reduced to `{ id, action, entity, tsUtc }` — no before/after
 *     payloads (business + personal data), no usernames, no entity ids.
 *   - `logs/*.log`        — every electron-log file in
 *     `userData/logs/` (`main.log` + rotated archives), passed through
 *     the log redactor (secrets, emails, phones, NPWP/NIK, user-profile
 *     paths) before zipping.
 *   - `manifest.json`     — `{ appVersion, os, platform, commitHash,
 *     ts, files }`. `commitHash` is a build-time constant
 *     (`MAIN_VITE_COMMIT_HASH`, `'unknown'` when not baked in) — git is
 *     never executed at runtime.
 *
 * NEVER included: `erp.db` (and by extension every inventory / sales /
 * purchasing / accounting row), passwords or session tokens.
 *
 * The module is Electron-free + dependency-injectable (pure Node fs +
 * yazl), mirroring `src/main/backup/snapshot.ts`: the production IPC
 * handler passes the real `userDataPath` + `getDb`; tests pass a
 * `mkdtemp` dir + a seeded temp DB.
 */
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type Database from 'better-sqlite3'
import { ZipFile } from 'yazl'
import { redactPiiText } from '../log'

declare global {
  interface ImportMetaEnv {
    /** Short git commit hash baked in at build time (electron-vite). */
    readonly MAIN_VITE_COMMIT_HASH?: string
  }
}

/** Entry name of the audit excerpt. */
export const AUDIT_ENTRY = 'audit-log.json'

/** Entry name of the manifest. */
export const MANIFEST_ENTRY = 'manifest.json'

/** How many audit rows (newest first) make it into the bundle. */
export const AUDIT_ROWS_IN_BUNDLE = 100

/** Directory (inside userData) that holds generated bundles. */
export const SUPPORT_BUNDLE_DIR = 'support'

/**
 * One audit row as written into the bundle: WHAT happened and WHEN,
 * never the payloads (`before_json`/`after_json` carry customer and
 * business data), usernames or entity ids.
 */
export interface AuditRowProjection {
  id: string
  action: string
  entity: string
  tsUtc: number
}

/**
 * Read the last {@link AUDIT_ROWS_IN_BUNDLE} audit rows, newest first.
 * Returns `[]` when the DB is not initialized or the table does not
 * exist — a support bundle must never fail because the audit store is
 * unavailable.
 */
export function readRecentAuditRows(
  getDb: () => Database.Database,
  limit: number = AUDIT_ROWS_IN_BUNDLE
): AuditRowProjection[] {
  try {
    const db = getDb()
    return db
      .prepare(
        `SELECT a.id,
                a.action        AS action,
                a.entity        AS entity,
                a.ts_utc        AS tsUtc
           FROM audit_log a
          ORDER BY a.ts_utc DESC, a.id DESC
          LIMIT ?`
      )
      .all(limit) as AuditRowProjection[]
  } catch {
    return []
  }
}

/** User-profile path segments (`C:\Users\<name>`, `/home/<name>`, `/Users/<name>`). */
const PROFILE_PATH_PATTERN =
  /([A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]|\/home\/|\/Users\/)[^\\/\s"']+/gi

/**
 * Redact a log file's text for the bundle: secrets, emails, phones,
 * NPWP/NIK (the shared log redactor) plus OS user names in paths.
 */
export function redactLogText(text: string): string {
  return redactPiiText(text).replace(PROFILE_PATH_PATTERN, '$1***')
}

/**
 * List the electron-log files (`main.log` + rotated archives) under
 * `userData/logs/`, sorted `main.log` first then `.1`, `.2`, … A
 * missing logs dir → `[]`.
 */
export async function listLogFiles(userDataPath: string): Promise<string[]> {
  const logsDir = join(userDataPath, 'logs')
  let names: string[]
  try {
    names = await readdir(logsDir)
  } catch {
    return []
  }
  const files: Array<{ name: string; slot: number }> = []
  for (const name of names) {
    const m = /^main\.log(?:\.(\d+))?$/.exec(name)
    if (m === null) continue
    files.push({ name, slot: m[1] === undefined ? 0 : Number(m[1]) })
  }
  return files.sort((a, b) => a.slot - b.slot).map((f) => join(logsDir, f.name))
}

/** `yyyymmdd-hhmmss` in LOCAL time (same convention as snapshot.ts). */
export function stampLocal(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const y = now.getFullYear()
  const mo = pad(now.getMonth() + 1)
  const d = pad(now.getDate())
  const h = pad(now.getHours())
  const mi = pad(now.getMinutes())
  const s = pad(now.getSeconds())
  return `${y}${mo}${d}-${h}${mi}${s}`
}

/**
 * The commit hash baked in at build time (`MAIN_VITE_COMMIT_HASH`),
 * `'unknown'` otherwise. Never spawns git at runtime (no child process
 * from the main process, and a packaged app has no `.git` anyway).
 */
export function detectCommitHash(): string {
  const baked = import.meta.env.MAIN_VITE_COMMIT_HASH
  return typeof baked === 'string' && baked.trim() !== '' ? baked.trim() : 'unknown'
}

export interface GenerateSupportBundleArgs {
  /** `app.getPath('userData')` in production; a mkdtemp dir in tests. */
  userDataPath: string
  /** The DB singleton accessor (audit excerpt source). */
  getDb: () => Database.Database
  /** App version (defaults to `process.env.npm_package_version`). */
  appVersion?: string | undefined
  /** Clock injection for the filename stamp. */
  now?: Date | undefined
}

export type GenerateSupportBundleResult =
  | { ok: true; path: string; sizeBytes: number; entries: string[] }
  | { ok: false; reason: string }

/**
 * Generate the support bundle zip at
 * `userData/support/support-{yyyymmdd-hhmmss}.zip`.
 *
 * Pipeline: gather the audit excerpt + the log files + the manifest →
 * stream them into a yazl zip in a temp
 * dir → rename over the final path (so a crash mid-write never leaves a
 * truncated bundle under the real name) → clean up the temp dir.
 *
 * Degrades gracefully: an uninitialized DB or a missing logs dir never fail the bundle — the zip simply contains the
 * fields that ARE available. Real failures (disk full, permission
 * denied) fold into `{ ok: false, reason }`.
 */
export async function generateSupportBundle(
  args: GenerateSupportBundleArgs
): Promise<GenerateSupportBundleResult> {
  const { userDataPath, getDb } = args
  const now = args.now ?? new Date()

  try {
    const auditRows = readRecentAuditRows(getDb)

    const logFiles = await listLogFiles(userDataPath)
    const logFileBuffers: Array<{ name: string; data: Buffer }> = []
    for (const file of logFiles) {
      try {
        const text = (await readFile(file)).toString('utf8')
        logFileBuffers.push({
          name: basename(file),
          data: Buffer.from(redactLogText(text), 'utf8'),
        })
      } catch {
        // A log that vanished between readdir and read is skipped.
      }
    }

    const manifest = {
      appVersion: args.appVersion ?? process.env.npm_package_version ?? '0.0.0',
      os: `${process.platform} ${process.arch}`,
      platform: process.platform,
      commitHash: detectCommitHash(),
      ts: now.toISOString(),
      files: [AUDIT_ENTRY, MANIFEST_ENTRY, ...logFileBuffers.map((f) => `logs/${f.name}`)],
    }

    const supportDir = join(userDataPath, SUPPORT_BUNDLE_DIR)
    await mkdir(supportDir, { recursive: true })

    const workDir = await mkdtemp(join(tmpdir(), 'erp-support-'))
    const zipName = `support-${stampLocal(now)}.zip`
    const zipPath = join(workDir, zipName)
    const finalPath = join(supportDir, zipName)

    try {
      const zip = new ZipFile()
      zip.addBuffer(Buffer.from(JSON.stringify(auditRows, null, 2), 'utf8'), AUDIT_ENTRY, {
        compress: true,
      })
      for (const logFile of logFileBuffers) {
        zip.addBuffer(logFile.data, `logs/${logFile.name}`, { compress: true })
      }
      zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), MANIFEST_ENTRY, {
        compress: true,
      })
      const out = createWriteStream(zipPath)
      zip.end()
      await pipeline(zip.outputStream, out)

      await mkdir(supportDir, { recursive: true })
      try {
        await rename(zipPath, finalPath)
      } catch {
        // Cross-device edge case (rare) — fall back to a byte copy.
        await writeFile(finalPath, await readFile(zipPath))
      }

      const { size } = await stat(finalPath)
      return {
        ok: true,
        path: finalPath,
        sizeBytes: size,
        entries: [AUDIT_ENTRY, MANIFEST_ENTRY, ...logFileBuffers.map((f) => `logs/${f.name}`)],
      }
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    console.error('[support:generateBundle] failed', err)
    return { ok: false, reason }
  }
}
