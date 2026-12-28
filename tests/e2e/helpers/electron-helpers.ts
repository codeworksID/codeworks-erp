/**
 * Electron-specific helpers for ERP Desktop E2E tests.
 *
 * The renderer is sandboxed (contextIsolation: true, sandbox: true,
 * nodeIntegration: false). Every operation that touches the Node
 * side — reading userData, resetting state, executing main-process
 * code — has to round-trip through `electronApp.evaluate(...)`.
 *
 * ERP-specific parts:
 *
 *   - `seedE2eEnv()` composes the `ERP_USER_DATA_DIR` +
 *     `E2E_SEED_ADMIN` overrides the main entry honors
 *     (see `src/main/index.ts` boot order). These are the only
 *     env-controlled testing hooks in the app; calling them with
 *     a fresh tmp dir guarantees a clean slate every run.
 *
 *   - `captureRendererLogs(page)` collects `console` + `pageerror`
 *     events so the spec can assert no uncaught exception fired
 *     during the smoke flow. The updater channel failure modes
 *     are most easily caught as `console.error` on the renderer
 *     side.
 *
 *   - `wipeUserData(dir)` removes everything under the provided
 *     e2e temp dir (idempotent). Called in `afterEach` to keep the
 *     next run hermetic.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright/test'

/**
 * Return the absolute path to the Electron `userData` directory.
 *
 * On Linux this resolves to `~/.config/<productName>/` (the
 * Electron default), unless `ERP_USER_DATA_DIR` was set at launch
 * — in which case `app.setPath('userData', dir)` was called early in
 * the main boot, and `app.getPath('userData')` returns the override.
 */
export async function getAppPath(electronApp: ElectronApplication): Promise<string> {
  return electronApp.evaluate(({ app }) => app.getPath('userData'))
}

/**
 * Compose the env overrides the main entry looks at to enable
 * end-to-end test mode:
 *
 *   - `ERP_USER_DATA_DIR` → `app.setPath('userData', dir)` early in
 *     boot. The bundled `userData` (Cache/Code Cache/etc.) is
 *     NEVER reused across tests.
 *   - `E2E_SEED_ADMIN=1` → after the seed functions run, the main
 *     checks for an empty `users` table and inserts one
 *     `admin/admin` row with the `admin` role.
 *
 * Both flags are inert unless BOTH are set (per `src/main/index.ts`),
 * so the second arg defaults to `'1'`. Callers wanting to control
 * the seed admin independently should pass their own value.
 */
export function seedE2eEnv(
  userDataDir: string,
  seedAdmin: '1' | '0' = '1'
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') env[k] = v
  }
  env.ERP_USER_DATA_DIR = userDataDir
  env.E2E_SEED_ADMIN = seedAdmin
  env.ERP_DEV_NO_ONBOARDING = '1'
  return env
}

/**
 * Create a fresh temp dir under the OS tmp path. Returned path is
 * guaranteed to be empty. Specs should pass the result into
 * `seedE2eEnv`, then `wipeUserData` it in afterEach so that:
 *
 *   - different runs do not share the seed admin's argon2 hash,
 *   - tests do not leak SQLite WAL files across runs.
 */
export function makeTempUserDataDir(prefix: string = 'erp-e2e-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * Recursively remove a previously-created temp dir. Idempotent —
 * missing directories are not an error (rmSync with `force: true`).
 */
export function wipeUserData(dir: string): void {
  if (!existsSync(dir)) return
  rmSync(dir, { recursive: true, force: true })
}

/**
 * Ensure `dir` exists (mkdir -p). Returns the path so it composes
 * with `seedE2eEnv` directly.
 */
export function ensureUserDataDir(dir: string): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Collect every console + pageerror that fires while the spec is
 * running. Returned array is stable across calls; specs can assert
 * `.length === 0` for a clean boot.
 *
 * The handler registers BEFORE the renderer mounts (call it as soon
 * as `firstWindow()` resolves), so any synchronous boot-time error
 * is captured.
 */
export interface CapturedConsoleMessage {
  type: 'log' | 'info' | 'warn' | 'error' | 'pageerror'
  text: string
}

export function captureRendererLogs(
  page: Page,
  sink: CapturedConsoleMessage[] = []
): CapturedConsoleMessage[] {
  const push = (type: CapturedConsoleMessage['type']) => (msg: unknown) => {
    const text = typeof msg === 'string' ? msg : msg instanceof Error ? msg.message : String(msg)
    sink.push({ type, text })
  }
  page.on('console', (m) => push(m.type() as CapturedConsoleMessage['type'])(m.text()))
  page.on('pageerror', push('pageerror'))
  return sink
}

/**
 * Assert the captured log buffer has no `error` or `pageerror`
 * entries. Uncaught render errors and `console.error` calls fail
 * the assertion with the offending messages.
 */
export function assertCleanRendererLogs(sink: readonly CapturedConsoleMessage[]): void {
  const offenders = sink.filter((m) => m.type === 'error' || m.type === 'pageerror')
  if (offenders.length === 0) return
  // Use the runtime assert — Playwright rethrows this as a test failure.
  throw new Error(
    `Renderer log contained ${offenders.length} error(s):\n` +
      offenders.map((o) => `  [${o.type}] ${o.text}`).join('\n')
  )
}

/** Clear the buffer between assertions within one spec run. */
export function resetLogSink(sink: CapturedConsoleMessage[]): void {
  sink.length = 0
}
