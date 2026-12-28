//! Tax codes and tax presets (plan global-ready, design D4 / D5).
//!
//! Mirrors `src/main/taxes/service.ts`. Tax codes live in the `tax_codes`
//! table; the built-in presets come from the embedded
//! `src/shared/data/tax-presets.json`. Refusals carry `NOT_FOUND`,
//! `DUPLICATE_TAX_CODE`, `ACCOUNT_INVALID` or `TAX_CODE_INVALID` and leave
//! nothing written: every write runs in one transaction together with its
//! audit row. The guard has already checked the session and the role, and
//! `validate::validate` has already checked the payload shape.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::accounting;
use crate::audit::{self, Entry};
use crate::error::CoreError;
use crate::guard;
use crate::jsfmt;
use crate::reference;
use crate::Core;

/// The settings keys holding the default code ids (bare id strings).
const TAX_DEFAULT_SALES_KEY: &str = "tax.default_sales_code";
const TAX_DEFAULT_PURCHASE_KEY: &str = "tax.default_purchase_code";

/// A tax code row, in the answer key order of design D5.
struct TaxCodeRow {
    id: String,
    code: String,
    name: String,
    rate: String,
    kind: String,
    is_withholding: bool,
    output_account_code: Option<String>,
    input_account_code: Option<String>,
    is_active: bool,
}

impl TaxCodeRow {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaxCodeRow> {
        Ok(TaxCodeRow {
            id: row.get(0)?,
            code: row.get(1)?,
            name: row.get(2)?,
            rate: row.get(3)?,
            kind: row.get(4)?,
            is_withholding: row.get::<_, i64>(5)? == 1,
            output_account_code: row.get(6)?,
            input_account_code: row.get(7)?,
            is_active: row.get::<_, i64>(8)? == 1,
        })
    }

    fn select() -> &'static str {
        "SELECT id, code, name, rate, kind, is_withholding, output_account_code, \
         input_account_code, is_active FROM tax_codes"
    }

    fn to_value(&self) -> Value {
        json!({
            "id": self.id,
            "code": self.code,
            "name": self.name,
            "rate": self.rate,
            "kind": self.kind,
            "isWithholding": self.is_withholding,
            "outputAccountCode": self.output_account_code,
            "inputAccountCode": self.input_account_code,
            "isActive": self.is_active,
        })
    }
}

/// A module refusal with a stable code.
fn refusal(code: &str, message: String) -> Value {
    json!({ "ok": false, "code": code, "message": message })
}

fn core_message(error: &CoreError) -> String {
    error.to_string()
}

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "taxes:presets" => presets(),
        "taxes:list" => list(core, payload),
        "taxes:save" => save(core, payload, ctx_actor),
        "taxes:setDefaults" => set_defaults(core, payload, ctx_actor),
        _ => guard::internal_error("unknown taxes channel"),
    }
}

/// `taxes:presets`: the built-in presets, verbatim (design D4).
fn presets() -> Value {
    let list: Vec<Value> = reference::tax_presets()
        .iter()
        .map(|preset| {
            let codes: Vec<Value> = preset
                .codes
                .iter()
                .map(|code| {
                    json!({
                        "code": code.code,
                        "name": code.name,
                        "rate": code.rate,
                        "kind": code.kind,
                        "isWithholding": code.is_withholding,
                        "outputAccountCode": code.output_account_code,
                        "inputAccountCode": code.input_account_code,
                    })
                })
                .collect();
            json!({
                "country": preset.country,
                "name": preset.name,
                "taxLabel": preset.tax_label,
                "taxIdLabel": preset.tax_id_label,
                "ratesAsOf": preset.rates_as_of,
                "rounding": preset.rounding,
                "defaultSales": preset.default_sales,
                "defaultPurchase": preset.default_purchase,
                "codes": codes,
            })
        })
        .collect();
    json!({ "ok": true, "presets": list })
}

/// The settings value behind a default-code key, or `None`.
fn default_code(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
        row.get::<_, Option<String>>(0)
    })
    .optional()
    .ok()
    .flatten()
    .flatten()
}

fn read_tax_codes(conn: &Connection, include_inactive: bool) -> Result<Vec<TaxCodeRow>, CoreError> {
    let sql = match include_inactive {
        true => format!("{} ORDER BY code", TaxCodeRow::select()),
        false => format!("{} WHERE is_active = 1 ORDER BY code", TaxCodeRow::select()),
    };
    let mut statement = conn.prepare(&sql)?;
    let rows = statement
        .query_map([], TaxCodeRow::from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// The `taxes:list` answer: codes ordered by code plus the defaults.
fn list_answer(conn: &Connection, include_inactive: bool) -> Value {
    let codes = match read_tax_codes(conn, include_inactive) {
        Ok(codes) => codes,
        Err(error) => return guard::internal_error(&core_message(&error)),
    };
    let tax_codes: Vec<Value> = codes.iter().map(|code| code.to_value()).collect();
    json!({
        "ok": true,
        "taxCodes": tax_codes,
        "defaults": {
            "salesCodeId": default_code(conn, TAX_DEFAULT_SALES_KEY),
            "purchaseCodeId": default_code(conn, TAX_DEFAULT_PURCHASE_KEY),
        },
    })
}

/// `taxes:list`: the codes and the default sales / purchase ids.
fn list(core: &Core, payload: &Value) -> Value {
    let include_inactive = payload
        .get("includeInactive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    list_answer(core.connection(), include_inactive)
}

/// The payload of a validated `taxes:save` request.
struct SaveInput {
    id: Option<String>,
    code: String,
    name: String,
    rate: String,
    kind: String,
    is_withholding: bool,
    output_account_code: Option<String>,
    input_account_code: Option<String>,
    is_active: bool,
}

fn save_input(payload: &Value) -> SaveInput {
    let object = payload.as_object();
    let field = |key: &str| object.and_then(|o| o.get(key)).and_then(Value::as_str);
    let boolean = |key: &str| {
        object
            .and_then(|o| o.get(key))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    };
    let nullable_text = |key: &str| field(key).map(str::to_string);
    SaveInput {
        id: field("id").map(str::to_string),
        code: field("code").unwrap_or_default().to_string(),
        // zod's `.trim()` transforms the value before the 1-80 check.
        name: jsfmt::js_trim(field("name").unwrap_or_default()).to_string(),
        rate: field("rate").unwrap_or_default().to_string(),
        kind: field("kind").unwrap_or_default().to_string(),
        is_withholding: boolean("isWithholding"),
        output_account_code: nullable_text("outputAccountCode"),
        input_account_code: nullable_text("inputAccountCode"),
        is_active: boolean("isActive"),
    }
}

/// An account code exists when the chart has it or it is a seed-chart code.
fn account_exists(conn: &Connection, code: &str) -> Result<bool, CoreError> {
    if accounting::seed_chart_has_code(code) {
        return Ok(true);
    }
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM chart_of_accounts WHERE code = ?1 LIMIT 1",
            [code],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// The stored row behind an id, or `None` when the id is unknown.
fn tax_code_by_id(conn: &Connection, id: &str) -> Result<Option<TaxCodeRow>, CoreError> {
    let sql = format!("{} WHERE id = ?1", TaxCodeRow::select());
    Ok(conn
        .query_row(&sql, [id], TaxCodeRow::from_row)
        .optional()?)
}

/// `taxes:save`: create or update a tax code (admin).
fn save(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let input = save_input(payload);
    let now = core.now();

    // Validations happen before anything is written.
    let conn = core.connection();
    let existing = match &input.id {
        Some(id) => match tax_code_by_id(conn, id) {
            Ok(row) => row,
            Err(error) => return guard::internal_error(&core_message(&error)),
        },
        None => None,
    };
    if input.id.is_some() && existing.is_none() {
        return refusal("NOT_FOUND", "Tax code not found".to_string());
    }

    let clash_id = existing.as_ref().map(|row| row.id.as_str()).unwrap_or("");
    let clash: Option<String> = match conn
        .query_row(
            "SELECT id FROM tax_codes WHERE code = ?1 AND id <> ?2",
            params![input.code, clash_id],
            |row| row.get(0),
        )
        .optional()
    {
        Ok(clash) => clash,
        Err(error) => return guard::internal_error(&core_message(&CoreError::Sqlite(error))),
    };
    if clash.is_some() {
        return refusal(
            "DUPLICATE_TAX_CODE",
            format!("Tax code already exists: {}", input.code),
        );
    }

    for code in [&input.output_account_code, &input.input_account_code]
        .into_iter()
        .flatten()
    {
        match account_exists(conn, code) {
            Ok(true) => {}
            Ok(false) => return refusal("ACCOUNT_INVALID", format!("Unknown account: {code}")),
            Err(error) => return guard::internal_error(&core_message(&error)),
        }
    }

    let before = existing.as_ref().map(TaxCodeRow::to_value);
    let wrote = (|| -> Result<Value, CoreError> {
        let conn = core.connection();
        let transaction = conn.unchecked_transaction()?;
        let id = match &input.id {
            Some(id) => id.clone(),
            None => nanoid::nanoid!(),
        };
        if existing.is_none() {
            transaction.execute(
                "INSERT INTO tax_codes (id, code, name, rate, kind, is_withholding, \
                 output_account_code, input_account_code, is_active, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    id,
                    input.code,
                    input.name,
                    input.rate,
                    input.kind,
                    if input.is_withholding { 1 } else { 0 },
                    input.output_account_code,
                    input.input_account_code,
                    if input.is_active { 1 } else { 0 },
                    now,
                    now,
                ],
            )?;
        } else {
            transaction.execute(
                "UPDATE tax_codes SET code = ?2, name = ?3, rate = ?4, kind = ?5, \
                 is_withholding = ?6, output_account_code = ?7, input_account_code = ?8, \
                 is_active = ?9, updated_at = ?10 WHERE id = ?1",
                params![
                    id,
                    input.code,
                    input.name,
                    input.rate,
                    input.kind,
                    if input.is_withholding { 1 } else { 0 },
                    input.output_account_code,
                    input.input_account_code,
                    if input.is_active { 1 } else { 0 },
                    now,
                ],
            )?;
        }

        let after = tax_code_by_id(&transaction, &id)?
            .map(|row| row.to_value())
            .unwrap_or(Value::Null);
        let action = if existing.is_none() {
            "create"
        } else {
            "update"
        };
        audit::write(
            &transaction,
            now,
            ctx_actor,
            Entry {
                actor: ctx_actor,
                entity: "tax_codes",
                entity_id: &id,
                action,
                before: before.clone(),
                after: Some(after.clone()),
            },
        )?;
        transaction.commit()?;
        Ok(json!({ "ok": true, "taxCode": after }))
    })();
    match wrote {
        Ok(value) => value,
        Err(error) => guard::internal_error(&core_message(&error)),
    }
}

/// A default code is usable when it exists, is active, is not withholding
/// and its kind covers the side (design D5).
fn require_default_code(conn: &Connection, id: Option<&str>, side: &str) -> Result<(), Value> {
    let Some(id) = id else {
        return Ok(());
    };
    let row = match tax_code_by_id(conn, id) {
        Ok(row) => row,
        Err(error) => return Err(guard::internal_error(&core_message(&error))),
    };
    let usable = row.as_ref().is_some_and(|row| {
        let kind_ok = match side {
            "sales" => row.kind != "purchase",
            _ => row.kind != "sales",
        };
        row.is_active && !row.is_withholding && kind_ok
    });
    if !usable {
        return Err(refusal(
            "TAX_CODE_INVALID",
            format!("Invalid tax code: {id}"),
        ));
    }
    Ok(())
}

/// `taxes:setDefaults`: set or clear the default codes (admin).
fn set_defaults(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let sales_id = payload.get("salesCodeId").and_then(Value::as_str);
    let purchase_id = payload.get("purchaseCodeId").and_then(Value::as_str);
    let now = core.now();

    // Both codes are validated before anything is written.
    let conn = core.connection();
    if let Err(envelope) = require_default_code(conn, sales_id, "sales") {
        return envelope;
    }
    if let Err(envelope) = require_default_code(conn, purchase_id, "purchase") {
        return envelope;
    }

    let wrote = (|| -> Result<(), CoreError> {
        let conn = core.connection();
        let transaction = conn.unchecked_transaction()?;
        for (key, value) in [
            (TAX_DEFAULT_SALES_KEY, sales_id),
            (TAX_DEFAULT_PURCHASE_KEY, purchase_id),
        ] {
            let before = default_code(&transaction, key);
            if before.as_deref() == value {
                continue;
            }
            match value {
                Some(value) => {
                    transaction.execute(
                        "INSERT INTO settings (key, value, updated_at, updated_by_user_id) \
                         VALUES (?1, ?2, ?3, ?4) \
                         ON CONFLICT(key) DO UPDATE SET value = excluded.value, \
                         updated_at = excluded.updated_at, \
                         updated_by_user_id = excluded.updated_by_user_id",
                        params![key, value, now, ctx_actor],
                    )?;
                }
                None => {
                    transaction.execute("DELETE FROM settings WHERE key = ?1", [key])?;
                }
            }
            audit::write(
                &transaction,
                now,
                ctx_actor,
                Entry {
                    actor: ctx_actor,
                    entity: "settings",
                    entity_id: key,
                    action: "update",
                    before: Some(json!({ "value": before })),
                    after: Some(json!({ "value": value })),
                },
            )?;
        }
        transaction.commit()?;
        Ok(())
    })();
    match wrote {
        Ok(()) => {
            let include_inactive = false;
            list_answer(core.connection(), include_inactive)
        }
        Err(error) => guard::internal_error(&core_message(&error)),
    }
}

/// A tax code usable by a document line (design D5).
#[derive(Debug, Clone)]
pub(crate) struct DocumentTaxCode {
    pub id: String,
    pub rate: String,
    pub input_account_code: Option<String>,
}

/// Resolve one document line's tax code (design D5): unknown, inactive,
/// withholding (or not, when `withholding` is true) or wrong kind →
/// `invalid_tax_code: <id>` (each module maps it onto its own envelope).
pub(crate) fn require_document_tax_code(
    conn: &Connection,
    id: &str,
    side: &str,
    withholding: bool,
) -> Result<DocumentTaxCode, CoreError> {
    let row = conn
        .query_row(
            "SELECT id, rate, kind, is_withholding, \
             input_account_code, is_active FROM tax_codes WHERE id = ?1",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)? == 1,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, i64>(5)? == 1,
                ))
            },
        )
        .optional()?;
    let invalid = || CoreError::Invalid(format!("invalid_tax_code: {id}"));
    let Some((id, rate, kind, is_withholding, input_account_code, is_active)) = row else {
        return Err(invalid());
    };
    if !is_active {
        return Err(invalid());
    }
    if withholding {
        if !is_withholding {
            return Err(invalid());
        }
    } else {
        if is_withholding {
            return Err(invalid());
        }
        let kind_ok = match side {
            "sales" => kind != "purchase",
            _ => kind != "sales",
        };
        if !kind_ok {
            return Err(invalid());
        }
    }
    Ok(DocumentTaxCode {
        id,
        rate,
        input_account_code,
    })
}

/// A resolved line: the code (if any) wins over the payload rate.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedTaxLine {
    pub tax_code_id: Option<String>,
    pub tax_key: Option<String>,
    pub tax_rate: String,
}

/// Resolve one line's optional `taxCodeId` for the given side.
pub(crate) fn resolve_line_tax_code(
    conn: &Connection,
    tax_code_id: Option<&str>,
    tax_rate: Option<&str>,
    side: &str,
) -> Result<ResolvedTaxLine, CoreError> {
    match tax_code_id {
        None => Ok(ResolvedTaxLine {
            tax_code_id: None,
            tax_key: None,
            tax_rate: tax_rate.unwrap_or("0").to_string(),
        }),
        Some(id) => {
            let code = require_document_tax_code(conn, id, side, false)?;
            Ok(ResolvedTaxLine {
                tax_code_id: Some(code.id.clone()),
                tax_key: Some(format!("code:{}", code.id)),
                tax_rate: code.rate,
            })
        }
    }
}

/// The default code id for a side (`tax.default_*_code`), or `None`.
pub(crate) fn default_tax_code_id(conn: &Connection, side: &str) -> Option<String> {
    let key = if side == "sales" {
        TAX_DEFAULT_SALES_KEY
    } else {
        TAX_DEFAULT_PURCHASE_KEY
    };
    default_code(conn, key)
}

/// The output (sales) account code stored on a tax code, when set.
pub(crate) fn output_account_code(
    conn: &Connection,
    id: &str,
) -> Result<Option<String>, CoreError> {
    Ok(conn
        .query_row(
            "SELECT output_account_code FROM tax_codes WHERE id = ?1",
            [id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}

/// The input (purchase) account code stored on a tax code, when set.
pub(crate) fn input_account_code(conn: &Connection, id: &str) -> Result<Option<String>, CoreError> {
    Ok(conn
        .query_row(
            "SELECT input_account_code FROM tax_codes WHERE id = ?1",
            [id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}
