/**
 * `scripts/gen-channel-manifest.ts` — channel manifest generator (todo 3, GAP-2).
 *
 * Run via:
 *
 *   npm run gen:channels
 *
 * Reads the TypeScript channel registry and its authorization policy and
 * writes `crates/erp-core/channels.json`: one entry per channel, sorted by
 * name, with the channel's policy (`public | authenticated | admin`) and the
 * database it runs on (`global` = the home file, `company` = the file of the
 * caller's current company).
 * The Rust core compiles that file in, so it knows channel names and rules
 * without re-implementing them.
 *
 * The output is deterministic: sorted keys, two-space indentation, trailing
 * newline. Never hand-edit `channels.json` — regenerate it.
 */
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type ChannelScope, scopeFor } from '../src/main/auth/channel-scope'
import { policyFor } from '../src/main/auth/ipc-policy'
import { ipcChannels } from '../src/shared/ipc'

interface ManifestEntry {
  channel: string
  policy: 'public' | 'authenticated' | 'admin'
  scope: ChannelScope
}

function buildManifest(): ManifestEntry[] {
  return Object.keys(ipcChannels)
    .sort()
    .map((channel) => ({ channel, policy: policyFor(channel), scope: scopeFor(channel) }))
}

const output = resolve('crates', 'erp-core', 'channels.json')
const manifest = buildManifest()
writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log(`wrote ${manifest.length} channels to ${output}`)
