/**
 * Channel manifest — the Rust port's copy of the channel registry.
 *
 * `crates/erp-core/channels.json` is generated from the TypeScript
 * registry (`npm run gen:channels`) and compiled into the Rust core, so
 * Rust knows every channel name, who may call it and which database it
 * runs on, without re-implementing the rules by hand.
 *
 * Covered:
 *   - the manifest lists exactly the channels in `ipcChannels`, sorted;
 *   - each entry is exactly `{ channel, policy, scope }`, `policy` equal to
 *     `policyFor` and `scope` equal to `scopeFor` (plan multi-company: `global` runs on
 *     the home file, `company` on the session company's file);
 *   - there are 415 channels and 10 public ones (a drift alarm);
 *   - exactly the 35 channels listed below are `global`.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

const { ipcChannels } = await import('../../src/shared/ipc')
const { policyFor } = await import('../../src/main/auth/ipc-policy')

type ChannelScope = 'global' | 'company'
const CHANNEL_SCOPE_PATH: string = '../../src/main/auth/channel-scope.ts'

/** The channels that run on the home file (plan multi-company, D1). */
const GLOBAL_CHANNELS = [
  'app:healthcheck',
  'app:setUiLocale',
  'auth:autoLogin',
  'auth:createInitialAdmin',
  'auth:getMode',
  'auth:lock',
  'auth:login',
  'auth:logout',
  'auth:needsSetup',
  'auth:validateSession',
  'backup:createNow',
  'backup:list',
  'backup:prune',
  'companies:create',
  'companies:list',
  'companies:removeMember',
  'companies:rename',
  'companies:switch',
  'offsite:configure',
  'offsite:copyNow',
  'offsite:disable',
  'offsite:getStatus',
  'offsite:pickBackupFile',
  'offsite:pickFolder',
  'offsite:restoreFromFile',
  'restore:lastResult',
  'restore:listPending',
  'restore:request',
  'support:generateBundle',
  'updates:getStatus',
  'updates:install',
  'users:create',
  'users:list',
  'users:resetPassword',
  'users:update',
]

interface ManifestEntry {
  channel: string
  policy: 'public' | 'authenticated' | 'admin'
  scope: ChannelScope
}

async function expectedManifest(): Promise<ManifestEntry[]> {
  const { scopeFor } = (await import(CHANNEL_SCOPE_PATH)) as {
    scopeFor: (channel: string) => ChannelScope
  }
  return Object.keys(ipcChannels)
    .sort()
    .map((channel) => ({
      channel,
      policy: policyFor(channel),
      scope: scopeFor(channel),
    }))
}

function readManifest(): ManifestEntry[] {
  const file = resolve('crates', 'erp-core', 'channels.json')
  return JSON.parse(readFileSync(file, 'utf8')) as ManifestEntry[]
}

describe('channel manifest (crates/erp-core/channels.json)', () => {
  it('lists every channel of the TypeScript registry, sorted, with its policy and scope', async () => {
    expect(readManifest()).toEqual(await expectedManifest())
  })

  it('has 415 channels, 10 of them public, and no paid-feature key', () => {
    const manifest = readManifest()
    expect(manifest.length).toBe(415)
    expect(manifest.filter((e) => e.policy === 'public').length).toBe(10)
    for (const entry of manifest) expect(Object.keys(entry)).toEqual(['channel', 'policy', 'scope'])
  })

  it('runs exactly the listed channels on the home file', () => {
    const manifest = readManifest()
    const global = manifest.filter((e) => e.scope === 'global').map((e) => e.channel)
    expect(global).toEqual(GLOBAL_CHANNELS)
    expect(global.length).toBe(35)
    expect(manifest.filter((e) => e.scope === 'company').length).toBe(380)
  })

  it('ends with a newline and uses two-space indentation (stable diffs)', async () => {
    const text = readFileSync(resolve('crates', 'erp-core', 'channels.json'), 'utf8')
    expect(text).toBe(`${JSON.stringify(await expectedManifest(), null, 2)}\n`)
  })
})
