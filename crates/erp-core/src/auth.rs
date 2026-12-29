//! Sign-in, first-run setup, session lifecycle and login throttling.
//!
//! Security invariants:
//!   - argon2id with the install pepper mixed in as the argon2 secret, on
//!     both hash and verify; a malformed stored hash verifies as false.
//!   - Session tokens are 32 random bytes as 64 lowercase hex characters;
//!     the database stores only `sha256(token)`.
//!   - Login binds only the calling window; logout, lock, expiry and a
//!     failed validateSession unbind.
//!   - Error results carry a reason code only, never a payload value.

use std::collections::HashSet;

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Algorithm, Argon2, Params, Version};
use rand::rngs::OsRng;
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::company_db::{ensure_home_company, member_companies, role_in, HOME_COMPANY_ID};
use crate::dispatch::{ArgonParams, Core, Sender};
use crate::error::CoreError;
use crate::guard;
use crate::jsfmt::js_trim;
use crate::session::hash_token;

/// Session lifetime in seconds (12 hours).
pub const SESSION_TTL_SECONDS: i64 = 43_200;
/// Accounts made before each install had a pepper of its own were hashed with
/// this public text. They still sign in, once: the hash is then replaced.
const FIRST_PEPPER: &str = "dev-pepper-do-not-ship";
/// Consecutive failures that open the throttle.
const MAX_FAILURES: i64 = 5;
/// Failures are counted over this window.
const WINDOW_SECONDS: i64 = 86_400;
/// Attempt rows older than this are pruned.
const PRUNE_AFTER_SECONDS: i64 = 604_800;
/// Backoff tiers from the fifth failure on.
const BACKOFF_SECONDS: [i64; 3] = [60, 300, 1_800];

/// Dispatch one `auth:*` channel. The payload has already been validated.
pub fn handle(
    core: &mut Core,
    sender: &Sender,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let result = match channel {
        "auth:login" => login(core, sender, payload, ctx_actor),
        "auth:validateSession" => validate_session(core, sender, payload),
        "auth:logout" => logout(core, payload),
        "auth:lock" => lock(core, sender, payload),
        "auth:needsSetup" => needs_setup(core),
        "auth:createInitialAdmin" => create_initial_admin(core, sender, payload, ctx_actor),
        "auth:getMode" => get_mode(core),
        "auth:getRecoveryStatus" => recovery_status(core, ctx_actor),
        "auth:createRecoveryCode" => create_recovery_code(core, payload, ctx_actor),
        "auth:resetWithRecoveryCode" => reset_with_recovery_code(core, payload, ctx_actor),
        "auth:autoLogin" => auto_login(core, sender, ctx_actor),
        _ => Ok(guard::internal_error("unknown auth channel")),
    };
    match result {
        Ok(value) => value,
        Err(_) => guard::internal_error("internal error"),
    }
}

fn field(payload: &Value, key: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn auth_user(id: &str, username: &str, role: &str) -> Value {
    json!({ "id": id, "username": username, "role": role })
}

fn argon2<'a>(pepper: &'a str, params: &ArgonParams) -> Result<Argon2<'a>, CoreError> {
    let params = Params::new(
        params.memory_cost,
        params.time_cost,
        params.parallelism,
        Some(32),
    )
    .map_err(|error| CoreError::Invalid(error.to_string()))?;
    Argon2::new_with_secret(
        pepper.as_bytes(),
        Algorithm::Argon2id,
        Version::V0x13,
        params,
    )
    .map_err(|error| CoreError::Invalid(error.to_string()))
}

/// Hash a password with the configured argon2id parameters and pepper.
pub(crate) fn hash_password(
    pepper: &str,
    params: &ArgonParams,
    password: &str,
) -> Result<String, CoreError> {
    let salt = SaltString::generate(&mut OsRng);
    argon2(pepper, params)?
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|error| CoreError::Invalid(error.to_string()))
}

/// Verify against the stored PHC string; a malformed hash is simply false.
pub(crate) fn verify_password(
    pepper: &str,
    params: &ArgonParams,
    stored: &str,
    password: &str,
) -> bool {
    let Ok(parsed) = PasswordHash::new(stored) else {
        return false;
    };
    match argon2(pepper, params) {
        Ok(hasher) => hasher.verify_password(password.as_bytes(), &parsed).is_ok(),
        Err(_) => false,
    }
}

/// True when the stored hash's `m` or `t` differ from the configured cost.
fn needs_rehash(stored: &str, params: &ArgonParams) -> bool {
    let Some(cost) = stored.split('$').nth(3) else {
        return false;
    };
    let mut memory = None;
    let mut time = None;
    for pair in cost.split(',') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        match key {
            "m" => memory = value.parse::<u32>().ok(),
            "t" => time = value.parse::<u32>().ok(),
            _ => {}
        }
    }
    memory != Some(params.memory_cost) || time != Some(params.time_cost)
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

/// 3 to 64 ASCII letters, digits, `.`, `_` or `-` (already trimmed).
fn valid_username(username: &str) -> bool {
    let length = username.chars().count();
    (3..=64).contains(&length)
        && username
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

struct Decision {
    throttled: bool,
    retry_after_seconds: i64,
}

/// Pure throttle policy over `(attempted_at, success)` rows.
fn decide_throttle(attempts: &[(i64, bool)], now: i64) -> Decision {
    let window_start = now - WINDOW_SECONDS;
    let mut in_window: Vec<(i64, bool)> = attempts
        .iter()
        .copied()
        .filter(|(attempted_at, _)| *attempted_at > window_start)
        .collect();
    in_window.sort_by_key(|(attempted_at, _)| *attempted_at);

    let last_success = in_window.iter().rposition(|(_, success)| *success);
    let run: Vec<i64> = in_window
        .iter()
        .skip(last_success.map_or(0, |index| index + 1))
        .filter(|(_, success)| !success)
        .map(|(attempted_at, _)| *attempted_at)
        .collect();

    if (run.len() as i64) < MAX_FAILURES {
        return Decision {
            throttled: false,
            retry_after_seconds: 0,
        };
    }

    let latest_failure = run.last().copied().unwrap_or(now);
    let tier = ((run.len() as i64) - MAX_FAILURES).min(BACKOFF_SECONDS.len() as i64 - 1);
    let backoff = BACKOFF_SECONDS[tier as usize];
    let retry_after_seconds = (latest_failure + backoff - now).max(0);
    Decision {
        throttled: retry_after_seconds > 0,
        retry_after_seconds,
    }
}

fn recent_attempts(
    conn: &Connection,
    username: &str,
    now: i64,
) -> Result<Vec<(i64, bool)>, CoreError> {
    let mut statement = conn.prepare(
        "SELECT success, attempted_at FROM login_attempts WHERE username = ? AND attempted_at > ?",
    )?;
    let rows = statement.query_map(params![username, now - WINDOW_SECONDS], |row| {
        Ok((row.get::<_, i64>(1)?, row.get::<_, i64>(0)? != 0))
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn record_attempt(
    conn: &Connection,
    now: i64,
    username: &str,
    success: bool,
) -> Result<(), CoreError> {
    conn.execute(
        "INSERT INTO login_attempts (id, username, success, attempted_at) VALUES (?, ?, ?, ?)",
        params![nanoid::nanoid!(), username, i64::from(success), now],
    )?;
    conn.execute(
        "DELETE FROM login_attempts WHERE attempted_at < ?",
        params![now - PRUNE_AFTER_SECONDS],
    )?;
    Ok(())
}

fn safe_audit(conn: &Connection, now: i64, ctx_actor: Option<&str>, entry: Entry<'_>) {
    let _ = audit::write(conn, now, ctx_actor, entry);
}

struct UserRow {
    id: String,
    username: String,
    password_hash: String,
    role: String,
}

fn find_login_user(conn: &Connection, username: &str) -> Result<Option<UserRow>, CoreError> {
    Ok(conn
        .query_row(
            "SELECT id, username, password_hash, role FROM users WHERE username = ? AND deleted_at IS NULL AND is_active = 1",
            params![username],
            |row| {
                Ok(UserRow {
                    id: row.get(0)?,
                    username: row.get(1)?,
                    password_hash: row.get(2)?,
                    role: row.get(3)?,
                })
            },
        )
        .optional()?)
}

/// The company a new sign-in lands in: the one used last if the person still
/// belongs to it, else their first other company. A company whose file is
/// missing is passed over while another one can be opened.
fn sign_in_company(core: &mut Core, user_id: &str) -> Result<i64, CoreError> {
    let last: Option<i64> = core
        .conn
        .query_row(
            "SELECT company_id FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [user_id],
            |row| row.get(0),
        )
        .optional()?;
    let mut candidates = member_companies(&core.conn, user_id)?;
    if let Some(at) = candidates.iter().position(|id| Some(*id) == last) {
        candidates[..=at].rotate_right(1);
    }
    let first = candidates.first().copied().unwrap_or(HOME_COMPANY_ID);
    Ok(candidates
        .into_iter()
        .find(|id| core.company_available(*id))
        .unwrap_or(first))
}

/// Start a session in the person's company, bind it to the window and build
/// the sign-in answer. `user.role` becomes the role in that company.
fn start_session(
    core: &mut Core,
    sender: &Sender,
    now: i64,
    user: &UserRow,
) -> Result<Value, CoreError> {
    ensure_home_company(&core.conn, now)?;
    let company_id = sign_in_company(core, &user.id)?;
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    let token = hex::encode(bytes);
    let expires_at = now + SESSION_TTL_SECONDS;
    core.conn.execute(
        "INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, company_id) VALUES (?, ?, ?, ?, ?, ?)",
        params![
            nanoid::nanoid!(),
            user.id,
            hash_token(&token),
            now,
            expires_at,
            company_id
        ],
    )?;
    let role = role_in(&core.conn, company_id, &user.id)?.unwrap_or("user");
    bind_session(
        core,
        sender,
        &user.id,
        &user.username,
        company_id,
        role,
        (&token, expires_at),
    )?;
    Ok(login_success(user, role, token, expires_at))
}

/// Bind a session to the window, in its company and with the role there.
fn bind_session(
    core: &mut Core,
    sender: &Sender,
    user_id: &str,
    username: &str,
    company_id: i64,
    role: &str,
    (token, expires_at): (&str, i64),
) -> Result<(), CoreError> {
    let home_admin = role_in(&core.conn, HOME_COMPANY_ID, user_id)? == Some("admin");
    core.sessions.bind(
        sender.id,
        user_id.to_string(),
        username.to_string(),
        role.to_string(),
        token,
        expires_at,
    );
    core.sessions
        .enter_company(sender.id, company_id, role, home_admin);
    Ok(())
}

fn login_success(user: &UserRow, role: &str, token: String, expires_at: i64) -> Value {
    json!({
        "ok": true,
        "user": auth_user(&user.id, &user.username, role),
        "token": token,
        "expiresAt": expires_at,
    })
}

fn login(
    core: &mut Core,
    sender: &Sender,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, CoreError> {
    let username = field(payload, "username");
    let password = field(payload, "password");
    let now = core.now();

    let attempts = recent_attempts(&core.conn, &username, now)?;
    let decision = decide_throttle(&attempts, now);
    if decision.throttled {
        safe_audit(
            &core.conn,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "auth",
                entity_id: &username,
                action: "login",
                before: None,
                after: Some(json!({ "success": false, "outcome": "throttled" })),
            },
        );
        return Ok(json!({
            "ok": false,
            "reason": "throttled",
            "retryAfterSeconds": decision.retry_after_seconds,
        }));
    }

    let Some(row) = find_login_user(&core.conn, &username)? else {
        // Spend the same argon2 work a wrong password costs for an existing
        // account, so a missing account is not distinguishable from a wrong
        // password by timing. Hashing once equals one verification; the
        // results are discarded.
        for pepper in [core.config.pepper.as_str(), FIRST_PEPPER] {
            let _ = hash_password(pepper, &core.config.argon, &password)?;
        }
        record_attempt(&core.conn, now, &username, false)?;
        safe_audit(
            &core.conn,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "auth",
                entity_id: &username,
                action: "login",
                before: None,
                after: Some(json!({ "success": false, "outcome": "invalid_credentials" })),
            },
        );
        return Ok(json!({ "ok": false, "reason": "invalid_credentials" }));
    };

    let matches =
        |pepper: &str| verify_password(pepper, &core.config.argon, &row.password_hash, &password);
    let current = matches(&core.config.pepper);
    let verified = current || matches(FIRST_PEPPER);
    record_attempt(&core.conn, now, &username, verified)?;

    if !verified {
        safe_audit(
            &core.conn,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "auth",
                entity_id: &row.id,
                action: "login",
                before: None,
                after: Some(json!({
                    "success": false,
                    "outcome": "invalid_credentials",
                    "username": row.username,
                })),
            },
        );
        return Ok(json!({ "ok": false, "reason": "invalid_credentials" }));
    }

    // Transparent upgrade when the stored hash uses the first pepper or weaker
    // parameters.
    if !current || needs_rehash(&row.password_hash, &core.config.argon) {
        if let Ok(upgraded) = hash_password(&core.config.pepper, &core.config.argon, &password) {
            let _ = core.conn.execute(
                "UPDATE users SET password_hash = ? WHERE id = ?",
                params![upgraded, row.id],
            );
        }
    }

    let answer = start_session(core, sender, now, &row)?;
    safe_audit(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: Some(&row.id),
            entity: "auth",
            entity_id: &row.id,
            action: "login",
            before: None,
            after: Some(json!({ "success": true, "username": row.username })),
        },
    );
    Ok(answer)
}

fn validate_session(core: &mut Core, sender: &Sender, payload: &Value) -> Result<Value, CoreError> {
    let token = field(payload, "token");
    let now = core.now();
    ensure_home_company(&core.conn, now)?;

    let Some(session) = live_session(&core.conn, now, &token)? else {
        core.sessions.clear(sender.id);
        return Ok(json!({ "ok": false }));
    };
    bind_session(
        core,
        sender,
        &session.user_id,
        &session.username,
        session.company_id,
        session.role,
        (&token, session.expires_at),
    )?;
    Ok(json!({
        "ok": true,
        "user": auth_user(&session.user_id, &session.username, session.role),
        "expiresAt": session.expires_at,
    }))
}

/// A session that is neither revoked nor expired, whose person still belongs
/// to its company.
pub(crate) struct LiveSession {
    pub user_id: String,
    pub username: String,
    pub company_id: i64,
    /// The role in that company.
    pub role: &'static str,
    pub expires_at: i64,
}

/// `auth/service.ts#validateSession`: the live session for `token`. `home`
/// must be the home file, which holds the sessions of every company.
pub(crate) fn live_session(
    home: &Connection,
    now: i64,
    token: &str,
) -> Result<Option<LiveSession>, CoreError> {
    let row: Option<(i64, String, String, i64)> = home
        .query_row(
            "SELECT s.expires_at, u.id, u.username, s.company_id
               FROM sessions s JOIN users u ON u.id = s.user_id
              WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
                AND u.deleted_at IS NULL",
            params![hash_token(token), now],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((expires_at, user_id, username, company_id)) = row else {
        return Ok(None);
    };
    Ok(
        role_in(home, company_id, &user_id)?.map(|role| LiveSession {
            user_id,
            username,
            company_id,
            role,
            expires_at,
        }),
    )
}

fn revoke_session(
    conn: &Connection,
    now: i64,
    ctx_actor: Option<&str>,
    token: &str,
    via: &str,
) -> Result<(), CoreError> {
    let token_hash = hash_token(token);
    let live: Option<String> = conn
        .query_row(
            "SELECT user_id FROM sessions WHERE token_hash = ? AND revoked_at IS NULL",
            params![token_hash],
            |row| row.get(0),
        )
        .optional()?;
    conn.execute(
        "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
        params![now, token_hash],
    )?;
    if let Some(user_id) = live {
        safe_audit(
            conn,
            now,
            ctx_actor,
            Entry {
                actor: Some(&user_id),
                entity: "auth",
                entity_id: &user_id,
                action: "logout",
                before: None,
                after: Some(json!({ "via": via })),
            },
        );
    }
    Ok(())
}

fn logout(core: &mut Core, payload: &Value) -> Result<Value, CoreError> {
    let token = field(payload, "token");
    let now = core.now();
    core.sessions.clear_for_token(&token);
    revoke_session(&core.conn, now, None, &token, "logout")?;
    Ok(json!({ "ok": true }))
}

fn lock(core: &mut Core, sender: &Sender, payload: &Value) -> Result<Value, CoreError> {
    let now = core.now();
    core.sessions.clear(sender.id);
    if let Some(token) = payload.get("token").and_then(Value::as_str) {
        core.sessions.clear_for_token(token);
        revoke_session(&core.conn, now, None, token, "lock")?;
    }
    Ok(json!({ "ok": true }))
}

fn needs_setup(core: &Core) -> Result<Value, CoreError> {
    let total: i64 = core
        .conn
        .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))?;
    Ok(json!({ "ok": true, "needsSetup": total == 0 }))
}

/// Crockford base32: no I, L, O or U, so a handwritten code reads back.
const CODE_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// 20 random characters (100 bits) in groups of four.
fn generate_recovery_code() -> String {
    let mut bytes = [0u8; 20];
    OsRng.fill_bytes(&mut bytes);
    let mut code = String::with_capacity(24);
    for (index, byte) in bytes.iter().enumerate() {
        if index > 0 && index % 4 == 0 {
            code.push('-');
        }
        code.push(char::from(CODE_ALPHABET[usize::from(byte & 31)]));
    }
    code
}

/// Hash of a code as typed: any case, any separators, O for 0, I or L for 1.
fn hash_recovery_code(typed: &str) -> String {
    let code: String = typed
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            other => other,
        })
        .collect();
    hash_token(&code)
}

/// The answer while recovery attempts for `ledger` must wait, if they must.
fn recovery_wait(conn: &Connection, ledger: &str, now: i64) -> Result<Option<Value>, CoreError> {
    let decision = decide_throttle(&recent_attempts(conn, ledger, now)?, now);
    Ok(decision.throttled.then(|| {
        json!({
            "ok": false,
            "reason": "throttled",
            "retryAfterSeconds": decision.retry_after_seconds,
        })
    }))
}

fn recovery_status(core: &Core, ctx_actor: Option<&str>) -> Result<Value, CoreError> {
    let created_at: Option<i64> = core
        .conn
        .query_row(
            "SELECT created_at FROM recovery_codes WHERE user_id = ?",
            params![ctx_actor.unwrap_or("")],
            |row| row.get(0),
        )
        .optional()?;
    Ok(json!({ "ok": true, "createdAt": created_at }))
}

/// Give the signed-in person a new code; the previous one stops working.
/// Mirrors `src/main/auth/recovery.ts`, which explains the rules.
fn create_recovery_code(
    core: &mut Core,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, CoreError> {
    let now = core.now();
    let user: Option<(String, String, String)> = core
        .conn
        .query_row(
            "SELECT id, username, password_hash FROM users WHERE id = ? AND deleted_at IS NULL AND is_active = 1",
            params![ctx_actor.unwrap_or("")],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((id, username, password_hash)) = user else {
        return Ok(json!({ "ok": false, "reason": "invalid_password" }));
    };
    let ledger = format!("recovery:{username}");
    if let Some(wait) = recovery_wait(&core.conn, &ledger, now)? {
        return Ok(wait);
    }
    let verified = verify_password(
        &core.config.pepper,
        &core.config.argon,
        &password_hash,
        &field(payload, "password"),
    );
    record_attempt(&core.conn, now, &ledger, verified)?;
    if !verified {
        return Ok(json!({ "ok": false, "reason": "invalid_password" }));
    }

    let code = generate_recovery_code();
    core.conn.execute(
        "INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET code_hash = excluded.code_hash, created_at = excluded.created_at",
        params![id, hash_recovery_code(&code), now],
    )?;
    safe_audit(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: Some(&id),
            entity: "users",
            entity_id: &id,
            action: "update",
            before: None,
            after: Some(json!({ "recoveryCodeCreated": true, "username": username })),
        },
    );
    Ok(json!({ "ok": true, "code": code, "createdAt": now }))
}

/// Set a new password with the code. Returns the code for next time.
fn reset_with_recovery_code(
    core: &mut Core,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, CoreError> {
    let now = core.now();
    let raw_username = field(payload, "username");
    let username = js_trim(&raw_username).to_string();
    let new_password = field(payload, "newPassword");
    if let Some(detail) = check_password_policy(&username, &new_password) {
        return Ok(json!({ "ok": false, "reason": "weak_password", "detail": detail }));
    }
    let ledger = format!("recovery:{username}");
    if let Some(wait) = recovery_wait(&core.conn, &ledger, now)? {
        return Ok(wait);
    }

    let used_hash = hash_recovery_code(&field(payload, "code"));
    let user_id: Option<String> = core
        .conn
        .query_row(
            "SELECT u.id FROM users u JOIN recovery_codes r ON r.user_id = u.id
              WHERE u.username = ? AND r.code_hash = ? AND u.deleted_at IS NULL AND u.is_active = 1",
            params![username, used_hash],
            |row| row.get(0),
        )
        .optional()?;
    let Some(user_id) = user_id else {
        record_attempt(&core.conn, now, &ledger, false)?;
        safe_audit(
            &core.conn,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "auth",
                entity_id: &username,
                action: "login",
                before: None,
                after: Some(json!({ "success": false, "outcome": "invalid_recovery_code" })),
            },
        );
        return Ok(json!({ "ok": false, "reason": "invalid_code" }));
    };

    let password_hash = hash_password(&core.config.pepper, &core.config.argon, &new_password)?;
    let code = generate_recovery_code();
    let transaction = core.conn.unchecked_transaction()?;
    transaction.execute(
        "UPDATE recovery_codes SET code_hash = ?, created_at = ? WHERE user_id = ?",
        params![hash_recovery_code(&code), now, user_id],
    )?;
    transaction.execute(
        "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
        params![password_hash, now, user_id],
    )?;
    transaction.execute(
        "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
        params![now, user_id],
    )?;
    // The failed sign-ins that led here must not keep the person waiting.
    transaction.execute(
        "DELETE FROM login_attempts WHERE username IN (?, ?) AND success = 0",
        params![username, ledger],
    )?;
    transaction.commit()?;

    core.sessions.clear_for_user(&user_id);
    safe_audit(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: Some(&user_id),
            entity: "users",
            entity_id: &user_id,
            action: "update",
            before: None,
            after: Some(json!({
                "credentialReset": true,
                "username": username,
                "via": "recovery_code",
            })),
        },
    );
    core.sync_user_everywhere(&user_id)?;
    Ok(json!({ "ok": true, "code": code }))
}

fn total_users(conn: &Connection) -> Result<i64, CoreError> {
    Ok(conn.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))?)
}

fn create_initial_admin(
    core: &mut Core,
    sender: &Sender,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, CoreError> {
    let now = core.now();

    if total_users(&core.conn)? > 0 {
        return Ok(json!({ "ok": false, "reason": "already_initialized" }));
    }

    let raw_username = field(payload, "username");
    let username = js_trim(&raw_username).to_string();
    if !valid_username(&username) {
        return Ok(json!({ "ok": false, "reason": "invalid_username" }));
    }

    let password = field(payload, "password");
    if let Some(detail) = check_password_policy(&username, &password) {
        return Ok(json!({ "ok": false, "reason": "weak_password", "detail": detail }));
    }

    let id = nanoid::nanoid!();
    let password_hash = hash_password(&core.config.pepper, &core.config.argon, &password)?;

    let transaction = core.conn.unchecked_transaction()?;
    let still_empty: i64 =
        transaction.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))?;
    if still_empty > 0 {
        return Ok(json!({ "ok": false, "reason": "already_initialized" }));
    }
    transaction.execute(
        "INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, ?, 'admin')",
        params![id, username, password_hash],
    )?;
    transaction.commit()?;

    let user = UserRow {
        id: id.clone(),
        username: username.clone(),
        password_hash: String::new(),
        role: "admin".to_string(),
    };
    let answer = start_session(core, sender, now, &user)?;
    safe_audit(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: Some(&id),
            entity: "users",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(json!({
                "username": username,
                "role": "admin",
                "firstRun": true,
            })),
        },
    );
    Ok(answer)
}

/// The only active account when it is an admin, else `None`.
fn sole_active_admin(conn: &Connection) -> Result<Option<UserRow>, CoreError> {
    let mut statement = conn.prepare(
        "SELECT id, username, password_hash, role FROM users WHERE deleted_at IS NULL AND is_active = 1 LIMIT 2",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok(UserRow {
                id: row.get(0)?,
                username: row.get(1)?,
                password_hash: row.get(2)?,
                role: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut rows = rows;
    if rows.len() == 1 {
        let only = rows.remove(0);
        if only.role == "admin" {
            return Ok(Some(only));
        }
    }
    Ok(None)
}

struct AuthMode {
    single_user: bool,
    auto_login_enabled: bool,
    auto_login: bool,
    sole_admin: Option<UserRow>,
}

fn auth_mode(conn: &Connection) -> Result<AuthMode, CoreError> {
    let active: i64 = conn.query_row(
        "SELECT COUNT(*) FROM users WHERE deleted_at IS NULL AND is_active = 1",
        [],
        |row| row.get(0),
    )?;
    let stored: Option<Option<String>> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?",
            params!["auth.auto_login"],
            |row| row.get(0),
        )
        .optional()?;
    let auto_login_enabled = stored.flatten().as_deref() != Some("0");
    let single_user = active == 1;
    let sole_admin = if single_user {
        sole_active_admin(conn)?
    } else {
        None
    };
    let auto_login = single_user && auto_login_enabled && sole_admin.is_some();
    Ok(AuthMode {
        single_user,
        auto_login_enabled,
        auto_login,
        sole_admin,
    })
}

fn get_mode(core: &Core) -> Result<Value, CoreError> {
    let mode = auth_mode(&core.conn)?;
    Ok(json!({
        "ok": true,
        "singleUser": mode.single_user,
        "autoLoginEnabled": mode.auto_login_enabled,
        "autoLogin": mode.auto_login,
    }))
}

fn auto_login(
    core: &mut Core,
    sender: &Sender,
    ctx_actor: Option<&str>,
) -> Result<Value, CoreError> {
    let now = core.now();
    let mode = auth_mode(&core.conn)?;
    if !mode.auto_login {
        return Ok(json!({ "ok": false, "reason": "unavailable" }));
    }
    let Some(row) = mode.sole_admin else {
        return Ok(json!({ "ok": false, "reason": "unavailable" }));
    };

    let answer = start_session(core, sender, now, &row)?;
    safe_audit(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: Some(&row.id),
            entity: "auth",
            entity_id: &row.id,
            action: "login",
            before: None,
            after: Some(json!({
                "success": true,
                "username": row.username,
                "method": "auto",
            })),
        },
    );
    Ok(answer)
}

/// Ported from `tests/auth.test.ts` and `tests/auth-hardening.test.ts`.
#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    use super::*;
    use crate::dispatch::CoreConfig;

    const PEPPER: &str = "test-pepper";
    const WINDOW: Sender = Sender {
        id: 7,
        trusted: true,
        subframe: false,
    };

    fn open_core(argon: ArgonParams) -> Core {
        Core::open(CoreConfig {
            db_path: ":memory:".to_string(),
            migrations_dir: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle"),
            pepper: PEPPER.to_string(),
            argon,
            app_version: "0.1.0".to_string(),
            system_language: "en-US".to_string(),
            backups_dir: None,
            suppress_welcome: true,
        })
        .expect("open core")
    }

    fn try_login(core: &mut Core, username: &str) -> (Value, Duration) {
        let start = Instant::now();
        let answer = core.invoke(
            &WINDOW,
            "auth:login",
            json!({ "username": username, "password": "wrong-password-1" }),
        );
        (answer, start.elapsed())
    }

    #[test]
    fn the_production_cost_is_argon2id_19_mib_two_passes() {
        let stored =
            hash_password(PEPPER, &ArgonParams::default(), "correct horse 1").expect("hash");
        assert!(
            stored.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"),
            "{stored}"
        );
        let verify = |pepper: &str, password: &str| {
            verify_password(pepper, &ArgonParams::default(), &stored, password)
        };
        assert!(verify(PEPPER, "correct horse 1"));
        assert!(!verify(PEPPER, "correct horse 2"));
        assert!(!verify("another-pepper", "correct horse 1"));
        assert!(!needs_rehash(&stored, &ArgonParams::default()));
        // A cheaper stored hash is upgraded at the next sign-in.
        assert!(needs_rehash(
            "$argon2id$v=19$m=1024,t=2,p=1$c2FsdHNhbHQ$aGFzaA",
            &ArgonParams::default()
        ));
    }

    /// Hashing fails with a cost argon2 refuses, so the internal error shows
    /// that a sign-in with an unknown name does reach argon2.
    #[test]
    fn an_unknown_user_reaches_argon2() {
        let mut core = open_core(ArgonParams {
            memory_cost: 1,
            time_cost: 2,
            parallelism: 1,
        });
        let (answer, _) = try_login(&mut core, "ghost");
        assert_ne!(answer["reason"], "invalid_credentials", "{answer}");
    }

    #[test]
    fn an_unknown_user_costs_as_much_as_a_wrong_password() {
        let mut core = open_core(ArgonParams::default());
        let hash =
            hash_password(PEPPER, &ArgonParams::default(), "right-password-1").expect("hash");
        core.conn
            .execute(
                "INSERT INTO users (id, username, password_hash, role, created_at)
                 VALUES ('u1', 'budi', ?, 'admin', 1)",
                [hash],
            )
            .expect("user");

        // The fastest of four tries each; the fifth failure would throttle.
        let mut known = Duration::MAX;
        let mut unknown = Duration::MAX;
        for _ in 0..4 {
            for (name, fastest) in [("budi", &mut known), ("ghost", &mut unknown)] {
                let (answer, elapsed) = try_login(&mut core, name);
                assert_eq!(
                    answer,
                    json!({ "ok": false, "reason": "invalid_credentials" })
                );
                *fastest = elapsed.min(*fastest);
            }
        }
        // One evaluation less would halve it, one more would add half.
        assert!(
            unknown > known.mul_f64(0.6) && unknown < known.mul_f64(1.4),
            "known {known:?}, unknown {unknown:?}"
        );
    }

    #[test]
    fn an_account_older_than_the_install_pepper_signs_in_and_is_upgraded() {
        let mut core = open_core(ArgonParams::default());
        let hash =
            hash_password(FIRST_PEPPER, &ArgonParams::default(), "old-password-1").expect("hash");
        core.conn
            .execute(
                "INSERT INTO users (id, username, password_hash, role, created_at)
                 VALUES ('u1', 'budi', ?, 'admin', 1)",
                [hash],
            )
            .expect("user");
        let sender = Sender {
            id: 1,
            trusted: true,
            subframe: false,
        };
        let login = json!({ "username": "budi", "password": "old-password-1" });
        assert_eq!(
            core.invoke(&sender, "auth:login", login.clone())["ok"],
            true
        );
        let stored: String = core
            .conn
            .query_row("SELECT password_hash FROM users", [], |row| row.get(0))
            .expect("hash");
        let params = ArgonParams::default();
        assert!(verify_password(PEPPER, &params, &stored, "old-password-1"));
        assert_eq!(core.invoke(&sender, "auth:login", login)["ok"], true);
    }
}
