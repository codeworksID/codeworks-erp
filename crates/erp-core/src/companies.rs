//! The companies of this install (`src/main/companies/service.ts`).
//!
//! The list, the names and the memberships live in the home file; every
//! company's own data lives in its own file (`company_db.rs`). The caller's
//! company always comes from their session. These channels run on the home
//! file, so `core.conn` is the home file here.

use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::company_db::{
    ensure_home_company, member_companies, role_in, CompanyUnavailable, HOME_COMPANY_ID,
};
use crate::dispatch::{Core, Sender};
use crate::error::CoreError;
use crate::jsfmt::js_trim;
use crate::session::Bound;
use crate::users::{self, UserError};
use crate::{accounting, guard, region};

enum Failure {
    Unavailable(i64),
    User(UserError),
    /// A ready envelope from the region checks.
    Refused(Value),
    Core(CoreError),
}

impl From<CompanyUnavailable> for Failure {
    fn from(error: CompanyUnavailable) -> Self {
        Failure::Unavailable(error.0)
    }
}

impl From<UserError> for Failure {
    fn from(error: UserError) -> Self {
        Failure::User(error)
    }
}

impl From<CoreError> for Failure {
    fn from(error: CoreError) -> Self {
        Failure::Core(error)
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        Failure::Core(CoreError::Sqlite(error))
    }
}

impl From<Failure> for Value {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Unavailable(id) => guard::company_not_found(id),
            Failure::User(error) => error.envelope(),
            Failure::Refused(envelope) => envelope,
            Failure::Core(error) => {
                eprintln!("companies: {error}");
                guard::internal_error("internal error")
            }
        }
    }
}

fn field_str<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// One company as its member sees it; refused when they are not a member.
/// The second value is the caller's role there.
fn company_item(
    core: &mut Core,
    id: i64,
    user_id: &str,
    current_id: i64,
) -> Result<(Value, &'static str), Failure> {
    let name: Option<String> = core
        .conn
        .query_row("SELECT name FROM companies WHERE id = ?", [id], |row| {
            row.get(0)
        })
        .optional()?;
    let (Some(name), Some(role)) = (name, role_in(&core.conn, id, user_id)?) else {
        return Err(Failure::Unavailable(id));
    };
    let region = core.company_conn(id).ok().map(region::effective);
    let item = json!({
        "id": id,
        "name": name,
        "role": role,
        "isCurrent": id == current_id,
        "country": region.as_ref().map_or("", |region| region.country.as_str()),
        "baseCurrency": region.as_ref().map_or("", |region| region.base_currency.as_str()),
        "available": region.is_some(),
    });
    Ok((item, role))
}

fn list(core: &mut Core, caller: &Bound) -> Result<Value, Failure> {
    let mut companies = Vec::new();
    for id in member_companies(&core.conn, &caller.user_id)? {
        companies.push(company_item(core, id, &caller.user_id, caller.company_id)?.0);
    }
    Ok(json!({ "ok": true, "companies": companies }))
}

/// Move the calling window's session to a company.
fn switch(
    core: &mut Core,
    sender: &Sender,
    caller: &Bound,
    payload: &Value,
) -> Result<Value, Failure> {
    let id = payload
        .get("companyId")
        .and_then(crate::validate::json_integer)
        .unwrap_or_default();
    let (item, role) = company_item(core, id, &caller.user_id, id)?;
    if !core.company_available(id) {
        return Err(Failure::Unavailable(id));
    }
    let home_admin = role_in(&core.conn, HOME_COMPANY_ID, &caller.user_id)? == Some("admin");
    // The database first: when that fails, the window stays where it was.
    core.conn.execute(
        "UPDATE sessions SET company_id = ? WHERE token_hash = ?",
        params![id, caller.token_hash],
    )?;
    core.sessions
        .enter_company(sender.id, id, role, home_admin)
        .ok_or(Failure::Unavailable(id))?;
    Ok(json!({ "ok": true, "company": item }))
}

/// A new file with the starter accounts and the chosen region, then the
/// company itself with the caller as its administrator. Any failure removes
/// the new file again; the caller is not switched.
fn create(core: &mut Core, caller: &Bound, payload: &Value) -> Result<Value, Failure> {
    if let Some(refused) = region::check_input(payload) {
        return Err(Failure::Refused(refused));
    }
    let id: i64 = core.conn.query_row(
        "SELECT COALESCE(MAX(id), 1) + 1 FROM companies",
        [],
        |row| row.get(0),
    )?;
    core.create_company_file(id)?;
    if let Err(error) = fill_company(core, caller, payload, id) {
        core.discard_company_file(id);
        return Err(error);
    }
    let (item, _) = company_item(core, id, &caller.user_id, caller.company_id)?;
    Ok(json!({ "ok": true, "company": item }))
}

fn fill_company(core: &mut Core, caller: &Bound, payload: &Value, id: i64) -> Result<(), Failure> {
    let now = core.now();
    let user_id = caller.user_id.as_str();
    core.sync_users_copy(id, None)?;
    let applied = core.with_company(id, |core| -> Result<Value, CoreError> {
        accounting::seed_chart_of_accounts(core.connection(), now)?;
        Ok(region::apply(core, payload, Some(user_id)))
    })??;
    if applied["ok"] != json!(true) {
        return Err(Failure::Refused(applied));
    }

    let name = js_trim(field_str(payload, "name"));
    let tx = core.conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO companies (id, name, created_at, created_by_user_id) VALUES (?, ?, ?, ?)",
        params![id, name, now, user_id],
    )?;
    tx.execute(
        "INSERT INTO company_users (company_id, user_id, role, created_at)
         VALUES (?, ?, 'admin', ?)",
        params![id, user_id, now],
    )?;
    audit::write(
        &tx,
        now,
        Some(user_id),
        Entry {
            actor: None,
            entity: "company",
            entity_id: &id.to_string(),
            action: "create",
            before: None,
            after: Some(json!({
                "id": id,
                "name": name,
                "country": field_str(payload, "country"),
                "baseCurrency": field_str(payload, "baseCurrency"),
            })),
        },
    )?;
    // The copy now knows the caller is an administrator here.
    core.sync_users_copy(id, Some(user_id))?;
    tx.commit()?;
    Ok(())
}

/// Rename the caller's current company.
fn rename(core: &mut Core, caller: &Bound, payload: &Value) -> Result<Value, Failure> {
    let id = caller.company_id;
    let name = js_trim(field_str(payload, "name"));
    let tx = core.conn.unchecked_transaction()?;
    let before: String = tx.query_row("SELECT name FROM companies WHERE id = ?", [id], |row| {
        row.get(0)
    })?;
    tx.execute(
        "UPDATE companies SET name = ? WHERE id = ?",
        params![name, id],
    )?;
    audit::write(
        &tx,
        core.now(),
        Some(&caller.user_id),
        Entry {
            actor: None,
            entity: "company",
            entity_id: &id.to_string(),
            action: "update",
            before: Some(json!({ "name": before })),
            after: Some(json!({ "name": name })),
        },
    )?;
    tx.commit()?;
    let (item, _) = company_item(core, id, &caller.user_id, id)?;
    Ok(json!({ "ok": true, "company": item }))
}

/// Take a person out of the current company.
fn remove_member(core: &mut Core, caller: &Bound, payload: &Value) -> Result<Value, Failure> {
    let company_id = caller.company_id;
    let user_id = field_str(payload, "userId");
    let live = core
        .conn
        .query_row(
            "SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL",
            [user_id],
            |_| Ok(()),
        )
        .optional()?;
    let role = role_in(&core.conn, company_id, user_id)?.filter(|_| live.is_some());
    let Some(role) = role else {
        return Err(UserError::NotFound(user_id.to_string()).into());
    };
    if users::is_last_active_admin(&core.conn, company_id, user_id)? {
        return Err(UserError::LastAdmin.into());
    }
    if member_companies(&core.conn, user_id)?.len() == 1 {
        return Err(UserError::LastCompany(user_id.to_string()).into());
    }

    let now = core.now();
    let tx = core.conn.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM company_users WHERE company_id = ? AND user_id = ?",
        params![company_id, user_id],
    )?;
    if company_id == HOME_COMPANY_ID {
        // Company 1 keeps the role on the person; a non-member is a plain user.
        tx.execute("UPDATE users SET role = 'user' WHERE id = ?", [user_id])?;
    }
    users::revoke_sessions(&tx, user_id, now)?;
    audit::write(
        &tx,
        now,
        Some(&caller.user_id),
        Entry {
            actor: None,
            entity: "users",
            entity_id: user_id,
            action: "update",
            before: Some(json!({ "companyId": company_id, "member": true, "role": role })),
            after: Some(json!({ "companyId": company_id, "member": false })),
        },
    )?;
    tx.commit()?;
    core.sessions.clear_for_user(user_id);
    core.sync_users_copy(company_id, Some(user_id))?;
    Ok(json!({ "ok": true }))
}

pub(crate) fn handle(core: &mut Core, sender: &Sender, channel: &str, payload: &Value) -> Value {
    let Some(caller) = core.caller.clone() else {
        return guard::unauthenticated(channel);
    };
    let ensured = ensure_home_company(&core.conn, core.now()).map_err(Failure::from);
    ensured
        .and_then(|()| match channel {
            "companies:list" => list(core, &caller),
            "companies:switch" => switch(core, sender, &caller, payload),
            "companies:create" => create(core, &caller, payload),
            "companies:rename" => rename(core, &caller, payload),
            "companies:removeMember" => remove_member(core, &caller, payload),
            _ => Ok(guard::handler_not_implemented(channel)),
        })
        .unwrap_or_else(Value::from)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::{ArgonParams, CoreConfig};

    #[test]
    fn a_switch_that_cannot_be_saved_leaves_the_window_where_it_was() {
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
            suppress_welcome: true,
        })
        .expect("open core");
        let user = core
            .seed_user("boss", "boss-pass-1", "admin")
            .expect("user");
        ensure_home_company(&core.conn, 1).expect("home");
        core.create_company_file(2).expect("file");
        core.conn
            .execute_batch(&format!(
                "INSERT INTO companies (id, name, created_at) VALUES (2, 'Beta', 1);
                 INSERT INTO company_users VALUES (2, '{user}', 'admin', 1);
                 INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at)
                   VALUES ('s', '{user}', '{}', 1, 9999999999);
                 CREATE TRIGGER full BEFORE UPDATE ON sessions
                   BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;",
                crate::session::hash_token("token")
            ))
            .expect("rows");
        let sender = Sender {
            id: 1,
            trusted: true,
            subframe: false,
        };
        let role = "admin".to_string();
        core.sessions
            .bind(1, user, "boss".to_string(), role, "token", 9_999_999_999);

        let payload = json!({ "companyId": 2 });
        let refused = core.invoke(&sender, "companies:switch", payload.clone());
        assert_eq!(refused["ok"], json!(false));
        let company = |core: &mut Core| core.sessions.actor(1, 2).expect("session").company_id;
        assert_eq!(company(&mut core), 1);

        core.conn.execute_batch("DROP TRIGGER full").expect("room");
        let done = core.invoke(&sender, "companies:switch", payload);
        assert_eq!(done["ok"], json!(true), "{done}");
        assert_eq!(company(&mut core), 2);
    }
}
