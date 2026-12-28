/**
 * Post-merge UAT (plan post-merge-uat): the port status the README and
 * the porting guide give is the real one, counted from the channel
 * manifest (`crates/erp-core/channels.json`) and the Rust `PORTED` list.
 * Plan tauri-port-remaining ports the last channels: every registry
 * channel is ported, so any "the other <n> ..." claim left must say 0.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(
  readFileSync(resolve('crates/erp-core/channels.json'), 'utf8')
) as Array<{ channel: string; policy: string }>
const total = manifest.length
const publicCount = manifest.filter((e) => e.policy === 'public').length
const portedMatch = /const PORTED: \[&str; (\d+)\]/.exec(
  readFileSync(resolve('crates/erp-core/src/dispatch.rs'), 'utf8')
)
const ported = Number(portedMatch?.[1])
const notPorted = total - ported

/** Line wrapping never matters: compare with every run of whitespace as one space. */
const flat = (path: string) => readFileSync(resolve(path), 'utf8').replace(/\s+/g, ' ')
const readme = flat('README.md')
const guide = flat('docs/migrations/tauri-port.md')

/** Every "<n> <unit>" claim the docs make, e.g. "48 of the 306 channel calls". */
const claims = (text: string, re: RegExp) =>
  [...text.matchAll(re)].map((m) => m.slice(1).map(Number))

describe('UAT: port status in the docs', () => {
  it('reads the counts from the manifest and the Rust core', () => {
    expect(Number.isInteger(ported) && ported > 0).toBe(true)
    expect(ported).toBe(total)
  })

  it.each([
    ['README.md', readme],
    ['docs/migrations/tauri-port.md', guide],
  ])('%s states the real ported / total / remaining counts', (_name, text) => {
    const portedOfTotal = claims(text, /(\d+) of the (\d+) channel calls/g)
    expect(
      portedOfTotal.length,
      '"<ported> of the <total> channel calls" is stated'
    ).toBeGreaterThan(0)
    expect(portedOfTotal).toEqual(portedOfTotal.map(() => [ported, total]))
    const remaining = claims(text, /other (\d+) (?:calls|still|channels)/g)
    expect(remaining).toEqual(remaining.map(() => [notPorted]))
    expect(text, 'no "not ported yet" wording is left').not.toMatch(
      /not (?:yet )?ported yet|still answer "not ported/i
    )
  })

  it('the porting guide gives the real registry size, public count and ported count', () => {
    expect(claims(guide, /\((\d+) in total, (\d+) of them public\)/g)).toEqual([
      [total, publicCount],
    ])
    const portedClaims = claims(guide, /(\d+) ported channels/g)
    expect(portedClaims).toEqual(portedClaims.map(() => [ported]))
  })
})
