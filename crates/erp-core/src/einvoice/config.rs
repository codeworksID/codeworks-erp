//! Seller and buyer e-invoice identity (plan e-invoicing, D1 and D4).
//!
//! Mirrors `src/main/einvoice/config.ts`: `getConfig`/`setConfig` manage the
//! single seller row plus its tax-code categories, and the party channels
//! manage one customer's buyer identity.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::codes;
use crate::audit::{self, Entry};
use crate::region;

pub(crate) enum EinvoiceError {
    EndpointInvalid(String),
    NotFound(String),
    /// The document's status does not allow an e-invoice (its label).
    NotExportable(String),
    /// The document breaks at least one rule.
    Invalid {
        errors: usize,
        issues: Vec<Value>,
    },
    Internal(String),
}

impl EinvoiceError {
    pub(crate) fn envelope(&self) -> Value {
        match self {
            EinvoiceError::EndpointInvalid(detail) => json!({
                "ok": false,
                "code": "EINVOICE_ENDPOINT_INVALID",
                "message": format!("einvoice_endpoint_invalid: {detail}"),
            }),
            EinvoiceError::NotFound(message) => json!({
                "ok": false,
                "code": "NOT_FOUND",
                "message": message,
            }),
            EinvoiceError::NotExportable(label) => json!({
                "ok": false,
                "code": "EINVOICE_NOT_EXPORTABLE",
                "message": format!("einvoice_not_exportable: {label}"),
            }),
            EinvoiceError::Invalid { errors, issues } => json!({
                "ok": false,
                "code": "EINVOICE_INVALID",
                "message": format!("einvoice_invalid: {errors}"),
                "issues": issues,
            }),
            EinvoiceError::Internal(message) => crate::guard::internal_error(message),
        }
    }
}

impl From<rusqlite::Error> for EinvoiceError {
    fn from(error: rusqlite::Error) -> EinvoiceError {
        EinvoiceError::Internal(error.to_string())
    }
}

impl From<crate::error::CoreError> for EinvoiceError {
    fn from(error: crate::error::CoreError) -> EinvoiceError {
        EinvoiceError::Internal(error.to_string())
    }
}

struct ConfigRow {
    endpoint_scheme: Option<String>,
    endpoint_id: Option<String>,
    vat_id: Option<String>,
    legal_id: Option<String>,
    legal_id_scheme: Option<String>,
    street: Option<String>,
    city: Option<String>,
    postal_code: Option<String>,
    payment_account_id: Option<String>,
    payment_account_name: Option<String>,
    payment_bic: Option<String>,
    default_format: String,
    updated_at: i64,
}

struct TaxCategoryRow {
    tax_code_id: String,
    tax_code: String,
    category: String,
    exemption_reason_code: Option<String>,
    exemption_reason: Option<String>,
}

struct PartyRow {
    customer_id: String,
    endpoint_scheme: Option<String>,
    endpoint_id: Option<String>,
    vat_id: Option<String>,
    legal_id: Option<String>,
    legal_id_scheme: Option<String>,
    country_code: Option<String>,
    street: Option<String>,
    city: Option<String>,
    postal_code: Option<String>,
    buyer_reference: Option<String>,
    updated_at: i64,
}

fn payload_str<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

fn check_digits(scheme: Option<&str>, value: Option<&str>) -> Result<(), EinvoiceError> {
    if let (Some(scheme), Some(value)) = (scheme, value) {
        if !codes::check_identifier(scheme, value) {
            return Err(EinvoiceError::EndpointInvalid(format!("{scheme}:{value}")));
        }
    }
    Ok(())
}

fn default_format(conn: &Connection) -> &'static str {
    match region::effective(conn).country.as_str() {
        "SG" => "pint-sg",
        "AU" | "NZ" => "pint-aunz",
        _ => "peppol-bis-3",
    }
}

fn read_config_row(conn: &Connection) -> Result<Option<ConfigRow>, EinvoiceError> {
    let row = conn
        .query_row(
            "SELECT endpoint_scheme, endpoint_id, vat_id, legal_id, legal_id_scheme, street, city, \
                    postal_code, payment_account_id, payment_account_name, payment_bic, \
                    default_format, updated_at \
             FROM einvoice_config WHERE id = 1",
            [],
            |row| {
                Ok(ConfigRow {
                    endpoint_scheme: row.get(0)?,
                    endpoint_id: row.get(1)?,
                    vat_id: row.get(2)?,
                    legal_id: row.get(3)?,
                    legal_id_scheme: row.get(4)?,
                    street: row.get(5)?,
                    city: row.get(6)?,
                    postal_code: row.get(7)?,
                    payment_account_id: row.get(8)?,
                    payment_account_name: row.get(9)?,
                    payment_bic: row.get(10)?,
                    default_format: row.get(11)?,
                    updated_at: row.get(12)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

fn read_tax_categories(conn: &Connection) -> Result<Vec<Value>, EinvoiceError> {
    let mut statement = conn.prepare(
        "SELECT c.tax_code_id, t.code AS tax_code, c.category, c.exemption_reason_code, \
                c.exemption_reason \
         FROM einvoice_tax_categories c \
         JOIN tax_codes t ON t.id = c.tax_code_id \
         ORDER BY t.code ASC",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok(TaxCategoryRow {
                tax_code_id: row.get(0)?,
                tax_code: row.get(1)?,
                category: row.get(2)?,
                exemption_reason_code: row.get(3)?,
                exemption_reason: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .iter()
        .map(|row| {
            json!({
                "taxCodeId": row.tax_code_id,
                "taxCode": row.tax_code,
                "category": row.category,
                "exemptionReasonCode": row.exemption_reason_code,
                "exemptionReason": row.exemption_reason,
            })
        })
        .collect())
}

fn config_from_row(conn: &Connection, row: &ConfigRow) -> Result<Value, EinvoiceError> {
    Ok(json!({
        "endpointScheme": row.endpoint_scheme,
        "endpointId": row.endpoint_id,
        "vatId": row.vat_id,
        "legalId": row.legal_id,
        "legalIdScheme": row.legal_id_scheme,
        "street": row.street,
        "city": row.city,
        "postalCode": row.postal_code,
        "paymentAccountId": row.payment_account_id,
        "paymentAccountName": row.payment_account_name,
        "paymentBic": row.payment_bic,
        "defaultFormat": row.default_format,
        "taxCategories": read_tax_categories(conn)?,
        "updatedAt": row.updated_at,
    }))
}

fn default_config(conn: &Connection) -> Value {
    json!({
        "endpointScheme": Value::Null,
        "endpointId": Value::Null,
        "vatId": Value::Null,
        "legalId": Value::Null,
        "legalIdScheme": Value::Null,
        "street": Value::Null,
        "city": Value::Null,
        "postalCode": Value::Null,
        "paymentAccountId": Value::Null,
        "paymentAccountName": Value::Null,
        "paymentBic": Value::Null,
        "defaultFormat": default_format(conn),
        "taxCategories": Vec::<Value>::new(),
        "updatedAt": Value::Null,
    })
}

/// D4: seller identity, or the empty defaults (format by region).
pub(crate) fn get_config(conn: &Connection) -> Result<Value, EinvoiceError> {
    match read_config_row(conn)? {
        Some(row) => config_from_row(conn, &row),
        None => Ok(default_config(conn)),
    }
}

/// D4: check digits, tax codes, then replace config + categories and audit.
pub(crate) fn set_config(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, EinvoiceError> {
    let endpoint_scheme = payload_str(payload, "endpointScheme");
    let endpoint_id = payload_str(payload, "endpointId");
    let legal_id = payload_str(payload, "legalId");
    let legal_id_scheme = payload_str(payload, "legalIdScheme");
    check_digits(endpoint_scheme, endpoint_id)?;
    check_digits(legal_id_scheme, legal_id)?;

    let categories = payload
        .get("taxCategories")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for category in &categories {
        let tax_code_id = category
            .get("taxCodeId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM tax_codes WHERE id = ?1",
                [tax_code_id],
                |row| row.get(0),
            )
            .optional()?;
        if found.is_none() {
            return Err(EinvoiceError::NotFound(format!(
                "tax_code_not_found: {tax_code_id}"
            )));
        }
    }

    let before = match read_config_row(conn)? {
        Some(row) => Some(config_from_row(conn, &row)?),
        None => None,
    };
    let vat_id = payload_str(payload, "vatId");
    let street = payload_str(payload, "street");
    let city = payload_str(payload, "city");
    let postal_code = payload_str(payload, "postalCode");
    let payment_account_id = payload_str(payload, "paymentAccountId");
    let payment_account_name = payload_str(payload, "paymentAccountName");
    let payment_bic = payload_str(payload, "paymentBic");
    let default_format = payload_str(payload, "defaultFormat").unwrap_or("peppol-bis-3");

    let transaction = conn.unchecked_transaction()?;
    transaction.execute(
        "INSERT INTO einvoice_config (\
           id, endpoint_scheme, endpoint_id, vat_id, legal_id, legal_id_scheme, street, city, \
           postal_code, payment_account_id, payment_account_name, payment_bic, default_format, \
           updated_at, updated_by_user_id\
         ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) \
         ON CONFLICT(id) DO UPDATE SET \
           endpoint_scheme = excluded.endpoint_scheme, \
           endpoint_id = excluded.endpoint_id, \
           vat_id = excluded.vat_id, \
           legal_id = excluded.legal_id, \
           legal_id_scheme = excluded.legal_id_scheme, \
           street = excluded.street, \
           city = excluded.city, \
           postal_code = excluded.postal_code, \
           payment_account_id = excluded.payment_account_id, \
           payment_account_name = excluded.payment_account_name, \
           payment_bic = excluded.payment_bic, \
           default_format = excluded.default_format, \
           updated_at = excluded.updated_at, \
           updated_by_user_id = excluded.updated_by_user_id",
        params![
            endpoint_scheme,
            endpoint_id,
            vat_id,
            legal_id,
            legal_id_scheme,
            street,
            city,
            postal_code,
            payment_account_id,
            payment_account_name,
            payment_bic,
            default_format,
            now,
            actor
        ],
    )?;
    transaction.execute("DELETE FROM einvoice_tax_categories", [])?;
    for category in &categories {
        transaction.execute(
            "INSERT INTO einvoice_tax_categories (\
               tax_code_id, category, exemption_reason_code, exemption_reason, updated_at\
             ) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                category
                    .get("taxCodeId")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
                category
                    .get("category")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
                category.get("exemptionReasonCode").and_then(Value::as_str),
                category.get("exemptionReason").and_then(Value::as_str),
                now
            ],
        )?;
    }
    let after = match read_config_row(conn)? {
        Some(row) => config_from_row(conn, &row)?,
        None => default_config(conn),
    };
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "einvoice_config",
            entity_id: "1",
            action: "save",
            before,
            after: Some(after.clone()),
        },
    )?;
    transaction.commit()?;
    Ok(after)
}

fn require_customer(conn: &Connection, customer_id: &str) -> Result<(), EinvoiceError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM customers WHERE id = ?1 AND deleted_at IS NULL",
            [customer_id],
            |row| row.get(0),
        )
        .optional()?;
    if found.is_none() {
        return Err(EinvoiceError::NotFound(format!(
            "customer_not_found: {customer_id}"
        )));
    }
    Ok(())
}

fn read_party_row(conn: &Connection, customer_id: &str) -> Result<Option<PartyRow>, EinvoiceError> {
    let row = conn
        .query_row(
            "SELECT customer_id, endpoint_scheme, endpoint_id, vat_id, legal_id, legal_id_scheme, \
                    country_code, street, city, postal_code, buyer_reference, updated_at \
             FROM customer_einvoice WHERE customer_id = ?1",
            [customer_id],
            |row| {
                Ok(PartyRow {
                    customer_id: row.get(0)?,
                    endpoint_scheme: row.get(1)?,
                    endpoint_id: row.get(2)?,
                    vat_id: row.get(3)?,
                    legal_id: row.get(4)?,
                    legal_id_scheme: row.get(5)?,
                    country_code: row.get(6)?,
                    street: row.get(7)?,
                    city: row.get(8)?,
                    postal_code: row.get(9)?,
                    buyer_reference: row.get(10)?,
                    updated_at: row.get(11)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

fn party_from_row(row: &PartyRow) -> Value {
    json!({
        "customerId": row.customer_id,
        "endpointScheme": row.endpoint_scheme,
        "endpointId": row.endpoint_id,
        "vatId": row.vat_id,
        "legalId": row.legal_id,
        "legalIdScheme": row.legal_id_scheme,
        "countryCode": row.country_code,
        "street": row.street,
        "city": row.city,
        "postalCode": row.postal_code,
        "buyerReference": row.buyer_reference,
        "updatedAt": row.updated_at,
    })
}

fn empty_party(customer_id: &str) -> Value {
    json!({
        "customerId": customer_id,
        "endpointScheme": Value::Null,
        "endpointId": Value::Null,
        "vatId": Value::Null,
        "legalId": Value::Null,
        "legalIdScheme": Value::Null,
        "countryCode": Value::Null,
        "street": Value::Null,
        "city": Value::Null,
        "postalCode": Value::Null,
        "buyerReference": Value::Null,
        "updatedAt": Value::Null,
    })
}

/// D4: buyer identity for a live customer, or empty defaults.
pub(crate) fn get_party_settings(
    conn: &Connection,
    customer_id: &str,
) -> Result<Value, EinvoiceError> {
    require_customer(conn, customer_id)?;
    party_settings_or_empty(conn, customer_id)
}

/// The buyer identity without the live-customer check.
pub(super) fn party_settings_or_empty(
    conn: &Connection,
    customer_id: &str,
) -> Result<Value, EinvoiceError> {
    match read_party_row(conn, customer_id)? {
        Some(row) => Ok(party_from_row(&row)),
        None => Ok(empty_party(customer_id)),
    }
}

/// D4: check digits, live customer, then upsert the buyer identity and audit.
pub(crate) fn set_party_settings(
    conn: &Connection,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, EinvoiceError> {
    let customer_id = payload
        .get("customerId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let endpoint_scheme = payload_str(payload, "endpointScheme");
    let endpoint_id = payload_str(payload, "endpointId");
    let legal_id = payload_str(payload, "legalId");
    let legal_id_scheme = payload_str(payload, "legalIdScheme");
    check_digits(endpoint_scheme, endpoint_id)?;
    check_digits(legal_id_scheme, legal_id)?;
    require_customer(conn, customer_id)?;

    let before = read_party_row(conn, customer_id)?.map(|row| party_from_row(&row));
    let vat_id = payload_str(payload, "vatId");
    let country_code = payload_str(payload, "countryCode");
    let street = payload_str(payload, "street");
    let city = payload_str(payload, "city");
    let postal_code = payload_str(payload, "postalCode");
    let buyer_reference = payload_str(payload, "buyerReference");

    let transaction = conn.unchecked_transaction()?;
    transaction.execute(
        "INSERT INTO customer_einvoice (\
           customer_id, endpoint_scheme, endpoint_id, vat_id, legal_id, legal_id_scheme, \
           country_code, street, city, postal_code, buyer_reference, updated_at\
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) \
         ON CONFLICT(customer_id) DO UPDATE SET \
           endpoint_scheme = excluded.endpoint_scheme, \
           endpoint_id = excluded.endpoint_id, \
           vat_id = excluded.vat_id, \
           legal_id = excluded.legal_id, \
           legal_id_scheme = excluded.legal_id_scheme, \
           country_code = excluded.country_code, \
           street = excluded.street, \
           city = excluded.city, \
           postal_code = excluded.postal_code, \
           buyer_reference = excluded.buyer_reference, \
           updated_at = excluded.updated_at",
        params![
            customer_id,
            endpoint_scheme,
            endpoint_id,
            vat_id,
            legal_id,
            legal_id_scheme,
            country_code,
            street,
            city,
            postal_code,
            buyer_reference,
            now
        ],
    )?;
    let after = match read_party_row(conn, customer_id)? {
        Some(row) => party_from_row(&row),
        None => empty_party(customer_id),
    };
    audit::write(
        conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "customer_einvoice",
            entity_id: customer_id,
            action: "save",
            before,
            after: Some(after.clone()),
        },
    )?;
    transaction.commit()?;
    Ok(after)
}
