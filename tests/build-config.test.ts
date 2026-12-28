/**
 * Build-time trust anchors.
 *
 * `getBuildConfig()` must:
 *   - honour the explicit test seam and (UNPACKAGED only) process.env
 *     fallbacks, including the legacy variable names;
 *   - IGNORE process.env and the test seam entirely in a packaged
 *     build, so a user who can set an env var cannot swap the update
 *     feed or the publisher the updater trusts.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { getBuildConfig, isPackagedRuntime, setBuildConfigForTests } from '../src/main/build-config'

const originalEnv = { ...process.env }
const originalExecPath = process.execPath

/** Pretend to be an installed Electron app for the duration of `fn`. */
function asPackagedApp(fn: () => void): void {
  Object.defineProperty(process.versions, 'electron', {
    value: '44.4.5',
    configurable: true,
    enumerable: true,
    writable: true,
  })
  process.execPath = 'C:\\Program Files\\CodeWorks ERP\\CodeWorks ERP.exe'
  try {
    fn()
  } finally {
    delete (process.versions as Record<string, string | undefined>).electron
    process.execPath = originalExecPath
  }
}

afterEach(() => {
  process.env = { ...originalEnv }
  setBuildConfigForTests(null)
})

describe('getBuildConfig', () => {
  it('unit tests are never "packaged"', () => {
    expect(isPackagedRuntime()).toBe(false)
  })

  it('unpackaged: reads MAIN_VITE_* first, then the legacy env names', () => {
    process.env.GITHUB_REPO_OWNER = 'legacy-owner'
    process.env.GITHUB_REPO_NAME = 'legacy-repo'
    expect(getBuildConfig().updateOwner).toBe('legacy-owner')
    expect(getBuildConfig().updateRepo).toBe('legacy-repo')
    process.env.MAIN_VITE_UPDATE_OWNER = 'vite-owner'
    expect(getBuildConfig().updateOwner).toBe('vite-owner')
  })

  it('the test seam wins in unpackaged runs', () => {
    process.env.GITHUB_REPO_OWNER = 'env-owner'
    setBuildConfigForTests({ updateOwner: 'seam-owner' })
    expect(getBuildConfig().updateOwner).toBe('seam-owner')
  })

  it('packaged: process.env overrides and the test seam are ignored entirely', () => {
    process.env.MAIN_VITE_UPDATE_OWNER = 'evil'
    process.env.MAIN_VITE_WIN_PUBLISHER_NAME = 'evil'
    process.env.GITHUB_REPO_OWNER = 'evil'
    process.env.GITHUB_REPO_NAME = 'evil'
    setBuildConfigForTests({ updateOwner: 'seam-owner' })
    asPackagedApp(() => {
      expect(isPackagedRuntime()).toBe(true)
      const config = getBuildConfig()
      // Nothing was baked into the unit-test "bundle", so every trust
      // anchor is empty → the updater stays off.
      expect(config.updateOwner).toBe('')
      expect(config.updateRepo).toBe('')
      expect(config.winPublisherName).toBe('')
    })
  })
})
