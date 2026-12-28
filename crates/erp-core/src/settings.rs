//! `settings:*` channels: the global key/value store.
//!
//! Mirrors `src/main/settings/{service,allowlist}.ts` and
//! `src/main/ipc/settings-handler.ts`: one read of every row, and a guarded
//! write that checks the allow-list and the writer's role before anything
//! reaches the table.

use std::collections::HashSet;
use std::sync::OnceLock;

use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::audit::{self, Entry};
use crate::company_db::HOME_COMPANY_ID;
use crate::error::CoreError;
use crate::{guard, Core};

/// Largest value a rule without its own validator may store (UTF-16 units).
const MAX_DEFAULT_VALUE_LENGTH: usize = 4096;

/// Hard cap for the serialized document template (UTF-16 units).
const DOC_TEMPLATE_MAX_JSON_CHARS: usize = 1_000_000;

/// Cap for one embedded image data URL (code points).
const DOC_TEMPLATE_MAX_IMAGE_CHARS: usize = 420_000;

/// Largest integer a JavaScript number holds exactly (2^53 - 1).
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

const SETTINGS_KEY: &str = "doc_template_config";
const DISABLED_MODULES_KEY: &str = "modules.disabled";

/// Module ids the picker may store, in the order `modules.ts` lists them.
const SELECTABLE_MODULE_IDS: [&str; 14] = [
    "inventory",
    "sales",
    "purchasing",
    "accounting",
    "reports",
    "bank",
    "assets",
    "pos",
    "projects",
    "construction",
    "payroll",
    "manufacturing",
    "crm",
    "hr",
];

const DOC_LAYOUT_SECTIONS: [&str; 6] = [
    "header",
    "parties",
    "items",
    "summary",
    "signatures",
    "footer",
];
const DOC_HIDEABLE_SECTIONS: [&str; 5] = ["header", "parties", "summary", "signatures", "footer"];
const DOC_THEMES: [&str; 5] = ["modern", "corporate", "emerald", "amber", "classic"];
const DOC_FONT_FAMILIES: [&str; 3] = ["sans", "serif", "mono"];
const DOC_LOGO_POSITIONS: [&str; 3] = ["left", "center", "right"];
const DOC_LOGO_SIZES: [&str; 3] = ["sm", "md", "lg"];
const DOC_PAPER_SIZES: [&str; 4] = ["A4", "Letter", "Legal", "A5"];
const DOC_ORIENTATIONS: [&str; 2] = ["portrait", "landscape"];
const DOC_MARGINS: [&str; 3] = ["narrow", "normal", "wide"];
const DOC_HEADER_TITLE_SIDES: [&str; 2] = ["right", "left"];
const DOC_PARTIES_SIDES: [&str; 2] = ["left", "right"];
const DOC_TOTALS_PLACEMENTS: [&str; 3] = ["right", "left", "below"];
const DOC_LANGUAGES: [&str; 10] = ["app", "id", "en", "es", "pt", "fr", "de", "zh", "ja", "hi"];

fn legacy_sequence_key() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^sequence\.[a-z_]{1,40}\.(pattern|next)$").expect("valid sequence key regex")
    })
}

fn onboarding_tour_seen_key() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^onboarding\.tour_seen\.[A-Za-z0-9_-]{1,64}$")
            .expect("valid onboarding key regex")
    })
}

fn format_locale_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX
        .get_or_init(|| Regex::new(r"^[a-z]{2,3}(-[A-Z]{2})?$").expect("valid format locale regex"))
}

fn currency_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^[A-Z]{3}$").expect("valid currency regex"))
}

/// A percentage tax rate 0..100 (`taxRateDecimal`: plain non-negative
/// decimal with at most 15 integer and 10 fraction digits, numeric ≤ 100).
fn tax_rate_valid(value: &str) -> bool {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    let regex = REGEX.get_or_init(|| {
        Regex::new(r"^[0-9]{1,15}(\.[0-9]{1,10})?$").expect("valid tax-rate regex")
    });
    regex.is_match(value) && value.parse::<f64>().is_ok_and(|n| n <= 100.0)
}

fn hex_color_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^#[0-9a-fA-F]{6}$").expect("valid hex colour regex"))
}

fn image_data_url_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$")
            .expect("valid image data URL regex")
    })
}

/// Dispatch one `settings:*` channel. The payload has already been validated
/// and the gate has already established the session.
pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let result = match channel {
        "settings:get" => get_all(core),
        "settings:set" => set(core, payload, ctx_actor),
        _ => Ok(guard::internal_error("unknown settings channel")),
    };
    result.unwrap_or_else(Value::from)
}

/// `settings:get`: every row, ordered by key.
fn get_all(core: &Core) -> Result<Value, Failure> {
    let conn = core.connection();
    let mut statement =
        conn.prepare("SELECT key, value, updated_at FROM settings ORDER BY key ASC")?;
    let rows = statement.query_map([], |row| {
        Ok(json!({
            "key": row.get::<_, String>(0)?,
            "value": row.get::<_, Option<String>>(1)?,
            "updatedAt": row.get::<_, i64>(2)?,
        }))
    })?;
    let mut settings = Vec::new();
    for row in rows {
        settings.push(row?);
    }
    if core.active_company != HOME_COMPANY_ID {
        let key_of = |row: &Value| row["key"].as_str().unwrap_or_default().to_string();
        settings.retain(|row| !INSTALL_SETTINGS.contains(&key_of(row).as_str()));
        settings.extend(install_settings(core.home_conn())?);
        settings.sort_by_key(key_of);
    }
    Ok(json!({ "ok": true, "settings": settings }))
}

/// Settings of the whole install: stored in the home file only, shown in
/// every company and changed by an administrator of company 1.
const INSTALL_SETTINGS: [&str; 1] = ["auth.auto_login"];

fn install_settings(home: &Connection) -> Result<Vec<Value>, CoreError> {
    let mut rows = Vec::new();
    for key in INSTALL_SETTINGS {
        let row = home
            .query_row(
                "SELECT value, updated_at FROM settings WHERE key = ?",
                [key],
                |row| {
                    Ok(json!({
                        "key": key,
                        "value": row.get::<_, Option<String>>(0)?,
                        "updatedAt": row.get::<_, i64>(1)?,
                    }))
                },
            )
            .optional()?;
        rows.extend(row);
    }
    Ok(rows)
}

/// `settings:set`: allow-list, role, value validator, then the write.
fn set(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Result<Value, Failure> {
    // Both fields were checked by the request validator; a missing one cannot
    // reach here, but it must not panic either.
    let key = payload
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| Failure::Core(CoreError::Invalid("settings:set key".to_string())))?;
    let value = match payload.get("value") {
        Some(Value::String(text)) => Some(text.as_str()),
        Some(Value::Null) => None,
        _ => {
            return Err(Failure::Core(CoreError::Invalid(
                "settings:set value".to_string(),
            )))
        }
    };

    let now = core.now();
    let install_wide = INSTALL_SETTINGS.contains(&key);
    let conn = if install_wide {
        core.home_conn()
    } else {
        core.connection()
    };

    // An install-wide setting needs an administrator of company 1, whose
    // role is the one the home file holds.
    let role = actor_role(conn, ctx_actor)?;
    check_write(role, key, value)?;

    let changed = set_setting(conn, now, ctx_actor, key, value)?;
    Ok(json!({ "ok": true, "changed": changed }))
}

/// The writer's role as the allow-list sees it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Admin,
    User,
    Missing,
}

fn actor_role(conn: &Connection, actor: Option<&str>) -> Result<Role, Failure> {
    let Some(actor) = actor else {
        return Ok(Role::Missing);
    };
    let role: Option<String> = conn
        .query_row("SELECT role FROM users WHERE id = ?", [actor], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(match role.as_deref() {
        Some("admin") => Role::Admin,
        Some(_) => Role::User,
        None => Role::Missing,
    })
}

/// One allow-list entry: who may write the key and how its value is checked.
struct Rule {
    admin_only: bool,
    validator: Option<Validator>,
}

#[derive(Clone, Copy)]
enum Validator {
    Currency,
    Locale,
    FormatLocale,
    PrintMethod,
    Flag,
    ModulesDisabled,
    TaxRate,
    AutoLogin,
    LegacySequence,
    DocTemplate,
}

impl Validator {
    fn check(self, value: &str) -> Option<String> {
        match self {
            Validator::Currency => (!currency_regex().is_match(value))
                .then_some("must be a 3-letter currency code".to_string()),
            Validator::Locale => (!crate::ui_locale::UI_LOCALES.contains(&value))
                .then_some("unsupported locale".to_string()),
            Validator::FormatLocale => (!format_locale_regex().is_match(value))
                .then_some("unsupported format locale".to_string()),
            Validator::PrintMethod => (!matches!(value, "system" | "dialog"))
                .then_some("must be 'system' or 'dialog'".to_string()),
            Validator::Flag | Validator::AutoLogin => {
                (!matches!(value, "0" | "1")).then_some("must be '0' or '1'".to_string())
            }
            Validator::TaxRate => {
                (!tax_rate_valid(value)).then_some("must be a percentage from 0 to 100".to_string())
            }
            Validator::LegacySequence => {
                (value.encode_utf16().count() > 200).then_some("value too long".to_string())
            }
            Validator::ModulesDisabled => check_disabled_modules(value),
            Validator::DocTemplate => validate_doc_template_config(value).err(),
        }
    }
}

fn rule_for(key: &str) -> Option<Rule> {
    let rule = match key {
        "display_currency" => Rule {
            admin_only: false,
            validator: Some(Validator::Currency),
        },
        "locale" => Rule {
            admin_only: false,
            validator: Some(Validator::Locale),
        },
        "format.locale" => Rule {
            admin_only: false,
            validator: Some(Validator::FormatLocale),
        },
        "print.method" => Rule {
            admin_only: false,
            validator: Some(Validator::PrintMethod),
        },
        "onboarding.checklist_dismissed" => Rule {
            admin_only: false,
            validator: Some(Validator::Flag),
        },
        DISABLED_MODULES_KEY => Rule {
            admin_only: true,
            validator: Some(Validator::ModulesDisabled),
        },
        "pos.tax_rate" => Rule {
            admin_only: true,
            validator: Some(Validator::TaxRate),
        },
        "auth.auto_login" => Rule {
            admin_only: true,
            validator: Some(Validator::AutoLogin),
        },
        SETTINGS_KEY => Rule {
            admin_only: true,
            validator: Some(Validator::DocTemplate),
        },
        _ if legacy_sequence_key().is_match(key) => Rule {
            admin_only: true,
            validator: Some(Validator::LegacySequence),
        },
        _ if onboarding_tour_seen_key().is_match(key) => Rule {
            admin_only: false,
            validator: Some(Validator::Flag),
        },
        _ => return None,
    };
    Some(rule)
}

/// Refuse a write the allow-list does not permit. Order matches the service:
/// unknown key, then role, then the value.
fn check_write(role: Role, key: &str, value: Option<&str>) -> Result<(), Failure> {
    let Some(rule) = rule_for(key) else {
        return Err(SettingError::UnknownKey(format!("Unknown setting \"{key}\"")).into());
    };
    if role == Role::Missing || (rule.admin_only && role != Role::Admin) {
        return Err(SettingError::Forbidden(format!("Not allowed to change \"{key}\"")).into());
    }
    if let Some(value) = value {
        let message = match rule.validator {
            Some(validator) => validator.check(value),
            None => (value.encode_utf16().count() > MAX_DEFAULT_VALUE_LENGTH)
                .then_some("value too long".to_string()),
        };
        if let Some(message) = message {
            return Err(SettingError::InvalidValue(message).into());
        }
    }
    Ok(())
}

fn is_selectable_module_id(id: &str) -> bool {
    SELECTABLE_MODULE_IDS.contains(&id)
}

fn check_disabled_modules(value: &str) -> Option<String> {
    const NOT_AN_ARRAY: &str = "must be a JSON array of module ids";
    let parsed: Value = match serde_json::from_str(value) {
        Ok(parsed) => parsed,
        Err(_) => return Some(NOT_AN_ARRAY.to_string()),
    };
    let Value::Array(items) = parsed else {
        return Some(NOT_AN_ARRAY.to_string());
    };
    for item in &items {
        match item.as_str() {
            Some(id) if is_selectable_module_id(id) => {}
            _ => return Some("unknown module id".to_string()),
        }
    }
    None
}

/// Upsert one setting and audit it when the value actually changed.
///
/// Returns `changed`; an unchanged value writes nothing at all.
pub(crate) fn set_setting(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    key: &str,
    value: Option<&str>,
) -> Result<bool, CoreError> {
    let previous: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key = ?", [key], |row| {
            row.get::<_, Option<String>>(0)
        })
        .optional()?
        .flatten();

    let changed = previous.as_deref() != value;
    if !changed {
        return Ok(false);
    }

    conn.execute(
        "INSERT INTO settings (key, value, updated_at, updated_by_user_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at,
           updated_by_user_id = excluded.updated_by_user_id",
        params![key, value, now, actor],
    )?;

    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "settings",
            entity_id: key,
            action: "update",
            before: Some(json!({ "value": previous })),
            after: Some(json!({ "value": value })),
        },
    )?;
    Ok(true)
}

/// A refusal the renderer sees as `{ok:false, reason, message}` (no code).
enum SettingError {
    UnknownKey(String),
    Forbidden(String),
    InvalidValue(String),
}

enum Failure {
    Refused(SettingError),
    Core(CoreError),
}

impl From<SettingError> for Failure {
    fn from(error: SettingError) -> Self {
        Failure::Refused(error)
    }
}

impl From<CoreError> for Failure {
    fn from(error: CoreError) -> Self {
        Failure::Core(error)
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        Failure::Core(CoreError::from(error))
    }
}

impl From<Failure> for Value {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Refused(SettingError::UnknownKey(message)) => json!({
                "ok": false,
                "reason": "UNKNOWN_KEY",
                "message": message,
            }),
            Failure::Refused(SettingError::Forbidden(message)) => json!({
                "ok": false,
                "reason": "FORBIDDEN",
                "message": message,
            }),
            Failure::Refused(SettingError::InvalidValue(message)) => json!({
                "ok": false,
                "reason": "INVALID_VALUE",
                "message": message,
            }),
            Failure::Core(error) => guard::internal_error(&core_message(&error)),
        }
    }
}

/// The message rusqlite would show, as the TypeScript app shows it.
fn core_message(error: &CoreError) -> String {
    match error {
        CoreError::Sqlite(rusqlite::Error::SqliteFailure(_, Some(message))) => message.clone(),
        other => other.to_string(),
    }
}

/// `validateDocTemplateConfigJson`: an error message, or `None` when accepted.
fn validate_doc_template_config(value: &str) -> Result<(), String> {
    if value.encode_utf16().count() > DOC_TEMPLATE_MAX_JSON_CHARS {
        return Err(format!(
            "doc_template_config exceeds {DOC_TEMPLATE_MAX_JSON_CHARS} characters"
        ));
    }
    let parsed: Value = match serde_json::from_str(value) {
        Ok(parsed) => parsed,
        Err(_) => return Err("doc_template_config is not valid JSON".to_string()),
    };
    validate_invoice_template(&parsed).map_err(|(path, reason)| {
        let at = if path.is_empty() {
            "(root)"
        } else {
            path.as_str()
        };
        format!("doc_template_config invalid at {at}: {reason}")
    })
}

/// One zod issue: the dot path (empty for the root) and the reason.
type DocIssue = (String, String);

fn issue(path: &str, reason: impl Into<String>) -> DocIssue {
    (path.to_string(), reason.into())
}

fn child(prefix: &str, key: &str) -> String {
    if prefix.is_empty() {
        key.to_string()
    } else {
        format!("{prefix}.{key}")
    }
}

fn object<'a>(value: &'a Value, path: &str) -> Result<&'a Map<String, Value>, DocIssue> {
    value
        .as_object()
        .ok_or_else(|| issue(path, "invalid object"))
}

fn required<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    path: &str,
) -> Result<&'a Value, DocIssue> {
    object.get(key).ok_or_else(|| issue(path, "Required"))
}

fn text_field(
    object: &Map<String, Value>,
    key: &str,
    path: &str,
    max: usize,
) -> Result<(), DocIssue> {
    let value = required(object, key, path)?;
    let text = value
        .as_str()
        .ok_or_else(|| issue(path, "invalid string"))?;
    if text.chars().count() > max {
        return Err(issue(path, format!("must be at most {max} characters")));
    }
    Ok(())
}

fn boolean_field(object: &Map<String, Value>, key: &str, path: &str) -> Result<(), DocIssue> {
    let value = required(object, key, path)?;
    if value.is_boolean() {
        Ok(())
    } else {
        Err(issue(path, "invalid boolean"))
    }
}

fn enum_field(
    object: &Map<String, Value>,
    key: &str,
    path: &str,
    options: &[&str],
) -> Result<(), DocIssue> {
    let value = required(object, key, path)?;
    match value.as_str() {
        Some(text) if options.contains(&text) => Ok(()),
        _ => Err(issue(path, "invalid enum value")),
    }
}

fn image_field(object: &Map<String, Value>, key: &str, path: &str) -> Result<(), DocIssue> {
    let value = required(object, key, path)?;
    if value.is_null() {
        return Ok(());
    }
    let text = value
        .as_str()
        .ok_or_else(|| issue(path, "invalid string"))?;
    if text.chars().count() > DOC_TEMPLATE_MAX_IMAGE_CHARS {
        return Err(issue(
            path,
            format!("must be at most {DOC_TEMPLATE_MAX_IMAGE_CHARS} characters"),
        ));
    }
    if !image_data_url_regex().is_match(text) {
        return Err(issue(path, "image must be a base64 png/jpeg/webp data URL"));
    }
    Ok(())
}

fn validate_invoice_template(value: &Value) -> Result<(), DocIssue> {
    let template = object(value, "")?;
    version_field(template, "")?;
    let company = required(template, "company", "company")?;
    validate_company(object(company, "company")?)?;
    let styling = required(template, "styling", "styling")?;
    validate_styling(object(styling, "styling")?)?;
    let labels = required(template, "labels", "labels")?;
    validate_labels(object(labels, "labels")?)?;
    let columns = required(template, "columns", "columns")?;
    validate_columns(object(columns, "columns")?)?;
    let payment = required(template, "payment", "payment")?;
    validate_payment(object(payment, "payment")?)?;
    let signatures = required(template, "signatures", "signatures")?;
    validate_signatures(object(signatures, "signatures")?)?;
    let terms = required(template, "terms", "terms")?;
    validate_terms(object(terms, "terms")?)?;
    if let Some(layout) = template.get("layout") {
        validate_layout(object(layout, "layout")?)?;
    }
    if let Some(localization) = template.get("localization") {
        let path = "localization.language";
        enum_field(
            object(localization, "localization")?,
            "language",
            path,
            &DOC_LANGUAGES,
        )?;
    }
    Ok(())
}

fn version_field(template: &Map<String, Value>, prefix: &str) -> Result<(), DocIssue> {
    let path = child(prefix, "version");
    let value = required(template, "version", &path)?;
    let number = value
        .as_number()
        .ok_or_else(|| issue(&path, "invalid number"))?;
    let (safe, negative) = if let Some(int) = number.as_i64() {
        (
            (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&int),
            int < 0,
        )
    } else if let Some(int) = number.as_u64() {
        (int <= MAX_SAFE_INTEGER as u64, false)
    } else if let Some(float) = number.as_f64() {
        (
            float.is_finite() && float.fract() == 0.0 && float.abs() < 9_007_199_254_740_992.0,
            float < 0.0,
        )
    } else {
        (false, false)
    };
    if !safe {
        return Err(issue(&path, "invalid integer"));
    }
    if negative {
        return Err(issue(&path, "must be non-negative"));
    }
    Ok(())
}

fn validate_company(company: &Map<String, Value>) -> Result<(), DocIssue> {
    for (key, max) in [
        ("name", 200),
        ("tagline", 300),
        ("addressLine1", 300),
        ("addressLine2", 300),
        ("phone", 200),
        ("email", 200),
        ("website", 300),
        ("taxId", 100),
    ] {
        text_field(company, key, &child("company", key), max)?;
    }
    image_field(company, "logoUrl", "company.logoUrl")
}

fn validate_styling(styling: &Map<String, Value>) -> Result<(), DocIssue> {
    enum_field(styling, "theme", "styling.theme", &DOC_THEMES)?;
    let color_path = "styling.primaryColor";
    let color = required(styling, "primaryColor", color_path)?;
    let color = color
        .as_str()
        .ok_or_else(|| issue(color_path, "invalid string"))?;
    if !hex_color_regex().is_match(color) {
        return Err(issue(color_path, "color must be #rrggbb"));
    }
    enum_field(
        styling,
        "fontFamily",
        "styling.fontFamily",
        &DOC_FONT_FAMILIES,
    )?;
    enum_field(
        styling,
        "logoPosition",
        "styling.logoPosition",
        &DOC_LOGO_POSITIONS,
    )?;
    enum_field(styling, "logoSize", "styling.logoSize", &DOC_LOGO_SIZES)?;
    boolean_field(styling, "showBorder", "styling.showBorder")
}

fn validate_labels(labels: &Map<String, Value>) -> Result<(), DocIssue> {
    for key in [
        "salesInvoiceTitle",
        "salesQuoteTitle",
        "salesOrderTitle",
        "vendorBillTitle",
        "purchaseOrderTitle",
        "paymentReceiptTitle",
        "invoiceNumberLabel",
        "dateLabel",
        "dueDateLabel",
        "poNumberLabel",
        "customerLabel",
        "supplierLabel",
    ] {
        text_field(labels, key, &child("labels", key), 120)?;
    }
    Ok(())
}

fn validate_columns(columns: &Map<String, Value>) -> Result<(), DocIssue> {
    for key in [
        "showItemCode",
        "showTaxColumn",
        "showUnitPrice",
        "showQuantity",
        "showItemNotes",
    ] {
        boolean_field(columns, key, &child("columns", key))?;
    }
    Ok(())
}

fn validate_payment(payment: &Map<String, Value>) -> Result<(), DocIssue> {
    boolean_field(payment, "enabled", "payment.enabled")?;
    for (key, max) in [
        ("bankName", 200),
        ("accountNumber", 100),
        ("accountHolder", 200),
        ("branch", 200),
        ("paymentInstructions", 2000),
    ] {
        text_field(payment, key, &child("payment", key), max)?;
    }
    Ok(())
}

fn validate_signatures(signatures: &Map<String, Value>) -> Result<(), DocIssue> {
    boolean_field(signatures, "enabled", "signatures.enabled")?;
    for (key, max) in [
        ("leftTitle", 120),
        ("leftSignerName", 200),
        ("leftSignerRole", 200),
        ("rightTitle", 120),
        ("rightSignerName", 200),
        ("rightSignerRole", 200),
    ] {
        text_field(signatures, key, &child("signatures", key), max)?;
    }
    image_field(signatures, "stampUrl", "signatures.stampUrl")
}

fn validate_terms(terms: &Map<String, Value>) -> Result<(), DocIssue> {
    text_field(
        terms,
        "termsAndConditions",
        "terms.termsAndConditions",
        5000,
    )?;
    text_field(terms, "footerNote", "terms.footerNote", 1000)
}

fn validate_layout(layout: &Map<String, Value>) -> Result<(), DocIssue> {
    sections_field(layout)?;
    hidden_field(layout)?;
    enum_field(
        layout,
        "headerTitleSide",
        "layout.headerTitleSide",
        &DOC_HEADER_TITLE_SIDES,
    )?;
    enum_field(
        layout,
        "partiesSide",
        "layout.partiesSide",
        &DOC_PARTIES_SIDES,
    )?;
    enum_field(
        layout,
        "totalsPlacement",
        "layout.totalsPlacement",
        &DOC_TOTALS_PLACEMENTS,
    )?;
    enum_field(layout, "paperSize", "layout.paperSize", &DOC_PAPER_SIZES)?;
    enum_field(
        layout,
        "orientation",
        "layout.orientation",
        &DOC_ORIENTATIONS,
    )?;
    enum_field(layout, "margins", "layout.margins", &DOC_MARGINS)
}

fn sections_field(layout: &Map<String, Value>) -> Result<(), DocIssue> {
    let path = "layout.sections";
    let value = required(layout, "sections", path)?;
    let items = value
        .as_array()
        .ok_or_else(|| issue(path, "invalid array"))?;
    for (index, item) in items.iter().enumerate() {
        let element = format!("{path}.{index}");
        match item.as_str() {
            Some(text) if DOC_LAYOUT_SECTIONS.contains(&text) => {}
            _ => return Err(issue(&element, "invalid enum value")),
        }
    }
    if items.len() != DOC_LAYOUT_SECTIONS.len() {
        return Err(issue(
            path,
            format!("expected exactly {} blocks", DOC_LAYOUT_SECTIONS.len()),
        ));
    }
    let mut seen = HashSet::new();
    for item in items {
        if let Some(text) = item.as_str() {
            if !seen.insert(text) {
                return Err(issue(path, "sections must list every block exactly once"));
            }
        }
    }
    Ok(())
}

fn hidden_field(layout: &Map<String, Value>) -> Result<(), DocIssue> {
    let path = "layout.hidden";
    let value = required(layout, "hidden", path)?;
    let items = value
        .as_array()
        .ok_or_else(|| issue(path, "invalid array"))?;
    for (index, item) in items.iter().enumerate() {
        let element = format!("{path}.{index}");
        match item.as_str() {
            Some(text) if DOC_HIDEABLE_SECTIONS.contains(&text) => {}
            _ => return Err(issue(&element, "invalid enum value")),
        }
    }
    if items.len() > DOC_HIDEABLE_SECTIONS.len() {
        return Err(issue(
            path,
            format!("expected at most {} blocks", DOC_HIDEABLE_SECTIONS.len()),
        ));
    }
    let mut seen = HashSet::new();
    for item in items {
        if let Some(text) = item.as_str() {
            if !seen.insert(text) {
                return Err(issue(path, "hidden must not repeat a block"));
            }
        }
    }
    Ok(())
}
