/**
 * Build-time trust anchors for the main process.
 *
 * Everything in here decides WHAT the app trusts: the GitHub Releases
 * feed + Authenticode publisher the auto-updater accepts. None of it may
 * come from the runtime environment of a packaged build — a user who can
 * set an env var (shortcut, `setx`, a wrapper .bat) must not be able to
 * point the updater at a hostile feed.
 *
 * Resolution order (first non-empty wins):
 *
 *   1. Test seam (`setBuildConfigForTests`) — ignored in packaged builds.
 *   2. The value electron-vite baked into the bundle at build time
 *      (`import.meta.env.MAIN_VITE_*`, see `src/main/env.d.ts` and
 *      `.env.example`).
 *   3. UNPACKAGED runs only (`electron-vite dev`, the e2e runner, unit
 *      tests, tsx scripts): `process.env.MAIN_VITE_*`, then the legacy
 *      name (`GITHUB_REPO_OWNER`, `GITHUB_REPO_NAME`) so existing
 *      dev setups keep working.
 *
 * Packaged builds stop after step 2 — `process.env` is never consulted.
 */
import { basename } from 'node:path'

export interface BuildConfig {
  /** GitHub Releases feed owner (must match electron-builder `publish`). */
  readonly updateOwner: string
  /** GitHub Releases feed repo (must match electron-builder `publish`). */
  readonly updateRepo: string
  /** Exact Authenticode certificate CN the updater requires. */
  readonly winPublisherName: string
}

/** `process.env` names consulted for UNPACKAGED runs only. */
const DEV_ENV_NAMES: Readonly<Record<keyof BuildConfig, readonly string[]>> = {
  updateOwner: ['MAIN_VITE_UPDATE_OWNER', 'GITHUB_REPO_OWNER'],
  updateRepo: ['MAIN_VITE_UPDATE_REPO', 'GITHUB_REPO_NAME'],
  winPublisherName: ['MAIN_VITE_WIN_PUBLISHER_NAME'],
}

/**
 * The values electron-vite substituted at build time. Each
 * `import.meta.env.MAIN_VITE_*` expression is replaced by a literal in
 * the bundle; outside a Vite build (tsx scripts) `import.meta.env` is
 * undefined, hence the try/catch.
 */
function readBaked(): Partial<Record<keyof BuildConfig, string | undefined>> {
  try {
    return {
      updateOwner: import.meta.env.MAIN_VITE_UPDATE_OWNER,
      updateRepo: import.meta.env.MAIN_VITE_UPDATE_REPO,
      winPublisherName: import.meta.env.MAIN_VITE_WIN_PUBLISHER_NAME,
    }
  } catch {
    return {}
  }
}

const BAKED = readBaked()

/**
 * True when running as an installed/packaged app. Mirrors Electron's
 * own `app.isPackaged` rule (the executable is not the stock
 * `electron[.exe]` binary) without importing `electron`, so this module
 * stays loadable from unit tests and tsx scripts (which are never
 * packaged).
 */
export function isPackagedRuntime(): boolean {
  if (typeof process.versions.electron !== 'string') {
    return false
  }
  if ((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp === true) {
    return false
  }
  const exe = basename(process.execPath).toLowerCase()
  return exe !== 'electron' && exe !== 'electron.exe'
}

let testOverrides: Partial<BuildConfig> | null = null

/**
 * Test seam. Pins any subset of the build config; pass `null` to clear.
 * Ignored entirely in packaged builds so it can never become a runtime
 * override.
 */
export function setBuildConfigForTests(overrides: Partial<BuildConfig> | null): void {
  testOverrides = overrides
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function resolveRaw(key: keyof BuildConfig, packaged: boolean): string | undefined {
  const baked = nonEmpty(BAKED[key])
  if (baked !== undefined) return baked
  if (packaged) return undefined
  for (const name of DEV_ENV_NAMES[key]) {
    const v = nonEmpty(process.env[name])
    if (v !== undefined) return v
  }
  return undefined
}

/**
 * Resolve the effective build config. Cheap; callers may invoke it on
 * every use (tests flip the seam between cases).
 */
export function getBuildConfig(): BuildConfig {
  const packaged = isPackagedRuntime()
  const overrides = packaged ? null : testOverrides
  const str = (key: keyof BuildConfig): string => {
    const o = overrides?.[key]
    if (typeof o === 'string') return o
    return resolveRaw(key, packaged) ?? ''
  }
  return {
    updateOwner: str('updateOwner'),
    updateRepo: str('updateRepo'),
    winPublisherName: str('winPublisherName'),
  }
}
