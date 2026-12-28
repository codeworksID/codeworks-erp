/**
 * Parity — app:setUiLocale (public) and support:generateBundle (admin).
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Both channels write into the app data folder: `ui-locale.json` and
 * `support/support-YYYYMMDD-HHMMSS.zip` (local time of the frozen clock).
 * Each backend gets its own data folder (the TypeScript one from this
 * file's electron mock), so it never shares `TS_USER_DATA` with another
 * file when the files run in parallel.
 *
 * The bundle is read back with yauzl. Its log files come from
 * `<appData>/logs/main.log[.N]` (bundle.ts `listLogFiles`), inside the app
 * data folder, so the scenarios plant the logs themselves and both
 * backends see exactly the same ones (the TypeScript harness never
 * configures electron-log; the Rust bridge must not write there either).
 *
 * Covered:
 *   - setUiLocale: exact bytes, overwrite, works signed out, validation,
 *     foreign sender, unwritable target;
 *   - generateBundle: policy (admin only), the envelope and path, entry
 *     names and order, the last 100 audit rows, redacted logs, the
 *     manifest.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readZip } from './backup-env'
import { ADMIN_WINDOW, STAFF_WINDOW, signInBoth } from './fixtures'
import { BACKENDS, type Backend, T0 } from './harness'

vi.mock('electron', async () => {
  const { electronMock } = await import('./electron-mock')
  const { tmpdir: tmp } = await import('node:os')
  const { join: j } = await import('node:path')
  const dir = j(tmp(), 'erp-parity-ts-support')
  return { ...electronMock, app: { ...electronMock.app, getPath: () => dir } }
})

/** Must match the electron mock above. */
const TS_DIR = join(tmpdir(), 'erp-parity-ts-support')
const RUST_DIR = join(tmpdir(), 'erp-parity-rust-support')

/** A fresh, empty app data folder for `backend`. */
function resetAppDataDir(backend: Backend): string {
  const dir = backend.name === 'ts' ? TS_DIR : RUST_DIR
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/** `yyyymmdd-hhmmss` in local time, as the bundle names its zip. */
function localStamp(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

describe.each(BACKENDS)('support bundle and UI locale ($name backend)', (backend) => {
  let dir = ''

  beforeEach(async () => {
    dir = resetAppDataDir(backend)
    await backend.start({ dataDir: dir })
    await backend.setNow(T0)
  })

  afterEach(async () => {
    await backend.stop()
  })

  // ── app:setUiLocale ───────────────────────────────────────────────────────

  describe('app:setUiLocale', () => {
    const localePath = () => join(dir, 'ui-locale.json')

    it('writes ui-locale.json with the exact bytes, signed out', async () => {
      expect(await backend.invoke('app:setUiLocale', { locale: 'id' }, 1)).toEqual({ ok: true })
      expect(readFileSync(localePath(), 'utf8')).toBe('{"locale":"id"}')
      expect(await backend.invoke('app:setUiLocale', { locale: 'en' }, 1)).toEqual({ ok: true })
      expect(readFileSync(localePath(), 'utf8')).toBe('{"locale":"en"}')
    })

    it('rejects an unsupported locale and writes nothing', async () => {
      for (const payload of [{ locale: 'ko' }, { locale: 'ID' }, {}, { locale: null }]) {
        const res = await backend.invoke('app:setUiLocale', payload, 1)
        expect([res.ok, res.code]).toEqual([false, 'IPC_VALIDATION_FAILED'])
      }
      expect(readdirSync(dir)).not.toContain('ui-locale.json')
    })

    it('is refused for a foreign page', async () => {
      expect(
        await backend.invoke('app:setUiLocale', { locale: 'id' }, { id: 1, trusted: false })
      ).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'FORBIDDEN',
        message: 'Untrusted IPC sender for "app:setUiLocale"',
      })
      expect(readdirSync(dir)).not.toContain('ui-locale.json')
    })

    it('answers { ok: false } when the file cannot be written', async () => {
      mkdirSync(localePath())
      expect(await backend.invoke('app:setUiLocale', { locale: 'id' }, 1)).toEqual({ ok: false })
    })
  })

  // ── support:generateBundle ────────────────────────────────────────────────

  describe('support:generateBundle', () => {
    const bundle = () => backend.invoke('support:generateBundle', {}, ADMIN_WINDOW)
    const zipPath = () => join(dir, 'support', `support-${localStamp(T0)}.zip`)

    async function entries(): Promise<Map<string, string>> {
      const list = await readZip(zipPath())
      return new Map(list.map((e) => [e.name, e.data.toString('utf8')]))
    }

    async function entryJson(name: string): Promise<unknown> {
      const text = (await entries()).get(name)
      if (text === undefined) throw new Error(`no ${name} in the bundle`)
      // Pretty-printed with two spaces.
      expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2))
      return JSON.parse(text)
    }

    it('is admin only: staff FORBIDDEN, signed out UNAUTHENTICATED, nothing written', async () => {
      await signInBoth(backend)
      expect(await backend.invoke('support:generateBundle', {}, STAFF_WINDOW)).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'FORBIDDEN',
        message: 'Administrator role required for "support:generateBundle"',
      })
      expect(await backend.invoke('support:generateBundle', {}, 3)).toEqual({
        ok: false,
        code: 'UNAUTHENTICATED',
        reason: 'UNAUTHENTICATED',
        message: 'Sign in required for "support:generateBundle"',
      })
      expect(readdirSync(dir)).not.toContain('support')
    })

    it('writes support/support-<local stamp>.zip and answers its path and size', async () => {
      await signInBoth(backend)
      const res = await bundle()
      expect(res).toEqual({ ok: true, path: zipPath(), sizeBytes: statSync(zipPath()).size })
      expect(readdirSync(join(dir, 'support'))).toEqual([`support-${localStamp(T0)}.zip`])
      expect((await readZip(zipPath())).map((e) => e.name)).toEqual([
        'audit-log.json',
        'manifest.json',
      ])
    })

    it('writes the manifest: stable keys pinned, environment keys by type', async () => {
      await signInBoth(backend)
      await bundle()
      const manifest = (await entryJson('manifest.json')) as Record<string, unknown>
      expect(Object.keys(manifest)).toEqual([
        'appVersion',
        'os',
        'platform',
        'commitHash',
        'ts',
        'files',
      ])
      expect(manifest).toEqual({
        appVersion: expect.any(String),
        os: expect.stringMatching(/^\S+ \S+$/),
        platform: process.platform,
        commitHash: expect.any(String),
        ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/),
        files: ['audit-log.json', 'manifest.json'],
      })
    })

    it('includes the last 100 audit rows, newest first (ties by id), as id/action/entity/tsUtc', async () => {
      await signInBoth(backend)
      for (let i = 0; i < 105; i++) {
        await backend.exec(
          `INSERT INTO audit_log (id, actor_user_id, entity, entity_id, action, before_json, after_json, ts_utc)
           VALUES (?, NULL, 'item', 'secret-entity-id', 'update', '{"name":"before"}', '{"name":"after"}', ?)`,
          [`row-${String(i).padStart(3, '0')}`, T0 - 1000 + Math.floor(i / 2)]
        )
      }
      await bundle()
      const expected = await backend.sql(
        `SELECT id, action, entity, ts_utc AS tsUtc FROM audit_log
          ORDER BY ts_utc DESC, id DESC LIMIT 100`
      )
      const rows = (await entryJson('audit-log.json')) as Array<Record<string, unknown>>
      expect(rows).toHaveLength(100)
      expect(rows).toEqual(expected)
      expect(rows.slice(0, 2).map((r) => r.action)).toEqual(['login', 'login'])
      expect(rows[2]).toEqual({ id: 'row-104', action: 'update', entity: 'item', tsUtc: T0 - 948 })
      expect(rows.slice(3, 5).map((r) => r.id)).toEqual(['row-103', 'row-102'])
    })

    it('adds main.log and its archives (redacted, in slot order) and skips other files', async () => {
      await signInBoth(backend)
      const logs = join(dir, 'logs')
      mkdirSync(logs)
      writeFileSync(
        join(logs, 'main.log'),
        String.raw`login ok user=budi password=hunter2 email budi@example.com phone 081234567890 path C:\Users\budi\AppData\x` +
          '\n'
      )
      writeFileSync(join(logs, 'main.log.2'), 'npwp 12.345.678.9-012.345 home /home/alice/x\n')
      writeFileSync(
        join(logs, 'main.log.1'),
        'Authorization: Bearer abc.def-123 jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl\n'
      )
      writeFileSync(join(logs, 'renderer.log'), 'not bundled\n')
      writeFileSync(join(logs, 'main.log.old'), 'not bundled\n')
      await bundle()
      const all = await readZip(zipPath())
      expect(all.map((e) => e.name)).toEqual([
        'audit-log.json',
        'logs/main.log',
        'logs/main.log.1',
        'logs/main.log.2',
        'manifest.json',
      ])
      const text = new Map(all.map((e) => [e.name, e.data.toString('utf8')]))
      expect(text.get('logs/main.log')).toBe(
        String.raw`login ok user=budi password=*** email [email] phone [phone] path C:\Users\***\AppData\x` +
          '\n'
      )
      expect(text.get('logs/main.log.1')).toBe('Authorization: Bearer *** jwt ***\n')
      expect(text.get('logs/main.log.2')).toBe('npwp [tax-id] home /home/***/x\n')
      const manifest = (await entryJson('manifest.json')) as { files: string[] }
      expect(manifest.files).toEqual([
        'audit-log.json',
        'manifest.json',
        'logs/main.log',
        'logs/main.log.1',
        'logs/main.log.2',
      ])
    })
  })
})
