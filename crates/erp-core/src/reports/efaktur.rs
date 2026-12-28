//! e-Faktur PPN Keluaran export for DJP Coretax (`src/main/reports/efaktur.ts`).
//!
//! Writes `<data>/exports/efaktur-coretax-<from>-<to>-<now_ms>.xml` (split at
//! 1000 fakturs) and audits the export as `efaktur_export`. Amounts are 2-dp
//! half-up; the check order is the TypeScript one.

use std::fs;

use rusqlite::{params, Connection};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use super::xml::{el, text};
use super::ReportError;
use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::guard;
use crate::jsfmt::{decimal_to_string, js_trim, parse_decimal, to_fixed};
use crate::localtime::local_date_string;

const VAT_RATE: i64 = 12;
const CORETAX_START: &str = "2025-01-01";
const MAX_INVOICES_PER_FILE: usize = 1000;
const ZERO_TIN: &str = "0000000000000000";
const HEAD_OFFICE: &str = "000000";
const EFAKTUR_GENERIC_CODE: &str = "000000";
const EFAKTUR_FALLBACK_UNIT: &str = "UM.0033";

struct InvoiceRow {
    id: String,
    customer_id: Option<String>,
    document_number: Option<String>,
    currency_code: String,
    doc_date: i64,
    party_name: Option<String>,
    party_address: Option<String>,
    party_email: Option<String>,
    tax_id: Option<String>,
    tax_id_type: Option<String>,
    tax_country: Option<String>,
    nitku: Option<String>,
    ppn_collector: Option<String>,
}

struct LineRow {
    qty: String,
    unit_price: String,
    tax_rate: String,
    item_id: Option<String>,
    name: Option<String>,
    uom: Option<String>,
    efaktur_opt: Option<String>,
    efaktur_code: Option<String>,
    efaktur_unit: Option<String>,
    item_type: Option<String>,
}

fn overflow() -> ReportError {
    ReportError::Internal("[DecimalError] overflow".to_string())
}

fn raw_mul(left: Decimal, right: Decimal) -> Result<Decimal, ReportError> {
    left.checked_mul(right)
        .map(|value| crate::jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn raw_div(left: Decimal, right: Decimal) -> Result<Decimal, ReportError> {
    left.checked_div(right)
        .map(|value| crate::jsfmt::round_significant(&value, 20))
        .ok_or_else(overflow)
}

fn round(amount: Decimal) -> Decimal {
    amount.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

fn money(amount: Decimal) -> String {
    to_fixed(&round(amount), 2)
}

fn pad2(value: u32) -> String {
    format!("{value:02}")
}

fn upload_deadline(faktur_date: &str) -> String {
    let mut parts = faktur_date.split('-');
    let year: i32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(1970);
    let month: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(1);
    if month == 12 {
        format!("{}-01-20", year + 1)
    } else {
        format!("{year}-{}-20", pad2(month + 1))
    }
}

/// e-Faktur indentation: one tab per nesting level.
fn tab(level: usize) -> String {
    "\t".repeat(level)
}

fn digits_only(value: &str) -> String {
    value.chars().filter(char::is_ascii_digit).collect()
}

fn to_npwp16(value: &str) -> Option<String> {
    let digits = digits_only(value);
    match digits.len() {
        16 => Some(digits),
        15 => Some(format!("0{digits}")),
        _ => None,
    }
}

fn is_plausible_nik(value: &str) -> bool {
    let digits = digits_only(value);
    if digits.len() != 16 {
        return false;
    }
    let province: i32 = digits[0..2].parse().unwrap_or(0);
    if !(11..=94).contains(&province) {
        return false;
    }
    let mut day: i32 = digits[6..8].parse().unwrap_or(0);
    if day > 40 {
        day -= 40;
    }
    let month: i32 = digits[8..10].parse().unwrap_or(0);
    if !(1..=31).contains(&day) || !(1..=12).contains(&month) {
        return false;
    }
    &digits[12..] != "0000"
}

fn unit_code_for_uom(uom: &str) -> Option<&'static str> {
    match js_trim(uom).to_lowercase().as_str() {
        "pcs" | "pc" | "piece" | "pieces" | "buah" => Some("UM.0021"),
        "unit" => Some("UM.0018"),
        "kg" | "kilogram" => Some("UM.0003"),
        "gram" | "g" | "gr" => Some("UM.0004"),
        "ton" => Some("UM.0001"),
        "liter" | "litre" | "l" | "ltr" => Some("UM.0007"),
        "kiloliter" | "kl" => Some("UM.0006"),
        "meter" | "m" | "mtr" => Some("UM.0013"),
        "cm" => Some("UM.0015"),
        "m2" => Some("UM.0012"),
        "m3" => Some("UM.0034"),
        "box" | "boks" | "dus" => Some("UM.0022"),
        "karton" | "carton" | "ctn" => Some("UM.0037"),
        "set" => Some("UM.0019"),
        "lusin" | "dozen" => Some("UM.0017"),
        "lembar" | "sheet" => Some("UM.0020"),
        "roll" => Some("UM.0039"),
        "drum" => Some("UM.0036"),
        "jam" | "hour" => Some("UM.0027"),
        "menit" | "minute" => Some("UM.0028"),
        "hari" | "day" => Some("UM.0026"),
        "minggu" | "week" => Some("UM.0025"),
        "bulan" | "month" => Some("UM.0024"),
        "tahun" | "year" => Some("UM.0023"),
        "kwh" => Some("UM.0038"),
        _ => None,
    }
}

enum BuyerResult {
    Ok {
        tin: String,
        document: String,
        country: String,
        document_number: String,
        idtku: String,
        converted: bool,
    },
    Skip {
        reason: &'static str,
        detail: Option<String>,
    },
}

fn skip(reason: &'static str, detail: Option<String>) -> BuyerResult {
    BuyerResult::Skip { reason, detail }
}

fn resolve_buyer(inv: &InvoiceRow) -> BuyerResult {
    let raw = js_trim(inv.tax_id.as_deref().unwrap_or("")).to_string();
    let id_type = match inv.tax_id_type.as_deref() {
        Some(value) => value.to_string(),
        None if !raw.is_empty() => "tin".to_string(),
        None => return skip("no_buyer_id", None),
    };
    let country = if id_type == "tin" || id_type == "nik" {
        "IDN".to_string()
    } else {
        inv.tax_country.clone().unwrap_or_else(|| "IDN".to_string())
    };
    if id_type == "tin" {
        let Some(tin) = to_npwp16(&raw) else {
            return skip("invalid_buyer_tin", Some(raw));
        };
        let idtku = inv
            .nitku
            .clone()
            .unwrap_or_else(|| format!("{tin}{HEAD_OFFICE}"));
        if !idtku.starts_with(&tin) || idtku.len() != 22 {
            return skip("invalid_buyer_nitku", Some(idtku));
        }
        return BuyerResult::Ok {
            tin,
            document: "TIN".to_string(),
            country,
            document_number: String::new(),
            idtku,
            converted: digits_only(&raw).len() == 15,
        };
    }
    if id_type == "nik" {
        if !is_plausible_nik(&raw) {
            return skip("invalid_buyer_nik", Some(raw));
        }
        return BuyerResult::Ok {
            tin: ZERO_TIN.to_string(),
            document: "National ID".to_string(),
            country,
            document_number: digits_only(&raw),
            idtku: HEAD_OFFICE.to_string(),
            converted: false,
        };
    }
    if raw.is_empty() {
        return skip("missing_buyer_document", None);
    }
    if id_type == "passport" && inv.tax_country.is_none() {
        return skip("missing_buyer_country", None);
    }
    BuyerResult::Ok {
        tin: ZERO_TIN.to_string(),
        document: if id_type == "passport" {
            "Passport".to_string()
        } else {
            "Other ID".to_string()
        },
        country,
        document_number: text(Some(&raw)),
        idtku: HEAD_OFFICE.to_string(),
        converted: false,
    }
}

struct Issue {
    invoice_id: String,
    document_number: String,
    reason: &'static str,
    detail: Option<String>,
}

fn issue_json(issue: &Issue) -> Value {
    let mut value = json!({
        "invoiceId": issue.invoice_id,
        "documentNumber": issue.document_number,
        "reason": issue.reason,
    });
    if let Some(detail) = &issue.detail {
        value["detail"] = Value::String(detail.clone());
    }
    value
}

struct ValuedLine {
    line: LineRow,
    qty: String,
    price: Decimal,
    tax_base: Decimal,
    rate: String,
}

struct BuildResult {
    files: Vec<String>,
    invoice_count: usize,
    line_count: usize,
    skipped: Vec<Issue>,
    warnings: Vec<Issue>,
}

fn load_invoices(conn: &Connection, from: i64, to: i64) -> Result<Vec<InvoiceRow>, ReportError> {
    let sql = format!(
        "SELECT d.id, d.customer_id, d.document_number, d.currency_code, {DOC_DATE_SQL} AS doc_date,
                c.name AS party_name, c.address AS party_address, c.email AS party_email,
                c.tax_id, c.tax_id_type, c.tax_country, c.nitku, c.ppn_collector
         FROM sales_invoices d LEFT JOIN customers c ON c.id = d.customer_id
         WHERE d.deleted_at IS NULL AND d.status IN ('posted', 'paid')
           AND {DOC_DATE_SQL} >= ? AND {DOC_DATE_SQL} <= ?
         ORDER BY doc_date ASC, d.id ASC",
        DOC_DATE_SQL = super::documents::DOC_DATE_SQL,
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map(params![from, to], |row| {
        Ok(InvoiceRow {
            id: row.get(0)?,
            customer_id: row.get(1)?,
            document_number: row.get(2)?,
            currency_code: row.get(3)?,
            doc_date: row.get(4)?,
            party_name: row.get(5)?,
            party_address: row.get(6)?,
            party_email: row.get(7)?,
            tax_id: row.get(8)?,
            tax_id_type: row.get(9)?,
            tax_country: row.get(10)?,
            nitku: row.get(11)?,
            ppn_collector: row.get(12)?,
        })
    })?;
    let mut invoices = Vec::new();
    for row in rows {
        invoices.push(row?);
    }
    Ok(invoices)
}

fn load_lines(conn: &Connection, invoice_id: &str) -> Result<Vec<LineRow>, ReportError> {
    let mut statement = conn.prepare(
        "SELECT l.qty, l.unit_price, l.tax_rate, l.item_id, i.name, i.uom,
                i.efaktur_opt, i.efaktur_code, i.efaktur_unit, i.item_type
         FROM sales_invoice_lines l LEFT JOIN items i ON i.id = l.item_id
         WHERE l.sales_invoice_id = ? ORDER BY l.rowid ASC",
    )?;
    let rows = statement.query_map(params![invoice_id], |row| {
        Ok(LineRow {
            qty: row.get(0)?,
            unit_price: row.get(1)?,
            tax_rate: row.get(2)?,
            item_id: row.get(3)?,
            name: row.get(4)?,
            uom: row.get(5)?,
            efaktur_opt: row.get(6)?,
            efaktur_code: row.get(7)?,
            efaktur_unit: row.get(8)?,
            item_type: row.get(9)?,
        })
    })?;
    let mut lines = Vec::new();
    for row in rows {
        lines.push(row?);
    }
    Ok(lines)
}

fn build(
    conn: &Connection,
    from: i64,
    to: i64,
    now: i64,
) -> Result<Result<BuildResult, (&'static str, String)>, ReportError> {
    let profile = crate::company::get_profile(conn);
    let npwp = profile["npwp"].as_str().unwrap_or_default();
    let seller_tin = digits_only(npwp);
    if seller_tin.len() != 16 {
        return Ok(Err((
            "EFAKTUR_NO_SELLER_NPWP",
            "company profile needs the 16-digit NPWP used for Coretax".to_string(),
        )));
    }
    let nitku = js_trim(profile["nitku"].as_str().unwrap_or_default());
    let seller_idtku = if nitku.is_empty() {
        format!("{seller_tin}{HEAD_OFFICE}")
    } else {
        format!("{seller_tin}{nitku}")
    };
    let today = local_date_string(now);

    let invoices = load_invoices(conn, from, to)?;
    let mut skipped: Vec<Issue> = Vec::new();
    let mut warnings: Vec<Issue> = Vec::new();
    let mut fallback_warned: Vec<String> = Vec::new();
    let mut converted_warned: Vec<String> = Vec::new();
    let mut blocks: Vec<String> = Vec::new();
    let mut line_count = 0usize;

    for inv in &invoices {
        let document_number = inv
            .document_number
            .clone()
            .unwrap_or_else(|| inv.id.clone());
        let faktur_date = local_date_string(inv.doc_date);
        let push_skip = |reason: &'static str, detail: Option<String>| Issue {
            invoice_id: inv.id.clone(),
            document_number: document_number.clone(),
            reason,
            detail,
        };
        if faktur_date.as_str() < CORETAX_START {
            skipped.push(push_skip("before_coretax", Some(faktur_date)));
            continue;
        }
        if inv.currency_code != "IDR" {
            skipped.push(push_skip(
                "foreign_currency",
                Some(inv.currency_code.clone()),
            ));
            continue;
        }
        let mut valued: Vec<ValuedLine> = Vec::new();
        let mut bad_qty: Option<String> = None;
        for line in load_lines(conn, &inv.id)? {
            let qty_value = parse_decimal(&line.qty)?;
            let qty = match qty_value.normalize().scale() {
                0..=2 => decimal_to_string(&qty_value),
                _ => {
                    bad_qty = Some(decimal_to_string(&qty_value));
                    break;
                }
            };
            let unit_price = parse_decimal(&line.unit_price)?;
            let tax_base = round(raw_mul(unit_price, qty_value)?);
            if tax_base <= Decimal::ZERO {
                continue;
            }
            let rate = decimal_to_string(&parse_decimal(&line.tax_rate)?);
            valued.push(ValuedLine {
                line,
                qty,
                price: round(unit_price),
                tax_base,
                rate,
            });
        }
        if let Some(qty) = bad_qty {
            skipped.push(push_skip("qty_precision", Some(qty)));
            continue;
        }
        if valued.is_empty() {
            continue;
        }
        let mut rates: Vec<String> = Vec::new();
        for value in &valued {
            if !rates.contains(&value.rate) {
                rates.push(value.rate.clone());
            }
        }
        if rates.len() != 1 {
            skipped.push(push_skip("mixed_tax_rates", Some(rates.join(", "))));
            continue;
        }
        let rate = rates[0].clone();
        if rate == "0" {
            skipped.push(push_skip("zero_rated", None));
            continue;
        }
        if rate != "11" && rate != "12" {
            skipped.push(push_skip("unsupported_tax_rate", Some(rate)));
            continue;
        }
        let buyer = match resolve_buyer(inv) {
            BuyerResult::Ok {
                tin,
                document,
                country,
                document_number: buyer_number,
                idtku,
                converted,
            } => BuyerInfo {
                tin,
                document,
                country,
                document_number: buyer_number,
                idtku,
                converted,
            },
            BuyerResult::Skip { reason, detail } => {
                skipped.push(push_skip(reason, detail));
                continue;
            }
        };
        let buyer_address = text(inv.party_address.as_deref());
        if buyer_address.is_empty() {
            skipped.push(push_skip("missing_buyer_address", None));
            continue;
        }

        let mut invoice_warnings: Vec<Issue> = Vec::new();
        let mut goods: Vec<String> = Vec::new();
        for value in &valued {
            let other_tax_base = if rate == "11" {
                round(raw_div(
                    raw_mul(value.tax_base, Decimal::from(11))?,
                    Decimal::from(12),
                )?)
            } else {
                value.tax_base
            };
            let vat = round(raw_div(
                raw_mul(other_tax_base, Decimal::from(VAT_RATE))?,
                Decimal::from(100),
            )?);
            let mut unit = value.line.efaktur_unit.clone().or_else(|| {
                unit_code_for_uom(value.line.uom.as_deref().unwrap_or("")).map(str::to_string)
            });
            if unit.is_none() {
                unit = Some(EFAKTUR_FALLBACK_UNIT.to_string());
                if let Some(item_id) = value.line.item_id.as_deref() {
                    if !fallback_warned.iter().any(|known| known == item_id) {
                        fallback_warned.push(item_id.to_string());
                        invoice_warnings.push(Issue {
                            invoice_id: inv.id.clone(),
                            document_number: document_number.clone(),
                            reason: "unit_fallback",
                            detail: Some(format!(
                                "{} ({})",
                                text(value.line.name.as_deref()),
                                value.line.uom.as_deref().unwrap_or("")
                            )),
                        });
                    }
                }
            }
            let opt = value.line.efaktur_opt.clone().unwrap_or_else(|| {
                if value.line.item_type.as_deref() == Some("service") {
                    "B".to_string()
                } else {
                    "A".to_string()
                }
            });
            let code = value
                .line
                .efaktur_code
                .clone()
                .unwrap_or_else(|| EFAKTUR_GENERIC_CODE.to_string());
            let name = text(value.line.name.as_deref());
            goods.push(
                [
                    "\t\t\t\t<GoodService>".to_string(),
                    el(&tab(5), "Opt", &opt),
                    el(&tab(5), "Code", &code),
                    el(&tab(5), "Name", &name),
                    el(&tab(5), "Unit", unit.as_deref().unwrap_or("")),
                    el(&tab(5), "Price", &money(value.price)),
                    el(&tab(5), "Qty", &value.qty),
                    el(&tab(5), "TotalDiscount", &money(Decimal::ZERO)),
                    el(&tab(5), "TaxBase", &money(value.tax_base)),
                    el(&tab(5), "OtherTaxBase", &money(other_tax_base)),
                    el(&tab(5), "VATRate", &VAT_RATE.to_string()),
                    el(&tab(5), "VAT", &money(vat)),
                    el(&tab(5), "STLGRate", "0"),
                    el(&tab(5), "STLG", &money(Decimal::ZERO)),
                    "\t\t\t\t</GoodService>".to_string(),
                ]
                .join("\n"),
            );
        }

        let trx_code = match inv.ppn_collector.as_deref() {
            Some("government") => "02",
            Some("other") => "03",
            _ => {
                if rate == "11" {
                    "04"
                } else {
                    "01"
                }
            }
        };
        blocks.push(
            [
                "\t\t<TaxInvoice>".to_string(),
                el(&tab(3), "TaxInvoiceDate", &faktur_date),
                el(&tab(3), "TaxInvoiceOpt", "Normal"),
                el(&tab(3), "TrxCode", trx_code),
                el(&tab(3), "AddInfo", ""),
                el(&tab(3), "CustomDoc", ""),
                el(&tab(3), "CustomDocMonthYear", ""),
                el(&tab(3), "RefDesc", &text(Some(&document_number))),
                el(&tab(3), "FacilityStamp", ""),
                el(&tab(3), "SellerIDTKU", &seller_idtku),
                el(&tab(3), "BuyerTin", &buyer.tin),
                el(&tab(3), "BuyerDocument", &buyer.document),
                el(&tab(3), "BuyerCountry", &buyer.country),
                el(&tab(3), "BuyerDocumentNumber", &buyer.document_number),
                el(&tab(3), "BuyerName", &text(inv.party_name.as_deref())),
                el(&tab(3), "BuyerAdress", &buyer_address),
                el(&tab(3), "BuyerEmail", &text(inv.party_email.as_deref())),
                el(&tab(3), "BuyerIDTKU", &buyer.idtku),
                "\t\t\t<ListOfGoodService>".to_string(),
                goods.join("\n"),
                "\t\t\t</ListOfGoodService>".to_string(),
                "\t\t</TaxInvoice>".to_string(),
            ]
            .join("\n"),
        );
        line_count += goods.len();
        warnings.extend(invoice_warnings);
        if buyer.converted {
            let customer_id = inv.customer_id.clone().unwrap_or_default();
            if !converted_warned.iter().any(|known| known == &customer_id) {
                converted_warned.push(customer_id);
                warnings.push(Issue {
                    invoice_id: inv.id.clone(),
                    document_number: document_number.clone(),
                    reason: "npwp_converted",
                    detail: Some(format!(
                        "{}: {}",
                        text(inv.party_name.as_deref()),
                        buyer.tin
                    )),
                });
            }
        }
        let deadline = upload_deadline(&faktur_date);
        if today > deadline {
            warnings.push(Issue {
                invoice_id: inv.id.clone(),
                document_number: document_number.clone(),
                reason: "deadline_passed",
                detail: Some(deadline),
            });
        }
    }

    let mut files = Vec::new();
    for chunk in blocks.chunks(MAX_INVOICES_PER_FILE) {
        files.push(
            [
                "<?xml version=\"1.0\" encoding=\"utf-8\"?>".to_string(),
                "<TaxInvoiceBulk xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xsi:noNamespaceSchemaLocation=\"TaxInvoice.xsd\">".to_string(),
                el(&tab(1), "TIN", &seller_tin),
                "\t<ListOfTaxInvoice>".to_string(),
                chunk.join("\n"),
                "\t</ListOfTaxInvoice>".to_string(),
                "</TaxInvoiceBulk>".to_string(),
                String::new(),
            ]
            .join("\n"),
        );
    }

    Ok(Ok(BuildResult {
        files,
        invoice_count: blocks.len(),
        line_count,
        skipped,
        warnings,
    }))
}

struct BuyerInfo {
    tin: String,
    document: String,
    country: String,
    document_number: String,
    idtku: String,
    converted: bool,
}

pub(super) fn export(core: &mut Core, payload: &Value, ctx_actor: Option<&str>) -> Value {
    // e-Faktur is an Indonesian tax channel: outside ID nothing is built,
    // read or written (design D6).
    if crate::region::effective(&core.conn).country != "ID" {
        return json!({
            "ok": false,
            "code": "EFAKTUR_NOT_AVAILABLE",
            "message": "e-Faktur export is only available for companies in Indonesia",
        });
    }
    let from = payload
        .get("from")
        .and_then(crate::validate::json_integer)
        .unwrap_or(0);
    let to = payload
        .get("to")
        .and_then(crate::validate::json_integer)
        .unwrap_or(0);
    match export_result(core, from, to, ctx_actor) {
        Ok(value) => value,
        Err(ReportError::Internal(message)) => guard::internal_error(&message),
        Err(ReportError::AccountNotFound(id)) => {
            guard::internal_error(&format!("account_not_found: {id}"))
        }
        Err(ReportError::AccountInactive(id)) => {
            guard::internal_error(&format!("account_inactive: {id}"))
        }
    }
}

fn export_result(
    core: &mut Core,
    from: i64,
    to: i64,
    ctx_actor: Option<&str>,
) -> Result<Value, ReportError> {
    let now = core.now();
    let built = match build(&core.conn, from, to, now)? {
        Err((code, message)) => {
            return Ok(json!({ "ok": false, "code": code, "message": message }));
        }
        Ok(built) => built,
    };
    if built.invoice_count == 0 && built.skipped.is_empty() {
        return Ok(json!({
            "ok": false,
            "code": "EFAKTUR_NO_INVOICES",
            "message": "no posted invoices in the selected period",
        }));
    }
    let mut paths: Vec<String> = Vec::new();
    if !built.files.is_empty() {
        let Some(dir) = core.exports_dir() else {
            return Err(ReportError::Internal(
                "the data folder is not configured".to_string(),
            ));
        };
        fs::create_dir_all(&dir).map_err(|error| ReportError::Internal(error.to_string()))?;
        let stem = format!(
            "efaktur-coretax-{}-{}-{}",
            local_date_string(from).replace('-', ""),
            local_date_string(to).replace('-', ""),
            core.now_ms()
        );
        for (index, xml) in built.files.iter().enumerate() {
            let name = if built.files.len() > 1 {
                format!("{stem}-{}.xml", index + 1)
            } else {
                format!("{stem}.xml")
            };
            let path = dir.join(name);
            fs::write(&path, xml).map_err(|error| ReportError::Internal(error.to_string()))?;
            paths.push(path.to_string_lossy().to_string());
        }
        let first_path = paths.first().cloned().unwrap_or_default();
        audit::write(
            &core.conn,
            now,
            ctx_actor,
            Entry {
                actor: None,
                entity: "efaktur_export",
                entity_id: &first_path,
                action: "create",
                before: None,
                after: Some(json!({
                    "from": from,
                    "to": to,
                    "format": "coretax-xml",
                    "invoiceCount": built.invoice_count,
                    "skippedCount": built.skipped.len(),
                    "files": paths.len(),
                })),
            },
        )
        .map_err(|error| ReportError::Internal(error.to_string()))?;
    }
    Ok(json!({
        "ok": true,
        "paths": paths,
        "invoiceCount": built.invoice_count,
        "lineCount": built.line_count,
        "skipped": built.skipped.iter().map(issue_json).collect::<Vec<_>>(),
        "warnings": built.warnings.iter().map(issue_json).collect::<Vec<_>>(),
    }))
}
