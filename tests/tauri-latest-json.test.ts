/**
 * scripts/tauri-latest-json.mjs (design D11, plan global-ready).
 *
 *   node scripts/tauri-latest-json.mjs <version> <installer-url> <sig-file> <out>
 *
 * writes the Tauri updater manifest
 *   { version, notes: "", pub_date, platforms: { "windows-x86_64": { signature, url } } }
 * where `signature` is the text of <sig-file> trimmed and `pub_date` an ISO
 * 8601 timestamp of the moment it ran. Missing arguments exit with code 1
 * and write nothing.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve('scripts/tauri-latest-json.mjs')
const URL =
  'https://github.com/owner/repo/releases/download/v1.4.0/CodeWorks.ERP_1.4.0_x64-setup.exe'
const SIGNATURE = 'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkK'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'erp-latest-json-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function run(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' })
}

describe('tauri-latest-json.mjs', () => {
  it('writes the manifest with the trimmed signature and an ISO pub_date', () => {
    const sig = join(dir, 'setup.exe.sig')
    const out = join(dir, 'latest.json')
    writeFileSync(sig, `\n  ${SIGNATURE}\r\n\n`)
    const before = Date.now()
    const res = run(['1.4.0', URL, sig, out])
    const after = Date.now()
    expect(res.status, res.stderr).toBe(0)

    const manifest = JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>
    expect(Object.keys(manifest)).toEqual(['version', 'notes', 'pub_date', 'platforms'])
    expect(manifest).toEqual({
      version: '1.4.0',
      notes: '',
      pub_date: manifest.pub_date,
      platforms: { 'windows-x86_64': { signature: SIGNATURE, url: URL } },
    })
    const pubDate = manifest.pub_date as string
    expect(typeof pubDate).toBe('string')
    // Date.prototype.toISOString form, and the moment the script ran
    // (rounded to whole seconds on both sides in case it drops millis).
    expect(pubDate).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/)
    const at = Date.parse(pubDate)
    expect(at).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000)
    expect(at).toBeLessThanOrEqual(after)
  })

  it('serves one Mac archive to both kinds of Mac', () => {
    const sig = join(dir, 'setup.exe.sig')
    const macSig = join(dir, 'mac.app.tar.gz.sig')
    const out = join(dir, 'latest.json')
    writeFileSync(sig, SIGNATURE)
    writeFileSync(macSig, 'bWFj\n')
    const macUrl = URL.replace('_x64-setup.exe', '-universal.app.tar.gz')
    expect(run(['1.4.0', URL, sig, out, macUrl]).status).toBe(1)
    expect(existsSync(out)).toBe(false)
    expect(run(['1.4.0', URL, sig, out, macUrl, macSig]).status).toBe(0)
    const mac = { signature: 'bWFj', url: macUrl }
    expect(JSON.parse(readFileSync(out, 'utf8')).platforms).toEqual({
      'windows-x86_64': { signature: SIGNATURE, url: URL },
      'darwin-aarch64': mac,
      'darwin-x86_64': mac,
    })
  })

  it('exits 1 and writes nothing when an argument is missing', () => {
    // The script must exist: node also exits 1 for a missing file.
    expect(existsSync(SCRIPT)).toBe(true)
    const sig = join(dir, 'setup.exe.sig')
    const out = join(dir, 'latest.json')
    writeFileSync(sig, SIGNATURE)
    for (const args of [[], ['1.4.0'], ['1.4.0', URL], ['1.4.0', URL, sig]]) {
      const res = run(args)
      expect(res.status, JSON.stringify(args)).toBe(1)
      expect(existsSync(out), JSON.stringify(args)).toBe(false)
    }
  })
})
