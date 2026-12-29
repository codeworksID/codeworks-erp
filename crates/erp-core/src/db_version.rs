//! Refuse a database that a newer version of the app has already changed: an
//! older version would write to tables it does not know.

use std::path::Path;

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::Value;

use crate::error::CoreError;

/// Whether `db_path` has migrations this app does not have.
pub fn is_newer(db_path: &Path, migrations_dir: &Path) -> Result<bool, CoreError> {
    if !db_path.is_file() {
        return Ok(false);
    }
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let has_table = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
            [],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !has_table {
        return Ok(false);
    }
    let applied: Option<i64> = conn.query_row(
        "SELECT MAX(CAST(created_at AS INTEGER)) FROM \"__drizzle_migrations\"",
        [],
        |row| row.get(0),
    )?;
    Ok(applied > Some(latest_known(migrations_dir)?))
}

fn latest_known(migrations_dir: &Path) -> Result<i64, CoreError> {
    let text = std::fs::read_to_string(migrations_dir.join("meta").join("_journal.json"))?;
    let journal: Value = serde_json::from_str(&text)?;
    Ok(journal["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["when"].as_i64())
        .max()
        .unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_database_from_a_newer_version_is_refused() {
        let migrations = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        let known = latest_known(&migrations).expect("journal");
        assert!(known > 1_797_000_000_000);
        let dir = std::env::temp_dir().join(format!("erp-version-{}", nanoid::nanoid!()));
        std::fs::create_dir_all(&dir).expect("dir");
        let db = dir.join("erp.db");
        assert!(!is_newer(&db, &migrations).expect("no file"));
        let conn = Connection::open(&db).expect("open");
        conn.execute_batch("CREATE TABLE x (y)").expect("other");
        assert!(!is_newer(&db, &migrations).expect("no migrations"));
        conn.execute_batch("CREATE TABLE \"__drizzle_migrations\" (id, hash, created_at numeric)")
            .expect("table");
        for (applied, newer) in [(1, false), (known, false), (known + 1, true)] {
            conn.execute(
                "INSERT INTO \"__drizzle_migrations\" (created_at) VALUES (?)",
                [applied],
            )
            .expect("row");
            assert_eq!(is_newer(&db, &migrations).expect("check"), newer);
        }
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }
}
