# SQLite Encryption Upgrade (SQLCipher)

> **For version 0.1.0 only.** This page describes the Electron app. Version 0.2.0 has no
> encrypted database mode, and the script and files named here are gone. See
> [encryption at rest](../security/encryption-at-rest.md) for what protects the data now.

**Last verified:** 2026-09-06 · App version 0.1.0 · `better-sqlite3 12.10.0`

V1 ships with an **UNENCRYPTED** SQLite database. This document is the
operator/developer path for moving a real installation to SQLCipher via
`better-sqlite3-multiple-ciphers`, and it references the concrete one-shot
migration script `scripts/migrate-to-encrypted.ts` (plan todo 40) as the
canonical implementation.

> ⚠️ **Losing the passphrase loses everything.** SQLCipher does not store a
> recovery key, and the passphrase is never written to disk. There is no
> "forgot my passphrase" flow, no support backdoor, and no decryption
> without the exact bytes. Keep the passphrase in a password manager or a
> safe, and test opening a backup copy once before you convert the live
> file. This is an intentional trade-off, not a bug. See
> `docs/security/encryption-at-rest.md` for the threat model and the
> decision rationale.

- [What changes and what does not](#what-changes-and-what-does-not)
- [Step 1 — Install `better-sqlite3-multiple-ciphers`](#step-1--install-better-sqlite3-multiple-ciphers)
- [Step 2 — Swap the connection module](#step-2--swap-the-connection-module)
- [Step 3 — One-shot migration script (plain → cipher)](#step-3--one-shot-migration-script-plain--cipher)
- [Worked example: convert a demo database](#worked-example-convert-a-demo-database)
- [Rollback](#rollback)
- [Threat model summary](#threat-model-summary)

## What changes and what does not

The schema, the raw SQL in every service, the singleton discipline, WAL,
snapshot/restore, and the migration replay all stay identical. Encryption
only changes **which native library opens the file** and **the pragma
sequence applied after open**.

This works because `better-sqlite3-multiple-ciphers` is a drop-in fork of
`better-sqlite3`: same `Database` class, same `prepare/run/get/all`,
`transaction`, `pragma`, and `backup` APIs. When the library is built
against SQLCipher, opening a database without a key is a no-op (plaintext
files still open fine, keyed files refuse), and passing the key via
`db.pragma("key = ...")` activates the cipher.

Files that matter for the swap:

| File | Role in the swap |
| --- | --- |
| `src/main/db/connection.ts` | The single place that opens the DB (`initDb`), applies the pragma trio, and resolves the native addon (`resolveNativeBinding`). Swap target. |
| `src/main/index.ts` | Boot order: `initDb(dbPath)` → `applyMigrations` → seeds. Reads the DB path from `app.getPath('userData')`; owns the env wiring if you gate encryption there. |
| `src/main/backup/snapshot.ts` | `db.backup(dest)` — works unchanged on a ciphered source (the backup folds WAL + cipher into a single keyed file). |
| `src/main/backup/restore.ts` | Opens candidate files directly with `new Database(...)` + `PRAGMA integrity_check`. Must learn the passphrase before it can verify a keyed snapshot. |
| `scripts/migrate-to-encrypted.ts` | The reference one-shot plain → cipher converter (plan todo 40). |

## Step 1 — Install `better-sqlite3-multiple-ciphers`

The package is an npm fork maintained at
<https://github.com/m4heshd/better-sqlite3-multiple-ciphers>. Install it as
the replacement for `better-sqlite3`:

```
npm install better-sqlite3-multiple-ciphers
npm uninstall better-sqlite3
```

Then rebuild the native addon against Electron's ABI (the same step the
existing `rebuild:native` script does for better-sqlite3):

```
npm run rebuild:native   # = electron-rebuild -f -w better-sqlite3
```

Update the `rebuild:native` script in `package.json` so it targets the new
package name:

```
"rebuild:native": "electron-rebuild -f -w better-sqlite3-multiple-ciphers",
```

Source-level, the import changes in exactly one module:

```ts
// src/main/db/connection.ts
import Database from 'better-sqlite3'
// becomes
import Database from 'better-sqlite3-multiple-ciphers'
```

and in the two file-level openers that do not route through `connection.ts`:

- `src/main/backup/snapshot.ts` — only as a TYPE import for
  `Database.Database` parameters; no code change needed if you keep the
  type import pointing at the replacement package.
- `src/main/backup/restore.ts` — `import Database from
  'better-sqlite3'` becomes the ciphered build (see Step 2 for the key
  wiring).

`drizzle-orm/better-sqlite3` works against the replacement unchanged: it
accepts any object with the better-sqlite3 `prepare` interface, which the
fork preserves. `drizzle-kit` CLI migration generation is unaffected (it
never opens the app DB with a cipher).

## Step 2 — Swap the connection module

`initDb` in `src/main/db/connection.ts` currently does:

```ts
const db = new Database(dbPath, { nativeBinding: resolveNativeBinding() })

db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
db.pragma('synchronous = NORMAL')
```

Encrypted, the same function must run the SQLCipher key pragma FIRST, then
the existing trio:

```ts
// Inside initDb, after `new Database(...)`:
if (process.env.ERP_DB_CIPHER === '1') {
  const passphrase = loadPassphrase()          // read ERP_DB_PASSPHRASE_FILE
  db.pragma(`key = ${quoteSqlString(passphrase)}`)
}
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
db.pragma('synchronous = NORMAL')
```

Rules that matter:

- **`key` before anything else.** SQLCipher must receive the key before any
  other pragma or query runs against the file. `journal_mode = WAL` on a
  keyed-but-unlocked database fails or behaves incorrectly. The
  plan-mandated pragma trio order (WAL → FK → synchronous) stays valid
  AFTER the key is set.
- **Passphrase delivery.** Read it from a file path supplied in the env
  (`ERP_DB_PASSPHRASE_FILE`), never from a command line and never from
  source. Keep the file mode-restricted (`chmod 600`) and delete it after
  first boot if the deployment allows.
- **Quote the passphrase.** SQLCipher key pragmas containing quotes or
  special characters must be escaped. The reference script
  (`scripts/migrate-to-encrypted.ts`) shows the exact quoting; prefer
  `db.pragma("key = ...")` with the raw value interpolated safely, or the
  `cipher` variant keyed via the `Database` option if the fork exposes it.
- **Re-key and verification pragmas.** After open you can assert the key is
  right with `PRAGMA cipher_migrate` (SQLCipher 4 → 5 format migration) and
  a cheap `SELECT count(*) FROM sqlite_master`. A wrong key does not throw
  at open time — it throws on the first actual read, so verify explicitly
  before you trust the handle.

The `resolveNativeBinding()` path in `connection.ts` also needs its
`better-sqlite3/bin/...` lookup to point at the replacement package's
`bin/` directory after the fork's electron-rebuild.

## Step 3 — One-shot migration script (plain → cipher)

The reference implementation lives at **`scripts/migrate-to-encrypted.ts`**
(plan todo 40) and is runnable with `tsx`. Its pipeline is the safe
sequence; do not hand-roll a faster one that reads the live file directly:

1. **Open the existing plain DB** read-only with the plain better-sqlite3
   build (or the fork without a key — plain files open fine).
2. **Create an encrypted copy** via `ATTACH` + `sqlcipher_export` or via
   the fork's `db.backup()` onto a fresh keyed file. The backup API is
   preferred here because the existing snapshot code already uses it and
   it folds the WAL in (a raw file copy of a WAL-mode DB is torn).
3. **Verify row counts match** — the script compares `SELECT count(*)` per
   table between the plain source and the keyed destination before
   touching the live file.
4. **Atomic-rename** the plain file aside and the keyed file into place
   (`fs.rename`), mirroring the restore flow's swap discipline in
   `src/main/backup/restore.ts`. Keep the plain file as `erp.db.plain` for
   the rollback window, then delete it once the app has booted against the
   keyed file.
5. **Flip the app to cipher mode** — the env contract is
   `ERP_DB_CIPHER=1` + `ERP_DB_PASSPHRASE_FILE=<path>` (defaults OFF). The
   script prints the exact env block to set and exits with
   `--dry-run` support so you can validate the plan without converting.

Read the script itself for the copy-pasteable body: `--dry-run`, the row
count check, and the rename sequence are the parts to trust and re-use.

## Worked example: convert a demo database

All commands are safe (they touch `/tmp`, not the real `erp.db`):

```
# 1. Make a throwaway plain DB with the current schema.
mkdir -p /tmp/sqlcipher-demo && cd /tmp/sqlcipher-demo
node -e "const D=require('better-sqlite3-multiple-ciphers');const db=new D('plain.db');db.pragma('journal_mode=WAL');db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)');db.prepare('INSERT INTO t(v) VALUES (?)').run('hello');db.close()"

# 2. Run the reference converter in dry-run mode first.
ERP_DB_PASSPHRASE_FILE=/tmp/sqlcipher-demo/pass.txt \
  npx tsx scripts/migrate-to-encrypted.ts \
  --source /tmp/sqlcipher-demo/plain.db --dry-run

# 3. Convert for real (writes plain.db.cipher + renames).
ERP_DB_PASSPHRASE_FILE=/tmp/sqlcipher-demo/pass.txt \
  npx tsx scripts/migrate-to-encrypted.ts \
  --source /tmp/sqlcipher-demo/plain.db

# 4. Prove the keyed file is unreadable WITHOUT the passphrase.
node -e "
const D=require('better-sqlite3-multiple-ciphers');
const db=new D('/tmp/sqlcipher-demo/plain.db.cipher');
try { db.prepare('SELECT count(*) FROM t').get(); console.log('BAD: opened without key'); }
catch { console.log('OK: refuses to read without the passphrase'); }
"

# 5. Prove it reads WITH the passphrase.
node -e "
const D=require('better-sqlite3-multiple-ciphers');
const db=new D('/tmp/sqlcipher-demo/plain.db.cipher');
db.pragma('key = ' + JSON.stringify(require('fs').readFileSync('/tmp/sqlcipher-demo/pass.txt','utf8').trim()));
console.log('rows =', db.prepare('SELECT count(*) AS n FROM t').get().n);
"
```

Expected: step 4 throws `SqliteError: file is not a database` (or a
cipher-specific "decryption failed") and step 5 prints `rows = 1`.

## Rollback

Two separate rollbacks exist, for two different failure points.

**Rollback the swap (still have the plain file).** The migration script
keeps the original as `erp.db.plain` until you confirm the keyed boot. To
go back: stop the app, delete the keyed file, rename `erp.db.plain` back
to `erp.db`, unset `ERP_DB_CIPHER`. Nothing else changes — the schema and
data are byte-identical.

**Rollback after the plain file is gone.** The keyed file is the only
copy. You cannot decrypt it without the passphrase; you can only restore a
pre-encryption backup (Settings ▸ Backup snapshot, or the `.plain` copy if
you kept one). This is exactly why the passphrase warning at the top of
this document exists: **a lost passphrase with no backup is total data
loss, and that is the intended security property.**

**Cross-cutting note for the restore flow.** Once the app runs in cipher
mode, `src/main/backup/restore.ts` must be taught the passphrase too: its
`PRAGMA integrity_check` verification opens the candidate DB file with
`new Database(...)`, which will fail on a keyed snapshot until the same
`key` pragma is applied. Update that module in the same change as the
`connection.ts` swap, or restores will break for every encrypted install.
Snapshots taken from a keyed source (via `db.backup()`) are themselves
keyed files and need the passphrase to verify and to open after restore.

## Threat model summary

Encryption protects the data at rest. It does NOT protect against a
running, unlocked app (the key lives in main-process memory and the DB is
readable through the open handle). The decision document at
`docs/security/encryption-at-rest.md` covers the two threat models this
defends against — an operator leaving a laptop open vs an adversary with a
disk image — and when encryption is worth the passphrase-management cost.
Default is OFF in V1; turning it on is this document's procedure plus the
env contract from the migration script.
