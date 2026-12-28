//! Document numbering: `sequences:list`, `sequences:peek`, `sequences:update`
//! and the allocator document creators call inside their create transaction.
//!
//! Mirrors `src/main/sequences/service.ts` and `src/shared/sequenceFormat.ts`.
//! Each type keeps its config as JSON in `settings` under
//! `sequence.config.<type>`; the formatter replaces the date tokens first and
//! the counter token last, and allocation skips codes already taken by the
//! target table. The clock always arrives as `now` from `Core::now()`.

use std::sync::OnceLock;

use regex::{Captures, NoExpand, Regex};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::audit::{self, Entry};
use crate::error::CoreError;
use crate::guard;
use crate::jsfmt::js_trim;
use crate::localtime;
use crate::region;
use crate::validate;
use crate::Core;

/// Upper bound on taken-number skips per allocation (`MAX_SKIPS` in TS).
const MAX_SKIPS: i64 = 100_000;

/// Longest usable pattern in UTF-16 units (`pattern.length > 60`).
const MAX_PATTERN_UNITS: usize = 60;

/// Largest `nextNumber` an update request may store.
const MAX_UPDATE_NUMBER: i64 = 1_000_000_000;

const SETTINGS_READ: &str = "SELECT value FROM settings WHERE key = ?1";

const SETTINGS_WRITE: &str = "INSERT INTO settings (key, value, updated_at, updated_by_user_id) \
     VALUES (?1, ?2, ?3, ?4) \
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, \
     updated_at = excluded.updated_at, updated_by_user_id = excluded.updated_by_user_id";

/// Where one sequence's codes live; journal entries have no number column.
struct Target {
    table: &'static str,
    column: &'static str,
    soft_delete: bool,
}

impl Target {
    /// The existence probe for one code (`isTaken` in the TS service).
    fn exists_sql(&self) -> String {
        let table = self.table;
        let column = self.column;
        let soft = if self.soft_delete {
            " AND deleted_at IS NULL"
        } else {
            ""
        };
        format!("SELECT 1 FROM {table} WHERE {column} = ?1{soft} LIMIT 1")
    }
}

/// One sequence type with its defaults, in display order.
struct SequenceSpec {
    seq_type: &'static str,
    pattern: &'static str,
    reset_policy: &'static str,
    target: Option<Target>,
}

/// The 16 sequence types and defaults from `sequenceFormat.ts:37-83`.
const SEQUENCES: [SequenceSpec; 17] = [
    SequenceSpec {
        seq_type: "sales_invoice",
        pattern: "INV-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "sales_invoices",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "sales_order",
        pattern: "SO-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "sales_orders",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "sales_quote",
        pattern: "SQ-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "sales_quotes",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "purchase_order",
        pattern: "PO-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "purchase_orders",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "vendor_bill",
        pattern: "BILL-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "vendor_bills",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "customer",
        pattern: "CUST-[0-999]",
        reset_policy: "never",
        target: Some(Target {
            table: "customers",
            column: "code",
            soft_delete: true,
        }),
    },
    SequenceSpec {
        seq_type: "supplier",
        pattern: "SUP-[0-999]",
        reset_policy: "never",
        target: Some(Target {
            table: "suppliers",
            column: "code",
            soft_delete: true,
        }),
    },
    SequenceSpec {
        seq_type: "inventory_item",
        pattern: "ITEM-[0-999]",
        reset_policy: "never",
        target: Some(Target {
            table: "items",
            column: "sku",
            soft_delete: true,
        }),
    },
    SequenceSpec {
        seq_type: "journal_entry",
        pattern: "JV-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: None,
    },
    SequenceSpec {
        seq_type: "sales_credit_note",
        pattern: "CN-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "sales_credit_notes",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "purchase_debit_note",
        pattern: "DN-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "purchase_debit_notes",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "stock_adjustment",
        pattern: "ADJ-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "stock_adjustments",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "stock_transfer",
        pattern: "TRF-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "stock_transfers",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "delivery_order",
        pattern: "SJ-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "delivery_orders",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "goods_receipt",
        pattern: "PB-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "goods_receipts",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "purchase_request",
        pattern: "PR-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "purchase_requests",
            column: "document_number",
            soft_delete: false,
        }),
    },
    SequenceSpec {
        seq_type: "work_order",
        pattern: "WO-[0-999]/[YYYY]",
        reset_policy: "yearly",
        target: Some(Target {
            table: "work_orders",
            column: "document_number",
            soft_delete: false,
        }),
    },
];

fn find_spec(seq_type: &str) -> Option<&'static SequenceSpec> {
    SEQUENCES.iter().find(|spec| spec.seq_type == seq_type)
}

/// The default pattern for `seq_type` in `country` (`defaultSequencePattern`
/// in `src/shared/sequenceFormat.ts`): the same everywhere, except that delivery
/// orders and goods receipts use DO- / GRN- outside Indonesia.
fn default_sequence_pattern(seq_type: &str, country: &str) -> String {
    let Some(spec) = find_spec(seq_type) else {
        return String::new();
    };
    if country == "ID" {
        return spec.pattern.to_string();
    }
    match seq_type {
        "delivery_order" => "DO-[0-999]/[YYYY]".to_string(),
        "goods_receipt" => "GRN-[0-999]/[YYYY]".to_string(),
        _ => spec.pattern.to_string(),
    }
}

fn config_key(seq_type: &str) -> String {
    format!("sequence.config.{seq_type}")
}

/// One sanitised config; every field falls back to its default on its own.
#[derive(Clone)]
struct Config {
    pattern: String,
    next_number: i64,
    reset_policy: String,
    last_reset_key: Option<String>,
}

impl Config {
    /// The stored JSON, with keys in the order `JSON.stringify` writes them.
    fn to_value(&self) -> Value {
        let mut fields = Map::new();
        fields.insert("pattern".to_string(), Value::String(self.pattern.clone()));
        fields.insert(
            "nextNumber".to_string(),
            Value::Number(self.next_number.into()),
        );
        fields.insert(
            "resetPolicy".to_string(),
            Value::String(self.reset_policy.clone()),
        );
        if let Some(key) = &self.last_reset_key {
            fields.insert("lastResetKey".to_string(), Value::String(key.clone()));
        }
        Value::Object(fields)
    }
}

/// The compiled token regexes, built once per process.
struct Tokens {
    year: Regex,
    short_year: Regex,
    month: Regex,
    day: Regex,
    counter: Regex,
}

fn tokens() -> &'static Tokens {
    static TOKENS: OnceLock<Tokens> = OnceLock::new();
    TOKENS.get_or_init(|| Tokens {
        year: Regex::new(r"(?i)\[YYYY\]").expect("sequence year token"),
        short_year: Regex::new(r"(?i)\[YY\]").expect("sequence short-year token"),
        month: Regex::new(r"(?i)\[MM\]").expect("sequence month token"),
        day: Regex::new(r"(?i)\[DD\]").expect("sequence day token"),
        counter: Regex::new(r"(?i)\[(0-9+|0+1?|seq)\]").expect("sequence counter token"),
    })
}

/// Format one document code. Date tokens run first, then every counter token
/// in the resulting string (a date token can create one).
fn format_code(pattern: &str, next_number: i64, now: i64) -> String {
    if pattern.is_empty() {
        return next_number.to_string();
    }

    let (year, month, day) = localtime::local_ymd(now);
    let year_text = year.to_string();
    let short_year: String = year_text
        .chars()
        .skip(year_text.chars().count().saturating_sub(2))
        .collect();
    let month_text = format!("{month:02}");
    let day_text = format!("{day:02}");

    let tokens = tokens();
    let mut text = tokens
        .year
        .replace_all(pattern, NoExpand(&year_text))
        .into_owned();
    text = tokens
        .short_year
        .replace_all(&text, NoExpand(&short_year))
        .into_owned();
    text = tokens
        .month
        .replace_all(&text, NoExpand(&month_text))
        .into_owned();
    text = tokens
        .day
        .replace_all(&text, NoExpand(&day_text))
        .into_owned();
    tokens
        .counter
        .replace_all(&text, |captures: &Captures<'_>| {
            captures.get(1).map_or_else(String::new, |token| {
                pad_counter(next_number, token.as_str())
            })
        })
        .into_owned()
}

/// `String(nextNumber).padStart(width, '0')` for one counter token.
fn pad_counter(next_number: i64, token: &str) -> String {
    let raw = token.to_ascii_lowercase();
    let width = if let Some(tail) = raw.strip_prefix("0-") {
        tail.len().max(1)
    } else if raw == "seq" {
        3
    } else {
        raw.len().max(1)
    };
    let digits = next_number.to_string();
    if digits.len() >= width {
        digits
    } else {
        format!("{}{digits}", "0".repeat(width - digits.len()))
    }
}

/// `validateSequencePattern`: the error message, or `None` when usable.
fn validate_pattern(pattern: &str) -> Option<&'static str> {
    if js_trim(pattern).is_empty() {
        return Some("Pattern is empty");
    }
    if pattern.encode_utf16().count() > MAX_PATTERN_UNITS {
        return Some("Pattern exceeds 60 characters");
    }
    if tokens().counter.find_iter(pattern).count() != 1 {
        return Some("Pattern must contain exactly one counter token, e.g. [0-999]");
    }
    None
}

/// Read and sanitise the stored config, falling back field by field.
fn load_config(conn: &Connection, spec: &SequenceSpec) -> Result<Config, CoreError> {
    let mut config = Config {
        pattern: default_sequence_pattern(spec.seq_type, &region::effective(conn).country),
        next_number: 1,
        reset_policy: spec.reset_policy.to_string(),
        last_reset_key: None,
    };

    let stored: Option<Option<String>> = conn
        .query_row(SETTINGS_READ, params![config_key(spec.seq_type)], |row| {
            row.get(0)
        })
        .optional()?;
    let Some(Some(text)) = stored else {
        return Ok(config);
    };
    if text.is_empty() {
        return Ok(config);
    }
    let Ok(Value::Object(fields)) = serde_json::from_str::<Value>(&text) else {
        return Ok(config);
    };

    if let Some(Value::String(pattern)) = fields.get("pattern") {
        if validate_pattern(pattern).is_none() {
            config.pattern = pattern.clone();
        }
    }
    if let Some(number) = fields.get("nextNumber").and_then(validate::json_integer) {
        if number >= 1 {
            config.next_number = number;
        }
    }
    if let Some(Value::String(policy)) = fields.get("resetPolicy") {
        if matches!(policy.as_str(), "never" | "yearly" | "monthly") {
            config.reset_policy = policy.clone();
        }
    }
    if let Some(Value::String(key)) = fields.get("lastResetKey") {
        config.last_reset_key = Some(key.clone());
    }

    Ok(config)
}

/// Upsert the stored JSON with the actor and timestamp of this write.
fn store_config(
    conn: &Connection,
    spec: &SequenceSpec,
    now: i64,
    actor: Option<&str>,
    config: &Config,
) -> Result<(), CoreError> {
    conn.execute(
        SETTINGS_WRITE,
        params![
            config_key(spec.seq_type),
            config.to_value().to_string(),
            now,
            actor
        ],
    )?;
    Ok(())
}

/// Period key that decides a yearly/monthly reset (`undefined` for `never`).
fn period_key(policy: &str, now: i64) -> Option<String> {
    let (year, month, _day) = localtime::local_ymd(now);
    match policy {
        "yearly" => Some(year.to_string()),
        "monthly" => Some(format!("{year}-{month:02}")),
        _ => None,
    }
}

/// Apply the reset: adopt the period on first use, restart on a new period.
fn effective(config: &Config, now: i64) -> Config {
    let Some(key) = period_key(&config.reset_policy, now) else {
        return config.clone();
    };
    match config.last_reset_key.as_deref() {
        None => {
            let mut next = config.clone();
            next.last_reset_key = Some(key);
            next
        }
        Some(previous) if previous != key => Config {
            pattern: config.pattern.clone(),
            next_number: 1,
            reset_policy: config.reset_policy.clone(),
            last_reset_key: Some(key),
        },
        Some(_) => config.clone(),
    }
}

/// Walk from `config.next_number` to a code the target table does not hold.
///
/// Returns the code, the number behind it and whether the skip cap was hit.
/// The caller decides what the cap means: `peek` previews the capped code,
/// `allocate` refuses with `sequence_exhausted`.
fn scan(
    conn: &Connection,
    spec: &SequenceSpec,
    config: &Config,
    now: i64,
) -> Result<(String, i64, bool), CoreError> {
    let mut next_number = config.next_number;
    let mut code = format_code(&config.pattern, next_number, now);
    let mut skips: i64 = 0;

    let mut probe = match &spec.target {
        Some(target) => Some(conn.prepare_cached(&target.exists_sql())?),
        None => None,
    };

    loop {
        let is_taken = match probe.as_mut() {
            Some(statement) => statement.exists([code.as_str()])?,
            None => false,
        };
        if !is_taken {
            return Ok((code, next_number, false));
        }
        if skips >= MAX_SKIPS {
            return Ok((code, next_number, true));
        }
        next_number += 1;
        skips += 1;
        code = format_code(&config.pattern, next_number, now);
    }
}

fn list(core: &Core, now: i64) -> Result<Value, CoreError> {
    let mut sequences = Vec::with_capacity(SEQUENCES.len());
    for spec in &SEQUENCES {
        let config = load_config(&core.conn, spec)?;
        let (preview, _, _) = scan(&core.conn, spec, &effective(&config, now), now)?;
        sequences.push(json!({
            "type": spec.seq_type,
            "pattern": config.pattern,
            "nextNumber": config.next_number,
            "resetPolicy": config.reset_policy,
            "preview": preview,
        }));
    }
    Ok(json!({ "ok": true, "sequences": sequences }))
}

fn peek(core: &Core, now: i64, payload: &Value) -> Result<Value, CoreError> {
    let Some(seq_type) = payload.get("type").and_then(Value::as_str) else {
        return Ok(guard::internal_error("sequences:peek: missing type"));
    };
    let Some(spec) = find_spec(seq_type) else {
        return Ok(guard::internal_error("sequences:peek: unknown type"));
    };
    let config = load_config(&core.conn, spec)?;
    let (code, _, _) = scan(&core.conn, spec, &effective(&config, now), now)?;
    Ok(json!({ "ok": true, "code": code }))
}

fn update(
    core: &Core,
    now: i64,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, CoreError> {
    let Some(seq_type) = payload.get("type").and_then(Value::as_str) else {
        return Ok(guard::internal_error("sequences:update: missing type"));
    };
    let Some(spec) = find_spec(seq_type) else {
        return Ok(guard::internal_error("sequences:update: unknown type"));
    };
    let Some(pattern) = payload.get("pattern").and_then(Value::as_str) else {
        return Ok(guard::internal_error("sequences:update: missing pattern"));
    };
    let Some(next_number) = payload.get("nextNumber").and_then(validate::json_integer) else {
        return Ok(guard::internal_error(
            "sequences:update: missing nextNumber",
        ));
    };
    let Some(reset_policy) = payload.get("resetPolicy").and_then(Value::as_str) else {
        return Ok(guard::internal_error(
            "sequences:update: missing resetPolicy",
        ));
    };

    if let Some(reason) = validate_pattern(pattern) {
        return Ok(json!({ "ok": false, "reason": reason }));
    }
    if !(1..=MAX_UPDATE_NUMBER).contains(&next_number) {
        return Ok(json!({
            "ok": false,
            "reason": "nextNumber must be a positive integer",
        }));
    }

    let before = load_config(&core.conn, spec)?;
    let after = Config {
        pattern: pattern.to_string(),
        next_number,
        reset_policy: reset_policy.to_string(),
        // A policy change restarts period tracking from now.
        last_reset_key: if before.reset_policy == reset_policy {
            before.last_reset_key.clone()
        } else {
            None
        },
    };

    store_config(&core.conn, spec, now, ctx_actor, &after)?;
    audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "sequence",
            entity_id: spec.seq_type,
            action: "update",
            before: Some(before.to_value()),
            after: Some(after.to_value()),
        },
    )?;

    Ok(json!({ "ok": true }))
}

/// Dispatch one `sequences:*` channel call.
pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let now = core.now();
    let result = match channel {
        "sequences:list" => list(core, now),
        "sequences:peek" => peek(core, now, payload),
        "sequences:update" => update(core, now, payload, ctx_actor),
        _ => return guard::internal_error("unknown sequences channel"),
    };
    result.unwrap_or_else(failure)
}

/// Map an internal failure to the generic envelope without leaking details.
fn failure(error: CoreError) -> Value {
    match error {
        CoreError::Invalid(message) => guard::internal_error(&message),
        _ => guard::internal_error("sequences: internal error"),
    }
}

/// Allocate (consume) the next code for `seq_type`.
///
/// Call inside the caller's create transaction: a rolled-back create rolls
/// the counter back too. No audit row is written here.
pub(crate) fn allocate(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    seq_type: &str,
) -> Result<String, CoreError> {
    let Some(spec) = find_spec(seq_type) else {
        return Err(CoreError::Invalid(format!(
            "unknown sequence type: {seq_type}"
        )));
    };
    let config = effective(&load_config(conn, spec)?, now);
    let (code, next_number, exhausted) = scan(conn, spec, &config, now)?;
    if exhausted {
        return Err(CoreError::Invalid(format!(
            "sequence_exhausted: {seq_type}"
        )));
    }

    let after = Config {
        pattern: config.pattern,
        next_number: next_number + 1,
        reset_policy: config.reset_policy,
        last_reset_key: config.last_reset_key,
    };
    store_config(conn, spec, now, actor, &after)?;
    Ok(code)
}
