/**
 * One database file per company (plan multi-company, D1 and D5).
 *
 *   company 1   the home file (`userData/erp.db`). It also holds the
 *               install-wide tables: users, sessions, login_attempts,
 *               companies, company_users.
 *   company N   `userData/companies/company-<N>.db`, same schema, opened
 *               on first use and kept open until the home file closes.
 *
 * Paths are built from the integer id only. A `:memory:` home (tests)
 * gives every company its own `:memory:` database.
 *
 * Company files carry a copy of `users` (never the password hash) so that
 * username joins and foreign keys keep working. In every file
 * `users.role` is the person's role in THAT file's company, or `'user'`
 * when they are not a member; `company_users` in the home file decides
 * who is a member.
 */
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type Database from 'better-sqlite3'
import { copyBeforeCompanyMigrations } from '../backup/snapshot'
import { currentCompanyId, HOME_COMPANY_ID } from './company-context'
import {
  applyMigrations,
  getHomeDb,
  homeMigrationsFolder,
  openDatabaseFile,
  resolveDbKey,
} from './connection'
import { seedCurrencies } from './seed'

export type CompanyRole = 'admin' | 'user'

/** The company does not exist, or its file is missing or unreadable. */
export class CompanyUnavailableError extends Error {
  readonly code = 'COMPANY_NOT_FOUND'
  constructor(readonly companyId: number) {
    super(`company_not_found: ${companyId}`)
    this.name = 'CompanyUnavailableError'
  }
}

/** Open company files, by company id (never contains company 1). */
const pool = new Map<number, Database.Database>()

const SIDE_SUFFIXES = ['', '-wal', '-shm'] as const

function isMemoryHome(): boolean {
  const { name } = getHomeDb()
  return name === '' || name === ':memory:'
}

/** `<dirname(home file)>/companies` */
export function companiesDir(homePath: string): string {
  return join(dirname(homePath), 'companies')
}

export function companyFileName(id: number): string {
  if (!Number.isSafeInteger(id) || id <= HOME_COMPANY_ID) throw new CompanyUnavailableError(id)
  return `company-${id}.db`
}

function companyPath(id: number): string {
  return join(companiesDir(getHomeDb().name), companyFileName(id))
}

/** Ids of the companies besides company 1, ascending. */
export function companyIds(): number[] {
  const rows = getHomeDb()
    .prepare('SELECT id FROM companies WHERE id > ? ORDER BY id')
    .all(HOME_COMPANY_ID) as Array<{ id: number }>
  return rows.map((r) => r.id)
}

/** Open a file (or `:memory:`) and bring it to the current schema. */
function openAndPrepare(id: number): Database.Database {
  const memory = isMemoryHome()
  const homeDir = dirname(getHomeDb().name)
  const db = memory
    ? openDatabaseFile(':memory:')
    : openDatabaseFile(companyPath(id), { key: resolveDbKey({ userDataDir: homeDir }) })
  try {
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    db.pragma('synchronous = NORMAL')
    const folder = homeMigrationsFolder()
    if (!memory) copyBeforeCompanyMigrations(db, homeDir, folder, id)
    applyMigrations(db, folder)
    seedCurrencies(db)
  } catch (err) {
    db.close()
    throw err
  }
  return db
}

/** The database of a company. Throws when the company is unavailable. */
export function getCompanyDb(id: number): Database.Database {
  if (id === HOME_COMPANY_ID) return getHomeDb()
  const open = pool.get(id)
  if (open) return open
  const known = getHomeDb().prepare('SELECT 1 FROM companies WHERE id = ?').get(id) !== undefined
  if (!known || isMemoryHome() || !existsSync(companyPath(id))) {
    throw new CompanyUnavailableError(id)
  }
  let db: Database.Database
  try {
    db = openAndPrepare(id)
  } catch (err) {
    console.error(`[companies] company ${id} could not be opened`, err)
    throw new CompanyUnavailableError(id)
  }
  pool.set(id, db)
  syncUsersCopy(id)
  return db
}

/** True when the company's data can be used right now (opens its file). */
export function isCompanyAvailable(id: number): boolean {
  try {
    getCompanyDb(id)
    return true
  } catch (err) {
    if (err instanceof CompanyUnavailableError) return false
    throw err
  }
}

/**
 * Create the file of a new company and keep it open. A leftover file of
 * that name is renamed, never overwritten.
 */
export function createCompanyFile(id: number, now: number): Database.Database {
  if (!isMemoryHome()) {
    const path = companyPath(id)
    mkdirSync(dirname(path), { recursive: true })
    for (const suffix of SIDE_SUFFIXES) {
      if (existsSync(`${path}${suffix}`)) {
        renameSync(`${path}${suffix}`, `${path}${suffix}.orphan-${now}`)
      }
    }
  }
  // From here on the name is free, so a failure only ever removes our own file.
  try {
    const db = openAndPrepare(id)
    pool.set(id, db)
    return db
  } catch (err) {
    discardCompanyFile(id)
    throw err
  }
}

/** Undo `createCompanyFile` after a failed creation. */
export function discardCompanyFile(id: number): void {
  pool.get(id)?.close()
  pool.delete(id)
  if (isMemoryHome()) return
  const path = companyPath(id)
  for (const suffix of SIDE_SUFFIXES) rmSync(`${path}${suffix}`, { force: true })
}

/** Close every company file (part of `closeDb`). */
export function closeCompanies(): void {
  for (const db of pool.values()) db.close()
  pool.clear()
}

// ── Members and roles ─────────────────────────────────────────────────────

/**
 * The person's role in a company, or null when they are not a member. In
 * company 1 the role is `users.role`, as it always was.
 */
export function roleIn(companyId: number, userId: string): CompanyRole | null {
  const row = getHomeDb()
    .prepare(
      `SELECT CASE WHEN m.company_id = 1 THEN u.role ELSE m.role END AS role
         FROM company_users m JOIN users u ON u.id = m.user_id
        WHERE m.company_id = ? AND m.user_id = ?`
    )
    .get(companyId, userId) as { role: string } | undefined
  if (!row) return null
  return row.role === 'admin' ? 'admin' : 'user'
}

/** True when the person belongs to the company the current call works in. */
export function isCompanyMember(userId: string): boolean {
  ensureHomeCompany()
  return roleIn(currentCompanyId() ?? HOME_COMPANY_ID, userId) !== null
}

/** The companies a person belongs to, ascending. */
export function memberCompanies(userId: string): number[] {
  const rows = getHomeDb()
    .prepare('SELECT company_id AS id FROM company_users WHERE user_id = ? ORDER BY company_id')
    .all(userId) as Array<{ id: number }>
  return rows.map((r) => r.id)
}

/** Name of company 1 until somebody names it. */
export const DEFAULT_HOME_COMPANY_NAME = 'Company 1'

function profileName(home: Database.Database): string {
  const row = home.prepare("SELECT value FROM settings WHERE key = 'company.profile'").get() as
    | { value: string | null }
    | undefined
  try {
    const name = (JSON.parse(row?.value ?? 'null') as { name?: unknown } | null)?.name
    if (typeof name === 'string' && name.trim() !== '') return name.trim()
  } catch {
    // An unreadable profile counts as no name.
  }
  return DEFAULT_HOME_COMPANY_NAME
}

/**
 * Make the home file company 1, and give everyone without a membership
 * their role there. Idempotent: this is what upgrades an existing install.
 */
export function ensureHomeCompany(
  home: Database.Database = getHomeDb(),
  now: number = Math.floor(Date.now() / 1000)
): void {
  home.transaction(() => {
    if (home.prepare('SELECT 1 FROM companies WHERE id = 1').get() === undefined) {
      home
        .prepare(
          'INSERT INTO companies (id, name, created_at, created_by_user_id) VALUES (1, ?, ?, NULL)'
        )
        .run(profileName(home), now)
    }
    home
      .prepare(
        `INSERT INTO company_users (company_id, user_id, role, created_at)
         SELECT 1, u.id, CASE WHEN u.role = 'admin' THEN 'admin' ELSE 'user' END, ?
           FROM users u
          WHERE u.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM company_users m WHERE m.user_id = u.id)`
      )
      .run(now)
  })()
}

/**
 * A new install starts as "Company 1"; the first name typed in the company
 * profile replaces it. A name somebody chose is never overwritten.
 */
export function nameUnnamedHomeCompany(name: string): void {
  if (name.trim() === '') return
  getHomeDb()
    .prepare('UPDATE companies SET name = ? WHERE id = 1 AND name = ?')
    .run(name.trim(), DEFAULT_HOME_COMPANY_NAME)
}

const COPY_USER_SQL = `INSERT INTO users
  (id, username, password_hash, role, display_name, is_active, created_at, updated_at, deleted_at)
  VALUES (?, ?, '!', ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET username = excluded.username, password_hash = '!',
    role = excluded.role, display_name = excluded.display_name, is_active = excluded.is_active,
    created_at = excluded.created_at, updated_at = excluded.updated_at,
    deleted_at = excluded.deleted_at`

/** Copy people (all, or one) into an open company file, without hashes. */
export function syncUsersCopy(companyId: number, userId?: string): void {
  if (companyId === HOME_COMPANY_ID) return
  const db = getCompanyDb(companyId)
  const rows = getHomeDb()
    .prepare(
      `SELECT u.id, u.username, COALESCE(m.role, 'user') AS role, u.display_name AS displayName,
              u.is_active AS isActive, u.created_at AS createdAt, u.updated_at AS updatedAt,
              u.deleted_at AS deletedAt
         FROM users u
         LEFT JOIN company_users m ON m.user_id = u.id AND m.company_id = ?
        WHERE ? IS NULL OR u.id = ?`
    )
    .all(companyId, userId ?? null, userId ?? null) as Array<{
    id: string
    username: string
    role: string
    displayName: string | null
    isActive: number
    createdAt: number
    updatedAt: number
    deletedAt: number | null
  }>
  const put = db.prepare(COPY_USER_SQL)
  db.transaction(() => {
    for (const u of rows) {
      put.run(
        u.id,
        u.username,
        u.role,
        u.displayName,
        u.isActive,
        u.createdAt,
        u.updatedAt,
        u.deletedAt
      )
    }
  })()
}

/**
 * Bring one person's copy up to date in every company. A company whose
 * file is missing is skipped: opening it later copies everybody.
 */
export function syncUserEverywhere(userId: string): void {
  for (const id of companyIds()) {
    if (isCompanyAvailable(id)) syncUsersCopy(id, userId)
  }
}
