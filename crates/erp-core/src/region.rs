//! Company region and currency catalogue (plan global-ready, design D2/D3).
//!
//! Mirrors `src/main/region/service.ts`. The region lives in the
//! `company.region` setting as compact JSON with a fixed key order; when the
//! key is missing the effective region is the Indonesian default with
//! `configured: false`. `region::ensure` is the boot upgrade the Tauri shell
//! runs after opening the core (never `Core::open`: the parity bridge reopens
//! databases that have users).

use chrono_tz::Tz;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::audit::{self, Entry};
use crate::error::CoreError;
use crate::guard;
use crate::reference;
use crate::Core;

const REGION_KEY: &str = "company.region";
const TAX_ROUNDING_KEY: &str = "tax.rounding";
const TAX_DEFAULT_SALES_KEY: &str = "tax.default_sales_code";
const TAX_DEFAULT_PURCHASE_KEY: &str = "tax.default_purchase_code";

/// Tables where any row locks the region (design D2).
const LOCKED_TABLES: [&str; 9] = [
    "journal_entries",
    "sales_invoices",
    "vendor_bills",
    "sales_quotes",
    "sales_orders",
    "purchase_orders",
    "sales_credit_notes",
    "purchase_debit_notes",
    "payroll_runs",
];

const SETTINGS_WRITE: &str = "INSERT INTO settings (key, value, updated_at, updated_by_user_id) \
     VALUES (?1, ?2, ?3, ?4) \
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, \
     updated_at = excluded.updated_at, updated_by_user_id = excluded.updated_by_user_id";

/// The region as stored and answered (design D2).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Region {
    pub country: String,
    pub base_currency: String,
    pub timezone: String,
    pub fiscal_year_start_month: i64,
}

impl Region {
    /// The effective region when `company.region` is missing.
    pub fn id() -> Region {
        Region {
            country: "ID".to_string(),
            base_currency: "IDR".to_string(),
            timezone: "Asia/Jakarta".to_string(),
            fiscal_year_start_month: 1,
        }
    }

    /// Compact JSON with the design's key order.
    pub fn to_json(&self) -> Value {
        json!({
            "country": self.country,
            "baseCurrency": self.base_currency,
            "timezone": self.timezone,
            "fiscalYearStartMonth": self.fiscal_year_start_month,
        })
    }
}

/// Dispatch one region / currencies channel. The payload has already been
/// validated and the gate has already established the session.
pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "region:get" => {
            let mut out = Map::new();
            out.insert("ok".to_string(), Value::Bool(true));
            if let Value::Object(fields) = info(core.connection()) {
                out.extend(fields);
            }
            Value::Object(out)
        }
        "region:apply" => apply(core, payload, ctx_actor),
        "currencies:list" => list_currencies(core, payload),
        "currencies:setActive" => set_active(core, payload, ctx_actor),
        _ => guard::internal_error("unknown region channel"),
    }
}

/// The stored region, or `None` when the key is missing / unreadable.
fn stored(conn: &Connection) -> Option<Region> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            [REGION_KEY],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .ok()
        .flatten()
        .flatten();
    raw.as_deref().and_then(parse)
}

fn parse(raw: &str) -> Option<Region> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let object = parsed.as_object()?;
    Some(Region {
        country: object.get("country")?.as_str()?.to_string(),
        base_currency: object.get("baseCurrency")?.as_str()?.to_string(),
        timezone: object.get("timezone")?.as_str()?.to_string(),
        fiscal_year_start_month: object.get("fiscalYearStartMonth")?.as_i64()?,
    })
}

/// The usable region: the stored one when present, else the ID default.
pub fn effective(conn: &Connection) -> Region {
    stored(conn).unwrap_or_else(Region::id)
}

/// The base currency the region names (IDR while unset).
pub fn base_currency(conn: &Connection) -> String {
    effective(conn).base_currency
}

/// The region's IANA time zone (Asia/Jakarta while unset).
pub fn timezone(conn: &Connection) -> String {
    effective(conn).timezone
}

/// The company's tax rounding (down while the region is unset or ID).
pub fn tax_rounding(conn: &Connection) -> &'static str {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            [TAX_ROUNDING_KEY],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .ok()
        .flatten()
        .flatten();
    if value.as_deref() == Some("half_up") {
        "half_up"
    } else {
        "down"
    }
}

fn is_locked(conn: &Connection) -> bool {
    LOCKED_TABLES.iter().any(|table| {
        conn.query_row(&format!("SELECT 1 FROM {table} LIMIT 1"), [], |_| Ok(()))
            .is_ok()
    })
}

/// `region:get`'s answer: the region, its lock state and its tax labels.
fn info(conn: &Connection) -> Value {
    let region = effective(conn);
    let preset = reference::preset_for(&region.country);
    json!({
        "country": region.country,
        "baseCurrency": region.base_currency,
        "timezone": region.timezone,
        "fiscalYearStartMonth": region.fiscal_year_start_month,
        "configured": stored(conn).is_some(),
        "locked": is_locked(conn),
        "taxLabel": preset.map_or("Tax", |preset| preset.tax_label.as_str()),
        "taxIdLabel": preset.map_or("Tax ID", |preset| preset.tax_id_label.as_str()),
    })
}

fn with_ok(value: Value) -> Value {
    let mut out = Map::new();
    out.insert("ok".to_string(), Value::Bool(true));
    if let Value::Object(fields) = value {
        out.extend(fields);
    }
    Value::Object(out)
}

fn refusal(code: &str, message: String) -> Value {
    json!({ "ok": false, "code": code, "message": message })
}

fn field_str<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// Refuse a region the catalogue does not know. Reads and writes nothing.
pub(crate) fn check_input(payload: &Value) -> Option<Value> {
    let country = field_str(payload, "country");
    let base = field_str(payload, "baseCurrency");
    let zone = field_str(payload, "timezone");
    if reference::find_country(country).is_none() {
        return Some(refusal(
            "UNKNOWN_COUNTRY",
            format!("Unknown country: {country}"),
        ));
    }
    if reference::find_currency(base).is_none() {
        return Some(refusal(
            "UNKNOWN_CURRENCY",
            format!("Unknown currency: {base}"),
        ));
    }
    if zone.parse::<Tz>().is_err() {
        return Some(refusal(
            "INVALID_TIMEZONE",
            format!("Unknown time zone: {zone}"),
        ));
    }
    None
}

/// `region:apply` (admin): catalogue checks, lock, then one transaction.
pub(crate) fn apply(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let country = field_str(payload, "country").to_string();
    let base = field_str(payload, "baseCurrency").to_string();
    let zone = field_str(payload, "timezone").to_string();
    let month = payload
        .get("fiscalYearStartMonth")
        .and_then(Value::as_i64)
        .unwrap_or(1);

    if let Some(refused) = check_input(payload) {
        return refused;
    }

    let now = core.now();
    let conn = core.connection();
    if is_locked(conn) {
        return refusal(
            "REGION_LOCKED",
            "The region cannot change once documents or journal entries exist".to_string(),
        );
    }

    let region = Region {
        country,
        base_currency: base,
        timezone: zone,
        fiscal_year_start_month: month,
    };
    let written = (|| -> Result<(), CoreError> {
        let transaction = conn.unchecked_transaction()?;
        let previous = stored(&transaction);
        let serialized = serde_json::to_string(&region.to_json())?;
        write_setting(&transaction, REGION_KEY, Some(&serialized), now, ctx_actor)?;
        activate_base_currency(&transaction, &region.base_currency)?;
        seed_tax_preset(
            &transaction,
            reference::preset_for(&region.country),
            now,
            ctx_actor,
        )?;
        rename_seeded_accounts(&transaction, &region.country, now)?;
        audit::write(
            &transaction,
            now,
            ctx_actor,
            Entry {
                actor: ctx_actor,
                entity: "company",
                entity_id: "region",
                action: "update",
                before: previous.map(|region| region.to_json()),
                after: Some(region.to_json()),
            },
        )?;
        transaction.commit()?;
        Ok(())
    })();

    match written {
        Ok(()) => with_ok(info(conn)),
        Err(error) => guard::internal_error(&core_message(&error)),
    }
}

fn write_setting(
    conn: &Connection,
    key: &str,
    value: Option<&str>,
    now: i64,
    actor: Option<&str>,
) -> Result<(), CoreError> {
    conn.execute(SETTINGS_WRITE, params![key, value, now, actor])?;
    Ok(())
}

fn delete_setting(conn: &Connection, key: &str) -> Result<(), CoreError> {
    conn.execute("DELETE FROM settings WHERE key = ?1", [key])?;
    Ok(())
}

/// Replace `tax_codes` with the preset's codes and point the defaults at
/// their ids. A country without a preset gets no codes and half-up.
fn seed_tax_preset(
    conn: &Connection,
    preset: Option<&'static reference::TaxPreset>,
    now: i64,
    actor: Option<&str>,
) -> Result<(), CoreError> {
    conn.execute("DELETE FROM tax_codes", [])?;
    let Some(preset) = preset else {
        delete_setting(conn, TAX_DEFAULT_SALES_KEY)?;
        delete_setting(conn, TAX_DEFAULT_PURCHASE_KEY)?;
        write_setting(conn, TAX_ROUNDING_KEY, Some("half_up"), now, actor)?;
        return Ok(());
    };

    let mut ids: Vec<(String, String)> = Vec::new();
    for code in &preset.codes {
        let id = nanoid::nanoid!();
        conn.execute(
            "INSERT INTO tax_codes
               (id, code, name, rate, kind, is_withholding, output_account_code,
                input_account_code, is_active, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?9)",
            params![
                id,
                code.code,
                code.name,
                code.rate,
                code.kind,
                code.is_withholding as i64,
                code.output_account_code,
                code.input_account_code,
                now,
            ],
        )?;
        ids.push((code.code.clone(), id));
    }

    let find_id = |code: &Option<String>| -> Option<String> {
        let code = code.as_deref()?;
        ids.iter()
            .find(|(preset_code, _)| preset_code == code)
            .map(|(_, id)| id.clone())
    };

    match find_id(&preset.default_sales) {
        Some(id) => write_setting(conn, TAX_DEFAULT_SALES_KEY, Some(&id), now, actor)?,
        None => delete_setting(conn, TAX_DEFAULT_SALES_KEY)?,
    }
    match find_id(&preset.default_purchase) {
        Some(id) => write_setting(conn, TAX_DEFAULT_PURCHASE_KEY, Some(&id), now, actor)?,
        None => delete_setting(conn, TAX_DEFAULT_PURCHASE_KEY)?,
    }
    write_setting(conn, TAX_ROUNDING_KEY, Some(&preset.rounding), now, actor)?;
    Ok(())
}

/// Rename seeded accounts into the region's language, both ways (design D2).
fn rename_seeded_accounts(conn: &Connection, country: &str, now: i64) -> Result<(), CoreError> {
    let target_is_id = country == "ID";
    for (code, names) in reference::default_account_names() {
        let (from, to) = if target_is_id {
            (&names.en, &names.id)
        } else {
            (&names.id, &names.en)
        };
        conn.execute(
            "UPDATE chart_of_accounts SET name = ?1, updated_at = ?2 WHERE code = ?3 AND name = ?4",
            params![to, now, code, from],
        )?;
    }
    Ok(())
}

/// Insert the base currency row when missing and switch it on.
fn activate_base_currency(conn: &Connection, code: &str) -> Result<(), CoreError> {
    let Some(currency) = reference::find_currency(code) else {
        return Ok(());
    };
    conn.execute(
        "INSERT OR IGNORE INTO currencies (code, name, symbol, decimal_places, is_active)
         VALUES (?1, ?2, ?3, ?4, 1)",
        params![
            currency.code,
            currency.name,
            currency.symbol,
            currency.decimals
        ],
    )?;
    conn.execute(
        "UPDATE currencies SET is_active = 1 WHERE code = ?1",
        [code],
    )?;
    Ok(())
}

/// `currencies:list`: the catalogue, active ones by default (design D3).
fn active_codes(conn: &Connection) -> Result<Vec<String>, CoreError> {
    let mut statement = conn.prepare("SELECT code FROM currencies WHERE is_active = 1")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    let mut active = Vec::new();
    for row in rows {
        active.push(row?);
    }
    Ok(active)
}

fn list_currencies(core: &Core, payload: &Value) -> Value {
    let include_inactive = payload
        .get("includeInactive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let active = match active_codes(core.connection()) {
        Ok(active) => active,
        Err(error) => return guard::internal_error(&core_message(&error)),
    };
    let currencies: Vec<Value> = reference::currencies()
        .iter()
        .filter(|currency| include_inactive || active.contains(&currency.code))
        .map(|currency| {
            json!({
                "code": currency.code,
                "name": currency.name,
                "symbol": currency.symbol,
                "decimalPlaces": currency.decimals,
                "isActive": active.contains(&currency.code),
            })
        })
        .collect();
    json!({ "ok": true, "currencies": currencies })
}

/// `currencies:setActive` (admin): turn a catalogue currency on or off.
fn set_active(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let code = field_str(payload, "code").to_string();
    let is_active = payload
        .get("isActive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let Some(currency) = reference::find_currency(&code) else {
        return refusal("UNKNOWN_CURRENCY", format!("Unknown currency: {code}"));
    };
    let now = core.now();
    let conn = core.connection();
    if !is_active && code == base_currency(conn) {
        return refusal(
            "BASE_CURRENCY_REQUIRED",
            "The base currency must stay active".to_string(),
        );
    }
    let existing: Option<i64> = match conn
        .query_row(
            "SELECT is_active FROM currencies WHERE code = ?1",
            [&code],
            |row| row.get(0),
        )
        .optional()
    {
        Ok(existing) => existing,
        Err(error) => return guard::internal_error(&core_message(&CoreError::Sqlite(error))),
    };
    let before = existing == Some(1);
    let wrote = (|| -> Result<(), CoreError> {
        let transaction = conn.unchecked_transaction()?;
        if existing.is_some() {
            transaction.execute(
                "UPDATE currencies SET is_active = ?1 WHERE code = ?2",
                params![if is_active { 1 } else { 0 }, code],
            )?;
        } else {
            transaction.execute(
                "INSERT INTO currencies (code, name, symbol, decimal_places, is_active)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    currency.code,
                    currency.name,
                    currency.symbol,
                    currency.decimals,
                    if is_active { 1 } else { 0 },
                ],
            )?;
        }
        audit::write(
            &transaction,
            now,
            ctx_actor,
            Entry {
                actor: ctx_actor,
                entity: "currencies",
                entity_id: &code,
                action: "update",
                before: Some(json!({ "isActive": before })),
                after: Some(json!({ "isActive": is_active })),
            },
        )?;
        transaction.commit()?;
        Ok(())
    })();
    match wrote {
        Ok(()) => json!({
            "ok": true,
            "currency": {
                "code": currency.code,
                "name": currency.name,
                "symbol": currency.symbol,
                "decimalPlaces": currency.decimals,
                "isActive": is_active,
            },
        }),
        Err(error) => guard::internal_error(&core_message(&error)),
    }
}

/// Boot upgrade (design D2): give an existing database the ID region and,
/// when it has no tax codes yet, the ID preset and its defaults. A fresh
/// install (no users) stays unconfigured; an existing region is never
/// overwritten and no audit row is written.
pub fn ensure(conn: &Connection, now: i64) -> Result<(), CoreError> {
    let exists = conn
        .query_row(
            "SELECT 1 FROM settings WHERE key = ?1",
            [REGION_KEY],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if exists {
        return Ok(());
    }
    let users: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))?;
    if users == 0 {
        return Ok(());
    }

    let transaction = conn.unchecked_transaction()?;
    let id = Region::id();
    let serialized = serde_json::to_string(&id.to_json())?;
    write_setting(&transaction, REGION_KEY, Some(&serialized), now, None)?;
    let codes: i64 =
        transaction.query_row("SELECT COUNT(*) FROM tax_codes", [], |row| row.get(0))?;
    if codes == 0 {
        seed_tax_preset(&transaction, reference::preset_for(&id.country), now, None)?;
    }
    transaction.commit()?;
    Ok(())
}

/// A rusqlite failure as the SQLite message, as the bridge reports it.
fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

/// A core error as the message a rejected promise would carry.
fn core_message(error: &CoreError) -> String {
    match error {
        CoreError::Sqlite(inner) => sqlite_message(inner),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::dispatch::{ArgonParams, CoreConfig};

    fn open_core() -> Core {
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        Core::open(CoreConfig {
            db_path: ":memory:".to_string(),
            migrations_dir: migrations,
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
        .expect("open core")
    }

    #[test]
    fn the_region_defaults_to_indonesia_until_one_is_stored() {
        let core = open_core();
        let conn = core.connection();
        assert_eq!(effective(conn), Region::id());
        assert_eq!(base_currency(conn), "IDR");
        assert_eq!(timezone(conn), "Asia/Jakarta");

        let stored_json = serde_json::to_string(
            &Region {
                country: "GB".to_string(),
                base_currency: "GBP".to_string(),
                timezone: "Europe/London".to_string(),
                fiscal_year_start_month: 4,
            }
            .to_json(),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 1)",
            params![REGION_KEY, stored_json],
        )
        .unwrap();

        let region = effective(conn);
        assert_eq!(region.country, "GB");
        assert_eq!(region.base_currency, "GBP");
        assert_eq!(region.timezone, "Europe/London");
        assert_eq!(region.fiscal_year_start_month, 4);
    }

    #[test]
    fn ensure_writes_the_id_region_and_preset_only_for_a_database_with_users() {
        let core = open_core();
        let conn = core.connection();
        let now = 1_780_000_000;

        ensure(conn, now).expect("fresh install is a no-op");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM settings", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);

        conn.execute(
            "INSERT INTO users (id, username, password_hash, role) VALUES ('u1', 'owner', 'x', 'admin')",
            [],
        )
        .unwrap();
        ensure(conn, now).expect("existing database gets the region");

        let stored_value: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [REGION_KEY],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            stored_value,
            "{\"country\":\"ID\",\"baseCurrency\":\"IDR\",\"timezone\":\"Asia/Jakarta\",\"fiscalYearStartMonth\":1}"
        );

        let mut statement = conn
            .prepare("SELECT code FROM tax_codes ORDER BY rowid")
            .unwrap();
        let codes: Vec<String> = statement
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(codes, ["PPN11", "PPN12", "PPN0", "PPH23", "PPH42"]);

        let rounding: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [TAX_ROUNDING_KEY],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(rounding, "down");
        let audit_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM audit_log", [], |row| row.get(0))
            .unwrap();
        assert_eq!(audit_rows, 0);
    }

    const NOW: i64 = 1_780_000_000;
    const ID_REGION: &str = "{\"country\":\"ID\",\"baseCurrency\":\"IDR\",\"timezone\":\"Asia/Jakarta\",\"fiscalYearStartMonth\":1}";
    const GB_REGION: &str = "{\"country\":\"GB\",\"baseCurrency\":\"GBP\",\"timezone\":\"Europe/London\",\"fiscalYearStartMonth\":4}";

    fn add_user(conn: &Connection) {
        conn.execute(
            "INSERT INTO users (id, username, password_hash, role) VALUES ('u1', 'owner', 'x', 'admin')",
            [],
        )
        .unwrap();
    }

    /// The company's own tax code, which no start may touch.
    fn add_own_code(conn: &Connection) {
        conn.execute(
            "INSERT INTO tax_codes (id, code, name, rate, kind, is_withholding,
               output_account_code, input_account_code, is_active, created_at, updated_at)
             VALUES ('tc-1', 'MINE', 'Mine 5%', '5', 'both', 0, '2200', '1400', 1, 50, 50)",
            [],
        )
        .unwrap();
    }

    fn rows(conn: &Connection, sql: &str) -> Vec<String> {
        let mut statement = conn.prepare(sql).unwrap();
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap();
        rows.map(Result::unwrap).collect()
    }

    fn settings(conn: &Connection) -> Vec<String> {
        rows(
            conn,
            "SELECT key || '=' || value || '@' || updated_at FROM settings ORDER BY key",
        )
    }

    fn tax_codes(conn: &Connection) -> Vec<String> {
        rows(
            conn,
            "SELECT id || '|' || code || '|' || name || '|' || rate || '|' || kind || '|' ||
               is_withholding || '|' || coalesce(output_account_code, '-') || '|' ||
               coalesce(input_account_code, '-') || '|' || is_active || '|' || created_at || '|' ||
               updated_at
             FROM tax_codes ORDER BY rowid",
        )
    }

    const OWN_CODE: &str = "tc-1|MINE|Mine 5%|5|both|0|2200|1400|1|50|50";

    #[test]
    fn ensure_is_a_no_op_the_second_time() {
        let core = open_core();
        let conn = core.connection();
        add_user(conn);
        ensure(conn, NOW).unwrap();
        let first = (settings(conn), tax_codes(conn));
        assert_eq!(first.1.len(), 5);
        ensure(conn, NOW + 3600).unwrap();
        assert_eq!((settings(conn), tax_codes(conn)), first);
    }

    #[test]
    fn ensure_never_overwrites_an_existing_region_or_its_tax_codes() {
        let core = open_core();
        let conn = core.connection();
        add_user(conn);
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, 100)",
            params![REGION_KEY, GB_REGION],
        )
        .unwrap();
        let stored = [format!("{REGION_KEY}={GB_REGION}@100")];

        // A region without tax codes gets none: the company may have removed them.
        ensure(conn, NOW).unwrap();
        assert_eq!(settings(conn), stored);
        assert_eq!(tax_codes(conn), Vec::<String>::new());

        add_own_code(conn);
        ensure(conn, NOW).unwrap();
        assert_eq!(settings(conn), stored);
        assert_eq!(tax_codes(conn), [OWN_CODE]);
    }

    #[test]
    fn ensure_leaves_existing_tax_codes_alone_and_only_writes_the_region() {
        let core = open_core();
        let conn = core.connection();
        add_user(conn);
        add_own_code(conn);
        ensure(conn, NOW).unwrap();
        assert_eq!(settings(conn), [format!("{REGION_KEY}={ID_REGION}@{NOW}")]);
        assert_eq!(tax_codes(conn), [OWN_CODE]);
    }
}
