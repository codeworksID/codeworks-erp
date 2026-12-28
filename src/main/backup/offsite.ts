/**
 * Off-site backup copies: after each snapshot, an encrypted copy is
 * written to a folder the user picks, typically one that Google Drive,
 * OneDrive or Dropbox for desktop syncs. No cloud API is involved.
 *
 * Copies are protected by a recovery password the user chooses, NOT by
 * this PC's sealed key, so a copy restores on a new PC with only the
 * password. The derived key (scrypt) is sealed with `safeStorage` in
 * `userData/offsite-key.bin` so nightly copies run unattended; the
 * password itself is never stored.
 *
 * File format (`.erpbak`):
 *   magic "CWERPBAK" | u8 version (1) | u32 BE header length |
 *   header JSON { kdf, salt, iv, createdAt, source } |
 *   AES-256-GCM ciphertext of the snapshot zip | 16-byte auth tag.
 * The header bytes are the GCM additional data, so they cannot be
 * altered either. A wrong password and a damaged file both fail the tag.
 *
 * Electron-free: `safeStorage` and the directories are injected.
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { SafeStorageLike } from '../db/connection'
import { SNAPSHOT_SHA256_SUFFIX, sha256File, stampUtc } from './snapshot'

export const OFFSITE_EXT = '.erpbak'
export const OFFSITE_KEY_FILENAME = 'offsite-key.bin'
export const OFFSITE_LAST_FILENAME = 'offsite-last.json'
/** Settings key holding the chosen folder. */
export const OFFSITE_DIR_SETTING = 'backup.offsite.dir'
/** Copies kept in the folder (oldest deleted first). */
export const OFFSITE_KEEP = 14
export const MIN_PASSWORD_LENGTH = 8

const MAGIC = Buffer.from('CWERPBAK', 'ascii')
const VERSION = 1
const TAG_BYTES = 16
const KDF = { N: 2 ** 15, r: 8, p: 1 } as const
const FILE_RE = /^CodeWorks-ERP-(\d{8}-\d{6})(?:-\d+)?\.erpbak$/

export class OffsiteError extends Error {
  constructor(
    readonly code:
      | 'NOT_CONFIGURED'
      | 'PASSWORD_TOO_SHORT'
      | 'FOLDER_NOT_WRITABLE'
      | 'KEY_UNAVAILABLE'
      | 'NOT_A_BACKUP'
      | 'WRONG_PASSWORD',
    message: string
  ) {
    super(message)
    this.name = 'OffsiteError'
  }
}

interface Header {
  kdf: { name: 'scrypt'; N: number; r: number; p: number }
  salt: string
  iv: string
  createdAt: string
  source: string
}

interface SealedKey {
  salt: string
  key: string
  /** AES-GCM of 8 zero bytes under `key`: detects a blob that unsealed to garbage. */
  check: string
}

function derive(password: string, salt: Buffer, kdf = KDF): Buffer {
  return scryptSync(password.normalize('NFC'), salt, 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 128 * kdf.N * kdf.r * 2,
  })
}

function checkValue(key: Buffer): string {
  const c = createCipheriv('aes-256-gcm', key, Buffer.alloc(12))
  return Buffer.concat([c.update(Buffer.alloc(8)), c.final()]).toString('hex')
}

// ── Sealed key ──────────────────────────────────────────────────────────

export interface OffsiteKeyDeps {
  userDataDir: string
  safeStorage?: SafeStorageLike | undefined
}

function requireSafeStorage(deps: OffsiteKeyDeps): SafeStorageLike {
  const s = deps.safeStorage
  if (!s?.isEncryptionAvailable()) {
    throw new OffsiteError('KEY_UNAVAILABLE', 'Secure storage is not available on this PC')
  }
  return s
}

/** Derive the copy key from the recovery password and seal it on this PC. */
export function setRecoveryPassword(deps: OffsiteKeyDeps, password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new OffsiteError('PASSWORD_TOO_SHORT', `At least ${MIN_PASSWORD_LENGTH} characters`)
  }
  const s = requireSafeStorage(deps)
  const salt = randomBytes(16)
  const key = derive(password, salt)
  const sealed: SealedKey = {
    salt: salt.toString('base64'),
    key: key.toString('base64'),
    check: checkValue(key),
  }
  writeFileSync(
    join(deps.userDataDir, OFFSITE_KEY_FILENAME),
    s.encryptString(JSON.stringify(sealed)),
    { mode: 0o600 }
  )
}

function readSealedKey(deps: OffsiteKeyDeps): { salt: Buffer; key: Buffer } | null {
  const path = join(deps.userDataDir, OFFSITE_KEY_FILENAME)
  if (!existsSync(path)) return null
  try {
    const s = requireSafeStorage(deps)
    const parsed = JSON.parse(s.decryptString(readFileSync(path))) as SealedKey
    const key = Buffer.from(parsed.key, 'base64')
    if (key.length !== 32 || checkValue(key) !== parsed.check) return null
    return { salt: Buffer.from(parsed.salt, 'base64'), key }
  } catch {
    return null
  }
}

export function hasRecoveryPassword(deps: OffsiteKeyDeps): boolean {
  return readSealedKey(deps) !== null
}

/** True when `password` is the one the sealed key was made from. */
export function verifyRecoveryPassword(deps: OffsiteKeyDeps, password: string): boolean {
  const sealed = readSealedKey(deps)
  if (!sealed) return false
  const candidate = derive(password, sealed.salt)
  return timingSafeEqual(candidate, sealed.key)
}

export function clearRecoveryPassword(deps: OffsiteKeyDeps): void {
  rmSync(join(deps.userDataDir, OFFSITE_KEY_FILENAME), { force: true })
}

// ── Encrypt / decrypt ───────────────────────────────────────────────────

/** Encrypt `srcZip` into `destFile` (written to `.part`, then renamed). */
export async function encryptBackup(args: {
  srcZip: string
  destFile: string
  key: Buffer
  salt: Buffer
  now?: Date | undefined
}): Promise<void> {
  const iv = randomBytes(12)
  const header: Header = {
    kdf: { name: 'scrypt', ...KDF },
    salt: args.salt.toString('base64'),
    iv: iv.toString('base64'),
    createdAt: (args.now ?? new Date()).toISOString(),
    source: basename(args.srcZip),
  }
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
  const lenBytes = Buffer.alloc(4)
  lenBytes.writeUInt32BE(headerBytes.length)
  const prefix = Buffer.concat([MAGIC, Buffer.from([VERSION]), lenBytes, headerBytes])

  const cipher = createCipheriv('aes-256-gcm', args.key, iv)
  cipher.setAAD(headerBytes)
  const part = `${args.destFile}.part`
  try {
    await pipeline(
      createReadStream(args.srcZip),
      cipher,
      async function* (source: AsyncIterable<Buffer>) {
        yield prefix
        for await (const chunk of source) yield chunk
        yield cipher.getAuthTag()
      },
      createWriteStream(part)
    )
    await rename(part, args.destFile)
  } catch (err) {
    await rm(part, { force: true }).catch(() => {})
    throw err
  }
}

/** Read and validate the header of a `.erpbak` file. */
export async function readBackupHeader(
  file: string
): Promise<{ header: Header; headerBytes: Buffer; dataStart: number; size: number }> {
  const { size } = await stat(file)
  const fh = await open(file, 'r')
  try {
    const head = Buffer.alloc(MAGIC.length + 5)
    await fh.read(head, 0, head.length, 0)
    if (!head.subarray(0, MAGIC.length).equals(MAGIC) || head[MAGIC.length] !== VERSION) {
      throw new OffsiteError('NOT_A_BACKUP', 'Not a CodeWorks ERP backup file')
    }
    const len = head.readUInt32BE(MAGIC.length + 1)
    if (len <= 0 || len > 4096 || head.length + len + TAG_BYTES > size) {
      throw new OffsiteError('NOT_A_BACKUP', 'Not a CodeWorks ERP backup file')
    }
    const headerBytes = Buffer.alloc(len)
    await fh.read(headerBytes, 0, len, head.length)
    let header: Header
    try {
      header = JSON.parse(headerBytes.toString('utf8')) as Header
    } catch {
      throw new OffsiteError('NOT_A_BACKUP', 'Not a CodeWorks ERP backup file')
    }
    if (header.kdf?.name !== 'scrypt' || !header.salt || !header.iv) {
      throw new OffsiteError('NOT_A_BACKUP', 'Not a CodeWorks ERP backup file')
    }
    return { header, headerBytes, dataStart: head.length + len, size }
  } finally {
    await fh.close()
  }
}

/** Decrypt a `.erpbak` into `destZip` with the recovery password. */
export async function decryptBackup(args: {
  file: string
  password: string
  destZip: string
}): Promise<{ createdAt: string }> {
  const { header, headerBytes, dataStart, size } = await readBackupHeader(args.file)
  const { N, r, p } = header.kdf
  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0) || N > 2 ** 20 || r > 16 || p > 4) {
    throw new OffsiteError('NOT_A_BACKUP', 'Unsupported backup settings')
  }
  const key = derive(args.password, Buffer.from(header.salt, 'base64'), { N, r, p } as typeof KDF)
  const tag = Buffer.alloc(TAG_BYTES)
  const fh = await open(args.file, 'r')
  try {
    await fh.read(tag, 0, TAG_BYTES, size - TAG_BYTES)
  } finally {
    await fh.close()
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64'))
  decipher.setAAD(headerBytes)
  decipher.setAuthTag(tag)
  const part = `${args.destZip}.part`
  try {
    if (size - TAG_BYTES > dataStart) {
      await pipeline(
        createReadStream(args.file, { start: dataStart, end: size - TAG_BYTES - 1 }),
        decipher,
        createWriteStream(part)
      )
    } else {
      throw new OffsiteError('NOT_A_BACKUP', 'Backup file is empty')
    }
    await rename(part, args.destZip)
  } catch (err) {
    await rm(part, { force: true }).catch(() => {})
    if (err instanceof OffsiteError) throw err
    // GCM tag mismatch: wrong password or a damaged / altered file.
    throw new OffsiteError('WRONG_PASSWORD', 'Wrong password, or the file is damaged')
  }
  return { createdAt: header.createdAt }
}

// ── Folder ──────────────────────────────────────────────────────────────

/** Fail early when the folder cannot be written (offline drive, no rights). */
export async function assertWritableFolder(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true })
    const probe = join(dir, `.codeworks-write-test-${process.pid}`)
    await writeFile(probe, 'ok')
    await unlink(probe)
  } catch (err) {
    throw new OffsiteError(
      'FOLDER_NOT_WRITABLE',
      `Cannot write to ${dir}: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

export interface OffsiteCopy {
  name: string
  sizeBytes: number
  createdAt: number
}

export async function listOffsiteCopies(dir: string): Promise<OffsiteCopy[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const out: OffsiteCopy[] = []
  for (const name of names) {
    const m = FILE_RE.exec(name)
    if (!m?.[1]) continue
    const s = m[1]
    const createdAt = Date.UTC(
      Number(s.slice(0, 4)),
      Number(s.slice(4, 6)) - 1,
      Number(s.slice(6, 8)),
      Number(s.slice(9, 11)),
      Number(s.slice(11, 13)),
      Number(s.slice(13, 15))
    )
    try {
      out.push({ name, sizeBytes: (await stat(join(dir, name))).size, createdAt })
    } catch {
      // Vanished (sync client moved it); skip.
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name))
}

export async function pruneOffsiteCopies(dir: string, keep = OFFSITE_KEEP): Promise<string[]> {
  const copies = await listOffsiteCopies(dir)
  const drop = copies.slice(keep)
  for (const c of drop) await rm(join(dir, c.name), { force: true }).catch(() => {})
  return drop.map((c) => c.name)
}

export interface OffsiteLastResult {
  at: number
  ok: boolean
  file?: string | undefined
  error?: string | undefined
}

export async function readLastResult(userDataDir: string): Promise<OffsiteLastResult | null> {
  try {
    return JSON.parse(
      await readFile(join(userDataDir, OFFSITE_LAST_FILENAME), 'utf8')
    ) as OffsiteLastResult
  } catch {
    return null
  }
}

async function writeLastResult(userDataDir: string, r: OffsiteLastResult): Promise<void> {
  await writeFile(join(userDataDir, OFFSITE_LAST_FILENAME), JSON.stringify(r), 'utf8').catch(
    () => {}
  )
}

/**
 * Copy one snapshot zip to the off-site folder, encrypted, then keep the
 * newest {@link OFFSITE_KEEP}. Records the outcome for the Backup page.
 */
export async function copySnapshotOffsite(
  deps: OffsiteKeyDeps & { folder: string; now?: Date | undefined },
  snapshotZip: string
): Promise<{ file: string }> {
  const now = deps.now ?? new Date()
  try {
    const sealed = readSealedKey(deps)
    if (!sealed) throw new OffsiteError('NOT_CONFIGURED', 'Set a recovery password first')
    await assertWritableFolder(deps.folder)
    const stem = `CodeWorks-ERP-${stampUtc(now)}`
    let file = join(deps.folder, `${stem}${OFFSITE_EXT}`)
    for (let n = 1; existsSync(file); n++) file = join(deps.folder, `${stem}-${n}${OFFSITE_EXT}`)
    await encryptBackup({
      srcZip: snapshotZip,
      destFile: file,
      key: sealed.key,
      salt: sealed.salt,
      now,
    })
    await pruneOffsiteCopies(deps.folder)
    await writeLastResult(deps.userDataDir, { at: now.getTime(), ok: true, file: basename(file) })
    return { file }
  } catch (err) {
    await writeLastResult(deps.userDataDir, {
      at: now.getTime(),
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}

/**
 * Decrypt a `.erpbak` into the local backups folder as an ordinary
 * manual snapshot (with its `.sha256` sidecar), so the existing restore
 * flow can take it from there. Returns the snapshot's file name.
 */
export async function importOffsiteBackup(args: {
  file: string
  password: string
  backupsDir: string
}): Promise<{ snapshotName: string; createdAt: string }> {
  await mkdir(args.backupsDir, { recursive: true })
  const { header } = await readBackupHeader(args.file)
  const when = new Date(header.createdAt)
  const stem = `erp-${stampUtc(Number.isNaN(when.getTime()) ? new Date() : when)}-manual`
  let name = `${stem}.zip`
  for (let n = 1; existsSync(join(args.backupsDir, name)); n++) name = `${stem}-${n}.zip`
  const dest = join(args.backupsDir, name)
  const { createdAt } = await decryptBackup({
    file: args.file,
    password: args.password,
    destZip: dest,
  })
  await writeFile(`${dest}${SNAPSHOT_SHA256_SUFFIX}`, `${await sha256File(dest)}\n`, 'utf8')
  return { snapshotName: name, createdAt }
}

/**
 * Folders that sync clients usually create, for one-click setup. Only
 * folders that exist are returned.
 */
export function suggestedFolders(env: NodeJS.ProcessEnv = process.env): Array<{
  provider: 'google' | 'onedrive' | 'dropbox'
  path: string
}> {
  const home = homedir()
  const out: Array<{ provider: 'google' | 'onedrive' | 'dropbox'; path: string }> = []
  const google: string[] = []
  // Google Drive for desktop mounts a virtual drive (G: by default).
  for (const letter of 'GHIJKLMNOPQRSTUVWXYZ') {
    for (const sub of ['My Drive', 'Drive Saya']) google.push(`${letter}:\\${sub}`)
  }
  google.push(join(home, 'Google Drive'), join(home, 'My Drive'))
  const g = google.find((p) => existsSync(p))
  if (g) out.push({ provider: 'google', path: g })
  const od = env.OneDrive ?? env.OneDriveConsumer ?? env.OneDriveCommercial
  if (od && existsSync(od)) out.push({ provider: 'onedrive', path: od })
  const db = join(home, 'Dropbox')
  if (existsSync(db)) out.push({ provider: 'dropbox', path: db })
  return out
}

/** Sub-folder created inside the chosen sync folder. */
export const OFFSITE_SUBFOLDER = 'CodeWorks ERP Backup'
