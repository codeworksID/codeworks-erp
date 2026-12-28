# ORM Swap: Drizzle → Prisma or Kysely

**Last verified:** 2026-09-06 · App version 0.1.0 · `drizzle-orm 0.45.2` ·
`drizzle-kit 0.30.6` · `better-sqlite3 12.10.0`

This cookbook documents how to migrate this codebase away from Drizzle to
Prisma or to Kysely. Read the "Current state" section first: the swap is
smaller than the dependency list suggests, because Drizzle is only the
schema + migration layer here, and the rewrite surface is the raw
`db.prepare(...)` SQL that every service already uses.

> ⚠️ Do not run any command in this cookbook against a production database.
> The worked examples target a throwaway copy under `/tmp/orm-swap-demo/`.

- [Current state](#current-state)
- [Why the swap is mostly migration tooling](#why-the-swap-is-mostly-migration-tooling)
- [Migration steps](#migration-steps)
- [Worked example: masters module → Kysely](#worked-example-masters-module--kysely)
- [Risks](#risks)
- [Rollback](#rollback)

## Current state

The persistence layer is three distinct concerns, only one of which is Drizzle:

| Concern | Where | Technology |
| --- | --- | --- |
| Schema definition | `src/main/db/schema.ts` | `drizzle-orm/sqlite-core` (`sqliteTable`) |
| Migration generation + apply | `drizzle/0000…0009_*.sql`, `drizzle.config.ts`, `src/main/db/connection.ts#applyMigrations` | `drizzle-kit` CLI + `drizzle-orm/better-sqlite3/migrator` |
| All data access | `src/main/*/service.ts`, `src/main/audit/writer.ts`, `src/main/db/seed.ts`, `src/main/settings/service.ts`, `src/main/fx/rates.ts`, `src/main/fx/handler.ts` | **Raw `better-sqlite3` prepared statements** (`db.prepare(...).get/all/run`) |

Key facts verified against the repo:

- **No service uses Drizzle's query builder.** A repo-wide search for
  `.select(`, `.insert(`, `.update(`, `.delete(` finds zero Drizzle query
  calls outside `schema.ts` and `connection.ts`. Every service opens the
  handle with `getDb()` from `src/main/db/connection.ts` and runs raw SQL:
  `db.prepare('INSERT INTO items (…) VALUES (?, …)').run(...)`. See
  `src/main/masters/service.ts`, `src/main/inventory/service.ts`,
  `src/main/sales/service.ts`, `src/main/purchasing/service.ts`,
  `src/main/accounting/service.ts`, `src/main/auth/service.ts`.
- **Drizzle is used at runtime for exactly one thing**: applying the
  generated SQL migrations. `applyMigrations()` in
  `src/main/db/connection.ts` wraps
  `drizzle-orm/better-sqlite3/migrator`'s `migrate()`, which replays
  `drizzle/NNNN_*.sql` and records applied hashes in the
  `__drizzle_migrations` table.
- **`schema.ts` carries an ownership map** — a comment block at the top
  listing which plan todo owns which tables. That comment is the working
  convention for "who may append tables here". Whatever ORM you land on
  should keep that map, because it is coordination state, not code.
- **`drizzle.config.ts`** is the CLI's config: `dialect: 'sqlite'`,
  `schema: './src/main/db/schema.ts'`, `out: './drizzle'`,
  `dbCredentials.url: './dev.db'` (CLI-only; the app never uses it).
- **Native binding resolution** (`resolveNativeBinding()` in
  `connection.ts`) locates the Electron-ABI `better_sqlite3.node` under
  `node_modules/better-sqlite3/bin/...`. This is better-sqlite3 plumbing
  and survives an ORM swap unchanged.
- **The singleton contract** (`initDb` / `getDb` / `closeDb`) in
  `connection.ts` is the seam every service calls through. An ORM swap can
  keep that file intact and only change what `initDb` hands out.

Toolchain note (real history): the plan originally pinned `drizzle-kit
^0.18.1`, which is incompatible with `drizzle-orm 0.45.x` — 0.18's
`assertOrmCoreVersion` requires `compatibilityVersion === 4` while 0.45.2
ships version 10, so every `drizzle-kit` command exited 1 with "This version
of drizzle-kit is outdated". The repo resolved this by upgrading
`drizzle-kit` to `^0.30.0` (resolved `0.30.6`). Expect the same class of
version-lockstep pain in whatever ORM you adopt: the kit and the runtime
must agree on the schema compatibility protocol, and older kits refuse to
run against newer runtimes.

## Why the swap is mostly migration tooling

There is no `drizzle(db)` handle being passed through services, no
`eq()`/`and()` expression tree, and no mapper to rewrite. The swap is:

1. **Migration generation + replay** (the only real Drizzle runtime).
2. **The `schema.ts` type anchors** — but only for the *comment* they carry
   and for `drizzle-kit generate`'s diffing. The queries themselves never
   referenced the table objects, so replacing the schema file does not
   ripple into services.
3. **`__drizzle_migrations`** — the bookkeeping table `applyMigrations`
   writes. Your new migration runner either reads it (adopt the same
   replay-until-newest discipline) or you write one equivalent.

Both target ORMs suit different goals:

- **Kysely** is the closest drop-in: a typed SQL-builder that runs on the
  existing `better-sqlite3` `Database` handle, keeps raw SQL reachable via
  `sql<T>`, and has a first-party migration runner. You keep
  `better-sqlite3`, WAL, `db.backup()`, and the Electron-ABI rebuild story.
- **Prisma** replaces the query path AND the migration tooling with its own
  schema language + engine. It does not run on the better-sqlite3 handle,
  so `connection.ts`, the snapshot/restore modules, and every
  `db.transaction(...)` block change shape. It buys the Prisma Studio UX
  and a declarative `schema.prisma`.

## Migration steps

### Phase 0 — Freeze and snapshot

Before touching a single import, take a hot-safe snapshot so a mistake is
recoverable:

```
node -e "const Database=require('better-sqlite3');const db=new Database(process.env.ERP_DB??'erp.db');db.backup('/tmp/orm-swap-demo/pre-swap.db');db.close()"
```

(or use the in-app backup: Settings ▸ Backup ▸ "Back up now", which shells
to the same `db.backup()` API in `src/main/backup/snapshot.ts`).

### Phase 1 — Introspect the SQLite schema

Because the live database is the source of truth, generate the new ORM's
schema from it instead of hand-porting `schema.ts`.

Prisma:

```
npx prisma init --datasource-provider sqlite
npx prisma db pull
```

`db pull` introspects the live SQLite file and writes `schema.prisma` with
every table, column, index, and FK. Sanity-check the generated file against
`src/main/db/schema.ts` — the source file documents intent (CHECK
constraints, TEXT-money semantics, soft-delete tombstones, the ownership
map) that introspection cannot recover from comments.

> ⚠️ Prisma does not model SQLite `CHECK` constraints or partial indexes.
> The schema's CHECKs (`role IN ('admin','user')`, the status enums,
> `audit_log.action`) exist to stop a future caller from writing typo'd
> state. If you adopt Prisma, re-express those CHECKs as service-layer
> validation (the services mostly already validate) or move them into a
> hand-written migration `prisma migrate dev --create-only`.

Kysely:

```
npm i kysely
# Introspect via kysely-codegen against the same db:
npx kysely-codegen --dialect sqlite --out-file src/main/db/DB.ts
```

`kysely-codegen` emits an `interface Database` of table interfaces keyed by
table name (snake_case columns, as stored). Note that these interfaces are
plain types, not runtime objects, so nothing about them reaches the
renderer bundle.

### Phase 2 — Wire the new client behind `getDb()`

Keep the singleton contract. In `src/main/db/connection.ts`, add a second
export that layers the new ORM over the same handle. For Kysely the handle
is the existing better-sqlite3 database:

```ts
// src/main/db/connection.ts (addition)
import { Kysely, SqliteDialect } from 'kysely'
import type { DB } from './DB' // kysely-codegen output

let kysely: Kysely<DB> | undefined

export function getKysely(): Kysely<DB> {
  if (!kysely) {
    kysely = new Kysely<DB>({
      dialect: new SqliteDialect({ database: getDb() }),
    })
  }
  return kysely
}
```

For Prisma, the client does not wrap the better-sqlite3 handle. Options:

1. Keep BOTH open during a transitional release: better-sqlite3 (raw SQL +
   snapshot/restore + backup) and the Prisma client (new query code).
   Prisma writes through its own connection, so you must move the WAL
   pragma and `PRAGMA foreign_keys = ON` (Prisma sets FK enforcement
   itself on its connections; better-sqlite3's `initDb` already sets it for
   yours).
2. Replace `initDb`'s body with the Prisma client and route the raw-SQL
   stragglers through `prisma.$queryRaw`. This is the end state for a full
   swap, but do it LAST, not first, because snapshot/restore depend on a
   better-sqlite3 handle (`db.backup()` in `snapshot.ts`, `new Database()`
   in `restore.ts`).

### Phase 3 — Adopt the migration runner

The existing `applyMigrations(getDb(), './drizzle')` boot call in
`src/main/index.ts` replays `drizzle/*.sql`. Both targets can replay the
SAME generated SQL against a fresh database, because the SQL is plain
SQLite DDL:

- Kysely: write a small runner (or use `kysely`'s `Migrator` with a file
  provider) that executes `drizzle/*.sql` in `_journal.json` order and
  records applied names in a `__migrations` table. Do NOT delete
  `drizzle/` until the new runner has replayed all 10 files against a
  fresh DB in a test (`tests/db-singleton.test.ts` and every `beforeEach`
  in service tests calls `applyMigrations`).
- Prisma: `prisma migrate` cannot consume Drizzle's hand-rolled SQL
  journal directly. Recommended sequence: `prisma db pull` the current
  schema into `schema.prisma`, then `prisma migrate diff --from-empty
  --to-schema-datamodel prisma/schema.prisma --script` to emit one
  baseline migration, then mark the pre-existing production DB as already
  migrated with `prisma migrate resolve --applied <name>`.

Whichever runner you choose, the swap is not done until a **fresh**
database reaches the same end state: all tables present, seeds run
(`seedCurrencies` + `seedChartOfAccounts`), and the e2e boot smoke passes.

### Phase 4 — Port services module-by-module

Each service file is self-contained (imports `getDb()`, runs raw SQL, maps
rows to a camelCase public shape at the row boundary via a `toXShape`
helper). Port one module at a time, in dependency order. The module list
and their tables:

| Module | Service | Tables it touches |
| --- | --- | --- |
| Auth | `src/main/auth/service.ts` | users, sessions, login_attempts |
| Audit | `src/main/audit/writer.ts` | audit_log |
| Settings | `src/main/settings/service.ts` | settings |
| FX | `src/main/fx/rates.ts` + `fx/handler.ts` | fx_rates, currencies |
| Masters | `src/main/masters/service.ts` | customers, suppliers |
| Inventory | `src/main/inventory/service.ts` | items, warehouses, stock_levels, stock_movements |
| Sales | `src/main/sales/service.ts` | sales_*, payments_received |
| Purchasing | `src/main/purchasing/service.ts` | purchase_orders, vendor_bills, payments_made |
| Accounting | `src/main/accounting/service.ts` | chart_of_accounts, journal_entries, journal_entry_lines |

Order rule of thumb: port the leaf modules that other modules depend on
for FK targets (auth, audit, currencies/masters) first, the money
documents last, and run that module's test file after each port
(`npx vitest run tests/<module>.test.ts`).

Per-module port recipe:

1. Rewrite the `db.prepare(...)` calls with the new query builder.
2. Keep the `toXShape` row mappers EXACTLY as they are — the camelCase
   public shape is the IPC contract and does not change.
3. Keep the error-string protocol (`customer_code_exists:`, `item_not_found:`,
   `unbalanced_journal: …`) — the IPC handlers in `src/main/ipc/*-handler.ts`
   regex-match those strings into structured error codes. Do not rename them
   in the same change.
4. Re-run `tests/<module>.test.ts` before moving on.

### Phase 5 — Delete drizzle/*

After every module is ported and all tests pass on the new runner, remove
the Drizzle artifacts:

```
rm -rf drizzle src/main/db/schema.ts
npm uninstall drizzle-orm drizzle-kit
```

Then update `package.json` scripts: drop `db:generate` / `db:migrate` /
`db:check` (they invoke `drizzle-kit`) and add the new runner's commands.
The `applyMigrations` import in `src/main/index.ts` must already point at
the new runner (Phase 3).

## Worked example: masters module → Kysely

A complete leaf module. Before (raw SQL, current code):

```ts
// src/main/masters/service.ts (before)
import { audit } from '../audit/writer'
import { getDb } from '../db/connection'

export function getCustomer(id: string): Customer | null {
  const db = getDb()
  const row = db
    .prepare(
      `SELECT ${CUSTOMER_COLUMNS} FROM customers WHERE id = ? AND deleted_at IS NULL`
    )
    .get(id) as CustomerRow | undefined
  return row ? toCustomerShape(row) : null
}
```

After (Kysely, same file shape, same public types):

```ts
// src/main/masters/service.ts (after)
import { audit } from '../audit/writer'
import { getKysely } from '../db/connection'

export async function getCustomer(id: string): Promise<Customer | null> {
  const db = getKysely()
  const row = await db
    .selectFrom('customers')
    .selectAll()
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return row ? toCustomerShape(row as CustomerRow) : null
}
```

Notes on the port:

- **Sync → async ripples.** `better-sqlite3` is synchronous; Kysely's
  builder API is async. `getCustomer` now returns a `Promise`, so the
  handler in `src/main/ipc/masters-handler.ts` becomes `async` and the
  preload/renderer already `await` every `window.api.*` call, so the
  renderer side is unaffected. This is the single biggest mechanical cost
  of a Kysely swap: the whole `service → handler` chain in main flips
  async, and `db.transaction(...)` blocks (inventory, sales, purchasing,
  accounting, audit `flushSync`) become `await db.transaction().execute(...)`.
- **Column names stay snake_case** in Kysely queries (they match the
  generated `DB` interface); the camelCase mapping stays at the row
  boundary in `toCustomerShape`.
- **Soft-delete filtering** (`deleted_at IS NULL`) becomes
  `.where('deleted_at', 'is', null)`. `includeDeleted` toggles the same way
  the raw SQL built `WHERE deleted_at IS NULL` conditionally.
- **Audit calls are untouched** — `audit(...)` enqueues in-memory and the
  writer's raw SQL insert is ported in the audit module step, not here.
- **Error mapping is untouched** — keep throwing
  `new Error('customer_code_exists: ' + code)` so `masters-handler.ts`'s
  regex dispatch keeps working.

Prisma equivalent of the same read:

```ts
import { prisma } from '../db/prisma'

export async function getCustomer(id: string): Promise<Customer | null> {
  const row = await prisma.customer.findFirst({
    where: { id, deletedAt: null },
  })
  return row ? toCustomerShape(row) : null
}
```

## Risks

1. **TEXT-money columns.** Every monetary/qty column is TEXT on purpose
   (`default_cost`, `rate`, `subtotal`, `total`, `line_total`, `debit`,
   `credit`, `qty`, `avg_cost`, …) and decimal.js owns all arithmetic.
   An ORM that coerces columns to `Float`/`Decimal` at the type level
   invites silent float corruption. Do not let codegen type these as
   `number`. Keep them `string` in the generated types and keep the
   canonical-4-dp string discipline (`toQuantityString` /
   `toMoneyString` in `inventory/service.ts`, `fx/rates.ts`). See
   `docs/security/encryption-at-rest.md` for the sibling doc, but the
   TEXT rule is a schema invariant here regardless of ORM.
2. **Composite primary keys.** `stock_levels` PK is `(item_id,
   warehouse_id)`. Prisma's default `@@id` handles this, but `findUnique`
   needs both fields, and any `upsert` must pass both. Kysely has no
   `findUnique`; you write the composite `where` yourself, exactly like
   the current raw SQL does.
3. **Raw SQL that bypasses Drizzle entirely.** An ORM swap does NOT touch
   these, and they are easy to forget in a "delete everything Drizzle"
   sweep:
   - `src/main/audit/writer.ts` — direct `INSERT INTO audit_log` in a
     `db.transaction`.
   - `src/main/auth/service.ts` + `auth/throttle.ts` — login throttling,
     session revocation, and the argon2id flow all run raw SQL.
   - `src/main/backup/restore.ts` — opens the DB file directly with
     `new Database(...)` and runs `PRAGMA integrity_check`; no service
     layer at all.
   - `src/main/backup/snapshot.ts` — `db.backup()` is a better-sqlite3
     API, not a SQL query; it cannot be expressed in either ORM.
   - `src/main/db/seed.ts` — `INSERT OR IGNORE INTO currencies`.
   These modules are the reason the full-swap end state keeps a
   better-sqlite3 handle around (or uses `$queryRaw`/`sql<T>` for them).
4. **`db.transaction` semantics.** better-sqlite3 transactions are
   synchronous and nestable with savepoints. Kysely transactions are
   async; Prisma uses an interactive transaction. The accounting
   "Σdebit === Σcredit per currency" invariant and the sales/purchasing
   "post ⇒ stock movement in ONE transaction" flows depend on rollback
   correctness — port those with dedicated tests first.
5. **The migration journal is stateful.** `__drizzle_migrations` rows exist
   in every real DB. Deleting `drizzle/` while a production DB still has
   pending Drizzle bookkeeping is fine only after the new runner has
   established its own baseline (Phase 3). Otherwise the next boot tries
   to re-create tables that already exist and dies on
   `table X already exists`.
6. **drizzle-kit/drizzle-orm lockstep (historical).** The plan pinned
   `drizzle-kit ^0.18.1` against `drizzle-orm ^0.45.2` and every command
   failed with "This version of drizzle-kit is outdated". If you ever
   bump drizzle-orm again before the swap, bump drizzle-kit to a matching
   `requiredApiVersion` in the same change.

## Rollback

Because services were ported module-by-module behind the same `getDb()`
seam, rollback is a per-module revert, not a data migration:

1. `git revert` the module's service commit (or restore the file). The
   raw-SQL version and the ORM version read and write the SAME tables with
   the same column names, so old and new code can coexist in one release
   — the IPC contract and the DB schema did not change.
2. If the new migration runner already ran against a real DB and you must
   go back to Drizzle, do NOT downgrade the DB. Revert the runner wiring in
   `connection.ts` + `index.ts`, restore `drizzle/` + `schema.ts` from git,
   and let `applyMigrations(getDb(), './drizzle')` resume. Drizzle records
   its own hashes in `__drizzle_migrations`; if the new runner created
   tables Drizzle has not seen, the Drizzle `migrate()` call will try to
   create them again. In that case, regenerate a single snapshot migration
   from `schema.ts` (`drizzle-kit generate` after a `drizzle-kit pull`) or
   hand-insert the missing hashes into `__drizzle_migrations`.
3. The pre-swap snapshot from Phase 0 is the last-resort restore: replace
   `erp.db` with the snapshot and delete the `-wal`/`-shm` companions (the
   snapshot is a folded single-file DB). Every user-data change since the
   snapshot is lost — that is why the module-by-module git revert is the
   preferred path.
