/**
 * The preload runs in Electron's sandbox, which cannot load packages:
 * a runtime import of anything that pulls in `zod` (the channel schemas)
 * leaves `window.api` undefined and the app unusable — something unit
 * tests never see. Keep its runtime imports to `electron` and
 * dependency-free files.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { moduleChannels } from '../src/shared/ipc-modules'
import { isModuleChannelName } from '../src/shared/ipc-modules/prefixes'

function runtimeImports(source: string): string[] {
  const out: string[] = []
  for (const m of source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+'([^']+)'/gms)) {
    if (!m[1]) out.push(m[2] as string)
  }
  return out
}

describe('preload sandbox', () => {
  it('imports only electron and dependency-free files at runtime', () => {
    const preload = readFileSync('src/preload/index.ts', 'utf8')
    expect(runtimeImports(preload).sort()).toEqual(['../shared/ipc-modules/prefixes', 'electron'])
    const prefixes = readFileSync('src/shared/ipc-modules/prefixes.ts', 'utf8')
    expect(runtimeImports(prefixes)).toEqual([])
  })

  it('every module channel matches a module prefix', () => {
    expect(Object.keys(moduleChannels).filter((c) => !isModuleChannelName(c))).toEqual([])
  })
})
