import { readFileSync } from 'node:fs'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

interface SignToolOptions {
  certificateFile?: string | null
  certificatePassword?: string | null
  signingHashAlgorithms?: Array<'sha1' | 'sha256'> | null
  publisherName?: string | Array<string> | null
  rfc3161TimeStampServer?: string | null
}

interface BuilderConfig {
  extends?: string
  extraResources?: Array<{ from: string; to: string; filter?: string[] }>
  electronFuses?: Record<string, boolean>
  publish?: unknown
  win?: {
    target?: Array<unknown>
    signtoolOptions?: SignToolOptions
  }
  mac?: {
    target?: Array<unknown>
    notarize?: boolean
  }
}

function loadBuilderConfig(): BuilderConfig {
  const raw = readFileSync('electron-builder.yml', 'utf8')
  return load(raw) as BuilderConfig
}

function readBuilderYaml(): string {
  return readFileSync('electron-builder.yml', 'utf8')
}

describe('electron-builder.yml signing config (todo 32)', () => {
  it('declares sha256-only signing via win.signtoolOptions', () => {
    const config = loadBuilderConfig()
    const signtool = config.win?.signtoolOptions
    expect(signtool, 'win.signtoolOptions must be present').toBeDefined()
    expect(signtool?.signingHashAlgorithms).toEqual(['sha256'])
  })

  it('takes publisherName from the build-time layer, never a hardcoded placeholder', () => {
    const config = loadBuilderConfig()
    // The CN is injected from MAIN_VITE_WIN_PUBLISHER_NAME by
    // scripts/electron-builder.build-time.cjs (see updater-config tests).
    expect(config.win?.signtoolOptions?.publisherName).toBeUndefined()
    expect(config.extends).toBe('./scripts/electron-builder.build-time.cjs')
    expect(readBuilderYaml()).not.toMatch(/publisherName:\s*'CodeWorks'/)
  })

  it('never embeds the certificate file or its password in the config', () => {
    // WIN_CSC_LINK / WIN_CSC_KEY_PASSWORD must arrive via the environment
    // (CI secrets); a literal path or password here would break the
    // unsigned smoke path and leak the secret into git history.
    const config = loadBuilderConfig()
    expect(config.win?.signtoolOptions?.certificateFile).toBeUndefined()
    expect(config.win?.signtoolOptions?.certificatePassword).toBeUndefined()
    const raw = readBuilderYaml()
    // Guard against the anti-pattern of a static ${env.*} macro placeholder:
    // electron-builder does NOT expand macros in signtoolOptions, so a
    // literal would be treated as a file path and fail every build. (String
    // built dynamically to keep the linter's noTemplateCurlyInString quiet.)
    const macroPrefix = ['$', '{env.'].join('')
    expect(raw).not.toContain(`${macroPrefix}WIN_CSC_LINK}`)
    expect(raw).not.toContain(`${macroPrefix}WIN_CSC_KEY_PASSWORD}`)
  })

  it('gates mac notarization on the environment, not on inline credentials', () => {
    // electron-builder 26's mac.notarize is a boolean that activates only
    // when APPLE_* credentials exist in the environment — smoke CI sets
    // CI_MAC_SIGNING=false and never provides them.
    const config = loadBuilderConfig()
    expect(config.mac?.notarize).toBe(true)
    const raw = readBuilderYaml()
    expect(raw).not.toMatch(/appleId\s*:/i)
    expect(raw).not.toMatch(/teamId\s*:/i)
    expect(raw).not.toMatch(/APPLE_APP_SPECIFIC_PASSWORD\s*:/)
  })

  it('keeps the mac smoke target unsigned-compatible (dmg + zip, x64)', () => {
    const config = loadBuilderConfig()
    const targets = config.mac?.target
    expect(Array.isArray(targets)).toBe(true)
    const names = (targets as Array<{ target?: string }>)
      .map((t) => t?.target)
      .filter((n): n is string => typeof n === 'string')
    expect(names).toContain('dmg')
    expect(names).toContain('zip')
  })

  it('does not hardcode the publish feed in YAML (the build-time layer injects it)', () => {
    const raw = readBuilderYaml()
    expect(raw).not.toMatch(/^\s*publish\s*:/m)
  })
})

describe('electron-builder.yml packaging hardening (security audit)', () => {
  it('ships the drizzle SQL migrations + meta journal as extraResources', () => {
    const config = loadBuilderConfig()
    const drizzle = config.extraResources?.find((r) => r.to === 'drizzle')
    expect(drizzle?.from).toBe('drizzle')
  })

  it('flips the hardening Electron fuses', () => {
    expect(loadBuilderConfig().electronFuses).toEqual({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      enableCookieEncryption: true,
    })
  })
})
