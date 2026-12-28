/**
 * Installer smoke — host-level artifact sanity check (plan todo 36).
 *
 * Validates the produced NSIS installer artifact without launching
 * it.
 *
 * Cross-platform behavior:
 *   - Windows (`process.platform === 'win32'`): if a `release/`
 *     directory exists with a real `CodeWorks-ERP-*.exe` + matching
 *     `latest.yml` + `<installer>.blockmap`, assert them. If no
 *     artifact exists yet (CI hasn't built the installer), skip
 *     with a clear reason.
 *   - Non-windows: skip immediately with the documented reason.
 *     The windows-latest job sets `ERP_INSTALLER_PATH` from the
 *     post-dist artifact; macOS/Linux do not exercise the NSIS
 *     install path (electron-builder needs wine for cross-build).
 *
 * `ERP_INSTALLER_PATH` env override: when set to a specific `*.exe`
 * path, the spec uses that exact file instead of globbing `release/`.
 * Used by the windows-latest CI job, where the artifact's name is
 * version-suffixed and stable across builds.
 *
 * Skipping is NOT a failure — the spec explicitly distinguishes
 * "no installer produced yet" from "real installer is bad". A real
 * failure is a missing MZ header or empty latest.yml.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'playwright/test'

const RELEASE_DIR = join(process.cwd(), 'release')
// `artifactName` in electron-builder.yml.
const SETUP_PATTERN = /^CodeWorks-ERP-.+\.exe$/

test('installer artifact exists and is a valid NSIS bundle', () => {
  // ── Cross-platform gate ─────────────────────────────────────────
  // The Windows NSIS installer is built on windows-latest. macOS /
  // Linux CI jobs upload no installer; they skip with an explicit
  // reason rather than fail-as-missing.
  if (process.platform !== 'win32') {
    test.skip(
      true,
      `installer smoke is Windows-only (current platform: ${process.platform}); the windows-latest CI job runs this spec against the uploaded artifact`
    )
    return
  }

  // ── Locate the installer ─────────────────────────────────────────
  const envPath = process.env.ERP_INSTALLER_PATH
  let installerPath: string | null = null

  if (envPath && existsSync(envPath)) {
    installerPath = envPath
  } else if (existsSync(RELEASE_DIR)) {
    const candidates = readdirSync(RELEASE_DIR)
      .filter((name) => SETUP_PATTERN.test(name))
      .map((name) => join(RELEASE_DIR, name))
    if (candidates.length > 0) {
      // Most-recently-modified wins (robust to version suffixes).
      candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
      installerPath = candidates[0] ?? null
    }
  }

  if (installerPath === null) {
    test.skip(
      true,
      'no NSIS installer found; set ERP_INSTALLER_PATH or run `npm run dist -- --win nsis` first'
    )
    return
  }

  // ── Size assertion ───────────────────────────────────────────────
  // A real NSIS bundle is tens of MB; under 1 MB means the build
  // produced a stub or a partial link. The check guards against the
  // "silent packaging failure" failure mode.
  const stats = statSync(installerPath)
  const ONE_MB = 1024 * 1024
  expect(
    stats.size,
    `installer ${installerPath} is only ${stats.size} bytes — too small to be a real NSIS bundle`
  ).toBeGreaterThan(ONE_MB)

  // ── MZ magic header ──────────────────────────────────────────────
  // NSIS executables are PE binaries: first two bytes are the DOS
  // MZ signature (0x4D 0x5A). A missing header means the file is
  // NOT a Windows executable (HTML 404 page named `.exe`, a
  // corrupted download, a stray stub).
  const fd = readFileSync(installerPath)
  expect(fd.length, 'installer file is empty — build failed before linking').toBeGreaterThan(2)
  expect(fd[0], `first byte is 0x${fd[0]?.toString(16)}, expected 0x4d ('M')`).toBe(0x4d)
  expect(fd[1], `second byte is 0x${fd[1]?.toString(16)}, expected 0x5a ('Z')`).toBe(0x5a)

  // ── latest.yml (electron-updater manifest) ──────────────────────
  // electron-updater reads `version` + `files` from this file to
  // know what to download. Missing/empty here means auto-update is
  // silently broken.
  const latestYml = join(RELEASE_DIR, 'latest.yml')
  expect(existsSync(latestYml), `expected ${latestYml} to exist alongside the installer`).toBe(true)

  const latestContents = readFileSync(latestYml, 'utf8')
  expect(
    latestContents,
    'latest.yml is empty — electron-builder did not write the manifest'
  ).toBeTruthy()
  expect(
    /^\s*version\s*:/m.test(latestContents),
    'latest.yml missing top-level `version:` key'
  ).toBe(true)
  expect(/^\s*files\s*:/m.test(latestContents), 'latest.yml missing top-level `files:` key').toBe(
    true
  )

  // ── <installer>.blockmap (differential updates) ────────────────
  // Without it electron-updater downloads the whole installer each time.
  expect(existsSync(`${installerPath}.blockmap`), 'the installer has no .blockmap').toBe(true)
})
