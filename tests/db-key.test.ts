/**
 * DB cipher-key management (encryption at rest, audit fix).
 *
 * `resolveDbKey` must:
 *   - report disabled when neither ERP_DB_CIPHER=1 nor a sealed key exists
 *     (the V1 default — plaintext);
 *   - unseal `userData/db-key.bin` with safeStorage when it exists (and
 *     treat its presence as "encryption on" — never fall back to plaintext);
 *   - accept the plaintext passphrase FILE only in unpackaged (dev/test) runs;
 *   - mint + seal a random key only when asked (`createIfMissing`) and
 *     safeStorage is available.
 *
 * safeStorage is injected with a reversible fake, so no Electron is needed.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DB_CIPHER_ENV,
  DB_KEY_BLOB_FILENAME,
  DB_PASSPHRASE_FILE_ENV,
  openDatabaseFile,
  resolveDbKey,
  type SafeStorageLike,
} from '../src/main/db/connection'

/** Reversible fake: "seals" by base64 + a prefix so tests can tell sealed from plain. */
function fakeSafeStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from(`sealed:${Buffer.from(plain).toString('base64')}`),
    decryptString: (sealed) => {
      const text = sealed.toString('utf8')
      if (!text.startsWith('sealed:')) throw new Error('bad blob')
      return Buffer.from(text.slice('sealed:'.length), 'base64').toString('utf8')
    },
  }
}

describe('resolveDbKey (safeStorage-backed DB key)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'erp-dbkey-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('is disabled by default (no env flag, no sealed key)', () => {
    expect(
      resolveDbKey({ userDataDir: dir, env: {}, safeStorage: fakeSafeStorage(), isPackaged: true })
    ).toEqual({ enabled: false })
  })

  it('mints and seals a random key on request; the blob is never plaintext', () => {
    const res = resolveDbKey({
      userDataDir: dir,
      env: { [DB_CIPHER_ENV]: '1' },
      safeStorage: fakeSafeStorage(),
      isPackaged: true,
      createIfMissing: true,
    })
    expect(res.enabled).toBe(true)
    if (!res.enabled || 'error' in res) throw new Error('expected a key')
    expect(res.source).toBe('safeStorage')
    expect(res.passphrase).toMatch(/^[0-9a-f]{64}$/)
    const blob = readFileSync(join(dir, DB_KEY_BLOB_FILENAME), 'utf8')
    expect(blob).not.toContain(res.passphrase)

    // A later boot unseals the same key, even without the env flag.
    const again = resolveDbKey({
      userDataDir: dir,
      env: {},
      safeStorage: fakeSafeStorage(),
      isPackaged: true,
    })
    expect(again).toEqual({ enabled: true, passphrase: res.passphrase, source: 'safeStorage' })
  })

  it('a sealed key with safeStorage unavailable is an error, never a plaintext fallback', () => {
    writeFileSync(join(dir, DB_KEY_BLOB_FILENAME), 'sealed:eA==')
    const res = resolveDbKey({
      userDataDir: dir,
      env: {},
      safeStorage: fakeSafeStorage(false),
      isPackaged: true,
    })
    expect(res.enabled).toBe(true)
    expect('error' in res).toBe(true)
  })

  it('refuses to create a key when safeStorage is unavailable', () => {
    const res = resolveDbKey({
      userDataDir: dir,
      env: { [DB_CIPHER_ENV]: '1' },
      safeStorage: fakeSafeStorage(false),
      isPackaged: true,
      createIfMissing: true,
    })
    expect('error' in res).toBe(true)
    expect(existsSync(join(dir, DB_KEY_BLOB_FILENAME))).toBe(false)
  })

  it('accepts the passphrase file in dev/tests only — packaged builds ignore it', () => {
    const passFile = join(dir, 'pass.txt')
    writeFileSync(passFile, 'dev-passphrase\n')
    const env = { [DB_CIPHER_ENV]: '1', [DB_PASSPHRASE_FILE_ENV]: passFile }

    expect(
      resolveDbKey({ userDataDir: dir, env, safeStorage: fakeSafeStorage(), isPackaged: false })
    ).toEqual({ enabled: true, passphrase: 'dev-passphrase', source: 'passphraseFile' })

    const packaged = resolveDbKey({
      userDataDir: dir,
      env,
      safeStorage: fakeSafeStorage(),
      isPackaged: true,
    })
    expect('error' in packaged).toBe(true)
  })

  it('openDatabaseFile opens plaintext files when cipher mode is off and refuses a missing key', () => {
    const file = join(dir, 'plain.db')
    const db = openDatabaseFile(file)
    db.exec('CREATE TABLE t (x)')
    db.close()
    const ro = openDatabaseFile(file, { readonly: true, fileMustExist: true })
    expect(ro.pragma('integrity_check', { simple: true })).toBe('ok')
    ro.close()

    expect(() => openDatabaseFile(file, { key: { enabled: true, error: 'no key' } })).toThrow(
      /cipher key unavailable/
    )
  })
})
