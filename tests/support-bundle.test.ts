/**
 * Support-bundle generator tests (plan todo 39).
 *
 * Covers:
 *   (a) the zip generates and contains the expected files
 *       (audit-log.json, logs/*.log, manifest.json) and nothing about a
 *       licence or the machine,
 *   (b) the zip does NOT contain `erp.db`,
 *   (c) manifest.json has the right fields (appVersion, os, platform,
 *       ts + optional commitHash),
 *   (d) the failure path — a missing logs dir / empty DB — does not
 *       crash and still yields a usable bundle,
 *   (e) personal data and secrets are redacted from bundled logs.
 *
 * The DB is a real file-backed singleton (migrations applied) so the
 * audit excerpt query runs against the same schema the production main
 * process uses.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as yauzl from 'yauzl'
import { audit, flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import {
  AUDIT_ENTRY,
  generateSupportBundle,
  MANIFEST_ENTRY,
  redactLogText,
} from '../src/main/support/bundle'

/** Read every zip entry into a { name → utf8 text } map. */
function unzipToMap(zipPath: string): Promise<Record<string, string>> {
  return new Promise((resolvePromise, rejectPromise) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err) {
        rejectPromise(err)
        return
      }
      const out: Record<string, string> = {}
      zipfile.on('error', rejectPromise)
      zipfile.readEntry()
      zipfile.on('entry', (entry) => {
        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) {
            rejectPromise(streamErr)
            return
          }
          const chunks: Buffer[] = []
          stream?.on('data', (chunk: Buffer) => chunks.push(chunk))
          stream?.on('end', () => {
            out[entry.fileName] = Buffer.concat(chunks).toString('utf8')
            zipfile.readEntry()
          })
        })
      })
      zipfile.on('end', () => resolvePromise(out))
    })
  })
}

describe('support bundle generator (todo 39)', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'erp-support-test-'))
    closeDb()
    initDb(join(tmpDir, 'erp.db'))
    applyMigrations(getDb(), resolve('./drizzle'))
    resetAuditWriterForTests()
  })

  afterEach(() => {
    closeDb()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('(a) generates a bundle containing the expected files', async () => {
    audit({
      actorUserId: null,
      entity: 'backup',
      entityId: 'snap-1',
      action: 'backup',
      after: { reason: 'nightly', path: 'secret-path' },
    })
    audit({
      actorUserId: null,
      entity: 'settings',
      entityId: 'ui.locale',
      action: 'update',
      after: { value: 'boot_ok' },
    })
    flushSync()
    const logsDir = join(tmpDir, 'logs')
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(join(logsDir, 'main.log'), 'info: boot ok\n')
    writeFileSync(join(logsDir, 'main.log.1'), 'info: older boot\n')

    const result = await generateSupportBundle({
      userDataPath: tmpDir,
      getDb,
      appVersion: '0.1.0',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(existsSync(result.path)).toBe(true)
    expect(result.path).toMatch(/support-\d{8}-\d{6}\.zip$/)
    // Well under the 1 MB acceptance bound.
    expect(result.sizeBytes).toBeLessThan(1_048_576)

    const entries = await unzipToMap(result.path)
    expect(Object.keys(entries).sort()).toEqual(
      [AUDIT_ENTRY, MANIFEST_ENTRY, 'logs/main.log', 'logs/main.log.1'].sort()
    )

    // audit-log.json: the two test rows, newest first.
    const rows = JSON.parse(entries[AUDIT_ENTRY] ?? '[]') as Array<Record<string, unknown>>
    expect(rows.length).toBe(2)
    // Only action/entity/ts (+ row id): no payloads, usernames or entity ids.
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(['action', 'entity', 'id', 'tsUtc'])
    expect(entries[AUDIT_ENTRY]).not.toContain('boot_ok')
    expect(entries[AUDIT_ENTRY]).not.toContain('secret-path')

    // logs are included.
    expect(entries['logs/main.log']).toContain('boot ok')
    expect(entries['logs/main.log.1']).toContain('older boot')
  })

  it('(b) never contains erp.db', async () => {
    const result = await generateSupportBundle({ userDataPath: tmpDir, getDb })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const entries = await unzipToMap(result.path)
    expect(Object.keys(entries).some((name) => name.endsWith('erp.db'))).toBe(false)
    expect(entries['erp.db']).toBeUndefined()
  })

  it('(c) manifest.json has the right fields', async () => {
    const result = await generateSupportBundle({
      userDataPath: tmpDir,
      getDb,
      appVersion: '9.9.9-test',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const entries = await unzipToMap(result.path)
    const manifest = JSON.parse(entries[MANIFEST_ENTRY] ?? '{}') as Record<string, unknown>

    expect(manifest.appVersion).toBe('9.9.9-test')
    expect(typeof manifest.os).toBe('string')
    expect((manifest.os as string).length).toBeGreaterThan(0)
    expect(manifest.platform).toBe(process.platform)
    expect(typeof manifest.ts).toBe('string')
    // commitHash is a build-time constant: a git hash, or 'unknown' when
    // not baked in (git is never spawned at runtime).
    expect(String(manifest.commitHash)).toMatch(/^(?:[0-9a-f]{7,40}|unknown)$/)
    // files lists every entry.
    expect(manifest.files).toEqual([AUDIT_ENTRY, MANIFEST_ENTRY])
  })

  it('(d) failure path — missing logs dir + empty DB does not crash', async () => {
    const result = await generateSupportBundle({ userDataPath: tmpDir, getDb })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const entries = await unzipToMap(result.path)
    expect(Object.keys(entries).sort()).toEqual([AUDIT_ENTRY, MANIFEST_ENTRY].sort())
    expect(JSON.parse(entries[AUDIT_ENTRY] ?? '[]')).toEqual([])
  })

  it('(e) redacts personal data and secrets from bundled logs', async () => {
    const logsDir = join(tmpDir, 'logs')
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(
      join(logsDir, 'main.log'),
      [
        'info: customer budi@example.co.id phone 081234567890',
        'info: npwp 01.234.567.8-901.000 token=abc123',
        'info: opened C:\\Users\\budi\\AppData\\Roaming\\erp\\erp.db',
        'info: boot ok',
      ].join('\n')
    )
    const result = await generateSupportBundle({
      userDataPath: tmpDir,
      getDb,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const log = (await unzipToMap(result.path))['logs/main.log'] ?? ''
    for (const leaked of [
      'budi@example.co.id',
      '081234567890',
      '01.234.567.8-901.000',
      'abc123',
      '\\budi\\',
    ]) {
      expect(log).not.toContain(leaked)
    }
    expect(log).toContain('boot ok')
    expect(log).toContain('[email]')
  })

  it('redactLogText masks user-profile paths on every OS', () => {
    expect(redactLogText('C:\\Users\\alice\\x /home/bob/y /Users/carol/z')).toBe(
      'C:\\Users\\***\\x /home/***/y /Users/***/z'
    )
  })
})
