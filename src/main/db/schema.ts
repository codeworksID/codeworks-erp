/**
 * Drizzle schema for the main-process SQLite database.
 *
 * This file is the **single source of truth** for the database
 * schema. `drizzle-kit generate` (npm run db:generate) reads it and
 * emits the SQL migration under `drizzle/0000_*.sql`; `drizzle-kit
 * migrate` (npm run db:migrate) applies the generated SQL against a
 * real database. Never edit the SQL migration files by hand — change
 * this schema and regenerate.
 *
 * ─── Ownership map ────────────────────────────────────────────────
 *
 * This file is intentionally minimal at the Wave 2 todo-8 boundary.
 * Each subsequent Wave 2 todo APPENDS its own tables here in sequence,
 * without touching tables owned by an earlier todo:
 *
 *   todo  9  → users, sessions, login_attempts, settings  ✅ DONE
 *   todo 10  → audit_log                                    ✅ DONE
 *   todo 11  → currencies, fx_rates (plus decimal.js helpers) ✅ DONE
 *   todo 18  → items, warehouses, stock_levels, stock_movements ✅ DONE
 *   todo 21  → customers, suppliers (master-data CRUD) ✅ DONE
 *   todo 17  → import_mappings (column-mapping UI persistence) ✅ DONE
 *   todo 19  → sales (quotes, orders, invoices, payments)         ✅ DONE
 *   todo 20  → purchasing (POs, vendor bills, payments)            ✅ DONE
 *   todo 22  → accounting (chart of accounts, journal entries)
 *
 * If you add a table that already lives in a later todo above, you
 * will create a merge conflict for that worker. Don't.
 *
 * ─── Base table: app_meta ─────────────────────────────────────────
 *
 * `app_meta` is a tiny key/value table that no later todo claims.
 * It exists in todo 8 because:
 *   (a) drizzle-kit needs at least one `sqliteTable` export to emit
 *       a non-empty migration, and
 *   (b) the application needs a place to record framework-level
 *       metadata (schema version, last-migration-applied timestamps,
 *       first-run flags) without colliding with the user-facing
 *       `settings` table from todo 9.
 *
 * It is NOT a substitute for `settings` — todo 9 owns `settings`
 * (key/value with `updated_by_user_id` audit). `app_meta` is for
 * the schema itself, not for user preferences.
 */
import { sql } from 'drizzle-orm'
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

/** SQLite `strftime('%s','now')` — unix epoch seconds, used as a column default. */
const NOW_EPOCH = sql`(strftime('%s','now'))`

/**
 * app_meta — framework-level key/value metadata.
 *
 * Used for: schema version stamp, last-applied migration pointer,
 * first-run / setup-completed flags, and any other data that the
 * schema layer needs but is not user-editable.
 *
 * User preferences belong in `settings` (todo 9), not here.
 */
export const appMeta = sqliteTable('app_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})

// ── todo 9: users, sessions, login_attempts, settings ─────────────

/**
 * users — the credential + role store.
 *
 * `password_hash` is an argon2id encoded hash (never plaintext, never
 * scrypt/bcrypt). `deleted_at` is a soft-delete tombstone: a non-null
 * value means the account is retired and must not authenticate.
 */
export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull().default('user'),
    // Phase-1 (0011): optional human-readable name + active toggle. An
    // inactive user (is_active = 0) is kept for audit history.
    displayName: text('display_name'),
    isActive: integer('is_active').notNull().default(1),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
    deletedAt: integer('deleted_at'),
  },
  (table) => [check('users_role_check', sql`${table.role} IN ('admin', 'user')`)]
)

/**
 * sessions — one row per issued auth token.
 *
 * `token_hash` stores `sha256(token)` (never the raw token). `expires_at`
 * is a unix-epoch-seconds deadline; `revoked_at` non-null means the
 * session has been explicitly logged out.
 */
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    tokenHash: text('token_hash').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    revokedAt: integer('revoked_at'),
    /** The company this session works in (home table `companies`). */
    companyId: integer('company_id').notNull().default(1),
  },
  (table) => [check('sessions_expires_check', sql`${table.expiresAt} > ${table.createdAt}`)]
)

/**
 * companies / company_users: the companies of this install and who may
 * work in each. Both are read and written in the home file only
 * (`src/main/db/company-pool.ts`); the copies in company files stay empty.
 */
export const companies = sqliteTable('companies', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: integer('created_at').notNull(),
  createdByUserId: text('created_by_user_id').references(() => users.id),
})

export const companyUsers = sqliteTable(
  'company_users',
  {
    companyId: integer('company_id')
      .notNull()
      .references(() => companies.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    role: text('role').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.companyId, table.userId] }),
    index('company_users_user_idx').on(table.userId),
    check('company_users_role_check', sql`${table.role} IN ('admin', 'user')`),
  ]
)

/**
 * login_attempts — per-username throttle ledger.
 *
 * `success` is 0/1. `attempted_at` is unix-epoch-seconds. No IP column:
 * this is a single-machine desktop app, so the username is the throttle
 * key. The throttle module derives lockout from these rows.
 */
export const loginAttempts = sqliteTable('login_attempts', {
  id: text('id').primaryKey(),
  username: text('username').notNull(),
  success: integer('success').notNull(),
  attemptedAt: integer('attempted_at').notNull(),
})

/**
 * settings — user-editable key/value preferences.
 *
 * Distinct from `app_meta` (framework metadata, not user-facing).
 * `updated_by_user_id` records which user last changed a setting.
 */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value'),
  updatedAt: integer('updated_at').notNull(),
  updatedByUserId: text('updated_by_user_id').references(() => users.id),
})

// ── todo 10: audit_log ──────────────────────────────────────────────
//
// `audit_log` is the append-only tamper-evident record of every
// security- and audit-relevant state change in the application. Rows
// are written by `src/main/audit/writer.ts` through a queue so the
// calling IPC handler never blocks on a disk write.
//
// Shape:
//   - `id`              nanoid (text) — never reused; the row is
//                       append-only and there is no UPDATE path.
//   - `actor_user_id`   nullable FK to `users.id`. NULL means a
//                       boot-time or system action (e.g. nightly
//                       retention prune) with no logged-in user.
//   - `entity`          the business entity the row describes
//                       ('users', 'sales_orders', 'settings', etc.).
//   - `entity_id`       the per-entity id (a nanoid, a uuid, an
//                       integer — whatever the entity uses).
//   - `action`          one of the 13 verbs below, enforced by CHECK.
//                       `'restore'` is entity-level restoration
//                       (e.g. undoing a soft-delete); `'restore_db'`
//                       is a database restore from a backup file.
//                       The plan listed the second one ambiguously as
//                       `'restore'` a second time; using distinct
//                       names keeps the audit trail unambiguous.
//   - `before_json`     the entity row BEFORE the change, JSON-encoded.
//                       NULL on `create` (nothing existed) and on
//                       `login`/`logout` (no entity row mutated).
//   - `after_json`      the entity row AFTER the change, JSON-encoded.
//                       NULL on `delete` (nothing remains) and on
//                       `login`/`logout`.
//   - `ts_utc`          unix-epoch-seconds timestamp of the event.
//                       Indexed so the retention prune + any future
//                       "audit log viewer" Wave 4 todo can scan by
//                       recency without a full table scan.
//
// PII: the writer is responsible for stripping denylisted keys
// (`password`, `token`, `secret`, `key`, `hash`, `cookie`,
// `authorization`) from `before_json` / `after_json` BEFORE the row
// is serialized. The CHECK constraint on `action` is a defence-in-
// depth backstop against a future caller bypassing the writer's enum.
export const auditLog = sqliteTable(
  'audit_log',
  {
    id: text('id').primaryKey(),
    actorUserId: text('actor_user_id').references(() => users.id),
    entity: text('entity').notNull(),
    entityId: text('entity_id').notNull(),
    action: text('action').notNull(),
    beforeJson: text('before_json'),
    afterJson: text('after_json'),
    tsUtc: integer('ts_utc').notNull(),
    // Tamper-evidence hash chain (the audit writer fills these). The
    // migration that adds them also installs BEFORE UPDATE / BEFORE
    // DELETE triggers that RAISE(ABORT) - the table is append-only at
    // the SQL layer, not just by convention.
    prevHash: text('prev_hash'),
    rowHash: text('row_hash'),
  },
  (table) => [
    check(
      'audit_log_action_check',
      sql`${table.action} IN ('create','update','save','post','void','delete','restore','login','logout','license_activate','license_deactivate','backup','restore_db')`
    ),
    index('audit_log_ts_utc_idx').on(table.tsUtc),
    index('audit_log_entity_entity_id_ts_utc_idx').on(table.entity, table.entityId, table.tsUtc),
  ]
)

// ── todo 11: currencies, fx_rates ──────────────────────────────────
//
// `currencies` is the ISO-4217-style currency dictionary. `code` is
// the 3-letter primary key ('USD', 'IDR', …). Only USD + IDR are
// seeded in V1 (`src/main/db/seed.ts`); further currencies arrive
// with later business todos.
//
// `fx_rates` is the exchange-rate snapshot ledger. SEMANTICS (locked,
// consumed by Wave-3 sales/purchasing/accounting todos 19/20/22):
//
//   `rate` = "how many quote_currency per 1 base_currency".
//
//   e.g. a row (base USD → quote IDR, rate '15800') means
//   1 USD = 15800 IDR. `convertAmount` in `src/main/fx/rates.ts`
//   multiplies the base-currency amount by `rate`.
//
// `rate` is TEXT, not REAL/FLOAT — rates are decimal-precise values
// (e.g. '0.0000632911') that a binary float would silently corrupt.
// decimal.js owns all arithmetic. `as_of_utc` is unix-epoch-seconds.
// The UNIQUE(base, quote, as_of_utc) constraint makes a refresh
// idempotent per timestamp bucket; `source` records 'stub' (V1 manual
// refresh) or a future provider name. NO rows are seeded for fx_rates
// — an empty ledger is correct until an admin triggers a refresh.
export const currencies = sqliteTable('currencies', {
  code: text('code').primaryKey(),
  name: text('name').notNull(),
  symbol: text('symbol').notNull(),
  decimalPlaces: integer('decimal_places').notNull().default(2),
  isActive: integer('is_active').notNull().default(1),
})

/**
 * Named tax codes (plan global-ready, D5). The country preset seeds them;
 * document lines reference a code and headers say whether prices include tax.
 */
export const taxCodes = sqliteTable(
  'tax_codes',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    rate: text('rate').notNull(),
    kind: text('kind').notNull(),
    isWithholding: integer('is_withholding').notNull().default(0),
    outputAccountCode: text('output_account_code'),
    inputAccountCode: text('input_account_code'),
    isActive: integer('is_active').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [check('tax_codes_kind_check', sql`${table.kind} IN ('sales', 'purchase', 'both')`)]
)

export const fxRates = sqliteTable(
  'fx_rates',
  {
    id: text('id').primaryKey(),
    baseCurrency: text('base_currency')
      .notNull()
      .references(() => currencies.code),
    quoteCurrency: text('quote_currency')
      .notNull()
      .references(() => currencies.code),
    rate: text('rate').notNull(),
    asOfUtc: integer('as_of_utc').notNull(),
    source: text('source'),
  },
  (table) => [
    unique('fx_rates_base_quote_as_of_unique').on(
      table.baseCurrency,
      table.quoteCurrency,
      table.asOfUtc
    ),
  ]
)

// ── todo 18: inventory (items, warehouses, stock_levels, stock_movements) ──
//
// Inventory stores BOTH the master data (items, warehouses) and the
// per-warehouse per-item on-hand snapshot (`stock_levels`) plus the
// append-only movement ledger (`stock_movements`). The service layer
// in `src/main/inventory/service.ts` owns the math — these tables
// hold TEXT for every monetary/qty column so decimal.js arithmetic
// can flow through without float precision loss.
//
// Column naming: the SHARED IPC contract (`src/shared/ipc.ts`) projects
// these to camelCase JSON (`defaultCost`, `isActive`); the DB stays
// snake_case (`default_cost`, `is_active`). The service layer maps
// one to the other.
//
// V1 single-warehouse: the schema permits many warehouses, but the
// service layer (`ensureDefaultWarehouse`) creates exactly one
// default warehouse (`code = 'MAIN'`) on first use and the renderer
// hides the warehouse picker. V2 will surface the picker.
//
// `created_by_user_id` and `created_at`/`updated_at`/`deleted_at` are
// the standard audit-shape columns. `default_cost` is the per-item
// default unit cost used when a stock-in movement arrives without an
// explicit `unit_cost`; the service falls back to it during
// `receiveStock` when the caller omits `unitCost`.

/**
 * `items` — inventory master records. Soft-deletable via `deleted_at`.
 * `sku` is the operator-visible unique identifier; `id` is the
 * nanoid-style internal primary key used by FKs in `stock_levels` /
 * `stock_movements`. `default_cost` is TEXT (decimal.js owns the math).
 */
export const items = sqliteTable(
  'items',
  {
    id: text('id').primaryKey(),
    sku: text('sku').notNull(),
    name: text('name').notNull(),
    uom: text('uom').notNull().default('pcs'),
    defaultCost: text('default_cost').notNull().default('0'),
    // Phase-1 (0011): default selling price (decimal string) and an
    // optional low-stock threshold (NULL = no alert).
    sellPrice: text('sell_price').notNull().default('0'),
    minQty: text('min_qty'),
    isActive: integer('is_active').notNull().default(1),
    // 0013: Coretax e-Faktur line fields. NULL ⇒ the export defaults:
    // Opt 'A' (barang), Code '000000', Unit mapped from `uom`.
    efakturOpt: text('efaktur_opt'),
    efakturCode: text('efaktur_code'),
    efakturUnit: text('efaktur_unit'),
    // 0014: 'stock' (tracked, moving-average cost) or 'service' (never
    // touches stock: a sale posts revenue only, a bill posts to the
    // expense account below — or 5900 Beban Lain-lain when NULL).
    itemType: text('item_type').notNull().default('stock'),
    // 0017: optional barcode (EAN/UPC or the shop's own) for POS scanning.
    barcode: text('barcode'),
    expenseAccountId: text('expense_account_id').references(() => chartOfAccounts.id),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    index('items_is_active_idx').on(table.isActive),
    // SKU uniqueness ignores soft-deleted rows so a retired SKU can be
    // reused (a restore that would collide is rejected by the trash
    // service instead of shadowing the live row).
    uniqueIndex('items_sku_active_unique').on(table.sku).where(sql`deleted_at IS NULL`),
  ]
)

/**
 * `warehouses` — physical locations holding stock. V1 ships with a
 * single default row (`code = 'MAIN'`, `is_default = 1`) created
 * lazily by `ensureDefaultWarehouse` on first use. The schema
 * supports multiple warehouses for V2; the V1 service only ever
 * references the default row.
 */
export const warehouses = sqliteTable(
  'warehouses',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    isDefault: integer('is_default').notNull().default(0),
  },
  (table) => [index('warehouses_is_default_idx').on(table.isDefault)]
)

/**
 * `stock_levels` — per-warehouse on-hand snapshot + moving-average
 * cost. Composite PK on (item_id, warehouse_id) so each item has at
 * most one row per warehouse. `qty` and `avg_cost` are TEXT (decimal.js
 * arithmetic; never Number). `avg_cost` is the per-unit moving-average
 * cost, updated ONLY on stock-in (see `src/main/inventory/service.ts`
 * for the formula); stock-out leaves `avg_cost` unchanged because
 * FIFO and Average both consume the moving-average for stock-out
 * value reporting.
 */
export const stockLevels = sqliteTable(
  'stock_levels',
  {
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    warehouseId: text('warehouse_id')
      .notNull()
      .references(() => warehouses.id),
    qty: text('qty').notNull().default('0'),
    avgCost: text('avg_cost').notNull().default('0'),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.warehouseId] }),
    index('stock_levels_item_id_idx').on(table.itemId),
    index('stock_levels_warehouse_id_idx').on(table.warehouseId),
  ]
)

/**
 * `stock_movements` — append-only ledger of every stock-in /
 * stock-out event. One row per movement; `qty_in` and `qty_out` are
 * both TEXT (default '0') and exactly one is non-zero per row. The
 * composite primary key is NOT (item, warehouse) because the same
 * (item, warehouse) pair legitimately has many movements over time.
 * `unit_cost` records the per-unit cost applied at stock-in time; for
 * stock-out rows it is the moving-average cost AT the moment of
 * issue, used by sales/purchasing modules to value COGS. `ref_type` /
 * `ref_id` carry the originating document pointer (e.g.
 * `purchase_order:nanoid`); they are nullable for ad-hoc movements.
 */
export const stockMovements = sqliteTable(
  'stock_movements',
  {
    id: text('id').primaryKey(),
    tsUtc: integer('ts_utc').notNull(),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    warehouseId: text('warehouse_id')
      .notNull()
      .references(() => warehouses.id),
    qtyIn: text('qty_in').notNull().default('0'),
    qtyOut: text('qty_out').notNull().default('0'),
    unitCost: text('unit_cost').notNull().default('0'),
    refType: text('ref_type'),
    refId: text('ref_id'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
  },
  (table) => [
    index('stock_movements_item_id_ts_utc_idx').on(table.itemId, table.tsUtc),
    index('stock_movements_warehouse_id_ts_utc_idx').on(table.warehouseId, table.tsUtc),
  ]
)

// ── todo 21: customers, suppliers (master-data CRUD) ─────────────────
//
// Customers + suppliers are shared master-data records — sales (todo 19)
// FKs to `customers` and purchasing (todo 20) FKs to `suppliers`. Both
// tables are owned here and shipped BEFORE the module-specific schemas
// so the FK targets exist when those todos land.
//
// Shape: identical between customers and suppliers on purpose (the
// service layer mirrors the two — no shared base class is possible in
// SQL, but the public TS shape is parallel). `code` is the operator-
// visible unique identifier; `id` is the nanoid-style internal primary
// key used by FKs from sales / purchasing. `tax_id` is UNIQUE per
// table (multiple NULL tax_ids are allowed — SQLite UNIQUE permits
// multiple NULLs; only a non-NULL collision throws `duplicate_tax_id`).
// `default_currency` is a FK to `currencies.code` (todo 11, seeded
// with USD + IDR). `deleted_at` is the soft-delete tombstone; the
// default list view filters `deleted_at IS NULL`.
//
// Audit-shape columns (`created_by_user_id`, `created_at`,
// `updated_at`, `deleted_at`) match the inventory master tables
// from todo 18. No Decimal columns here — no money math at the
// master-data layer. The FKs here are read-only (the customers /
// suppliers modules do not write to `currencies` or `users`).

/**
 * `customers` — master-data records for the customers referenced by
 * Sales (todo 19). Soft-deletable via `deleted_at`. `code` is the
 * operator-visible unique identifier; `id` is the internal nanoid PK
 * used by sales_invoices FKs. `tax_id` is UNIQUE — multiple NULLs are
 * allowed (SQLite semantics) but two non-NULL `tax_id` rows throw
 * `duplicate_tax_id` at the service layer. `default_currency` is a FK
 * to `currencies.code` (seeded USD + IDR).
 */
export const customers = sqliteTable(
  'customers',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    email: text('email'),
    phone: text('phone'),
    address: text('address'),
    defaultCurrency: text('default_currency')
      .notNull()
      .default('IDR')
      .references(() => currencies.code),
    taxId: text('tax_id').unique(),
    // Phase-1 (0011): payment terms in days (NULL => 30).
    paymentTermsDays: integer('payment_terms_days'),
    // 0013: Coretax buyer identity. `tax_id_type` 'tin' | 'nik' |
    // 'passport' | 'other' (NULL ⇒ 'tin' when tax_id is set);
    // `tax_country` DJP country code (NULL ⇒ 'IDN'); `nitku` a registered
    // 22-digit branch NITKU; `ppn_collector` 'government' | 'other'
    // (TrxCode 02 / 03). Validated in the masters service.
    taxIdType: text('tax_id_type'),
    taxCountry: text('tax_country'),
    nitku: text('nitku'),
    ppnCollector: text('ppn_collector'),
    // 0022: the price list and salesperson used on new invoices.
    // Soft FKs so the migration stays a plain ADD COLUMN.
    priceListId: text('price_list_id'),
    salespersonId: text('salesperson_id'),
    deletedAt: integer('deleted_at'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    index('customers_default_currency_idx').on(table.defaultCurrency),
    // Code uniqueness ignores soft-deleted rows (see items_sku_active_unique).
    uniqueIndex('customers_code_active_unique').on(table.code).where(sql`deleted_at IS NULL`),
  ]
)

/**
 * `suppliers` — master-data records for the suppliers referenced by
 * Purchasing (todo 20). Mirrors `customers` shape (same columns, same
 * uniqueness semantics, same audit columns). Plan: "same shape as
 * customers".
 */
export const suppliers = sqliteTable(
  'suppliers',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    email: text('email'),
    phone: text('phone'),
    address: text('address'),
    defaultCurrency: text('default_currency')
      .notNull()
      .default('IDR')
      .references(() => currencies.code),
    taxId: text('tax_id').unique(),
    // Phase-1 (0011): payment terms in days (NULL => 30).
    paymentTermsDays: integer('payment_terms_days'),
    deletedAt: integer('deleted_at'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    index('suppliers_default_currency_idx').on(table.defaultCurrency),
    // Code uniqueness ignores soft-deleted rows (see items_sku_active_unique).
    uniqueIndex('suppliers_code_active_unique').on(table.code).where(sql`deleted_at IS NULL`),
  ]
)

// ── todo 19: sales (quotes, sales_orders, sales_invoices, sales_invoice_lines, payments_received) ──
//
// Sales module (plan todo 19) — the customer-facing revenue document
// chain: `sales_quotes` → `sales_orders` → `sales_invoices` →
// `payments_received`. Each entity FKs to `customers.id` (todo 21);
// `sales_invoices.sales_order_id` is nullable so an invoice can be
// raised standalone (no SO in V1's quick-sale path). The per-row
// currency + FX-snapshot pattern is the contract consumed by todo 20
// (purchasing) and todo 22 (accounting journal):
//
//   `currency_code`         — the customer/quote/order/invoice
//                             currency (FK to `currencies.code`,
//                             seeded USD + IDR).
//   `fx_rate_locked_at`     — unix-epoch-seconds moment the FX rate
//                             was snapshotted at line creation.
//                             NULL means "no FX lock" (single-currency
//                             invoice).
//   `fx_rate_locked`        — (sales_invoices + sales_invoice_lines)
//                             the actual snapshot RATE (quote per 1
//                             base) stored alongside the timestamp.
//                             Defaults to '1' so a single-currency
//                             invoice needs no rate lock. Per-line too
//                             so each line can lock its own rate at
//                             the moment of pricing.
//
// All subtotal/total/line_total columns are TEXT (decimal.js owns the
// math). Status fields are guarded by CHECK constraints at the SQL
// layer so a future caller cannot insert a typo'd state. Audit cols
// (`created_by_user_id`, `created_at`/`updated_at`/`deleted_at`)
// match the established shape.
//
// `sales_invoices` issues stock on POST — the postInvoice() call
// wraps `issueStock()` per line inside a single db.transaction so the
// whole post rolls back on insufficient_stock. `voidInvoice()` mirrors
// it with receiveStock to restock.
//
// `payments_received.applied_to_invoice_id` is a soft FK to
// `sales_invoices.id` — the service layer validates it. `method` /
// `reference` are free-form strings (cash, bank-transfer ref, etc.).
//
// INDEXES: foreign keys on customer_id / sales_order_id / item_id get
// implicit indexes via the PK; `sales_invoices.due_at_utc` is indexed
// for the AR-aging scan (todo 19 acceptance criterion).

/**
 * `sales_quotes` — pre-sales quotation sent to a customer. Status
 * transitions: draft → sent → accepted | rejected | invoiced. The
 * 'invoiced' terminal state is set when an invoice is raised from the
 * quote (out of scope for V1 — V1 raises invoices from SOs or
 * standalone, not from quotes — but the CHECK keeps the door open).
 * `subtotal` / `total` are TEXT decimals; `issued_at_utc` is set when
 * the quote is sent (NULL while in draft).
 */
export const salesQuotes = sqliteTable(
  'sales_quotes',
  {
    id: text('id').primaryKey(),
    pricesIncludeTax: integer('prices_include_tax').notNull().default(0),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLockedAt: integer('fx_rate_locked_at'),
    subtotal: text('subtotal').notNull().default('0'),
    taxAmount: text('tax_amount').notNull().default('0'),
    total: text('total').notNull().default('0'),
    status: text('status').notNull().default('draft'),
    issuedAtUtc: integer('issued_at_utc'),
    documentNumber: text('document_number'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
    /** Set when soft-deleted from the recycle bin. Restored by clearing. */
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check(
      'sales_quotes_status_check',
      sql`${table.status} IN ('draft','sent','accepted','rejected','invoiced')`
    ),
    index('sales_quotes_customer_id_idx').on(table.customerId),
    index('sales_quotes_status_idx').on(table.status),
    index('sales_quotes_deleted_at_idx').on(table.deletedAt),
    uniqueIndex('sales_quotes_document_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
  ]
)

/**
 * `sales_orders` — confirmed order (post-quote, or directly created).
 * Status transitions: draft → confirmed → invoiced | cancelled. Same
 * column shape as `sales_quotes` except for the wider status enum.
 */
export const salesOrders = sqliteTable(
  'sales_orders',
  {
    id: text('id').primaryKey(),
    pricesIncludeTax: integer('prices_include_tax').notNull().default(0),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLockedAt: integer('fx_rate_locked_at'),
    subtotal: text('subtotal').notNull().default('0'),
    taxAmount: text('tax_amount').notNull().default('0'),
    total: text('total').notNull().default('0'),
    status: text('status').notNull().default('draft'),
    issuedAtUtc: integer('issued_at_utc'),
    documentNumber: text('document_number'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
    /** Set when soft-deleted from the recycle bin. Restored by clearing. */
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check(
      'sales_orders_status_check',
      sql`${table.status} IN ('draft','confirmed','invoiced','cancelled')`
    ),
    index('sales_orders_customer_id_idx').on(table.customerId),
    index('sales_orders_status_idx').on(table.status),
    index('sales_orders_deleted_at_idx').on(table.deletedAt),
    uniqueIndex('sales_orders_document_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
  ]
)

/**
 * `sales_invoices` — the money document. Status: draft → posted → paid
 * | void. `posted_at_utc` is set by `postInvoice()` (the moment stock
 * is issued); `due_at_utc` is the payment deadline (relative to posted
 * or invoice date — caller-provided in V1). `sales_order_id` is
 * nullable for standalone invoices. `fx_rate_locked` is the snapshot
 * RATE itself (default '1' for single-currency invoices), paired with
 * `fx_rate_locked_at` (the timestamp). `deleted_at` is the
 * soft-delete tombstone (used by hard-void path; status='void' is the
 * normal reversible path).
 */
export const salesInvoices = sqliteTable(
  'sales_invoices',
  {
    id: text('id').primaryKey(),
    pricesIncludeTax: integer('prices_include_tax').notNull().default(0),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    salesOrderId: text('sales_order_id').references(() => salesOrders.id),
    // Soft FK to sales_quotes.id (quote -> invoice linkage). Declared
    // without REFERENCES so the migration stays a plain ADD COLUMN.
    salesQuoteId: text('sales_quote_id'),
    // 0022: invoice of a surat jalan (stock already left on delivery);
    // salesperson earning commission. Soft FKs.
    deliveryOrderId: text('delivery_order_id'),
    salespersonId: text('salesperson_id'),
    documentNumber: text('document_number'),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLockedAt: integer('fx_rate_locked_at'),
    fxRateLocked: text('fx_rate_locked').notNull().default('1'),
    subtotal: text('subtotal').notNull().default('0'),
    taxAmount: text('tax_amount').notNull().default('0'),
    total: text('total').notNull().default('0'),
    status: text('status').notNull().default('draft'),
    // Phase-1 (0011): document date (tanggal faktur/tagihan). Backfilled
    // to coalesce(posted_at_utc, created_at).
    issuedAtUtc: integer('issued_at_utc'),
    postedAtUtc: integer('posted_at_utc'),
    dueAtUtc: integer('due_at_utc'),
    voidedAtUtc: integer('voided_at_utc'),
    deletedAt: integer('deleted_at'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check('sales_invoices_status_check', sql`${table.status} IN ('draft','posted','paid','void')`),
    index('sales_invoices_customer_id_idx').on(table.customerId),
    index('sales_invoices_sales_order_id_idx').on(table.salesOrderId),
    index('sales_invoices_status_idx').on(table.status),
    index('sales_invoices_due_at_utc_idx').on(table.dueAtUtc),
    uniqueIndex('sales_invoices_document_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
  ]
)

/**
 * `sales_invoice_lines` — per-line breakdown of an invoice. `qty` and
 * `unit_price` are TEXT; `line_total = qty × unit_price × (1 +
 * tax_rate/100)` (the service computes the canonical 4-dp form).
 * `tax_rate` is a percentage string ('0', '10', '11', etc.) default
 * '0' for tax-exempt lines. `currency_code` + `fx_rate_locked_at` are
 * snapshotted at line creation alongside the invoice-level rate.
 */
export const salesInvoiceLines = sqliteTable(
  'sales_invoice_lines',
  {
    id: text('id').primaryKey(),
    taxCodeId: text('tax_code_id').references(() => taxCodes.id),
    salesInvoiceId: text('sales_invoice_id')
      .notNull()
      .references(() => salesInvoices.id),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    qty: text('qty').notNull(),
    unitPrice: text('unit_price').notNull(),
    lineTotal: text('line_total').notNull(),
    taxRate: text('tax_rate').notNull().default('0'),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLockedAt: integer('fx_rate_locked_at'),
  },
  (table) => [
    index('sales_invoice_lines_sales_invoice_id_idx').on(table.salesInvoiceId),
    index('sales_invoice_lines_item_id_idx').on(table.itemId),
  ]
)

/**
 * `payments_received` — money in against a customer's invoice.
 * `amount` is TEXT (decimal-precise); `applied_to_invoice_id` is the
 * FK to the invoice being settled. `method` ('cash' | 'bank' |
 * 'card' | ...) and `reference` (transfer ref #, cheque #, etc.) are
 * free-form text. Multiple payments against one invoice are allowed
 * (partial payments); when Σpayments ≥ invoice.total the invoice
 * status flips to 'paid' (handled by the service layer).
 */
export const paymentsReceived = sqliteTable(
  'payments_received',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    amount: text('amount').notNull(),
    // Base-currency value of `amount` at the document's locked rate,
    // exactly as posted to the GL. NULL on legacy (pre-GL) rows.
    amountBase: text('amount_base'),
    appliedToInvoiceId: text('applied_to_invoice_id')
      .notNull()
      .references(() => salesInvoices.id),
    paidAtUtc: integer('paid_at_utc').notNull(),
    method: text('method'),
    reference: text('reference'),
    // Phase-1 (0011): GL cash account ('1100' cash / '1110' bank). NULL
    // on legacy rows => derived from `method`.
    cashAccountCode: text('cash_account_code'),
    voidedAtUtc: integer('voided_at_utc'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    index('payments_received_customer_id_idx').on(table.customerId),
    index('payments_received_applied_to_invoice_id_idx').on(table.appliedToInvoiceId),
    index('payments_received_paid_at_utc_idx').on(table.paidAtUtc),
  ]
)

// ── todo 17: import_mappings (column-mapping UI persistence) ────────────
//
// `import_mappings` stores user-saved column-rename maps so the
// MappingDialog can pre-fill the next import with the previous
// column choices. The pipeline (todo 16) is entity-agnostic; the UI
// (todo 17) is entity-specific (different target fields per entity:
// customer, supplier, item). The mapping is a JSON object
// `{ sourceColumn: targetKey }` stored as `mapping_json` text.
//
//   - `id`                nanoid (text) — internal PK.
//   - `name`              operator-visible label, unique per (name) so
//                         `saveMapping({ name, ... })` upserts by name.
//                         Lets the user re-save a mapping under the
//                         same friendly name without inventing new ids.
//   - `entity`            the business entity the mapping is for
//                         ('customer' | 'supplier' | 'item'). The
//                         renderer filters `listMappings(entity)` so
//                         a customer mapping doesn't surface on the
//                         supplier import dialog.
//   - `file_format`       which import format the mapping was built
//                         against ('xlsx' | 'csv' | 'json') — keeps a
//                         future per-format picker honest about the
//                         exact header layout it remembers.
//   - `mapping_json`      JSON-stringified `Record<sourceColumn,
//                         targetKey>` — the input the pipeline.ts
//                         `mapping` argument consumes verbatim.
//   - `created_by_user_id`nullable FK → `users.id`. NULL means a
//                         pre-auth/system save (V1 only — the renderer
//                         currently passes `null` for `createdByUserId`
//                         because AuthContext lands in todo 25).
//   - `created_at`        unix-epoch-seconds.
//
// Index on (entity, name) for the `listMappings(entity)` lookup and
// the upsert-by-name SQL path. `created_at` is indexed for a future
// "most-recently-saved mapping first" sort (the renderer currently
// sorts by name ASC for determinism).
export const importMappings = sqliteTable(
  'import_mappings',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    entity: text('entity').notNull(),
    fileFormat: text('file_format').notNull(),
    mappingJson: text('mapping_json').notNull(),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    unique('import_mappings_name_unique').on(table.name),
    index('import_mappings_entity_idx').on(table.entity),
    index('import_mappings_created_at_idx').on(table.createdAt),
  ]
)

// ── todo 22: accounting (chart_of_accounts, journal_entries, journal_entry_lines) ──
//
// The accounting module is the GENERAL-LEDGER backbone. Every other
// module that records money (sales, purchasing, inventory, payments) is
// expected to mirror its economic events here — but Wave 3 ships the
// ledger WITHOUT touching sales/purchasing internals (see the
// `// JOURNAL:` markers in their services + the accounting
// `postSalesInvoiceJournal` / `postVendorBillJournal` integration
// helpers). The brief's accounting tests gate correctness; a later wave
// can opt-in to the journal hook when the renderer/tooling wants the
// running balance view.
//
// KEystone invariant: for each `journal_entry`, the sum of `debit`
// across all `journal_entry_lines` MUST equal the sum of `credit` PER
// currency. Enforced at the service layer
// (`src/main/accounting/service.ts#postJournalEntry`) — NOT at the
// SQL layer (SQLite has no SUM() CHECK). The invariant is the keystone
// of accounting correctness; a violation throws `unbalanced_journal`
// BEFORE any insert runs and rolls back the whole entry.
//
// Column notes:
//   chart_of_accounts.type  CHECK in
//     ('asset','liability','equity','revenue','expense').
//   chart_of_accounts.parent_id self-FK for hierarchical charts
//     (sub-account rollups); nullable top-level rows.
//   chart_of_accounts.is_active 0/1 soft-delete toggle.
//   journal_entries.ref_type / ref_id point at the originating document
//     ('sales_invoice:nanoid', 'vendor_bill:nanoid', or free-form
//     'manual:nanoid' for ad-hoc entries).
//   journal_entries.deleted_at is the soft-delete tombstone; the
//     default list + the aging views filter `deleted_at IS NULL`.
//   journal_entry_lines.fx_rate_locked is the per-line FX rate snapshot
//     (default '1' for single-currency entries). The accounting
//     invariant is computed PER currency so a multi-currency entry is
//     balanced iff EACH currency's Σdebit === Σcredit.
//
// INDEXES:
//   journal_entries.ts_utc_idx   for the ledger view sort
//                                (newest-first) + the aging cutoff scan.
//   journal_entry_lines.journal_entry_id_idx  for the per-entry lines fetch.
//   journal_entry_lines.account_id_idx  for the balance rollup scan.
//   journal_entry_lines.ref_type_ref_id_idx  for the AR/AP aging join
//                                (ref_type/ref_id → sales_invoice / vendor_bill).

/**
 * `chart_of_accounts` — the GL account dictionary. `code` is the
 * operator-visible unique identifier (matches the SAK / GAAP /
 * custom-chart convention); `id` is the nanoid-style internal PK
 * used by journal_line FKs. `type` is the 5-value CHECK enum (a
 * fixed Indonesian SAK starter set is seeded by
 * `seedChartOfAccounts`; the admin can rename/restyle at will).
 * `parent_id` is a self-FK for hierarchical sub-account rollups
 * (a 1100 Cash account can roll up to a 1000 Current Assets
 * parent — nullable for top-level rows).
 */
export const chartOfAccounts = sqliteTable(
  'chart_of_accounts',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    parentId: text('parent_id'),
    isActive: integer('is_active').notNull().default(1),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check(
      'chart_of_accounts_type_check',
      sql`${table.type} IN ('asset','liability','equity','revenue','expense')`
    ),
    index('chart_of_accounts_parent_id_idx').on(table.parentId),
    index('chart_of_accounts_is_active_idx').on(table.isActive),
  ]
)

/**
 * `journal_entries` — one row per GL entry. Header only — the lines
 * live in `journal_entry_lines`. `ref_type` / `ref_id` link the
 * entry to the originating document (sales invoice, vendor bill, or
 * a free-form 'manual' marker). `posted_by_user_id` is the user who
 * posted (NULL means system / pre-auth). `deleted_at` is the soft-
 * delete tombstone; the public read paths filter it.
 */
export const journalEntries = sqliteTable(
  'journal_entries',
  {
    id: text('id').primaryKey(),
    tsUtc: integer('ts_utc').notNull(),
    memo: text('memo').notNull(),
    refType: text('ref_type'),
    refId: text('ref_id'),
    postedByUserId: text('posted_by_user_id').references(() => users.id),
    deletedAt: integer('deleted_at'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    index('journal_entries_ts_utc_idx').on(table.tsUtc),
    index('journal_entries_ref_type_ref_id_idx').on(table.refType, table.refId),
    index('journal_entries_deleted_at_idx').on(table.deletedAt),
  ]
)

/**
 * `journal_entry_lines` — per-account split of a journal entry. Each
 * line is exactly one of {debit, credit} > 0 (enforced at the service
 * layer via the `line_must_be_single_sided` guard). The Σdebit ===
 * Σcredit invariant per currency is enforced at insert time by the
 * service. `currency_code` is the line's currency (FK → currencies.code);
 * `fx_rate_locked` is the per-line FX rate snapshot (default '1' for
 * single-currency entries; mirrors the sales/purchasing line-level
 * FX lock pattern).
 */
export const journalEntryLines = sqliteTable(
  'journal_entry_lines',
  {
    id: text('id').primaryKey(),
    journalEntryId: text('journal_entry_id')
      .notNull()
      .references(() => journalEntries.id),
    accountId: text('account_id')
      .notNull()
      .references(() => chartOfAccounts.id),
    debit: text('debit').notNull().default('0'),
    credit: text('credit').notNull().default('0'),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLocked: text('fx_rate_locked').notNull().default('1'),
    // Original document currency + amount (whichever side is non-zero)
    // before conversion into `currency_code`. NULL when the line was
    // entered directly in its own currency.
    originalCurrencyCode: text('original_currency_code'),
    originalAmount: text('original_amount'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    index('journal_entry_lines_journal_entry_id_idx').on(table.journalEntryId),
    index('journal_entry_lines_account_id_idx').on(table.accountId),
  ]
)

// ── todo 20: purchasing (purchase_orders, vendor_bills, vendor_bill_lines, payments_made) ──
//
// Purchasing module (plan todo 20) — the supplier-facing spend document
// chain: `purchase_orders` → `vendor_bills` → `payments_made`. Each
// entity FKs to `suppliers.id` (todo 21); `vendor_bills.purchase_order_id`
// is nullable so a bill can be raised standalone (no PO in V1's
// quick-entry path). The per-row currency + FX-snapshot pattern mirrors
// sales (todo 19) — see the sales section header for the full contract:
//
//   `currency_code`         — the PO/bill currency (FK to
//                             `currencies.code`, seeded USD + IDR).
//   `fx_rate_locked_at`     — unix-epoch-seconds moment the FX rate
//                             was snapshotted. NULL means "no FX lock".
//   `fx_rate_locked`        — (vendor_bills only) the actual snapshot
//                             RATE (quote per 1 base) stored alongside
//                             the timestamp. Defaults to '1'.
//
// All subtotal/tax_amount/total/line_total/unit_cost/qty/amount columns
// are TEXT (decimal.js owns the math). Status fields are guarded by
// CHECK constraints. Audit cols (`created_by_user_id`,
// `created_at`/`updated_at`/`deleted_at`) match the established shape.
//
// `vendor_bills` RECEIVES stock on POST — the postVendorBill() call
// wraps `receiveStock()` per line inside ONE db.transaction so the
// whole post rolls back on any error (e.g. a soft-deleted item).
// `voidVendorBill()` mirrors it with `issueStock()` to reverse.
//
// `payments_made.applied_to_bill_id` is a soft FK to
// `vendor_bills.id` — the service layer validates it. `method` /
// `reference` are free-form strings.
//
// INDEXES: `vendor_bills.due_at_utc` is indexed for the AP-aging scan
// (todo 20 acceptance criterion).

/**
 * `purchase_orders` — supplier order (draft → sent → confirmed →
 * billed | cancelled). Mirrors `sales_orders`. `subtotal` / `total`
 * are TEXT decimals; `issued_at_utc` is set when the PO is sent.
 */
export const purchaseOrders = sqliteTable(
  'purchase_orders',
  {
    id: text('id').primaryKey(),
    pricesIncludeTax: integer('prices_include_tax').notNull().default(0),
    supplierId: text('supplier_id')
      .notNull()
      .references(() => suppliers.id),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLockedAt: integer('fx_rate_locked_at'),
    subtotal: text('subtotal').notNull().default('0'),
    taxAmount: text('tax_amount').notNull().default('0'),
    total: text('total').notNull().default('0'),
    status: text('status').notNull().default('draft'),
    issuedAtUtc: integer('issued_at_utc'),
    documentNumber: text('document_number'),
    // Soft-delete tombstone (POs used to be hard-deleted; the trash
    // service can now restore them).
    deletedAt: integer('deleted_at'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check(
      'purchase_orders_status_check',
      sql`${table.status} IN ('draft','sent','confirmed','billed','cancelled')`
    ),
    index('purchase_orders_supplier_id_idx').on(table.supplierId),
    index('purchase_orders_status_idx').on(table.status),
    uniqueIndex('purchase_orders_document_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
  ]
)

/**
 * `vendor_bills` — the money document (payable). Status: draft → posted
 * → paid | void. `posted_at_utc` is set by `postVendorBill()` (the
 * moment stock is received); `due_at_utc` is the payment deadline.
 * `purchase_order_id` is nullable for standalone bills. `fx_rate_locked`
 * is the snapshot RATE itself (default '1'). `deleted_at` is the
 * soft-delete tombstone (mirrors `sales_invoices`).
 */
export const vendorBills = sqliteTable(
  'vendor_bills',
  {
    id: text('id').primaryKey(),
    pricesIncludeTax: integer('prices_include_tax').notNull().default(0),
    supplierId: text('supplier_id')
      .notNull()
      .references(() => suppliers.id),
    purchaseOrderId: text('purchase_order_id').references(() => purchaseOrders.id),
    // 0022: bill of a goods receipt (stock already received). Soft FK.
    goodsReceiptId: text('goods_receipt_id'),
    documentNumber: text('document_number'),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLockedAt: integer('fx_rate_locked_at'),
    fxRateLocked: text('fx_rate_locked').notNull().default('1'),
    subtotal: text('subtotal').notNull().default('0'),
    taxAmount: text('tax_amount').notNull().default('0'),
    total: text('total').notNull().default('0'),
    status: text('status').notNull().default('draft'),
    // Phase-1 (0011): document date (tanggal faktur/tagihan). Backfilled
    // to coalesce(posted_at_utc, created_at).
    issuedAtUtc: integer('issued_at_utc'),
    postedAtUtc: integer('posted_at_utc'),
    dueAtUtc: integer('due_at_utc'),
    voidedAtUtc: integer('voided_at_utc'),
    deletedAt: integer('deleted_at'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check('vendor_bills_status_check', sql`${table.status} IN ('draft','posted','paid','void')`),
    index('vendor_bills_supplier_id_idx').on(table.supplierId),
    index('vendor_bills_purchase_order_id_idx').on(table.purchaseOrderId),
    index('vendor_bills_status_idx').on(table.status),
    index('vendor_bills_due_at_utc_idx').on(table.dueAtUtc),
    uniqueIndex('vendor_bills_document_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
  ]
)

/**
 * `vendor_bill_lines` — per-line breakdown of a bill. `qty` and
 * `unit_cost` are TEXT; `line_total = qty × unit_cost × (1 +
 * tax_rate/100)`. `tax_rate` is a percentage string default '0'.
 * `currency_code` + `fx_rate_locked_at` are snapshotted at line
 * creation alongside the bill-level rate.
 */
export const vendorBillLines = sqliteTable(
  'vendor_bill_lines',
  {
    id: text('id').primaryKey(),
    taxCodeId: text('tax_code_id').references(() => taxCodes.id),
    vendorBillId: text('vendor_bill_id')
      .notNull()
      .references(() => vendorBills.id),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    qty: text('qty').notNull(),
    unitCost: text('unit_cost').notNull(),
    lineTotal: text('line_total').notNull(),
    taxRate: text('tax_rate').notNull().default('0'),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLockedAt: integer('fx_rate_locked_at'),
  },
  (table) => [
    index('vendor_bill_lines_vendor_bill_id_idx').on(table.vendorBillId),
    index('vendor_bill_lines_item_id_idx').on(table.itemId),
  ]
)

/**
 * `payments_made` — money out against a supplier's bill. `amount` is
 * TEXT (decimal-precise); `applied_to_bill_id` is the FK to the bill
 * being settled. Multiple payments against one bill are allowed
 * (partial payments); when Σpayments ≥ bill.total the bill status
 * flips to 'paid' (service layer).
 */
export const paymentsMade = sqliteTable(
  'payments_made',
  {
    id: text('id').primaryKey(),
    supplierId: text('supplier_id')
      .notNull()
      .references(() => suppliers.id),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    amount: text('amount').notNull(),
    // Base-currency value of `amount` at the document's locked rate,
    // exactly as posted to the GL. NULL on legacy (pre-GL) rows.
    amountBase: text('amount_base'),
    appliedToBillId: text('applied_to_bill_id')
      .notNull()
      .references(() => vendorBills.id),
    paidAtUtc: integer('paid_at_utc').notNull(),
    method: text('method'),
    reference: text('reference'),
    // Phase-1 (0011): GL cash account ('1100' cash / '1110' bank). NULL
    // on legacy rows => derived from `method`.
    cashAccountCode: text('cash_account_code'),
    voidedAtUtc: integer('voided_at_utc'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    index('payments_made_supplier_id_idx').on(table.supplierId),
    index('payments_made_applied_to_bill_id_idx').on(table.appliedToBillId),
    index('payments_made_paid_at_utc_idx').on(table.paidAtUtc),
  ]
)

// ── Document lines for quotes / sales orders / purchase orders ──────────
//
// Quotes, SOs and POs used to persist only header totals typed by the
// renderer. Lines are now stored server-side and main computes
// subtotal / tax / total with decimal.js (same PPN rule as invoices).
// `item_id` is nullable: a quote line may be a free-text service line.

export const salesQuoteLines = sqliteTable(
  'sales_quote_lines',
  {
    id: text('id').primaryKey(),
    taxCodeId: text('tax_code_id').references(() => taxCodes.id),
    salesQuoteId: text('sales_quote_id')
      .notNull()
      .references(() => salesQuotes.id),
    itemId: text('item_id').references(() => items.id),
    description: text('description').notNull().default(''),
    qty: text('qty').notNull(),
    unitPrice: text('unit_price').notNull(),
    taxRate: text('tax_rate').notNull().default('0'),
    lineTotal: text('line_total').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => [index('sales_quote_lines_sales_quote_id_idx').on(table.salesQuoteId)]
)

export const salesOrderLines = sqliteTable(
  'sales_order_lines',
  {
    id: text('id').primaryKey(),
    taxCodeId: text('tax_code_id').references(() => taxCodes.id),
    salesOrderId: text('sales_order_id')
      .notNull()
      .references(() => salesOrders.id),
    itemId: text('item_id').references(() => items.id),
    description: text('description').notNull().default(''),
    qty: text('qty').notNull(),
    unitPrice: text('unit_price').notNull(),
    taxRate: text('tax_rate').notNull().default('0'),
    lineTotal: text('line_total').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => [index('sales_order_lines_sales_order_id_idx').on(table.salesOrderId)]
)

export const purchaseOrderLines = sqliteTable(
  'purchase_order_lines',
  {
    id: text('id').primaryKey(),
    taxCodeId: text('tax_code_id').references(() => taxCodes.id),
    purchaseOrderId: text('purchase_order_id')
      .notNull()
      .references(() => purchaseOrders.id),
    itemId: text('item_id').references(() => items.id),
    description: text('description').notNull().default(''),
    qty: text('qty').notNull(),
    unitPrice: text('unit_price').notNull(),
    taxRate: text('tax_rate').notNull().default('0'),
    lineTotal: text('line_total').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => [index('purchase_order_lines_purchase_order_id_idx').on(table.purchaseOrderId)]
)

// ── Phase 1 (migration 0011): returns, stock ops, recurring, attachments ──
//
// All additive. Money/qty columns are TEXT (decimal.js). Status columns
// are CHECK-guarded. `document_number` columns get a partial unique index.

/**
 * `sales_credit_notes` — Nota Kredit / Retur Penjualan. `invoice_id` is
 * nullable for a standalone credit note. `fx_rate_locked` is copied from
 * the source invoice (or snapshotted for standalone notes) so the AR
 * reversal hits the same base value the invoice posted.
 */
export const salesCreditNotes = sqliteTable(
  'sales_credit_notes',
  {
    id: text('id').primaryKey(),
    pricesIncludeTax: integer('prices_include_tax').notNull().default(0),
    documentNumber: text('document_number'),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    invoiceId: text('invoice_id').references(() => salesInvoices.id),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLocked: text('fx_rate_locked').notNull().default('1'),
    subtotal: text('subtotal').notNull().default('0'),
    taxAmount: text('tax_amount').notNull().default('0'),
    total: text('total').notNull().default('0'),
    // Base-currency (IDR) value of `total` exactly as posted to AR/AP
    // (NULL while draft).
    totalBase: text('total_base'),
    status: text('status').notNull().default('draft'),
    reason: text('reason'),
    issuedAtUtc: integer('issued_at_utc'),
    postedAtUtc: integer('posted_at_utc'),
    voidedAtUtc: integer('voided_at_utc'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('sales_credit_notes_status_check', sql`${table.status} IN ('draft','posted','void')`),
    index('sales_credit_notes_customer_id_idx').on(table.customerId),
    index('sales_credit_notes_invoice_id_idx').on(table.invoiceId),
    uniqueIndex('sales_credit_notes_document_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
  ]
)

/** `sales_credit_note_lines` — returned lines; `restock = 1` puts stock back. */
export const salesCreditNoteLines = sqliteTable(
  'sales_credit_note_lines',
  {
    id: text('id').primaryKey(),
    taxCodeId: text('tax_code_id').references(() => taxCodes.id),
    creditNoteId: text('credit_note_id')
      .notNull()
      .references(() => salesCreditNotes.id),
    itemId: text('item_id').references(() => items.id),
    description: text('description').notNull().default(''),
    qty: text('qty').notNull(),
    unitPrice: text('unit_price').notNull(),
    taxRate: text('tax_rate').notNull().default('0'),
    lineSubtotal: text('line_subtotal').notNull(),
    lineTax: text('line_tax').notNull().default('0'),
    restock: integer('restock').notNull().default(1),
  },
  (table) => [index('sales_credit_note_lines_credit_note_id_idx').on(table.creditNoteId)]
)

/** `purchase_debit_notes` — Nota Debit / Retur Pembelian (mirror of credit notes). */
export const purchaseDebitNotes = sqliteTable(
  'purchase_debit_notes',
  {
    id: text('id').primaryKey(),
    pricesIncludeTax: integer('prices_include_tax').notNull().default(0),
    documentNumber: text('document_number'),
    supplierId: text('supplier_id')
      .notNull()
      .references(() => suppliers.id),
    billId: text('bill_id').references(() => vendorBills.id),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    fxRateLocked: text('fx_rate_locked').notNull().default('1'),
    subtotal: text('subtotal').notNull().default('0'),
    taxAmount: text('tax_amount').notNull().default('0'),
    total: text('total').notNull().default('0'),
    // Base-currency (IDR) value of `total` exactly as posted to AR/AP
    // (NULL while draft).
    totalBase: text('total_base'),
    status: text('status').notNull().default('draft'),
    reason: text('reason'),
    issuedAtUtc: integer('issued_at_utc'),
    postedAtUtc: integer('posted_at_utc'),
    voidedAtUtc: integer('voided_at_utc'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('purchase_debit_notes_status_check', sql`${table.status} IN ('draft','posted','void')`),
    index('purchase_debit_notes_supplier_id_idx').on(table.supplierId),
    index('purchase_debit_notes_bill_id_idx').on(table.billId),
    uniqueIndex('purchase_debit_notes_document_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
  ]
)

/** `purchase_debit_note_lines` — returned lines; `restock = 1` issues stock out. */
export const purchaseDebitNoteLines = sqliteTable(
  'purchase_debit_note_lines',
  {
    id: text('id').primaryKey(),
    taxCodeId: text('tax_code_id').references(() => taxCodes.id),
    debitNoteId: text('debit_note_id')
      .notNull()
      .references(() => purchaseDebitNotes.id),
    itemId: text('item_id').references(() => items.id),
    description: text('description').notNull().default(''),
    qty: text('qty').notNull(),
    unitCost: text('unit_cost').notNull(),
    taxRate: text('tax_rate').notNull().default('0'),
    lineSubtotal: text('line_subtotal').notNull(),
    lineTax: text('line_tax').notNull().default('0'),
    restock: integer('restock').notNull().default(1),
  },
  (table) => [index('purchase_debit_note_lines_debit_note_id_idx').on(table.debitNoteId)]
)

/** `stock_adjustments` — manual adjustment or stock opname (physical count). */
export const stockAdjustments = sqliteTable(
  'stock_adjustments',
  {
    id: text('id').primaryKey(),
    documentNumber: text('document_number'),
    warehouseId: text('warehouse_id')
      .notNull()
      .references(() => warehouses.id),
    kind: text('kind').notNull().default('adjustment'),
    reason: text('reason'),
    status: text('status').notNull().default('draft'),
    postedAtUtc: integer('posted_at_utc'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check('stock_adjustments_kind_check', sql`${table.kind} IN ('adjustment','opname')`),
    check('stock_adjustments_status_check', sql`${table.status} IN ('draft','posted')`),
    index('stock_adjustments_status_idx').on(table.status),
    uniqueIndex('stock_adjustments_document_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
  ]
)

export const stockAdjustmentLines = sqliteTable(
  'stock_adjustment_lines',
  {
    id: text('id').primaryKey(),
    adjustmentId: text('adjustment_id')
      .notNull()
      .references(() => stockAdjustments.id),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    systemQty: text('system_qty').notNull().default('0'),
    countedQty: text('counted_qty').notNull().default('0'),
    diffQty: text('diff_qty').notNull().default('0'),
    unitCost: text('unit_cost').notNull().default('0'),
  },
  (table) => [index('stock_adjustment_lines_adjustment_id_idx').on(table.adjustmentId)]
)

/** `stock_transfers` — move stock between warehouses. */
export const stockTransfers = sqliteTable(
  'stock_transfers',
  {
    id: text('id').primaryKey(),
    documentNumber: text('document_number'),
    fromWarehouseId: text('from_warehouse_id')
      .notNull()
      .references(() => warehouses.id),
    toWarehouseId: text('to_warehouse_id')
      .notNull()
      .references(() => warehouses.id),
    status: text('status').notNull().default('draft'),
    note: text('note'),
    postedAtUtc: integer('posted_at_utc'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check('stock_transfers_status_check', sql`${table.status} IN ('draft','posted')`),
    index('stock_transfers_status_idx').on(table.status),
    uniqueIndex('stock_transfers_document_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
  ]
)

export const stockTransferLines = sqliteTable(
  'stock_transfer_lines',
  {
    id: text('id').primaryKey(),
    transferId: text('transfer_id')
      .notNull()
      .references(() => stockTransfers.id),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    qty: text('qty').notNull(),
  },
  (table) => [index('stock_transfer_lines_transfer_id_idx').on(table.transferId)]
)

/**
 * `recurring_invoices` — templates that spawn DRAFT invoices. `lines_json`
 * is a JSON array of `{itemId, qty, unitPrice, taxRate?}`. `next_run_date`
 * / `end_date` are local calendar dates 'YYYY-MM-DD'.
 */
export const recurringInvoices = sqliteTable(
  'recurring_invoices',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    currencyCode: text('currency_code')
      .notNull()
      .references(() => currencies.code),
    linesJson: text('lines_json').notNull().default('[]'),
    interval: text('interval').notNull().default('monthly'),
    nextRunDate: text('next_run_date').notNull(),
    endDate: text('end_date'),
    isActive: integer('is_active').notNull().default(1),
    lastInvoiceId: text('last_invoice_id'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check('recurring_invoices_interval_check', sql`${table.interval} IN ('weekly','monthly')`),
    index('recurring_invoices_active_next_run_idx').on(table.isActive, table.nextRunDate),
  ]
)

/** `attachments` — files linked to any entity row (stored on disk by name). */
export const attachments = sqliteTable(
  'attachments',
  {
    id: text('id').primaryKey(),
    entity: text('entity').notNull(),
    entityId: text('entity_id').notNull(),
    fileName: text('file_name').notNull(),
    storedName: text('stored_name').notNull(),
    mime: text('mime'),
    sizeBytes: integer('size_bytes').notNull().default(0),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('attachments_entity_entity_id_idx').on(table.entity, table.entityId)]
)

/**
 * `cash_accounts` (0015) — which ledger accounts are cash or bank
 * accounts. Payments can pay from / into any of them, the cash flow
 * report sums them, and bank reconciliation works per account. 1100 Kas
 * and 1110 Bank are registered on first use; more are added from
 * Accounting › Cash & bank (each gets its own 11xx ledger account).
 */
export const cashAccounts = sqliteTable('cash_accounts', {
  accountId: text('account_id')
    .primaryKey()
    .references(() => chartOfAccounts.id),
  kind: text('kind').notNull(),
  bankName: text('bank_name'),
  accountNumber: text('account_number'),
  createdAt: integer('created_at').notNull().default(NOW_EPOCH),
})

/**
 * `bank_statement_lines` (0015) — imported bank statement rows for
 * reconciliation. `amount` is signed: money in > 0, out < 0. A
 * matched row points at the one journal line it reconciles.
 */
export const bankStatementLines = sqliteTable(
  'bank_statement_lines',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => chartOfAccounts.id),
    txDate: integer('tx_date').notNull(),
    description: text('description').notNull(),
    reference: text('reference'),
    amount: text('amount').notNull(),
    journalLineId: text('journal_line_id').references(() => journalEntryLines.id),
    importId: text('import_id').notNull(),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    index('bank_statement_lines_account_date_idx').on(table.accountId, table.txDate),
    uniqueIndex('bank_statement_lines_journal_line_unique')
      .on(table.journalLineId)
      .where(sql`journal_line_id IS NOT NULL`),
  ]
)

/**
 * `fixed_assets` (0016) — the asset register. Straight-line monthly
 * depreciation of (cost − salvage) over `useful_life_months`, starting
 * the month after acquisition. Accounts default to 1600 Aset Tetap,
 * 1690 Akumulasi Penyusutan and 5950 Beban Penyusutan.
 */
export const fixedAssets = sqliteTable(
  'fixed_assets',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    category: text('category'),
    acquiredAt: integer('acquired_at').notNull(),
    cost: text('cost').notNull(),
    salvageValue: text('salvage_value').notNull().default('0'),
    usefulLifeMonths: integer('useful_life_months').notNull(),
    assetAccountId: text('asset_account_id')
      .notNull()
      .references(() => chartOfAccounts.id),
    accumulatedAccountId: text('accumulated_account_id')
      .notNull()
      .references(() => chartOfAccounts.id),
    expenseAccountId: text('expense_account_id')
      .notNull()
      .references(() => chartOfAccounts.id),
    /** Journal entry recording the purchase (null when booked elsewhere). */
    acquisitionEntryId: text('acquisition_entry_id').references(() => journalEntries.id),
    status: text('status').notNull().default('active'),
    disposedAt: integer('disposed_at'),
    disposalProceeds: text('disposal_proceeds'),
    disposalEntryId: text('disposal_entry_id').references(() => journalEntries.id),
    notes: text('notes'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [uniqueIndex('fixed_assets_code_unique').on(table.code)]
)

/** `fixed_asset_depreciation` (0016) — one posted month per asset. */
export const fixedAssetDepreciation = sqliteTable(
  'fixed_asset_depreciation',
  {
    id: text('id').primaryKey(),
    assetId: text('asset_id')
      .notNull()
      .references(() => fixedAssets.id),
    period: text('period').notNull(),
    amount: text('amount').notNull(),
    journalEntryId: text('journal_entry_id')
      .notNull()
      .references(() => journalEntries.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    uniqueIndex('fixed_asset_depreciation_asset_period_unique').on(table.assetId, table.period),
  ]
)

/**
 * `pos_shifts` (0017, POS module) — a cashier's shift at the till. The
 * opening float is already part of the cash account; closing records the
 * counted cash, and any difference from what the shift's cash sales say
 * should be there is posted to 5970 Selisih Kas.
 */
export const posShifts = sqliteTable(
  'pos_shifts',
  {
    id: text('id').primaryKey(),
    number: text('number').notNull(),
    cashierUserId: text('cashier_user_id').references(() => users.id),
    cashAccountId: text('cash_account_id')
      .notNull()
      .references(() => chartOfAccounts.id),
    openedAt: integer('opened_at').notNull(),
    openingCash: text('opening_cash').notNull(),
    closedAt: integer('closed_at'),
    expectedCash: text('expected_cash'),
    countedCash: text('counted_cash'),
    differenceEntryId: text('difference_entry_id').references(() => journalEntries.id),
    notes: text('notes'),
  },
  (table) => [uniqueIndex('pos_shifts_number_unique').on(table.number)]
)

/** `pos_sales` (0017) — one till sale: the invoice it posted and how it was paid. */
export const posSales = sqliteTable(
  'pos_sales',
  {
    id: text('id').primaryKey(),
    shiftId: text('shift_id')
      .notNull()
      .references(() => posShifts.id),
    invoiceId: text('invoice_id')
      .notNull()
      .references(() => salesInvoices.id),
    total: text('total').notNull(),
    cashPaid: text('cash_paid').notNull(),
    otherPaid: text('other_paid').notNull(),
    otherMethod: text('other_method'),
    cashTendered: text('cash_tendered').notNull(),
    change: text('change').notNull(),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('pos_sales_shift_idx').on(table.shiftId)]
)

/**
 * `projects` (0018, Projects module) — a job for one customer with a
 * contract value. `retention_pct` of every progress billing is held
 * back until the retention is released at the end.
 */
export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    status: text('status').notNull().default('active'),
    contractValue: text('contract_value').notNull().default('0'),
    retentionPct: text('retention_pct').notNull().default('0'),
    taxRate: text('tax_rate').notNull().default('11'),
    startDate: integer('start_date'),
    endDate: integer('end_date'),
    notes: text('notes'),
    /** 'services' (Projects module) or 'construction' (Construction module). 0020 */
    kind: text('kind').notNull().default('services'),
    /** Services: 'fixed' (milestones / termin), 'time' (hours) or 'retainer'. 0020 */
    billingType: text('billing_type').notNull().default('fixed'),
    /** Services retainer: amount billed each month. 0020 */
    retainerAmount: text('retainer_amount').notNull().default('0'),
    /** Construction: down payment as % of the contract. 0020 */
    downPaymentPct: text('down_payment_pct').notNull().default('0'),
    /** Tax the customer withholds: PPh 23 (services) / PPh 4(2) (construction), %. 0020 */
    withholdingRate: text('withholding_rate').notNull().default('0'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [uniqueIndex('projects_code_unique').on(table.code)]
)

/**
 * `project_documents` (0018) — invoices and bills that belong to a
 * project (a document belongs to at most one). The project's profit is
 * read from these documents' ledger entries (returns and voids included).
 */
export const projectDocuments = sqliteTable(
  'project_documents',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    docType: text('doc_type').notNull(),
    docId: text('doc_id').notNull(),
    /** Budget (RAB) category a linked bill's cost counts toward. 0020 */
    category: text('category'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    uniqueIndex('project_documents_doc_unique').on(table.docType, table.docId),
    index('project_documents_project_idx').on(table.projectId),
  ]
)

/**
 * `project_billings` (0018) — progress billings (termin). `gross` is the
 * share of the contract; the invoice is for gross − retention.
 * kind 'retention' releases the retention held so far.
 */
export const projectBillings = sqliteTable(
  'project_billings',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    kind: text('kind').notNull(),
    description: text('description').notNull(),
    gross: text('gross').notNull(),
    retention: text('retention').notNull(),
    /** Construction: part of the down payment deducted from this termin. 0020 */
    dpRecovery: text('dp_recovery').notNull().default('0'),
    invoiceId: text('invoice_id')
      .notNull()
      .references(() => salesInvoices.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('project_billings_project_idx').on(table.projectId)]
)

/** `project_tasks` (0020) — tasks and milestones (a milestone may carry an amount to bill). */
export const projectTasks = sqliteTable(
  'project_tasks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    title: text('title').notNull(),
    dueDate: integer('due_date'),
    status: text('status').notNull().default('todo'),
    isMilestone: integer('is_milestone').notNull().default(0),
    amount: text('amount').notNull().default('0'),
    invoiceId: text('invoice_id').references(() => salesInvoices.id),
    sort: integer('sort').notNull().default(0),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('project_tasks_project_idx').on(table.projectId)]
)

/** `project_members` (0020, services) — people on a project with bill / cost rates per hour. */
export const projectMembers = sqliteTable(
  'project_members',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    name: text('name').notNull(),
    role: text('role'),
    billRate: text('bill_rate').notNull().default('0'),
    costRate: text('cost_rate').notNull().default('0'),
    isActive: integer('is_active').notNull().default(1),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('project_members_project_idx').on(table.projectId)]
)

/** `project_time` (0020, services) — timesheet hours; billed ones carry their invoice. */
export const projectTime = sqliteTable(
  'project_time',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    memberId: text('member_id')
      .notNull()
      .references(() => projectMembers.id),
    date: integer('date').notNull(),
    hours: text('hours').notNull(),
    description: text('description'),
    billable: integer('billable').notNull().default(1),
    invoiceId: text('invoice_id').references(() => salesInvoices.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('project_time_project_idx').on(table.projectId)]
)

/**
 * `project_costs` (0020) — costs booked straight to a project: an
 * expense paid from a cash / bank account, or stock issued to the job.
 * Each posts its own journal entry (ref `project_cost`).
 */
export const projectCosts = sqliteTable(
  'project_costs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    kind: text('kind').notNull(),
    category: text('category').notNull(),
    date: integer('date').notNull(),
    description: text('description').notNull(),
    itemId: text('item_id').references(() => items.id),
    qty: text('qty'),
    unitCost: text('unit_cost'),
    amount: text('amount').notNull(),
    accountCode: text('account_code').notNull(),
    cashAccountCode: text('cash_account_code'),
    rebillable: integer('rebillable').notNull().default(0),
    invoiceId: text('invoice_id').references(() => salesInvoices.id),
    voidedAt: integer('voided_at'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('project_costs_project_idx').on(table.projectId)]
)

/** `project_budget_lines` (0020, construction) — the RAB, by category. */
export const projectBudgetLines = sqliteTable(
  'project_budget_lines',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    category: text('category').notNull(),
    description: text('description').notNull(),
    qty: text('qty').notNull().default('1'),
    unit: text('unit'),
    unitCost: text('unit_cost').notNull().default('0'),
    amount: text('amount').notNull(),
    sort: integer('sort').notNull().default(0),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('project_budget_lines_project_idx').on(table.projectId)]
)

/** `project_change_orders` (0020, construction) — addenda changing the contract (and budget). */
export const projectChangeOrders = sqliteTable(
  'project_change_orders',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    number: text('number').notNull(),
    date: integer('date').notNull(),
    description: text('description').notNull(),
    amount: text('amount').notNull(),
    budgetAmount: text('budget_amount').notNull().default('0'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('project_change_orders_project_idx').on(table.projectId)]
)

/** `employees` (0019, Payroll module). */
export const employees = sqliteTable(
  'employees',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    nik: text('nik'),
    npwp: text('npwp'),
    ptkpStatus: text('ptkp_status').notNull().default('TK/0'),
    position: text('position'),
    joinDate: integer('join_date'),
    endDate: integer('end_date'),
    baseSalary: text('base_salary').notNull().default('0'),
    fixedAllowance: text('fixed_allowance').notNull().default('0'),
    bpjsKesehatan: integer('bpjs_kesehatan').notNull().default(1),
    bpjsKetenagakerjaan: integer('bpjs_ketenagakerjaan').notNull().default(1),
    bankName: text('bank_name'),
    bankAccount: text('bank_account'),
    isActive: integer('is_active').notNull().default(1),
    /** Paid overtime applies (0 for managers / supervisors). 0021 */
    overtimeEligible: integer('overtime_eligible').notNull().default(1),
    /** Paid annual leave days per year. 0021 */
    annualLeave: text('annual_leave').notNull().default('12'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [uniqueIndex('employees_code_unique').on(table.code)]
)

/**
 * `employee_allowances` (0021) — named allowances: 'fixed' (every month,
 * part of the wage for BPJS and overtime) or 'daily' (per day present,
 * e.g. meal / transport).
 */
export const employeeAllowances = sqliteTable(
  'employee_allowances',
  {
    id: text('id').primaryKey(),
    employeeId: text('employee_id')
      .notNull()
      .references(() => employees.id),
    name: text('name').notNull(),
    amount: text('amount').notNull(),
    kind: text('kind').notNull().default('fixed'),
    sort: integer('sort').notNull().default(0),
  },
  (table) => [index('employee_allowances_employee_idx').on(table.employeeId)]
)

/**
 * `employee_loans` (0021) — kasbon / loans paid out from cash (Dr 1250
 * Piutang Karyawan / Cr cash, ref `employee_loan`), repaid by a monthly
 * instalment deducted in payroll.
 */
export const employeeLoans = sqliteTable(
  'employee_loans',
  {
    id: text('id').primaryKey(),
    employeeId: text('employee_id')
      .notNull()
      .references(() => employees.id),
    date: integer('date').notNull(),
    amount: text('amount').notNull(),
    installment: text('installment').notNull(),
    note: text('note'),
    cashAccountCode: text('cash_account_code').notNull(),
    voidedAt: integer('voided_at'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('employee_loans_employee_idx').on(table.employeeId)]
)

/** `payroll_runs` (0019) — one month's payroll: draft, then posted (and paid). */
export const payrollRuns = sqliteTable(
  'payroll_runs',
  {
    id: text('id').primaryKey(),
    period: text('period').notNull(),
    status: text('status').notNull().default('draft'),
    paidAt: integer('paid_at'),
    cashAccountId: text('cash_account_id').references(() => chartOfAccounts.id),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('payroll_runs_period_idx').on(table.period)]
)

/** `payroll_lines` (0019) — one employee in a run, with every computed figure. */
export const payrollLines = sqliteTable(
  'payroll_lines',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => payrollRuns.id),
    employeeId: text('employee_id')
      .notNull()
      .references(() => employees.id),
    ptkpStatus: text('ptkp_status').notNull(),
    salary: text('salary').notNull(),
    allowance: text('allowance').notNull(),
    overtime: text('overtime').notNull().default('0'),
    bonus: text('bonus').notNull().default('0'),
    otherDeduction: text('other_deduction').notNull().default('0'),
    finalPeriod: integer('final_period').notNull().default(0),
    /** Unpaid absence days (deducted) and paid leave days taken. 0021 */
    unpaidDays: text('unpaid_days').notNull().default('0'),
    leaveDays: text('leave_days').notNull().default('0'),
    /** Overtime hours and days on workdays / rest days (Kepmenaker 102/2004). 0021 */
    otWorkdayHours: text('ot_workday_hours').notNull().default('0'),
    otWorkdayDays: text('ot_workday_days').notNull().default('0'),
    otRestdayHours: text('ot_restday_hours').notNull().default('0'),
    otRestdayDays: text('ot_restday_days').notNull().default('0'),
    thr: text('thr').notNull().default('0'),
    /** Kasbon instalment deducted this month. 0021 */
    loanDeduction: text('loan_deduction').notNull().default('0'),
    /** Named allowances as paid this month (JSON). 0021 */
    allowancesJson: text('allowances_json').notNull().default('[]'),
    /** Pro-rata: calendar days employed this month / days in the month. 0021 */
    prorateDays: integer('prorate_days'),
    monthDays: integer('month_days'),
    /** JSON of the computed result (BPJS parts, PPh 21, net pay …). */
    resultJson: text('result_json').notNull(),
  },
  (table) => [uniqueIndex('payroll_lines_run_employee_unique').on(table.runId, table.employeeId)]
)

// ── 0022: delivery & receiving, price lists, commission, budgets,
// purchase requests ────────────────────────────────────────────────────

/** `delivery_orders` (0022) — surat jalan: stock leaves on shipping. */
export const deliveryOrders = sqliteTable(
  'delivery_orders',
  {
    id: text('id').primaryKey(),
    documentNumber: text('document_number'),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    salesOrderId: text('sales_order_id'),
    warehouseId: text('warehouse_id').notNull(),
    status: text('status').notNull().default('draft'),
    issuedAtUtc: integer('issued_at_utc').notNull(),
    shipTo: text('ship_to'),
    driver: text('driver'),
    vehicle: text('vehicle'),
    note: text('note'),
    invoiceId: text('invoice_id'),
    shippedAtUtc: integer('shipped_at_utc'),
    voidedAtUtc: integer('voided_at_utc'),
    deletedAt: integer('deleted_at'),
    createdByUserId: text('created_by_user_id'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check(
      'delivery_orders_status_check',
      sql`${table.status} IN ('draft','shipped','invoiced','void')`
    ),
    index('delivery_orders_customer_idx').on(table.customerId),
    index('delivery_orders_sales_order_idx').on(table.salesOrderId),
    uniqueIndex('delivery_orders_number_unique').on(table.documentNumber),
  ]
)

export const deliveryOrderLines = sqliteTable(
  'delivery_order_lines',
  {
    id: text('id').primaryKey(),
    deliveryOrderId: text('delivery_order_id')
      .notNull()
      .references(() => deliveryOrders.id),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    salesOrderLineId: text('sales_order_line_id'),
    qty: text('qty').notNull(),
    /** Base-currency cost per unit, set when shipped. */
    unitCost: text('unit_cost').notNull().default('0'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => [index('delivery_order_lines_doc_idx').on(table.deliveryOrderId)]
)

/** `goods_receipts` (0022) — penerimaan barang: stock arrives before the bill. */
export const goodsReceipts = sqliteTable(
  'goods_receipts',
  {
    id: text('id').primaryKey(),
    documentNumber: text('document_number'),
    supplierId: text('supplier_id')
      .notNull()
      .references(() => suppliers.id),
    purchaseOrderId: text('purchase_order_id').notNull(),
    warehouseId: text('warehouse_id').notNull(),
    status: text('status').notNull().default('draft'),
    issuedAtUtc: integer('issued_at_utc').notNull(),
    supplierRef: text('supplier_ref'),
    note: text('note'),
    billId: text('bill_id'),
    receivedAtUtc: integer('received_at_utc'),
    voidedAtUtc: integer('voided_at_utc'),
    deletedAt: integer('deleted_at'),
    createdByUserId: text('created_by_user_id'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check(
      'goods_receipts_status_check',
      sql`${table.status} IN ('draft','received','billed','void')`
    ),
    index('goods_receipts_supplier_idx').on(table.supplierId),
    index('goods_receipts_po_idx').on(table.purchaseOrderId),
    uniqueIndex('goods_receipts_number_unique').on(table.documentNumber),
  ]
)

export const goodsReceiptLines = sqliteTable(
  'goods_receipt_lines',
  {
    id: text('id').primaryKey(),
    goodsReceiptId: text('goods_receipt_id')
      .notNull()
      .references(() => goodsReceipts.id),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    purchaseOrderLineId: text('purchase_order_line_id'),
    qty: text('qty').notNull(),
    /** Base-currency cost per unit (PO price × rate on the receipt date). */
    unitCost: text('unit_cost').notNull().default('0'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => [index('goods_receipt_lines_doc_idx').on(table.goodsReceiptId)]
)

/** `price_lists` (0022) — e.g. Grosir, Retail, Reseller. */
export const priceLists = sqliteTable(
  'price_lists',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    note: text('note'),
    isActive: integer('is_active').notNull().default(1),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [uniqueIndex('price_lists_name_unique').on(table.name)]
)

/** A price for an item from a minimum quantity (quantity breaks). */
export const priceListItems = sqliteTable(
  'price_list_items',
  {
    id: text('id').primaryKey(),
    priceListId: text('price_list_id')
      .notNull()
      .references(() => priceLists.id),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    minQty: text('min_qty').notNull().default('1'),
    price: text('price').notNull(),
  },
  (table) => [
    uniqueIndex('price_list_items_unique').on(table.priceListId, table.itemId, table.minQty),
  ]
)

/** `salespeople` (0022) — earn commission on their invoices. */
export const salespeople = sqliteTable('salespeople', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  phone: text('phone'),
  /** Percent of the invoice amount before tax. */
  commissionRate: text('commission_rate').notNull().default('0'),
  isActive: integer('is_active').notNull().default(1),
  createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
})

/** Commission paid out (Dr Beban Komisi / Cr cash). */
export const commissionPayouts = sqliteTable(
  'commission_payouts',
  {
    id: text('id').primaryKey(),
    salespersonId: text('salesperson_id')
      .notNull()
      .references(() => salespeople.id),
    paidAtUtc: integer('paid_at_utc').notNull(),
    amount: text('amount').notNull(),
    cashAccountCode: text('cash_account_code').notNull(),
    note: text('note'),
    voidedAtUtc: integer('voided_at_utc'),
    createdByUserId: text('created_by_user_id'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
  },
  (table) => [index('commission_payouts_salesperson_idx').on(table.salespersonId)]
)

/** `budgets` (0022) — a yearly budget per income / expense account. */
export const budgets = sqliteTable(
  'budgets',
  {
    id: text('id').primaryKey(),
    year: integer('year').notNull(),
    name: text('name').notNull(),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [uniqueIndex('budgets_year_name_unique').on(table.year, table.name)]
)

export const budgetLines = sqliteTable(
  'budget_lines',
  {
    id: text('id').primaryKey(),
    budgetId: text('budget_id')
      .notNull()
      .references(() => budgets.id),
    accountId: text('account_id')
      .notNull()
      .references(() => chartOfAccounts.id),
    month: integer('month').notNull(),
    amount: text('amount').notNull(),
  },
  (table) => [
    uniqueIndex('budget_lines_unique').on(table.budgetId, table.accountId, table.month),
    check('budget_lines_month_check', sql`${table.month} BETWEEN 1 AND 12`),
  ]
)

/** `purchase_requests` (0022) — staff ask, an admin approves, then a PO. */
export const purchaseRequests = sqliteTable(
  'purchase_requests',
  {
    id: text('id').primaryKey(),
    documentNumber: text('document_number'),
    status: text('status').notNull().default('draft'),
    requestedByUserId: text('requested_by_user_id'),
    neededByUtc: integer('needed_by_utc'),
    note: text('note'),
    estimatedTotal: text('estimated_total').notNull().default('0'),
    decidedByUserId: text('decided_by_user_id'),
    decidedAtUtc: integer('decided_at_utc'),
    decisionNote: text('decision_note'),
    purchaseOrderId: text('purchase_order_id'),
    deletedAt: integer('deleted_at'),
    createdAt: integer('created_at').notNull().default(NOW_EPOCH),
    updatedAt: integer('updated_at').notNull().default(NOW_EPOCH),
  },
  (table) => [
    check(
      'purchase_requests_status_check',
      sql`${table.status} IN ('draft','submitted','approved','rejected','ordered','cancelled')`
    ),
    uniqueIndex('purchase_requests_number_unique').on(table.documentNumber),
  ]
)

export const purchaseRequestLines = sqliteTable(
  'purchase_request_lines',
  {
    id: text('id').primaryKey(),
    purchaseRequestId: text('purchase_request_id')
      .notNull()
      .references(() => purchaseRequests.id),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    qty: text('qty').notNull(),
    estUnitCost: text('est_unit_cost').notNull().default('0'),
    note: text('note'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => [index('purchase_request_lines_doc_idx').on(table.purchaseRequestId)]
)

// ── stock tracking (0024) ──────────────────────────────────────────

export const itemStockSettings = sqliteTable(
  'item_stock_settings',
  {
    itemId: text('item_id')
      .primaryKey()
      .references(() => items.id),
    tracking: text('tracking').notNull().default('none'),
    preferredSupplierId: text('preferred_supplier_id').references(() => suppliers.id),
    weightKg: text('weight_kg'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check(
      'item_stock_settings_tracking_check',
      sql`${table.tracking} IN ('none','batch','serial')`
    ),
  ]
)

export const stockLots = sqliteTable(
  'stock_lots',
  {
    id: text('id').primaryKey(),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    lotNo: text('lot_no').notNull(),
    expiryDate: text('expiry_date'),
    mfgDate: text('mfg_date'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [uniqueIndex('stock_lots_item_lot_unique').on(table.itemId, table.lotNo)]
)

export const stockLotLevels = sqliteTable(
  'stock_lot_levels',
  {
    lotId: text('lot_id')
      .notNull()
      .references(() => stockLots.id),
    warehouseId: text('warehouse_id')
      .notNull()
      .references(() => warehouses.id),
    qty: text('qty').notNull(),
  },
  (table) => [primaryKey({ columns: [table.lotId, table.warehouseId] })]
)

export const stockMovementLots = sqliteTable(
  'stock_movement_lots',
  {
    movementId: text('movement_id')
      .notNull()
      .references(() => stockMovements.id),
    lotId: text('lot_id')
      .notNull()
      .references(() => stockLots.id),
    qty: text('qty').notNull(),
  },
  (table) => [primaryKey({ columns: [table.movementId, table.lotId] })]
)

export const documentLineLots = sqliteTable(
  'document_line_lots',
  {
    id: text('id').primaryKey(),
    docType: text('doc_type').notNull(),
    docId: text('doc_id').notNull(),
    lineId: text('line_id').notNull(),
    lotNo: text('lot_no').notNull(),
    qty: text('qty').notNull(),
    expiryDate: text('expiry_date'),
    mfgDate: text('mfg_date'),
    sortOrder: integer('sort_order').notNull(),
  },
  (table) => [index('document_line_lots_doc_idx').on(table.docType, table.docId)]
)

export const landedCosts = sqliteTable(
  'landed_costs',
  {
    id: text('id').primaryKey(),
    status: text('status').notNull(),
    issuedAtUtc: integer('issued_at_utc').notNull(),
    method: text('method').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    total: text('total').notNull(),
    note: text('note'),
    postedAtUtc: integer('posted_at_utc'),
    voidedAtUtc: integer('voided_at_utc'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check('landed_costs_status_check', sql`${table.status} IN ('draft','posted','void')`),
    check('landed_costs_method_check', sql`${table.method} IN ('qty','value','weight')`),
    check(
      'landed_costs_target_type_check',
      sql`${table.targetType} IN ('goods_receipt','vendor_bill')`
    ),
  ]
)

export const landedCostCharges = sqliteTable('landed_cost_charges', {
  id: text('id').primaryKey(),
  landedCostId: text('landed_cost_id')
    .notNull()
    .references(() => landedCosts.id),
  vendorBillLineId: text('vendor_bill_line_id').references(() => vendorBillLines.id),
  description: text('description').notNull(),
  amount: text('amount').notNull(),
  accountCode: text('account_code').notNull(),
  sortOrder: integer('sort_order').notNull(),
})

export const landedCostLines = sqliteTable('landed_cost_lines', {
  id: text('id').primaryKey(),
  landedCostId: text('landed_cost_id')
    .notNull()
    .references(() => landedCosts.id),
  itemId: text('item_id')
    .notNull()
    .references(() => items.id),
  warehouseId: text('warehouse_id')
    .notNull()
    .references(() => warehouses.id),
  sourceLineId: text('source_line_id').notNull(),
  qty: text('qty').notNull(),
  lineValue: text('line_value').notNull(),
  weight: text('weight').notNull(),
  allocated: text('allocated').notNull(),
  capitalized: text('capitalized'),
  expensed: text('expensed'),
  avgBefore: text('avg_before'),
  avgAfter: text('avg_after'),
  movementCountAtPost: integer('movement_count_at_post'),
  sortOrder: integer('sort_order').notNull(),
})

export const reorderRules = sqliteTable(
  'reorder_rules',
  {
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    warehouseId: text('warehouse_id')
      .notNull()
      .references(() => warehouses.id),
    reorderLevel: text('reorder_level').notNull(),
    reorderQty: text('reorder_qty').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.itemId, table.warehouseId] })]
)

export const reorderPoLinks = sqliteTable('reorder_po_links', {
  purchaseOrderId: text('purchase_order_id')
    .primaryKey()
    .references(() => purchaseOrders.id),
  warehouseId: text('warehouse_id')
    .notNull()
    .references(() => warehouses.id),
})

// ── manufacturing (0025) ───────────────────────────────────────────

export const boms = sqliteTable(
  'boms',
  {
    id: text('id').primaryKey(),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    outputQty: text('output_qty').notNull(),
    labourCost: text('labour_cost').notNull().default('0.0000'),
    overheadCost: text('overhead_cost').notNull().default('0.0000'),
    isActive: integer('is_active').notNull().default(1),
    note: text('note'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [uniqueIndex('boms_item_unique').on(table.itemId)]
)

export const bomLines = sqliteTable(
  'bom_lines',
  {
    id: text('id').primaryKey(),
    bomId: text('bom_id')
      .notNull()
      .references(() => boms.id),
    componentItemId: text('component_item_id')
      .notNull()
      .references(() => items.id),
    qty: text('qty').notNull(),
    note: text('note'),
    sortOrder: integer('sort_order').notNull(),
  },
  (table) => [
    index('bom_lines_bom_idx').on(table.bomId),
    index('bom_lines_component_idx').on(table.componentItemId),
  ]
)

export const workOrders = sqliteTable(
  'work_orders',
  {
    id: text('id').primaryKey(),
    documentNumber: text('document_number'),
    status: text('status').notNull(),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    bomId: text('bom_id').references(() => boms.id),
    warehouseId: text('warehouse_id')
      .notNull()
      .references(() => warehouses.id),
    qty: text('qty').notNull(),
    labourCostPerUnit: text('labour_cost_per_unit').notNull(),
    overheadCostPerUnit: text('overhead_cost_per_unit').notNull(),
    issuedAtUtc: integer('issued_at_utc').notNull(),
    dueAtUtc: integer('due_at_utc'),
    parentWorkOrderId: text('parent_work_order_id').references(
      (): AnySQLiteColumn => workOrders.id
    ),
    note: text('note'),
    producedQty: text('produced_qty'),
    materialCost: text('material_cost'),
    labourCost: text('labour_cost'),
    overheadCost: text('overhead_cost'),
    scrapCost: text('scrap_cost'),
    totalCost: text('total_cost'),
    unitCost: text('unit_cost'),
    completedAtUtc: integer('completed_at_utc'),
    voidedAtUtc: integer('voided_at_utc'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check('work_orders_status_check', sql`${table.status} IN ('draft','completed','void')`),
    uniqueIndex('work_orders_number_unique')
      .on(table.documentNumber)
      .where(sql`document_number IS NOT NULL`),
    index('work_orders_status_idx').on(table.status),
    index('work_orders_item_idx').on(table.itemId),
    index('work_orders_parent_idx').on(table.parentWorkOrderId),
  ]
)

export const workOrderMaterials = sqliteTable(
  'work_order_materials',
  {
    id: text('id').primaryKey(),
    workOrderId: text('work_order_id')
      .notNull()
      .references(() => workOrders.id),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id),
    requiredQty: text('required_qty').notNull(),
    consumedQty: text('consumed_qty'),
    scrapQty: text('scrap_qty'),
    unitCost: text('unit_cost'),
    consumedCost: text('consumed_cost'),
    scrapCost: text('scrap_cost'),
    sortOrder: integer('sort_order').notNull(),
  },
  (table) => [index('work_order_materials_wo_idx').on(table.workOrderId)]
)

// ── e-invoicing + email (plan e-invoicing, D2) ────────────────────
export const einvoiceConfig = sqliteTable(
  'einvoice_config',
  {
    id: integer('id').primaryKey(),
    endpointScheme: text('endpoint_scheme'),
    endpointId: text('endpoint_id'),
    vatId: text('vat_id'),
    legalId: text('legal_id'),
    legalIdScheme: text('legal_id_scheme'),
    street: text('street'),
    city: text('city'),
    postalCode: text('postal_code'),
    paymentAccountId: text('payment_account_id'),
    paymentAccountName: text('payment_account_name'),
    paymentBic: text('payment_bic'),
    defaultFormat: text('default_format').notNull(),
    updatedAt: integer('updated_at').notNull(),
    updatedByUserId: text('updated_by_user_id').references(() => users.id),
  },
  (table) => [
    check('einvoice_config_id_check', sql`${table.id} = 1`),
    check(
      'einvoice_config_default_format_check',
      sql`${table.defaultFormat} IN ('peppol-bis-3','pint-sg','pint-aunz')`
    ),
    check(
      'einvoice_config_endpoint_pair_check',
      sql`(${table.endpointScheme} IS NULL) = (${table.endpointId} IS NULL)`
    ),
  ]
)

export const einvoiceTaxCategories = sqliteTable(
  'einvoice_tax_categories',
  {
    taxCodeId: text('tax_code_id')
      .primaryKey()
      .references(() => taxCodes.id),
    category: text('category').notNull(),
    exemptionReasonCode: text('exemption_reason_code'),
    exemptionReason: text('exemption_reason'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check(
      'einvoice_tax_categories_category_check',
      sql`${table.category} IN ('S','Z','E','AE','K','G','O')`
    ),
  ]
)

export const customerEinvoice = sqliteTable(
  'customer_einvoice',
  {
    customerId: text('customer_id')
      .primaryKey()
      .references(() => customers.id),
    endpointScheme: text('endpoint_scheme'),
    endpointId: text('endpoint_id'),
    vatId: text('vat_id'),
    legalId: text('legal_id'),
    legalIdScheme: text('legal_id_scheme'),
    countryCode: text('country_code'),
    street: text('street'),
    city: text('city'),
    postalCode: text('postal_code'),
    buyerReference: text('buyer_reference'),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check(
      'customer_einvoice_endpoint_pair_check',
      sql`(${table.endpointScheme} IS NULL) = (${table.endpointId} IS NULL)`
    ),
  ]
)

export const mailSettings = sqliteTable(
  'mail_settings',
  {
    id: integer('id').primaryKey(),
    enabled: integer('enabled').notNull().default(0),
    host: text('host').notNull(),
    port: integer('port').notNull(),
    security: text('security').notNull(),
    username: text('username'),
    passwordSealed: text('password_sealed'),
    fromAddress: text('from_address').notNull(),
    fromName: text('from_name'),
    replyTo: text('reply_to'),
    updatedAt: integer('updated_at').notNull(),
    updatedByUserId: text('updated_by_user_id').references(() => users.id),
  },
  (table) => [
    check('mail_settings_id_check', sql`${table.id} = 1`),
    check('mail_settings_enabled_check', sql`${table.enabled} IN (0,1)`),
    check('mail_settings_port_check', sql`${table.port} BETWEEN 1 AND 65535`),
    check('mail_settings_security_check', sql`${table.security} IN ('ssl','starttls','none')`),
  ]
)

export const mailLog = sqliteTable(
  'mail_log',
  {
    id: text('id').primaryKey(),
    documentType: text('document_type').notNull(),
    documentId: text('document_id').notNull(),
    toAddresses: text('to_addresses').notNull(),
    ccAddresses: text('cc_addresses').notNull().default('[]'),
    subject: text('subject').notNull(),
    attachments: text('attachments').notNull(),
    status: text('status').notNull(),
    error: text('error'),
    sentByUserId: text('sent_by_user_id')
      .notNull()
      .references(() => users.id),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    check(
      'mail_log_document_type_check',
      sql`${table.documentType} IN ('sales_invoice','sales_quote','sales_order','sales_credit_note','delivery_order','customer_statement','purchase_order','purchase_debit_note')`
    ),
    check('mail_log_status_check', sql`${table.status} IN ('sent','failed')`),
    index('mail_log_document_idx').on(table.documentType, table.documentId, table.createdAt),
  ]
)

// ── CRM, employee links and attendance (0027) ──────────────────────

export const crmStages = sqliteTable(
  'crm_stages',
  {
    id: text('id').primaryKey(),
    systemKey: text('system_key'),
    name: text('name'),
    sortOrder: integer('sort_order').notNull(),
    isActive: integer('is_active').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check('crm_stages_active_check', sql`${table.isActive} IN (0,1)`),
    uniqueIndex('crm_stages_system_key_unique').on(table.systemKey),
  ]
)

export const crmLeads = sqliteTable(
  'crm_leads',
  {
    id: text('id').primaryKey(),
    contactName: text('contact_name').notNull(),
    company: text('company'),
    email: text('email'),
    phone: text('phone'),
    source: text('source'),
    status: text('status').notNull(),
    customerId: text('customer_id').references(() => customers.id),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id),
    note: text('note'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check(
      'crm_leads_status_check',
      sql`${table.status} IN ('new','contacted','qualified','disqualified','converted')`
    ),
    index('crm_leads_owner_idx').on(table.ownerUserId),
  ]
)

export const crmDeals = sqliteTable(
  'crm_deals',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    leadId: text('lead_id').references(() => crmLeads.id),
    customerId: text('customer_id').references(() => customers.id),
    stageId: text('stage_id')
      .notNull()
      .references(() => crmStages.id),
    status: text('status').notNull(),
    expectedValue: text('expected_value').notNull(),
    expectedCloseDate: text('expected_close_date'),
    probability: integer('probability').notNull(),
    lostReason: text('lost_reason'),
    quoteId: text('quote_id').references(() => salesQuotes.id),
    closedAt: integer('closed_at'),
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id),
    note: text('note'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('crm_deals_status_check', sql`${table.status} IN ('open','won','lost')`),
    check('crm_deals_probability_check', sql`${table.probability} BETWEEN 0 AND 100`),
    index('crm_deals_owner_idx').on(table.ownerUserId),
  ]
)

export const crmDealLines = sqliteTable('crm_deal_lines', {
  id: text('id').primaryKey(),
  dealId: text('deal_id')
    .notNull()
    .references(() => crmDeals.id),
  itemId: text('item_id')
    .notNull()
    .references(() => items.id),
  qty: text('qty').notNull(),
  unitPrice: text('unit_price').notNull(),
  taxRate: text('tax_rate').notNull(),
  sortOrder: integer('sort_order').notNull(),
})

export const crmActivities = sqliteTable(
  'crm_activities',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    subject: text('subject').notNull(),
    note: text('note'),
    dueAtUtc: integer('due_at_utc').notNull(),
    remindAtUtc: integer('remind_at_utc'),
    leadId: text('lead_id').references(() => crmLeads.id),
    dealId: text('deal_id').references(() => crmDeals.id),
    assignedUserId: text('assigned_user_id')
      .notNull()
      .references(() => users.id),
    doneAt: integer('done_at'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check('crm_activities_kind_check', sql`${table.kind} IN ('call','meeting','task')`),
    check('crm_activities_target_check', sql`${table.leadId} IS NULL OR ${table.dealId} IS NULL`),
    index('crm_activities_assignee_idx').on(table.assignedUserId, table.doneAt),
  ]
)

export const hrEmployeeUsers = sqliteTable(
  'hr_employee_users',
  {
    employeeId: text('employee_id')
      .primaryKey()
      .references(() => employees.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [uniqueIndex('hr_employee_users_user_unique').on(table.userId)]
)

export const attendanceRecords = sqliteTable(
  'attendance_records',
  {
    id: text('id').primaryKey(),
    employeeId: text('employee_id')
      .notNull()
      .references(() => employees.id),
    workDate: text('work_date').notNull(),
    clockInUtc: integer('clock_in_utc').notNull(),
    clockOutUtc: integer('clock_out_utc'),
    source: text('source').notNull(),
    note: text('note'),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check('attendance_records_source_check', sql`${table.source} IN ('app','import','manual')`),
    uniqueIndex('attendance_records_employee_date_unique').on(table.employeeId, table.workDate),
  ]
)

// ── Leave, expense claims and advances (0028) ─────────────────────────────

export const leaveTypes = sqliteTable(
  'leave_types',
  {
    id: text('id').primaryKey(),
    systemKey: text('system_key'),
    name: text('name'),
    isPaid: integer('is_paid').notNull(),
    trackBalance: integer('track_balance').notNull(),
    daysPerYear: text('days_per_year'),
    isActive: integer('is_active').notNull().default(1),
    sortOrder: integer('sort_order').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check('leave_types_is_paid_check', sql`${table.isPaid} IN (0,1)`),
    check('leave_types_track_balance_check', sql`${table.trackBalance} IN (0,1)`),
    check('leave_types_is_active_check', sql`${table.isActive} IN (0,1)`),
    uniqueIndex('leave_types_system_key_unique').on(table.systemKey),
  ]
)

export const leaveEntitlements = sqliteTable(
  'leave_entitlements',
  {
    employeeId: text('employee_id')
      .notNull()
      .references(() => employees.id),
    leaveTypeId: text('leave_type_id')
      .notNull()
      .references(() => leaveTypes.id),
    year: integer('year').notNull(),
    days: text('days').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.employeeId, table.leaveTypeId, table.year] })]
)

export const leaveRequests = sqliteTable(
  'leave_requests',
  {
    id: text('id').primaryKey(),
    employeeId: text('employee_id')
      .notNull()
      .references(() => employees.id),
    leaveTypeId: text('leave_type_id')
      .notNull()
      .references(() => leaveTypes.id),
    startDate: text('start_date').notNull(),
    endDate: text('end_date').notNull(),
    days: text('days').notNull(),
    reason: text('reason'),
    status: text('status').notNull(),
    requestedByUserId: text('requested_by_user_id').references(() => users.id),
    decidedByUserId: text('decided_by_user_id').references(() => users.id),
    decidedAt: integer('decided_at'),
    decisionNote: text('decision_note'),
    deductInPayroll: integer('deduct_in_payroll').notNull().default(0),
    payrollRunId: text('payroll_run_id').references(() => payrollRuns.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check(
      'leave_requests_status_check',
      sql`${table.status} IN ('submitted','approved','rejected','cancelled')`
    ),
    check('leave_requests_deduct_check', sql`${table.deductInPayroll} IN (0,1)`),
    index('leave_requests_employee_idx').on(table.employeeId, table.startDate),
  ]
)

export const expenseCategories = sqliteTable(
  'expense_categories',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    accountCode: text('account_code').notNull(),
    isActive: integer('is_active').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [check('expense_categories_is_active_check', sql`${table.isActive} IN (0,1)`)]
)

export const employeeAdvances = sqliteTable(
  'employee_advances',
  {
    id: text('id').primaryKey(),
    employeeId: text('employee_id')
      .notNull()
      .references(() => employees.id),
    issuedAtUtc: integer('issued_at_utc').notNull(),
    amount: text('amount').notNull(),
    cashAccountId: text('cash_account_id')
      .notNull()
      .references(() => chartOfAccounts.id),
    note: text('note'),
    status: text('status').notNull(),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check('employee_advances_status_check', sql`${table.status} IN ('open','closed','void')`),
  ]
)

export const expenseClaims = sqliteTable(
  'expense_claims',
  {
    id: text('id').primaryKey(),
    employeeId: text('employee_id')
      .notNull()
      .references(() => employees.id),
    status: text('status').notNull(),
    title: text('title').notNull(),
    note: text('note'),
    total: text('total').notNull(),
    taxTotal: text('tax_total').notNull(),
    advanceId: text('advance_id').references(() => employeeAdvances.id),
    settledFromAdvance: text('settled_from_advance').notNull().default('0.0000'),
    payable: text('payable').notNull().default('0.0000'),
    submittedAt: integer('submitted_at'),
    decidedByUserId: text('decided_by_user_id').references(() => users.id),
    decidedAt: integer('decided_at'),
    decisionNote: text('decision_note'),
    approvedAtUtc: integer('approved_at_utc'),
    paidAtUtc: integer('paid_at_utc'),
    paidCashAccountId: text('paid_cash_account_id').references(() => chartOfAccounts.id),
    createdByUserId: text('created_by_user_id').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check(
      'expense_claims_status_check',
      sql`${table.status} IN ('draft','submitted','approved','rejected','paid','cancelled','void')`
    ),
  ]
)

export const expenseClaimLines = sqliteTable('expense_claim_lines', {
  id: text('id').primaryKey(),
  claimId: text('claim_id')
    .notNull()
    .references(() => expenseClaims.id),
  expenseDate: text('expense_date').notNull(),
  categoryId: text('category_id')
    .notNull()
    .references(() => expenseCategories.id),
  description: text('description'),
  amount: text('amount').notNull(),
  taxCodeId: text('tax_code_id').references(() => taxCodes.id),
  taxRate: text('tax_rate').notNull(),
  taxAmount: text('tax_amount').notNull(),
  sortOrder: integer('sort_order').notNull(),
})

export const employeeAdvanceSettlements = sqliteTable(
  'employee_advance_settlements',
  {
    id: text('id').primaryKey(),
    advanceId: text('advance_id')
      .notNull()
      .references(() => employeeAdvances.id),
    kind: text('kind').notNull(),
    claimId: text('claim_id').references(() => expenseClaims.id),
    amount: text('amount').notNull(),
    cashAccountId: text('cash_account_id').references(() => chartOfAccounts.id),
    atUtc: integer('at_utc').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    check('employee_advance_settlements_kind_check', sql`${table.kind} IN ('claim','return')`),
  ]
)
