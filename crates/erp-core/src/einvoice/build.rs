//! E-invoice document model (plan e-invoicing, D1, D5 and D6). Mirrors
//! `src/main/einvoice/build.ts`: same lookups, order of checks and rounding.

use std::collections::HashMap;

use rusqlite::{Connection, OptionalExtension};
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::codes;
use super::config::{get_config, party_settings_or_empty, EinvoiceError};
use crate::commerce::{compute_document_totals_with, tax_options, TaxableLine};
use crate::jsfmt::{js_trim, parse_decimal};
use crate::localtime::local_date_string;
use crate::reports::xml::text;
use crate::reports::DOC_DATE_SQL;
use crate::{company, region};

/// What `einvoice:validate`, `einvoice:export` and `mail:send` ask for.
pub(crate) struct Request<'a> {
    pub document_type: &'a str,
    pub document_id: &'a str,
    pub format: Option<&'a str>,
    pub buyer_reference: Option<&'a str>,
    /// Credit notes only.
    pub reason: Option<&'a str>,
}

impl<'a> Request<'a> {
    pub fn from_payload(payload: &'a Value) -> Request<'a> {
        let field = |name: &str| payload.get(name).and_then(Value::as_str);
        Request {
            document_type: field("documentType").unwrap_or_default(),
            document_id: field("documentId").unwrap_or_default(),
            format: field("format"),
            buyer_reference: field("buyerReference"),
            reason: field("reason"),
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Exemption {
    pub code: Option<String>,
    pub text: Option<String>,
}

pub(super) struct Party {
    pub name: String,
    pub email: String,
    pub phone: String,
    pub endpoint_scheme: Option<String>,
    pub endpoint_id: Option<String>,
    pub vat_id: Option<String>,
    pub legal_id: Option<String>,
    pub legal_id_scheme: Option<String>,
    pub street: Option<String>,
    pub city: Option<String>,
    pub postal_code: Option<String>,
    pub country: Option<String>,
}

pub(super) struct Line {
    pub name: String,
    pub sku: Option<String>,
    /// The item's trimmed unit; `None` when the line has no item.
    pub uom: Option<String>,
    pub unit_code: &'static str,
    pub qty: String,
    pub net: Decimal,
    pub tax: Decimal,
    pub rate: Decimal,
    pub price: String,
    /// Quantity the price is for (tax-inclusive documents only).
    pub base_qty: Option<String>,
    /// Internal category (S Z E AE K G O).
    pub category: String,
    pub exemption: Exemption,
    /// Category code and percent the file states.
    pub out_category: String,
    pub out_percent: Option<String>,
}

pub(super) struct SgdAmounts {
    pub tax: Decimal,
    pub exclusive: Decimal,
    pub inclusive: Decimal,
}

pub(super) struct TaxGroup {
    pub category: String,
    pub percent: Option<String>,
    pub taxable: Decimal,
    pub tax: Decimal,
    /// Internal category of the group's first line.
    pub internal_category: String,
    pub exemption: Exemption,
}

pub(super) struct Model {
    pub format: String,
    pub credit_note: bool,
    pub label: String,
    pub uuid: Option<String>,
    pub issue_date: String,
    pub due_date: Option<String>,
    pub currency: String,
    pub buyer_reference: Option<String>,
    /// Why a credit was given (credit notes only).
    pub reason: Option<String>,
    pub invoice_number: Option<String>,
    pub seller: Party,
    pub buyer: Party,
    pub payment_account_id: Option<String>,
    pub payment_account_name: Option<String>,
    pub payment_bic: Option<String>,
    pub terms_days: i64,
    pub lines: Vec<Line>,
    pub groups: Vec<TaxGroup>,
    pub line_total: Decimal,
    pub tax_total: Decimal,
    pub inclusive_total: Decimal,
    pub rounding: Decimal,
    pub payable: Decimal,
    /// Amounts in SGD for a foreign-currency PINT SG document (BR-53-GST-SG).
    pub sgd: Option<SgdAmounts>,
    /// PINT SG with at least one SR or ZR line.
    pub sg_trigger: bool,
    /// PINT SG seller without a GST number.
    pub ng_mode: bool,
    /// PINT SG needs an SGD tax total that the base currency cannot give.
    pub sgd_unavailable: bool,
}

struct Header {
    id: String,
    document_number: Option<String>,
    customer_id: String,
    invoice_id: Option<String>,
    currency_code: String,
    fx_rate: String,
    prices_include_tax: bool,
    total: String,
    status: String,
    reason: Option<String>,
    doc_date: i64,
    due_at: Option<i64>,
}

struct LineRow {
    item_id: Option<String>,
    tax_code_id: Option<String>,
    description: String,
    qty: String,
    unit_price: String,
    tax_rate: String,
    line_subtotal: Option<String>,
    line_tax: Option<String>,
    item_name: Option<String>,
    sku: Option<String>,
    uom: Option<String>,
}

pub(super) fn round2(value: Decimal) -> Decimal {
    value.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// An amount with exactly two decimals, rounded half-up.
pub(super) fn m2(value: Decimal) -> String {
    format!("{:.2}", round2(value))
}

/// A decimal without trailing zeros.
pub(super) fn plain(value: Decimal) -> String {
    value.normalize().to_string()
}

/// The label as a file name part.
pub(crate) fn safe_name(label: &str) -> String {
    label
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

/// BR-108/109-GST-SG: a stable version-8 UUID for the document (D6).
fn sg_uuid(document_type: &str, document_id: &str) -> String {
    let digest = Sha256::digest(format!("codeworks-erp:{document_type}:{document_id}"));
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex::encode(bytes);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// Printable text, or `None` when nothing would be written.
fn clean(value: Option<&str>) -> Option<String> {
    Some(text(value)).filter(|cleaned| !cleaned.is_empty())
}

fn field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn decimal(value: &str) -> Result<Decimal, EinvoiceError> {
    parse_decimal(value)
        .map_err(|_| EinvoiceError::Internal(format!("[DecimalError] Invalid argument: {value}")))
}

fn load_header(conn: &Connection, request: &Request) -> Result<Header, EinvoiceError> {
    let invoice = request.document_type == "sales_invoice";
    let sql = if invoice {
        format!(
            "SELECT d.id, d.document_number, d.customer_id, NULL, d.currency_code, \
                    d.fx_rate_locked, d.prices_include_tax, d.total, d.status, NULL, \
                    {DOC_DATE_SQL}, d.due_at_utc \
             FROM sales_invoices d WHERE d.id = ?1 AND d.deleted_at IS NULL"
        )
    } else {
        format!(
            "SELECT d.id, d.document_number, d.customer_id, d.invoice_id, d.currency_code, \
                    d.fx_rate_locked, d.prices_include_tax, d.total, d.status, d.reason, \
                    {DOC_DATE_SQL}, NULL \
             FROM sales_credit_notes d WHERE d.id = ?1 AND d.deleted_at IS NULL"
        )
    };
    let header = conn
        .query_row(&sql, [request.document_id], |row| {
            Ok(Header {
                id: row.get(0)?,
                document_number: row.get(1)?,
                customer_id: row.get(2)?,
                invoice_id: row.get(3)?,
                currency_code: row.get(4)?,
                fx_rate: row.get(5)?,
                prices_include_tax: row.get::<_, i64>(6)? == 1,
                total: row.get(7)?,
                status: row.get(8)?,
                reason: row.get(9)?,
                doc_date: row.get(10)?,
                due_at: row.get(11)?,
            })
        })
        .optional()?
        .ok_or_else(|| {
            EinvoiceError::NotFound(format!("document_not_found: {}", request.document_id))
        })?;
    if header.status != "posted" && !(invoice && header.status == "paid") {
        return Err(EinvoiceError::NotExportable(
            header.document_number.unwrap_or(header.id),
        ));
    }
    Ok(header)
}

fn load_lines(conn: &Connection, request: &Request) -> Result<Vec<LineRow>, EinvoiceError> {
    let sql = if request.document_type == "sales_invoice" {
        "SELECT l.item_id, l.tax_code_id, '', l.qty, l.unit_price, l.tax_rate, NULL, NULL, \
                i.name, i.sku, i.uom \
         FROM sales_invoice_lines l LEFT JOIN items i ON i.id = l.item_id \
         WHERE l.sales_invoice_id = ?1 ORDER BY l.rowid"
    } else {
        "SELECT l.item_id, l.tax_code_id, l.description, l.qty, l.unit_price, l.tax_rate, \
                l.line_subtotal, l.line_tax, i.name, i.sku, i.uom \
         FROM sales_credit_note_lines l LEFT JOIN items i ON i.id = l.item_id \
         WHERE l.credit_note_id = ?1 ORDER BY l.rowid"
    };
    let mut statement = conn.prepare(sql)?;
    let rows = statement
        .query_map([request.document_id], |row| {
            Ok(LineRow {
                item_id: row.get(0)?,
                tax_code_id: row.get(1)?,
                description: row.get(2)?,
                qty: row.get(3)?,
                unit_price: row.get(4)?,
                tax_rate: row.get(5)?,
                line_subtotal: row.get(6)?,
                line_tax: row.get(7)?,
                item_name: row.get(8)?,
                sku: row.get(9)?,
                uom: row.get(10)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// D1: the category code and percent a line states in the given format.
fn output_category(
    format: &str,
    ng_mode: bool,
    category: &str,
    reason_code: Option<&str>,
    rate: Decimal,
) -> (String, Option<String>) {
    if ng_mode {
        return (
            codes::sg_no_vat_category().to_string(),
            Some("0".to_string()),
        );
    }
    if format == "pint-sg" {
        let esn = codes::sg_exemption_reason_code();
        let code = if category == "E" && reason_code == Some(esn) {
            esn
        } else {
            codes::sg_category(category).unwrap_or(category)
        };
        return (code.to_string(), Some(plain(rate)));
    }
    let percent = (category != "O").then(|| plain(rate));
    (category.to_string(), percent)
}

/// Net and tax per line: recomputed for invoices, stored for credit notes.
fn line_amounts(
    conn: &Connection,
    header: &Header,
    rows: &[LineRow],
    credit_note: bool,
) -> Result<Vec<(Decimal, Decimal)>, EinvoiceError> {
    if credit_note {
        return rows
            .iter()
            .map(|row| {
                Ok((
                    round2(decimal(row.line_subtotal.as_deref().unwrap_or("0"))?),
                    decimal(row.line_tax.as_deref().unwrap_or("0"))?,
                ))
            })
            .collect();
    }
    let input: Vec<TaxableLine> = rows
        .iter()
        .map(|row| TaxableLine {
            qty: row.qty.clone(),
            unit_price: row.unit_price.clone(),
            tax_rate: Some(row.tax_rate.clone()),
            tax_key: row.tax_code_id.as_ref().map(|id| format!("code:{id}")),
        })
        .collect();
    let mut options = tax_options(&region::base_currency(conn), region::tax_rounding(conn));
    options.prices_include_tax = header.prices_include_tax;
    let computed = compute_document_totals_with(&header.currency_code, &input, &options)?;
    Ok(computed
        .lines
        .iter()
        .map(|line| (round2(line.subtotal), line.tax))
        .collect())
}

fn tax_groups(lines: &[Line]) -> Vec<TaxGroup> {
    let mut groups: Vec<TaxGroup> = Vec::new();
    for line in lines {
        let position = groups
            .iter()
            .position(|g| g.category == line.out_category && g.percent == line.out_percent);
        match position {
            Some(index) => {
                groups[index].taxable += line.net;
                groups[index].tax += line.tax;
            }
            None => groups.push(TaxGroup {
                category: line.out_category.clone(),
                percent: line.out_percent.clone(),
                taxable: line.net,
                tax: line.tax,
                internal_category: line.category.clone(),
                exemption: line.exemption.clone(),
            }),
        }
    }
    for group in &mut groups {
        group.tax = round2(group.tax);
    }
    groups
}

fn party(source: &Value, [name, email, phone]: [String; 3], country: Option<String>) -> Party {
    let cleaned = |key: &str| clean(source.get(key).and_then(Value::as_str));
    Party {
        name,
        email,
        phone,
        endpoint_scheme: field(source, "endpointScheme"),
        endpoint_id: field(source, "endpointId"),
        vat_id: field(source, "vatId"),
        legal_id: field(source, "legalId"),
        legal_id_scheme: field(source, "legalIdScheme"),
        street: cleaned("street"),
        city: cleaned("city"),
        postal_code: cleaned("postalCode"),
        country,
    }
}

/// Load, check the status and build the model of one document.
pub(super) fn build_model(conn: &Connection, request: &Request) -> Result<Model, EinvoiceError> {
    let credit_note = request.document_type == "sales_credit_note";
    let header = load_header(conn, request)?;
    let rows = load_lines(conn, request)?;
    let config = get_config(conn)?;
    let format = match request.format {
        Some(format) => format.to_string(),
        None => field(&config, "defaultFormat").unwrap_or_default(),
    };
    let ng_mode = format == "pint-sg" && field(&config, "vatId").is_none();
    let label = header
        .document_number
        .clone()
        .unwrap_or_else(|| header.id.clone());

    let customer: Option<(Option<String>, Option<String>, Option<i64>)> = conn
        .query_row(
            "SELECT name, email, payment_terms_days FROM customers WHERE id = ?1",
            [&header.customer_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let (customer_name, customer_email, terms) = customer.unwrap_or_default();
    // A posted document keeps its buyer after the customer moves to the trash.
    let buyer_settings = party_settings_or_empty(conn, &header.customer_id)?;
    let company = company::get_profile(conn);
    let mapping: HashMap<String, &Value> = config
        .get("taxCategories")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| Some((field(row, "taxCodeId")?, row)))
                .collect()
        })
        .unwrap_or_default();

    let inclusive = header.prices_include_tax;
    let amounts = line_amounts(conn, &header, &rows, credit_note)?;
    let mut lines = Vec::with_capacity(rows.len());
    for (row, (net, tax)) in rows.iter().zip(amounts) {
        let rate = decimal(&row.tax_rate)?;
        let qty = plain(decimal(&row.qty)?);
        let mapped = row.tax_code_id.as_ref().and_then(|id| mapping.get(id));
        let category = mapped
            .and_then(|row| field(row, "category"))
            .unwrap_or_else(|| if rate > Decimal::ZERO { "S" } else { "Z" }.to_string());
        let exemption = Exemption {
            code: mapped.and_then(|row| field(row, "exemptionReasonCode")),
            text: mapped.and_then(|row| clean(row.get("exemptionReason").and_then(Value::as_str))),
        };
        let (out_category, out_percent) =
            output_category(&format, ng_mode, &category, exemption.code.as_deref(), rate);
        let has_item = row.item_id.is_some();
        let uom = has_item.then(|| js_trim(row.uom.as_deref().unwrap_or("")).to_string());
        lines.push(Line {
            name: text(if has_item {
                row.item_name.as_deref()
            } else {
                Some(&row.description)
            }),
            sku: row.sku.clone(),
            unit_code: uom.as_deref().map_or("C62", codes::unit_code_for),
            uom,
            price: if inclusive {
                m2(net)
            } else {
                plain(decimal(&row.unit_price)?)
            },
            base_qty: inclusive.then(|| qty.clone()),
            qty,
            net,
            tax,
            rate,
            category,
            exemption,
            out_category,
            out_percent,
        });
    }

    let groups = tax_groups(&lines);
    let line_total: Decimal = lines.iter().map(|line| line.net).sum();
    let tax_total: Decimal = groups.iter().map(|group| group.tax).sum();
    let inclusive_total = line_total + tax_total;
    let payable = round2(decimal(&header.total)?);

    let sg_trigger = format == "pint-sg"
        && lines
            .iter()
            .any(|line| line.out_category == "SR" || line.out_category == "ZR");
    let needs_sgd = sg_trigger && header.currency_code != "SGD";
    let sgd_base = region::base_currency(conn) == "SGD";
    let sgd = if needs_sgd && sgd_base {
        let rate = decimal(&header.fx_rate)?;
        let convert = |value: Decimal| {
            value
                .checked_mul(rate)
                .map(round2)
                .ok_or_else(|| EinvoiceError::Internal("[DecimalError] overflow".to_string()))
        };
        let (exclusive, tax) = (convert(line_total)?, convert(tax_total)?);
        Some(SgdAmounts {
            tax,
            exclusive,
            inclusive: exclusive + tax,
        })
    } else {
        None
    };

    let invoice_number = match &header.invoice_id {
        Some(id) => conn
            .query_row(
                "SELECT document_number FROM sales_invoices WHERE id = ?1",
                [id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten(),
        None => None,
    };

    let company_text = |key: &str| text(company.get(key).and_then(Value::as_str));
    let buyer_country = field(&buyer_settings, "countryCode");
    Ok(Model {
        uuid: (format == "pint-sg").then(|| sg_uuid(request.document_type, request.document_id)),
        credit_note,
        label,
        issue_date: local_date_string(header.doc_date),
        due_date: header.due_at.map(local_date_string),
        currency: header.currency_code,
        buyer_reference: clean(request.buyer_reference)
            .or_else(|| clean(field(&buyer_settings, "buyerReference").as_deref())),
        reason: if credit_note {
            clean(request.reason).or_else(|| clean(header.reason.as_deref()))
        } else {
            None
        },
        invoice_number,
        seller: party(
            &config,
            ["name", "email", "phone"].map(company_text),
            Some(region::effective(conn).country),
        ),
        buyer: party(
            &buyer_settings,
            [
                text(customer_name.as_deref()),
                text(customer_email.as_deref()),
                String::new(),
            ],
            buyer_country,
        ),
        payment_account_id: field(&config, "paymentAccountId"),
        payment_account_name: field(&config, "paymentAccountName"),
        payment_bic: field(&config, "paymentBic"),
        terms_days: terms.unwrap_or(30),
        lines,
        groups,
        line_total,
        tax_total,
        inclusive_total,
        rounding: payable - inclusive_total,
        payable,
        sgd,
        sg_trigger,
        ng_mode,
        sgd_unavailable: needs_sgd && !sgd_base,
        format,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dec(value: &str) -> Decimal {
        parse_decimal(value).expect("decimal")
    }

    #[test]
    fn plain_drops_trailing_zeros() {
        assert_eq!(plain(dec("12.50")), "12.5");
        assert_eq!(plain(dec("80.00")), "80");
        assert_eq!(plain(dec("1.5")), "1.5");
        assert_eq!(plain(dec("0.00")), "0");
    }

    #[test]
    fn m2_rounds_half_up() {
        assert_eq!(m2(dec("2.375")), "2.38");
        assert_eq!(m2(dec("-0.005")), "-0.01");
        assert_eq!(m2(dec("7")), "7.00");
    }

    #[test]
    fn sg_uuid_matches_the_reference() {
        assert_eq!(
            sg_uuid("sales_invoice", "inv-sg"),
            "b9faf392-9517-86fe-b1ae-373ee8116111"
        );
    }

    #[test]
    fn safe_name_keeps_only_file_characters() {
        assert_eq!(safe_name("INV/2027/001 é"), "INV_2027_001__");
    }
}
