/** Static checks on the migration SQL the Rust core ships. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('migration files', () => {
  it('migration 0011 is purely additive (no DROP / table rebuild statements)', () => {
    const journal = JSON.parse(readFileSync(resolve('./drizzle/meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>
    }
    const entry = journal.entries.find((e) => e.idx === 11)
    expect(entry).toBeDefined()
    const sqlText = readFileSync(resolve(`./drizzle/${entry?.tag}.sql`), 'utf8')
    expect(sqlText).not.toMatch(/DROP TABLE|__new_|PRAGMA/i)
  })

  it('migration 0012 is purely additive (no DROP / table rebuild statements)', () => {
    const journal = JSON.parse(readFileSync(resolve('./drizzle/meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>
    }
    const entry = journal.entries.find((e) => e.idx === 12)
    expect(entry).toBeDefined()
    const sqlText = readFileSync(resolve(`./drizzle/${entry?.tag}.sql`), 'utf8')
    expect(sqlText).not.toMatch(/DROP TABLE|__new_|PRAGMA/i)
    // Only ALTER TABLE ... ADD COLUMN and CREATE INDEX statements.
    for (const statement of sqlText.split('--> statement-breakpoint')) {
      const trimmed = statement.trim()
      if (trimmed.length === 0) continue
      expect(trimmed).toMatch(
        /^(ALTER TABLE `sales_(quotes|orders)` ADD `deleted_at` integer;|CREATE INDEX `sales_(quotes|orders)_deleted_at_idx`)/
      )
    }
  })
})
