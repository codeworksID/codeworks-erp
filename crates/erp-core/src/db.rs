//! SQLite connection, pragmas and migrations.

use std::fs;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::error::CoreError;

/// Bookkeeping table shared with drizzle's migrator.
const MIGRATIONS_TABLE_SQL: &str = "CREATE TABLE IF NOT EXISTS \"__drizzle_migrations\" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)";

/// Literal separator drizzle writes between statements in a migration file.
const STATEMENT_BREAKPOINT: &str = "--> statement-breakpoint";

#[derive(Deserialize)]
struct Journal {
    entries: Vec<JournalEntry>,
}

#[derive(Deserialize)]
struct JournalEntry {
    when: i64,
    tag: String,
}

/// Open `:memory:` or a file database, creating the parent folder for files.
pub fn open(db_path: &str) -> Result<Connection, CoreError> {
    if db_path == ":memory:" {
        return Ok(Connection::open_in_memory()?);
    }

    if let Some(parent) = Path::new(db_path).parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    Ok(Connection::open(db_path)?)
}

/// Write-ahead log, foreign keys, and every commit on the disk before it is
/// answered. With `NORMAL` a power cut could take back the last saves; `FULL`
/// costs a few milliseconds per save (measured on an SSD: 3 to 7 for posting
/// an invoice or a cashier sale, 60 for importing 1,000 rows).
pub fn apply_pragmas(conn: &Connection) -> Result<(), CoreError> {
    // `journal_mode` returns a row, so it must go through pragma_update rather
    // than execute().
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    Ok(())
}

/// Apply every pending drizzle migration inside one transaction.
pub fn migrate(conn: &mut Connection, migrations_dir: &Path) -> Result<(), CoreError> {
    conn.execute_batch(MIGRATIONS_TABLE_SQL)?;

    let journal_text = fs::read_to_string(migrations_dir.join("meta").join("_journal.json"))?;
    let journal: Journal = serde_json::from_str(&journal_text)?;

    let last: Option<f64> = conn
        .query_row(
            "SELECT created_at FROM \"__drizzle_migrations\" ORDER BY created_at DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;

    let tx = conn.transaction()?;
    for entry in &journal.entries {
        if last.is_some_and(|last| (entry.when as f64) <= last) {
            continue;
        }

        let sql_path = migrations_dir.join(format!("{}.sql", entry.tag));
        let sql_text = fs::read_to_string(&sql_path)?;
        let hash = hex::encode(Sha256::digest(sql_text.as_bytes()));

        // Never split on `;`: trigger bodies contain semicolons. Drizzle's own
        // breakpoint marker is the only reliable statement boundary.
        for piece in sql_text.split(STATEMENT_BREAKPOINT) {
            if piece.trim().is_empty() {
                continue;
            }
            tx.execute_batch(piece)?;
        }

        tx.execute(
            "INSERT INTO \"__drizzle_migrations\" (\"hash\", \"created_at\") VALUES (?, ?)",
            params![hash, entry.when],
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// Insert the two V1 currencies idempotently.
pub fn seed_currencies(conn: &Connection) -> Result<(), CoreError> {
    let mut stmt =
        conn.prepare("INSERT OR IGNORE INTO currencies (code, name, symbol) VALUES (?, ?, ?)")?;
    for (code, name, symbol) in [
        ("USD", "United States Dollar", "$"),
        ("IDR", "Indonesian Rupiah", "Rp"),
    ] {
        stmt.execute(params![code, name, symbol])?;
    }
    Ok(())
}
