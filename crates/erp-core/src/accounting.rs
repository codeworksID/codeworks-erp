//! `accounting:*` ledger channels: chart of accounts, journal entries and the
//! period lock (TODO 7).
//!
//! Mirrors `src/main/accounting/{service,doc-ref}.ts` and
//! `src/main/ipc/accounting-handler.ts`. Money is TEXT decimal all the way
//! through; the balance invariant (Σdebit === Σcredit per currency) is checked
//! on the raw values with every addition rounded to 20 significant digits, and
//! amounts are stored at 4 dp half away from zero. Ordering is always the SQL
//! `ORDER BY` the TypeScript service uses, never a Rust sort.

use chrono::{Datelike, Duration, NaiveDate};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Transaction};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::error::CoreError;
use crate::jsfmt::{decimal_to_string, parse_decimal, round_significant, to_fixed};
use crate::{guard, localtime, snapshot, validate, Core};

/// Decimal places every stored / projected money column uses.
const MONEY_DP: u32 = 4;

/// `LIMIT ?` value that means "every row" (`db/list-limit.ts`).
const UNLIMITED_ROWS: i64 = -1;

const CLOSED_THROUGH_SETTING_KEY: &str = "accounting.closed_through_date";

const ACCOUNT_TYPES: [&str; 5] = ["asset", "liability", "equity", "revenue", "expense"];

/// `ref_type` values written by document posting / voids.
const SYSTEM_REF_TYPES: [&str; 13] = [
    "sales_invoice",
    "sales_invoice_void",
    "payment_received",
    "payment_received_void",
    "vendor_bill",
    "vendor_bill_void",
    "payment_made",
    "payment_made_void",
    "sales_credit_note",
    "sales_credit_note_void",
    "purchase_debit_note",
    "purchase_debit_note_void",
    "stock_adjustment",
];

const ACCOUNT_COLUMNS: &str =
    "id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at";

const JOURNAL_ENTRY_COLUMNS: &str =
    "id, ts_utc, memo, ref_type, ref_id, posted_by_user_id, deleted_at, created_at";

const JOURNAL_LINE_COLUMNS: &str =
    "id, journal_entry_id, account_id, debit, credit, currency_code, \
     fx_rate_locked, original_currency_code, original_amount, created_at";

/// `ref_type` (without `_void`) -> table holding `document_number`.
const DOC_TABLES: [(&str, &str); 12] = [
    ("sales_invoice", "sales_invoices"),
    ("vendor_bill", "vendor_bills"),
    ("sales_credit_note", "sales_credit_notes"),
    ("purchase_debit_note", "purchase_debit_notes"),
    ("stock_adjustment", "stock_adjustments"),
    ("stock_transfer", "stock_transfers"),
    ("delivery_order", "delivery_orders"),
    ("goods_receipt", "goods_receipts"),
    ("sales_order", "sales_orders"),
    ("sales_quote", "sales_quotes"),
    ("purchase_order", "purchase_orders"),
    ("work_order", "work_orders"),
];

/// Payments: ref_type -> (table, column naming the settled document, its type).
const PAYMENT_TABLES: [(&str, &str, &str, &str); 2] = [
    (
        "payment_received",
        "payments_received",
        "applied_to_invoice_id",
        "sales_invoice",
    ),
    (
        "payment_made",
        "payments_made",
        "applied_to_bill_id",
        "vendor_bill",
    ),
];

/// Seed chart used by `require_system_account` when a code is missing.
const SEED_CHART_ACCOUNTS: [(&str, &str, &str); 41] = [
    ("1100", "Kas", "asset"),
    ("1110", "Bank", "asset"),
    ("1200", "Piutang Usaha", "asset"),
    ("1300", "Persediaan", "asset"),
    ("1310", "Persediaan Terkirim Belum Ditagih", "asset"),
    ("1400", "PPN Masukan", "asset"),
    ("1420", "PPh 23 Dibayar Dimuka", "asset"),
    ("1250", "Piutang Karyawan", "asset"),
    ("1260", "Uang Muka Karyawan", "asset"),
    ("1500", "Perlengkapan", "asset"),
    ("1600", "Aset Tetap", "asset"),
    ("1690", "Akumulasi Penyusutan", "asset"),
    ("2100", "Hutang Usaha", "liability"),
    ("2150", "Barang Diterima Belum Ditagih", "liability"),
    ("2200", "PPN Keluaran", "liability"),
    ("2310", "Utang PPh 21", "liability"),
    ("2320", "Utang BPJS", "liability"),
    ("2330", "Utang Reimburse Karyawan", "liability"),
    ("3100", "Modal Pemilik", "equity"),
    ("4100", "Pendapatan", "revenue"),
    ("4200", "Retur & Potongan Penjualan", "revenue"),
    ("4300", "Pendapatan Lain-lain", "revenue"),
    ("5100", "Harga Pokok Penjualan", "expense"),
    ("5150", "Beban Proyek", "expense"),
    ("5160", "Biaya Tenaga Kerja Produksi Diserap", "expense"),
    ("5170", "Biaya Overhead Pabrik Diserap", "expense"),
    ("5180", "Beban Sisa Produksi", "expense"),
    ("5200", "Beban Gaji", "expense"),
    ("5210", "Beban BPJS Perusahaan", "expense"),
    ("5300", "Selisih Persediaan", "expense"),
    ("5400", "Beban Sewa", "expense"),
    ("5500", "Beban Listrik, Air & Telepon", "expense"),
    ("5600", "Beban Transportasi", "expense"),
    ("5650", "Beban Komisi Penjualan", "expense"),
    ("5700", "Beban Perlengkapan Kantor", "expense"),
    ("5800", "Beban Jasa Profesional", "expense"),
    ("5810", "Beban PPh Final", "expense"),
    ("5900", "Beban Lain-lain", "expense"),
    ("5950", "Beban Penyusutan", "expense"),
    ("5960", "Rugi Pelepasan Aset", "expense"),
    ("5970", "Selisih Kas", "expense"),
];

/// The typed refusals; Display is the TypeScript message verbatim.
#[derive(Debug)]
pub(crate) enum LedgerError {
    CodeExists(String),
    NotFound(String),
    Inactive(String),
    Unbalanced {
        currency: String,
        debit: String,
        credit: String,
    },
    SingleSided(usize),
    InvalidType(String),
    InvalidLineAmount {
        index: usize,
        value: String,
    },
    PeriodClosed {
        iso: String,
        date: String,
    },
    Immutable {
        id: String,
        ref_type: String,
    },
    Invalid(String),
    Db(CoreError),
}

impl std::fmt::Display for LedgerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LedgerError::CodeExists(code) => write!(f, "account_code_exists: {code}"),
            LedgerError::NotFound(id) => write!(f, "account_not_found: {id}"),
            LedgerError::Inactive(id) => write!(f, "account_inactive: {id}"),
            LedgerError::Unbalanced {
                currency,
                debit,
                credit,
            } => write!(
                f,
                "unbalanced_journal: {currency} debit={debit} credit={credit}"
            ),
            LedgerError::SingleSided(index) => write!(
                f,
                "line_must_be_single_sided: line {index} has both/neither debit+credit > 0"
            ),
            LedgerError::InvalidType(value) => write!(f, "invalid_account_type: {value}"),
            LedgerError::InvalidLineAmount { index, value } => write!(
                f,
                "invalid_line_amount: line {index} amount {value} must be a finite, non-negative decimal"
            ),
            LedgerError::PeriodClosed { iso, date } => write!(
                f,
                "period_closed: {iso} is on/before closed date {date}"
            ),
            LedgerError::Immutable { id, ref_type } => write!(
                f,
                "journal_entry_immutable: entry {id} was generated by {ref_type}; void the source document instead"
            ),
            LedgerError::Invalid(message) => f.write_str(message),
            LedgerError::Db(error) => f.write_str(&core_message(error)),
        }
    }
}

/// One journal line as the handler resolved it (rate already locked).
#[derive(Debug, Clone)]
pub(crate) struct LineInput {
    pub account_id: String,
    pub debit: String,
    pub credit: String,
    pub currency_code: String,
    pub fx_rate_locked: String,
    pub original_currency_code: Option<String>,
    pub original_amount: Option<String>,
}

/// A journal entry to insert / replace.
#[derive(Debug, Clone)]
pub(crate) struct JournalInput {
    pub ts_utc: i64,
    pub memo: String,
    pub ref_type: Option<String>,
    pub ref_id: Option<String>,
    pub posted_by: Option<String>,
    pub lines: Vec<LineInput>,
}

/// The wording of a journal memo the core writes itself: Indonesian for a
/// company in Indonesia, English for every other one. Stored memos keep the
/// text they were posted with.
pub(crate) fn memo_text(
    conn: &Connection,
    indonesian: &'static str,
    english: &'static str,
) -> &'static str {
    if crate::region::effective(conn).country == "ID" {
        indonesian
    } else {
        english
    }
}

/// Which `ORDER BY` the caller's read uses (`rowid` for edits, `id` for reads).
#[derive(Debug, Clone, Copy)]
pub(crate) enum LineOrder {
    Rowid,
    Id,
}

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

fn db(error: rusqlite::Error) -> LedgerError {
    LedgerError::Db(CoreError::Sqlite(error))
}

fn field_str<'a>(payload: &'a Value, key: &str) -> &'a str {
    payload.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn optional_str(payload: &Value, key: &str) -> Option<String> {
    payload.get(key).and_then(Value::as_str).map(str::to_string)
}

fn is_account_type(value: &str) -> bool {
    ACCOUNT_TYPES.contains(&value)
}

fn is_system_ref_type(value: &str) -> bool {
    SYSTEM_REF_TYPES.contains(&value)
}

/// `{ ok:false, code, message }`, the accounting error envelope.
fn accounting_envelope(code: &str, message: String) -> Value {
    json!({ "ok": false, "code": code, "message": message })
}

/// Map one `LedgerError` to the wire envelope (`toAccountingError`).
fn to_accounting_error(error: LedgerError) -> Value {
    let message = error.to_string();
    match error {
        LedgerError::CodeExists(_) => {
            accounting_envelope("ACCOUNTING_ACCOUNT_CODE_EXISTS", message)
        }
        LedgerError::NotFound(_) => accounting_envelope("ACCOUNTING_ACCOUNT_NOT_FOUND", message),
        LedgerError::Inactive(_) => accounting_envelope("ACCOUNTING_ACCOUNT_INACTIVE", message),
        LedgerError::Unbalanced { .. } => {
            accounting_envelope("ACCOUNTING_UNBALANCED_JOURNAL", message)
        }
        LedgerError::PeriodClosed { .. } => {
            accounting_envelope("ACCOUNTING_PERIOD_CLOSED", message)
        }
        LedgerError::Immutable { .. } => accounting_envelope("ACCOUNTING_ENTRY_IMMUTABLE", message),
        LedgerError::InvalidLineAmount { .. } => {
            accounting_envelope("ACCOUNTING_INVALID_INPUT", message)
        }
        LedgerError::SingleSided(_) => {
            accounting_envelope("ACCOUNTING_LINE_MUST_BE_SINGLE_SIDED", message)
        }
        LedgerError::InvalidType(_) => {
            accounting_envelope("ACCOUNTING_INVALID_ACCOUNT_TYPE", message)
        }
        LedgerError::Invalid(_) => accounting_envelope("ACCOUNTING_INVALID_INPUT", message),
        LedgerError::Db(CoreError::Sqlite(_)) => {
            accounting_envelope("ACCOUNTING_INVALID_INPUT", message)
        }
        LedgerError::Db(_) => guard::internal_error(&message),
    }
}

fn ledger_result(result: Result<Value, LedgerError>) -> Value {
    match result {
        Ok(value) => value,
        Err(error) => to_accounting_error(error),
    }
}

// ── Row shapes ────────────────────────────────────────────────────────────

struct AccountRow {
    id: String,
    code: String,
    name: String,
    type_: String,
    parent_id: Option<String>,
    is_active: i64,
    created_at: i64,
    updated_at: i64,
}

struct JournalEntryRow {
    id: String,
    ts_utc: i64,
    memo: String,
    ref_type: Option<String>,
    ref_id: Option<String>,
    posted_by_user_id: Option<String>,
    deleted_at: Option<i64>,
    created_at: i64,
}

struct JournalLineRow {
    id: String,
    journal_entry_id: String,
    account_id: String,
    debit: String,
    credit: String,
    currency_code: String,
    fx_rate_locked: String,
    original_currency_code: Option<String>,
    original_amount: Option<String>,
    created_at: i64,
}

fn read_account_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AccountRow> {
    Ok(AccountRow {
        id: row.get(0)?,
        code: row.get(1)?,
        name: row.get(2)?,
        type_: row.get(3)?,
        parent_id: row.get(4)?,
        is_active: row.get(5)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

fn read_entry_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<JournalEntryRow> {
    Ok(JournalEntryRow {
        id: row.get(0)?,
        ts_utc: row.get(1)?,
        memo: row.get(2)?,
        ref_type: row.get(3)?,
        ref_id: row.get(4)?,
        posted_by_user_id: row.get(5)?,
        deleted_at: row.get(6)?,
        created_at: row.get(7)?,
    })
}

fn read_line_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<JournalLineRow> {
    Ok(JournalLineRow {
        id: row.get(0)?,
        journal_entry_id: row.get(1)?,
        account_id: row.get(2)?,
        debit: row.get(3)?,
        credit: row.get(4)?,
        currency_code: row.get(5)?,
        fx_rate_locked: row.get(6)?,
        original_currency_code: row.get(7)?,
        original_amount: row.get(8)?,
        created_at: row.get(9)?,
    })
}

fn to_account_shape(row: &AccountRow) -> Value {
    let type_ = if is_account_type(&row.type_) {
        row.type_.as_str()
    } else {
        "asset"
    };
    json!({
        "id": row.id,
        "code": row.code,
        "name": row.name,
        "type": type_,
        "parentId": row.parent_id,
        "isActive": row.is_active == 1,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    })
}

fn to_line_shape(row: &JournalLineRow) -> Value {
    json!({
        "id": row.id,
        "journalEntryId": row.journal_entry_id,
        "accountId": row.account_id,
        "debit": row.debit,
        "credit": row.credit,
        "currencyCode": row.currency_code,
        "fxRateLocked": row.fx_rate_locked,
        "originalCurrencyCode": row.original_currency_code,
        "originalAmount": row.original_amount,
        "createdAt": row.created_at,
    })
}

/// The audit projection of one line (`auditLine`).
fn audit_line(line: &JournalLineRow) -> Value {
    json!({
        "accountId": line.account_id,
        "debit": line.debit,
        "credit": line.credit,
        "currencyCode": line.currency_code,
        "fxRateLocked": line.fx_rate_locked,
    })
}

fn read_lines(
    conn: &Connection,
    entry_id: &str,
    order: LineOrder,
) -> rusqlite::Result<Vec<JournalLineRow>> {
    let order_by = match order {
        LineOrder::Rowid => "rowid ASC",
        LineOrder::Id => "id ASC",
    };
    let sql = format!(
        "SELECT {JOURNAL_LINE_COLUMNS} FROM journal_entry_lines WHERE journal_entry_id = ? ORDER BY {order_by}"
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map(params![entry_id], read_line_row)?;
    rows.collect()
}

// ── Document resolver (`doc-ref.ts`) ─────────────────────────────────────

fn table_exists(conn: &Connection, table: &str) -> rusqlite::Result<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            params![table],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// `(linkType, linkId, documentNumber)` resolved from a `ref_type` / `ref_id`.
type DocumentLink = (Option<String>, Option<String>, Option<String>);

/// Resolve one `ref_type` / `ref_id` pair into its document link.
pub(crate) fn resolve_document_link(
    conn: &Connection,
    ref_type: Option<&str>,
    ref_id: Option<&str>,
) -> Result<DocumentLink, CoreError> {
    let Some(ref_type) = ref_type else {
        return Ok((None, None, None));
    };
    let Some(ref_id) = ref_id else {
        return Ok((None, None, None));
    };
    let base = ref_type.strip_suffix("_void").unwrap_or(ref_type);

    if let Some((_, table)) = DOC_TABLES.iter().find(|(kind, _)| *kind == base) {
        if table_exists(conn, table)? {
            let document_number: Option<String> = conn
                .query_row(
                    &format!("SELECT document_number FROM {table} WHERE id = ?"),
                    params![ref_id],
                    |row| row.get(0),
                )
                .optional()?
                .flatten();
            return Ok((
                Some(base.to_string()),
                Some(ref_id.to_string()),
                document_number,
            ));
        }
    }
    if let Some((_, table, column, doc)) =
        PAYMENT_TABLES.iter().find(|(kind, _, _, _)| *kind == base)
    {
        if table_exists(conn, table)? {
            let doc_table = DOC_TABLES
                .iter()
                .find(|(kind, _)| kind == doc)
                .map(|(_, name)| *name)
                .unwrap_or_default();
            let row: Option<(Option<String>, Option<String>)> = conn
                .query_row(
                    &format!(
                        "SELECT p.{column} AS doc_id, d.document_number \
                         FROM {table} p LEFT JOIN {doc_table} d ON d.id = p.{column} \
                         WHERE p.id = ?"
                    ),
                    params![ref_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            let (doc_id, document_number) = row.unwrap_or((None, None));
            return Ok((
                doc_id.as_ref().map(|_| doc.to_string()),
                doc_id,
                document_number,
            ));
        }
    }
    Ok((None, None, None))
}

/// One journal entry in the wire shape, lines ordered by `order`.
fn entry_json(
    conn: &Connection,
    row: &JournalEntryRow,
    order: LineOrder,
) -> Result<Value, CoreError> {
    let lines = read_lines(conn, &row.id, order)?;
    let (link_type, link_id, document_number) =
        resolve_document_link(conn, row.ref_type.as_deref(), row.ref_id.as_deref())?;
    let lines: Vec<Value> = lines.iter().map(to_line_shape).collect();
    Ok(json!({
        "id": row.id,
        "tsUtc": row.ts_utc,
        "memo": row.memo,
        "refType": row.ref_type,
        "refId": row.ref_id,
        "linkType": link_type,
        "linkId": link_id,
        "documentNumber": document_number,
        "postedByUserId": row.posted_by_user_id,
        "createdAt": row.created_at,
        "lines": lines,
    }))
}

/// Read one entry (live only) in the wire shape.
pub(crate) fn journal_entry_json(
    conn: &Connection,
    id: &str,
    order: LineOrder,
) -> Result<Option<Value>, CoreError> {
    let row = conn
        .query_row(
            &format!("SELECT {JOURNAL_ENTRY_COLUMNS} FROM journal_entries WHERE id = ?"),
            params![id],
            read_entry_row,
        )
        .optional()?;
    match row {
        None => Ok(None),
        Some(row) if row.deleted_at.is_some() => Ok(None),
        Some(row) => Ok(Some(entry_json(conn, &row, order)?)),
    }
}

// ── Period lock ──────────────────────────────────────────────────────────

/// `^\d{4}-\d{2}-\d{2}$` decomposed into `(year, month, day)`. Months outside
/// 1..=12 are kept verbatim; `closePeriod` accepts and stores them.
fn parse_date(date: &str) -> Option<(i32, i32, i32)> {
    let bytes = date.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    if !bytes
        .iter()
        .enumerate()
        .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
    {
        return None;
    }
    let year = date[..4].parse().ok()?;
    let month = date[5..7].parse().ok()?;
    let day = date[8..].parse().ok()?;
    Some((year, month, day))
}

/// Normalise `(year, month)` the way JavaScript's `Date` calendar does.
fn normalized_month(year: i32, month: i32) -> (i32, u32) {
    let zero_based = month - 1;
    let years = zero_based.div_euclid(12);
    let month = zero_based.rem_euclid(12) + 1;
    (year + years, month as u32)
}

/// Exclusive cutoff: local midnight of the day after `date`.
fn closed_cutoff_utc(date: &str) -> Option<i64> {
    let (year, month, day) = parse_date(date)?;
    let (year, month) = normalized_month(year, month);
    let first = NaiveDate::from_ymd_opt(year, month, 1)?;
    let midnight = first + Duration::days(i64::from(day));
    localtime::local_midnight(midnight.year(), midnight.month(), midnight.day())
}

/// Current closed-through date ('YYYY-MM-DD') or `None`.
fn closed_through_date(conn: &Connection) -> Result<Option<String>, CoreError> {
    let value: Option<Option<String>> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?",
            params![CLOSED_THROUGH_SETTING_KEY],
            |row| row.get(0),
        )
        .optional()?;
    let value = value.flatten();
    match value {
        Some(text) if parse_date(&text).is_some() => Ok(Some(text)),
        _ => Ok(None),
    }
}

/// Throws `PeriodClosed` when `ts` falls in the closed period.
pub(crate) fn assert_period_open(conn: &Connection, ts: i64) -> Result<(), LedgerError> {
    let closed = closed_through_date(conn).map_err(LedgerError::Db)?;
    let Some(closed) = closed else {
        return Ok(());
    };
    let Some(cutoff) = closed_cutoff_utc(&closed) else {
        return Err(LedgerError::Invalid(format!("invalid_date: {closed}")));
    };
    if ts < cutoff {
        let iso = snapshot::iso_millis(ts.saturating_mul(1000));
        return Err(LedgerError::PeriodClosed { iso, date: closed });
    }
    Ok(())
}

/// Validate `closedThroughDate` in UTC calendar terms, as `closePeriod` does.
fn valid_closed_through(date: &str) -> bool {
    let Some((year, month, day)) = parse_date(date) else {
        return false;
    };
    let (year, month) = normalized_month(year, month);
    if day < 1 {
        return false;
    }
    NaiveDate::from_ymd_opt(year, month, day as u32).is_some()
}

// ── FX rates (`fx/rates.ts:37-148`) ─────────────────────────────────────

struct RateRow {
    rate: String,
    as_of_utc: i64,
}

fn newest_rate_row(
    conn: &Connection,
    base: &str,
    quote_currency: &str,
    ts: i64,
) -> Result<Option<RateRow>, CoreError> {
    let row = conn
        .query_row(
            "SELECT rate, as_of_utc FROM fx_rates WHERE base_currency = ? AND quote_currency = ? AND as_of_utc <= ?
             ORDER BY as_of_utc DESC LIMIT 1",
            params![base, quote_currency, localtime::day_end(ts)],
            |row| {
                Ok(RateRow {
                    rate: row.get(0)?,
                    as_of_utc: row.get(1)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// The rate to lock on a document in `currency`: direct row, else inverse.
pub(crate) fn locked_rate(
    conn: &Connection,
    currency: &str,
    explicit: Option<&str>,
    ts: i64,
) -> Result<String, LedgerError> {
    let base = crate::region::base_currency(conn);
    if currency == base {
        if let Some(provided) = explicit {
            let rate = parse_decimal(provided)
                .map_err(|_| LedgerError::Invalid(decimal_error(provided)))?;
            if rate != Decimal::ONE {
                return Err(LedgerError::Invalid(
                    "invalid_fx_rate: base-currency documents must use rate 1".to_string(),
                ));
            }
        }
        return Ok("1".to_string());
    }
    if let Some(provided) = explicit {
        let rate =
            parse_decimal(provided).map_err(|_| LedgerError::Invalid(decimal_error(provided)))?;
        if rate <= Decimal::ZERO {
            return Err(LedgerError::Invalid(format!("invalid_fx_rate: {provided}")));
        }
        return Ok(decimal_to_string(&rate));
    }

    let lookup = |error: CoreError| LedgerError::Db(error);
    let direct = newest_rate_row(conn, currency, &base, ts).map_err(lookup)?;
    let inverse = newest_rate_row(conn, &base, currency, ts).map_err(lookup)?;
    if let Some(direct) = &direct {
        if inverse
            .as_ref()
            .is_none_or(|inverse| direct.as_of_utc >= inverse.as_of_utc)
        {
            let rate = parse_decimal(&direct.rate)
                .map_err(|_| LedgerError::Invalid(decimal_error(&direct.rate)))?;
            return Ok(decimal_to_string(&rate));
        }
    }
    if let Some(inverse) = &inverse {
        let rate = parse_decimal(&inverse.rate)
            .map_err(|_| LedgerError::Invalid(decimal_error(&inverse.rate)))?;
        if rate > Decimal::ZERO {
            let reciprocal = Decimal::ONE
                .checked_div(rate)
                .ok_or_else(|| LedgerError::Invalid("[DecimalError] overflow".to_string()))?;
            let rounded = round_significant(&reciprocal, 20)
                .round_dp_with_strategy(10, RoundingStrategy::MidpointAwayFromZero);
            return Ok(decimal_to_string(&rounded));
        }
    }
    Err(LedgerError::Invalid(format!(
        "fx_rate_missing: no {currency}->{base} rate; pass fxRateLocked"
    )))
}

/// Base-currency value of one line side. `base` is the company's base
/// currency: read it once per report, never once per line.
pub(crate) fn line_to_base(
    base: &str,
    amount: &Decimal,
    currency: &str,
    fx_rate_locked: &str,
) -> Result<Decimal, CoreError> {
    if currency == base {
        return Ok(*amount);
    }
    let rate_text = if fx_rate_locked.is_empty() {
        "1"
    } else {
        fx_rate_locked
    };
    let rate = parse_decimal(rate_text)?;
    amount
        .checked_mul(rate)
        .ok_or_else(|| CoreError::Invalid("[DecimalError] overflow".to_string()))
}

// ── System accounts ─────────────────────────────────────────────────────

/// Resolve a system account by code, seeding it when missing, on `conn`.
///
/// The seed INSERT runs on `conn`, so when `conn` is a [`Transaction`] the
/// seed rolls back with the document that triggered it.
fn seed_system_account(conn: &Connection, now: i64, code: &str) -> Result<String, LedgerError> {
    let mut row: Option<(String, i64)> = conn
        .query_row(
            "SELECT id, is_active FROM chart_of_accounts WHERE code = ?",
            params![code],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(db)?;
    if row.is_none() {
        let Some(seed) = SEED_CHART_ACCOUNTS
            .iter()
            .find(|(seed, _, _)| *seed == code)
        else {
            return Err(LedgerError::NotFound(format!("code {code}")));
        };
        let id = nanoid::nanoid!();
        conn.execute(
            "INSERT OR IGNORE INTO chart_of_accounts
             (id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, NULL, 1, NULL, ?, ?)",
            params![id, seed.0, seed.1, seed.2, now, now],
        )
        .map_err(db)?;
        row = conn
            .query_row(
                "SELECT id, is_active FROM chart_of_accounts WHERE code = ?",
                params![code],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(db)?;
    }
    match row {
        Some((id, 1)) => Ok(id),
        Some((id, _)) => Err(LedgerError::Inactive(id)),
        None => Err(LedgerError::Invalid(
            "account_not_found: system".to_string(),
        )),
    }
}

/// `seedChartOfAccounts`: the starter chart, on every start. Accounts added
/// in a later version appear by code; renamed ones are left alone.
pub(crate) fn seed_chart_of_accounts(conn: &Connection, now: i64) -> rusqlite::Result<usize> {
    let mut statement = conn.prepare(
        "INSERT OR IGNORE INTO chart_of_accounts
         (id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 1, NULL, ?, ?)",
    )?;
    let mut inserted = 0;
    for (code, name, account_type) in SEED_CHART_ACCOUNTS {
        inserted += statement.execute(params![
            nanoid::nanoid!(),
            code,
            name,
            account_type,
            now,
            now
        ])?;
    }
    Ok(inserted)
}

/// Resolve a system account by code, seeding it when missing.
pub(crate) fn require_system_account(
    conn: &Connection,
    now: i64,
    code: &str,
) -> Result<String, LedgerError> {
    seed_system_account(conn, now, code)
}

/// True when a code belongs to the starter chart (design D5: an account is
/// valid when it is in `chart_of_accounts` or in the seed chart).
pub(crate) fn seed_chart_has_code(code: &str) -> bool {
    SEED_CHART_ACCOUNTS.iter().any(|(seed, _, _)| *seed == code)
}

/// Account type of a starter-chart code.
pub(crate) fn seed_chart_type(code: &str) -> Option<&'static str> {
    SEED_CHART_ACCOUNTS
        .iter()
        .find(|(seed, _, _)| *seed == code)
        .map(|(_, _, type_)| *type_)
}

/// Transaction-aware variant: a missing system account is seeded inside `tx`,
/// so a document rollback also removes the seed.
pub(crate) fn require_system_account_in_tx(
    tx: &Transaction<'_>,
    now: i64,
    code: &str,
) -> Result<String, LedgerError> {
    seed_system_account(tx, now, code)
}

// ── Chart of accounts CRUD ───────────────────────────────────────────────

fn read_account(conn: &Connection, id: &str) -> Result<Option<AccountRow>, rusqlite::Error> {
    conn.query_row(
        &format!("SELECT {ACCOUNT_COLUMNS} FROM chart_of_accounts WHERE id = ?"),
        params![id],
        read_account_row,
    )
    .optional()
}

fn create_account(
    conn: &Connection,
    now: i64,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, LedgerError> {
    let code = field_str(payload, "code").to_string();
    let name = field_str(payload, "name").to_string();
    let type_ = field_str(payload, "type").to_string();
    if !is_account_type(&type_) {
        return Err(LedgerError::InvalidType(type_));
    }
    let id = nanoid::nanoid!();
    let parent_id = optional_str(payload, "parentId");
    let inserted = conn.execute(
        "INSERT INTO chart_of_accounts
         (id, code, name, type, parent_id, is_active, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)",
        params![id, code, name, type_, parent_id, now, now],
    );
    if let Err(error) = inserted {
        let message = sqlite_message(&error);
        if message.contains("UNIQUE constraint failed")
            && message.contains("chart_of_accounts.code")
        {
            return Err(LedgerError::CodeExists(code));
        }
        return Err(db(error));
    }
    let row = read_account(conn, &id).map_err(db)?;
    let Some(row) = row else {
        return Err(LedgerError::Invalid("account row unreadable".to_string()));
    };
    let shape = to_account_shape(&row);
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "account",
            entity_id: &id,
            action: "create",
            before: None,
            after: Some(shape.clone()),
        },
    )
    .map_err(LedgerError::Db)?;
    Ok(json!({ "ok": true, "account": shape }))
}

fn update_account(
    conn: &Connection,
    now: i64,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, LedgerError> {
    if let Some(type_) = payload.get("type").and_then(Value::as_str) {
        if !is_account_type(type_) {
            return Err(LedgerError::InvalidType(type_.to_string()));
        }
    }
    let id = field_str(payload, "id").to_string();
    let before = read_account(conn, &id).map_err(db)?;
    let Some(before) = before else {
        return Err(LedgerError::NotFound(id));
    };
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| before.name.clone());
    let type_ = payload
        .get("type")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| before.type_.clone());
    let parent_id = match payload.get("parentId") {
        None => before.parent_id.clone(),
        Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => before.parent_id.clone(),
    };
    conn.execute(
        "UPDATE chart_of_accounts SET name = ?, type = ?, parent_id = ?, updated_at = ? WHERE id = ?",
        params![name, type_, parent_id, now, id],
    )
    .map_err(db)?;
    let after = read_account(conn, &id).map_err(db)?;
    let Some(after) = after else {
        return Err(LedgerError::Invalid("account row unreadable".to_string()));
    };
    let before_shape = to_account_shape(&before);
    let after_shape = to_account_shape(&after);
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "account",
            entity_id: &id,
            action: "update",
            before: Some(before_shape),
            after: Some(after_shape.clone()),
        },
    )
    .map_err(LedgerError::Db)?;
    Ok(json!({ "ok": true, "account": after_shape }))
}

fn deactivate_account(
    conn: &Connection,
    now: i64,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, LedgerError> {
    let id = field_str(payload, "id").to_string();
    let before = read_account(conn, &id).map_err(db)?;
    let Some(before) = before else {
        return Err(LedgerError::NotFound(id));
    };
    if before.is_active == 0 {
        return Ok(json!({ "ok": true }));
    }
    conn.execute(
        "UPDATE chart_of_accounts SET is_active = 0, updated_at = ? WHERE id = ?",
        params![now, id],
    )
    .map_err(db)?;
    let after = read_account(conn, &id).map_err(db)?;
    let Some(after) = after else {
        return Err(LedgerError::Invalid("account row unreadable".to_string()));
    };
    let before_shape = to_account_shape(&before);
    let after_shape = to_account_shape(&after);
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: None,
            entity: "account",
            entity_id: &id,
            action: "update",
            before: Some(before_shape),
            after: Some(after_shape),
        },
    )
    .map_err(LedgerError::Db)?;
    Ok(json!({ "ok": true }))
}

fn list_accounts(conn: &Connection, payload: &Value) -> Result<Value, LedgerError> {
    let limit = payload
        .get("limit")
        .and_then(validate::json_integer)
        .unwrap_or(UNLIMITED_ROWS);
    let offset = payload
        .get("offset")
        .and_then(validate::json_integer)
        .unwrap_or(0);
    let include_inactive = payload
        .get("includeInactive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let where_clause = if include_inactive {
        ""
    } else {
        "WHERE is_active = 1"
    };
    let sql = format!(
        "SELECT {ACCOUNT_COLUMNS} FROM chart_of_accounts {where_clause} ORDER BY code ASC LIMIT ? OFFSET ?"
    );
    let accounts = (|| -> rusqlite::Result<Vec<Value>> {
        let mut statement = conn.prepare(&sql)?;
        let rows = statement.query_map(params![limit, offset], read_account_row)?;
        let mut accounts = Vec::new();
        for row in rows {
            accounts.push(to_account_shape(&row?));
        }
        Ok(accounts)
    })()
    .map_err(db)?;
    Ok(json!({ "ok": true, "accounts": accounts }))
}

// ── Journal validation / insert ─────────────────────────────────────────

/// Parse one line side the way `validateJournalLines` does.
fn parse_side(index: usize, value: &str) -> Result<Decimal, LedgerError> {
    if value.starts_with('-') {
        return Err(LedgerError::InvalidLineAmount {
            index,
            value: value.to_string(),
        });
    }
    let parsed = parse_decimal(value).map_err(|_| LedgerError::InvalidLineAmount {
        index,
        value: value.to_string(),
    })?;
    if !parsed.is_sign_positive() && !parsed.is_zero() {
        return Err(LedgerError::InvalidLineAmount {
            index,
            value: value.to_string(),
        });
    }
    Ok(parsed)
}

fn plus20(left: Decimal, right: Decimal) -> Decimal {
    round_significant(&left.saturating_add(right), 20)
}

fn validate_journal_lines(lines: &[LineInput]) -> Result<(), LedgerError> {
    if lines.len() < 2 {
        return Err(LedgerError::SingleSided(0));
    }
    for (index, line) in lines.iter().enumerate() {
        let debit = parse_side(index, &line.debit)?;
        let credit = parse_side(index, &line.credit)?;
        if debit.gt(&Decimal::ZERO) == credit.gt(&Decimal::ZERO) {
            return Err(LedgerError::SingleSided(index));
        }
    }
    // Per-currency totals, first-appearance order, rounded at every addition.
    let mut currency_order: Vec<String> = Vec::new();
    let mut totals: Vec<(Decimal, Decimal)> = Vec::new();
    for line in lines {
        let index = match currency_order.iter().position(|c| c == &line.currency_code) {
            Some(index) => index,
            None => {
                currency_order.push(line.currency_code.clone());
                totals.push((Decimal::ZERO, Decimal::ZERO));
                currency_order.len() - 1
            }
        };
        let debit = parse_side(index, &line.debit)?;
        let credit = parse_side(index, &line.credit)?;
        let bucket = &mut totals[index];
        bucket.0 = plus20(bucket.0, debit);
        bucket.1 = plus20(bucket.1, credit);
    }
    for (index, currency) in currency_order.iter().enumerate() {
        let (debit, credit) = totals[index];
        if debit != credit {
            return Err(LedgerError::Unbalanced {
                currency: currency.clone(),
                debit: to_fixed(&debit, MONEY_DP),
                credit: to_fixed(&credit, MONEY_DP),
            });
        }
    }
    Ok(())
}

fn validate_accounts_and_currencies(
    conn: &Connection,
    lines: &[LineInput],
) -> Result<(), LedgerError> {
    let mut seen: Vec<&str> = Vec::new();
    for line in lines {
        if !seen.iter().any(|id| *id == line.account_id) {
            seen.push(&line.account_id);
        }
    }
    for account_id in seen {
        let row: Option<(i64,)> = conn
            .query_row(
                "SELECT is_active FROM chart_of_accounts WHERE id = ?",
                params![account_id],
                |row| Ok((row.get(0)?,)),
            )
            .optional()
            .map_err(db)?;
        match row {
            None => return Err(LedgerError::NotFound(account_id.to_string())),
            Some((1,)) => {}
            Some(_) => return Err(LedgerError::Inactive(account_id.to_string())),
        }
    }
    let known = (|| -> rusqlite::Result<Vec<String>> {
        let mut statement = conn.prepare("SELECT code FROM currencies")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect()
    })()
    .map_err(db)?;
    for line in lines {
        if !known.iter().any(|code| code == &line.currency_code) {
            return Err(LedgerError::Invalid(format!(
                "unknown_currency: {}",
                line.currency_code
            )));
        }
    }
    Ok(())
}

fn insert_journal_lines(
    conn: &Connection,
    entry_id: &str,
    lines: &[LineInput],
    now: i64,
) -> Result<(), CoreError> {
    let mut statement = conn.prepare(
        "INSERT INTO journal_entry_lines
         (id, journal_entry_id, account_id, debit, credit, currency_code, fx_rate_locked,
          original_currency_code, original_amount, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )?;
    for line in lines {
        let debit = parse_decimal(&line.debit)?;
        let credit = parse_decimal(&line.credit)?;
        statement.execute(params![
            nanoid::nanoid!(),
            entry_id,
            line.account_id,
            to_fixed(&debit, MONEY_DP),
            to_fixed(&credit, MONEY_DP),
            line.currency_code,
            line.fx_rate_locked,
            line.original_currency_code,
            line.original_amount,
            now,
        ])?;
    }
    Ok(())
}

fn read_live_entry(conn: &Connection, id: &str) -> Result<Option<JournalEntryRow>, CoreError> {
    Ok(conn
        .query_row(
            &format!(
                "SELECT {JOURNAL_ENTRY_COLUMNS} FROM journal_entries WHERE id = ? AND deleted_at IS NULL"
            ),
            params![id],
            read_entry_row,
        )
        .optional()?)
}

/// Insert one balanced entry, its lines and its audit row in the caller's
/// transaction. The validate → accounts/currencies → period-lock order and
/// messages match `post_journal_entry`.
pub(crate) fn insert_journal_entry_in_tx(
    tx: &Transaction,
    now: i64,
    actor: Option<&str>,
    input: &JournalInput,
) -> Result<String, LedgerError> {
    validate_journal_lines(&input.lines)?;
    validate_accounts_and_currencies(tx, &input.lines)?;
    assert_period_open(tx, input.ts_utc)?;

    let entry_id = nanoid::nanoid!();
    let posted_by = input.posted_by.as_deref().or(actor);
    tx.execute(
        "INSERT INTO journal_entries
         (id, ts_utc, memo, ref_type, ref_id, posted_by_user_id, deleted_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
        params![
            entry_id,
            input.ts_utc,
            input.memo,
            input.ref_type,
            input.ref_id,
            posted_by,
            now
        ],
    )
    .map_err(db)?;
    insert_journal_lines(tx, &entry_id, &input.lines, now).map_err(LedgerError::Db)?;

    let row = tx
        .query_row(
            &format!("SELECT {JOURNAL_ENTRY_COLUMNS} FROM journal_entries WHERE id = ?"),
            params![entry_id],
            read_entry_row,
        )
        .map_err(db)?;
    let lines = read_lines(tx, &entry_id, LineOrder::Rowid).map_err(db)?;
    let audit_lines: Vec<Value> = lines.iter().map(audit_line).collect();
    audit::write(
        tx,
        now,
        actor,
        Entry {
            actor: posted_by,
            entity: "journal_entry",
            entity_id: &entry_id,
            action: "create",
            before: None,
            after: Some(json!({
                "id": row.id,
                "tsUtc": row.ts_utc,
                "memo": row.memo,
                "refType": row.ref_type,
                "refId": row.ref_id,
                "lines": audit_lines,
            })),
        },
    )
    .map_err(LedgerError::Db)?;
    Ok(entry_id)
}

/// Post a balanced entry in its own transaction.
pub(crate) fn post_journal_entry(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    input: &JournalInput,
) -> Result<String, LedgerError> {
    let transaction = conn.unchecked_transaction().map_err(db)?;
    let entry_id = insert_journal_entry_in_tx(&transaction, now, actor, input)?;
    transaction.commit().map_err(db)?;
    Ok(entry_id)
}

fn update_journal_entry(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
    lines: Vec<LineInput>,
) -> Result<Value, LedgerError> {
    let id = field_str(payload, "id").to_string();
    let existing = read_live_entry(conn, &id).map_err(LedgerError::Db)?;
    let Some(existing) = existing else {
        return Err(LedgerError::Invalid(format!(
            "journal_entry_not_found: {id}"
        )));
    };
    if let Some(ref_type) = existing.ref_type.as_deref() {
        if is_system_ref_type(ref_type) {
            return Err(LedgerError::Immutable {
                id: id.clone(),
                ref_type: ref_type.to_string(),
            });
        }
    }
    let input = JournalInput {
        ts_utc: payload
            .get("tsUtc")
            .and_then(validate::json_integer)
            .unwrap_or(existing.ts_utc),
        memo: field_str(payload, "memo").to_string(),
        ref_type: None,
        ref_id: None,
        posted_by: None,
        lines,
    };
    validate_journal_lines(&input.lines)?;
    validate_accounts_and_currencies(conn, &input.lines)?;
    assert_period_open(conn, existing.ts_utc)?;
    if payload.get("tsUtc").is_some() {
        assert_period_open(conn, input.ts_utc)?;
    }

    let before_lines = read_lines(conn, &id, LineOrder::Rowid).map_err(db)?;
    let transaction = conn.unchecked_transaction().map_err(db)?;
    transaction
        .execute(
            "UPDATE journal_entries
             SET memo = ?, ts_utc = COALESCE(?, ts_utc)
             WHERE id = ? AND deleted_at IS NULL",
            params![
                input.memo,
                payload.get("tsUtc").is_some().then_some(input.ts_utc),
                id
            ],
        )
        .map_err(db)?;
    transaction
        .execute(
            "DELETE FROM journal_entry_lines WHERE journal_entry_id = ?",
            params![id],
        )
        .map_err(db)?;
    insert_journal_lines(&transaction, &id, &input.lines, now).map_err(LedgerError::Db)?;
    transaction.commit().map_err(db)?;

    let header = conn
        .query_row(
            &format!("SELECT {JOURNAL_ENTRY_COLUMNS} FROM journal_entries WHERE id = ?"),
            params![id],
            read_entry_row,
        )
        .map_err(db)?;
    let after_lines = read_lines(conn, &id, LineOrder::Rowid).map_err(db)?;
    let before_audit: Vec<Value> = before_lines.iter().map(audit_line).collect();
    let after_audit: Vec<Value> = after_lines.iter().map(audit_line).collect();
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor,
            entity: "journal_entry",
            entity_id: &id,
            action: "update",
            before: Some(json!({
                "id": existing.id,
                "tsUtc": existing.ts_utc,
                "memo": existing.memo,
                "lines": before_audit,
            })),
            after: Some(json!({
                "id": header.id,
                "tsUtc": header.ts_utc,
                "memo": header.memo,
                "lines": after_audit,
            })),
        },
    )
    .map_err(LedgerError::Db)?;

    let entry = entry_json(conn, &header, LineOrder::Rowid).map_err(LedgerError::Db)?;
    Ok(json!({ "ok": true, "entry": entry }))
}

fn list_journal_entries(conn: &Connection, payload: &Value) -> Result<Value, LedgerError> {
    let limit = payload
        .get("limit")
        .and_then(validate::json_integer)
        .unwrap_or(UNLIMITED_ROWS);
    let offset = payload
        .get("offset")
        .and_then(validate::json_integer)
        .unwrap_or(0);
    let mut source = "journal_entries WHERE deleted_at IS NULL".to_string();
    let mut binds: Vec<SqlValue> = Vec::new();
    if let Some(account_id) = optional_str(payload, "accountId") {
        source.push_str(
            " AND id IN (SELECT journal_entry_id FROM journal_entry_lines WHERE account_id = ?)",
        );
        binds.push(SqlValue::Text(account_id));
    }
    let rows = (|| -> Result<Vec<JournalEntryRow>, CoreError> {
        let Some(window) = localtime::day_window(conn, &source, &binds, limit, offset)? else {
            return Ok(Vec::new());
        };
        binds.push(SqlValue::Integer(window.from));
        binds.push(SqlValue::Integer(window.to));
        let mut statement = conn.prepare(&format!(
            "SELECT {JOURNAL_ENTRY_COLUMNS}, rowid FROM {source} AND ts_utc >= ? AND ts_utc <= ?"
        ))?;
        let rows = statement
            .query_map(params_from_iter(&binds), |row| {
                let entry = read_entry_row(row)?;
                Ok((entry.ts_utc, row.get(8)?, entry))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(localtime::newest_day_first(rows, window.skip, limit))
    })()
    .map_err(LedgerError::Db)?;
    let mut encoded = Vec::new();
    for row in rows {
        encoded.push(entry_json(conn, &row, LineOrder::Id).map_err(LedgerError::Db)?);
    }
    Ok(json!({ "ok": true, "entries": encoded }))
}

fn list_journal_entries_for_document(
    conn: &Connection,
    payload: &Value,
) -> Result<Value, LedgerError> {
    let document = payload.get("document").and_then(Value::as_object);
    let doc_type = document
        .and_then(|fields| fields.get("docType"))
        .and_then(Value::as_str)
        .unwrap_or("sales_invoice");
    let doc_id = document
        .and_then(|fields| fields.get("docId"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let payment_sql = if doc_type == "sales_invoice" {
        "SELECT id FROM payments_received WHERE applied_to_invoice_id = ?"
    } else {
        "SELECT id FROM payments_made WHERE applied_to_bill_id = ?"
    };
    let mut ref_ids = vec![doc_id.to_string()];
    let payments = (|| -> rusqlite::Result<Vec<String>> {
        let mut statement = conn.prepare(payment_sql)?;
        let rows = statement.query_map(params![doc_id], |row| row.get::<_, String>(0))?;
        rows.collect()
    })()
    .map_err(db)?;
    ref_ids.extend(payments);
    let placeholders = vec!["?"; ref_ids.len()].join(", ");
    let sql = format!(
        "SELECT {JOURNAL_ENTRY_COLUMNS}, rowid FROM journal_entries
         WHERE deleted_at IS NULL AND ref_id IN ({placeholders})"
    );
    let rows = (|| -> rusqlite::Result<Vec<JournalEntryRow>> {
        let mut statement = conn.prepare(&sql)?;
        let rows = statement
            .query_map(params_from_iter(&ref_ids), |row| {
                let entry = read_entry_row(row)?;
                Ok((entry.ts_utc, row.get(8)?, entry))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(localtime::oldest_day_first(rows))
    })()
    .map_err(db)?;
    let mut encoded = Vec::new();
    for row in rows {
        let (_, link_id, _) =
            resolve_document_link(conn, row.ref_type.as_deref(), row.ref_id.as_deref())
                .map_err(LedgerError::Db)?;
        if link_id.as_deref() == Some(doc_id) {
            encoded.push(entry_json(conn, &row, LineOrder::Id).map_err(LedgerError::Db)?);
        }
    }
    Ok(json!({ "ok": true, "entries": encoded }))
}

fn get_journal_entry(conn: &Connection, payload: &Value) -> Result<Value, LedgerError> {
    let id = field_str(payload, "id");
    let entry = journal_entry_json(conn, id, LineOrder::Id).map_err(LedgerError::Db)?;
    Ok(json!({ "ok": true, "entry": entry }))
}

// ── Period channels ─────────────────────────────────────────────────────

fn close_period(
    conn: &Connection,
    now: i64,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, LedgerError> {
    let through_date = optional_str(payload, "closedThroughDate");
    if let Some(date) = &through_date {
        if !valid_closed_through(date) {
            return Err(LedgerError::Invalid(format!("invalid_date: {date}")));
        }
    }
    let before = closed_through_date(conn).map_err(LedgerError::Db)?;
    conn.execute(
        "INSERT INTO settings (key, value, updated_at, updated_by_user_id) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at,
           updated_by_user_id = excluded.updated_by_user_id",
        params![CLOSED_THROUGH_SETTING_KEY, through_date, now, ctx_actor],
    )
    .map_err(db)?;
    audit::write(
        conn,
        now,
        ctx_actor,
        Entry {
            actor: ctx_actor,
            entity: "accounting_period",
            entity_id: CLOSED_THROUGH_SETTING_KEY,
            action: "update",
            before: Some(json!({ "closedThroughDate": before })),
            after: Some(json!({ "closedThroughDate": through_date })),
        },
    )
    .map_err(LedgerError::Db)?;
    Ok(json!({ "ok": true, "closedThroughDate": through_date }))
}

fn get_closed_period(conn: &Connection) -> Result<Value, LedgerError> {
    let closed = closed_through_date(conn).map_err(LedgerError::Db)?;
    Ok(json!({ "ok": true, "closedThroughDate": closed }))
}

// ── Handler ─────────────────────────────────────────────────────────────

/// Dispatch one `accounting:*` ledger channel.
pub(crate) fn handle(
    core: &mut Core,
    channel: &str,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Value {
    let conn = &core.conn;
    let now = core.now();
    let result = match channel {
        "accounting:listAccounts" => list_accounts(conn, payload),
        "accounting:createAccount" => create_account(conn, now, payload, ctx_actor),
        "accounting:updateAccount" => update_account(conn, now, payload, ctx_actor),
        "accounting:deactivateAccount" => deactivate_account(conn, now, payload, ctx_actor),
        "accounting:postJournalEntry" => post_channel(conn, now, payload, ctx_actor),
        "accounting:updateJournalEntry" => update_channel(conn, now, payload, ctx_actor),
        "accounting:listJournalEntries" => {
            if payload.get("document").is_some() {
                list_journal_entries_for_document(conn, payload)
            } else {
                list_journal_entries(conn, payload)
            }
        }
        "accounting:getJournalEntry" => get_journal_entry(conn, payload),
        "accounting:closePeriod" => close_period(conn, now, payload, ctx_actor),
        "accounting:getClosedPeriod" => get_closed_period(conn),
        _ => return guard::internal_error("unknown accounting channel"),
    };
    ledger_result(result)
}

fn post_channel(
    conn: &Connection,
    now: i64,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, LedgerError> {
    if let Some(ref_type) = payload.get("refType").and_then(Value::as_str) {
        if is_system_ref_type(ref_type) {
            return Ok(json!({
                "ok": false,
                "code": "ACCOUNTING_SYSTEM_REF_TYPE",
                "message": format!(
                    "system_ref_type: '{ref_type}' entries are generated by documents and cannot be posted manually"
                ),
            }));
        }
    }
    let ts_utc = payload
        .get("tsUtc")
        .and_then(validate::json_integer)
        .unwrap_or(now);
    let lines = resolve_lines(conn, payload, ts_utc)?;
    let input = JournalInput {
        ts_utc,
        memo: field_str(payload, "memo").to_string(),
        ref_type: optional_str(payload, "refType"),
        ref_id: optional_str(payload, "refId"),
        posted_by: None,
        lines,
    };
    let entry_id = post_journal_entry(conn, now, ctx_actor, &input)?;
    let entry = journal_entry_json(conn, &entry_id, LineOrder::Rowid).map_err(LedgerError::Db)?;
    Ok(json!({ "ok": true, "entry": entry }))
}

fn update_channel(
    conn: &Connection,
    now: i64,
    payload: &Value,
    ctx_actor: Option<&str>,
) -> Result<Value, LedgerError> {
    // The edit resolves rates at the new date, or NOW when none is supplied,
    // before the entry itself is even looked up.
    let ts_utc = payload
        .get("tsUtc")
        .and_then(validate::json_integer)
        .unwrap_or(now);
    let lines = resolve_lines(conn, payload, ts_utc)?;
    update_journal_entry(conn, now, ctx_actor, payload, lines)
}

/// `manualLine` for every payload line, in order.
fn resolve_lines(
    conn: &Connection,
    payload: &Value,
    ts_utc: i64,
) -> Result<Vec<LineInput>, LedgerError> {
    let lines = payload
        .get("lines")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut resolved = Vec::with_capacity(lines.len());
    for line in &lines {
        let account_id = field_str(line, "accountId").to_string();
        let debit = field_str(line, "debit").to_string();
        let credit = field_str(line, "credit").to_string();
        let currency_code = field_str(line, "currencyCode").to_string();
        let fx_rate_locked = if currency_code == crate::region::base_currency(conn) {
            "1".to_string()
        } else {
            let explicit = optional_str(line, "fxRateLocked");
            locked_rate(conn, &currency_code, explicit.as_deref(), ts_utc)?
        };
        resolved.push(LineInput {
            account_id,
            debit,
            credit,
            currency_code,
            fx_rate_locked,
            original_currency_code: optional_str(line, "originalCurrencyCode"),
            original_amount: optional_str(line, "originalAmount"),
        });
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::{insert_journal_entry_in_tx, JournalInput, LedgerError, LineInput};
    use crate::dispatch::{ArgonParams, Core, CoreConfig};

    const NOW: i64 = 1_800_000_000;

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

    fn line(account_id: &str, debit: &str, credit: &str) -> LineInput {
        LineInput {
            account_id: account_id.to_string(),
            debit: debit.to_string(),
            credit: credit.to_string(),
            currency_code: "IDR".to_string(),
            fx_rate_locked: "1".to_string(),
            original_currency_code: None,
            original_amount: None,
        }
    }

    #[test]
    fn a_failed_journal_insert_rolls_back_the_caller_row() {
        let core = open_core();
        core.conn
            .execute(
                "INSERT INTO chart_of_accounts (id, code, name, type, is_active) \
                 VALUES (?, ?, ?, ?, ?)",
                rusqlite::params!["acc-live", "9100", "Live", "asset", 1],
            )
            .expect("insert live account");
        core.conn
            .execute(
                "INSERT INTO chart_of_accounts (id, code, name, type, is_active) \
                 VALUES (?, ?, ?, ?, ?)",
                rusqlite::params!["acc-off", "9101", "Off", "asset", 0],
            )
            .expect("insert inactive account");

        let tx = core.conn.unchecked_transaction().expect("begin");
        tx.execute(
            "INSERT INTO fixed_assets (id, code, name, acquired_at, cost, salvage_value,
               useful_life_months, asset_account_id, accumulated_account_id, expense_account_id,
               status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
            rusqlite::params![
                "asset-1",
                "FA-0001",
                "Test asset",
                NOW,
                "1000.0000",
                "0.0000",
                12,
                "acc-live",
                "acc-live",
                "acc-live",
                NOW,
                NOW
            ],
        )
        .expect("insert asset inside transaction");
        let input = JournalInput {
            ts_utc: NOW,
            memo: "rollback probe".to_string(),
            ref_type: Some("fixed_asset".to_string()),
            ref_id: Some("asset-1".to_string()),
            posted_by: None,
            lines: vec![
                line("acc-live", "1000.0000", "0"),
                line("acc-off", "0", "1000.0000"),
            ],
        };
        let result = insert_journal_entry_in_tx(&tx, NOW, None, &input);
        assert!(matches!(result, Err(LedgerError::Inactive(ref id)) if id.as_str() == "acc-off"));
        drop(tx);

        let remaining: i64 = core
            .conn
            .query_row(
                "SELECT COUNT(*) FROM fixed_assets WHERE id = 'asset-1'",
                [],
                |row| row.get(0),
            )
            .expect("count assets");
        assert_eq!(remaining, 0);
    }
}
