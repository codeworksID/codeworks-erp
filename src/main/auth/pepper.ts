/**
 * Argon2 pepper management.
 *
 * Historically every install hashed passwords with the same public
 * constant pepper (`dev-pepper-do-not-ship`) unless `AUTH_ARGON_PEPPER`
 * was set — i.e. effectively no pepper. Now main generates a random
 * per-install pepper on first boot, encrypts it with Electron
 * `safeStorage` (DPAPI on Windows) and stores it in
 * `userData/auth-pepper.bin`.
 *
 * Backward compatibility: hashes created with the legacy pepper(s) still
 * verify (the service tries the primary pepper first, then each legacy
 * pepper) and are transparently re-hashed with the primary pepper on the
 * next successful login.
 *
 * The service module stays Electron-free: main calls `configurePeppers()`
 * once at boot with the loaded install pepper; tests / CLI scripts that
 * never configure anything keep the legacy behaviour.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const LEGACY_CONSTANT_PEPPER = 'dev-pepper-do-not-ship'
export const PEPPER_FILENAME = 'auth-pepper.bin'

interface PepperConfig {
  primary: Buffer
  legacy: Buffer[]
}

let configured: PepperConfig | null = null

function legacyPeppers(env: NodeJS.ProcessEnv = process.env): Buffer[] {
  const out: Buffer[] = []
  if (env.AUTH_ARGON_PEPPER) out.push(Buffer.from(env.AUTH_ARGON_PEPPER, 'utf8'))
  out.push(Buffer.from(LEGACY_CONSTANT_PEPPER, 'utf8'))
  return out
}

/**
 * Pepper used for NEW hashes. Unconfigured (tests, CLI scripts) it falls
 * back to the legacy env/constant pepper, exactly as before.
 */
export function primaryPepper(): Buffer {
  if (configured) return configured.primary
  return legacyPeppers()[0] as Buffer
}

/** Every pepper a stored hash may have been created with, primary first. */
export function verificationPeppers(): Buffer[] {
  if (configured) return [configured.primary, ...configured.legacy]
  return legacyPeppers()
}

/** Install the per-install pepper as primary; legacy peppers stay verifiable. */
export function configurePeppers(primary: string): void {
  const primaryBuf = Buffer.from(primary, 'utf8')
  configured = {
    primary: primaryBuf,
    legacy: legacyPeppers().filter((b) => !b.equals(primaryBuf)),
  }
}

/** Test-only: return to the unconfigured (legacy) state. */
export function _resetPeppersForTests(): void {
  configured = null
}

/** Structural subset of Electron's `safeStorage`. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}

/**
 * Load the per-install pepper from `userData`, creating it on first boot.
 * File format: 1 marker byte (`E` = safeStorage-encrypted, `P` = plain,
 * used only when the OS offers no encryption backend) + payload.
 */
export function loadOrCreateInstallPepper(opts: {
  userDataPath: string
  safeStorage: SafeStorageLike
  onWarn?: (message: string) => void
}): string {
  const file = join(opts.userDataPath, PEPPER_FILENAME)
  if (existsSync(file)) {
    const raw = readFileSync(file)
    const marker = String.fromCharCode(raw[0] ?? 0)
    const body = raw.subarray(1)
    if (marker === 'E') return opts.safeStorage.decryptString(body)
    if (marker === 'P') return body.toString('utf8')
    throw new Error('auth pepper file is corrupt')
  }

  const pepper = randomBytes(32).toString('hex')
  let out: Buffer
  if (opts.safeStorage.isEncryptionAvailable()) {
    out = Buffer.concat([Buffer.from('E'), opts.safeStorage.encryptString(pepper)])
  } else {
    opts.onWarn?.('safeStorage unavailable; storing auth pepper unencrypted')
    out = Buffer.concat([Buffer.from('P'), Buffer.from(pepper, 'utf8')])
  }
  writeFileSync(file, out, { mode: 0o600 })
  return pepper
}
