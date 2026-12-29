//! `pos:*` channel handlers (retail POS add-on).
//!
//! Mirrors `src/main/pos/service.ts` and the POS rows of
//! `src/main/ipc/modules-dispatch.ts`. A till sale is an ordinary sales
//! invoice — created, posted and paid in the handler's one transaction — so
//! stock, the ledger, PPN and every report see it like any other sale. The
//! walk-in customer (`POS-UMUM`) is created inside that transaction too.
//!
//! Shifts are not owned: any signed-in user may sell into, read or close
//! another cashier's open shift (TypeScript behaves the same).

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use rust_decimal::Decimal;
use serde_json::{json, Value};

use crate::accounting::{self, LedgerError};
use crate::audit::{self, Entry};
use crate::commerce;
use crate::error::CoreError;
use crate::jsfmt::{self, js_trim, parse_decimal};
use crate::money::money;
use crate::sales;
use crate::stock_lots::{self, Direction, RawLot};
use crate::{bank, guard, Core};

const WALK_IN_CUSTOMER_CODE: &str = "POS-UMUM";
const CASH_DIFFERENCE_CODE: &str = "5970";
const DEFAULT_CASH_CODE: &str = "1100";
const DEFAULT_BANK_CODE: &str = "1110";

// ── Errors ──────────────────────────────────────────────────────────────

struct PosError {
    code: &'static str,
    message: String,
}

enum Failure {
    Pos(PosError),
    Sales(sales::Failure),
    Ledger(LedgerError),
    Internal(String),
}

impl From<PosError> for Failure {
    fn from(error: PosError) -> Self {
        Failure::Pos(error)
    }
}

impl From<sales::Failure> for Failure {
    fn from(error: sales::Failure) -> Self {
        Failure::Sales(error)
    }
}

impl From<LedgerError> for Failure {
    fn from(error: LedgerError) -> Self {
        Failure::Ledger(error)
    }
}

impl From<CoreError> for Failure {
    fn from(error: CoreError) -> Self {
        match error {
            CoreError::Invalid(message) => Failure::Internal(message),
            CoreError::Sqlite(inner) => Failure::Internal(sqlite_message(&inner)),
            other => Failure::Internal(other.to_string()),
        }
    }
}

impl From<rusqlite::Error> for Failure {
    fn from(error: rusqlite::Error) -> Self {
        Failure::Internal(sqlite_message(&error))
    }
}

impl From<stock_lots::StockLotError> for Failure {
    fn from(error: stock_lots::StockLotError) -> Self {
        match error.code() {
            Some(code) => Failure::Pos(PosError {
                code,
                message: error.message(),
            }),
            None => Failure::Internal(error.message()),
        }
    }
}

fn sqlite_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        other => other.to_string(),
    }
}

fn invalid(message: String) -> Failure {
    Failure::Pos(PosError {
        code: "POS_INVALID_INPUT",
        message,
    })
}

fn no_shift() -> Failure {
    Failure::Pos(PosError {
        code: "POS_NO_SHIFT",
        message: "no_open_shift".to_string(),
    })
}

fn overflow() -> Failure {
    Failure::Internal("[DecimalError] overflow".to_string())
}

fn ledger_envelope(error: &LedgerError) -> Value {
    let message = error.to_string();
    match error {
        LedgerError::PeriodClosed { .. } => {
            json!({ "ok": false, "code": "PERIOD_CLOSED", "message": message })
        }
        LedgerError::NotFound(_) | LedgerError::Inactive(_) => {
            json!({ "ok": false, "code": "ACCOUNT_INVALID", "message": message })
        }
        _ => guard::internal_error(&message),
    }
}

fn envelope(failure: Failure) -> Value {
    match failure {
        Failure::Pos(error) => {
            json!({ "ok": false, "code": error.code, "message": error.message })
        }
        Failure::Sales(sales::Failure::Plain(message)) => {
            if let Some(code) = stock_lots::code_from_message(&message) {
                json!({ "ok": false, "code": code, "message": message })
            } else {
                guard::internal_error(&message)
            }
        }
        Failure::Sales(sales::Failure::Ledger(error)) => ledger_envelope(&error),
        Failure::Ledger(error) => ledger_envelope(&error),
        Failure::Internal(message) => guard::internal_error(&message),
    }
}

// ── Decimal helpers ──────────────────────────────────────────────────────

fn parse(text: &str) -> Result<Decimal, Failure> {
    parse_decimal(text).map_err(Failure::from)
}

fn dec(value: &str, field: &str, allow_zero: bool) -> Result<Decimal, Failure> {
    let decimal = match parse_decimal(value) {
        Ok(decimal) => decimal,
        Err(_) => return Err(invalid(format!("invalid_{field}: {value}"))),
    };
    if decimal.is_sign_negative() || (!allow_zero && decimal.is_zero()) {
        return Err(invalid(format!("invalid_{field}: {value}")));
    }
    Ok(decimal)
}

fn add(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_add(right)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn sub(left: Decimal, right: Decimal) -> Result<Decimal, Failure> {
    left.checked_sub(right)
        .map(|value| jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

/// A SQLite REAL sum back to the decimal its JS `number` prints.
fn real_decimal(
    value: Option<f64>, // REAL: src/main/pos/service.ts:120
) -> Result<Decimal, Failure> {
    match value {
        None => Ok(Decimal::ZERO),
        Some(number) => parse(&jsfmt::js_number_to_string(number)),
    }
}

// ── Items ────────────────────────────────────────────────────────────────

const ITEM_SELECT: &str =
    "SELECT i.id, i.sku, i.barcode, i.name, i.uom, i.sell_price, i.item_type, \
     (SELECT SUM(CAST(s.qty AS REAL)) FROM stock_levels s WHERE s.item_id = i.id) AS on_hand \
     FROM items i WHERE i.deleted_at IS NULL AND i.is_active = 1";

struct ItemRow {
    id: String,
    sku: String,
    barcode: Option<String>,
    name: String,
    uom: String,
    sell_price: String,
    item_type: String,
    on_hand: Option<f64>, // REAL: src/main/pos/service.ts:96
}

fn read_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<ItemRow> {
    Ok(ItemRow {
        id: row.get(0)?,
        sku: row.get(1)?,
        barcode: row.get(2)?,
        name: row.get(3)?,
        uom: row.get(4)?,
        sell_price: row.get(5)?,
        item_type: row.get(6)?,
        on_hand: row.get(7)?,
    })
}

fn to_pos_item(row: &ItemRow) -> Result<Value, Failure> {
    let service = row.item_type == "service";
    let sell_price = money(&parse(&row.sell_price)?);
    let on_hand = if service {
        Value::Null
    } else {
        Value::String(money(&real_decimal(row.on_hand)?))
    };
    Ok(json!({
        "id": row.id,
        "sku": row.sku,
        "barcode": row.barcode,
        "name": row.name,
        "uom": row.uom,
        "sellPrice": sell_price,
        "itemType": if service { "service" } else { "stock" },
        "onHand": on_hand,
    }))
}

fn find_items(conn: &Connection, payload: &Value) -> Result<Value, Failure> {
    let query = js_trim(
        payload
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    if query.is_empty() {
        return Ok(json!({ "ok": true, "items": [] }));
    }
    let exact_sql =
        format!("{ITEM_SELECT} AND (i.barcode = ? OR i.sku = ? COLLATE NOCASE) LIMIT 1");
    let exact: Option<ItemRow> = conn
        .query_row(&exact_sql, params![query, query], read_item)
        .optional()?;
    if let Some(row) = exact {
        return Ok(json!({ "ok": true, "items": [to_pos_item(&row)?] }));
    }
    let mut escaped = String::with_capacity(query.len());
    for character in query.chars() {
        if matches!(character, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    let like = format!("%{escaped}%");
    let limit = payload
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(20)
        .min(50);
    let like_sql =
        format!("{ITEM_SELECT} AND (i.name LIKE ? ESCAPE '\\' OR i.sku LIKE ? ESCAPE '\\') ORDER BY i.name ASC LIMIT ?");
    let mut statement = conn.prepare(&like_sql)?;
    let rows = statement.query_map(params![like, like, limit], read_item)?;
    let mut items = Vec::new();
    for row in rows {
        items.push(to_pos_item(&row?)?);
    }
    Ok(json!({ "ok": true, "items": items }))
}

// ── Shifts ───────────────────────────────────────────────────────────────

const SHIFT_SELECT: &str = "SELECT s.id, s.number, s.cashier_user_id, s.cash_account_id, \
     a.code AS cash_code, s.opened_at, s.opening_cash, s.closed_at, s.expected_cash, \
     s.counted_cash FROM pos_shifts s JOIN chart_of_accounts a ON a.id = s.cash_account_id";

struct ShiftRow {
    id: String,
    number: String,
    cashier_user_id: Option<String>,
    cash_account_id: String,
    cash_code: String,
    opened_at: i64,
    opening_cash: String,
    closed_at: Option<i64>,
    expected_cash: Option<String>,
    counted_cash: Option<String>,
}

fn read_shift(row: &rusqlite::Row<'_>) -> rusqlite::Result<ShiftRow> {
    Ok(ShiftRow {
        id: row.get(0)?,
        number: row.get(1)?,
        cashier_user_id: row.get(2)?,
        cash_account_id: row.get(3)?,
        cash_code: row.get(4)?,
        opened_at: row.get(5)?,
        opening_cash: row.get(6)?,
        closed_at: row.get(7)?,
        expected_cash: row.get(8)?,
        counted_cash: row.get(9)?,
    })
}

struct ShiftTotals {
    count: i64,
    total: Decimal,
    cash: Decimal,
    other: Decimal,
}

fn shift_totals(conn: &Connection, shift_id: &str) -> Result<ShiftTotals, Failure> {
    let (count, total, cash, other): (i64, Option<f64>, Option<f64>, Option<f64>) = // REAL: src/main/pos/service.ts:169-170
        conn.query_row(
            "SELECT COUNT(*) AS n, SUM(CAST(total AS REAL)) AS total, \
             SUM(CAST(cash_paid AS REAL)) AS cash, SUM(CAST(other_paid AS REAL)) AS other \
             FROM pos_sales WHERE shift_id = ?",
            params![shift_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
    Ok(ShiftTotals {
        count,
        total: real_decimal(total)?,
        cash: real_decimal(cash)?,
        other: real_decimal(other)?,
    })
}

fn to_shift(conn: &Connection, row: &ShiftRow) -> Result<Value, Failure> {
    let totals = shift_totals(conn, &row.id)?;
    let expected = match &row.expected_cash {
        Some(text) => parse(text)?,
        None => add(parse(&row.opening_cash)?, totals.cash)?,
    };
    let difference = match &row.counted_cash {
        Some(text) => Value::String(money(&sub(parse(text)?, expected)?)),
        None => Value::Null,
    };
    Ok(json!({
        "id": row.id,
        "number": row.number,
        "cashierUserId": row.cashier_user_id,
        "cashAccountCode": row.cash_code,
        "openedAt": row.opened_at,
        "openingCash": money(&parse(&row.opening_cash)?),
        "closedAt": row.closed_at,
        "expectedCash": money(&expected),
        "countedCash": row.counted_cash,
        "difference": difference,
        "salesCount": totals.count,
        "salesTotal": money(&totals.total),
        "cashSales": money(&totals.cash),
        "otherSales": money(&totals.other),
    }))
}

fn open_shift_row(conn: &Connection) -> Result<Option<ShiftRow>, Failure> {
    let sql = format!("{SHIFT_SELECT} WHERE s.closed_at IS NULL ORDER BY s.opened_at DESC LIMIT 1");
    Ok(conn.query_row(&sql, [], read_shift).optional()?)
}

fn shift_by_id(conn: &Connection, id: &str) -> Result<ShiftRow, Failure> {
    let sql = format!("{SHIFT_SELECT} WHERE s.id = ?");
    conn.query_row(&sql, params![id], read_shift)
        .map_err(Failure::from)
}

fn current_shift(conn: &Connection) -> Result<Value, Failure> {
    match open_shift_row(conn)? {
        Some(row) => Ok(json!({ "ok": true, "shift": to_shift(conn, &row)? })),
        None => Ok(json!({ "ok": true, "shift": Value::Null })),
    }
}

fn list_shifts(conn: &Connection, payload: &Value) -> Result<Value, Failure> {
    let limit = payload
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(50)
        .min(500);
    let sql = format!("{SHIFT_SELECT} ORDER BY s.opened_at DESC LIMIT ?");
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map(params![limit], read_shift)?;
    let mut shifts = Vec::new();
    for row in rows {
        let row = row?;
        shifts.push(to_shift(conn, &row)?);
    }
    Ok(json!({ "ok": true, "shifts": shifts }))
}

fn open_shift(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    if open_shift_row(conn)?.is_some() {
        return Err(Failure::Pos(PosError {
            code: "POS_CONFLICT",
            message: "shift_already_open".to_string(),
        }));
    }
    let opening = dec(
        payload
            .get("openingCash")
            .and_then(Value::as_str)
            .unwrap_or_default(),
        "opening_cash",
        true,
    )?;
    let code = payload
        .get("cashAccountCode")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_CASH_CODE);
    let cash_account_id = match bank::cash_account_id_for_code(conn, now, code)? {
        Some(id) => id,
        None => return Err(invalid(format!("invalid_cash_account: {code}"))),
    };
    let id = nanoid::nanoid!();
    let count: i64 =
        conn.query_row("SELECT COUNT(*) AS n FROM pos_shifts", [], |row| row.get(0))?;
    let number = format!("SHIFT-{:05}", count + 1);
    conn.execute(
        "INSERT INTO pos_shifts (id, number, cashier_user_id, cash_account_id, opened_at, \
         opening_cash) VALUES (?, ?, ?, ?, ?, ?)",
        params![id, number, actor, cash_account_id, now, money(&opening)],
    )?;
    let shift = match open_shift_row(conn)? {
        Some(row) => to_shift(conn, &row)?,
        None => return Err(Failure::Internal("pos_shift_missing".to_string())),
    };
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "pos_shift",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(shift.clone()),
        },
    )?;
    Ok(json!({ "ok": true, "shift": shift }))
}

fn close_shift(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let row = open_shift_row(conn)?.ok_or_else(no_shift)?;
    let counted = dec(
        payload
            .get("countedCash")
            .and_then(Value::as_str)
            .unwrap_or_default(),
        "counted_cash",
        true,
    )?;
    let totals = shift_totals(conn, &row.id)?;
    let expected = add(parse(&row.opening_cash)?, totals.cash)?;
    let difference = sub(counted, expected)?;
    let notes = js_trim(
        payload
            .get("notes")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    let notes = if notes.is_empty() {
        None
    } else {
        Some(notes.to_string())
    };
    let transaction = conn.unchecked_transaction()?;
    let mut entry_id: Option<String> = None;
    if !difference.is_zero() {
        let abs = money(&difference.abs());
        let over = difference > Decimal::ZERO;
        let difference_account =
            accounting::require_system_account_in_tx(&transaction, now, CASH_DIFFERENCE_CODE)?;
        let input = commerce::BaseJournalInput {
            ref_type: "pos_shift".to_string(),
            ref_id: row.id.clone(),
            ts_utc: now,
            memo: format!(
                "{} {}",
                if over {
                    accounting::memo_text(&transaction, "Kas lebih", "Cash over")
                } else {
                    accounting::memo_text(&transaction, "Kas kurang", "Cash short")
                },
                row.number
            ),
            posted_by: actor.map(str::to_string),
            currency_code: crate::region::base_currency(conn).to_string(),
            fx_rate_locked: "1".to_string(),
            lines: vec![
                commerce::BaseGlLine {
                    account_id: row.cash_account_id.clone(),
                    side: if over {
                        commerce::GlSide::Debit
                    } else {
                        commerce::GlSide::Credit
                    },
                    base: parse(&abs)?,
                    original: None,
                },
                commerce::BaseGlLine {
                    account_id: difference_account,
                    side: if over {
                        commerce::GlSide::Credit
                    } else {
                        commerce::GlSide::Debit
                    },
                    base: parse(&abs)?,
                    original: None,
                },
            ],
        };
        entry_id = commerce::post_base_journal_in_tx(&transaction, now, actor, &input)?;
    }
    transaction.execute(
        "UPDATE pos_shifts SET closed_at = ?, expected_cash = ?, counted_cash = ?, \
         difference_entry_id = ?, notes = ? WHERE id = ? AND closed_at IS NULL",
        params![
            now,
            money(&expected),
            money(&counted),
            entry_id,
            notes,
            row.id
        ],
    )?;
    transaction.commit()?;
    let closed = to_shift(conn, &shift_by_id(conn, &row.id)?)?;
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "pos_shift",
            entity_id: &row.id,
            action: "update",
            before: None,
            after: Some(closed.clone()),
        },
    )?;
    Ok(json!({ "ok": true, "shift": closed }))
}

// ── Sell ─────────────────────────────────────────────────────────────────

struct SaleLine {
    item_id: String,
    qty: String,
    unit_price: String,
    lots: Option<Vec<RawLot>>,
}

fn walk_in_customer(
    tx: &Transaction<'_>,
    now: i64,
    actor: Option<&str>,
) -> Result<String, Failure> {
    let existing: Option<String> = tx
        .query_row(
            "SELECT id FROM customers WHERE code = ? AND deleted_at IS NULL",
            params![WALK_IN_CUSTOMER_CODE],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        return Ok(id);
    }
    // In the company's language, like the seeded accounts.
    let name = accounting::memo_text(tx, "Pelanggan Umum", "Walk-in customer");
    let payload = json!({
        "code": WALK_IN_CUSTOMER_CODE,
        "name": name,
        "defaultCurrency": crate::region::base_currency(tx),
    });
    let created = crate::masters::create_customer_in_tx(tx, now, actor, actor, &payload)
        .map_err(Failure::Internal)?;
    created
        .get("customer")
        .and_then(|customer| customer.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| Failure::Internal("customer_not_created".to_string()))
}

fn sell(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, Failure> {
    let shift = open_shift_row(conn)?.ok_or_else(no_shift)?;
    let items = payload
        .get("lines")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if items.is_empty() {
        return Err(invalid("no_lines".to_string()));
    }
    let mut lines = Vec::with_capacity(items.len());
    for item in &items {
        let item_id = item
            .get("itemId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let qty = item
            .get("qty")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let unit_price = item
            .get("unitPrice")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let lots = stock_lots::parse_inline_lots(item)?;
        dec(&qty, "qty", false)?;
        dec(&unit_price, "unit_price", true)?;
        lines.push(SaleLine {
            item_id,
            qty,
            unit_price,
            lots,
        });
    }
    let tendered = dec(
        payload
            .get("cashTendered")
            .and_then(Value::as_str)
            .unwrap_or_default(),
        "cash_tendered",
        true,
    )?;
    let other = payload.get("other").filter(|value| value.is_object());
    let other_amount = match other {
        Some(other) => dec(
            other
                .get("amount")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            "other_amount",
            false,
        )?,
        None => Decimal::ZERO,
    };
    let other_code = other
        .and_then(|value| value.get("accountCode"))
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_BANK_CODE);
    if other.is_some() && bank::cash_account_id_for_code(conn, now, other_code)?.is_none() {
        return Err(invalid(format!("invalid_cash_account: {other_code}")));
    }
    let other_method = other
        .and_then(|value| value.get("method"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tax_rate = payload
        .get("taxRate")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tax_code_id = payload
        .get("taxCodeId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let customer_id = payload
        .get("customerId")
        .and_then(Value::as_str)
        .map(str::to_string);

    let transaction = conn.unchecked_transaction()?;
    let warehouse_id = commerce::default_warehouse_id(&transaction, now)?;
    for line in &lines {
        stock_lots::resolve_line_lots(
            &transaction,
            &line.item_id,
            &warehouse_id,
            &line.qty,
            Direction::Out,
            true,
            line.lots.as_deref(),
        )?;
    }
    let customer_id = match customer_id {
        Some(id) => id,
        None => walk_in_customer(&transaction, now, actor)?,
    };
    let invoice = sales::create_invoice_in_tx(
        &transaction,
        now,
        actor,
        &json!({
            "customerId": &customer_id,
            "currencyCode": crate::region::base_currency(conn),
            "issuedAtUtc": now,
            "dueAtUtc": now,
            "lines": lines
                .iter()
                .map(|line| json!({
                    "itemId": &line.item_id,
                    "qty": &line.qty,
                    "unitPrice": &line.unit_price,
                    "taxRate": &tax_rate,
                    "taxCodeId": &tax_code_id,
                }))
                .collect::<Vec<_>>(),
        }),
    )
    .map_err(|failure| match failure {
        sales::Failure::Plain(ref message) if message.starts_with("invalid_tax_code:") => {
            Failure::Pos(PosError {
                code: "POS_INVALID_INPUT",
                message: message.clone(),
            })
        }
        other => Failure::Sales(other),
    })?;
    let invoice_id = invoice
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let invoice_line_ids = {
        let mut statement = transaction.prepare(
            "SELECT id FROM sales_invoice_lines WHERE sales_invoice_id = ? ORDER BY rowid ASC",
        )?;
        let rows = statement.query_map(params![&invoice_id], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut doc_lots: Vec<stock_lots::DocLotInput> = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        let Some(lots) = &line.lots else {
            continue;
        };
        if lots.is_empty() {
            continue;
        }
        if let Some(line_id) = invoice_line_ids.get(index) {
            doc_lots.push(stock_lots::DocLotInput {
                line_id: line_id.clone(),
                lots: lots.clone(),
            });
        }
    }
    if !doc_lots.is_empty() {
        stock_lots::store_document_lots(&transaction, "sales_invoice", &invoice_id, &doc_lots)?;
    }
    sales::post_invoice_in_tx(
        &transaction,
        now,
        actor,
        &json!({ "invoiceId": &invoice_id }),
    )?;
    let total = parse(
        invoice
            .get("total")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )?;
    if other_amount > total {
        return Err(invalid("other_exceeds_total".to_string()));
    }
    let cash_due = sub(total, other_amount)?;
    if tendered < cash_due {
        return Err(invalid("cash_short".to_string()));
    }
    let change = sub(tendered, cash_due)?;
    if other_amount > Decimal::ZERO {
        sales::record_payment_in_tx(
            &transaction,
            now,
            actor,
            &json!({
                "customerId": &customer_id,
                "invoiceId": &invoice_id,
                "amount": money(&other_amount),
                "currencyCode": crate::region::base_currency(conn),
                "method": other_method.as_str(),
                "paidAtUtc": now,
                "cashAccountCode": other_code,
            }),
        )?;
    }
    if cash_due > Decimal::ZERO {
        sales::record_payment_in_tx(
            &transaction,
            now,
            actor,
            &json!({
                "customerId": &customer_id,
                "invoiceId": &invoice_id,
                "amount": money(&cash_due),
                "currencyCode": crate::region::base_currency(conn),
                "method": "cash",
                "paidAtUtc": now,
                "cashAccountCode": shift.cash_code.as_str(),
            }),
        )?;
    }
    let sale_id = nanoid::nanoid!();
    transaction.execute(
        "INSERT INTO pos_sales (id, shift_id, invoice_id, total, cash_paid, other_paid, \
         other_method, cash_tendered, change, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            sale_id,
            shift.id,
            invoice_id,
            money(&total),
            money(&cash_due),
            money(&other_amount),
            other.map(|_| other_method.as_str()),
            money(&tendered),
            money(&change),
            now
        ],
    )?;
    let document_number = sales::get_invoice(&transaction, &invoice_id)?
        .and_then(|value| value.get("documentNumber").cloned())
        .unwrap_or(Value::Null);
    transaction.commit()?;
    Ok(json!({
        "ok": true,
        "saleId": sale_id,
        "invoiceId": invoice_id,
        "documentNumber": document_number,
        "total": money(&total),
        "cashPaid": money(&cash_due),
        "otherPaid": money(&other_amount),
        "change": money(&change),
    }))
}

fn list_shift_sales(conn: &Connection, payload: &Value) -> Result<Value, Failure> {
    let shift_id = payload
        .get("shiftId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut statement = conn.prepare(
        "SELECT p.id, p.invoice_id, i.document_number, p.total, p.cash_paid, p.other_paid, \
         p.other_method, p.change, p.created_at FROM pos_sales p \
         JOIN sales_invoices i ON i.id = p.invoice_id WHERE p.shift_id = ? \
         ORDER BY p.created_at DESC, p.rowid DESC",
    )?;
    let rows = statement.query_map(params![shift_id], |row| {
        Ok(json!({
            "id": row.get::<_, String>(0)?,
            "invoiceId": row.get::<_, String>(1)?,
            "documentNumber": row.get::<_, Option<String>>(2)?,
            "total": row.get::<_, String>(3)?,
            "cashPaid": row.get::<_, String>(4)?,
            "otherPaid": row.get::<_, String>(5)?,
            "otherMethod": row.get::<_, Option<String>>(6)?,
            "change": row.get::<_, String>(7)?,
            "createdAt": row.get::<_, i64>(8)?,
        }))
    })?;
    let mut sales = Vec::new();
    for row in rows {
        sales.push(row?);
    }
    Ok(json!({ "ok": true, "sales": sales }))
}

// ── Handler ──────────────────────────────────────────────────────────────

pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let conn = &core.conn;
    let now = core.now();
    let result: Result<Value, Failure> = match channel {
        "pos:findItems" => find_items(conn, payload),
        "pos:scannerStatus" => Ok(crate::scanner::status()),
        "pos:currentShift" => current_shift(conn),
        "pos:listShifts" => list_shifts(conn, payload),
        "pos:openShift" => open_shift(conn, now, ctx_actor, payload),
        "pos:closeShift" => close_shift(conn, now, ctx_actor, payload),
        "pos:sell" => sell(conn, now, ctx_actor, payload),
        "pos:listShiftSales" => list_shift_sales(conn, payload),
        _ => return guard::internal_error("unknown pos channel"),
    };
    match result {
        Ok(value) => value,
        Err(failure) => envelope(failure),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    const NOW: i64 = 1_700_000_000;

    fn conn() -> (Connection, String) {
        let mut conn = Connection::open_in_memory().expect("open memory db");
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        crate::db::migrate(&mut conn, &migrations).expect("apply migrations");
        conn.execute(
            "INSERT INTO currencies (code, name, symbol) VALUES ('IDR', 'Rupiah', 'Rp')",
            [],
        )
        .expect("currency");
        conn.execute(
            "INSERT INTO items (id, sku, name, uom, default_cost, sell_price, min_qty,
                is_active, item_type, created_at, updated_at)
             VALUES ('it-a', 'SKU-A', 'Apel', 'pcs', '8000', '12500', '0', 1, 'stock', ?1, ?1)",
            params![NOW],
        )
        .expect("item");
        conn.execute(
            "INSERT INTO warehouses (id, code, name, is_default)
             VALUES ('wh-main', 'MAIN', 'Main', 1)",
            [],
        )
        .expect("warehouse");
        conn.execute(
            "INSERT INTO stock_levels (item_id, warehouse_id, qty, avg_cost)
             VALUES ('it-a', 'wh-main', '10.0000', '8000.0000')",
            [],
        )
        .expect("stock level");
        let cash_account_id = bank::cash_account_id_for_code(&conn, NOW, DEFAULT_CASH_CODE)
            .expect("cash account")
            .expect("1100 is seeded on a fresh database");
        conn.execute(
            "INSERT INTO pos_shifts (id, number, cashier_user_id, cash_account_id, opened_at,
                opening_cash) VALUES ('shift-1', 'SHIFT-00001', NULL, ?, ?, '500000.0000')",
            params![cash_account_id, NOW],
        )
        .expect("shift");
        (conn, "shift-1".to_string())
    }

    #[test]
    fn a_failed_second_payment_rolls_the_whole_sale_back() {
        let (conn, shift_id) = conn();
        conn.execute_batch(
            "CREATE TRIGGER fail_cash_payment BEFORE INSERT ON payments_received
             WHEN NEW.method = 'cash'
             BEGIN SELECT RAISE(ABORT, 'cash payment boom'); END;",
        )
        .expect("trigger");

        let payload = json!({
            "lines": [{ "itemId": "it-a", "qty": "1", "unitPrice": "10000" }],
            "taxRate": "0",
            "other": { "method": "qris", "amount": "4000" },
            "cashTendered": "10000",
        });
        let error = sell(&conn, NOW, None, &payload).expect_err("the cash payment must abort");
        let failure = envelope(error);
        assert_eq!(failure.get("ok").and_then(Value::as_bool), Some(false));
        let message = failure
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            message.contains("cash payment boom"),
            "unexpected error: {message}"
        );

        for table in [
            "sales_invoices",
            "sales_invoice_lines",
            "payments_received",
            "journal_entries",
            "stock_movements",
            "pos_sales",
            "customers",
            "audit_log",
        ] {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .expect("count");
            assert_eq!(count, 0, "{table} must roll back with the failed sale");
        }
        let qty: String = conn
            .query_row(
                "SELECT qty FROM stock_levels WHERE item_id = 'it-a'",
                [],
                |row| row.get(0),
            )
            .expect("stock level");
        assert_eq!(
            qty, "10.0000",
            "the stock issue must roll back with the sale"
        );
        let totals = shift_totals(&conn, &shift_id).unwrap_or_else(|_| panic!("shift totals"));
        assert_eq!(totals.count, 0, "the shift keeps no sale");
        assert!(
            totals.total.is_zero() && totals.cash.is_zero() && totals.other.is_zero(),
            "the shift totals must stay at zero"
        );
    }
}
