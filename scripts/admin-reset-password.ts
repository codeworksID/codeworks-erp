/**
 * `scripts/admin-reset-password.ts` — admin-only password reset (V1).
 *
 * Run via:
 *
 *   npx tsx scripts/admin-reset-password.ts <username>
 *
 * There is NO self-service "forgot password" flow in V1 (the plan
 * defers it to avoid wiring an email channel). When a user forgets
 * their password, the admin runs this script, which:
 *
 *   1. generates a cryptographically-random temporary password,
 *   2. hashes it with the SAME argon2id + pepper path the app uses
 *      (`hashPassword` from `src/main/auth/service.ts`),
 *   3. writes the hash into `users.password_hash` for the username,
 *   4. prints the temporary password + the hand-off instructions.
 *
 * The temporary password is printed ONCE to stdout and never stored in
 * plaintext. The admin hands it to the user out-of-band; the user signs
 * in with it and (in a later todo) changes it.
 *
 * Database path resolution: `ERP_DB_PATH` env, else `--db <path>`,
 * else `./erp.db` (dev default). Point it at the real
 * `userData/erp.db` in production:
 *
 *   ERP_DB_PATH="$APPDATA/erp-desktop/erp.db" \
 *     npx tsx scripts/admin-reset-password.ts alice
 */
import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { hashPassword } from '../src/main/auth/service'
import { closeDb, getDb, initDb } from '../src/main/db/connection'

function resolveDbPath(argv: string[]): string {
  const dbFlagIndex = argv.indexOf('--db')
  if (dbFlagIndex !== -1 && argv[dbFlagIndex + 1] !== undefined) {
    return resolve(argv[dbFlagIndex + 1] as string)
  }
  if (process.env.ERP_DB_PATH) return resolve(process.env.ERP_DB_PATH)
  return resolve(process.cwd(), 'erp.db')
}

function generateTempPassword(): string {
  // 12 URL-safe base64url chars (~72 bits) — enough for a single-use
  // temporary credential, readable enough to dictate over the phone.
  return randomBytes(9).toString('base64url')
}

async function main(argv: string[]): Promise<number> {
  const dbFlagIndex = argv.indexOf('--db')
  const positional = argv.filter(
    (arg, index) => !arg.startsWith('--') && (dbFlagIndex === -1 || index !== dbFlagIndex + 1)
  )
  const username = positional[0]
  if (!username) {
    process.stderr.write('usage: admin-reset-password.ts <username> [--db <path>]\n')
    return 1
  }

  const dbPath = resolveDbPath(argv)
  try {
    initDb(dbPath)
  } catch (err) {
    process.stderr.write(`admin-reset-password: cannot open DB at ${dbPath}: ${(err as Error).message}\n`)
    return 1
  }

  try {
    const row = getDb()
      .prepare('SELECT id FROM users WHERE username = ? AND deleted_at IS NULL')
      .get(username) as { id: string } | undefined

    if (!row) {
      process.stderr.write(`admin-reset-password: no active user named "${username}"\n`)
      return 1
    }

    const tempPassword = generateTempPassword()
    const hash = await hashPassword(tempPassword)

    getDb()
      .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(hash, Math.floor(Date.now() / 1000), row.id)

    process.stdout.write(
      [
        `temporary password reset for "${username}":`,
        ``,
        `  username = ${username}`,
        `  password = ${tempPassword}`,
        ``,
        `Hand this password to the user out-of-band (it is NOT stored`,
        `in plaintext). Tell them to sign in and change it immediately.`,
        ``,
      ].join('\n')
    )
    return 0
  } finally {
    closeDb()
  }
}

// Run when invoked directly via `tsx scripts/admin-reset-password.ts`.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const args = process.argv.slice(2)
  const code = await main(args)
  if (code !== 0) process.exit(code)
}

export { main }
