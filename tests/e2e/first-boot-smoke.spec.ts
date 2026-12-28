/**
 * First-boot smoke — the real end-to-end gate (plan todo 36).
 *
 * This spec exercises the BUILT application, not the renderer in a
 * mocked shell. Playwright launches Electron via `_electron.launch`,
 * the main process boots under `ERP_USER_DATA_DIR=<tmp>` +
 * `E2E_SEED_ADMIN=1`, the renderer's `LoginPage` appears, and we
 * walk the user flow:
 *
 *   1. login as the seeded admin/admin → shell renders
 *   2. navigate to Customers → create a customer → assert present
 *   3. navigate to Backup → trigger a manual snapshot → assert the
 *      row appears
 *   4. assert the renderer's console is clean (catches updater
 *      channel errors and uncaught React warnings)
 *
 * Screenshots are captured at every step into `test-results/` as
 * evidence of the run.
 *
 * Skipping / failure modes:
 *   - SANDBOX_STORAGE_SKIP — when `process.env.ERP_DESKTOP_E2E_SKIP ===
 *     'sandbox-storage'`, this spec is a no-op. This is the documented
 *     escape hatch for in-sandbox transient ENOENT on freshly-copied
 *     `.node` files (see T31 learnings). Real CI does not need it.
 *   - Timeout — the budget is 120s for the whole spec; the per-step
 *     waits are 30s. Cold boot alone can take 15-25s on this host
 *     (better-sqlite3's first open + migrations).
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { _electron, expect, type Page, test } from 'playwright/test'
import {
  assertCleanRendererLogs,
  type CapturedConsoleMessage,
  captureRendererLogs,
  getAppPath,
  makeTempUserDataDir,
  seedE2eEnv,
  wipeUserData,
} from './helpers/electron-helpers'

// Playwright manages test-results/ and cleans it between runs.
const RESULTS_DIR = join(process.cwd(), 'test-results')

/** Per-step screenshot helper. Writes to RESULTS_DIR. */
async function shoot(page: Page, name: string): Promise<void> {
  const targets = [join(RESULTS_DIR, `${name}.png`)]
  for (const target of targets) {
    try {
      mkdirSync(join(target, '..'), { recursive: true })
      await page.screenshot({ path: target, fullPage: true })
    } catch {
      // Window may be in transition (e.g. mid-navigation); non-fatal.
    }
  }
}

test.describe('first-boot smoke', () => {
  test.setTimeout(120_000)

  test('login → customers create → backup snapshot (real Electron launch)', async () => {
    // Documented escape hatch for the sandbox storage defect.
    if (process.env.ERP_DESKTOP_E2E_SKIP === 'sandbox-storage') {
      test.skip(
        true,
        'ERP_DESKTOP_E2E_SKIP=sandbox-storage — temporarily disabled due to documented in-sandbox transient .node ENOENT (see T31 learnings)'
      )
      return
    }

    if (!existsSync(RESULTS_DIR)) mkdirSync(RESULTS_DIR, { recursive: true })
    const userDataDir = makeTempUserDataDir()

    const electronApp = await _electron.launch({
      args: [
        '.',
        // Required when running as root on Linux sandboxes
        // (CI / containers without an unprivileged user). Without
        // this, Chromium aborts with "Running as root without
        // --no-sandbox is not supported". The app's own renderer
        // sandbox (`sandbox: true` in window.ts) is the security
        // boundary that matters; this only disables the outer
        // Chromium sandbox that Electron itself can re-spawn.
        '--no-sandbox',
        // Sanity defaults for a headless test run.
        '--disable-dev-shm-usage',
      ],
      cwd: process.cwd(),
      env: seedE2eEnv(userDataDir),
      // Allow extra time for a cold boot on a slow host.
      timeout: 60_000,
    })

    let page: Page | null = null
    const consoleLog: CapturedConsoleMessage[] = []
    try {
      page = await electronApp.firstWindow()
      captureRendererLogs(page, consoleLog)
      await page.waitForLoadState('domcontentloaded')

      // ── Step 1: login screen visible ───────────────────────────────
      // The AuthGate renders LoginPage when no persisted session exists;
      // LoginPage's Card has `data-testid="login-page"` (see
      // src/renderer/pages/auth/LoginPage.tsx). The seed admin / admin
      // is created in main via the E2E_SEED_ADMIN hook.
      await page.locator('[data-testid="login-page"]').waitFor({
        state: 'visible',
        timeout: 30_000,
      })
      await shoot(page, '01-login-screen')

      await page.locator('[data-testid="login-username"]').fill('admin')
      await page.locator('[data-testid="login-password"]').fill('admin')
      await page.locator('[data-testid="login-submit"]').click()
      await page.waitForTimeout(2000)
      await shoot(page, '01b-after-submit')

      // ── Step 2: dashboard renders after login ──────────────────────
      // The AppGate swaps to AppShell on authentication; the shell's
      // sidebar exposes `data-testid="app-shell-sidebar"` and the
      // dashboard route renders `data-testid="route-view-dashboard"`.
      await page.locator('[data-testid="app-shell-sidebar"]').waitFor({
        state: 'visible',
        timeout: 30_000,
      })
      await page.locator('[data-testid="route-view-dashboard"]').waitFor({
        state: 'visible',
        timeout: 5_000,
      })
      await shoot(page, '02-dashboard')

      // Verify the auth round-trip landed the user object in the shell —
      // the user-menu trigger shows the username (see AppShell.tsx).
      await page.locator('[data-testid="user-menu-trigger"]').click()
      await expect(page.locator('[data-testid="user-menu-name"]')).toContainText('admin')
      await page.keyboard.press('Escape')

      // ── Step 3: customers — navigate, create, assert ──────────────
      // The sidebar entry for customers is `data-testid="sidebar-customers"`
      // and the route view wraps it with `data-testid="route-view-customers"`.
      await page.locator('[data-testid="sidebar-customers"]').click()
      await page.locator('[data-testid="route-view-customers"]').waitFor({
        state: 'visible',
        timeout: 10_000,
      })
      await shoot(page, '03-customers-empty')

      // The "New" button label is i18n'd — assertion uses text content.
      await page.getByRole('button', { name: /new customer|baru/i }).click()
      await page.locator('[data-testid="customer-code-input"]').fill('CUST-E2E-001')
      await page.locator('[data-testid="customer-name-input"]').fill('E2E Smoke Co')
      await page.locator('[data-testid="customer-save"]').click()

      // The page refreshes the table after save; the row text
      // (`CUST-E2E-001`) should appear in the DataTable within a few
      // seconds. Assert via a row selector with text content.
      await expect(page.locator('text=/CUST-E2E-001/').first()).toBeVisible({ timeout: 15_000 })
      await shoot(page, '04-customers-after-save')

      // ── Step 4: backup — navigate, trigger, assert ────────────────
      await page.locator('[data-testid="sidebar-backup"]').click()
      await page.locator('[data-testid="route-view-backup"]').waitFor({
        state: 'visible',
        timeout: 10_000,
      })
      await page.locator('[data-testid="backup-now-button"]').click()

      // After the IPC `backup:createNow` resolves and the page refreshes,
      // `data-testid="backup-row-1"` is rendered. Allow 30s — the first
      // snapshot needs to sqlite3.backup() the live DB.
      await page.locator('[data-testid="backup-row-1"]').waitFor({
        state: 'visible',
        timeout: 30_000,
      })
      await shoot(page, '05-backup-row')

      // ── Step 5: final assertion — clean render + correct userData ──
      assertCleanRendererLogs(consoleLog)
      const userData = await getAppPath(electronApp)
      expect(userData, 'userData dir should be the test override').toContain('erp-e2e-')
    } finally {
      // Dump captured renderer logs to disk if the spec failed —
      // gives postmortem context alongside the screenshots.
      if (test.info().status !== test.info().expectedStatus) {
        const dumpPath = join(RESULTS_DIR, 'renderer-console.log')
        require('node:fs').writeFileSync(
          dumpPath,
          consoleLog.map((m) => `[${m.type}] ${m.text}`).join('\n')
        )
      }
      await electronApp.close().catch(() => {})
      wipeUserData(userDataDir)
    }
  })
})
