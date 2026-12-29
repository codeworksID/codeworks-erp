//! `masters:*` CRUD channels: customers and suppliers.
//!
//! Mirrors `src/main/masters/service.ts` and `src/main/ipc/masters-handler.ts`.
//! The DB keeps snake_case columns; the API answers camelCase in a fixed key
//! order. Rows are only soft-deleted (`deleted_at`), the default list view
//! hides them and every create / update / delete is audited with the session
//! actor `ctx_actor` (the payload never supplies it). `created_by_user_id`
//! stays NULL. Codes and tax ids are unique per table; the code index is
//! partial on live rows while the tax-id index also covers tombstones.

use std::sync::OnceLock;

use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::error::CoreError;
use crate::jsfmt::js_trim;
use crate::{guard, party_summary, sequences, validate, Core};

const CUSTOMER_COLUMNS: &str = "id, code, name, email, phone, address, default_currency, tax_id, \
     payment_terms_days, tax_id_type, tax_country, nitku, ppn_collector, created_at, updated_at";

const SUPPLIER_COLUMNS: &str = "id, code, name, email, phone, address, default_currency, tax_id, \
     payment_terms_days, created_at, updated_at";

/// Coretax buyer identity kinds (`BUYER_ID_TYPES`).
const BUYER_ID_TYPES: [&str; 4] = ["tin", "nik", "passport", "other"];

/// Appointed PPN collector kinds (`PPN_COLLECTOR_KINDS`).
const PPN_COLLECTOR_KINDS: [&str; 2] = ["government", "other"];

/// A SQLite failure as the message the service layer would throw.
fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

/// A core error as the message a refused save carries.
fn core_message(error: &CoreError) -> String {
    match error {
        CoreError::Sqlite(inner) => sqlite_message(inner),
        other => other.to_string(),
    }
}

fn text<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

fn field_str<'a>(payload: &'a Value, key: &str) -> &'a str {
    text(payload, key).unwrap_or_default()
}

/// `taxId` as carried by the request: absent, blank (no number), or a value.
/// Blank becomes NULL: the column is unique, so two '' would clash.
fn requested_tax_id(payload: &Value) -> Option<Option<String>> {
    text(payload, "taxId").map(|value| (!js_trim(value).is_empty()).then(|| value.to_string()))
}

/// `paymentTermsDays` as carried by the request: absent, null, or an integer.
fn requested_terms(payload: &Value) -> Option<Option<i64>> {
    match payload.get("paymentTermsDays") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(value) => Some(validate::json_integer(value)),
    }
}

/// `normalizeTerms`: null, or an integer 0..=3650.
fn normalize_terms(value: Option<i64>) -> Result<Option<i64>, String> {
    match value {
        None => Ok(None),
        Some(days) if (0..=3650).contains(&days) => Ok(Some(days)),
        Some(days) => Err(format!("invalid_payment_terms: {days}")),
    }
}

fn buyer_id_type_valid(value: &str) -> bool {
    BUYER_ID_TYPES.contains(&value)
}

fn ppn_collector_valid(value: &str) -> bool {
    PPN_COLLECTOR_KINDS.contains(&value)
}

fn country_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Z]{2,3}$").expect("valid country regex"))
}

/// Countries DJP lists under a 2-letter code instead of their ISO alpha-3.
const DJP_COUNTRY_ALIASES: [(&str, &str); 14] = [
    ("CYP", "CY"),
    ("FJI", "FJ"),
    ("GNQ", "GQ"),
    ("SGS", "GS"),
    ("IMN", "IM"),
    ("JEY", "JE"),
    ("KIR", "KI"),
    ("MKD", "MK"),
    ("MMR", "MM"),
    ("PSE", "PS"),
    ("SLB", "SB"),
    ("TZA", "TZ"),
    ("WSM", "WS"),
    ("MYT", "YT"),
];

/// Upper-cased DJP country code ('' stays ''), ISO aliases mapped over.
fn to_djp_country_code(raw: &str) -> String {
    let code = js_trim(raw).to_uppercase();
    match DJP_COUNTRY_ALIASES
        .iter()
        .find(|(alias, _)| *alias == code.as_str())
    {
        Some((_, djps)) => (*djps).to_string(),
        None => code,
    }
}

fn digits_only(raw: &str) -> String {
    raw.chars().filter(char::is_ascii_digit).collect()
}

fn nitku_valid(value: &str) -> bool {
    value.chars().count() == 22 && value.chars().all(|c| c.is_ascii_digit())
}

/// The Coretax buyer fields present on a save request (`None` = absent).
#[derive(Default)]
struct TaxInput {
    tax_id_type: Option<Option<String>>,
    tax_country: Option<Option<String>>,
    nitku: Option<Option<String>>,
    ppn_collector: Option<Option<String>>,
}

/// `normalizeCustomerTax`: country before NITKU, errors echo the value.
fn normalize_tax(payload: &Value) -> Result<TaxInput, String> {
    let mut out = TaxInput::default();

    if payload.get("taxIdType").is_some() {
        let value = field_str(payload, "taxIdType").to_string();
        if !value.is_empty() && !buyer_id_type_valid(&value) {
            return Err(format!("invalid_tax_id_type: {value}"));
        }
        out.tax_id_type = Some(if value.is_empty() { None } else { Some(value) });
    }

    if payload.get("taxCountry").is_some() {
        let value = to_djp_country_code(field_str(payload, "taxCountry"));
        if !value.is_empty() && !country_regex().is_match(&value) {
            return Err(format!("invalid_tax_country: {value}"));
        }
        out.tax_country = Some(if value.is_empty() { None } else { Some(value) });
    }

    if payload.get("nitku").is_some() {
        let raw = js_trim(field_str(payload, "nitku")).to_string();
        let value = digits_only(&raw);
        if !raw.is_empty() && !nitku_valid(&value) {
            return Err(format!("invalid_nitku: {raw}"));
        }
        out.nitku = Some(if raw.is_empty() { None } else { Some(value) });
    }

    if payload.get("ppnCollector").is_some() {
        let value = field_str(payload, "ppnCollector").to_string();
        if !value.is_empty() && !ppn_collector_valid(&value) {
            return Err(format!("invalid_ppn_collector: {value}"));
        }
        out.ppn_collector = Some(if value.is_empty() { None } else { Some(value) });
    }

    Ok(out)
}

struct CustomerRow {
    id: String,
    code: String,
    name: String,
    email: Option<String>,
    phone: Option<String>,
    address: Option<String>,
    default_currency: String,
    tax_id: Option<String>,
    payment_terms_days: Option<i64>,
    tax_id_type: Option<String>,
    tax_country: Option<String>,
    nitku: Option<String>,
    ppn_collector: Option<String>,
    created_at: i64,
    updated_at: i64,
}

struct SupplierRow {
    id: String,
    code: String,
    name: String,
    email: Option<String>,
    phone: Option<String>,
    address: Option<String>,
    default_currency: String,
    tax_id: Option<String>,
    payment_terms_days: Option<i64>,
    created_at: i64,
    updated_at: i64,
}

fn to_customer_shape(row: &CustomerRow) -> Value {
    json!({
        "id": row.id,
        "code": row.code,
        "name": row.name,
        "email": row.email,
        "phone": row.phone,
        "address": row.address,
        "defaultCurrency": row.default_currency,
        "taxId": row.tax_id,
        "paymentTermsDays": row.payment_terms_days,
        "taxIdType": row.tax_id_type,
        "taxCountry": row.tax_country,
        "nitku": row.nitku,
        "ppnCollector": row.ppn_collector,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    })
}

fn to_supplier_shape(row: &SupplierRow) -> Value {
    json!({
        "id": row.id,
        "code": row.code,
        "name": row.name,
        "email": row.email,
        "phone": row.phone,
        "address": row.address,
        "defaultCurrency": row.default_currency,
        "taxId": row.tax_id,
        "paymentTermsDays": row.payment_terms_days,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    })
}

fn read_customer_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CustomerRow> {
    Ok(CustomerRow {
        id: row.get(0)?,
        code: row.get(1)?,
        name: row.get(2)?,
        email: row.get(3)?,
        phone: row.get(4)?,
        address: row.get(5)?,
        default_currency: row.get(6)?,
        tax_id: row.get(7)?,
        payment_terms_days: row.get(8)?,
        tax_id_type: row.get(9)?,
        tax_country: row.get(10)?,
        nitku: row.get(11)?,
        ppn_collector: row.get(12)?,
        created_at: row.get(13)?,
        updated_at: row.get(14)?,
    })
}

fn read_supplier_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SupplierRow> {
    Ok(SupplierRow {
        id: row.get(0)?,
        code: row.get(1)?,
        name: row.get(2)?,
        email: row.get(3)?,
        phone: row.get(4)?,
        address: row.get(5)?,
        default_currency: row.get(6)?,
        tax_id: row.get(7)?,
        payment_terms_days: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

fn read_customer(
    conn: &Connection,
    id: &str,
    only_live: bool,
) -> rusqlite::Result<Option<CustomerRow>> {
    let sql = if only_live {
        format!("SELECT {CUSTOMER_COLUMNS} FROM customers WHERE id = ? AND deleted_at IS NULL")
    } else {
        format!("SELECT {CUSTOMER_COLUMNS} FROM customers WHERE id = ?")
    };
    conn.query_row(&sql, params![id], read_customer_row)
        .optional()
}

fn read_supplier(
    conn: &Connection,
    id: &str,
    only_live: bool,
) -> rusqlite::Result<Option<SupplierRow>> {
    let sql = if only_live {
        format!("SELECT {SUPPLIER_COLUMNS} FROM suppliers WHERE id = ? AND deleted_at IS NULL")
    } else {
        format!("SELECT {SUPPLIER_COLUMNS} FROM suppliers WHERE id = ?")
    };
    conn.query_row(&sql, params![id], read_supplier_row)
        .optional()
}

/// `map write refusal`: unique-index collisions become the service messages.
fn customer_write_error(message: &str, code: &str, tax_id: Option<&str>) -> String {
    if message.contains("UNIQUE constraint failed") {
        if message.contains("customers.code") {
            return format!("customer_code_exists: {code}");
        }
        if message.contains("customers.tax_id") {
            return format!("duplicate_tax_id: {}", tax_id.unwrap_or(""));
        }
        return format!("customer already exists: {code}");
    }
    message.to_string()
}

fn supplier_write_error(message: &str, code: &str, tax_id: Option<&str>) -> String {
    if message.contains("UNIQUE constraint failed") {
        if message.contains("suppliers.code") {
            return format!("supplier_code_exists: {code}");
        }
        if message.contains("suppliers.tax_id") {
            return format!("duplicate_tax_id: {}", tax_id.unwrap_or(""));
        }
        return format!("supplier already exists: {code}");
    }
    message.to_string()
}

/// A customer rejection code chosen by case-insensitive substring tests.
fn customer_error_code(message: &str) -> Option<&'static str> {
    let lower = message.to_lowercase();
    const INVALID: [&str; 5] = [
        "invalid_payment_terms",
        "invalid_tax_id_type",
        "invalid_tax_country",
        "invalid_nitku",
        "invalid_ppn_collector",
    ];
    if lower.contains("customer_code_exists") {
        Some("MASTERS_CUSTOMER_CODE_EXISTS")
    } else if lower.contains("duplicate_tax_id") {
        Some("MASTERS_DUPLICATE_TAX_ID")
    } else if lower.contains("customer_not_found") {
        Some("MASTERS_CUSTOMER_NOT_FOUND")
    } else if INVALID.iter().any(|needle| lower.contains(needle)) {
        Some("MASTERS_INVALID_INPUT")
    } else {
        None
    }
}

fn supplier_error_code(message: &str) -> Option<&'static str> {
    let lower = message.to_lowercase();
    if lower.contains("supplier_code_exists") {
        Some("MASTERS_SUPPLIER_CODE_EXISTS")
    } else if lower.contains("duplicate_tax_id") {
        Some("MASTERS_DUPLICATE_TAX_ID")
    } else if lower.contains("supplier_not_found") {
        Some("MASTERS_SUPPLIER_NOT_FOUND")
    } else if lower.contains("invalid_payment_terms") {
        Some("MASTERS_INVALID_INPUT")
    } else {
        None
    }
}

fn refused(code: &str, message: String) -> Value {
    json!({ "ok": false, "code": code, "message": message })
}

fn customer_envelope(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => value,
        Err(message) => match customer_error_code(&message) {
            Some(code) => refused(code, message),
            None => guard::internal_error(&message),
        },
    }
}

fn supplier_envelope(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => value,
        Err(message) => match supplier_error_code(&message) {
            Some(code) => refused(code, message),
            None => guard::internal_error(&message),
        },
    }
}

/// Soft delete refuses with not-found or an open balance; the rest is internal.
fn delete_customer_envelope(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => value,
        Err(message) if message.to_lowercase().contains("customer_not_found") => {
            refused("MASTERS_CUSTOMER_NOT_FOUND", message)
        }
        Err(message) if message.contains("customer_has_balance") => {
            refused("MASTERS_HAS_BALANCE", message)
        }
        Err(message) => guard::internal_error(&message),
    }
}

fn delete_supplier_envelope(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => value,
        Err(message) if message.to_lowercase().contains("supplier_not_found") => {
            refused("MASTERS_SUPPLIER_NOT_FOUND", message)
        }
        Err(message) if message.contains("supplier_has_balance") => {
            refused("MASTERS_HAS_BALANCE", message)
        }
        Err(message) => guard::internal_error(&message),
    }
}

/// `masters/service.ts#requireActiveCustomer`: `(id, default_currency)` of a
/// live customer, or `customer_not_found: <id>`.
pub(crate) fn require_active_customer(
    conn: &Connection,
    id: &str,
) -> Result<(String, String), CoreError> {
    conn.query_row(
        "SELECT id, default_currency FROM customers WHERE id = ? AND deleted_at IS NULL",
        params![id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()?
    .ok_or_else(|| CoreError::Invalid(format!("customer_not_found: {id}")))
}

/// `masters/service.ts#requireActiveSupplier`: the supplier counterpart.
pub(crate) fn require_active_supplier(
    conn: &Connection,
    id: &str,
) -> Result<(String, String), CoreError> {
    conn.query_row(
        "SELECT id, default_currency FROM suppliers WHERE id = ? AND deleted_at IS NULL",
        params![id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()?
    .ok_or_else(|| CoreError::Invalid(format!("supplier_not_found: {id}")))
}

/// `masters/service.ts#paymentTermsDaysFor`: the stored terms, or 30 when
/// unset / unknown.
pub(crate) fn payment_terms_days_for(
    conn: &Connection,
    kind: &str,
    id: &str,
) -> Result<i64, CoreError> {
    let table = if kind == "customer" {
        "customers"
    } else {
        "suppliers"
    };
    let days: Option<Option<i64>> = conn
        .query_row(
            &format!("SELECT payment_terms_days FROM {table} WHERE id = ?"),
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(days.flatten().unwrap_or(30))
}

pub(crate) fn create_customer(
    core: &mut Core,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, String> {
    let now = core.now();
    let transaction = core
        .conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    let created = create_customer_in_tx(&transaction, now, ctx_actor, None, payload)?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    Ok(created)
}

/// `masters:createCustomer` body inside the caller's transaction. The IPC path
/// leaves `created_by_user_id` NULL; the import and the POS walk-in customer
/// pass the session actor so their stored rows keep the old value.
pub(crate) fn create_customer_in_tx(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    created_by_user_id: Option<&str>,
    payload: &Value,
) -> Result<Value, String> {
    let tax = normalize_tax(payload)?;
    let id = nanoid::nanoid!();
    let name = field_str(payload, "name").to_string();
    let email = text(payload, "email").map(str::to_string);
    let phone = text(payload, "phone").map(str::to_string);
    let address = text(payload, "address").map(str::to_string);
    let default_currency = text(payload, "defaultCurrency")
        .map(str::to_string)
        .unwrap_or_else(|| crate::region::base_currency(conn));
    let tax_id = requested_tax_id(payload).flatten();
    let requested_code = js_trim(field_str(payload, "code")).to_string();

    let code = if requested_code.is_empty() {
        sequences::allocate(conn, now, actor, "customer").map_err(|error| core_message(&error))?
    } else {
        requested_code
    };
    let terms = normalize_terms(requested_terms(payload).flatten())?;
    let inserted = conn.execute(
        "INSERT INTO customers (id, code, name, email, phone, address, default_currency, tax_id, \
         payment_terms_days, tax_id_type, tax_country, nitku, ppn_collector, deleted_at, \
         created_by_user_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
        params![
            id,
            code,
            name,
            email,
            phone,
            address,
            default_currency,
            tax_id,
            terms,
            tax.tax_id_type.flatten(),
            tax.tax_country.flatten(),
            tax.nitku.flatten(),
            tax.ppn_collector.flatten(),
            created_by_user_id,
            now,
            now,
        ],
    );
    if let Err(error) = inserted {
        return Err(customer_write_error(
            &sqlite_message(&error),
            &code,
            tax_id.as_deref(),
        ));
    }
    let row = read_customer(conn, &id, false)
        .map_err(|error| sqlite_message(&error))?
        .ok_or_else(|| "masters: customer row unreadable".to_string())?;
    let shape = to_customer_shape(&row);
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "customer",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(shape.clone()),
        },
    )
    .map_err(|error| core_message(&error))?;

    Ok(json!({ "ok": true, "customer": shape }))
}

fn update_customer(
    core: &mut Core,
    id: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, String> {
    let now = core.now();
    let before = read_customer(&core.conn, id, true)
        .map_err(|error| sqlite_message(&error))?
        .ok_or_else(|| format!("customer_not_found: {id}"))?;
    let tax = normalize_tax(payload)?;

    let requested_code = js_trim(field_str(payload, "code"));
    let code = if requested_code.is_empty() {
        before.code.clone()
    } else {
        requested_code.to_string()
    };
    let name = field_str(payload, "name").to_string();
    let email = text(payload, "email")
        .map(str::to_string)
        .or_else(|| before.email.clone());
    let phone = text(payload, "phone")
        .map(str::to_string)
        .or_else(|| before.phone.clone());
    let address = text(payload, "address")
        .map(str::to_string)
        .or_else(|| before.address.clone());
    let default_currency = text(payload, "defaultCurrency")
        .map(str::to_string)
        .unwrap_or_else(|| before.default_currency.clone());
    let tax_id = requested_tax_id(payload).unwrap_or_else(|| before.tax_id.clone());
    let terms = match requested_terms(payload) {
        None => before.payment_terms_days,
        Some(value) => normalize_terms(value)?,
    };
    let tax_id_type = tax
        .tax_id_type
        .unwrap_or_else(|| before.tax_id_type.clone());
    let tax_country = tax
        .tax_country
        .unwrap_or_else(|| before.tax_country.clone());
    let nitku = tax.nitku.unwrap_or_else(|| before.nitku.clone());
    let ppn_collector = tax
        .ppn_collector
        .unwrap_or_else(|| before.ppn_collector.clone());

    let written = core.conn.execute(
        "UPDATE customers SET code = ?, name = ?, email = ?, phone = ?, address = ?, \
         default_currency = ?, tax_id = ?, payment_terms_days = ?, tax_id_type = ?, tax_country = ?, \
         nitku = ?, ppn_collector = ?, updated_at = ? WHERE id = ?",
        params![
            code,
            name,
            email,
            phone,
            address,
            default_currency,
            tax_id,
            terms,
            tax_id_type,
            tax_country,
            nitku,
            ppn_collector,
            now,
            id,
        ],
    );
    if let Err(error) = written {
        return Err(customer_write_error(
            &sqlite_message(&error),
            &code,
            tax_id.as_deref(),
        ));
    }

    let after = read_customer(&core.conn, id, false)
        .map_err(|error| sqlite_message(&error))?
        .ok_or_else(|| "masters: customer row unreadable".to_string())?;
    audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "customer",
            entity_id: id,
            action: "update",
            before: Some(to_customer_shape(&before)),
            after: Some(to_customer_shape(&after)),
        },
    )
    .map_err(|error| core_message(&error))?;

    Ok(json!({ "ok": true, "customer": to_customer_shape(&after) }))
}

fn soft_delete_customer(
    core: &mut Core,
    id: &str,
    ctx_actor: Option<&str>,
) -> Result<Value, String> {
    let before = read_customer(&core.conn, id, true)
        .map_err(|error| sqlite_message(&error))?
        .ok_or_else(|| format!("customer_not_found: {id}"))?;
    let now = core.now();
    if party_summary::has_balance(&core.conn, true, id, now)
        .map_err(|error| core_message(&error))?
    {
        return Err(format!("customer_has_balance: {id}"));
    }
    core.conn
        .execute(
            "UPDATE customers SET deleted_at = ?, updated_at = ? WHERE id = ?",
            params![now, now, id],
        )
        .map_err(|error| sqlite_message(&error))?;
    audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "customer",
            entity_id: id,
            action: "delete",
            before: Some(to_customer_shape(&before)),
            after: None,
        },
    )
    .map_err(|error| core_message(&error))?;
    Ok(json!({ "ok": true }))
}

pub(crate) fn create_supplier(
    core: &mut Core,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, String> {
    let now = core.now();
    let transaction = core
        .conn
        .unchecked_transaction()
        .map_err(|error| sqlite_message(&error))?;
    let created = create_supplier_in_tx(&transaction, now, ctx_actor, None, payload)?;
    transaction
        .commit()
        .map_err(|error| sqlite_message(&error))?;
    Ok(created)
}

/// `masters:createSupplier` body inside the caller's transaction. The IPC path
/// leaves `created_by_user_id` NULL; the import passes the session actor so its
/// stored rows keep the old value.
pub(crate) fn create_supplier_in_tx(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    created_by_user_id: Option<&str>,
    payload: &Value,
) -> Result<Value, String> {
    let id = nanoid::nanoid!();
    let name = field_str(payload, "name").to_string();
    let email = text(payload, "email").map(str::to_string);
    let phone = text(payload, "phone").map(str::to_string);
    let address = text(payload, "address").map(str::to_string);
    let default_currency = text(payload, "defaultCurrency")
        .map(str::to_string)
        .unwrap_or_else(|| crate::region::base_currency(conn));
    let tax_id = requested_tax_id(payload).flatten();
    let requested_code = js_trim(field_str(payload, "code")).to_string();

    let code = if requested_code.is_empty() {
        sequences::allocate(conn, now, actor, "supplier").map_err(|error| core_message(&error))?
    } else {
        requested_code
    };
    let terms = normalize_terms(requested_terms(payload).flatten())?;
    let inserted = conn.execute(
        "INSERT INTO suppliers (id, code, name, email, phone, address, default_currency, tax_id, \
         payment_terms_days, deleted_at, created_by_user_id, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
        params![
            id,
            code,
            name,
            email,
            phone,
            address,
            default_currency,
            tax_id,
            terms,
            created_by_user_id,
            now,
            now,
        ],
    );
    if let Err(error) = inserted {
        return Err(supplier_write_error(
            &sqlite_message(&error),
            &code,
            tax_id.as_deref(),
        ));
    }

    let row = read_supplier(conn, &id, false)
        .map_err(|error| sqlite_message(&error))?
        .ok_or_else(|| "masters: supplier row unreadable".to_string())?;
    let shape = to_supplier_shape(&row);
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "supplier",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(shape.clone()),
        },
    )
    .map_err(|error| core_message(&error))?;

    Ok(json!({ "ok": true, "supplier": shape }))
}

fn update_supplier(
    core: &mut Core,
    id: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, String> {
    let now = core.now();
    let before = read_supplier(&core.conn, id, true)
        .map_err(|error| sqlite_message(&error))?
        .ok_or_else(|| format!("supplier_not_found: {id}"))?;

    let requested_code = js_trim(field_str(payload, "code"));
    let code = if requested_code.is_empty() {
        before.code.clone()
    } else {
        requested_code.to_string()
    };
    let name = field_str(payload, "name").to_string();
    let email = text(payload, "email")
        .map(str::to_string)
        .or_else(|| before.email.clone());
    let phone = text(payload, "phone")
        .map(str::to_string)
        .or_else(|| before.phone.clone());
    let address = text(payload, "address")
        .map(str::to_string)
        .or_else(|| before.address.clone());
    let default_currency = text(payload, "defaultCurrency")
        .map(str::to_string)
        .unwrap_or_else(|| before.default_currency.clone());
    let tax_id = requested_tax_id(payload).unwrap_or_else(|| before.tax_id.clone());
    let terms = match requested_terms(payload) {
        None => before.payment_terms_days,
        Some(value) => normalize_terms(value)?,
    };

    let written = core.conn.execute(
        "UPDATE suppliers SET code = ?, name = ?, email = ?, phone = ?, address = ?, \
         default_currency = ?, tax_id = ?, payment_terms_days = ?, updated_at = ? WHERE id = ?",
        params![
            code,
            name,
            email,
            phone,
            address,
            default_currency,
            tax_id,
            terms,
            now,
            id,
        ],
    );
    if let Err(error) = written {
        return Err(supplier_write_error(
            &sqlite_message(&error),
            &code,
            tax_id.as_deref(),
        ));
    }

    let after = read_supplier(&core.conn, id, false)
        .map_err(|error| sqlite_message(&error))?
        .ok_or_else(|| "masters: supplier row unreadable".to_string())?;
    audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "supplier",
            entity_id: id,
            action: "update",
            before: Some(to_supplier_shape(&before)),
            after: Some(to_supplier_shape(&after)),
        },
    )
    .map_err(|error| core_message(&error))?;

    Ok(json!({ "ok": true, "supplier": to_supplier_shape(&after) }))
}

fn soft_delete_supplier(
    core: &mut Core,
    id: &str,
    ctx_actor: Option<&str>,
) -> Result<Value, String> {
    let before = read_supplier(&core.conn, id, true)
        .map_err(|error| sqlite_message(&error))?
        .ok_or_else(|| format!("supplier_not_found: {id}"))?;
    let now = core.now();
    if party_summary::has_balance(&core.conn, false, id, now)
        .map_err(|error| core_message(&error))?
    {
        return Err(format!("supplier_has_balance: {id}"));
    }
    core.conn
        .execute(
            "UPDATE suppliers SET deleted_at = ?, updated_at = ? WHERE id = ?",
            params![now, now, id],
        )
        .map_err(|error| sqlite_message(&error))?;
    audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "supplier",
            entity_id: id,
            action: "delete",
            before: Some(to_supplier_shape(&before)),
            after: None,
        },
    )
    .map_err(|error| core_message(&error))?;
    Ok(json!({ "ok": true }))
}

/// `limit` defaults to no limit (`LIMIT -1`), `offset` to 0.
fn list_options(payload: &Value) -> (i64, i64, bool) {
    let limit = payload
        .get("limit")
        .and_then(validate::json_integer)
        .unwrap_or(-1);
    let offset = payload
        .get("offset")
        .and_then(validate::json_integer)
        .unwrap_or(0);
    let include_deleted = payload
        .get("includeDeleted")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    (limit, offset, include_deleted)
}

fn list_customers(core: &Core, payload: &Value) -> Value {
    let (limit, offset, include_deleted) = list_options(payload);
    let filter = if include_deleted {
        ""
    } else {
        " WHERE deleted_at IS NULL"
    };
    let sql = format!(
        "SELECT {CUSTOMER_COLUMNS} FROM customers{filter} ORDER BY code ASC LIMIT ? OFFSET ?"
    );
    let rows = (|| -> rusqlite::Result<Vec<CustomerRow>> {
        let mut statement = core.conn.prepare(&sql)?;
        let rows = statement.query_map(params![limit, offset], read_customer_row)?;
        rows.collect()
    })();

    match rows {
        Ok(rows) => {
            let customers: Vec<Value> = rows.iter().map(to_customer_shape).collect();
            json!({ "ok": true, "customers": customers })
        }
        Err(error) => guard::internal_error(&sqlite_message(&error)),
    }
}

fn list_suppliers(core: &Core, payload: &Value) -> Value {
    let (limit, offset, include_deleted) = list_options(payload);
    let filter = if include_deleted {
        ""
    } else {
        " WHERE deleted_at IS NULL"
    };
    let sql = format!(
        "SELECT {SUPPLIER_COLUMNS} FROM suppliers{filter} ORDER BY code ASC LIMIT ? OFFSET ?"
    );
    let rows = (|| -> rusqlite::Result<Vec<SupplierRow>> {
        let mut statement = core.conn.prepare(&sql)?;
        let rows = statement.query_map(params![limit, offset], read_supplier_row)?;
        rows.collect()
    })();

    match rows {
        Ok(rows) => {
            let suppliers: Vec<Value> = rows.iter().map(to_supplier_shape).collect();
            json!({ "ok": true, "suppliers": suppliers })
        }
        Err(error) => guard::internal_error(&sqlite_message(&error)),
    }
}

/// Dispatch one `masters:*` CRUD channel. The gate has already checked the
/// session and `validate` has already checked the payload.
pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "masters:listCustomers" => list_customers(core, payload),
        "masters:listSuppliers" => list_suppliers(core, payload),
        "masters:saveCustomer" => match text(payload, "id") {
            Some(id) if !id.is_empty() => {
                customer_envelope(update_customer(core, id, payload, ctx_actor))
            }
            _ => customer_envelope(create_customer(core, payload, ctx_actor)),
        },
        "masters:saveSupplier" => match text(payload, "id") {
            Some(id) if !id.is_empty() => {
                supplier_envelope(update_supplier(core, id, payload, ctx_actor))
            }
            _ => supplier_envelope(create_supplier(core, payload, ctx_actor)),
        },
        "masters:softDeleteCustomer" => delete_customer_envelope(soft_delete_customer(
            core,
            field_str(payload, "id"),
            ctx_actor,
        )),
        "masters:softDeleteSupplier" => delete_supplier_envelope(soft_delete_supplier(
            core,
            field_str(payload, "id"),
            ctx_actor,
        )),
        _ => guard::internal_error("unknown masters channel"),
    }
}
