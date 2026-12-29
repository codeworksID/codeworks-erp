//! `fx:*` channels: manual exchange rates and the base-currency quote.
//!
//! Mirrors `src/main/fx/{rates,handler}.ts`. A rate row says "how many
//! `quote_currency` per 1 `base_currency`", so a document in a foreign
//! currency locks the newest `(currency -> IDR)` row, or the inverse of a
//! newer `(IDR -> currency)` row. Rates are TEXT and every read parses
//! through `jsfmt::parse_decimal`; no binary float is involved.

use rusqlite::{params, Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::error::CoreError;
use crate::guard;
use crate::jsfmt::{
    decimal_to_string, js_number_to_string, js_trim, parse_decimal, round_significant,
};
use crate::{localtime, validate, Core};

/// The decimal error decimal.js throws for a value it cannot parse.
fn decimal_error(raw: &str) -> String {
    format!("[DecimalError] Invalid argument: {raw}")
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

fn field_str<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// A `fx:setRate` refusal: the reason code and its verbatim message.
fn refused(reason: &str, message: &str) -> Value {
    json!({ "ok": false, "reason": reason, "message": message })
}

/// One `fx_rates` row picked by the newest-first lookup.
struct RateRow {
    rate: String,
    as_of_utc: i64,
    source: Option<String>,
}

fn newest_row(
    conn: &Connection,
    base: &str,
    quote_currency: &str,
    ts: i64,
) -> rusqlite::Result<Option<RateRow>> {
    conn.query_row(
        "SELECT rate, as_of_utc, source FROM fx_rates WHERE base_currency = ? AND quote_currency = ? AND as_of_utc <= ?
         ORDER BY as_of_utc DESC LIMIT 1",
        params![base, quote_currency, localtime::day_end(ts)],
        |row| {
            Ok(RateRow {
                rate: row.get(0)?,
                as_of_utc: row.get(1)?,
                source: row.get(2)?,
            })
        },
    )
    .optional()
}

/// The rate a document in `currency` would lock at `now`, or `None`. A rate
/// counts for the whole local day it was set on (`accounting::locked_rate`).
///
/// A direct row wins a tie and hides an older inverse row; a newer
/// non-positive inverse row hides an older direct row. Only the chosen row
/// is parsed.
pub(crate) fn rate_to_base(
    conn: &Connection,
    currency: &str,
    now: i64,
) -> Result<Option<(String, i64, Option<String>)>, String> {
    let base = crate::region::base_currency(conn);
    let direct = newest_row(conn, currency, &base, now).map_err(|error| sqlite_message(&error))?;
    let inverse = newest_row(conn, &base, currency, now).map_err(|error| sqlite_message(&error))?;

    if let Some(direct) = &direct {
        if inverse
            .as_ref()
            .is_none_or(|inverse| direct.as_of_utc >= inverse.as_of_utc)
        {
            let rate = parse_decimal(&direct.rate).map_err(|_| decimal_error(&direct.rate))?;
            return Ok(Some((
                decimal_to_string(&rate),
                direct.as_of_utc,
                direct.source.clone(),
            )));
        }
    }

    if let Some(inverse) = &inverse {
        let rate = parse_decimal(&inverse.rate).map_err(|_| decimal_error(&inverse.rate))?;
        if rate > Decimal::ZERO {
            let reciprocal = Decimal::ONE
                .checked_div(rate)
                .ok_or_else(|| "[DecimalError] overflow".to_string())?;
            let rounded = round_significant(&reciprocal, 20)
                .round_dp_with_strategy(10, RoundingStrategy::MidpointAwayFromZero);
            return Ok(Some((
                decimal_to_string(&rounded),
                inverse.as_of_utc,
                inverse.source.clone(),
            )));
        }
    }

    Ok(None)
}

fn list_rates(core: &Core, payload: &Value) -> Value {
    let limit = payload
        .get("limit")
        .and_then(validate::json_integer)
        .unwrap_or(100);
    let rows = (|| -> rusqlite::Result<Vec<Value>> {
        let mut statement = core.conn.prepare(
            "SELECT id, base_currency, quote_currency, rate, as_of_utc, source FROM fx_rates ORDER BY as_of_utc DESC, id ASC LIMIT ?",
        )?;
        let rates = statement.query_map(params![limit], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "baseCurrency": row.get::<_, String>(1)?,
                "quoteCurrency": row.get::<_, String>(2)?,
                "rate": row.get::<_, String>(3)?,
                "asOfUtc": row.get::<_, i64>(4)?,
                "source": row.get::<_, Option<String>>(5)?,
            }))
        })?;
        rates.collect()
    })();

    match rows {
        Ok(rates) => json!({ "ok": true, "rates": rates }),
        Err(error) => guard::internal_error(&sqlite_message(&error)),
    }
}

fn quote(core: &Core, payload: &Value) -> Value {
    let currency = js_trim(field_str(payload, "currency")).to_uppercase();
    let base = crate::region::base_currency(&core.conn);
    if currency == base {
        return json!({
            "ok": true,
            "currency": currency,
            "baseCurrency": base,
            "rate": "1",
            "asOfUtc": 0,
            "source": "base",
        });
    }

    match rate_to_base(&core.conn, &currency, core.now()) {
        Ok(Some((rate, as_of_utc, source))) => json!({
            "ok": true,
            "currency": currency,
            "baseCurrency": base,
            "rate": rate,
            "asOfUtc": as_of_utc,
            "source": source,
        }),
        Ok(None) => json!({
            "ok": true,
            "currency": currency,
            "baseCurrency": base,
            "rate": Value::Null,
            "asOfUtc": Value::Null,
            "source": Value::Null,
        }),
        Err(message) => guard::internal_error(&message),
    }
}

/// Local midnight of a validated `YYYY-MM-DD` date.
///
/// `None` for an impossible date, and for years 0000-0099: JavaScript's
/// `new Date(y, ...)` maps those to 1900-1999, which the service rejects.
fn local_date_midnight(text: &str) -> Option<i64> {
    let mut parts = text.split('-');
    let year: i32 = parts.next()?.parse().ok()?;
    let month: u32 = parts.next()?.parse().ok()?;
    let day: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || year < 100 {
        return None;
    }
    localtime::local_midnight(year, month, day)
}

fn currency_count(conn: &Connection, base: &str, quote_currency: &str) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT COUNT(*) FROM currencies WHERE code IN (?, ?)",
        params![base, quote_currency],
        |row| row.get(0),
    )
}

fn set_rate(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    let base = field_str(payload, "base").to_uppercase();
    let quote_currency = field_str(payload, "quote").to_uppercase();
    if base == quote_currency {
        return refused("SAME_CURRENCY", "base and quote must differ");
    }

    let raw_rate = field_str(payload, "rate");
    let Ok(rate) = parse_decimal(js_trim(raw_rate)) else {
        return refused("INVALID_RATE", &format!("invalid rate: {raw_rate}"));
    };
    if rate <= Decimal::ZERO {
        return refused("INVALID_RATE", "rate must be a positive decimal");
    }

    let now = core.now();
    let as_of_utc = match payload.get("date").and_then(Value::as_str) {
        Some(date) => match local_date_midnight(date) {
            Some(midnight) => midnight,
            None => return refused("INVALID_DATE", &format!("invalid date: {date}")),
        },
        None => now,
    };

    match currency_count(&core.conn, &base, &quote_currency) {
        Ok(2) => {}
        Ok(_) => {
            return refused(
                "UNKNOWN_CURRENCY",
                &format!("unknown currency: {base}/{quote_currency}"),
            )
        }
        Err(error) => return guard::internal_error(&sqlite_message(&error)),
    }

    let stored = decimal_to_string(&rate);
    let written = core.conn.execute(
        "INSERT INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source)
         VALUES (?, ?, ?, ?, ?, 'manual')
         ON CONFLICT(base_currency, quote_currency, as_of_utc)
         DO UPDATE SET rate = excluded.rate, source = 'manual'",
        params![nanoid::nanoid!(), base, quote_currency, stored, as_of_utc],
    );
    if let Err(error) = written {
        return guard::internal_error(&sqlite_message(&error));
    }

    let id: String = match core.conn.query_row(
        "SELECT id FROM fx_rates WHERE base_currency = ? AND quote_currency = ? AND as_of_utc = ?",
        params![base, quote_currency, as_of_utc],
        |row| row.get(0),
    ) {
        Ok(id) => id,
        Err(error) => return guard::internal_error(&sqlite_message(&error)),
    };

    let row = json!({
        "id": id,
        "baseCurrency": base,
        "quoteCurrency": quote_currency,
        "rate": stored,
        "asOfUtc": as_of_utc,
        "source": "manual",
    });
    let written = audit::write(
        &core.conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "fx_rates",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(row.clone()),
        },
    );
    if let Err(error) = written {
        return guard::internal_error(&core_message(&error));
    }

    json!({ "ok": true, "rate": row })
}

const NOT_CONFIGURED: &str = "fx_provider_not_configured: no FX rate provider is configured";
const UNREACHABLE: &str = "fx_provider_unreachable: could not reach the rate provider";
const BAD_RESPONSE: &str = "fx_provider_bad_response: the rate provider sent an unexpected answer";

/// UTC-midnight unix seconds of a strict `YYYY-MM-DD` date.
///
/// `None` for anything that is not exactly that shape and for a day the
/// calendar does not have (`2027-02-30`), plus years 0000-0099 (JS
/// `Date.UTC` maps those to 1900-1999, as `TS utcMidnightSeconds` refuses).
fn utc_date_midnight(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    for (index, byte) in bytes.iter().enumerate() {
        if index != 4 && index != 7 && !byte.is_ascii_digit() {
            return None;
        }
    }
    let year: i32 = text[0..4].parse().ok()?;
    let month: u32 = text[5..7].parse().ok()?;
    let day: u32 = text[8..10].parse().ok()?;
    if year < 100 {
        return None;
    }
    let date = chrono::NaiveDate::from_ymd_opt(year, month, day)?;
    Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp())
}

/// `fx:refresh` (design D10): one GET through the host, fully validated
/// before anything is written. The host answers `Err("not_configured")`
///  when no shell client is installed; any other transport error is
/// `fx_provider_unreachable`.
fn refresh(core: &mut Core, ctx_actor: Option<&str>) -> Value {
    let base = crate::region::base_currency(&core.conn);
    let url = format!("https://api.frankfurter.dev/v1/latest?base={base}");
    let response = match core.host.http_get(&url) {
        Ok(response) => response,
        Err(error) if error == "not_configured" => return guard::internal_error(NOT_CONFIGURED),
        Err(_) => return guard::internal_error(UNREACHABLE),
    };

    // 1-2. Status before the body is parsed: 404/422 name a bad base.
    if response.status == 404 || response.status == 422 {
        return guard::internal_error(&format!("fx_base_unsupported: {base}"));
    }
    if response.status != 200 {
        return guard::internal_error(BAD_RESPONSE);
    }

    // 3-5. Shape, every rate value (active or not) and the date.
    let Ok(parsed) = serde_json::from_str::<Value>(&response.body) else {
        return guard::internal_error(BAD_RESPONSE);
    };
    let Some(rates) = parsed.get("rates").and_then(Value::as_object) else {
        return guard::internal_error(BAD_RESPONSE);
    };
    for value in rates.values() {
        if !value
            .as_f64()
            .is_some_and(|rate| rate.is_finite() && rate > 0.0)
        {
            return guard::internal_error(BAD_RESPONSE);
        }
    }
    let Some(as_of_utc) = parsed
        .get("date")
        .and_then(Value::as_str)
        .and_then(utc_date_midnight)
    else {
        return guard::internal_error(BAD_RESPONSE);
    };
    if parsed.get("base").and_then(Value::as_str) != Some(base.as_str()) {
        return guard::internal_error(BAD_RESPONSE);
    }

    // 6. Active non-base currencies, in code order, present in `rates`.
    let active = (|| -> rusqlite::Result<Vec<String>> {
        let mut statement = core.conn.prepare(
            "SELECT code FROM currencies WHERE is_active = 1 AND code <> ? ORDER BY code",
        )?;
        let codes = statement.query_map(params![base], |row| row.get::<_, String>(0))?;
        codes.collect()
    })();
    let codes = match active {
        Ok(codes) => codes,
        Err(error) => return guard::internal_error(&sqlite_message(&error)),
    };
    let wanted: Vec<(&String, f64)> = codes
        .iter()
        .filter_map(|code| {
            rates
                .get(code)
                .and_then(Value::as_f64)
                .map(|rate| (code, rate))
        })
        .collect();
    if wanted.is_empty() {
        return guard::internal_error(&format!("fx_base_unsupported: {base}"));
    }

    let mut rows_written: i64 = 0;
    for (code, rate) in wanted {
        let stored = js_number_to_string(rate);
        match core.conn.execute(
            "INSERT OR IGNORE INTO fx_rates (id, base_currency, quote_currency, rate, as_of_utc, source)
             VALUES (?, ?, ?, ?, ?, 'frankfurter')",
            params![nanoid::nanoid!(), base, code, stored, as_of_utc],
        ) {
            Ok(changed) => rows_written += changed as i64,
            Err(error) => return guard::internal_error(&sqlite_message(&error)),
        }
    }

    let written = audit::write(
        &core.conn,
        core.now(),
        ctx_actor,
        Entry {
            actor: None,
            entity: "fx_rates",
            entity_id: "refresh",
            action: "update",
            before: None,
            after: Some(json!({ "rowsWritten": rows_written, "source": "frankfurter" })),
        },
    );
    if let Err(error) = written {
        return guard::internal_error(&core_message(&error));
    }

    json!({ "ok": true, "rowsWritten": rows_written, "source": "frankfurter" })
}

/// Dispatch one `fx:*` channel; the payload is validated and the gate has
/// already enforced the role.
pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    match channel {
        "fx:listRates" => list_rates(core, payload),
        "fx:quote" => quote(core, payload),
        "fx:setRate" => set_rate(core, payload, ctx_actor),
        "fx:refresh" => refresh(core, ctx_actor),
        _ => guard::internal_error("unknown fx channel"),
    }
}
