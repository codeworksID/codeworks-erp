/**
 * Audit log IPC handler tests (plan todo 30).
 *
 * Covers the brief's three cases:
 *   - non-admin session token → `{ ok: false, reason: 'forbidden' }`
 *   - admin token → rows + total, joined to users.username
 *   - filter values flow into the SQL WHERE clause
 *
 * The handler lives in main-process land, so the tests use a `:memory:`
 * Drizzle migration (same pattern as `tests/audit-writer.test.ts`).
 * `validateSession` is real — we seed a `users` row + a `sessions` row
 * for each scenario so the handler reads through the same join path
 * the production code uses.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { audit, flushSync, resetAuditWriterForTests } from '../src/main/audit/writer'
import { createSession, hashPassword } from '../src/main/auth/service'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'
import { handleAuditList, handleAuditListEntities } from '../src/main/ipc/audit-handler'

async function flushAndReset(): Promise<void> {
  await new Promise<void>((r) => setImmediate(r))
  flushSync()
  resetAuditWriterForTests()
}

/** Insert a user row + create a session token, returning the raw token. */
async function seedUser(username: string, role: 'admin' | 'user', userId: string): Promise<string> {
  const hash = await hashPassword('whatever')
  const now = Math.floor(Date.now() / 1000)
  getDb()
    .prepare(
      'INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(userId, username, hash, role, now, now)
  const { token } = await createSession(userId, now)
  return token
}

describe('handleAuditList — admin gate (todo 30)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
  })

  afterEach(async () => {
    await flushAndReset()
    closeDb()
  })

  it('rejects a non-admin session with { ok: false, reason: "forbidden" }', async () => {
    const token = await seedUser('staff', 'user', 'staff-1')

    const res = await handleAuditList({ sessionToken: token })

    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toBe('forbidden')
    }
  })

  it('rejects an unknown / expired token with { ok: false, reason: "invalid_session" }', async () => {
    const res = await handleAuditList({ sessionToken: 'not-a-real-token' })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toBe('invalid_session')
    }
  })

  it('returns rows + total for an admin session, joined to users.username', async () => {
    const token = await seedUser('root', 'admin', 'admin-1')

    audit({
      actorUserId: 'admin-1',
      entity: 'users',
      entityId: 'u-1',
      action: 'create',
      after: { id: 'u-1', username: 'alice' },
      tsUtc: 1_700_000_000,
    })
    audit({
      actorUserId: null,
      entity: 'system',
      entityId: 'boot',
      action: 'login',
      tsUtc: 1_700_000_001,
    })
    flushSync()

    const res = await handleAuditList({ sessionToken: token })

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.total).toBe(2)
      expect(res.rows).toHaveLength(2)
      // Newest first by ts_utc desc.
      const newer = res.rows[0]
      const older = res.rows[1]
      expect(newer?.tsUtc).toBe(1_700_000_001)
      expect(older?.tsUtc).toBe(1_700_000_000)
      expect(newer?.actorUsername).toBeNull()
      expect(older?.actorUsername).toBe('root')
      expect(older?.entity).toBe('users')
      expect(older?.action).toBe('create')
    }
  })

  it('applies entity / action / actor filters to the SQL WHERE clause', async () => {
    const token = await seedUser('root', 'admin', 'admin-1')
    // Second user so the actor filter has > 1 distinct name to query.
    await seedUser('alice', 'user', 'alice-1')

    audit({
      actorUserId: 'admin-1',
      entity: 'users',
      entityId: 'u-1',
      action: 'create',
      tsUtc: 1_700_000_000,
    })
    audit({
      actorUserId: 'admin-1',
      entity: 'sales_orders',
      entityId: 'so-1',
      action: 'update',
      tsUtc: 1_700_000_001,
    })
    audit({
      actorUserId: 'alice-1',
      entity: 'users',
      entityId: 'u-2',
      action: 'delete',
      tsUtc: 1_700_000_002,
    })
    flushSync()

    // Filter by entity: only 2 of 3 rows match.
    const byEntity = await handleAuditList({ sessionToken: token, entity: 'users' })
    expect(byEntity.ok).toBe(true)
    if (byEntity.ok) {
      expect(byEntity.total).toBe(2)
      expect(byEntity.rows.every((r) => r.entity === 'users')).toBe(true)
    }

    // Filter by action: only the update row.
    const byAction = await handleAuditList({ sessionToken: token, action: 'update' })
    expect(byAction.ok).toBe(true)
    if (byAction.ok) {
      expect(byAction.total).toBe(1)
      expect(byAction.rows[0]?.entityId).toBe('so-1')
    }

    // Filter by actor username (partial, case-insensitive) — "roo"
    // matches "root" via the LIKE %roo% pattern.
    const byActor = await handleAuditList({
      sessionToken: token,
      actorUsername: 'roo',
    })
    expect(byActor.ok).toBe(true)
    if (byActor.ok) {
      expect(byActor.total).toBe(2)
    }
  })

  it('paginates with limit + offset', async () => {
    const token = await seedUser('root', 'admin', 'admin-1')
    for (let i = 0; i < 5; i += 1) {
      audit({
        actorUserId: null,
        entity: 'system',
        entityId: `boot-${i}`,
        action: 'login',
        tsUtc: 1_700_000_000 + i,
      })
    }
    flushSync()

    const page = await handleAuditList({
      sessionToken: token,
      limit: 2,
      offset: 1,
    })
    expect(page.ok).toBe(true)
    if (page.ok) {
      expect(page.total).toBe(5)
      expect(page.rows).toHaveLength(2)
      // Offset 1 with limit 2 means: skip the newest, return the next
      // two (ts_utc 1_700_000_003, then 1_700_000_002). The order is
      // DESC by ts_utc.
      expect(page.rows[0]?.tsUtc).toBe(1_700_000_003)
      expect(page.rows[1]?.tsUtc).toBe(1_700_000_002)
    }
  })
})

describe('handleAuditListEntities — admin gate (todo 30)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
  })

  afterEach(async () => {
    await flushAndReset()
    closeDb()
  })

  it('rejects a non-admin session', async () => {
    const token = await seedUser('staff', 'user', 'staff-1')
    const res = await handleAuditListEntities({ sessionToken: token })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toBe('forbidden')
    }
  })

  it('returns the distinct entity values sorted ascending for admins', async () => {
    const token = await seedUser('root', 'admin', 'admin-1')

    audit({
      actorUserId: null,
      entity: 'users',
      entityId: 'u-1',
      action: 'create',
      tsUtc: 1,
    })
    audit({
      actorUserId: null,
      entity: 'sales_orders',
      entityId: 'so-1',
      action: 'create',
      tsUtc: 2,
    })
    audit({
      actorUserId: null,
      entity: 'users',
      entityId: 'u-2',
      action: 'update',
      tsUtc: 3,
    })
    audit({
      actorUserId: null,
      entity: 'licenses',
      entityId: 'l-1',
      action: 'license_activate',
      tsUtc: 4,
    })
    flushSync()

    const res = await handleAuditListEntities({ sessionToken: token })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.entities).toEqual(['licenses', 'sales_orders', 'users'])
    }
  })
})
