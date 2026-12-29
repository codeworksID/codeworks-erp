# Rust / Tauri port: how to move a module to the Rust core

> **Kept as history.** The move to Rust is finished, and the Electron app and its
> TypeScript backend are gone. Read [`architecture.md`](../architecture.md) instead. The
> text below still speaks of both backends.

**Status:** the port is complete. `crates/erp-core/src/dispatch.rs` lists every
registry channel in `PORTED`: that's 418 of the 418 channel calls. The registry
has 418 channels (418 in total, 11 of them public). The Rust core owns every
module, so the Tauri app runs every screen on it. The parity suite proves each
channel against the TypeScript backend, so run `npm run test:parity` and read
the result. The differences that remain on purpose are listed under Known
differences kept on purpose; the gaps left for later work are under Gaps inside
the ported set and Known gaps.

## Why

The app's backend was moved from TypeScript to Rust, one module at a time.
The TypeScript code is the answer key: the Rust port has to give the same
answers, so money and security rules can't drift. This guide still tells you
how to move a module and prove the two sides agree.

## Layout

The tree below matches the worktree:

```
Cargo.toml                      workspace (members: crates/erp-core, crates/erp-bridge; exclude: src-tauri)
rust-toolchain.toml             channel = "1.90.0", components = ["rustfmt", "clippy"], profile = "minimal"
crates/erp-core/Cargo.toml      lib crate `erp_core`
crates/erp-core/channels.json   generated (npm run gen:channels)
crates/erp-core/src/lib.rs      pub mod accounting, accounting_reports, assets, attachments, audit, audit_channels, auth, backup, bank, boot, budget, clock, commerce, commission, company, construction, db, delivery, dispatch, error, files, fx, guard, host, import, inventory, jsfmt, localtime, manifest, masters, money, notifications, offsite, offsite_channels, onboarding, party_summary, payroll, pepper, pos, pricing, projects, purchase_requests, purchasing, receipts, recurring, reports, reports_print, restore, sales, schedule, search, sequences, services, session, settings, snapshot, support, trash, ui_locale, users, validate, validation
crates/erp-bridge/Cargo.toml    bin crate `erp-bridge`
crates/erp-bridge/src/main.rs   JSON-lines server around erp_core::Core
src-tauri/                      Tauri shell, its own workspace, not a member
src/renderer/src/tauri-api.ts   window.api over the single `ipc_invoke` command
tests/parity/                    the comparison suite
docs/migrations/tauri-port.md   this guide
```

Two rules about the layout:

- `erp-core` never depends on `tauri` or any other GUI crate. It is a plain
  library, so it compiles and tests on any machine with a Rust toolchain.
- `src-tauri` is its own workspace. Never run `cargo build` inside it on a
  Linux or CI box: it needs GTK and WebKit system packages. Build and check
  it on Windows.

## Shared helpers

Port a channel on top of these before you write new formatting, date or
numbering code.

`crates/erp-core/src/jsfmt.rs` reproduces the JavaScript and decimal.js string
rules the TypeScript services rely on:

- `js_trim(&str) -> &str` trims what `String#trim` trims. Rust's own
  `is_whitespace` also eats U+0085, which JavaScript keeps, and it doesn't
  treat U+FEFF as whitespace, so use `js_trim` for every trimmed field.
- `parse_decimal(&str) -> Result<Decimal, CoreError>` tries
  `Decimal::from_str`, then `Decimal::from_scientific`.
- `decimal_to_string(&Decimal) -> String` is decimal.js `toString()`: plain
  notation between `1e-7` and `1e21`, exponent form outside that range, and
  no trailing zeros.
- `to_fixed(&Decimal, u32) -> String` is `toFixed(dp)`: half away from zero,
  exactly `dp` decimals, and a negative input that rounds to zero keeps its
  sign (`-0.00001` at 4 dp prints `-0.0000`).
- `round_significant(&Decimal, u32) -> Decimal` is the half-up rounding step.
  decimal.js rounds every `plus`, `minus`, `mul` and `div` to 20 significant
  digits, so wrap those results in `round_significant(x, 20)`.
- `locale_compare_ids(&str, &str) -> Ordering` orders ids the way
  `String#localeCompare` does under the root and `en-US` collations:
  punctuation before digits, digits before letters, letters case-insensitively
  with lowercase winning ties.

`money.rs` sits on top of `jsfmt`:

- `to_base(&Decimal, &Decimal) -> Decimal` multiplies, rounds to 20
  significant digits, then to 4 decimals half away from zero.
- `money(&Decimal) -> String` prints a money column with four decimals.

`localtime.rs` turns a `Core::now()` timestamp into local calendar values:
`local_ymd(i64) -> (i32, u32, u32)`, `local_date_string(i64) -> String` and
`local_midnight(i32, u32, u32) -> Option<i64>`. `local_midnight` returns
`None` for a date that doesn't exist and the earliest valid instant when
midnight falls in a DST gap. Never format a date with SQL or `chrono`
directly.

Three cross-module functions hold the shared write paths:

- `settings::set_setting(&Connection, i64, Option<&str>, &str, Option<&str>)
  -> Result<bool, CoreError>` writes the value, audits the change and returns
  whether the value changed. An unchanged value is not written.
- `sequences::allocate(&Connection, i64, Option<&str>, &str)
  -> Result<String, CoreError>` takes the next number for a sequence type and
  updates its row. The customer and supplier create paths allocate their code
  through it.
- `company::get_profile(&Connection) -> Value` returns the seven-key company
  profile that `company:get` and `onboarding:getStatus` share.

`CoreConfig` also carries `backups_dir` (the folder the first-run checklist
counts backup zips in) and `suppress_welcome`.

The base-data modules keep reuse points for the Sales, Purchasing and
Accounting ports: `party_summary.rs` exposes its invoice-settlement and
bill-AP helpers as `pub(crate)`, and `notifications.rs` exposes the open-items
function as `pub(crate)`. Call those instead of copying the queries.

## How a call travels

A call travels like this:

```
React screen
  -> window.api.<method>(payload)          src/renderer/src/tauri-api.ts
  -> invoke('ipc_invoke', { channel, payload })   Tauri command
  -> Core::invoke(&sender, channel, payload) crates/erp-core/src/dispatch.rs
  -> gate        guard.rs   trusted sender, subframe, channel known, session, role
  -> validation  validate.rs  payload shape for that channel
  -> handler     auth.rs / users.rs / ...
```

`src/renderer/src/tauri-api.ts` builds `window.api` from the same method table
the preload uses, so every screen call ends up in one `ipc_invoke` command
and the screens never learn which shell hosts them.

The contract for `Core::invoke` is fixed: it never panics and always returns
an envelope, either `{ ok: true, ... }` or `{ ok: false, code, message }`.
The gate runs before the handler, so every channel gets the access rules
applied first.

Sender identity comes from the window. The shell builds
`Sender { id: 1, trusted: window.label() == "main", subframe: false }`, so
only the window labelled `main` is trusted.

## The comparison suite

Every parity test runs the same scenario against two backends:

| Backend | What it drives |
| --- | --- |
| `ts` | today's TypeScript main process, in-process, behind a mocked `ipcMain` |
| `rust` | the Rust port, through the `erp-bridge` binary over stdin/stdout |

The `ts` backend is the oracle. If the two answers differ, one of them is
wrong, and the TypeScript side is the one that decides.

### Commands

| Command | What it does |
| --- | --- |
| `npm run test:parity` | Builds the bridge, then runs the whole comparison suite |
| `npm run rust:build` | `cargo build -p erp-bridge`, builds the bridge binary only |
| `npm run rust:test` | `cargo test --workspace`, runs the Rust unit and integration tests |

The parity suite has its own Vitest config, `vitest.parity.config.ts`, and
its own run. It is deliberately excluded from `vitest.config.ts`, so the
everyday `npm test` doesn't need Rust installed and stays fast.

```
npx vitest run --config vitest.parity.config.ts                       # everything
npx vitest run --config vitest.parity.config.ts tests/parity/auth.test.ts   # one file
```

### Bridge protocol

This table is the contract the parity harness drives. `tests/parity/harness.ts`
speaks these ops to the bridge over stdin and reads the answers back on
stdout, and the ops cover the whole core.

The bridge reads one JSON object per line on stdin and writes one JSON
object per line on stdout. Every request carries an `id`; every response
echoes it.

```
request  { "id": 1, "op": "invoke", ...fields }
response { "id": 1, "ok": true, "result": <value> }
response { "id": 1, "ok": false, "error": "<message>" }
```

| op | Fields | Result |
| --- | --- | --- |
| `init` | `dbPath`, `migrationsDir`, `pepper`, `argon: {memoryCost, timeCost, parallelism}`, `backupsDir` (optional), `dataDir` (optional) | `null`; runs the start-up backup step, then opens the core |
| `invoke` | `sender: {id, trusted, subframe}`, `channel`, `payload` | the envelope from `Core::invoke` |
| `sql` | `query`, `params` | array of rows |
| `exec` | `query`, `params` | `null`; a SQLite error comes back as `ok: false` |
| `setNow` | `now` (number or null) | `null` |
| `seedUser` | `username`, `password`, `role` | `{ "id": "<id>" }` |
| `resetSessions` | none | `null` |
| `setDialog` | `folder`, `file` (string or null) | `null`; stores the next folder and file answer |
| `setSealing` | `available` (boolean) | `null`; switches the fake sealed store |
| `restartRequests` | none | the restart count as a number |
| `runScheduledBackup` | none | `{ "path": "<snapshot>" }`, or `ok: false` with the core error |
| `catchUpDue` | none | `true` or `false` |
| `shutdown` | none | `null`, then the process exits |
| `setHost` | `openFile` (string or null), `savePath` (string or null), `openPathError` (string) | `null`; stores the next open, save and open-error answers and clears the recorded calls. A missing field means null or an empty string |
| `hostCalls` | none | `{ "openedPaths": [...], "saveDialogs": [{ "defaultPath": ..., "filters": [...] }] }`, in call order |

Any op other than `shutdown` before `init` answers `ok: false`.

### Writing a parity test

Use `describe.each(BACKENDS)` so the same block runs once per backend:

```ts
import { describe, expect, it } from 'vitest'
import { BACKENDS } from './harness'

describe.each(BACKENDS)('my module ($name backend)', (backend) => {
  it('does the thing', async () => {
    await backend.start()
    const res = await backend.invoke('my:channel', { some: 'payload' })
    expect(res.ok).toBe(true)
  })
})
```

`$name` becomes `ts` or `rust`, so a failure names the side that broke.
The backend object gives you `start()`, `stop()`, `invoke()`, `sql()`,
`exec()`, `setNow()`, `seedUser()` and `resetSessions()`.

Drive time through `setNow()`, never through a real wait. The same rule
applies to the TypeScript side: `setNow()` freezes the fake clock there too.

## Porting a module: checklist

1. **Add the module file.** Create `crates/erp-core/src/<module>.rs` and
   declare it in `crates/erp-core/src/lib.rs`.
2. **Add its channels to the ported list** in `dispatch.rs`, then list its
   payload rules in the validation table in `validate.rs`. The
   validation table mirrors the Zod schemas in `src/shared/ipc.ts`.
3. **Reuse the shared helpers.** Use `jsfmt`, `money`, `localtime`,
   `sequences::allocate` and `settings::set_setting`; reuse the
   `party_summary` and `notifications` open-items helpers. Don't write a
   second trim, decimal formatter or local-date conversion.
4. **Copy the SQL text from the TypeScript service unchanged.** Same
   statements, same column order, same transaction boundaries. The
   TypeScript service is the specification.
5. **Take time from `Core::now()`** and ids from `nanoid`. Never read the
   system clock directly and never use SQL `strftime` or `now()` for
   timestamps, or the frozen clock stops working.
6. **Add `tests/parity/<module>.test.ts`** using `describe.each(BACKENDS)`.
   One file per module, named after the module.
7. **Run `npm run test:parity`.** The `ts` half must pass before you
   change anything in the Rust half.

Two details worth knowing:

- The audit trail is not optional. Every mutation appends to `audit_log`
  with a hash chain, and the chain has to verify byte for byte in the
  parity test.
- The password pepper comes from `CoreConfig`, not from the environment.
  The bridge passes it in on `init`; the Tauri shell loads it from the app
  data folder.

## Backups, restore and off-site copies

Backups are the first port that writes beside the live database. The
TypeScript files are the specification: `src/main/backup/snapshot.ts`,
`restore.ts`, `offsite.ts`, `src/main/ipc/restore-handler.ts`,
`src/main/ipc/offsite-handler.ts` and `src/shared/ipc-modules/offsite.ts`.
The Rust side is eight modules: `backup`, `boot`, `host`, `offsite`,
`offsite_channels`, `restore`, `schedule` and `snapshot`.

### Files in the app data folder

The Tauri shell works under the app data folder:

- `backups/` holds snapshot zips named `erp-<stamp>.zip`. A manual snapshot
  gets `-manual` before the extension, and a name that already exists gets a
  `-<n>` suffix. Each zip carries `erp.db` and `manifest.json`, and a
  `<zip>.sha256` sidecar next to it holds the lowercase hex digest.
- `backups/pre-migrate-<stamp>-<ms>.db` is the copy taken before a start-up
  migration changes the database.
- `restore-pending.json` is the marker `restore:request` writes before the
  restart: `snapshotPath`, `requestedAt`, `requestedBy` and, when the sidecar
  exists, `sha256`.
- `restore-last-result.json` holds the outcome of the start-up restore,
  `{"success": true, "at": <ms>}` or
  `{"success": false, "reason": "<text>", "at": <ms>}`.
- `restore-audit-pending.json` carries the restore facts that the next start
  appends to the audit chain, because the swap happens before a connection
  exists.
- `restore-extract/` is the scratch folder for the extracted database.
- `erp.db.bak-pre-restore` and its `-wal` and `-shm` siblings keep the previous
  database after a successful swap.
- `offsite-key.bin` is the recovery key sealed with Windows DPAPI, and
  `offsite-last.json` records the last off-site result.

### Start-up order

`src-tauri/src/main.rs` runs the backup step before it opens the core:

1. `erp_core::boot::prepare(&data_dir, &db_path, &migrations_dir)` reads
   `restore-pending.json`. When the snapshot is a regular file inside
   `backups/`, it checks the archive and manifest digests, the database
   integrity and the ERP table shape, extracts the database, checkpoints the
   live one, moves it to `.bak-pre-restore`, and swaps the restored file in.
   A failure rolls the swap back, writes `restore-last-result.json`, and
   leaves the marker in place so the next start tries again.
2. Still inside `prepare`, a database that has not seen the newest migration
   gets a pre-migration copy in `backups/`.
3. `Core::open` runs, then `attach_data_dir` appends the pending restore audit
   entry, then `set_host` installs the Tauri host.

### The nightly backup

After the window is managed, the shell starts one `std::thread`. It first
checks `Core::catch_up_due`: true when no snapshot exists or the newest one is
more than a day old. On true it calls `run_scheduled_backup` right away. That
method writes an `auto` snapshot and prunes automatic snapshots to the newest
seven. It then copies the snapshot off-site when off-site copies are configured.
The thread then sleeps
`schedule::millis_until_next_local_hour(3)` and repeats, so the backup runs at
03:00 local time and catches up after the PC was off. Failures go to stderr
and the thread keeps going. Scheduled backups are not audited, matching the
TypeScript scheduler.

### Hosts

The core never opens a dialog, asks Windows for a key, or restarts the app
itself. `host::Host` has twelve methods. The six older ones are `pick_folder`,
`pick_backup_file`, `request_restart`, `sealing_available`, `seal` and `unseal`.
The six added for commerce and printing are:

- `pick_open_file(filters)` opens the system open dialog and returns the chosen
  path.
- `pick_save_path(default_path, filters)` opens the Save dialog with the
  default name and folder filled in.
- `open_path(path)` returns an empty string on success, or the error text (the
  Electron `shell.openPath` contract).
- `render_pdf(html)` returns PDF bytes, or a `PdfFailure`: `Load` when the
  document can't be loaded, `Printer` when rendering fails.
- `print_html(html, title, method)` prints a page and reports
  `{success, failure_reason, external}`.
- `downloads_dir()` returns the user's Downloads folder for the Save dialog's
  default path.

Three implementations supply them:

- `NoHost` is what `Core::open` installs. It picks nothing, ignores a restart,
  answers `Secure storage is not available on this PC` for sealing, answers
  `Opening files is not available` for `open_path`, fails PDF rendering with
  `No PDF renderer is available`, and fails printing with
  `Printing is not available`. Parity files without a data folder keep this
  host.
- `BridgeHost` lives in `crates/erp-bridge/src/main.rs` and is driven by the
  parity suite. `setDialog` stores the next folder and file answers, `setHost`
  stores the next open, save and open-error answers and clears the recorded
  calls, `setSealing` switches the fake sealed store, `seal` prefixes the
  plain bytes with `TESTSEAL`, and `restartRequests` counts restarts. Its
  dialog methods return the stored answers; `open_path` records
  the call and answer from the stored state; PDF rendering fails with
  `No PDF renderer is available in the bridge`; printing fails with
  `Printing is not available in the bridge`; `downloads_dir` is `None`.
- `TauriHost` lives in `src-tauri/src/host.rs`. It uses native open, save and
  folder pickers through `tauri-plugin-dialog`, opens files through
  `tauri-plugin-opener`, restarts the app on a 250 ms timer so the reply
  reaches the page first, and seals with DPAPI on Windows. It has no PDF
  renderer yet, so `render_pdf` answers `Printer("PDF rendering is not
  available in the Tauri app yet")`; `print_html` writes a temp HTML file and
  opens it in the default browser.

The bridge ops behind these methods are in the protocol table: `setDialog`,
`setHost`, `hostCalls`, `setSealing`, `restartRequests`, `runScheduledBackup`
and `catchUpDue`. An `init` that carries `dataDir` sets the backups folder to
`<dataDir>/backups`, runs `boot::prepare` before `Core::open`, and installs
`BridgeHost`. The `backupsDir` field is ignored when `dataDir` is present.

### Windows-only checks

`src-tauri` still builds only on Windows. DPAPI sits behind `#[cfg(windows)]`,
so `sealing_available` is false on any other platform and no recovery key can
be sealed there. On Windows the 32-byte key is sealed with `CryptProtectData`
before it reaches disk.

## Ported channels

`crates/erp-core/src/dispatch.rs` lists 418 ported channels in `PORTED`, and
each one has a handler arm. Grouped by module:

- **Accounting (14):** `accounting:closePeriod`, `accounting:createAccount`,
  `accounting:deactivateAccount`, `accounting:getAPAgings`, `accounting:getARAgings`,
  `accounting:getAccountBalance`, `accounting:getClosedPeriod`, `accounting:getJournalEntry`,
  `accounting:getTrialBalance`, `accounting:listAccounts`, `accounting:listJournalEntries`,
  `accounting:postJournalEntry`, `accounting:updateAccount`, `accounting:updateJournalEntry`
- **App (2):** `app:healthcheck`, `app:setUiLocale`
- **Fixed assets (6):** `assets:create`, `assets:dispose`, `assets:get`, `assets:list`,
  `assets:runDepreciation`, `assets:update`
- **Attachments (4):** `attachments:add`, `attachments:delete`, `attachments:list`,
  `attachments:open`
- **Audit log (2):** `audit:entities`, `audit:list`
- **Auth (8):** `auth:autoLogin`, `auth:createInitialAdmin`, `auth:getMode`, `auth:lock`,
  `auth:login`, `auth:logout`, `auth:needsSetup`, `auth:validateSession`
- **Backup (3):** `backup:createNow`, `backup:list`, `backup:prune`
- **Bank (9):** `bank:autoMatch`, `bank:deleteStatementLine`, `bank:importStatement`,
  `bank:listBookLines`, `bank:listStatement`, `bank:match`, `bank:recordFromStatement`,
  `bank:summary`, `bank:unmatch`
- **Budgets (6):** `budget:create`, `budget:delete`, `budget:get`, `budget:list`,
  `budget:saveLines`, `budget:vsActual`
- **Cash accounts (3):** `cashAccounts:create`, `cashAccounts:list`, `cashAccounts:update`
- **Commission (7):** `commission:assignCustomers`, `commission:listSalespeople`, `commission:pay`,
  `commission:report`, `commission:saveSalesperson`, `commission:setInvoiceSalesperson`,
  `commission:voidPayout`
- **Company (2):** `company:get`, `company:update`
- **Construction (6):** `construction:addChangeOrder`, `construction:billDownPayment`,
  `construction:deleteBudgetLine`, `construction:deleteChangeOrder`, `construction:get`,
  `construction:saveBudgetLine`
- **Delivery orders (8):** `delivery:create`, `delivery:delete`, `delivery:get`, `delivery:invoice`,
  `delivery:list`, `delivery:openLines`, `delivery:ship`, `delivery:void`
- **Files (1):** `files:saveAs`
- **FX (4):** `fx:listRates`, `fx:quote`, `fx:refresh`, `fx:setRate`
- **Import (6):** `import:deleteMapping`, `import:listMappings`, `import:pickFile`,
  `import:previewRows`, `import:run`, `import:saveMapping`
- **Inventory (25):** `inventory:createAdjustment`, `inventory:createItem`,
  `inventory:createTransfer`, `inventory:createWarehouse`, `inventory:deleteTransfer`,
  `inventory:getAdjustment`, `inventory:getDefaultWarehouse`, `inventory:getStockCard`,
  `inventory:getStockLevel`, `inventory:getTransfer`, `inventory:issueStock`,
  `inventory:listAdjustments`, `inventory:listItems`, `inventory:listStockLevels`,
  `inventory:listStockMovements`, `inventory:listTransfers`, `inventory:listWarehouses`,
  `inventory:postAdjustment`, `inventory:postTransfer`, `inventory:receiveStock`,
  `inventory:softDeleteItem`, `inventory:updateAdjustment`, `inventory:updateItem`,
  `inventory:updateTransfer`, `inventory:updateWarehouse`
- **Masters (8):** `masters:getCustomerSummary`, `masters:getSupplierSummary`,
  `masters:listCustomers`, `masters:listSuppliers`, `masters:saveCustomer`, `masters:saveSupplier`,
  `masters:softDeleteCustomer`, `masters:softDeleteSupplier`
- **Notifications (1):** `notifications:list`
- **Off-site copies (7):** `offsite:configure`, `offsite:copyNow`, `offsite:disable`,
  `offsite:getStatus`, `offsite:pickBackupFile`, `offsite:pickFolder`, `offsite:restoreFromFile`
- **Onboarding (1):** `onboarding:getStatus`
- **Payroll (16):** `payroll:calculateThr`, `payroll:createEmployee`, `payroll:createLoan`,
  `payroll:createRun`, `payroll:deleteRun`, `payroll:getConfig`, `payroll:getRun`,
  `payroll:listEmployees`, `payroll:listLoans`, `payroll:listRuns`, `payroll:postRun`,
  `payroll:setConfig`, `payroll:updateEmployee`, `payroll:updateLine`, `payroll:voidLoan`,
  `payroll:voidRun`
- **Cashier (POS) (8):** `pos:closeShift`, `pos:currentShift`, `pos:findItems`,
  `pos:listShiftSales`, `pos:listShifts`, `pos:openShift`, `pos:scannerStatus`,
  `pos:sell`
- **Pricing (7):** `pricing:assignCustomers`, `pricing:deleteList`, `pricing:getList`,
  `pricing:listLists`, `pricing:quote`, `pricing:saveList`, `pricing:setItems`
- **Projects (15):** `projects:addExpense`, `projects:billMilestone`, `projects:billProgress`,
  `projects:create`, `projects:deleteTask`, `projects:get`, `projects:issueMaterial`,
  `projects:linkDocument`, `projects:list`, `projects:recordWithholding`,
  `projects:releaseRetention`, `projects:saveTask`, `projects:unlinkDocument`, `projects:update`,
  `projects:voidCost`
- **Purchase requests (11):** `purchaseRequests:approve`, `purchaseRequests:cancel`,
  `purchaseRequests:create`, `purchaseRequests:delete`, `purchaseRequests:getConfig`,
  `purchaseRequests:list`, `purchaseRequests:order`, `purchaseRequests:reject`,
  `purchaseRequests:setConfig`, `purchaseRequests:submit`, `purchaseRequests:update`
- **Purchasing (27):** `purchasing:createDebitNote`, `purchasing:createPurchaseOrder`,
  `purchasing:createVendorBill`, `purchasing:deletePurchaseOrder`, `purchasing:deleteVendorBill`,
  `purchasing:generateBillPdf`, `purchasing:getAPAgings`, `purchasing:getDebitNote`,
  `purchasing:getPurchaseOrder`, `purchasing:getReturnableLines`, `purchasing:getSupplierStatement`,
  `purchasing:getVendorBill`, `purchasing:listBillPayments`, `purchasing:listDebitNotes`,
  `purchasing:listOpenBills`, `purchasing:listPurchaseOrders`, `purchasing:listVendorBills`,
  `purchasing:postDebitNote`, `purchasing:postVendorBill`, `purchasing:recordPaymentMade`,
  `purchasing:recordSupplierPayment`, `purchasing:updatePurchaseOrder`,
  `purchasing:updatePurchaseOrderStatus`, `purchasing:updateVendorBill`, `purchasing:voidDebitNote`,
  `purchasing:voidPaymentMade`, `purchasing:voidVendorBill`
- **Goods receipts (8):** `receipts:bill`, `receipts:create`, `receipts:delete`, `receipts:get`,
  `receipts:list`, `receipts:openLines`, `receipts:receive`, `receipts:void`
- **Recurring invoices (5):** `recurring:create`, `recurring:delete`, `recurring:list`,
  `recurring:runDue`, `recurring:update`
- **Reports (14):** `reports:agingByParty`, `reports:balanceSheet`, `reports:cashFlow`,
  `reports:dashboardSummary`, `reports:exportEfaktur`, `reports:generalLedger`,
  `reports:ppnSummary`, `reports:print`, `reports:profitLoss`, `reports:purchasesBySupplier`,
  `reports:salesByCustomer`, `reports:salesByItem`, `reports:salesByPeriod`, `reports:toPdf`
- **Restore (3):** `restore:lastResult`, `restore:listPending`, `restore:request`
- **Sales (33):** `sales:createCreditNote`, `sales:createInvoice`, `sales:createOrder`,
  `sales:createQuote`, `sales:deleteInvoice`, `sales:deleteOrder`, `sales:deleteQuote`,
  `sales:generateInvoicePdf`, `sales:getARAgings`, `sales:getCreditNote`,
  `sales:getCustomerStatement`, `sales:getInvoice`, `sales:getOrder`, `sales:getQuote`,
  `sales:getReturnableLines`, `sales:listCreditNotes`, `sales:listInvoicePayments`,
  `sales:listInvoices`, `sales:listOpenInvoices`, `sales:listOrders`, `sales:listQuotes`,
  `sales:postCreditNote`, `sales:postInvoice`, `sales:recordCustomerReceipt`, `sales:recordPayment`,
  `sales:updateInvoice`, `sales:updateOrder`, `sales:updateOrderStatus`, `sales:updateQuote`,
  `sales:updateQuoteStatus`, `sales:voidCreditNote`, `sales:voidInvoice`, `sales:voidPayment`
- **Global search (1):** `search:global`
- **Numbering (3):** `sequences:list`, `sequences:peek`, `sequences:update`
- **Services (6):** `services:billRetainer`, `services:billTime`, `services:deleteTime`,
  `services:get`, `services:logTime`, `services:saveMember`
- **Settings (2):** `settings:get`, `settings:set`
- **Support (1):** `support:generateBundle`
- **Trash (2):** `trash:list`, `trash:restore`
- **Users (4):** `users:create`, `users:list`, `users:resetPassword`, `users:update`

That covers the whole registry: platform and auth, base data, backups and
restore, accounting and bank, commerce, operations, reporting and the
payroll, projects, construction and cashier modules. Every call that arrives through the gateway reaches a Rust handler.

## Gaps inside the ported set

Every channel in the registry is in `PORTED`, so no call falls through to a
stub. Two gaps sit inside the ported set:

- **`fx:refresh` has no provider.** The channel is wired like the rest, but no FX rate provider is configured yet: it answers
  `fx_provider_not_configured: no FX rate provider is configured` and writes
  nothing.
- **PDF export falls back to HTML.** The Tauri host has no PDF renderer, so
  `reports:toPdf` writes the HTML fallback to `<data>/exports/<name>.html` and
  answers `no_printers`, and `reports:print` opens that HTML in the default
  browser. Electron renders a PDF and prints through the system dialog. This is
  C6's known gap; the fallback is the designed behaviour in the Tauri app.

The Tauri shell gets no updater in this plan: no auto-updater and no signed
installer. Encrypted pepper storage has no Tauri implementation either, so the
install pepper stays a plain file in the app data folder. The Tauri shell has
no iframe signal yet. All of these are covered under Known gaps.

## Known gaps

These are known, documented on purpose. Each one belongs to a later plan.

- **Tauri gives no iframe signal.** The shell sets `subframe: false` for
  every call, so the "not from a subframe" gate check can't fire in the
  Tauri window. Electron still has that signal.
- **The config-level CSP is null.** The Tauri config sets `security.csp` to
  `null` because the page carries its own CSP meta tag, and
  `vite.tauri.config.ts` widens `connect-src` to include the Tauri IPC
  origin. The meta tag in the page is the policy that applies.
- **The shell is not part of the Linux test run.** `src-tauri` needs GTK and
  WebKit, so it stays out of the workspace and is built on a Windows PC.
  `npm test` and the parity suite never compile it.
- **The Tauri app keeps its own database.** It opens `erp.db` in the app
  data folder, separate from the Electron app's database. The two apps do
  not share data.
- **The install pepper is a plain file** in the app data folder, readable
  by the user. Windows-protected storage is left to a later plan.
- **The Tauri window does not apply the saved UI language at start.**
  `app:setUiLocale` stores the choice like the Electron app, but the shell
  does not apply the saved value when the window opens. This is the B10
  known gap and belongs to a later plan.

### Accepted differences

The backup port accepts these differences from the Electron app on purpose:

1. `FOLDER_NOT_WRITABLE`: the text after `Cannot write to <dir>: ` is the
   operating-system message of each runtime, so the two apps word the same
   failure differently.
2. A `.erpbak` whose scrypt `N` isn't a power of two makes Rust answer
   `NOT_A_BACKUP` / `Unsupported backup settings`; TypeScript answers
   `OFFSITE_FAILED` with Node's scrypt message.
3. A restore zip that can't be read always reports `corrupt_snapshot`.
   TypeScript reports a few uncommon zip-library messages as raw text.
4. SQLCipher-encrypted Electron snapshots are refused as `corrupt_snapshot`,
   because the port has no SQLCipher. The Electron app's optional
   encrypted-database mode has no Tauri counterpart.
5. After a restore request the Tauri app restarts itself; Electron quits.
6. Timestamps that the TypeScript app takes from `Date.now()` inside channels
   are whole seconds times 1000 in Rust; the start-up step uses real
   milliseconds.
7. An `.erpbak` is encrypted and decrypted in memory, because the aes-gcm
   crate doesn't stream.
8. Rust refuses scrypt settings that need more than 256 MiB (`128 * N * r`)
   with `Unsupported backup settings`. Both apps write N=32768, r=8 (32 MiB);
   TypeScript would try up to 2 GiB.
9. `parse_snapshot_name` refuses impossible dates that TypeScript's
   `Date.UTC` rolls over, and same-second copies sort by byte order instead of
   `localeCompare`. The order is the same for these ASCII names.

## Known differences kept on purpose

These behaviours match the TypeScript backend on purpose. Most are quirks of
the current app; the port copies them so the two backends stay interchangeable.
The host and bridge notes cover the runtime differences the shell can't hide.
Fixing any of them needs its own plan and a parity change.

**Accounting**

- `getClosedPeriod` is admin-only.
- `closePeriod` accepts impossible months such as `2027-13-01` and stores them
  verbatim; the lock rolls the month over.
- IDR lines ignore a supplied `fxRateLocked`.
- FX is resolved before the other checks. On an update with no `tsUtc` the rate
  is taken at the current time.
- `listJournalEntries` by document ignores `docType` when matching.
- Sums are rounded to 20 significant digits.
- Editing a bank-matched entry gives `ACCOUNTING_INVALID_INPUT` / `FOREIGN KEY
  constraint failed`.
- The AR/AP anchor name match is loose (`'%ar %'`).
- `createAccount` stores `created_by_user_id` NULL.
- There are no type-change, parent-cycle or parent-existence checks.
- An empty update still audits.

**Bank and cash accounts**

- Deactivating 1100 or 1110 commits, then breaks the module.
- Sub-unit amounts are stored as `0.0000`.
- Balances are REAL sums with no FX.
- Void detection is not scoped to the account.
- autoMatch is greedy.
- Matches to deleted entries remain.
- Imports into an inactive cash account are allowed.
- An empty update audits; match, unmatch, autoMatch and delete write no audit
  row.

**Trash and audit log**

- Trash errors are `{ok:false, error:<message>}` with no `code`.
- `trash:list` with `entity: ''` lists every kind.
- A purchase order restores even when its supplier is deleted.
- Audit filters don't escape LIKE wildcards.
- The audit handler decides from the token in the payload, not the window: an
  admin window that sends a staff token gets `forbidden`.
- Blank filters and a `fromUtc` or `toUtc` of 0 are ignored.

**Attachments and files**

- Any signed-in user may list and open any attachment; only the uploader or an
  admin may delete one.
- A save dialog's default path is the Downloads folder plus the file name, and
  base64 decoding is the lenient Node kind (missing padding, whitespace and
  base64url characters accepted).

**Inventory**

- Items, receives and issues store `created_by_user_id` NULL.
- `'-0'` passes the schema and is negative to decimal.js.
- A refused receive or `createWarehouse` still creates MAIN, and
  `getDefaultWarehouse` can create MAIN as a second default.
- Quantities below 0.00005 store `0.0000`; issuing 1.00005 from 2 leaves a
  level of 1.0000 and a movement of 1.0001.
- Levels include deleted items, and `warehouseId: ''` means all warehouses.
- `createTransfer` accepts an inactive item that `updateTransfer` refuses.
- A non-draft document answers INVALID_STATUS for `update`, `postAdjustment`
  and `postTransfer`, and NOT_DRAFT for `update` and `deleteTransfer`.
- Service-item failures and foreign-key errors come back as `internal_error`;
  drafts have no owner check.

**Pricing and commission**

- `saveList` with `id: ''` inserts an empty-id row and then fails the audit; the
  row stays.
- `assignCustomers` with `priceListId: ''` stores it unchecked.
- `deleteList` unlinks customers without touching `updated_at`.
- An unknown cash code still registers 1100 and 1110; an inactive 1110 fails
  every payout with ACCOUNT_INVALID.
- `listSalespeople` returns `customerIds` in rowid order.

**Reports and budgets**

- Cash flow on an empty chart lists no cash accounts the first time.
- Budget actuals include inactive accounts, list totals count them, and the
  grid hides them.
- A rate stored `'11.00'` counts as 11.
- A free-only invoice is neither exported nor skipped.
- Two exports in the same millisecond overwrite one file and write two audit
  rows.
- A skip entry without a detail omits the `detail` key.
- The first week bucket may start before `from`.
- A `reports:toPdf` call on the Tauri host writes the HTML fallback instead of
  a PDF (C6, described under Gaps inside the ported set).

**Fixed assets**

- A refused funding code still registers Kas/Bank.
- An inactive 1100 gives ACCOUNT_INVALID instead of `invalid_funding_account`.
- An unfunded asset may be dated in a closed period.
- A run-ahead monthly charge leaves the last month unposted (0.09 over six
  months posts five rows), and disposal doesn't reverse later months.
- Proceeds with more than 4 dp throw `unbalanced_journal`.
- A disposed asset can be renamed, and an empty update still writes and audits.

**Payroll**

- `postRun` looks up the payroll accounts while building the lines, so an
  inactive payroll account answers ACCOUNT_INVALID before the period lock.
- Leave years and every period bound use local time.
- BPJS, PPh and THR maths is copied exactly; the corners file pins it.

**Purchasing**

- Sending a PO overwrites `issuedAtUtc` with the send time.
- Legacy header-only PO tax uses `|total - subtotal|`; a header-only update
  keeps the old lines; `lines: []` falls back to header totals.
- A void bill still blocks `deletePurchaseOrder`, and voiding a bill leaves its
  PO `billed`.
- `updateVendorBill` re-inserts lines with new ids.
- The ledger books stored 4-dp line costs.
- A zero-value bill can't be posted.
- A debit note may exceed the balance; it is clipped to 0 and the bill becomes
  paid.
- `getReturnableLines` answers for drafts.
- Paid-to-posted flips write no bill audit.
- An explicit `cashAccountCode` creates the cash-account rows.
- Known gap: a failed vendor-bill or debit-note post can leave the lazily
  created accounts and the default warehouse behind in Rust, where the
  TypeScript transaction rolls them back. The seeding path runs before the
  document transaction; plan follow-up 23 tracks the fix.

**Sales**

- An unchanged `updateInvoice` re-inserts lines and audits.
- `voidInvoice` keeps the sales order linked; deleting a draft releases it.
- Voiding a paid invoice gives `SALES_INVOICE_VOIDED`.
- `invoice_has_no_lines` maps to SALES_NOT_FOUND.
- `getReturnableLines` answers drafts, and a repeated item takes the first
  line's price.
- The statement ignores `customers.deleted_at`.
- 20-digit precision gives `.7504` for `123456789012345.0003 * 1.15`.
- `'-0'` is refused as `invalid_unit_price: -0`.
- An item deleted after its draft fails at post with `item_not_found`.
- `updateQuoteStatus` and `updateOrderStatus` ignore `deleted_at`.

**Import**

- A dry run still writes the failed-row CSV.
- `run` ignores `fileFormat`; `previewRows` trusts it.
- The XLSX preview limit counts blank rows.
- The XLSX grid follows the declared `!ref` origin, so both `pickFile`
  headers and `previewRows` match SheetJS for A1- and B2-anchored sheets
  (probed: B2, B3, widened `!ref`, blank first column, blank first row,
  empty sheet, and BIFF `.xls`).

**Goods receipts and purchase requests**

- The receive audit's "before" re-reads lines after the transaction; the update
  audit's "before" is the old header with the new lines.
- Auto-approve writes no audit, leaves `decided_by` null, and sets
  `decision_note 'auto'`.
- Omitting note or `neededByUtc` on update clears it.
- `order` has no ownership check.
- A USD supplier gets rupiah estimates as USD prices.
- A zero-value receipt can't be received.
- `openLines` on an unknown PO returns `[]`.
- Quantity rounding to `0.0000` is kept.
- A negative average cost fails `invalid_cost: undefined`.
- Drafts count as received in `done`; receipts have no owner.

**Delivery and recurring invoices**

- The ship audit's "before" carries the shipped unit costs.
- A zero-cost shipment fails `line_must_be_single_sided`.
- `delivery:invoice` writes no delivery audit row.
- Monthly drift runs 31 Jan to 28 Feb to 28 Mar.
- `openLines` ignores the order's status.

**Projects, construction and services**

- `construction:get` checks neither existence nor kind and returns an empty
  RAB.
- `deleteBudgetLine` and `unlinkDocument` answer ok when nothing matched.
- Change-order numbers repeat after a delete.
- Voiding issued stock reverses the 2-dp ledger amount but returns stock at the
  4-dp cost.
- `releaseRetention` doesn't require an active project.
- Saving a task resets `dueDate` and `isMilestone` when they're omitted.
- `addExpense` and `issueMaterial` audit rows store the raw request.
- Services `get` never checks the project, and amounts use the current rate
  even when billed.
- Zero-rate time stays unbilled.
- `billTime` creates PROJ-JASA and its audit even on `nothing_to_bill`.
- `saveMember` ignores `isActive` on create, and an omitted `isActive` on
  update reactivates the member.
- `id: ''` creates.

**Cashier (POS)**

- Shifts have no owner: any user may sell into, read or close another
  cashier's shift.
- `findItems` ignores barcodes in the contains search, sorts by binary name,
  and sums stock as REAL.
- `sell` checks `other_exceeds_total` and `cash_short` after posting, so the
  whole sale rolls back, including the POS-UMUM customer and the invoice
  number.

**Host and bridge**

- The bridge CLI, `NoHost` and `TauriHost` differ only in how they answer the
  host calls. The bridge records dialog answers for the parity suite and fails
  printing with `Printing is not available in the bridge`; the Tauri host uses
  native dialogs and opens printed HTML in the default browser.
- PDF rendering fails in all three implementations. `NoHost` and `BridgeHost`
  report a load failure; `TauriHost` reports `no_printers`, which makes
  `reports:toPdf` write the HTML fallback.
- `setHost` and `hostCalls` exist for the parity suite only. The Tauri shell
  calls the host directly, and every bridge op except `shutdown` answers
  `not initialized` before `init`.

## Phase map

The full port ran in six phases. Every phase is done: phase 1 was the
accounting plan, and phases 2 to 6 shipped together in plan
`tauri-port-remaining`, after its row 2 landed the shared layer, host services
and routing. Phase totals cover the 258 channels those plans ported; the
foundation plan had already ported 48 more: app 2, auth 8, users 4, settings 2,
company 2, sequences 3, fx 4, masters 8, notifications 1, onboarding 1, search
1, backup 3, offsite 7 and restore 3. When the project went open source, the 6
`license:*` and 2 `store:*` channels were removed, leaving 298. Twelve global
channels (region, tax codes, currencies and updates) were added later, taking
the registry to 310. Twenty stock-tracking channels (lots, landed costs and
reorder) then took it to 330. Sixteen manufacturing channels (bills of materials, work orders and the production plan) then took it to 346. Twelve e-invoicing and email channels then took it to 358.
Twenty-six CRM, employee-link and attendance channels then took it to 384. Twenty-five leave, expense-claim and advance channels then took it to 409. Five company channels (list, switch, create, rename, remove a member) then took it to 414. The till's scanner status then took it to 415. Three recovery-code channels then took it to 418.

| Phase | Channels | Why this order |
| --- | --- | --- |
| 1 (done) | accounting 14, bank 9, cashAccounts 3, license 6, app:setUiLocale 1, support:generateBundle 1 = 34 | Every later module posts journals (`postJournalEntry`, `assertPeriodOpen`). |
| 2 (done) | inventory 25, services 6, import 6 = 37 | Stock posts journals and uses numbering; purchasing and sales need it. |
| 3 (done) | purchasing 27, receipts 8, purchaseRequests 11 = 46 | Needs inventory and the ledger. |
| 4 (done) | sales 33, delivery 8, pricing 7, commission 7, recurring 5 = 60 | Needs inventory, the ledger and bank. |
| 5 (done) | reports 14, budget 6, assets 6, trash 2, audit 2, attachments 4, files 1 = 35 | Reports read every module; trash restores every module's rows. |
| 6 (done) | payroll 16, projects 15, construction 6, pos 7, store 2 = 46 | Need sales, bank and the ledger. |

## Running the Tauri app on Windows

The Tauri shell builds and runs on Windows. It needs a Windows PC with:

- Node.js 20+ and npm
- Rust 1.90.0 (the version pinned in `rust-toolchain.toml`), with the
  `rustup` toolchain manager
- the MSVC build tools and the Windows SDK
- WebView2 runtime (preinstalled on current Windows 10 and 11)
- the Tauri CLI, already in `devDependencies` as `@tauri-apps/cli`

Then:

```
npm install
npm run tauri dev
```

`npm run tauri dev` starts the renderer with `vite.tauri.config.ts` and opens
the Tauri window. The shell talks to the Rust core through one Tauri command,
so no part of the React code changes.

Every screen works. The Rust core answers all 418 channel calls, so the
dashboard, sales, purchasing, inventory, payroll, reports, projects and the
cashier run on the port the same way they run in the Electron app.

One behaviour differs. The Tauri host has no PDF renderer yet:
`reports:toPdf` writes the HTML fallback to `<data>/exports` and reports
`no_printers`, and a print request opens that HTML in the default browser.
Everything else, including backups and the nightly schedule, runs
through the core.
