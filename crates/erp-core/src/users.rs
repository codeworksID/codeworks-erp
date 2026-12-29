//! User management operations: list, create, update and password reset.
//!
//! Mirrors `src/main/users/service.ts`. Every mutation runs in the same
//! transaction as its audit row; a refused change writes nothing. The
//! acting admin always comes from the session (`ctx_actor`), never from the
//! payload, and passwords/hashes never reach a response or an audit row.
//!
//! People are shared by the whole install, roles belong to a company: this
//! module reads and changes the role in the caller's current company, always
//! in the home file. A name, a password or the active flag affects the person
//! everywhere, so changing those needs an admin of every company they are in.

use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::company_db::{ensure_home_company, member_companies, role_in, HOME_COMPANY_ID};
use crate::error::CoreError;
use crate::guard;
use crate::jsfmt::js_trim;
use crate::session::Bound;
use crate::{auth, Core};

const USER_SELECT: &str =
    "SELECT u.id, u.username, u.display_name, u.is_active, u.created_at, u.updated_at,
  (SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_login_at
  FROM users u";

/// One `users` row (without the password hash).
struct UserRow {
    id: String,
    username: String,
    display_name: Option<String>,
    is_active: i64,
    created_at: i64,
    updated_at: i64,
    last_login_at: Option<i64>,
}

/// A user-management refusal with the envelope code and message.
pub(crate) enum UserError {
    NotFound(String),
    UsernameTaken(String),
    InvalidUsername(String),
    WeakPassword(&'static str),
    CannotModifySelf,
    LastAdmin,
    OutsideAdminScope(String),
    LastCompany(String),
}

impl UserError {
    pub(crate) fn envelope(&self) -> Value {
        match self {
            UserError::NotFound(id) => json!({
                "ok": false,
                "code": "USERS_NOT_FOUND",
                "message": format!("user_not_found: {id}"),
            }),
            UserError::UsernameTaken(username) => json!({
                "ok": false,
                "code": "USERS_USERNAME_TAKEN",
                "message": format!("username_taken: {username}"),
            }),
            UserError::InvalidUsername(username) => json!({
                "ok": false,
                "code": "USERS_INVALID_USERNAME",
                "message": format!("invalid_username: {username}"),
            }),
            UserError::WeakPassword(detail) => json!({
                "ok": false,
                "code": "USERS_WEAK_PASSWORD",
                "message": "weak_password",
                "detail": detail,
            }),
            UserError::CannotModifySelf => json!({
                "ok": false,
                "code": "USERS_CANNOT_MODIFY_SELF",
                "message": "cannot_demote_or_deactivate_self",
            }),
            UserError::LastAdmin => json!({
                "ok": false,
                "code": "USERS_LAST_ADMIN",
                "message": "cannot_remove_last_active_admin",
            }),
            UserError::OutsideAdminScope(id) => json!({
                "ok": false,
                "code": "USERS_OUTSIDE_ADMIN_SCOPE",
                "message": format!("user_outside_admin_scope: {id}"),
            }),
            UserError::LastCompany(id) => json!({
                "ok": false,
                "code": "USERS_LAST_COMPANY",
                "message": format!("user_last_company: {id}"),
            }),
        }
    }
}

pub(crate) enum Failure {
    User(UserError),
    Core,
    /// A row the caller just wrote could not be read back. The label names
    /// the channel, never a value from the row.
    Unreadable(&'static str),
}

impl From<UserError> for Failure {
    fn from(error: UserError) -> Self {
        Failure::User(error)
    }
}

impl From<CoreError> for Failure {
    fn from(_: CoreError) -> Self {
        Failure::Core
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(_error: rusqlite::Error) -> Self {
        Failure::Core
    }
}

impl From<Failure> for Value {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::User(error) => error.envelope(),
            Failure::Core => guard::internal_error("internal error"),
            Failure::Unreadable(channel) => {
                guard::internal_error(&format!("{channel}: user row unreadable"))
            }
        }
    }
}

/// The audited shape of a person, with their role in one company.
fn audited_user(row: &UserRow, role: Option<&str>) -> Value {
    json!({
        "id": row.id,
        "username": row.username,
        "displayName": row.display_name,
        "role": role.unwrap_or("user"),
        "isActive": row.is_active == 1,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
        "lastLoginAt": row.last_login_at,
    })
}

/// The answered shape: the role in `company_id` and whether the person
/// belongs to it at all.
fn to_user(home: &Connection, row: &UserRow, company_id: i64) -> Result<Value, Failure> {
    let role = role_in(home, company_id, &row.id)?;
    let mut user = audited_user(row, role);
    user["member"] = json!(role.is_some());
    Ok(user)
}

fn user_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<UserRow> {
    Ok(UserRow {
        id: row.get(0)?,
        username: row.get(1)?,
        display_name: row.get(2)?,
        is_active: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        last_login_at: row.get(6)?,
    })
}

fn select_user(conn: &Connection, id: &str, only_live: bool) -> rusqlite::Result<Option<UserRow>> {
    let sql = if only_live {
        format!("{USER_SELECT} WHERE u.id = ? AND u.deleted_at IS NULL")
    } else {
        format!("{USER_SELECT} WHERE u.id = ?")
    };
    conn.query_row(&sql, params![id], user_row).optional()
}

fn read_user(conn: &Connection, id: &str) -> Result<Option<UserRow>, CoreError> {
    Ok(select_user(conn, id, true)?)
}

/// Read back a row the caller just wrote.
///
/// A missing row is an internal failure, never a panic: the row's continued
/// existence is a cross-process assumption, not a local invariant. The label
/// names the channel only, so the envelope carries no row or payload value.
fn read_user_or_fail(
    conn: &Connection,
    id: &str,
    channel: &'static str,
) -> Result<UserRow, Failure> {
    read_user(conn, id)?.ok_or(Failure::Unreadable(channel))
}

fn normalize_display_name(value: Option<&Value>) -> Option<String> {
    let trimmed = js_trim(value.and_then(Value::as_str).unwrap_or_default());
    if trimmed.is_empty() {
        None
    } else {
        let units: Vec<u16> = trimmed.encode_utf16().take(120).collect();
        Some(String::from_utf16_lossy(&units))
    }
}

/// 3 to 64 ASCII letters, digits, `.`, `_` or `-` (already trimmed).
fn valid_username(username: &str) -> bool {
    let length = username.chars().count();
    (3..=64).contains(&length)
        && username
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Password policy: `too_short`, then `same_as_username`, then `too_simple`.
fn check_password_policy(username: &str, password: &str) -> Option<&'static str> {
    if password.encode_utf16().count() < 8 {
        return Some("too_short");
    }
    if password.to_lowercase() == username.to_lowercase() {
        return Some("same_as_username");
    }
    let distinct: HashSet<char> = password.chars().collect();
    if distinct.len() < 4 {
        return Some("too_simple");
    }
    None
}

/// Write a membership; in company 1 the role is `users.role` as well.
fn set_membership(
    home: &Connection,
    company_id: i64,
    user_id: &str,
    role: &str,
    now: i64,
) -> rusqlite::Result<()> {
    home.execute(
        "INSERT INTO company_users (company_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (company_id, user_id) DO UPDATE SET role = excluded.role",
        params![company_id, user_id, role, now],
    )?;
    if company_id == HOME_COMPANY_ID {
        home.execute(
            "UPDATE users SET role = ? WHERE id = ?",
            params![role, user_id],
        )?;
    }
    Ok(())
}

/// True when the company would have no active admin left without `user_id`.
pub(crate) fn is_last_active_admin(
    home: &Connection,
    company_id: i64,
    user_id: &str,
) -> rusqlite::Result<bool> {
    let active = select_user(home, user_id, true)?.is_some_and(|row| row.is_active == 1);
    if !active || role_in(home, company_id, user_id)? != Some("admin") {
        return Ok(false);
    }
    let admins: i64 = home.query_row(
        "SELECT COUNT(*) FROM company_users m JOIN users u ON u.id = m.user_id
          WHERE m.company_id = ?
            AND CASE WHEN m.company_id = 1 THEN u.role ELSE m.role END = 'admin'
            AND u.is_active = 1 AND u.deleted_at IS NULL",
        [company_id],
        |row| row.get(0),
    )?;
    Ok(admins <= 1)
}

/// Changing the person themself (not just their role here) needs an admin of
/// every company they belong to.
fn require_admin_everywhere(
    home: &Connection,
    caller: Option<&Bound>,
    target: &str,
) -> Result<(), Failure> {
    let Some(caller) = caller else {
        return Ok(());
    };
    for id in member_companies(home, target)? {
        let admin = if id == caller.company_id {
            caller.role == "admin"
        } else {
            role_in(home, id, &caller.user_id)? == Some("admin")
        };
        if !admin {
            return Err(UserError::OutsideAdminScope(target.to_string()).into());
        }
    }
    Ok(())
}

/// Revoke every live session of `user_id` in the database.
pub(crate) fn revoke_sessions(conn: &Connection, user_id: &str, now: i64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
        params![now, user_id],
    )?;
    Ok(())
}

fn field_str<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or("")
}

fn list(core: &mut Core) -> Result<Value, Failure> {
    ensure_home_company(&core.conn, core.now())?;
    let mut statement = core.conn.prepare(&format!(
        "{USER_SELECT} WHERE u.deleted_at IS NULL ORDER BY u.username ASC"
    ))?;
    let rows = statement
        .query_map([], user_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let company_id = core.caller_company();
    let users = rows
        .iter()
        .map(|row| to_user(&core.conn, row, company_id))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({ "ok": true, "users": users }))
}

fn create(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Result<Value, Failure> {
    let now = core.now();
    let username = js_trim(field_str(payload, "username")).to_string();
    if !valid_username(&username) {
        return Err(UserError::InvalidUsername(username).into());
    }
    let password = field_str(payload, "password");
    if let Some(detail) = check_password_policy(&username, password) {
        return Err(UserError::WeakPassword(detail).into());
    }
    let display_name = normalize_display_name(payload.get("displayName"));
    let role = field_str(payload, "role");
    let id = nanoid::nanoid!();
    let password_hash = auth::hash_password(&core.config.pepper, &core.config.argon, password)?;

    let company_id = core.caller_company();
    ensure_home_company(&core.conn, now)?;
    let transaction = core.conn.unchecked_transaction()?;
    let taken = transaction
        .query_row(
            "SELECT 1 FROM users WHERE username = ?",
            params![username],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if taken {
        return Err(UserError::UsernameTaken(username).into());
    }
    transaction.execute(
        "INSERT INTO users (id, username, password_hash, role, display_name, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
        params![
            id,
            username,
            password_hash,
            if company_id == HOME_COMPANY_ID {
                role
            } else {
                "user"
            },
            display_name,
            now,
            now
        ],
    )?;
    let created = read_user_or_fail(&transaction, &id, "users:create")?;
    set_membership(&transaction, company_id, &id, role, now)?;
    audit::write(
        &transaction,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "users",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(audited_user(&created, Some(role))),
        },
    )?;
    transaction.commit()?;
    core.sync_user_everywhere(&id)?;

    let user = read_user_or_fail(&core.conn, &id, "users:create")?;
    Ok(json!({ "ok": true, "user": to_user(&core.conn, &user, company_id)? }))
}

fn update(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Result<Value, Failure> {
    let now = core.now();
    let id = field_str(payload, "id");
    let payload_role = payload.get("role").and_then(Value::as_str);
    let payload_active = payload.get("isActive").and_then(Value::as_bool);
    let display_present = payload.get("displayName").is_some();
    let display_name = normalize_display_name(payload.get("displayName"));

    let company_id = core.caller_company();
    ensure_home_company(&core.conn, now)?;
    let transaction = core.conn.unchecked_transaction()?;
    let before = read_user(&transaction, id)?.ok_or_else(|| UserError::NotFound(id.to_string()))?;
    if display_present || payload_active.is_some() {
        require_admin_everywhere(&transaction, core.caller.as_ref(), id)?;
    }
    let role_before = role_in(&transaction, company_id, id)?;
    let role = payload_role.or(role_before);
    let is_active = payload_active.unwrap_or(before.is_active == 1);
    let demoting = role_before == Some("admin") && role != Some("admin");
    let deactivating = before.is_active == 1 && !is_active;

    if (demoting || deactivating) && ctx_actor == Some(id) {
        return Err(UserError::CannotModifySelf.into());
    }
    // Deactivating signs the person out of every company they administer.
    let affected = if deactivating {
        member_companies(&transaction, id)?
    } else if demoting {
        vec![company_id]
    } else {
        Vec::new()
    };
    for company in affected {
        if is_last_active_admin(&transaction, company, id)? {
            return Err(UserError::LastAdmin.into());
        }
    }

    let next_display_name = if display_present {
        display_name
    } else {
        before.display_name.clone()
    };
    transaction.execute(
        "UPDATE users SET display_name = ?, is_active = ?, updated_at = ? WHERE id = ?",
        params![next_display_name, i64::from(is_active), now, id],
    )?;
    if let Some(role) = role.filter(|_| role != role_before) {
        set_membership(&transaction, company_id, id, role, now)?;
    }
    let revoke = deactivating || role != role_before;
    if revoke {
        revoke_sessions(&transaction, id, now)?;
    }
    let after = read_user_or_fail(&transaction, id, "users:update")?;
    audit::write(
        &transaction,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "users",
            entity_id: id,
            action: "update",
            before: Some(audited_user(&before, role_before)),
            after: Some(audited_user(&after, role)),
        },
    )?;
    transaction.commit()?;

    if revoke {
        core.sessions.clear_for_user(id);
    }
    core.sync_user_everywhere(id)?;
    let user = read_user_or_fail(&core.conn, id, "users:update")?;
    Ok(json!({ "ok": true, "user": to_user(&core.conn, &user, company_id)? }))
}

fn reset_password(
    core: &mut Core,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, Failure> {
    let now = core.now();
    let id = field_str(payload, "id");
    let new_password = field_str(payload, "newPassword");

    ensure_home_company(&core.conn, now)?;
    let target = read_user(&core.conn, id)?.ok_or_else(|| UserError::NotFound(id.to_string()))?;
    require_admin_everywhere(&core.conn, core.caller.as_ref(), id)?;
    if let Some(detail) = check_password_policy(&target.username, new_password) {
        return Err(UserError::WeakPassword(detail).into());
    }
    let password_hash = auth::hash_password(&core.config.pepper, &core.config.argon, new_password)?;
    let revoke = ctx_actor != Some(id);

    let transaction = core.conn.unchecked_transaction()?;
    let changed = transaction.execute(
        "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
        params![password_hash, now, id],
    )?;
    if changed != 1 {
        return Err(UserError::NotFound(id.to_string()).into());
    }
    if revoke {
        revoke_sessions(&transaction, id, now)?;
        // Their recovery code goes too: whoever held it must not get back in.
        transaction.execute("DELETE FROM recovery_codes WHERE user_id = ?", params![id])?;
    }
    audit::write(
        &transaction,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "users",
            entity_id: id,
            action: "update",
            before: None,
            after: Some(json!({ "credentialReset": true, "username": target.username })),
        },
    )?;
    transaction.commit()?;

    if revoke {
        core.sessions.clear_for_user(id);
    }
    core.sync_user_everywhere(id)?;
    let user = read_user_or_fail(&core.conn, id, "users:resetPassword")?;
    let user = to_user(&core.conn, &user, core.caller_company())?;
    Ok(json!({ "ok": true, "user": user }))
}

/// Dispatch one `users:*` channel. The payload has already been validated
/// and the gate has already established the admin session.
pub fn handle(core: &mut Core, channel: &str, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let result = match channel {
        "users:list" => list(core),
        "users:create" => create(core, payload, ctx_actor),
        "users:update" => update(core, payload, ctx_actor),
        "users:resetPassword" => reset_password(core, payload, ctx_actor),
        _ => Ok(guard::internal_error("unknown users channel")),
    };
    result.unwrap_or_else(Value::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CoreConfig;
    use std::path::PathBuf;

    const T0: i64 = 1_800_000_000;
    const WINDOW: u64 = 7;

    fn open_core() -> Core {
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        match Core::open(CoreConfig {
            db_path: ":memory:".to_string(),
            migrations_dir: migrations,
            pepper: "test-pepper".to_string(),
            argon: crate::ArgonParams {
                memory_cost: 1024,
                time_cost: 2,
                parallelism: 1,
            },
            app_version: "0.1.0".to_string(),
            system_language: "en-US".to_string(),
            backups_dir: None,
            suppress_welcome: false,
        }) {
            Ok(core) => core,
            Err(error) => panic!("open core: {error}"),
        }
    }

    /// Erase every row the moment it is inserted, so the read-back that
    /// follows the write always misses.
    fn erase_on_insert(core: &mut Core) {
        if let Err(error) = core.conn.execute_batch(
            "CREATE TRIGGER erase_inserted AFTER INSERT ON users
             BEGIN
               DELETE FROM users WHERE id = NEW.id;
             END;",
        ) {
            panic!("create trigger: {error}");
        }
    }

    /// A row that is gone must become an error envelope, never a panic.
    #[test]
    fn a_missing_row_is_an_error_not_a_panic() {
        let core = open_core();
        let envelope = match read_user_or_fail(&core.conn, "does-not-exist", "users:create") {
            Ok(_) => panic!("a missing row must not resolve"),
            Err(failure) => Value::from(failure),
        };
        assert_eq!(envelope["ok"], json!(false));
        assert_eq!(envelope["code"], json!("INTERNAL_ERROR"));
        assert_eq!(
            envelope["message"],
            json!("users:create: user row unreadable")
        );
    }

    /// The message names the channel and the action only: no id, no payload.
    #[test]
    fn the_error_message_carries_no_row_or_payload_value() {
        let core = open_core();
        let envelope = match read_user_or_fail(&core.conn, "secret-user-id", "users:update") {
            Ok(_) => panic!("a missing row must not resolve"),
            Err(failure) => Value::from(failure),
        };
        let message = envelope["message"].as_str().unwrap_or_default();
        assert!(!message.contains("secret-user-id"), "message leaked the id");
        assert!(message.contains("users:update"), "message lost the channel");
    }

    /// The full `users:create` flow: a trigger removes the row right after
    /// the insert, so the read-back misses. The channel must answer with an
    /// error envelope instead of panicking.
    #[test]
    fn users_create_survives_a_row_that_disappears_before_the_read_back() {
        let mut core = open_core();
        erase_on_insert(&mut core);

        let envelope = handle(
            &mut core,
            "users:create",
            &json!({
                "username": "vanishing",
                "password": "Sup3rSecret!pass",
                "role": "user"
            }),
            None,
        );

        assert_eq!(envelope["ok"], json!(false));
        assert_eq!(envelope["code"], json!("INTERNAL_ERROR"));
        assert_eq!(
            envelope["message"],
            json!("users:create: user row unreadable")
        );
    }

    /// The happy path is unchanged: a created user is read back and returned.
    #[test]
    fn users_create_still_returns_the_created_user() {
        let mut core = open_core();
        let envelope = handle(
            &mut core,
            "users:create",
            &json!({
                "username": "keeper",
                "displayName": "Keeper",
                "password": "Sup3rSecret!pass",
                "role": "user"
            }),
            None,
        );
        assert_eq!(envelope["ok"], json!(true));
        assert_eq!(envelope["user"]["username"], json!("keeper"));
        assert_eq!(envelope["user"]["displayName"], json!("Keeper"));
        assert_eq!(envelope["user"]["role"], json!("user"));
        assert_eq!(envelope["user"]["isActive"], json!(true));
    }

    /// `users:list` still lists the created user after the happy path.
    #[test]
    fn users_list_still_lists_the_created_user() {
        let mut core = open_core();
        let created = handle(
            &mut core,
            "users:create",
            &json!({
                "username": "listed",
                "password": "Sup3rSecret!pass",
                "role": "user"
            }),
            None,
        );
        assert_eq!(created["ok"], json!(true));

        let listed = handle(&mut core, "users:list", &json!({}), None);
        assert_eq!(listed["ok"], json!(true));
        let users = match listed["users"].as_array() {
            Some(users) => users,
            None => panic!("users array missing from {listed}"),
        };
        let usernames: Vec<&str> = users
            .iter()
            .filter_map(|user| user["username"].as_str())
            .collect();
        assert!(
            usernames.contains(&"listed"),
            "created user missing: {usernames:?}"
        );
    }

    /// Bind a real admin row to the window, so the audit actor FK holds.
    fn bind_admin(core: &mut Core) {
        let admin_id = match core.seed_user("root-admin", "Sup3rSecret!pass", "admin") {
            Ok(id) => id,
            Err(error) => panic!("seed admin: {error}"),
        };
        core.sessions.bind(
            WINDOW,
            admin_id,
            "root-admin".to_string(),
            "admin".to_string(),
            "token",
            T0 + 43_200,
        );
    }

    /// The gated path through `Core::invoke` also answers with an envelope.
    #[test]
    fn the_gated_invoke_answers_with_an_envelope_when_the_row_disappears() {
        let mut core = open_core();
        bind_admin(&mut core);
        erase_on_insert(&mut core);

        let sender = crate::Sender {
            id: WINDOW,
            trusted: true,
            subframe: false,
        };
        let envelope = core.invoke(
            &sender,
            "users:create",
            json!({
                "username": "vanishing",
                "password": "Sup3rSecret!pass",
                "role": "user"
            }),
        );
        assert_eq!(envelope["ok"], json!(false));
        assert_eq!(envelope["code"], json!("INTERNAL_ERROR"));
        assert_eq!(
            envelope["message"],
            json!("users:create: user row unreadable")
        );
    }
}
