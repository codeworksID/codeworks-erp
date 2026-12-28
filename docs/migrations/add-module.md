# Adding a New ERP Module — 10-Step Checklist

**Last verified:** 2026-09-06 · App version 0.1.0

This checklist is derived from the ACTUAL patterns this repo uses, not from
an idealized plan. The five modules that already shipped — masters
(customers/suppliers), inventory, sales, purchasing, accounting — were each
added by following this shape, and the file paths below are the real
anchors. If a step here disagrees with a plan todo's literal wording, the
existing code wins: it is the working, tested convention.

Every step names a **real example file** to mirror and a **verification**
that proves the step done. Work the steps in order: 1–2 are the schema
foundation, 3 is the TDD service, 4–7 wire the surface (IPC → renderer →
i18n → toolbar), 8 closes the audit loop, 9 tests the whole slice, 10
documents it.

> ⚠️ Do not create `docs/security/*`, `docs/release-runbook.md`, or the
> README in this step — parallel tracks own those.

- [Step 1 — Append tables to schema.ts + update the ownership map](#step-1--append-tables-to-schematsts--update-the-ownership-map)
- [Step 2 — Generate + apply the migration](#step-2--generate--apply-the-migration)
- [Step 3 — TDD service (mirror an existing service)](#step-3--tdd-service-mirror-an-existing-service)
- [Step 4 — IPC channels, handler, dispatcher, preload](#step-4--ipc-channels-handler-dispatcher-preload)
- [Step 5 — Renderer page + router entry](#step-5--renderer-page--router-entry)
- [Step 6 — i18n keys (id + en)](#step-6--i18n-keys-id--en)
- [Step 7 — ReportToolbar on the list page](#step-7--reporttoolbar-on-the-list-page)
- [Step 8 — audit() on every mutation](#step-8--audit-on-every-mutation)
- [Step 9 — Tests (service + page)](#step-9--tests-service--page)
- [Step 10 — Update README + this cookbook](#step-10--update-readme--this-cookbook)

## Step 1 — Append tables to schema.ts + update the ownership map

**File:** `src/main/db/schema.ts`

Append your tables after the existing ones, grouped under a
`// ── todo N: <module> ──` banner comment that documents the shape, the
column semantics, and the invariants. Read the sales or purchasing banner
for the gold standard of that documentation.

**Critical convention — the ownership map.** At the top of `schema.ts` a
comment block lists which plan todo owns which tables:

```
 *   todo  9  → users, sessions, login_attempts, settings  ✅ DONE
 *   todo 19  → sales (quotes, orders, invoices, payments) ✅ DONE
```

Add your row to that map with `✅ DONE` the moment your tables land. The
map is coordination state for parallel workers: appending a table another
todo owns creates a merge conflict for that worker. Never touch a table you
do not own, and never edit a `drizzle/NNNN_*.sql` migration by hand.

**Column conventions that every existing table follows** (copy them):

- Text PKs, `nanoid()`-style (`text('id').primaryKey()`), unless the domain
  says otherwise (`currencies.code`).
- snake_case column names in the DB (`default_currency`); camelCase only in
  the shared IPC contract + service shapes.
- **Money and quantity columns are TEXT**, never `real`/`float`
  (`default_cost text('default_cost').notNull().default('0')`). decimal.js
  owns the arithmetic; a binary float silently corrupts cents. See
  `fx_rates.rate` for the cautionary comment.
- Audit-shape columns on every mutable table: `created_by_user_id`
  (nullable FK → `users.id`), `created_at` / `updated_at`
  (`integer('created_at').notNull().default(NOW_EPOCH)`), `deleted_at`
  (nullable = soft-delete tombstone).
- `CHECK` constraints for status enums and role fields (defense-in-depth
  backstop under the service layer), plus an index on every FK that is not
  already the leading column of a PK and on every column a list view
  filters or sorts by.
- `import { sql } from 'drizzle-orm'` (the top-level package, NOT
  `drizzle-orm/sqlite-core`) is required for column defaults like
  `sql\`(strftime('%s','now'))\``.

**Verify:** `npx tsc --noEmit` is clean on `schema.ts`.

## Step 2 — Generate + apply the migration

```
npm run db:generate     # drizzle-kit generate → drizzle/NNNN_<name>.sql
npm run db:check        # drizzle-kit check  → "Everything's fine"
npm run db:migrate      # applies against ./dev.db (CLI target only)
```

The migration file name is auto-picked (`0007_goofy_puck.sql` …). Do not
hand-edit it. If you are still iterating on a migration that has NOT been
committed and the diff is wrong, delete the stale `.sql` +
`meta/NNNN_snapshot.json` and regenerate — but once a migration is applied
anywhere, never mutate it; append a new one instead (SQLite applies each
file atomically).

**Packaged builds:** `applyMigrations(getDb(), './drizzle')` in
`src/main/index.ts` resolves `drizzle/` against the CWD. In dev that is the
repo root; in a packaged app the folder ships via electron-builder
`extraResources`. Keep new migrations inside `drizzle/` so the boot path
picks them up with no code change.

**Verify:** a fresh temp DB reaches the same end state —
`initDb(':memory:')` + `applyMigrations(getDb(), resolve('./drizzle'))`
creates all tables (this is what every service test's `beforeEach` does).

## Step 3 — TDD service (mirror an existing service)

Write the test file FIRST (`tests/<module>.test.ts`), watch it fail, then
implement. The test harness pattern is fixed — copy it from
`tests/masters.test.ts`:

```ts
beforeEach(() => {
  closeDb()
  initDb(':memory:')
  applyMigrations(getDb(), resolve('./drizzle'))
  seedCurrencies(getDb())   // only if your module FKs to currencies
})
afterEach(() => {
  flushSync()               // drain the audit queue
  resetAuditWriterForTests()
  closeDb()
})
```

**Service shape** — mirror `src/main/masters/service.ts` or
`src/main/inventory/service.ts`:

- Service module at `src/main/<module>/service.ts`. Electron-free: imports
  `getDb()` from `../db/connection`, `audit` from `../audit/writer`,
  `nanoid`, and for money math `decimal.js`.
- Raw prepared statements (`db.prepare(...).get/all/run`) — this is the
  house style; no service uses Drizzle's query builder.
- Row-boundary mappers: internal `XRow` interfaces in snake_case + a
  `toXShape(row)` producing the camelCase public shape. The public
  interface is the IPC contract; the DB never leaks snake_case across IPC.
- Soft-delete only: `deleted_at = now`, never `DELETE FROM`.
- Errors as stable string prefixes the IPC handler regex-maps:
  `customer_code_exists:`, `item_not_found:`, `unbalanced_journal: …`.
  Wrap `db.transaction(() => { ... })` around multi-statement mutations
  (see `inventory/service.ts#receiveStock`, `sales/service.ts#postInvoice`).

**Verify:** `npx vitest run tests/<module>.test.ts` green, then the whole
suite (`npm test`) — your new migration count must not break
`tests/db-singleton.test.ts` (it asserts idempotency, not a literal count).

## Step 4 — IPC channels, handler, dispatcher, preload

Four files change in lockstep. The renderer can call a channel only when
ALL four agree, and the tests (`tests/ipc-contract.test.ts`) sweep every
registered channel for name + description + requestSchema + responseSchema.

1. **`src/shared/ipc.ts`** — declare the Zod request/response schema pair
   per operation (`export const mastersListCustomersRequestSchema = …`,
   then the inferred type), then add the channel to the `ipcChannels`
   registry (see the `'masters:listCustomers'` entry around line 2111).
   The response carries the camelCase shapes from Step 3.

2. **`src/main/ipc/<module>-handler.ts`** — Electron-free handlers that
   translate a `window.api` call into a service call and project the result
   into the shared response type. Mirror `src/main/ipc/masters-handler.ts`:
   structured `{ ok: false, code, message }` error envelope, regex-mapping
   the service's error strings to stable codes, rethrowing anything
   unrecognized. Upsert shape (`id` present → update, absent → create) is
   the masters convention.

3. **`src/main/ipc/index.ts`** — import the handlers and add a `case
   'module:op':` branch in the big `switch` that destructures
   `result.data`, spreads optional fields only when defined, and returns
   the handler result. The switch is the single dispatch point; do not add
   a second registration path.

4. **`src/preload/index.ts`** — add one thin `async foo(request): Promise<
   FooResponse> { return invoke('module:op', request) as Promise<...> }`
   method to the `api` object. The preload stays validation-free (main-side
   `safeParse` is the only gate) and never exposes raw `ipcRenderer`.

**Verify:** `npm run typecheck` (the `ChannelTypes` projection + the
`ErpApi = typeof api` type force the four files to agree) and
`npm test` (the contract sweep).

## Step 5 — Renderer page + router entry

**Page file:** `src/renderer/pages/<module>/<Name>.tsx`. Mirror
`src/renderer/pages/masters/Customers.tsx`: a `DataTable` list with the form in
a dialog,
`window.api.*` calls for every mutation, `data-testid` hooks
(`customer-code-input`, `customer-save`, `customer-selected-id` hidden
sentinel — Playwright and the page tests pin to these), and a
`reportColumns` `useMemo` for the toolbar (Step 7).

**Router:** `src/renderer/router.tsx` — two edits:

- Add your key to the `RouteKey` union and (if your module is new) to the
  `ModuleId` union + `ENABLED_MODULES` set.
- Add a `RouteDef` to `ROUTES` (order = sidebar reading order) with
  `labelKey`, the `sectionKey` of its sidebar section and its `icon` (see
  `src/renderer/components/icons`), then add the key to that section's
  `routes` in `SIDEBAR` (for example `selling` or `finance`). A route that exists in `ROUTES` but not in `SIDEBAR`
  is unreachable.

**Verify:** the route renders by navigating to it and confirming the
`data-testid` — the app-shell tests (`tests/app-shell.test.tsx`) assert
sidebar presence from `SIDEBAR`, so add/update one case there too.

## Step 6 — i18n keys (id + en)

**Files:** `src/renderer/i18n/id.json` + `src/renderer/i18n/en.json`

Every user-visible string your page renders must come from `t(...)` with a
key present in BOTH files — the `tests/i18n.test.tsx` sweep asserts the two
files have identical key sets. Group keys under your module prefix
(`masters.code`, `masters.softDelete`, `sales.invoice`, …), mirroring the
existing grouping. Indonesian is the default locale, so `id.json` values
must be genuine Indonesian (read the existing entries as the standard:
"Simpan", "Dasbor", "Data Master"); `en.json` mirrors them one-to-one.
Parameterized strings use `{var}` placeholders (`auth.throttled` with
`{minutes}`).

**Verify:** `npx vitest run tests/i18n.test.tsx` — key parity + value
spot-checks.

## Step 7 — ReportToolbar on the list page

**File:** `src/renderer/components/ReportToolbar.tsx` (read-only) +
your page.

Every list page that renders a `DataTable` also renders the toolbar. On
the page:

```tsx
<ReportToolbar<CustomerRow>
  tableId="customers"          // stable id → export filename
  columns={reportColumns}      // ReportColumn<T>[] built in a useMemo
  data={tableData}             // the SAME rows you passed to DataTable
/>
```

CSV export is pure client-side (PapaParse over the visible rows); PDF
export posts `reports:toPdf` over IPC to main, which renders via
`printToPDF` with a 30s timeout and an HTML fallback. The page passes its
own filtered/current rows, so wire the toolbar AFTER your filter/search
state exists.

**Verify:** `npx vitest run tests/report-toolbar.test.tsx` still green +
a page-level test that renders your list with the toolbar mounted.

## Step 8 — audit() on every mutation

**File:** `src/main/audit/writer.ts` (read-only consumer side) +
`src/main/audit/actions.ts` (only if you need a new verb).

Every create/update/soft-delete (and login/logout/backup event)
goes through `audit({ ... })`:

```ts
audit({
  actorUserId: input.createdByUserId,
  entity: 'customer',          // your entity name — matches the audit_log.entity filter
  entityId: id,
  action: 'create',            // one of the 10 AUDIT_ACTIONS verbs
  after: toCustomerShape(row), // PII-stripped by the writer
})
```

The writer enqueues in memory, Zod-validates, PII-strips (denylist:
password/token/secret/key/hash/cookie/authorization) and flushes on
`setImmediate`. Callers never block on disk. `actions.ts` documents that a
new verb requires lockstep updates in THREE places — the `audit_log` CHECK
constraint in `schema.ts`, the `AUDIT_ACTIONS` tuple, and the
`auditEntrySchema` in `writer.ts`. Adding a verb is rare; reusing an
existing one (`create`/`update`/`delete`) is the norm — masters, sales, and
purchasing all reuse the same three.

**Verify:** a service test asserts an audit row lands for your mutation
(after `flushSync()`), like case (g) in `tests/masters.test.ts`.

## Step 9 — Tests (service + page)

The repo has 488 tests across ~40 files; your module is not done until it
adds coverage at both layers:

- **Service tests** (`tests/<module>.test.ts`, Step 3) — the plan-mandated
  cases plus the house conventions: duplicate-key throws, soft-delete
  hides/`includeDeleted` shows, snake_case→camelCase projection, audit rows
  written, rollback on a multi-statement failure.
- **Renderer page tests** (`.test.tsx`, jsdom) — mirror
  `tests/backup-page.test.tsx` / `tests/settings-page.test.tsx`: render the
  page inside `LocaleProvider` (+ `RouteProvider`/`ToastProvider` when the
  page uses them), stub `window.api`, and assert save → refresh → row
  appears, plus the error paths (`MASTERS_CUSTOMER_CODE_EXISTS` →
  red border + message).

**Verify:** `npm test` green in full (not just your files) and
`npm run lint` clean — Biome enforces the house formatting and the
a11y/JSX rules that bite new pages (see the `role="option"` and
`<button role="row">` lessons in the notepad).

## Step 10 — Update README + this cookbook

Link your module from the README's module map (a parallel track owns the
README itself — coordinate) and, if your module introduced a new pattern,
note it here under the relevant step with its file anchor. Update the
ownership map in `schema.ts` if you did not in Step 1 (it is the
canonical inventory of who owns what, and the next module author reads it
first). Every page in `docs/migrations/` carries a "Last verified" line —
bump it only when you re-ran the checks the page documents.

**Verify:** all links you added resolve — the CI link-checker runs over
`docs/` + the README, and a broken anchor fails the build.
