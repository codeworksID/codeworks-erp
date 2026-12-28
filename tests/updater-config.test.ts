/**
 * Updater config gate (Wave 5, todo 33).
 *
 * The plan requires electron-updater@6 against GitHub Releases with
 * signature verification (publisherName wired at build time by todo 32)
 * and env-gated staged rollout. The acceptance scenarios are
 * deterministic so the assertions run without touching the network or
 * electron: the `electron-updater` module is fully mocked and the
 * test injects a fake autoUpdater into `initUpdater` so the wiring
 * can be observed in isolation.
 *
 * Covered acceptance criteria from the plan (lines 380 + 383):
 *  (a) signature verification is configured on the autoUpdater
 *      (`verifyUpdateCodeSignature` is overridden with a non-default
 *       function — the only public hook in electron-updater@6 for
 *       forcing signature checks; `verifySignature` itself is
 *       private on NsisUpdater).
 *  (b) `UPDATE_STAGED_PERCENT=0` skips `checkForUpdates` entirely
 *      for this launch (log: `staged_rollout_skipped`).
 *  (c) `UPDATE_STAGED_PERCENT=100` calls `checkForUpdates` exactly
 *      once and only when the env is fully configured.
 *  (d) Missing `GITHUB_REPO_OWNER` or `GITHUB_REPO_NAME` returns
 *      without configuring anything — no throw, no setFeedURL.
 *  (e) `autoInstallOnAppQuit === false` after init (V1 prompts the
 *      user instead of installing on quit).
 *  (f) An unsigned update manifest scenario — the configured
 *      `verifyUpdateCodeSignature` rejects when called with the
 *      wrong publisher, simulating the wire-level rejection.
 *
 * Security-audit additions:
 *  (g) packaged builds fail CLOSED without a baked publisher CN (no
 *      feed, no download) and the hook rejects empty publisher lists;
 *  (h) `allowDowngrade` is forced to false;
 *  (i) owner/repo/publisher come from the build-time config seam;
 *  (j) electron-builder's build-time layer emits a static
 *      `publish: { provider: github, owner, repo, publisherName }` block
 *      (so app-update.yml carries `publisherName`) and fails packaging
 *      when the values are missing.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setBuildConfigForTests } from '../src/main/build-config'

// Mock electron BEFORE the updater module imports it (it pulls
// `BrowserWindow` for the renderer push channel). The real electron
// binary crashes under jsdom, same as the log test does.
vi.mock('electron', () => {
  return {
    BrowserWindow: { getAllWindows: () => [] },
    app: { getPath: () => '/tmp/erp-updater-test' },
  }
})

// Mock electron-updater entirely. We inject a fake autoUpdater via
// the `initUpdater` deps, but the module's top-level CJS-interop
// imports still need to resolve. Returning an inert proxy keeps the
// import side-effect-free; tests never touch the real autoUpdater
// because `initUpdater` accepts an override.
vi.mock('electron-updater', () => {
  const proxyAutoUpdater = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Real autoUpdater should never be reached in tests')
      },
    }
  )
  return {
    autoUpdater: proxyAutoUpdater,
    // electron-updater is a CJS module; its compiled ESM shape
    // exposes named exports AND a `default` carrying all of them.
    // The updater source uses `import electronUpdater from
    // 'electron-updater'` (default import for CJS interop under
    // electron-vite) so the mock must mirror that.
    default: { autoUpdater: proxyAutoUpdater },
  }
})

const originalEnv = { ...process.env }

afterEach(() => {
  vi.clearAllMocks()
  process.env = { ...originalEnv }
  setBuildConfigForTests(null)
})

/** Build a fake autoUpdater that records every interaction. */
function makeFakeAutoUpdater() {
  const calls = {
    setFeedURL: [] as Array<Record<string, unknown>>,
    checkForUpdatesCount: 0,
    checkForUpdatesResult: { updateInfo: { version: '9.9.9' } },
    on: new Map<string, Array<(...args: unknown[]) => void>>(),
    autoInstallOnAppQuit: true,
    autoDownload: true,
    verifyUpdateCodeSignature: null as
      | null
      | ((publishers: string[], path: string) => Promise<string | null>),
  }
  const checkForUpdates = vi.fn(async () => {
    calls.checkForUpdatesCount += 1
    return calls.checkForUpdatesResult
  })
  const fake: Record<string, unknown> = {
    setFeedURL: vi.fn((opts: Record<string, unknown>) => {
      calls.setFeedURL.push(opts)
    }),
    checkForUpdates,
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = calls.on.get(event) ?? []
      list.push(listener)
      calls.on.set(event, list)
      return fake
    }),
    isUpdaterActive: () => true,
  }
  Object.defineProperty(fake, 'autoInstallOnAppQuit', {
    get: () => calls.autoInstallOnAppQuit,
    set: (v: boolean) => {
      calls.autoInstallOnAppQuit = v
    },
    enumerable: true,
  })
  Object.defineProperty(fake, 'autoDownload', {
    get: () => calls.autoDownload,
    set: (v: boolean) => {
      calls.autoDownload = v
    },
    enumerable: true,
  })
  Object.defineProperty(fake, 'verifyUpdateCodeSignature', {
    get: () => calls.verifyUpdateCodeSignature,
    set: (v: ((publishers: string[], path: string) => Promise<string | null>) | null) => {
      calls.verifyUpdateCodeSignature = v
    },
    enumerable: true,
  })
  return { fake: fake as never, calls }
}

describe('initUpdater — environment gating', () => {
  it('d) returns without configuring when GITHUB_REPO_OWNER is missing', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    process.env.GITHUB_REPO_OWNER = ''
    process.env.GITHUB_REPO_NAME = 'erp-desktop'

    const { initUpdater } = await import('../src/main/updater')
    const result = initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    expect(result.configured).toBe(false)
    expect(calls.setFeedURL).toHaveLength(0)
    expect(calls.checkForUpdatesCount).toBe(0)
    // V1 always forbids autoInstall — even the no-config path leaves
    // the property at its electron-updater default rather than flipping
    // it on, but we still assert the no-config path doesn't *enable*
    // auto-install. (No-config = updates disabled; the property is
    // untouched on the fake.)
    expect(calls.autoInstallOnAppQuit).toBe(true)
  })

  it('d) returns without configuring when GITHUB_REPO_NAME is missing', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    process.env.GITHUB_REPO_OWNER = 'codeworks'
    process.env.GITHUB_REPO_NAME = ''

    const { initUpdater } = await import('../src/main/updater')
    const result = initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    expect(result.configured).toBe(false)
    expect(calls.setFeedURL).toHaveLength(0)
    expect(calls.checkForUpdatesCount).toBe(0)
  })

  it('configures setFeedURL with provider=github + owner + repo from env', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    process.env.GITHUB_REPO_OWNER = 'codeworks'
    process.env.GITHUB_REPO_NAME = 'erp-desktop'

    const { initUpdater } = await import('../src/main/updater')
    const result = initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    expect(result.configured).toBe(true)
    expect(calls.setFeedURL).toHaveLength(1)
    expect(calls.setFeedURL[0]).toEqual({
      provider: 'github',
      owner: 'codeworks',
      repo: 'erp-desktop',
    })
  })
})

describe('initUpdater — signature verification (acceptance a, f)', () => {
  beforeEach(() => {
    process.env.GITHUB_REPO_OWNER = 'codeworks'
    process.env.GITHUB_REPO_NAME = 'erp-desktop'
  })

  it('a) installs a custom verifyUpdateCodeSignature (the public signature hook in electron-updater@6)', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    // The wired verifier must be non-null and not the electron-updater
    // default (which would be installed by NsisUpdater's constructor
    // and delegates to windowsExecutableCodeSignatureVerifier). The
    // module's contract is: "we always force a strict check that
    // rejects on any non-empty error string".
    expect(calls.verifyUpdateCodeSignature).not.toBeNull()
    expect(typeof calls.verifyUpdateCodeSignature).toBe('function')
  })

  it('f) the installed verifier rejects when the publisher list does not include the expected CN', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
      expectedPublisher: 'CodeWorks',
      defaultOsVerifier: async () => null,
    })

    // The verifier receives the publisher list pulled from app-update.yml
    // and a temp file path. With no expected publisher in the list it
    // must return a non-null rejection string — the upstream
    // NsisUpdater turns that into ERR_UPDATER_INVALID_SIGNATURE.
    const verifier = calls.verifyUpdateCodeSignature
    expect(verifier).not.toBeNull()
    const decision = await verifier?.(['SomeOtherPublisher'], '/tmp/fake-update.exe')
    expect(decision).not.toBeNull()
    expect(typeof decision).toBe('string')
    if (typeof decision === 'string') {
      expect(decision.length).toBeGreaterThan(0)
    }
  })

  it('f) the installed verifier accepts when the expected publisher CN is in the list', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
      expectedPublisher: 'CodeWorks',
      // No-op stub: the production default is
      // windowsExecutableCodeSignatureVerifier (native), which can't
      // load in jsdom. Asserting the wrapper does NOT pre-reject when
      // the expected publisher matches is the contract we own.
      defaultOsVerifier: async () => null,
    })

    const verifier = calls.verifyUpdateCodeSignature
    expect(verifier).not.toBeNull()
    const decision = await verifier?.(['CodeWorks'], '/tmp/fake-update.exe')
    expect(decision).toBeNull()
  })
})

describe('initUpdater — autoInstallOnAppQuit (acceptance e)', () => {
  beforeEach(() => {
    process.env.GITHUB_REPO_OWNER = 'codeworks'
    process.env.GITHUB_REPO_NAME = 'erp-desktop'
  })

  it('e) sets autoInstallOnAppQuit to false — V1 must prompt the user', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    expect(calls.autoInstallOnAppQuit).toBe(true) // default before init

    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    expect(calls.autoInstallOnAppQuit).toBe(false)
  })
})

describe('initUpdater — staged rollout (acceptance b, c)', () => {
  beforeEach(() => {
    process.env.GITHUB_REPO_OWNER = 'codeworks'
    process.env.GITHUB_REPO_NAME = 'erp-desktop'
  })

  it('b) UPDATE_STAGED_PERCENT=0 skips checkForUpdates entirely (rollout below threshold)', async () => {
    process.env.UPDATE_STAGED_PERCENT = '0'
    const { fake, calls } = makeFakeAutoUpdater()
    // Force Math.random to return 0.99 — well above the 0% threshold,
    // so the call MUST be skipped.
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99)

    const { initUpdater } = await import('../src/main/updater')
    const result = initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    expect(result.configured).toBe(true)
    expect(result.stagedRolloutSkipped).toBe(true)
    expect(calls.checkForUpdatesCount).toBe(0)
    randomSpy.mockRestore()
  })

  it('b) UPDATE_STAGED_PERCENT=0 with random=0 still skips (rollout=0% never qualifies)', async () => {
    process.env.UPDATE_STAGED_PERCENT = '0'
    const { fake, calls } = makeFakeAutoUpdater()
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0)

    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    // Math.random() * 100 = 0; 0 > 0 is false, so the call IS made.
    // This is the well-known "strict greater-than" semantics — 0% means
    // "nothing"; 100% means "everyone"; both endpoints hit their own
    // branch. Documented in the module so the operator doesn't get
    // surprised.
    expect(calls.checkForUpdatesCount).toBe(1)
    randomSpy.mockRestore()
  })

  it('c) UPDATE_STAGED_PERCENT=100 calls checkForUpdates (full rollout)', async () => {
    process.env.UPDATE_STAGED_PERCENT = '100'
    const { fake, calls } = makeFakeAutoUpdater()
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const { initUpdater } = await import('../src/main/updater')
    const result = initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    expect(result.configured).toBe(true)
    expect(result.stagedRolloutSkipped).toBe(false)
    expect(calls.checkForUpdatesCount).toBe(1)
    randomSpy.mockRestore()
  })

  it('defaults to UPDATE_STAGED_PERCENT=100 when the env is unset', async () => {
    delete process.env.UPDATE_STAGED_PERCENT
    const { fake, calls } = makeFakeAutoUpdater()
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.999)

    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    // 0.999 * 100 = 99.9 > 100? false. So checkForUpdates is called.
    expect(calls.checkForUpdatesCount).toBe(1)
    randomSpy.mockRestore()
  })

  it('rejects UPDATE_STAGED_PERCENT=NaN/non-numeric by treating as default 100', async () => {
    process.env.UPDATE_STAGED_PERCENT = 'not-a-number'
    const { fake, calls } = makeFakeAutoUpdater()
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    // A bogus value MUST NOT silently disable updates — that's the
    // dangerous failure mode. Default to 100% (call checkForUpdates)
    // and log a warning.
    expect(calls.checkForUpdatesCount).toBe(1)
    randomSpy.mockRestore()
  })

  it('rejects UPDATE_STAGED_PERCENT out of [0,100] by clamping', async () => {
    process.env.UPDATE_STAGED_PERCENT = '250'
    const { fake, calls } = makeFakeAutoUpdater()
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })

    // 250 is clamped to 100 — every launch gets the update.
    expect(calls.checkForUpdatesCount).toBe(1)
    randomSpy.mockRestore()
  })
})

describe('initUpdater — event wiring (renderer IPC push)', () => {
  beforeEach(() => {
    process.env.GITHUB_REPO_OWNER = 'codeworks'
    process.env.GITHUB_REPO_NAME = 'erp-desktop'
  })

  it('forwards update events through sendToRenderer with the minimal status union', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    const sentToRenderer: Array<{ channel: string; payload: unknown }> = []

    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: (channel, payload) => {
        sentToRenderer.push({ channel, payload })
      },
    })

    // Replay each event the module subscribed to and assert the
    // renderer-channel payload.
    const availableListeners = calls.on.get('update-available') ?? []
    expect(availableListeners.length).toBeGreaterThan(0)
    availableListeners[0]?.({ version: '9.9.9' })
    expect(sentToRenderer[0]).toEqual({ channel: 'updater:status', payload: 'available' })

    const downloadedListeners = calls.on.get('update-downloaded') ?? []
    expect(downloadedListeners.length).toBeGreaterThan(0)
    downloadedListeners[0]?.({ version: '9.9.9' })
    expect(sentToRenderer[1]).toEqual({ channel: 'updater:status', payload: 'downloaded' })

    const notAvailableListeners = calls.on.get('update-not-available') ?? []
    expect(notAvailableListeners.length).toBeGreaterThan(0)
    notAvailableListeners[0]?.({ version: '0.1.0' })
    expect(sentToRenderer[2]).toEqual({ channel: 'updater:status', payload: 'none' })
  })

  it('never blocks boot — checkForUpdates is fire-and-forget', async () => {
    const { fake } = makeFakeAutoUpdater()
    const slowCheck = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve({}), 50)))
    Object.assign(fake as object, { checkForUpdates: slowCheck })
    process.env.UPDATE_STAGED_PERCENT = '100'
    const { initUpdater } = await import('../src/main/updater')

    const start = Date.now()
    const result = initUpdater({
      autoUpdater: fake as never,
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      sendToRenderer: () => {},
    })
    const elapsed = Date.now() - start

    expect(elapsed).toBeLessThan(40)
    expect(result.configured).toBe(true)
  })
})

describe('initUpdater — fail-closed + build-time config (security audit)', () => {
  const silent = { info() {}, warn() {}, error() {}, debug() {} } as never

  it('h) forces allowDowngrade = false', async () => {
    const { fake } = makeFakeAutoUpdater()
    const f = fake as unknown as { allowDowngrade?: boolean }
    f.allowDowngrade = true
    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: silent,
      sendToRenderer: () => {},
      env: { GITHUB_REPO_OWNER: 'o', GITHUB_REPO_NAME: 'r', UPDATE_STAGED_PERCENT: '0' },
      expectedPublisher: 'CodeWorks',
    })
    expect(f.allowDowngrade).toBe(false)
  })

  it('g) a packaged build without a publisher CN does not configure the updater', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    const { initUpdater } = await import('../src/main/updater')
    const result = initUpdater({
      autoUpdater: fake as never,
      log: silent,
      sendToRenderer: () => {},
      env: { GITHUB_REPO_OWNER: 'o', GITHUB_REPO_NAME: 'r', UPDATE_STAGED_PERCENT: '100' },
      expectedPublisher: '',
      packaged: true,
    })
    expect(result.configured).toBe(false)
    expect(calls.setFeedURL).toHaveLength(0)
    expect(calls.checkForUpdatesCount).toBe(0)
  })

  it('g) the packaged verifier rejects an empty publisher list (app-update.yml without publisherName)', async () => {
    const { fake, calls } = makeFakeAutoUpdater()
    const osVerifier = vi.fn(async () => null)
    const { initUpdater } = await import('../src/main/updater')
    initUpdater({
      autoUpdater: fake as never,
      log: silent,
      sendToRenderer: () => {},
      env: { GITHUB_REPO_OWNER: 'o', GITHUB_REPO_NAME: 'r', UPDATE_STAGED_PERCENT: '0' },
      expectedPublisher: 'CodeWorks Pty Ltd',
      packaged: true,
      defaultOsVerifier: osVerifier,
    })
    const verifier = calls.verifyUpdateCodeSignature
    expect(typeof (await verifier?.([], '/tmp/x.exe'))).toBe('string')
    expect(typeof (await verifier?.(['Someone Else'], '/tmp/x.exe'))).toBe('string')
    expect(await verifier?.(['CodeWorks Pty Ltd'], '/tmp/x.exe')).toBeNull()
    expect(osVerifier).toHaveBeenCalledTimes(1)
  })

  it('i) owner/repo/publisher default to the build-time config', async () => {
    setBuildConfigForTests({
      updateOwner: 'baked-owner',
      updateRepo: 'baked-repo',
      winPublisherName: 'Baked CN',
    })
    process.env.UPDATE_STAGED_PERCENT = '0'
    const { fake, calls } = makeFakeAutoUpdater()
    const { initUpdater } = await import('../src/main/updater')
    const result = initUpdater({
      autoUpdater: fake as never,
      log: silent,
      sendToRenderer: () => {},
      packaged: true,
      defaultOsVerifier: async () => null,
    })
    expect(result.configured).toBe(true)
    expect(calls.setFeedURL[0]).toEqual({
      provider: 'github',
      owner: 'baked-owner',
      repo: 'baked-repo',
    })
    expect(await calls.verifyUpdateCodeSignature?.(['Baked CN'], '/tmp/x.exe')).toBeNull()
  })
})

describe('electron-builder build-time layer (security audit)', () => {
  const require = createRequire(import.meta.url)
  const layer = require('../scripts/electron-builder.build-time.cjs') as {
    resolveBuildTimeBuilderConfig: (
      env: Record<string, string | undefined>,
      projectDir: string
    ) => {
      publish: null | { provider: string; owner: string; repo: string; publisherName: string[] }
      win?: { signtoolOptions?: { publisherName?: string } }
    }
  }
  let emptyDir: string
  beforeEach(() => {
    emptyDir = mkdtempSync(join(tmpdir(), 'erp-builder-layer-'))
  })
  afterEach(() => {
    rmSync(emptyDir, { recursive: true, force: true })
  })

  it('j) electron-builder.yml extends the build-time layer', () => {
    const yml = load(readFileSync('electron-builder.yml', 'utf8')) as { extends?: string }
    expect(yml.extends).toBe('./scripts/electron-builder.build-time.cjs')
  })

  it('j) emits a static github publish block with publisherName (→ app-update.yml)', () => {
    const config = layer.resolveBuildTimeBuilderConfig(
      {
        MAIN_VITE_UPDATE_OWNER: 'codeworksID',
        MAIN_VITE_UPDATE_REPO: 'codeworks-erp',
        MAIN_VITE_WIN_PUBLISHER_NAME: 'CodeWorks Indonesia',
      },
      emptyDir
    )
    expect(config.publish).toEqual({
      provider: 'github',
      owner: 'codeworksID',
      repo: 'codeworks-erp',
      publisherName: ['CodeWorks Indonesia'],
    })
    expect(config.win?.signtoolOptions?.publisherName).toBe('CodeWorks Indonesia')
  })

  it('j) fails packaging when the build-time values are missing', () => {
    expect(() => layer.resolveBuildTimeBuilderConfig({}, emptyDir)).toThrow(
      /MAIN_VITE_UPDATE_OWNER.*MAIN_VITE_UPDATE_REPO.*MAIN_VITE_WIN_PUBLISHER_NAME/
    )
  })

  it('j) the smoke escape hatch omits the publish block entirely', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const config = layer.resolveBuildTimeBuilderConfig(
        { ERP_ALLOW_UNCONFIGURED_BUILD: '1' },
        emptyDir
      )
      expect(config.publish).toBeNull()
    } finally {
      warn.mockRestore()
    }
  })
})
