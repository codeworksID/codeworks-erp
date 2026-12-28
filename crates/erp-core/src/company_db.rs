//! One database file per company (`src/main/db/company-pool.ts`).
//!
//! `Core.conn` is the database of the company the running call works in.
//! Between calls that is always the home file: company 1, which also holds
//! the install-wide tables (users, sessions, login_attempts, companies,
//! company_users). Company N lives in `<data>/companies/company-<N>.db`,
//! same schema, opened on first use and kept open in `Core.companies`.
//!
//! [`Core::with_company`] is the only place that swaps `conn`. While company
//! N is swapped in, its map slot holds the home connection, so
//! [`Core::home_conn`] always finds it.

use std::collections::BTreeMap;
use std::fs;
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::db;
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::jsfmt::js_trim;
use crate::snapshot;

/// Company 1 lives in the home file.
pub const HOME_COMPANY_ID: i64 = 1;

/// Name of company 1 until somebody names it.
const DEFAULT_HOME_COMPANY_NAME: &str = "Company 1";

const FILE_SUFFIXES: [&str; 3] = ["", "-wal", "-shm"];

/// The company does not exist, or its file is missing or unreadable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompanyUnavailable(pub i64);

/// `<folder of the home file>/companies`
pub(crate) fn companies_dir(home: &Path) -> PathBuf {
    home.parent().unwrap_or(Path::new("")).join("companies")
}

/// File name of a company, built from the integer id only.
pub(crate) fn company_file_name(id: i64) -> String {
    format!("company-{id}.db")
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

impl Core {
    fn memory_home(&self) -> bool {
        self.config.db_path == ":memory:"
    }

    fn company_path(&self, id: i64) -> PathBuf {
        companies_dir(Path::new(&self.config.db_path)).join(company_file_name(id))
    }

    /// The home file, also while another company is swapped in.
    pub(crate) fn home_conn(&self) -> &Connection {
        self.companies
            .get(&self.active_company)
            .unwrap_or(&self.conn)
    }

    /// An already open company, or `None`.
    pub(crate) fn opened_company(&self, id: i64) -> Option<&Connection> {
        if id == self.active_company {
            Some(&self.conn)
        } else if id == HOME_COMPANY_ID {
            Some(self.home_conn())
        } else {
            self.companies.get(&id)
        }
    }

    /// The database of a company, opened when needed.
    pub(crate) fn company_conn(&mut self, id: i64) -> Result<&Connection, CompanyUnavailable> {
        self.open_company(id)?;
        self.opened_company(id).ok_or(CompanyUnavailable(id))
    }

    pub(crate) fn company_available(&mut self, id: i64) -> bool {
        self.open_company(id).is_ok()
    }

    fn open_company(&mut self, id: i64) -> Result<(), CompanyUnavailable> {
        if self.opened_company(id).is_some() {
            return Ok(());
        }
        let known = self
            .home_conn()
            .query_row("SELECT 1 FROM companies WHERE id = ?", [id], |_| Ok(()))
            .is_ok();
        if id <= HOME_COMPANY_ID || !known || self.memory_home() || !self.company_path(id).is_file()
        {
            return Err(CompanyUnavailable(id));
        }
        self.open_and_prepare(id)
            .and_then(|()| self.sync_users_copy(id, None))
            .map_err(|error| {
                eprintln!("company {id} could not be opened: {error}");
                self.companies.remove(&id);
                CompanyUnavailable(id)
            })
    }

    /// Open a file (or `:memory:`) and bring it to the current schema.
    fn open_and_prepare(&mut self, id: i64) -> Result<(), CoreError> {
        let path = self.company_path(id);
        let mut conn = if self.memory_home() {
            db::open(":memory:")?
        } else {
            db::open(&path.to_string_lossy())?
        };
        db::apply_pragmas(&conn)?;
        if let Some(data_dir) = Path::new(&self.config.db_path)
            .parent()
            .filter(|_| !self.memory_home())
        {
            snapshot::backup_before_migrations(
                &conn,
                data_dir,
                &self.config.migrations_dir,
                crate::clock::system_now_ms(),
                Some(id),
            )?;
        }
        db::migrate(&mut conn, &self.config.migrations_dir)?;
        db::seed_currencies(&conn)?;
        self.companies.insert(id, conn);
        Ok(())
    }

    /// Create the file of a new company and keep it open. A leftover file of
    /// that name is renamed, never overwritten.
    pub(crate) fn create_company_file(&mut self, id: i64) -> Result<(), CoreError> {
        if !self.memory_home() {
            let path = self.company_path(id);
            if let Some(dir) = path.parent() {
                fs::create_dir_all(dir)?;
            }
            for suffix in FILE_SUFFIXES {
                let file = with_suffix(&path, suffix);
                if file.exists() {
                    fs::rename(
                        &file,
                        with_suffix(&file, &format!(".orphan-{}", self.now())),
                    )?;
                }
            }
        }
        // From here on the name is free, so a failure only removes our own file.
        let opened = self.open_and_prepare(id);
        if opened.is_err() {
            self.discard_company_file(id);
        }
        opened
    }

    /// Undo `create_company_file` after a failed creation.
    pub(crate) fn discard_company_file(&mut self, id: i64) {
        self.companies.remove(&id);
        if self.memory_home() {
            return;
        }
        let path = self.company_path(id);
        for suffix in FILE_SUFFIXES {
            let _ = fs::remove_file(with_suffix(&path, suffix));
        }
    }

    /// Swap `conn` with the map slot of `id`; swapping twice restores both.
    fn swap_company(&mut self, id: i64) {
        if let Some(slot) = self.companies.get_mut(&id) {
            std::mem::swap(&mut self.conn, slot);
        }
    }

    /// Run `f` with `conn` pointing at company `id`, then put everything back
    /// the way it was, also when `f` panics. Calls may nest.
    pub fn with_company<T>(
        &mut self,
        id: i64,
        f: impl FnOnce(&mut Core) -> T,
    ) -> Result<T, CompanyUnavailable> {
        self.open_company(id)?;
        let outer = self.active_company;
        if id == outer {
            return Ok(f(self));
        }
        self.swap_company(outer);
        self.swap_company(id);
        self.active_company = id;
        let result = catch_unwind(AssertUnwindSafe(|| f(self)));
        self.swap_company(id);
        self.swap_company(outer);
        self.active_company = outer;
        match result {
            Ok(value) => Ok(value),
            Err(panic) => resume_unwind(panic),
        }
    }

    /// Every other company of the install, open; the first one that cannot be
    /// opened is the error. Ascending ids.
    pub(crate) fn open_all_companies(&mut self) -> Result<Vec<i64>, CompanyUnavailable> {
        let ids = company_ids(self.home_conn()).map_err(|_| CompanyUnavailable(0))?;
        for id in &ids {
            self.open_company(*id)?;
        }
        Ok(ids)
    }

    /// A snapshot of the whole install into the backups folder. It fails
    /// rather than silently leave out a company that cannot be opened.
    pub(crate) fn create_snapshot(
        &mut self,
        kind: &'static str,
    ) -> Result<snapshot::SnapshotMeta, CoreError> {
        let Some((_, backups_dir)) = self.backup_dirs() else {
            return Err(CoreError::Invalid("backups are not configured".to_string()));
        };
        let ids = self.open_all_companies().map_err(|error| {
            CoreError::Invalid(format!("backup_company_unavailable: {}", error.0))
        })?;
        let companies: Vec<(i64, &Connection)> = ids
            .iter()
            .filter_map(|id| Some((*id, self.opened_company(*id)?)))
            .collect();
        snapshot::create_snapshot(self.home_conn(), &companies, &backups_dir, self.now(), kind)
    }

    /// Copy people (all, or one) into an open company file, without hashes.
    /// The role there is the membership role, or `user` for a non-member.
    pub(crate) fn sync_users_copy(
        &self,
        company_id: i64,
        user_id: Option<&str>,
    ) -> Result<(), CoreError> {
        if company_id == HOME_COMPANY_ID {
            return Ok(());
        }
        let Some(target) = self.opened_company(company_id) else {
            return Ok(());
        };
        let mut read = self.home_conn().prepare(
            "SELECT u.id, u.username, COALESCE(m.role, 'user'), u.display_name, u.is_active,
                    u.created_at, u.updated_at, u.deleted_at
               FROM users u
               LEFT JOIN company_users m ON m.user_id = u.id AND m.company_id = ?1
              WHERE ?2 IS NULL OR u.id = ?2",
        )?;
        let mut rows = read.query(params![company_id, user_id])?;
        let tx = target.unchecked_transaction()?;
        while let Some(row) = rows.next()? {
            tx.execute(
                "INSERT INTO users (id, username, password_hash, role, display_name, is_active,
                                    created_at, updated_at, deleted_at)
                 VALUES (?, ?, '!', ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET username = excluded.username, password_hash = '!',
                   role = excluded.role, display_name = excluded.display_name,
                   is_active = excluded.is_active, created_at = excluded.created_at,
                   updated_at = excluded.updated_at, deleted_at = excluded.deleted_at",
                params![
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, Option<i64>>(7)?,
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Bring one person's copy up to date in every company. A company whose
    /// file is missing is skipped: opening it later copies everybody.
    pub(crate) fn sync_user_everywhere(&mut self, user_id: &str) -> Result<(), CoreError> {
        for id in company_ids(self.home_conn())? {
            if self.company_available(id) {
                self.sync_users_copy(id, Some(user_id))?;
            }
        }
        Ok(())
    }

    /// The company of the calling session; company 1 outside a call.
    pub(crate) fn caller_company(&self) -> i64 {
        self.caller
            .as_ref()
            .map_or(HOME_COMPANY_ID, |caller| caller.company_id)
    }

    /// Who belongs to the company the running call works in.
    pub(crate) fn members(&self) -> rusqlite::Result<Members<'_>> {
        ensure_home_company(self.home_conn(), self.now())?;
        Ok(Members {
            home: self.home_conn(),
            company_id: self.active_company,
        })
    }

    /// Where exported documents of the current company go. Company 1 keeps
    /// `<data>/exports`; the others get their own folder, because document
    /// numbers (and so file names) repeat between companies.
    pub(crate) fn exports_dir(&self) -> Option<PathBuf> {
        let base = self.data_dir.as_ref()?.join("exports");
        Some(if self.active_company == HOME_COMPANY_ID {
            base
        } else {
            base.join(format!("company-{}", self.active_company))
        })
    }
}

/// Membership test for the current company.
pub(crate) struct Members<'a> {
    home: &'a Connection,
    company_id: i64,
}

impl Members<'_> {
    pub(crate) fn contains(&self, user_id: &str) -> rusqlite::Result<bool> {
        Ok(role_in(self.home, self.company_id, user_id)?.is_some())
    }
}

/// Ids of the companies besides company 1, ascending.
pub(crate) fn company_ids(home: &Connection) -> rusqlite::Result<Vec<i64>> {
    home.prepare("SELECT id FROM companies WHERE id > 1 ORDER BY id")?
        .query_map([], |row| row.get(0))?
        .collect()
}

/// The person's role in a company, or `None` when they are not a member. In
/// company 1 the role is `users.role`, as it always was.
pub(crate) fn role_in(
    home: &Connection,
    company_id: i64,
    user_id: &str,
) -> rusqlite::Result<Option<&'static str>> {
    let role: Option<String> = home
        .query_row(
            "SELECT CASE WHEN m.company_id = 1 THEN u.role ELSE m.role END
               FROM company_users m JOIN users u ON u.id = m.user_id
              WHERE m.company_id = ? AND m.user_id = ?",
            params![company_id, user_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(role.map(|role| if role == "admin" { "admin" } else { "user" }))
}

/// The companies a person belongs to, ascending.
pub(crate) fn member_companies(home: &Connection, user_id: &str) -> rusqlite::Result<Vec<i64>> {
    home.prepare("SELECT company_id FROM company_users WHERE user_id = ? ORDER BY company_id")?
        .query_map([user_id], |row| row.get(0))?
        .collect()
}

fn profile_name(home: &Connection) -> Option<String> {
    let raw: Option<String> = home
        .query_row(
            "SELECT value FROM settings WHERE key = 'company.profile'",
            [],
            |row| row.get(0),
        )
        .ok()?;
    let profile: Value = serde_json::from_str(&raw?).ok()?;
    let name = js_trim(profile.get("name")?.as_str()?);
    (!name.is_empty()).then(|| name.to_string())
}

/// Make the home file company 1, and give everyone without a membership their
/// role there. Idempotent: this is what upgrades an existing install.
pub fn ensure_home_company(home: &Connection, now: i64) -> rusqlite::Result<()> {
    let tx = home.unchecked_transaction()?;
    let known = tx
        .query_row("SELECT 1 FROM companies WHERE id = 1", [], |_| Ok(()))
        .optional()?;
    if known.is_none() {
        let name = profile_name(&tx).unwrap_or_else(|| DEFAULT_HOME_COMPANY_NAME.to_string());
        tx.execute(
            "INSERT INTO companies (id, name, created_at, created_by_user_id)
             VALUES (1, ?, ?, NULL)",
            params![name, now],
        )?;
    }
    tx.execute(
        "INSERT INTO company_users (company_id, user_id, role, created_at)
         SELECT 1, u.id, CASE WHEN u.role = 'admin' THEN 'admin' ELSE 'user' END, ?
           FROM users u
          WHERE u.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM company_users m WHERE m.user_id = u.id)",
        [now],
    )?;
    tx.commit()
}

/// A new install starts as "Company 1"; the first name typed in the company
/// profile replaces it. A name somebody chose is never overwritten.
pub(crate) fn name_unnamed_home_company(home: &Connection, name: &str) -> rusqlite::Result<()> {
    let name = js_trim(name);
    if !name.is_empty() {
        home.execute(
            "UPDATE companies SET name = ? WHERE id = 1 AND name = ?",
            [name, DEFAULT_HOME_COMPANY_NAME],
        )?;
    }
    Ok(())
}

/// The open company files, by id. Never contains company 1, except that the
/// slot of the swapped-in company holds the home connection.
pub(crate) type OpenCompanies = BTreeMap<i64, Connection>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ArgonParams, CoreConfig};

    fn open_core() -> Core {
        let mut core = Core::open(CoreConfig {
            db_path: ":memory:".to_string(),
            migrations_dir: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle"),
            pepper: "test-pepper".to_string(),
            argon: ArgonParams {
                memory_cost: 1024,
                time_cost: 2,
                parallelism: 1,
            },
            app_version: "0.1.0".to_string(),
            system_language: "en-US".to_string(),
            backups_dir: None,
            suppress_welcome: false,
        })
        .expect("open core");
        for id in [2, 3] {
            core.create_company_file(id).expect("company file");
            mark(&core.companies[&id], id);
        }
        mark(&core.conn, 1);
        core
    }

    fn mark(conn: &Connection, id: i64) {
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('which', ?, 0)",
            [id.to_string()],
        )
        .expect("mark");
    }

    fn which(conn: &Connection) -> String {
        conn.query_row("SELECT value FROM settings WHERE key = 'which'", [], |r| {
            r.get(0)
        })
        .expect("which")
    }

    fn assert_home(core: &Core) {
        assert_eq!(core.active_company, 1);
        assert_eq!(which(&core.conn), "1");
        assert_eq!(which(&core.companies[&2]), "2");
        assert_eq!(which(&core.companies[&3]), "3");
    }

    #[test]
    fn swaps_in_and_back_when_the_closure_fails() {
        let mut core = open_core();
        let result = core.with_company(2, |core| {
            assert_eq!(which(&core.conn), "2");
            Err::<(), &str>("refused")
        });
        assert_eq!(result, Ok(Err("refused")));
        assert_home(&core);
    }

    #[test]
    fn a_panic_is_resumed_after_the_home_is_back() {
        let mut core = open_core();
        let caught = catch_unwind(AssertUnwindSafe(|| {
            let _ = core.with_company(2, |_| panic!("boom"));
        }));
        assert!(caught.is_err());
        assert_home(&core);
    }

    #[test]
    fn nested_calls_see_their_own_company() {
        let mut core = open_core();
        core.with_company(3, |core| {
            core.with_company(2, |core| assert_eq!(which(&core.conn), "2"))
                .expect("company 2");
            assert_eq!(which(&core.conn), "3");
            core.with_company(1, |core| assert_eq!(which(&core.conn), "1"))
                .expect("company 1");
            assert_eq!(which(&core.conn), "3");
            assert_eq!(core.active_company, 3);
        })
        .expect("company 3");
        assert_home(&core);
    }

    #[test]
    fn the_same_company_runs_without_a_second_swap() {
        let mut core = open_core();
        core.with_company(2, |core| {
            core.with_company(2, |core| assert_eq!(which(&core.conn), "2"))
                .expect("again");
            assert_eq!(which(&core.conn), "2");
        })
        .expect("company 2");
        assert_home(&core);
    }

    #[test]
    fn every_company_and_the_home_are_reachable_during_a_swap() {
        let mut core = open_core();
        core.with_company(2, |core| {
            assert_eq!(which(core.home_conn()), "1");
            for id in [1, 2, 3] {
                assert_eq!(which(core.company_conn(id).expect("open")), id.to_string());
            }
        })
        .expect("company 2");
        assert_eq!(which(core.home_conn()), "1");
    }

    #[test]
    fn an_unknown_company_is_unavailable_and_changes_nothing() {
        let mut core = open_core();
        for id in [0, -1, 9] {
            assert_eq!(core.with_company(id, |_| ()), Err(CompanyUnavailable(id)));
        }
        assert_home(&core);
    }

    fn scalar(conn: &Connection, sql: &str) -> String {
        conn.query_row(sql, [], |row| row.get(0)).expect("scalar")
    }

    #[test]
    fn the_home_company_and_the_users_copy() {
        let mut core = open_core();
        let boss = core
            .seed_user("boss", "boss-pass-1", "admin")
            .expect("boss");
        let staff = core
            .seed_user("staff", "staff-pass-1", "user")
            .expect("staff");
        for now in [10, 20] {
            ensure_home_company(&core.conn, now).expect("ensure");
        }
        assert_eq!(
            scalar(
                &core.conn,
                "SELECT group_concat(created_at || role, ',') FROM
                   (SELECT * FROM company_users ORDER BY role)"
            ),
            "10admin,10user"
        );
        // Company 1 reads the role from the person, not from the membership.
        core.conn
            .execute("UPDATE users SET role = 'user' WHERE id = ?", [&boss])
            .expect("demote");
        assert_eq!(role_in(&core.conn, 1, &boss), Ok(Some("user")));
        assert_eq!(role_in(&core.conn, 2, &boss), Ok(None));

        core.conn
            .execute_batch("INSERT INTO companies (id, name, created_at) VALUES (2, 'Beta', 0)")
            .expect("company");
        core.conn
            .execute(
                "INSERT INTO company_users VALUES (2, ?, 'admin', 0)",
                [&staff],
            )
            .expect("member");
        core.sync_users_copy(2, None).expect("copy");
        assert_eq!(
            scalar(
                &core.companies[&2],
                "SELECT group_concat(username || password_hash || role, ',') FROM
                   (SELECT * FROM users ORDER BY username)"
            ),
            "boss!user,staff!admin"
        );
    }
}
