# Architecture

CodeWorks ERP is one Windows app: React screens in a Tauri 2 window, and a backend in
Rust that owns the data and every rule.

| Folder | What it holds |
| --- | --- |
| `src/renderer/` | The React screens and the texts in nine languages |
| `src/shared/` | Types and channel definitions |
| `src-tauri/` | The Tauri shell: window, dialogs, printing, email transport, updates |
| `crates/erp-core/` | The backend: database, access rules, all business logic |
| `crates/erp-bridge/` | A small program that lets the tests drive `erp-core` |
| `drizzle/` | The database migrations, as SQL |
| `tests/` | Tests of the screens, and `tests/parity/` for the channels |

`erp-core` never depends on Tauri. It builds and runs its tests without a window.
`src-tauri` is a Cargo workspace of its own, so `cargo test --workspace` in the repo root
does not build it.

## How a call travels

```
React screen
  -> window.api.<method>(payload)      src/renderer/src/tauri-api.ts
  -> invoke('ipc_invoke', ...)         the one Tauri command
  -> Core::invoke(sender, channel, payload)   crates/erp-core/src/dispatch.rs
```

Each call names a channel, such as `sales:createInvoice`. `Core::invoke` checks, in this
order:

1. The call comes from the main window, not from another page or a frame.
2. The channel exists in `channels.json`.
3. The user is signed in and has the role the channel asks for (`guard.rs`).
4. The company of the session is available.
5. The payload has the right shape (`validate.rs` and `validation/`).

Only then does the handler run. The answer is always `{ ok: true, ... }` or
`{ ok: false, code, message }`. Nothing is written before all checks pass.

`crates/erp-core/channels.json` lists each channel with its policy (`public`,
`authenticated` or `admin`) and its scope (`global` or `company`). `npm run gen:channels`
writes it. Do not edit it by hand.

## Companies

Each company has its own database file with the same tables. Company 1 lives in `erp.db`,
the home file, which also holds the users, the sessions and the list of companies. Company
N lives in `companies/company-N.db`.

For a `company` channel the core opens the file of the company in the caller's session,
and makes it `core.conn` for the length of the call (`company_db.rs`). A handler uses
`core.conn` and needs no company id. The company never comes from the payload. A `global`
channel always runs on the home file.

## The host

The core cannot open a dialog, print, send email or restart the app by itself. It asks a
`Host` (`host.rs`). There are three:

- `TauriHost` in `src-tauri/src/host.rs` is the real one. It locks secrets with Windows
  DPAPI and makes PDFs with WebView2.
- `BridgeHost` in `crates/erp-bridge` gives the tests answers they set beforehand.
- `NoHost` is the default and refuses everything.

A new system feature starts as a method on the `Host` trait.

## Start-up

`src-tauri/src/main.rs` does this before the window opens:

1. Copies the data of version 0.1.0, if there is any and this app's folder was never used
   (`electron_import.rs`). An interrupted copy goes on where it stopped.
2. Finishes or undoes a restore that was cut off, carries out one that was asked for, and
   copies the database if a migration is waiting (`boot::prepare`). A restore swaps the
   databases and the password pepper as one set (`restore/swap.rs`).
   - If `erp.db` is missing from a folder that was used before, the app offers the newest
     backup. It never makes an empty company there.
3. Refuses a database from a newer version (`db_version.rs`).
4. Loads the password pepper, or makes one.
5. Opens the database and applies the migrations (`Core::open`).
6. Adds the starter accounts and creates recurring invoices that are due, for each company
   (`boot::finish`).

If a step fails, the app shows the reason and stops.

A background thread asks every ten minutes whether a backup is due: once 03:00 has passed
since the newest one. The core is held only for the moment it takes to pin the books; copying,
checking and zipping run outside it (`backup/job.rs`), so nobody waits.

## Files in the data folder

An installed app uses `%APPDATA%\com.codeworks.erp.desktop`. A development build uses
`%APPDATA%\com.codeworks.erp.dev`.

| File | Contents |
| --- | --- |
| `erp.db`, `companies/` | The databases |
| `attachments/`, `exports/` | Files added to records, and files the app saved |
| `backups/` | Backup zips, with the password pepper inside, and copies made before a migration |
| `auth-pepper.bin` | The password pepper, locked with DPAPI |
| `offsite-key.bin` | The key for off-site copies, locked with DPAPI |
| `restore-pending.json` | A restore that runs at the next start |
| `restore-stage.json` | A restore under way, so that the next start can finish or undo it |
| `*.bak-pre-restore-*` | Files replaced by the last three restores |
| `backup-status.json` | What was wrong with the last backup; absent when it was complete |
| `backup-work/` | Copies for a running backup, cleared at start |
| `imported-from-0.1.0` | The import from 0.1.0 has been done |
| `logs/main.log` | What happened at start, and errors |

## Rules for backend code

- Money and quantities are `rust_decimal` values, stored as text. Use the helpers in
  `money.rs` and `jsfmt.rs` to round and print them.
- Take the time from `core.now()`, never from the system clock or from SQL. Tests freeze it.
- Use `localtime.rs` for local dates, `sequences::allocate` for document numbers and
  `settings::set_setting` for settings.
- Every change writes to the activity log through `audit::write`. The rows form a hash
  chain, so never change or delete one.
- Secrets pass through the host's `seal` and `unseal` before they reach the disk.

## Tests

| What | Where | Command |
| --- | --- | --- |
| Screens and shared code | `tests/` | `npm test` |
| Rust units | next to the code, and `crates/erp-core/tests/` | `npm run rust:test` |
| Channels, end to end | `tests/parity/` | `npm run test:parity` |

A channel test starts `erp-bridge`, sends real channel calls and reads the database. The
bridge reads one JSON object per line and answers with one. Besides `invoke` it can freeze
the clock, add a user and run SQL; `tests/parity/harness.ts` wraps all of it.
