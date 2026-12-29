//! Restoring a backup of another PC that does not carry its password secret.
//!
//! Password hashes only work with the secret of the PC that made them, so
//! nobody could sign in after such a restore. The administrator who asks for
//! it is carried over: their present username and password open the restored
//! data.

use std::path::Path;

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::json;

use crate::audit::{self, Entry};
use crate::company_db::ensure_home_company;
use crate::db;
use crate::error::CoreError;

/// Set in a database whose accounts came from another PC: from then on an
/// account with the same id no longer proves that a backup is of this PC.
const MIXED_ACCOUNTS_SETTING: &str = "auth.accounts_from_other_pc";

/// The account of the person who asked for the restore.
pub(super) struct Requester {
    id: String,
    username: String,
    password_hash: String,
    display_name: Option<String>,
}

fn read_only(path: &Path) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
}

fn has_account(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    conn.query_row("SELECT 1 FROM users WHERE id = ?", [id], |_| Ok(()))
        .optional()
        .map(|found| found.is_some())
}

fn has_mixed_accounts(live: &Connection) -> bool {
    live.query_row(
        "SELECT 1 FROM settings WHERE key = ?",
        [MIXED_ACCOUNTS_SETTING],
        |_| Ok(()),
    )
    .is_ok()
}

/// Who has to be carried over into `restored`; `None` when the backup is of
/// this install and its passwords work as they are.
pub(super) fn requester(
    live: &Path,
    restored: &Path,
    id: &str,
) -> Result<Option<Requester>, &'static str> {
    let same_id = read_only(restored)
        .and_then(|conn| has_account(&conn, id))
        .map_err(|_| "corrupt_snapshot")?;
    let live = read_only(live).ok();
    if same_id && !live.as_ref().is_some_and(has_mixed_accounts) {
        return Ok(None);
    }
    live.and_then(|conn| {
        conn.query_row(
            "SELECT username, password_hash, display_name FROM users WHERE id = ?",
            [id],
            |row| {
                Ok(Requester {
                    id: id.to_string(),
                    username: row.get(0)?,
                    password_hash: row.get(1)?,
                    display_name: row.get(2)?,
                })
            },
        )
        .ok()
    })
    .map(Some)
    .ok_or("no_account_to_carry")
}

impl Requester {
    /// Make this person an administrator of every company in the restored
    /// home file, with their present password, and end every session. Every
    /// company, because only somebody who administers all companies of a
    /// person can give that person a new password. Returns the username.
    pub(super) fn carry_into(
        self,
        restored: &Path,
        migrations_dir: &Path,
        now: i64,
        snapshot_path: &str,
    ) -> Result<String, CoreError> {
        let mut conn = Connection::open(restored)?;
        // One file from here on: no log that would have to move along.
        conn.pragma_update(None, "journal_mode", "DELETE")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        db::migrate(&mut conn, migrations_dir)?;
        ensure_home_company(&conn, now)?;

        let tx = conn.transaction()?;
        let find = |column: &str, value: &str| {
            tx.query_row(
                &format!("SELECT id FROM users WHERE {column} = ?"),
                [value],
                |row| row.get::<_, String>(0),
            )
            .optional()
        };
        let known = match find("username", &self.username)? {
            Some(id) => Some(id),
            None => find("id", &self.id)?,
        };
        let action = if known.is_some() { "update" } else { "create" };
        let id = known.unwrap_or_else(|| self.id.clone());
        tx.execute(
            "INSERT INTO users (id, username, password_hash, role, display_name, is_active,
                                created_at, updated_at)
             VALUES (?1, ?2, ?3, 'admin', ?4, 1, ?5, ?5)
             ON CONFLICT(id) DO UPDATE SET username = excluded.username,
               password_hash = excluded.password_hash, role = 'admin', is_active = 1,
               deleted_at = NULL, updated_at = excluded.updated_at",
            params![
                id,
                self.username,
                self.password_hash,
                self.display_name,
                now
            ],
        )?;
        tx.execute(
            "INSERT INTO company_users (company_id, user_id, role, created_at)
             SELECT id, ?1, 'admin', ?2 FROM companies WHERE true
             ON CONFLICT(company_id, user_id) DO UPDATE SET role = 'admin'",
            params![id, now],
        )?;
        tx.execute(
            "UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL",
            [now],
        )?;
        tx.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?)
             ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at",
            params![MIXED_ACCOUNTS_SETTING, now],
        )?;
        audit::write(
            &tx,
            now,
            Some(&id),
            Entry {
                actor: None,
                entity: "users",
                entity_id: &id,
                action,
                before: None,
                after: Some(json!({
                    "username": self.username,
                    "role": "admin",
                    "carriedOverByRestore": true,
                    "snapshotPath": snapshot_path,
                })),
            },
        )?;
        tx.commit()?;
        conn.close().map_err(|(_, error)| error)?;
        Ok(self.username)
    }
}
