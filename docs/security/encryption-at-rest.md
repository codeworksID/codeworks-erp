# Encryption at Rest: V1 Decision + Migration Path

**Last verified:** 2026-09-06 · App version 0.1.0 · SQLite via `better-sqlite3 12.10.0`

CodeWorks ERP V1 ships with an **UNENCRYPTED** SQLite database. That is a
deliberate decision, not an oversight. This document explains why,
describes the threat model encryption actually defends against, and gives
the exact opt-in path to SQLCipher for the installs that need it — via the
one-shot wizard at `scripts/migrate-to-encrypted.ts`.

> ⚠️ **Losing the passphrase loses everything.** SQLCipher has no recovery
> key, and the passphrase is never stored anywhere by the app. There is no
> "forgot my passphrase" flow, no support backdoor, and no way to decrypt
> without the exact bytes. **Keep the passphrase in a password manager, keep
> a snapshot backup taken BEFORE the swap, and test that the encrypted file
> opens once before deleting the rollback copy.** This is the intentional
> trade-off of encryption at rest, not a bug.

- [The V1 default: unencrypted SQLite](#the-v1-default-unencrypted-sqlite)
- [Threat model: what encryption does and does not stop](#threat-model-what-encryption-does-and-does-not-stop)
- [When encryption matters (and when it does not)](#when-encryption-matters-and-when-it-does-not)
- [The upgrade path: SQLCipher via better-sqlite3-multiple-ciphers](#the-upgrade-path-sqlcipher-via-better-sqlite3-multiple-ciphers)
- [Env contract](#env-contract)
- [The migration wizard](#the-migration-wizard)
- [Rollback](#rollback)
- [What changes in the app when you opt in](#what-changes-in-the-app-when-you-opt-in)
- [OWASP MASVS reference](#owasp-masvs-reference)

## The V1 default: unencrypted SQLite

V1 opens `userData/erp.db` as a plain SQLite file in WAL mode
(`src/main/db/connection.ts` — `initDb` + the pragma trio `WAL` /
`foreign_keys = ON` / `synchronous = NORMAL`). No key, no cipher, nothing
between the data and anyone who can read the file.

Why this is the right V1 default:

1. **The app is a single-workstation ERP for SMBs.** The realistic
   adversary (see the threat model below) does not change whether the
   numbers in the file are readable.
2. **Backups stay simple.** The nightly snapshot (`db.backup()`, the
   `sqlite3_backup` API) and the manual export both produce a single
   portable file that any SQLite tool can open. The restore flow verifies
   a candidate file with `PRAGMA integrity_check` before swapping it in —
   all of that works with zero passphrase plumbing when the file is
   plaintext. A plain file is also what a support engineer can open to
   diagnose a customer issue.
3. **The native dependency stays stock.** `better-sqlite3` is rebuilt
   against Electron's ABI at packaging time. The SQLCipher-capable fork
   (`better-sqlite3-multiple-ciphers`) is a drop-in replacement, but it is
   an extra native build to maintain, and V1 does not need it by default.
4. **Passphrase management is a real cost.** Encryption at rest only helps
   if the passphrase is strong AND safely stored. A weak passphrase or a
   post-it note makes the encryption theater; a lost passphrase is data
   loss. V1 does not impose that burden on operators who do not need it.

Encryption at rest is **opt-in**, default OFF. The rest of this document is
the exact path to turn it on.

## Threat model: what encryption does and does not stop

Encryption at rest protects the file when the app is **not running and the
machine is not unlocked**. It does nothing against a running, unlocked app,
because the running app holds the key in memory and serves the data through
its own UI.

Two operator scenarios bracket the decision:

**Scenario A — an unlocked, unattended laptop.** An operator steps away
from the desk, the session is live, and someone with physical access sits
down. The data is readable through the open ERP window regardless of any
disk encryption. SQLCipher does not help here. What helps: locking the
screen, session timeouts, and the app's own login gate. This is the common
SMB failure mode.

**Scenario B — an adversary with the disk (or a copy of the file).** The
laptop is stolen, sent for repair, or disposed of; the disk image is read
by someone who was never an authorized user. If the OS disk is not
encrypted (BitLocker off, or the file was copied to a USB stick), the
`erp.db` file yields every customer, price, stock level, and invoice in the
ERP — including password hashes (argon2id, which is slow to brute-force,
but the inventory/sales/purchasing/accounting data is plaintext and
immediately readable). SQLCipher is exactly the defense for this scenario.

**What SQLCipher also does not stop:** a keylogger on the machine (it reads
the passphrase when typed or the passphrase file when the app reads it),
malware running as the same user (it can read the file through the app's
own open handle), or an adversary who steals the machine while the app is
running with the passphrase file present. Encryption at rest is one layer,
not a silver bullet.

## When encryption matters (and when it does not)

Encryption at rest earns its keep when **Scenario B is realistic and the
OS disk is not already protecting the data**:

- **Turn it on** when the device roams (sales visits, home office), when
  the disk has no full-disk encryption, when the data would be damaging if
  a lost device were imaged, or when a customer contract or local
  regulation (e.g. Indonesia's UU PDP for personal data) requires
  protecting stored data.
- **You can skip it** when the workstation never leaves the office, the OS
  disk is BitLocker/FileVault-encrypted (the file is already protected at
  rest by the OS), and the realistic threat is Scenario A, which SQLCipher
  does not address anyway.
- **Remember the interactions:** the backup snapshots and the manual
  exports must be protected too. A SQLCipher-encrypted live DB whose
  nightly snapshot lands on an unencrypted USB stick has moved the problem
  to the stick. An encrypted DB does not make an unencrypted backup
  obsolete — it makes the *backups* the thing worth protecting.

OWASP MASVS classifies this under **MASVS-STORAGE-1** ("the app must
prevent access to sensitive data at rest"). The V1 posture is a documented,
risk-based exception: the storage is the operator's own workstation, the
data is protected by the OS login and (optionally) OS disk encryption, and
encryption of the app file is offered as the opt-in hardening path below.

## The upgrade path: SQLCipher via better-sqlite3-multiple-ciphers

The app swaps SQLite engines through a single seam, `initDb` in
`src/main/db/connection.ts`. The fork
[`better-sqlite3-multiple-ciphers`](https://github.com/m4heshd/better-sqlite3-multiple-ciphers)
is a drop-in better-sqlite3 replacement compiled with
[SQLite3MultipleCiphers](https://github.com/utelle/SQLite3MultipleCiphers)
— same `Database` class, same `prepare/run/get/all`, `transaction`,
`pragma`, and `backup` APIs, plus a `key()`/`rekey()` helper.

This project pins the **SQLCipher dialect** (`cipher='sqlcipher'`,
`legacy=4`) rather than the fork's default sqleet, so files stay
interoperable with SQLCipher tooling (DB Browser for SQLite, SQLiteStudio).

The wizard converts an existing plain DB in place. The app-side wiring the
wizard prints is already implemented in `connection.ts`: set the two env
vars below and `initDb` opens through the fork and applies the key BEFORE
the pragma trio. Installing the fork is an operator/developer action, not a
V1 dependency:

```
npm install better-sqlite3-multiple-ciphers
npm run rebuild:native        # after swapping the import target
```

Until you run the wizard AND set the env, nothing about the running app
changes — V1 stays unencrypted.

## Env contract

Two environment variables, read at `initDb` time, both documented in
`src/main/db/connection.ts` (`loadCipherEnv`):

| Variable | Meaning |
| --- | --- |
| `ERP_DB_CIPHER` | `1` turns encryption on. Anything else (or unset) = plaintext default. |
| `ERP_DB_PASSPHRASE_FILE` | Path to a file whose first line is the passphrase. |

Rules that matter:

- **The passphrase comes from a file, never argv and never an env value.**
  A passphrase on the command line leaks through `ps`; one in the
  environment leaks to every child process. The file is read once at boot.
- **A requested-but-unconfigured cipher is an error, not a fallback.**
  `ERP_DB_CIPHER=1` with a missing/unreadable/empty passphrase file makes
  `initDb` throw. An encrypted install must never silently degrade to
  plaintext because the passphrase file vanished.
- **The file is read once per process.** The app does not watch it, does
  not cache it across restarts, and does not require it to persist after
  boot (an operator may delete it post-boot on a deployment that allows
  that — but then the passphrase must live in a password manager, because
  the next boot needs it again).
- **Passphrases with spaces are fine.** Only one trailing newline
  (`\n` / `\r\n`) is trimmed, never surrounding whitespace. Write the file
  with `echo -n` or an editor that does not append a newline if you want
  the passphrase byte-exact.
- **Where the file lives matters.** Put it outside `userData` (e.g. a
  removable drive kept separate, or a per-user secrets path) so a disk
  image that steals `erp.db` does not also steal the passphrase next to it.
  `chmod 600` it where the OS allows.

How the app actually opens an encrypted DB (`openCipherDatabase`):
`new Database(path)` → `PRAGMA cipher='sqlcipher'` → `PRAGMA legacy=4` →
`db.key(Buffer.from(passphrase))` → then the normal pragma trio. The key is
passed as a raw byte buffer through the fork's `key()` helper — never
interpolated into a `PRAGMA key = '...'` string — so quoting bugs cannot
corrupt the key and the passphrase never appears in an error message.

## The migration wizard

`scripts/migrate-to-encrypted.ts` is the supported plain → encrypted
converter. It is a standalone `tsx` script; the app must be **closed** while
it runs:

```
npx tsx scripts/migrate-to-encrypted.ts --db <path> --passphrase-file <file> [--dry-run]
```

Run `--dry-run` first: it opens the source read-only, runs
`PRAGMA integrity_check`, and prints the per-table row-count plan and the
exact files it will create — without creating, renaming, or deleting
anything.

An install with several companies also has `companies/company-<N>.db` files.
The wizard finds them next to `<path>` and converts them with the same
passphrase. It swaps nothing until every file is copied and verified, and a
failed swap puts the plain files back.

The real run executes this pipeline, each step verified before the next
touches the live file:

1. **Open the plain DB read-only** and verify `integrity_check = ok`.
2. **Read the passphrase from the file** (never argv).
3. **Create the ciphered sibling** (`<db>.cipher`) with
   `better-sqlite3-multiple-ciphers`: the file is created empty, keyed
   first, then every table's own `CREATE TABLE` DDL is replayed
   byte-for-byte and all rows are copied inside one transaction — indexes
   and triggers included, and Drizzle's `__drizzle_migrations` bookkeeping table too, so
   the schema version travels. The copy runs with foreign keys off (tables
   copy in alphabetical order, independent of their FK graph) and is then
   checked with `foreign_key_check` + `integrity_check`.
4. **Verify per-table row counts match** between source and cipher, and
   prove the cipher file refuses its first read **without** the passphrase
   (if an unkeyed handle reads, the encryption step silently failed and the
   wizard aborts).
5. **Atomic swap:** rename `<db>` → `<db>.plain` (the rollback copy), then
   `<db>.cipher` → `<db>`. If the second rename fails, the original is
   renamed straight back — all-or-nothing.
6. The wizard prints the exact env block to start the app with
   (`ERP_DB_CIPHER=1`, `ERP_DB_PASSPHRASE_FILE=...`) plus the
   post-migration checklist.

If `better-sqlite3-multiple-ciphers` is not installed, the wizard exits
non-zero with the install command and points at this document — it never
half-runs.

Exit codes (stable, wrap-able): `0` success · `1` usage · `2` cipher
package not installed · `3` migration failed (nothing was renamed).

The full pipeline — including the row-count check per table, the
unkeyed-refusal proof, and the atomic rename — is locked by
`tests/migrate-encrypted.test.ts`, which also asserts that the wizard's
table list is exactly the app's real schema tables (27 today), so this
document's claims cannot drift from the script's behavior.

## Rollback

Two different rollbacks, for two different failure points:

**Rollback the swap (the plain file still exists).** The wizard keeps the
original as `<db>.plain`. To go back: stop the app, delete the encrypted
`<db>`, rename `<db>.plain` back to `<db>`, and unset `ERP_DB_CIPHER`.
The schema and data are identical — nothing else changed. Keep `<db>.plain`
until the encrypted boot has been verified once; the wizard's output tells
you to delete it.

**Rollback after the plain file is gone.** The encrypted file is the only
copy. Without the passphrase you cannot decrypt it; the only way back is a
snapshot taken before the swap (Settings ▸ Backup). This is precisely why
the warning at the top of this document exists. **A lost passphrase with no
backup is total data loss, and that is the intended security property.**

## What changes in the app when you opt in

- `initDb` reads the env, opens through the fork, applies the key first.
- Everything else — schema, SQL, services, WAL, migrations, the IPC
  boundary — is untouched.
- **Snapshots and restore need the passphrase too.** `db.backup()` on an
  encrypted source produces an encrypted file. The restore flow
  (`src/main/backup/restore.ts`) opens candidate files directly with
  `new Database(...)` + `PRAGMA integrity_check`; in cipher mode that
  module must apply the same key before it can verify a snapshot. Wiring
  that is part of the opt-in change, not V1.
- **The renderer never sees the key.** The passphrase file is read in the
  main process only; nothing crosses the IPC bridge.
- **The upgrade is one-way in practice.** Decrypting again (encrypted →
  plain) is possible via the fork's `rekey`/decrypt path but is not
  provided by the wizard — V1 treats encryption as a hardening step you
  take deliberately and keep.

## OWASP MASVS reference

- **MASVS-STORAGE-1** ("sensitive data at rest must be protected"):
  V1's posture is a documented risk decision — local single-workstation
  data, OS login + optional OS disk encryption, with app-level encryption
  as the explicit opt-in path above. The wizard + env contract is the
  STORAGE-1-hardened configuration for deployments that require it.
- The data this ERP holds is not credentials-only: inventory, sales,
  purchasing, and accounting records are business-sensitive in their own
  right. Password hashes are argon2id (peppered) regardless of file
  encryption; file encryption adds protection for the business data around
  them.
