/**
 * Parity — database open, migrations and first-boot seed.
 *
 * Runs against the TypeScript backend (oracle) and the Rust port.
 *
 * Covered:
 *   - all 30 SQL migrations apply: 109 tables, the append-only audit
 *     triggers, the partial unique indexes;
 *   - the bookkeeping table `__drizzle_migrations` holds one row per
 *     migration with the file's sha256 and the journal timestamp, so
 *     either backend can open a database the other one migrated;
 *   - foreign keys are enforced; currencies IDR and USD are seeded once;
 *   - reopening a database file applies nothing twice and keeps the data;
 *   - plan multi-company: `companies`, `company_users` and
 *     `sessions.company_id` exist; a fresh database has no company row.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BACKENDS, MIGRATIONS_DIR, ROOT } from './harness'

vi.mock('electron', async () => (await import('./electron-mock')).electronMock)

interface JournalEntry {
  idx: number
  when: number
  tag: string
}

function journal(): JournalEntry[] {
  const raw = readFileSync(join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')
  return (JSON.parse(raw) as { entries: JournalEntry[] }).entries
}

describe.each(BACKENDS)('database ($name backend)', (backend) => {
  afterEach(async () => {
    await backend.stop()
  })

  it('applies every migration: 109 tables', async () => {
    await backend.start()
    const tables = await backend.sql<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations' ORDER BY name"
    )
    const names = tables.map((t) => t.name)
    expect(names.length).toBe(109)
    for (const expected of [
      'app_meta',
      'audit_log',
      'chart_of_accounts',
      'companies',
      'company_users',
      'currencies',
      'employee_loans',
      'login_attempts',
      'sales_invoices',
      'sessions',
      'settings',
      'users',
    ]) {
      expect(names, expected).toContain(expected)
    }
  })

  it('adds the company tables and sessions.company_id, with no rows on a fresh database', async () => {
    await backend.start()
    const cols = await backend.sql<{ name: string; dflt_value: string | null; notnull: number }>(
      "SELECT name, dflt_value, \"notnull\" FROM pragma_table_info('sessions') WHERE name = 'company_id'"
    )
    expect(cols).toEqual([{ name: 'company_id', dflt_value: '1', notnull: 1 }])
    const memberCols = await backend.sql<{ name: string }>(
      "SELECT name FROM pragma_table_info('company_users') ORDER BY cid"
    )
    expect(memberCols.map((c) => c.name)).toEqual(['company_id', 'user_id', 'role', 'created_at'])
    const companyCols = await backend.sql<{ name: string }>(
      "SELECT name FROM pragma_table_info('companies') ORDER BY cid"
    )
    expect(companyCols.map((c) => c.name)).toEqual([
      'id',
      'name',
      'created_at',
      'created_by_user_id',
    ])
    expect(await backend.sql('SELECT COUNT(*) AS n FROM companies')).toEqual([{ n: 0 }])
    expect(await backend.sql('SELECT COUNT(*) AS n FROM company_users')).toEqual([{ n: 0 }])
  })

  it('creates the append-only audit triggers and the partial unique indexes', async () => {
    await backend.start()
    const triggers = await backend.sql<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name"
    )
    expect(triggers.map((t) => t.name)).toEqual(
      expect.arrayContaining(['audit_log_no_delete', 'audit_log_no_update'])
    )
    const index = await backend.sql<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'customers_code_active_unique'"
    )
    expect(index.length).toBe(1)
    expect(index[0]?.sql).toMatch(/WHERE\s+"?deleted_at"?\s+IS\s+NULL/i)
  })

  it('records each migration with the sha256 of its file and the journal timestamp', async () => {
    await backend.start()
    const rows = await backend.sql<{ hash: string; created_at: number }>(
      'SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at ASC'
    )
    const entries = journal()
    expect(entries.length).toBe(30)
    expect(rows.length).toBe(entries.length)
    entries.forEach((entry, i) => {
      const sqlText = readFileSync(join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf8')
      const hash = createHash('sha256').update(sqlText).digest('hex')
      expect(rows[i]?.hash, entry.tag).toBe(hash)
      expect(Number(rows[i]?.created_at), entry.tag).toBe(entry.when)
    })
  })

  it('enforces foreign keys', async () => {
    await backend.start()
    const pragma = await backend.sql<{ foreign_keys: number }>('PRAGMA foreign_keys')
    expect(pragma[0]?.foreign_keys).toBe(1)
    await expect(
      backend.exec(
        'INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
        ['s1', 'no-such-user', 'h', 1, 2]
      )
    ).rejects.toThrow(/FOREIGN KEY/i)
  })

  it('seeds the IDR and USD currencies and no user', async () => {
    await backend.start()
    const currencies = await backend.sql<{ code: string; name: string; symbol: string }>(
      'SELECT code, name, symbol FROM currencies ORDER BY code'
    )
    expect(currencies).toEqual([
      { code: 'IDR', name: 'Indonesian Rupiah', symbol: 'Rp' },
      { code: 'USD', name: 'United States Dollar', symbol: '$' },
    ])
    const users = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM users')
    expect(users[0]?.n).toBe(0)
  })

  it('refuses to change or delete an audit row', async () => {
    await backend.start()
    await backend.seedUser(ROOT)
    await backend.invoke('auth:login', { username: ROOT.username, password: ROOT.password }, 1)
    const before = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')
    expect(before[0]?.n).toBeGreaterThan(0)
    await expect(backend.exec("UPDATE audit_log SET entity = 'x'")).rejects.toThrow(/append-only/)
    await expect(backend.exec('DELETE FROM audit_log')).rejects.toThrow(/append-only/)
  })

  it('reopens a database file without re-running migrations or losing rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), `erp-parity-db-${backend.name}-`))
    const dbPath = join(dir, 'erp.db')
    try {
      await backend.start({ dbPath })
      const created = await backend.seedUser(ROOT)
      await backend.stop()

      await backend.start({ dbPath })
      const migrations = await backend.sql<{ n: number }>(
        'SELECT COUNT(*) AS n FROM __drizzle_migrations'
      )
      expect(migrations[0]?.n).toBe(30)
      const users = await backend.sql<{ id: string; username: string }>(
        'SELECT id, username FROM users'
      )
      expect(users).toEqual([{ id: created.id, username: 'root' }])
      const currencies = await backend.sql<{ n: number }>('SELECT COUNT(*) AS n FROM currencies')
      expect(currencies[0]?.n).toBe(2)
      const journalMode = await backend.sql<{ journal_mode: string }>('PRAGMA journal_mode')
      expect(journalMode[0]?.journal_mode).toBe('wal')
    } finally {
      await backend.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
