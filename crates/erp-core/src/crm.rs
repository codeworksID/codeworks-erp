//! `crm:*` channels: pipeline stages, leads, deals and activities.
//!
//! Mirrors `src/main/crm/*.ts`. Staff see only what they own or are
//! assigned; a record the caller may not see is reported exactly like a
//! missing one, so nobody can probe for ids.

use std::collections::HashSet;

use rusqlite::{named_params, params, Connection, OptionalExtension, Row};
use serde_json::{json, Map, Value};

use crate::audit::{self, Entry};
use crate::company_db::Members;
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::validate::json_integer;
use crate::{guard, jsfmt, masters, money, region, sales};

// ── Refusals ────────────────────────────────────────────────────────────

enum CrmError {
    Refused(&'static str, String),
    Internal(String),
}

type CrmResult<T> = Result<T, CrmError>;

impl CrmError {
    fn envelope(&self) -> Value {
        match self {
            CrmError::Refused(code, message) => {
                json!({ "ok": false, "code": code, "message": message })
            }
            CrmError::Internal(message) => guard::internal_error(message),
        }
    }
}

impl From<rusqlite::Error> for CrmError {
    fn from(error: rusqlite::Error) -> Self {
        CrmError::Internal(error.to_string())
    }
}

impl From<CoreError> for CrmError {
    fn from(error: CoreError) -> Self {
        CrmError::Internal(error.to_string())
    }
}

fn not_found(what: &str, id: &str) -> CrmError {
    CrmError::Refused("CRM_NOT_FOUND", format!("{what}_not_found: {id}"))
}

fn invalid(message: impl Into<String>) -> CrmError {
    CrmError::Refused("CRM_INVALID_INPUT", message.into())
}

fn conflict(message: impl Into<String>) -> CrmError {
    CrmError::Refused("CRM_CONFLICT", message.into())
}

// ── Payload helpers ─────────────────────────────────────────────────────

fn str_of<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

fn required<'a>(payload: &'a Value, key: &str) -> &'a str {
    str_of(payload, key).unwrap_or_default()
}

/// Trimmed text; empty becomes null.
fn clean(value: Option<&str>) -> Option<String> {
    let text = jsfmt::js_trim(value.unwrap_or_default());
    (!text.is_empty()).then(|| text.to_string())
}

/// The stored value when the field was omitted, the given one otherwise.
fn patch_text(payload: &Value, key: &str, stored: Option<String>) -> Option<String> {
    match payload.get(key) {
        None => stored,
        Some(value) => clean(value.as_str()),
    }
}

/// Like `patch_text` for ids and dates, which are taken as they are.
fn patch_raw(payload: &Value, key: &str, stored: Option<String>) -> Option<String> {
    match payload.get(key) {
        None => stored,
        Some(value) => value.as_str().map(str::to_string),
    }
}

fn patch_int(payload: &Value, key: &str, stored: Option<i64>) -> Option<i64> {
    match payload.get(key) {
        None => stored,
        Some(value) => json_integer(value),
    }
}

fn dec4(text: &str) -> CrmResult<String> {
    Ok(money::money(&jsfmt::parse_decimal(text)?))
}

fn stored_text(value: &Value, key: &str) -> Option<String> {
    str_of(value, key).map(str::to_string)
}

// ── Visibility (design D4) ──────────────────────────────────────────────

struct Viewer<'a> {
    user_id: Option<&'a str>,
    admin: bool,
    /// Who belongs to the current company.
    members: Members<'a>,
}

/// Outside an IPC call there is no actor and nobody to restrict.
fn viewer<'a>(
    conn: &Connection,
    members: Members<'a>,
    actor: Option<&'a str>,
) -> CrmResult<Viewer<'a>> {
    let admin = match actor {
        None => true,
        Some(id) => {
            let role: Option<String> = conn
                .query_row("SELECT role FROM users WHERE id = ?", [id], |row| {
                    row.get(0)
                })
                .optional()?;
            role.as_deref() == Some("admin")
        }
    };
    Ok(Viewer {
        user_id: actor,
        admin,
        members,
    })
}

const LEAD_VISIBLE: &str = "(l.deleted_at IS NULL AND (:admin = 1 OR l.owner_user_id = :me))";
const DEAL_VISIBLE: &str = "(d.deleted_at IS NULL AND (:admin = 1 OR d.owner_user_id = :me))";
/// `a` joined with its lead `l` and deal `d`.
const ACTIVITY_VISIBLE: &str = "((a.lead_id IS NULL OR l.deleted_at IS NULL) \
     AND (a.deal_id IS NULL OR d.deleted_at IS NULL) \
     AND (:admin = 1 OR a.assigned_user_id = :me OR l.owner_user_id = :me \
          OR d.owner_user_id = :me))";

/// The status of a lead the caller may see.
fn require_lead(conn: &Connection, v: &Viewer, id: &str) -> CrmResult<String> {
    conn.query_row(
        &format!("SELECT l.status FROM crm_leads l WHERE l.id = :id AND {LEAD_VISIBLE}"),
        named_params! { ":id": id, ":admin": v.admin, ":me": v.user_id },
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(|| not_found("lead", id))
}

/// The status of a deal the caller may see.
fn require_deal(conn: &Connection, v: &Viewer, id: &str) -> CrmResult<String> {
    conn.query_row(
        &format!("SELECT d.status FROM crm_deals d WHERE d.id = :id AND {DEAL_VISIBLE}"),
        named_params! { ":id": id, ":admin": v.admin, ":me": v.user_id },
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(|| not_found("deal", id))
}

fn require_activity(conn: &Connection, v: &Viewer, id: &str) -> CrmResult<()> {
    conn.query_row(
        &format!(
            "SELECT 1 FROM crm_activities a \
             LEFT JOIN crm_leads l ON l.id = a.lead_id LEFT JOIN crm_deals d ON d.id = a.deal_id \
             WHERE a.id = :id AND {ACTIVITY_VISIBLE}"
        ),
        named_params! { ":id": id, ":admin": v.admin, ":me": v.user_id },
        |_| Ok(()),
    )
    .optional()?
    .ok_or_else(|| not_found("activity", id))
}

fn exists(conn: &Connection, sql: &str, id: &str) -> CrmResult<bool> {
    Ok(conn.query_row(sql, [id], |_| Ok(())).optional()?.is_some())
}

/// Only an admin may name somebody else; the user must exist and be active.
fn check_user(conn: &Connection, v: &Viewer, user_id: &str, role: &str) -> CrmResult<()> {
    if !v.admin && v.user_id != Some(user_id) {
        return Err(CrmError::Refused(
            "FORBIDDEN",
            format!("crm_{role}_forbidden"),
        ));
    }
    if exists(
        conn,
        "SELECT 1 FROM users WHERE id = ? AND is_active = 1 AND deleted_at IS NULL",
        user_id,
    )? && v.members.contains(user_id)?
    {
        Ok(())
    } else {
        Err(invalid(format!("{role}_not_found: {user_id}")))
    }
}

fn check_customer(conn: &Connection, id: &str) -> CrmResult<()> {
    if exists(
        conn,
        "SELECT 1 FROM customers WHERE id = ? AND deleted_at IS NULL",
        id,
    )? {
        Ok(())
    } else {
        Err(invalid(format!("customer_not_found: {id}")))
    }
}

fn check_item(conn: &Connection, id: &str) -> CrmResult<()> {
    if exists(
        conn,
        "SELECT 1 FROM items WHERE id = ? AND deleted_at IS NULL AND is_active = 1",
        id,
    )? {
        Ok(())
    } else {
        Err(invalid(format!("item_not_found: {id}")))
    }
}

struct Change<'a> {
    entity: &'a str,
    id: &'a str,
    action: &'a str,
    before: Option<Value>,
    after: Option<Value>,
}

fn write_audit(conn: &Connection, now: i64, v: &Viewer, change: Change) -> CrmResult<()> {
    audit::write(
        conn,
        now,
        v.user_id,
        Entry {
            actor: v.user_id,
            entity: change.entity,
            entity_id: change.id,
            action: change.action,
            before: change.before,
            after: change.after,
        },
    )?;
    Ok(())
}

// ── Stages (design D5) ──────────────────────────────────────────────────

fn list_stages(conn: &Connection, include_inactive: bool) -> CrmResult<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT s.id, s.system_key, s.name, s.sort_order, s.is_active, \
                (SELECT COUNT(*) FROM crm_deals d \
                 WHERE d.stage_id = s.id AND d.status = 'open' AND d.deleted_at IS NULL) \
         FROM crm_stages s WHERE ? = 1 OR s.is_active = 1 ORDER BY s.sort_order, s.rowid",
    )?;
    let rows = stmt.query_map([include_inactive], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "systemKey": row.get::<_, Option<String>>(1)?,
            "name": row.get::<_, Option<String>>(2)?,
            "sortOrder": row.get::<_, i64>(3)?,
            "isActive": row.get::<_, i64>(4)? == 1,
            "openDeals": row.get::<_, i64>(5)?,
        }))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn save_stages(conn: &Connection, now: i64, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let before = list_stages(conn, true)?;
    let empty = Vec::new();
    let given = payload
        .get("stages")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let active = |stage: &Value| stage.get("isActive") == Some(&Value::Bool(true));
    let stored = |id: &str| before.iter().find(|stage| str_of(stage, "id") == Some(id));

    for id in given.iter().filter_map(|stage| str_of(stage, "id")) {
        if stored(id).is_none() {
            return Err(invalid(format!("stage_not_found: {id}")));
        }
    }
    let mut seen: HashSet<&str> = HashSet::new();
    for id in given.iter().filter_map(|stage| str_of(stage, "id")) {
        if !seen.insert(id) {
            return Err(invalid(format!("stage_duplicate: {id}")));
        }
    }
    for id in before.iter().filter_map(|stage| str_of(stage, "id")) {
        if !seen.contains(id) {
            return Err(invalid(format!("stage_missing: {id}")));
        }
    }
    if given
        .iter()
        .any(|stage| str_of(stage, "id").is_none() && clean(str_of(stage, "name")).is_none())
    {
        return Err(invalid("stage_name_required"));
    }
    if !given.iter().any(active) {
        return Err(invalid("stage_none_active"));
    }
    for stage in given {
        let Some(id) = str_of(stage, "id") else {
            continue;
        };
        let in_use = stored(id).is_some_and(|old| {
            active(old) && old.get("openDeals").and_then(Value::as_i64).unwrap_or(0) > 0
        });
        if in_use && !active(stage) {
            return Err(conflict(format!("stage_in_use: {id}")));
        }
    }

    let tx = conn.unchecked_transaction()?;
    for (index, stage) in given.iter().enumerate() {
        let name = clean(str_of(stage, "name"));
        let order = index as i64;
        match str_of(stage, "id") {
            Some(id) => tx.execute(
                "UPDATE crm_stages SET name = ?, sort_order = ?, is_active = ?, updated_at = ? \
                 WHERE id = ?",
                params![name, order, active(stage), now, id],
            )?,
            None => tx.execute(
                "INSERT INTO crm_stages (id, system_key, name, sort_order, is_active, \
                 created_at, updated_at) VALUES (?, NULL, ?, ?, ?, ?, ?)",
                params![nanoid::nanoid!(), name, order, active(stage), now, now],
            )?,
        };
    }
    let after = Value::Array(list_stages(&tx, true)?);
    write_audit(
        &tx,
        now,
        v,
        Change {
            entity: "crm_stages",
            id: "crm_stages",
            action: "save",
            before: Some(Value::Array(before)),
            after: Some(after.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "stages": after }))
}

// ── Leads (design D6) ───────────────────────────────────────────────────

const LEAD_SELECT: &str = "SELECT l.id, l.contact_name, l.company, l.email, l.phone, l.source, \
        l.status, l.customer_id, c.name, l.owner_user_id, COALESCE(u.display_name, u.username), \
        l.note, \
        (SELECT COUNT(*) FROM crm_deals d \
         WHERE d.lead_id = l.id AND d.status = 'open' AND d.deleted_at IS NULL), \
        l.created_at, l.updated_at \
     FROM crm_leads l JOIN users u ON u.id = l.owner_user_id \
     LEFT JOIN customers c ON c.id = l.customer_id";

fn lead_shape(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "contactName": row.get::<_, String>(1)?,
        "company": row.get::<_, Option<String>>(2)?,
        "email": row.get::<_, Option<String>>(3)?,
        "phone": row.get::<_, Option<String>>(4)?,
        "source": row.get::<_, Option<String>>(5)?,
        "status": row.get::<_, String>(6)?,
        "customerId": row.get::<_, Option<String>>(7)?,
        "customerName": row.get::<_, Option<String>>(8)?,
        "ownerUserId": row.get::<_, String>(9)?,
        "ownerName": row.get::<_, String>(10)?,
        "note": row.get::<_, Option<String>>(11)?,
        "openDeals": row.get::<_, i64>(12)?,
        "createdAt": row.get::<_, i64>(13)?,
        "updatedAt": row.get::<_, i64>(14)?,
    }))
}

fn read_lead(conn: &Connection, id: &str) -> CrmResult<Value> {
    conn.query_row(&format!("{LEAD_SELECT} WHERE l.id = ?"), [id], lead_shape)
        .optional()?
        .ok_or_else(|| not_found("lead", id))
}

fn list_leads(conn: &Connection, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let mut stmt = conn.prepare(&format!(
        "{LEAD_SELECT} WHERE {LEAD_VISIBLE} \
           AND (:status IS NULL OR l.status = :status) \
           AND (:owner IS NULL OR l.owner_user_id = :owner) \
           AND (:search IS NULL OR instr(lower(l.contact_name), lower(:search)) > 0 \
                OR instr(lower(l.company), lower(:search)) > 0 \
                OR instr(lower(l.email), lower(:search)) > 0) \
         ORDER BY l.created_at DESC, l.rowid DESC"
    ))?;
    let rows = stmt.query_map(
        named_params! {
            ":admin": v.admin,
            ":me": v.user_id,
            ":status": str_of(payload, "status"),
            ":owner": str_of(payload, "ownerUserId"),
            ":search": clean(str_of(payload, "search")),
        },
        lead_shape,
    )?;
    let leads: Vec<Value> = rows.collect::<Result<_, _>>()?;
    Ok(json!({ "ok": true, "leads": leads }))
}

/// The owner of a saved record: the given one, else the stored one, else
/// the caller.
fn owner_of(payload: &Value, key: &str, before: Option<&Value>, v: &Viewer) -> Option<String> {
    str_of(payload, key)
        .or_else(|| before.and_then(|value| str_of(value, key)))
        .or(v.user_id)
        .map(str::to_string)
}

fn save_lead(conn: &Connection, now: i64, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let given_id = str_of(payload, "id");
    if let Some(id) = given_id {
        require_lead(conn, v, id)?;
    }
    if let Some(owner) = str_of(payload, "ownerUserId") {
        check_user(conn, v, owner, "owner")?;
    }
    if let Some(customer) = str_of(payload, "customerId") {
        check_customer(conn, customer)?;
    }
    let before = given_id.map(|id| read_lead(conn, id)).transpose()?;
    let old = |key: &str| before.as_ref().and_then(|lead| stored_text(lead, key));
    let status = str_of(payload, "status").map(str::to_string);
    if status.is_some() && old("status").as_deref() == Some("converted") {
        return Err(conflict(format!(
            "lead_converted: {}",
            given_id.unwrap_or_default()
        )));
    }
    let owner = owner_of(payload, "ownerUserId", before.as_ref(), v)
        .ok_or_else(|| invalid("owner_not_found: "))?;
    let id = given_id.map_or_else(|| nanoid::nanoid!(), str::to_string);
    let contact_name = jsfmt::js_trim(required(payload, "contactName"));
    let company = patch_text(payload, "company", old("company"));
    let email = patch_text(payload, "email", old("email"));
    let phone = patch_text(payload, "phone", old("phone"));
    let source = patch_text(payload, "source", old("source"));
    let status = status
        .or_else(|| old("status"))
        .unwrap_or_else(|| "new".to_string());
    let customer_id = patch_raw(payload, "customerId", old("customerId"));
    let note = patch_text(payload, "note", old("note"));

    let tx = conn.unchecked_transaction()?;
    if before.is_none() {
        tx.execute(
            "INSERT INTO crm_leads (id, contact_name, company, email, phone, source, status, \
             customer_id, owner_user_id, note, created_by_user_id, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id,
                contact_name,
                company,
                email,
                phone,
                source,
                status,
                customer_id,
                owner,
                note,
                v.user_id,
                now,
                now
            ],
        )?;
    } else {
        tx.execute(
            "UPDATE crm_leads SET contact_name = ?, company = ?, email = ?, phone = ?, \
             source = ?, status = ?, customer_id = ?, owner_user_id = ?, note = ?, \
             updated_at = ? WHERE id = ?",
            params![
                contact_name,
                company,
                email,
                phone,
                source,
                status,
                customer_id,
                owner,
                note,
                now,
                id
            ],
        )?;
    }
    let after = read_lead(&tx, &id)?;
    write_audit(
        &tx,
        now,
        v,
        Change {
            entity: "crm_lead",
            id: &id,
            action: if before.is_none() { "create" } else { "update" },
            before,
            after: Some(after.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "lead": after }))
}

fn delete_lead(conn: &Connection, now: i64, v: &Viewer, id: &str) -> CrmResult<Value> {
    require_lead(conn, v, id)?;
    let before = read_lead(conn, id)?;
    if before.get("openDeals").and_then(Value::as_i64).unwrap_or(0) > 0 {
        return Err(conflict(format!("lead_has_open_deals: {id}")));
    }
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE crm_leads SET deleted_at = ?, updated_at = ? WHERE id = ?",
        params![now, now, id],
    )?;
    write_audit(
        &tx,
        now,
        v,
        Change {
            entity: "crm_lead",
            id,
            action: "delete",
            before: Some(before),
            after: None,
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

// ── Deals (design D7) ───────────────────────────────────────────────────

const DEAL_SELECT: &str = "SELECT d.id, d.title, d.lead_id, l.contact_name, d.customer_id, c.name, \
        d.stage_id, s.system_key, s.name, d.status, d.expected_value, d.expected_close_date, \
        d.probability, d.lost_reason, d.quote_id, q.document_number, d.closed_at, \
        d.owner_user_id, COALESCE(u.display_name, u.username), d.note, d.created_at, d.updated_at \
     FROM crm_deals d JOIN crm_stages s ON s.id = d.stage_id JOIN users u ON u.id = d.owner_user_id \
     LEFT JOIN crm_leads l ON l.id = d.lead_id \
     LEFT JOIN customers c ON c.id = d.customer_id \
     LEFT JOIN sales_quotes q ON q.id = d.quote_id";

/// `expected_value` is always stored with four decimals.
fn deal_shape(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "title": row.get::<_, String>(1)?,
        "leadId": row.get::<_, Option<String>>(2)?,
        "leadName": row.get::<_, Option<String>>(3)?,
        "customerId": row.get::<_, Option<String>>(4)?,
        "customerName": row.get::<_, Option<String>>(5)?,
        "stageId": row.get::<_, String>(6)?,
        "stageKey": row.get::<_, Option<String>>(7)?,
        "stageName": row.get::<_, Option<String>>(8)?,
        "status": row.get::<_, String>(9)?,
        "expectedValue": row.get::<_, String>(10)?,
        "expectedCloseDate": row.get::<_, Option<String>>(11)?,
        "probability": row.get::<_, i64>(12)?,
        "lostReason": row.get::<_, Option<String>>(13)?,
        "quoteId": row.get::<_, Option<String>>(14)?,
        "quoteNumber": row.get::<_, Option<String>>(15)?,
        "closedAt": row.get::<_, Option<i64>>(16)?,
        "ownerUserId": row.get::<_, String>(17)?,
        "ownerName": row.get::<_, String>(18)?,
        "note": row.get::<_, Option<String>>(19)?,
        "createdAt": row.get::<_, i64>(20)?,
        "updatedAt": row.get::<_, i64>(21)?,
    }))
}

fn read_deal(conn: &Connection, id: &str) -> CrmResult<Value> {
    conn.query_row(&format!("{DEAL_SELECT} WHERE d.id = ?"), [id], deal_shape)
        .optional()?
        .ok_or_else(|| not_found("deal", id))
}

fn read_deal_lines(conn: &Connection, deal_id: &str) -> CrmResult<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT dl.id, dl.item_id, i.sku, i.name, dl.qty, dl.unit_price, dl.tax_rate \
         FROM crm_deal_lines dl JOIN items i ON i.id = dl.item_id \
         WHERE dl.deal_id = ? ORDER BY dl.sort_order",
    )?;
    let rows = stmt.query_map([deal_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
        ))
    })?;
    let mut lines = Vec::new();
    for row in rows {
        let (id, item_id, sku, item_name, qty, unit_price, tax_rate) = row?;
        let total = money::to_base(
            &jsfmt::parse_decimal(&qty)?,
            &jsfmt::parse_decimal(&unit_price)?,
        )?;
        lines.push(json!({
            "id": id,
            "itemId": item_id,
            "sku": sku,
            "itemName": item_name,
            "qty": qty,
            "unitPrice": unit_price,
            "taxRate": tax_rate,
            "lineTotal": money::money(&total),
        }));
    }
    Ok(lines)
}

/// The deal with its lines, without activities (the audited shape).
fn deal_with_lines(conn: &Connection, id: &str) -> CrmResult<Value> {
    let mut deal = read_deal(conn, id)?;
    deal["lines"] = Value::Array(read_deal_lines(conn, id)?);
    Ok(deal)
}

fn deal_detail(conn: &Connection, id: &str) -> CrmResult<Value> {
    let mut deal = deal_with_lines(conn, id)?;
    let mut stmt = conn.prepare(&format!(
        "{ACTIVITY_SELECT} WHERE a.deal_id = ? ORDER BY a.due_at_utc, a.rowid"
    ))?;
    let activities: Vec<Value> = stmt
        .query_map([id], activity_shape)?
        .collect::<Result<_, _>>()?;
    deal["activities"] = Value::Array(activities);
    Ok(deal)
}

fn list_deals(conn: &Connection, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let mut stmt = conn.prepare(&format!(
        "{DEAL_SELECT} WHERE {DEAL_VISIBLE} \
           AND (:status IS NULL OR d.status = :status) \
           AND (:stage IS NULL OR d.stage_id = :stage) \
           AND (:owner IS NULL OR d.owner_user_id = :owner) \
           AND (:lead IS NULL OR d.lead_id = :lead) \
         ORDER BY d.created_at DESC, d.rowid DESC"
    ))?;
    let rows = stmt.query_map(
        named_params! {
            ":admin": v.admin,
            ":me": v.user_id,
            ":status": str_of(payload, "status"),
            ":stage": str_of(payload, "stageId"),
            ":owner": str_of(payload, "ownerUserId"),
            ":lead": str_of(payload, "leadId"),
        },
        deal_shape,
    )?;
    let deals: Vec<Value> = rows.collect::<Result<_, _>>()?;
    Ok(json!({ "ok": true, "deals": deals }))
}

fn require_active_stage(conn: &Connection, id: &str) -> CrmResult<()> {
    if exists(
        conn,
        "SELECT 1 FROM crm_stages WHERE id = ? AND is_active = 1",
        id,
    )? {
        Ok(())
    } else {
        Err(invalid(format!("stage_not_found: {id}")))
    }
}

fn first_active_stage(conn: &Connection) -> CrmResult<String> {
    conn.query_row(
        "SELECT id FROM crm_stages WHERE is_active = 1 ORDER BY sort_order, rowid LIMIT 1",
        [],
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(|| invalid("stage_none_active"))
}

fn save_deal(conn: &Connection, now: i64, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let given_id = str_of(payload, "id");
    if let Some(id) = given_id {
        if require_deal(conn, v, id)? != "open" {
            return Err(conflict(format!("deal_not_open: {id}")));
        }
    }
    if let Some(owner) = str_of(payload, "ownerUserId") {
        check_user(conn, v, owner, "owner")?;
    }
    let mut converted_lead = None;
    if let Some(lead) = str_of(payload, "leadId") {
        match require_lead(conn, v, lead)?.as_str() {
            "disqualified" => return Err(conflict(format!("lead_disqualified: {lead}"))),
            "converted" => {}
            _ => converted_lead = Some(lead),
        }
    }
    if let Some(customer) = str_of(payload, "customerId") {
        check_customer(conn, customer)?;
    }
    if let Some(stage) = str_of(payload, "stageId") {
        require_active_stage(conn, stage)?;
    }
    let lines = payload.get("lines").and_then(Value::as_array);
    for line in lines.into_iter().flatten() {
        check_item(conn, required(line, "itemId"))?;
    }

    let before = given_id.map(|id| deal_with_lines(conn, id)).transpose()?;
    let old = |key: &str| before.as_ref().and_then(|deal| stored_text(deal, key));
    let owner = owner_of(payload, "ownerUserId", before.as_ref(), v)
        .ok_or_else(|| invalid("owner_not_found: "))?;
    let id = given_id.map_or_else(|| nanoid::nanoid!(), str::to_string);
    let title = jsfmt::js_trim(required(payload, "title"));
    let lead_id = patch_raw(payload, "leadId", old("leadId"));
    let customer_id = patch_raw(payload, "customerId", old("customerId"));
    let stage_id = match str_of(payload, "stageId")
        .map(str::to_string)
        .or_else(|| old("stageId"))
    {
        Some(stage) => stage,
        None => first_active_stage(conn)?,
    };
    let expected_value = dec4(
        &str_of(payload, "expectedValue")
            .map(str::to_string)
            .or_else(|| old("expectedValue"))
            .unwrap_or_else(|| "0".to_string()),
    )?;
    let close_date = patch_raw(payload, "expectedCloseDate", old("expectedCloseDate"));
    let stored_probability = before
        .as_ref()
        .and_then(|deal| deal.get("probability"))
        .and_then(Value::as_i64);
    let probability = patch_int(payload, "probability", stored_probability).unwrap_or(0);
    let note = patch_text(payload, "note", old("note"));

    let tx = conn.unchecked_transaction()?;
    if before.is_none() {
        tx.execute(
            "INSERT INTO crm_deals (id, title, lead_id, customer_id, stage_id, status, \
             expected_value, expected_close_date, probability, owner_user_id, note, \
             created_by_user_id, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id,
                title,
                lead_id,
                customer_id,
                stage_id,
                expected_value,
                close_date,
                probability,
                owner,
                note,
                v.user_id,
                now,
                now
            ],
        )?;
    } else {
        tx.execute(
            "UPDATE crm_deals SET title = ?, lead_id = ?, customer_id = ?, stage_id = ?, \
             expected_value = ?, expected_close_date = ?, probability = ?, owner_user_id = ?, \
             note = ?, updated_at = ? WHERE id = ?",
            params![
                title,
                lead_id,
                customer_id,
                stage_id,
                expected_value,
                close_date,
                probability,
                owner,
                note,
                now,
                id
            ],
        )?;
    }
    if let Some(lines) = lines {
        tx.execute("DELETE FROM crm_deal_lines WHERE deal_id = ?", [&id])?;
        for (index, line) in lines.iter().enumerate() {
            tx.execute(
                "INSERT INTO crm_deal_lines (id, deal_id, item_id, qty, unit_price, tax_rate, \
                 sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
                params![
                    nanoid::nanoid!(),
                    id,
                    required(line, "itemId"),
                    dec4(required(line, "qty"))?,
                    dec4(required(line, "unitPrice"))?,
                    dec4(str_of(line, "taxRate").unwrap_or("0"))?,
                    index as i64
                ],
            )?;
        }
    }
    // The deal's audit row records the automatic lead conversion.
    if let Some(lead) = converted_lead {
        tx.execute(
            "UPDATE crm_leads SET status = 'converted', updated_at = ? WHERE id = ?",
            params![now, lead],
        )?;
    }
    write_audit(
        &tx,
        now,
        v,
        Change {
            entity: "crm_deal",
            id: &id,
            action: if before.is_none() { "create" } else { "update" },
            before,
            after: Some(deal_with_lines(&tx, &id)?),
        },
    )?;
    let deal = deal_detail(&tx, &id)?;
    tx.commit()?;
    Ok(json!({ "ok": true, "deal": deal }))
}

/// Audit a status / stage change made inside the caller's transaction.
fn audit_deal_change(
    tx: &Connection,
    now: i64,
    v: &Viewer,
    id: &str,
    before: Value,
) -> CrmResult<Value> {
    let after = read_deal(tx, id)?;
    write_audit(
        tx,
        now,
        v,
        Change {
            entity: "crm_deal",
            id,
            action: "update",
            before: Some(before),
            after: Some(after.clone()),
        },
    )?;
    Ok(after)
}

fn move_deal(conn: &Connection, now: i64, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let id = required(payload, "id");
    let stage = required(payload, "stageId");
    let status = require_deal(conn, v, id)?;
    require_active_stage(conn, stage)?;
    if status == "won" {
        return Err(conflict(format!("deal_not_open: {id}")));
    }
    let tx = conn.unchecked_transaction()?;
    let before = read_deal(&tx, id)?;
    // Moving a lost deal reopens it; an open one keeps these values anyway.
    tx.execute(
        "UPDATE crm_deals SET stage_id = ?, status = 'open', lost_reason = NULL, \
         closed_at = NULL, updated_at = ? WHERE id = ?",
        params![stage, now, id],
    )?;
    let deal = audit_deal_change(&tx, now, v, id, before)?;
    tx.commit()?;
    Ok(json!({ "ok": true, "deal": deal }))
}

fn lose_deal(conn: &Connection, now: i64, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let id = required(payload, "id");
    if require_deal(conn, v, id)? != "open" {
        return Err(conflict(format!("deal_not_open: {id}")));
    }
    let tx = conn.unchecked_transaction()?;
    let before = read_deal(&tx, id)?;
    tx.execute(
        "UPDATE crm_deals SET status = 'lost', lost_reason = ?, closed_at = ?, updated_at = ? \
         WHERE id = ?",
        params![jsfmt::js_trim(required(payload, "reason")), now, now, id],
    )?;
    let deal = audit_deal_change(&tx, now, v, id, before)?;
    tx.commit()?;
    Ok(json!({ "ok": true, "deal": deal }))
}

fn delete_deal(conn: &Connection, now: i64, v: &Viewer, id: &str) -> CrmResult<Value> {
    if require_deal(conn, v, id)? == "won" {
        return Err(conflict(format!("deal_won: {id}")));
    }
    let tx = conn.unchecked_transaction()?;
    let before = deal_with_lines(&tx, id)?;
    tx.execute(
        "UPDATE crm_deals SET deleted_at = ?, updated_at = ? WHERE id = ?",
        params![now, now, id],
    )?;
    tx.execute("DELETE FROM crm_activities WHERE deal_id = ?", [id])?;
    write_audit(
        &tx,
        now,
        v,
        Change {
            entity: "crm_deal",
            id,
            action: "delete",
            before: Some(before),
            after: None,
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

// ── Winning a deal (design D8) ──────────────────────────────────────────

/// The customer of a won deal: the deal's, the lead's, or a new one made
/// from the lead.
fn customer_for_deal(tx: &Connection, now: i64, v: &Viewer, deal: &Value) -> CrmResult<String> {
    if let Some(customer) = str_of(deal, "customerId") {
        check_customer(tx, customer)?;
        return Ok(customer.to_string());
    }
    let Some(lead_id) = str_of(deal, "leadId") else {
        return Err(invalid(format!(
            "customer_required: {}",
            required(deal, "id")
        )));
    };
    let lead = read_lead(tx, lead_id)?;
    if let Some(customer) = str_of(&lead, "customerId") {
        check_customer(tx, customer)?;
        return Ok(customer.to_string());
    }
    let mut request = Map::new();
    let name = str_of(&lead, "company").unwrap_or_else(|| required(&lead, "contactName"));
    request.insert("name".to_string(), json!(name));
    for key in ["email", "phone"] {
        if let Some(text) = str_of(&lead, key) {
            request.insert(key.to_string(), json!(text));
        }
    }
    let created =
        masters::create_customer_in_tx(tx, now, v.user_id, v.user_id, &Value::Object(request))
            .map_err(CrmError::Internal)?;
    let customer_id = created
        .get("customer")
        .and_then(|customer| stored_text(customer, "id"))
        .ok_or_else(|| CrmError::Internal("customer not created".to_string()))?;
    tx.execute(
        "UPDATE crm_leads SET customer_id = ?, updated_at = ? WHERE id = ?",
        params![customer_id, now, lead_id],
    )?;
    Ok(customer_id)
}

fn win_deal(conn: &Connection, now: i64, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let id = required(payload, "id");
    let with_quote = payload
        .get("createQuote")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    // Dropping the transaction on any refusal undoes the whole conversion.
    let tx = conn.unchecked_transaction()?;
    if require_deal(&tx, v, id)? != "open" {
        return Err(conflict(format!("deal_not_open: {id}")));
    }
    let deal = read_deal(&tx, id)?;
    let lines = read_deal_lines(&tx, id)?;
    if with_quote {
        for line in &lines {
            check_item(&tx, required(line, "itemId"))?;
        }
    }
    let customer_id = customer_for_deal(&tx, now, v, &deal)?;
    let mut quote_id = None;
    if with_quote {
        let mut request = json!({
            "customerId": customer_id,
            "currencyCode": region::base_currency(&tx),
        });
        if lines.is_empty() {
            request["subtotal"] = deal["expectedValue"].clone();
            request["total"] = deal["expectedValue"].clone();
        } else {
            request["lines"] = lines
                .iter()
                .map(|line| {
                    json!({
                        "itemId": line["itemId"],
                        "description": line["itemName"],
                        "qty": line["qty"],
                        "unitPrice": line["unitPrice"],
                        "taxRate": line["taxRate"],
                    })
                })
                .collect();
        }
        let quote = sales::create_document_in_tx(&tx, now, v.user_id, "quote", &request)
            .map_err(|error| CrmError::Internal(error.to_string()))?;
        quote_id = stored_text(&quote, "id");
    }
    tx.execute(
        "UPDATE crm_deals SET status = 'won', customer_id = ?, quote_id = ?, closed_at = ?, \
         updated_at = ? WHERE id = ?",
        params![customer_id, quote_id, now, now, id],
    )?;
    let won = audit_deal_change(&tx, now, v, id, deal)?;
    tx.commit()?;
    Ok(json!({
        "ok": true,
        "deal": won,
        "customerId": customer_id,
        "quoteId": quote_id,
    }))
}

// ── Activities (design D7a) ─────────────────────────────────────────────

const ACTIVITY_SELECT: &str = "SELECT a.id, a.kind, a.subject, a.note, a.due_at_utc, \
        a.remind_at_utc, a.lead_id, a.deal_id, COALESCE(l.contact_name, d.title), \
        a.assigned_user_id, COALESCE(u.display_name, u.username), a.done_at, a.created_at, \
        a.updated_at \
     FROM crm_activities a JOIN users u ON u.id = a.assigned_user_id \
     LEFT JOIN crm_leads l ON l.id = a.lead_id LEFT JOIN crm_deals d ON d.id = a.deal_id";

fn activity_shape(row: &Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "kind": row.get::<_, String>(1)?,
        "subject": row.get::<_, String>(2)?,
        "note": row.get::<_, Option<String>>(3)?,
        "dueAtUtc": row.get::<_, i64>(4)?,
        "remindAtUtc": row.get::<_, Option<i64>>(5)?,
        "leadId": row.get::<_, Option<String>>(6)?,
        "dealId": row.get::<_, Option<String>>(7)?,
        "relatedLabel": row.get::<_, Option<String>>(8)?,
        "assignedUserId": row.get::<_, String>(9)?,
        "assignedName": row.get::<_, String>(10)?,
        "doneAt": row.get::<_, Option<i64>>(11)?,
        "createdAt": row.get::<_, i64>(12)?,
        "updatedAt": row.get::<_, i64>(13)?,
    }))
}

fn read_activity(conn: &Connection, id: &str) -> CrmResult<Value> {
    conn.query_row(
        &format!("{ACTIVITY_SELECT} WHERE a.id = ?"),
        [id],
        activity_shape,
    )
    .optional()?
    .ok_or_else(|| not_found("activity", id))
}

fn list_activities(conn: &Connection, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    if let Some(lead) = str_of(payload, "leadId") {
        require_lead(conn, v, lead)?;
    }
    if let Some(deal) = str_of(payload, "dealId") {
        require_deal(conn, v, deal)?;
    }
    let assignee = str_of(payload, "assignedUserId");
    // Naming somebody else shows a staff user nothing, not even shared rows.
    if !v.admin && assignee.is_some() && assignee != v.user_id {
        return Ok(json!({ "ok": true, "activities": [] }));
    }
    let mut stmt = conn.prepare(&format!(
        "{ACTIVITY_SELECT} WHERE {ACTIVITY_VISIBLE} \
           AND (:lead IS NULL OR a.lead_id = :lead) \
           AND (:deal IS NULL OR a.deal_id = :deal) \
           AND (:assignee IS NULL OR a.assigned_user_id = :assignee) \
           AND (:open IS NULL OR (a.done_at IS NULL) = :open) \
         ORDER BY a.due_at_utc, a.rowid"
    ))?;
    let rows = stmt.query_map(
        named_params! {
            ":admin": v.admin,
            ":me": v.user_id,
            ":lead": str_of(payload, "leadId"),
            ":deal": str_of(payload, "dealId"),
            ":assignee": assignee,
            ":open": payload.get("open").and_then(Value::as_bool),
        },
        activity_shape,
    )?;
    let activities: Vec<Value> = rows.collect::<Result<_, _>>()?;
    Ok(json!({ "ok": true, "activities": activities }))
}

fn save_activity(conn: &Connection, now: i64, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let given_id = str_of(payload, "id");
    if let Some(id) = given_id {
        require_activity(conn, v, id)?;
    }
    if let Some(user) = str_of(payload, "assignedUserId") {
        check_user(conn, v, user, "assignee")?;
    }
    let before = given_id.map(|id| read_activity(conn, id)).transpose()?;
    let old = |key: &str| before.as_ref().and_then(|a| stored_text(a, key));
    let lead_id = patch_raw(payload, "leadId", old("leadId"));
    let deal_id = patch_raw(payload, "dealId", old("dealId"));
    if lead_id.is_some() && deal_id.is_some() {
        return Err(invalid("activity_one_target"));
    }
    if let Some(lead) = str_of(payload, "leadId") {
        require_lead(conn, v, lead)?;
    }
    if let Some(deal) = str_of(payload, "dealId") {
        require_deal(conn, v, deal)?;
    }
    let due_at = payload.get("dueAtUtc").and_then(json_integer).unwrap_or(0);
    let stored_remind = before
        .as_ref()
        .and_then(|a| a.get("remindAtUtc"))
        .and_then(Value::as_i64);
    let remind_at = patch_int(payload, "remindAtUtc", stored_remind);
    if remind_at.is_some_and(|remind| remind > due_at) {
        return Err(invalid("remind_after_due"));
    }
    let assignee = owner_of(payload, "assignedUserId", before.as_ref(), v)
        .ok_or_else(|| invalid("assignee_not_found: "))?;
    let id = given_id.map_or_else(|| nanoid::nanoid!(), str::to_string);
    let kind = required(payload, "kind");
    let subject = jsfmt::js_trim(required(payload, "subject"));
    let note = patch_text(payload, "note", old("note"));

    let tx = conn.unchecked_transaction()?;
    if before.is_none() {
        tx.execute(
            "INSERT INTO crm_activities (id, kind, subject, note, due_at_utc, remind_at_utc, \
             lead_id, deal_id, assigned_user_id, created_by_user_id, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id, kind, subject, note, due_at, remind_at, lead_id, deal_id, assignee, v.user_id,
                now, now
            ],
        )?;
    } else {
        tx.execute(
            "UPDATE crm_activities SET kind = ?, subject = ?, note = ?, due_at_utc = ?, \
             remind_at_utc = ?, lead_id = ?, deal_id = ?, assigned_user_id = ?, updated_at = ? \
             WHERE id = ?",
            params![kind, subject, note, due_at, remind_at, lead_id, deal_id, assignee, now, id],
        )?;
    }
    let after = read_activity(&tx, &id)?;
    write_audit(
        &tx,
        now,
        v,
        Change {
            entity: "crm_activity",
            id: &id,
            action: if before.is_none() { "create" } else { "update" },
            before,
            after: Some(after.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "activity": after }))
}

fn complete_activity(conn: &Connection, now: i64, v: &Viewer, payload: &Value) -> CrmResult<Value> {
    let id = required(payload, "id");
    require_activity(conn, v, id)?;
    let done = payload.get("done") == Some(&Value::Bool(true));
    let tx = conn.unchecked_transaction()?;
    let before = read_activity(&tx, id)?;
    tx.execute(
        "UPDATE crm_activities SET done_at = ?, updated_at = ? WHERE id = ?",
        params![done.then_some(now), now, id],
    )?;
    let after = read_activity(&tx, id)?;
    write_audit(
        &tx,
        now,
        v,
        Change {
            entity: "crm_activity",
            id,
            action: "update",
            before: Some(before),
            after: Some(after.clone()),
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true, "activity": after }))
}

fn delete_activity(conn: &Connection, now: i64, v: &Viewer, id: &str) -> CrmResult<Value> {
    require_activity(conn, v, id)?;
    let tx = conn.unchecked_transaction()?;
    let before = read_activity(&tx, id)?;
    tx.execute("DELETE FROM crm_activities WHERE id = ?", [id])?;
    write_audit(
        &tx,
        now,
        v,
        Change {
            entity: "crm_activity",
            id,
            action: "delete",
            before: Some(before),
            after: None,
        },
    )?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

// ── Channels ────────────────────────────────────────────────────────────

fn run(
    conn: &Connection,
    members: Members<'_>,
    now: i64,
    channel: &str,
    payload: &Value,
    actor: Option<&str>,
) -> CrmResult<Value> {
    let v = viewer(conn, members, actor)?;
    let id = required(payload, "id");
    match channel {
        "crm:listStages" => {
            let all = payload.get("includeInactive") == Some(&Value::Bool(true));
            Ok(json!({ "ok": true, "stages": list_stages(conn, all)? }))
        }
        "crm:saveStages" => save_stages(conn, now, &v, payload),
        "crm:listLeads" => list_leads(conn, &v, payload),
        "crm:saveLead" => save_lead(conn, now, &v, payload),
        "crm:deleteLead" => delete_lead(conn, now, &v, id),
        "crm:listDeals" => list_deals(conn, &v, payload),
        "crm:getDeal" => {
            require_deal(conn, &v, id)?;
            Ok(json!({ "ok": true, "deal": deal_detail(conn, id)? }))
        }
        "crm:saveDeal" => save_deal(conn, now, &v, payload),
        "crm:moveDeal" => move_deal(conn, now, &v, payload),
        "crm:winDeal" => win_deal(conn, now, &v, payload),
        "crm:loseDeal" => lose_deal(conn, now, &v, payload),
        "crm:deleteDeal" => delete_deal(conn, now, &v, id),
        "crm:listActivities" => list_activities(conn, &v, payload),
        "crm:saveActivity" => save_activity(conn, now, &v, payload),
        "crm:completeActivity" => complete_activity(conn, now, &v, payload),
        "crm:deleteActivity" => delete_activity(conn, now, &v, id),
        _ => Err(CrmError::Internal("unknown crm channel".to_string())),
    }
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    core.members()
        .map_err(CrmError::from)
        .and_then(|members| run(core.connection(), members, now, channel, payload, ctx_actor))
        .unwrap_or_else(|error| error.envelope())
}
