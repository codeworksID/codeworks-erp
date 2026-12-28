/**
 * Playwright configuration for ERP Desktop e2e tests.
 *
 * Two projects:
 *
 *   - `electron` — drives the BUILT application via the
 *     `_electron` helper. This is the real e2e gate: the app boots
 *     in a sandboxed Xvfb display, the renderer mounts, and the spec
 *     walks the user flow (login → customers → backup). Use this
 *     project with `npm run test:e2e`.
 *
 *   - `web-skeleton` — kept from the Wave-2 scaffold for future
 *     renderer-only smoke tests that don't need the full main
 *     process. NO spec uses it today; it exists so adding a
 *     renderer-only test in a later wave is a config change, not a
 *     config addition.
 *
 * Why no `webServer`: an Electron desktop app has no HTTP server to
 * spin up. Playwright talks to the renderer through the Chrome
 * DevTools Protocol over the `_electron` helper. `test:e2e:installer`
 * is a host-level check (no Electron launch); it still works without
 * a web server.
 *
 * Serial execution (workers: 1) — the SQLite DB at userData holds
 * an exclusive lock while the app runs. Two parallel Electron
 * instances would race on the WAL files.
 *
 * Linux runs the suite under `xvfb-run` (see `test:e2e` script).
 * The `_electron.launch` API tolerates the xvfb-wrapped DISPLAY;
 * Playwright does not need an explicit env hook for it.
 */
import { defineConfig, devices } from 'playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  // Match Playwright naming convention; vitest owns `*.test.ts(x)`.
  testMatch: /.*\.spec\.ts$/,

  // Generous per-test timeout: Electron cold boot + ~6 migrations +
  // first paint can chew through 30s on a slow VM, and the smoke
  // walks 5+ screens.
  timeout: 120_000,

  // Serial — see header note on SQLite locks.
  fullyParallel: false,
  workers: 1,

  // CI gets 1 retry; local dev gets fast failure feedback.
  retries: process.env.CI ? 1 : 0,

  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',

  use: {
    // The Electron renderer never loads over HTTP; this placeholder
    // satisfies the `use.baseURL` type and any stray `page.goto`
    // calls. Real navigation happens through Playwright's CDP
    // connection into the Electron BrowserWindow.
    baseURL: 'http://localhost',
    // Keep traces for postmortem; screenshots are saved explicitly by
    // each spec at the steps the team wants to see.
    trace: 'retain-on-failure',
  },

  projects: [
    {
      name: 'electron',
      testIgnore: /installer-smoke\.spec\.ts$/,
      use: {
        // @ts-expect-error -- Playwright types accept `_electron` under
        // `use`, but the type definition is on the project entry and
        // resolves via the `_electron` helper at launch time.
        _electron: {
          // `dist/main/index.js` is the bundled main entry
          // (electron-vite build emits it). Launching with `args: ['.']`
          // tells Electron to use the project's `package.json#main`
          // (which is exactly that path). `cwd` pins the working dir
          // to the repo root so `applyMigrations(getDb(), './drizzle')`
          // resolves to the committed migration folder.
          args: ['.'],
          cwd: process.cwd(),
          env: {
            ...process.env,
            // Per-project e2e env (test specs layer their own
            // EPR_USER_DATA_DIR / E2E_SEED_ADMIN overrides on top).
            ELECTRON_ENABLE_LOGGING: '1',
          },
        },
      },
    },
    {
      name: 'installer-smoke',
      // Hosts-level: only runs the installer artifact sanity check.
      // The spec calls `test.skip()` on non-windows so the project
      // is essentially a no-op outside the windows-latest CI job.
      testMatch: /installer-smoke\.spec\.ts$/,
      use: {
        ...devices['Desktop Chrome'],
      },
    },
    {
      name: 'web-skeleton',
      // Placeholder for renderer-only smoke tests (loader, splash,
      // locale toggle). NO spec uses it today.
      testIgnore: /.*\.spec\.ts$/,
      use: { ...devices['Desktop Chrome'] },
    },
  ],
})
