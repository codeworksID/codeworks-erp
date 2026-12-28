/**
 * TDD tests for the audit_log writer (plan todo 10).
 *
 * The writer inserts synchronously inside the caller's transaction.
 * The contract under test:
 *
 *   1. `audit_log` exists in the Drizzle migration and accepts inserts
 *      with the column shape plan todo 10 mandates.
 *   2. `audit(entry)` Zod-validates the payload; an invalid `action`
 *      throws `ZodError` SYNCHRONOUSLY (the rejection is at the call
 *      site, not deferred to the flush).
 *   3. `audit(entry)` returns `undefined` and the row is written NOW,
 *      inside the caller's transaction (a rollback drops it).
 *   4. `flushSync()` is a no-op kept for compatibility.
 *   5. `pruneAuditLog()` is a no-op (append-only log, unlimited retention).
 *   7. Hash chain (`prev_hash`/`row_hash`) + `verifyAuditChain`.
 *   6. The PII denylist strips keys matching `password|token|secret|
 *      key|hash|cookie|authorization` (case-insensitive, recursive).
 *
 * Test isolation: each test opens a fresh `:memory:` DB, applies the
 * migrations, then resets the writer singleton queue. The singleton
 * queue is main-process state — renderer crashes don't reach it,
 * documented in writer.ts.
 */
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ZodError } from 'zod'
import { AUDIT_ACTIONS, type AuditAction } from '../src/main/audit/actions'
import {
  audit,
  flushSync,
  pruneAuditLog,
  resetAuditWriterForTests,
  verifyAuditChain,
} from '../src/main/audit/writer'
import { runWithActor } from '../src/main/auth/actor-context'
import { applyMigrations, closeDb, getDb, initDb } from '../src/main/db/connection'

/** Legacy hook — the writer has no queue any more; kept as a harmless reset. */
async function flushAndReset(): Promise<void> {
  flushSync()
  resetAuditWriterForTests()
}

function countRows(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n
}

describe('audit_log writer (todo 10 — singleton + Zod + retention + PII)', () => {
  beforeEach(() => {
    closeDb()
    initDb(':memory:')
    applyMigrations(getDb(), resolve('./drizzle'))
  })

  afterEach(async () => {
    await flushAndReset()
    closeDb()
  })

  describe('schema', () => {
    it('the audit_log table exists with the plan-mandated columns', () => {
      const db = getDb()
      const cols = db.prepare("PRAGMA table_info('audit_log')").all() as Array<{
        name: string
      }>
      const names = cols.map((c) => c.name)
      expect(names).toEqual(
        expect.arrayContaining([
          'id',
          'actor_user_id',
          'entity',
          'entity_id',
          'action',
          'before_json',
          'after_json',
          'ts_utc',
        ])
      )
    })

    it('the action column carries a CHECK constraint restricting it to the 10 known actions', () => {
      // Insert a valid action — must succeed.
      expect(() =>
        getDb()
          .prepare(
            'INSERT INTO audit_log (id, entity, entity_id, action, ts_utc) VALUES (?, ?, ?, ?, ?)'
          )
          .run('a1', 'users', 'u1', 'login', 1_700_000_000)
      ).not.toThrow()

      // Insert an invalid action — must fail at the SQLite CHECK layer.
      expect(() =>
        getDb()
          .prepare(
            'INSERT INTO audit_log (id, entity, entity_id, action, ts_utc) VALUES (?, ?, ?, ?, ?)'
          )
          .run('a2', 'users', 'u2', 'NOT_AN_ACTION', 1_700_000_000)
      ).toThrow(/CHECK/)
    })
  })

  describe('audit() — happy path (a)', () => {
    it('a valid payload appends exactly one row after flushSync', () => {
      audit({
        actorUserId: null,
        entity: 'users',
        entityId: 'user-1',
        action: 'create',
        before: null,
        after: { id: 'user-1', username: 'alice' },
        tsUtc: 1_700_000_000,
      })
      flushSync()

      const row = getDb()
        .prepare(
          'SELECT id, actor_user_id AS actorUserId, entity, entity_id AS entityId, action, before_json AS beforeJson, after_json AS afterJson, ts_utc AS tsUtc FROM audit_log'
        )
        .get() as {
        id: string
        actorUserId: string | null
        entity: string
        entityId: string
        action: string
        beforeJson: string | null
        afterJson: string | null
        tsUtc: number
      }

      expect(row).toBeDefined()
      expect(row.entity).toBe('users')
      expect(row.entityId).toBe('user-1')
      expect(row.action).toBe('create')
      expect(row.actorUserId).toBeNull()
      expect(row.tsUtc).toBe(1_700_000_000)
      expect(JSON.parse(row.afterJson ?? '{}')).toEqual({ id: 'user-1', username: 'alice' })
    })

    it('a boot-time system action (actorUserId null) is permitted by the schema', () => {
      expect(() =>
        audit({
          actorUserId: null,
          entity: 'system',
          entityId: 'boot',
          action: 'login',
          tsUtc: 1_700_000_000,
        })
      ).not.toThrow()
    })
  })

  describe('audit() — Zod rejection (b)', () => {
    it('an invalid action throws a ZodError synchronously and never reaches the DB', () => {
      expect(() =>
        audit({
          actorUserId: null,
          entity: 'users',
          entityId: 'u1',
          // biome-ignore lint/suspicious/noExplicitAny: bad action value for the test
          action: 'NOT_A_REAL_ACTION' as any,
          tsUtc: 1,
        })
      ).toThrow(ZodError)
      flushSync()
      expect(
        (getDb().prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n
      ).toBe(0)
    })

    it('an empty entity string is rejected with ZodError', () => {
      expect(() =>
        audit({
          actorUserId: null,
          entity: '',
          entityId: 'u1',
          action: 'create',
          tsUtc: 1,
        })
      ).toThrow(ZodError)
    })

    it('tsUtc defaults to current unix seconds when omitted', () => {
      const before = Math.floor(Date.now() / 1000)
      audit({ actorUserId: null, entity: 'system', entityId: 'boot', action: 'backup' })
      const after = Math.floor(Date.now() / 1000)
      flushSync()
      const row = getDb().prepare('SELECT ts_utc AS tsUtc FROM audit_log LIMIT 1').get() as {
        tsUtc: number
      }
      expect(row.tsUtc).toBeGreaterThanOrEqual(before)
      expect(row.tsUtc).toBeLessThanOrEqual(after)
    })
  })

  describe('audit() — synchronous, transactional contract (c) + (e)', () => {
    it('audit() returns undefined and the row is visible immediately', () => {
      const result = audit({
        actorUserId: null,
        entity: 'users',
        entityId: 'u1',
        action: 'create',
        tsUtc: 1,
      })
      expect(result).toBeUndefined()
      expect(countRows()).toBe(1)
    })

    it('an audit row written inside a rolled-back transaction is rolled back too', () => {
      const db = getDb()
      expect(() =>
        db.transaction(() => {
          audit({ actorUserId: null, entity: 'users', entityId: 'u1', action: 'create', tsUtc: 1 })
          throw new Error('business failure')
        })()
      ).toThrow('business failure')
      expect(countRows()).toBe(0)
    })

    it('an audit row written inside a committed transaction persists', () => {
      getDb().transaction(() => {
        audit({ actorUserId: null, entity: 'users', entityId: 'u1', action: 'create', tsUtc: 1 })
      })()
      expect(countRows()).toBe(1)
    })

    it('flushSync() is a safe no-op (callable on quit, even with no DB open)', () => {
      audit({ actorUserId: null, entity: 'users', entityId: 'u1', action: 'create', tsUtc: 1 })
      flushSync()
      flushSync()
      expect(countRows()).toBe(1)
      closeDb()
      expect(() => flushSync()).not.toThrow()
      initDb(':memory:')
    })

    it('defaults actorUserId to the current IPC actor when the caller passes null/undefined', () => {
      getDb()
        .prepare(
          "INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('actor-1', 'alice', 'x', 'admin', 1)"
        )
        .run()
      runWithActor({ userId: 'actor-1', username: 'alice', role: 'admin' }, () => {
        audit({ actorUserId: null, entity: 'users', entityId: 'u1', action: 'update', tsUtc: 1 })
        audit({ entity: 'users', entityId: 'u2', action: 'update', tsUtc: 2 })
      })
      const actors = getDb()
        .prepare('SELECT actor_user_id AS a FROM audit_log ORDER BY ts_utc')
        .all() as Array<{ a: string | null }>
      expect(actors.map((r) => r.a)).toEqual(['actor-1', 'actor-1'])
    })
  })

  describe('hash chain + append-only (g)', () => {
    /** Simulate agent C's migration: chain columns + append-only triggers. */
    function addChainSchema(): void {
      getDb().exec(`
        ALTER TABLE audit_log ADD COLUMN prev_hash text;
        ALTER TABLE audit_log ADD COLUMN row_hash text;
        CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
          BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
        CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
          BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
      `)
    }

    /** Whether the migrations already shipped the chain columns (agent C). */
    function schemaHasChain(): boolean {
      const cols = getDb()
        .prepare("SELECT name FROM pragma_table_info('audit_log')")
        .all() as Array<{
        name: string
      }>
      return cols.some((c) => c.name === 'row_hash')
    }

    function ensureChainSchema(): void {
      if (!schemaHasChain()) addChainSchema()
    }

    it('without the chain columns, verifyAuditChain reports an unchained ok', () => {
      if (schemaHasChain()) return // migrations already add the columns
      audit({ actorUserId: null, entity: 'users', entityId: 'u1', action: 'create', tsUtc: 1 })
      expect(verifyAuditChain(getDb())).toEqual({ ok: true, checked: 0, chained: false })
    })

    it('links every row to its predecessor and verifies end-to-end', () => {
      ensureChainSchema()
      for (let i = 0; i < 5; i++) {
        audit({ actorUserId: null, entity: 'users', entityId: `u${i}`, action: 'create', tsUtc: i })
      }
      const rows = getDb()
        .prepare('SELECT prev_hash AS p, row_hash AS h FROM audit_log ORDER BY rowid')
        .all() as Array<{ p: string; h: string }>
      expect(rows[0]?.p).toBe('')
      for (let i = 1; i < rows.length; i++) expect(rows[i]?.p).toBe(rows[i - 1]?.h)
      expect(verifyAuditChain(getDb())).toEqual({ ok: true, checked: 5, chained: true })
    })

    it('legacy rows written before the chain columns existed are skipped', () => {
      if (schemaHasChain()) return
      audit({ actorUserId: null, entity: 'users', entityId: 'legacy', action: 'create', tsUtc: 1 })
      addChainSchema()
      audit({ actorUserId: null, entity: 'users', entityId: 'new', action: 'create', tsUtc: 2 })
      expect(verifyAuditChain(getDb())).toEqual({ ok: true, checked: 1, chained: true })
    })

    it('detects a tampered row (edited with the trigger dropped) and returns the first broken row', () => {
      ensureChainSchema()
      for (let i = 0; i < 3; i++) {
        audit({ actorUserId: null, entity: 'users', entityId: `u${i}`, action: 'create', tsUtc: i })
      }
      const db = getDb()
      for (const t of db
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='audit_log'")
        .all() as Array<{ name: string }>) {
        db.exec(`DROP TRIGGER "${t.name}"`)
      }
      db.prepare("UPDATE audit_log SET entity_id = 'forged' WHERE entity_id = 'u1'").run()
      const res = verifyAuditChain(db)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.brokenAt.reason).toBe('hash_mismatch')
        const forged = db.prepare("SELECT id FROM audit_log WHERE entity_id = 'forged'").get() as {
          id: string
        }
        expect(res.brokenAt.id).toBe(forged.id)
      }
    })

    it('detects a deleted row (prev link mismatch)', () => {
      ensureChainSchema()
      for (let i = 0; i < 3; i++) {
        audit({ actorUserId: null, entity: 'users', entityId: `u${i}`, action: 'create', tsUtc: i })
      }
      const db = getDb()
      for (const t of db
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='audit_log'")
        .all() as Array<{ name: string }>) {
        db.exec(`DROP TRIGGER "${t.name}"`)
      }
      db.prepare("DELETE FROM audit_log WHERE entity_id = 'u1'").run()
      const res = verifyAuditChain(db)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.brokenAt.reason).toBe('prev_mismatch')
    })

    it('UPDATE / DELETE are blocked by the append-only triggers', () => {
      ensureChainSchema()
      audit({ actorUserId: null, entity: 'users', entityId: 'u1', action: 'create', tsUtc: 1 })
      expect(() => getDb().prepare('DELETE FROM audit_log').run()).toThrow(/append-only/)
      expect(() => getDb().prepare("UPDATE audit_log SET entity = 'x'").run()).toThrow(
        /append-only/
      )
    })
  })

  describe('pruneAuditLog() — retention (d)', () => {
    it('is a no-op: the append-only log is never pruned', () => {
      const now = 1_700_000_000
      getDb()
        .prepare(
          'INSERT INTO audit_log (id, entity, entity_id, action, ts_utc) VALUES (?, ?, ?, ?, ?)'
        )
        .run('ancient', 'users', 'u3', 'delete', now - 400 * 86_400)
      expect(pruneAuditLog({ retentionDays: 365, nowUtc: now })).toBe(0)
      expect(countRows()).toBe(1)
    })
  })

  describe('PII denylist (f)', () => {
    it('strips top-level denylist keys from after_json before insert', () => {
      audit({
        actorUserId: null,
        entity: 'users',
        entityId: 'u1',
        action: 'create',
        after: {
          username: 'alice',
          password: 'super-secret',
          token: 'tok-123',
          secret: 'shh',
        },
        tsUtc: 1,
      })
      flushSync()
      const row = getDb()
        .prepare('SELECT after_json AS afterJson FROM audit_log LIMIT 1')
        .get() as { afterJson: string | null }
      const parsed = JSON.parse(row.afterJson ?? '{}')
      expect(parsed).toEqual({ username: 'alice' })
    })

    it('the denylist match is case-insensitive', () => {
      audit({
        actorUserId: null,
        entity: 'session',
        entityId: 's1',
        action: 'create',
        after: { Cookie: 'kept?', AUTHORIZATION: 'Bearer x', Hash: 'h' },
        tsUtc: 1,
      })
      flushSync()
      const row = getDb()
        .prepare('SELECT after_json AS afterJson FROM audit_log LIMIT 1')
        .get() as { afterJson: string | null }
      const parsed = JSON.parse(row.afterJson ?? '{}')
      expect(parsed).toEqual({})
    })

    it('strips denylist keys from nested objects and arrays', () => {
      audit({
        actorUserId: null,
        entity: 'users',
        entityId: 'u1',
        action: 'update',
        before: { profile: { name: 'alice', apiKey: 'AKIA...' }, history: [{ token: 't1' }] },
        tsUtc: 1,
      })
      flushSync()
      const row = getDb()
        .prepare('SELECT before_json AS beforeJson FROM audit_log LIMIT 1')
        .get() as { beforeJson: string | null }
      const parsed = JSON.parse(row.beforeJson ?? '{}')
      expect(parsed).toEqual({ profile: { name: 'alice' }, history: [{}] })
    })

    it('strips from BOTH before and after independently', () => {
      audit({
        actorUserId: null,
        entity: 'users',
        entityId: 'u1',
        action: 'update',
        before: { password: 'old' },
        after: { password: 'new' },
        tsUtc: 1,
      })
      flushSync()
      const row = getDb()
        .prepare('SELECT before_json AS beforeJson, after_json AS afterJson FROM audit_log LIMIT 1')
        .get() as { beforeJson: string | null; afterJson: string | null }
      expect(JSON.parse(row.beforeJson ?? '{}')).toEqual({})
      expect(JSON.parse(row.afterJson ?? '{}')).toEqual({})
    })

    it('null/undefined before and after persist as NULL', () => {
      audit({
        actorUserId: null,
        entity: 'users',
        entityId: 'u1',
        action: 'login',
        tsUtc: 1,
      })
      flushSync()
      const row = getDb()
        .prepare('SELECT before_json AS beforeJson, after_json AS afterJson FROM audit_log LIMIT 1')
        .get() as { beforeJson: string | null; afterJson: string | null }
      expect(row.beforeJson).toBeNull()
      expect(row.afterJson).toBeNull()
    })
  })

  describe('every plan-mandated action is accepted', () => {
    it.each(AUDIT_ACTIONS)('action "%s" is in the AuditAction enum', (action: AuditAction) => {
      expect(() =>
        audit({
          actorUserId: null,
          entity: 'system',
          entityId: action,
          action,
          tsUtc: 1,
        })
      ).not.toThrow()
    })
  })
})
