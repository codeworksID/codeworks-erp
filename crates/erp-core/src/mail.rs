//! Built-in email (plan e-invoicing): settings, status, the test message,
//! sending documents, the send log and the transport seam.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::einvoice::build::{safe_name, Request};
use crate::einvoice::export::prepare;

/// One attachment handed to the host's mail transport.
pub struct MailAttachment {
    pub filename: String,
    pub content_type: String,
    pub content: Vec<u8>,
}

/// One message handed to the host's mail transport.
pub struct OutgoingMail {
    pub host: String,
    pub port: u16,
    pub security: String,
    pub username: Option<String>,
    pub password: Option<String>,
    pub from_address: String,
    pub from_name: Option<String>,
    pub reply_to: Option<String>,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub subject: String,
    pub text: String,
    pub attachments: Vec<MailAttachment>,
}

impl MailAttachment {
    /// Name, type, size and hash: all that is ever stored about a file.
    fn meta(&self) -> Value {
        json!({
            "filename": self.filename,
            "contentType": self.content_type,
            "size": self.content.len(),
            "sha256": sha256_hex(&self.content),
        })
    }
}

impl OutgoingMail {
    /// The RecordedMail shape of `tests/parity/mail-kit.ts` (camelCase,
    /// sha256 lowercase hex).
    pub fn record(&self) -> Value {
        json!({
            "host": self.host,
            "port": self.port,
            "security": self.security,
            "username": self.username,
            "password": self.password,
            "fromAddress": self.from_address,
            "fromName": self.from_name,
            "replyTo": self.reply_to,
            "to": self.to,
            "cc": self.cc,
            "subject": self.subject,
            "text": self.text,
            "attachments": self
                .attachments
                .iter()
                .map(MailAttachment::meta)
                .collect::<Vec<Value>>(),
        })
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// D11 scrub: replace every occurrence of the non-empty password with `***`,
/// each CR and LF with one space, and keep the first 500 Unicode scalars.
pub fn scrub_transport_error(message: &str, password: &str) -> String {
    let replaced = if password.is_empty() {
        message.to_string()
    } else {
        message.replace(password, "***")
    };
    let flattened: String = replaced
        .chars()
        .map(|ch| if ch == '\r' || ch == '\n' { ' ' } else { ch })
        .collect();
    flattened.chars().take(500).collect()
}

struct MailError {
    code: &'static str,
    message: String,
}

impl MailError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn db(error: impl std::fmt::Display) -> Self {
        Self::new("MAIL_FAILED", error.to_string())
    }
}

#[derive(Clone)]
struct SettingsRow {
    enabled: i64,
    host: String,
    port: i64,
    security: String,
    username: Option<String>,
    password_sealed: Option<String>,
    from_address: String,
    from_name: Option<String>,
    reply_to: Option<String>,
    updated_at: i64,
}

impl SettingsRow {
    fn to_settings(&self) -> Map<String, Value> {
        let mut map = Map::new();
        map.insert("enabled".to_string(), Value::Bool(self.enabled == 1));
        map.insert("host".to_string(), Value::String(self.host.clone()));
        map.insert("port".to_string(), json!(self.port));
        map.insert("security".to_string(), Value::String(self.security.clone()));
        map.insert("username".to_string(), option_value(&self.username));
        map.insert(
            "passwordStored".to_string(),
            Value::Bool(self.password_sealed.is_some()),
        );
        map.insert(
            "fromAddress".to_string(),
            Value::String(self.from_address.clone()),
        );
        map.insert("fromName".to_string(), option_value(&self.from_name));
        map.insert("replyTo".to_string(), option_value(&self.reply_to));
        map.insert("updatedAt".to_string(), json!(self.updated_at));
        map
    }

    /// One message through this account.
    fn message(
        self,
        password: Option<String>,
        to: Vec<String>,
        cc: Vec<String>,
        subject: String,
        text: String,
        attachments: Vec<MailAttachment>,
    ) -> OutgoingMail {
        OutgoingMail {
            host: self.host,
            port: self.port as u16,
            security: self.security,
            username: self.username,
            password,
            from_address: self.from_address,
            from_name: self.from_name,
            reply_to: self.reply_to,
            to,
            cc,
            subject,
            text,
            attachments,
        }
    }
}

fn option_value(value: &Option<String>) -> Value {
    match value {
        Some(text) => Value::String(text.clone()),
        None => Value::Null,
    }
}

fn read_row(conn: &Connection) -> Result<Option<SettingsRow>, MailError> {
    conn.query_row(
        "SELECT enabled, host, port, security, username, password_sealed,
                from_address, from_name, reply_to, updated_at
           FROM mail_settings
          WHERE id = 1",
        [],
        |row| {
            Ok(SettingsRow {
                enabled: row.get(0)?,
                host: row.get(1)?,
                port: row.get(2)?,
                security: row.get(3)?,
                username: row.get(4)?,
                password_sealed: row.get(5)?,
                from_address: row.get(6)?,
                from_name: row.get(7)?,
                reply_to: row.get(8)?,
                updated_at: row.get(9)?,
            })
        },
    )
    .optional()
    .map_err(MailError::db)
}

fn unreadable_password() -> MailError {
    MailError::new("MAIL_PASSWORD_UNREADABLE", "mail_password_unreadable")
}

fn unseal_password(core: &Core, row: &SettingsRow) -> Result<Option<String>, MailError> {
    let Some(sealed_hex) = &row.password_sealed else {
        return Ok(None);
    };
    if !core.host.sealing_available() {
        return Err(unreadable_password());
    }
    let sealed = hex::decode(sealed_hex).map_err(|_| unreadable_password())?;
    let plain = core
        .host
        .unseal(&sealed)
        .map_err(|_| unreadable_password())?;
    let password = String::from_utf8(plain).map_err(|_| unreadable_password())?;
    Ok(Some(password))
}

/// Channel entry point.
pub fn handle(core: &mut Core, channel: &str, payload: &Value, actor: Option<&str>) -> Value {
    let result = match channel {
        "mail:status" => get_status(core),
        "mail:getSettings" => get_settings(core),
        "mail:setSettings" => set_settings(core, payload, actor),
        "mail:test" => send_test(core, payload),
        "mail:send" => return send_document(core, payload, actor),
        "mail:listLog" => list_log(core, payload),
        _ => return crate::guard::internal_error("unknown mail channel"),
    };
    envelope(result)
}

fn envelope(result: Result<Map<String, Value>, MailError>) -> Value {
    match result {
        Ok(map) => {
            let mut out = Map::new();
            out.insert("ok".to_string(), Value::Bool(true));
            out.extend(map);
            Value::Object(out)
        }
        Err(error) => json!({
            "ok": false,
            "code": error.code,
            "message": error.message,
        }),
    }
}

fn get_status(core: &Core) -> Result<Map<String, Value>, MailError> {
    let row: Option<(i64, String)> = core
        .conn
        .query_row(
            "SELECT enabled, from_address FROM mail_settings WHERE id = 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(MailError::db)?;
    let (configured, enabled, from_address) = match row {
        Some((enabled, from_address)) => (true, enabled == 1, Value::String(from_address)),
        None => (false, false, Value::Null),
    };
    let mut out = Map::new();
    out.insert("configured".to_string(), Value::Bool(configured));
    out.insert("enabled".to_string(), Value::Bool(enabled));
    out.insert("fromAddress".to_string(), from_address);
    Ok(out)
}

fn get_settings(core: &Core) -> Result<Map<String, Value>, MailError> {
    let settings = match read_row(&core.conn)? {
        Some(row) => Value::Object(row.to_settings()),
        None => Value::Null,
    };
    let mut out = Map::new();
    out.insert("settings".to_string(), settings);
    Ok(out)
}

fn set_settings(
    core: &mut Core,
    payload: &Value,
    actor: Option<&str>,
) -> Result<Map<String, Value>, MailError> {
    let enabled = payload
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let host = payload
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let port = payload.get("port").and_then(Value::as_i64).unwrap_or(0);
    let security = payload
        .get("security")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let username = payload
        .get("username")
        .and_then(Value::as_str)
        .map(str::to_string);
    let password = payload.get("password").and_then(Value::as_str);
    let from_address = payload
        .get("fromAddress")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let from_name = payload
        .get("fromName")
        .and_then(Value::as_str)
        .map(str::to_string);
    let reply_to = payload
        .get("replyTo")
        .and_then(Value::as_str)
        .map(str::to_string);

    // D10 checks, in order.
    if security == "none" && username.is_some() {
        return Err(MailError::new("MAIL_INSECURE_AUTH", "mail_insecure_auth"));
    }
    if let Some(pw) = password {
        if !pw.is_empty() && !core.host.sealing_available() {
            return Err(MailError::new(
                "MAIL_SECURE_STORAGE_UNAVAILABLE",
                "mail_secure_storage_unavailable",
            ));
        }
    }

    let previous = read_row(&core.conn)?;
    let (new_sealed, password_changed) = match password {
        Some("") => (None, true),
        Some(pw) => {
            let sealed = core.host.seal(pw.as_bytes()).map_err(|_| {
                MailError::new(
                    "MAIL_SECURE_STORAGE_UNAVAILABLE",
                    "mail_secure_storage_unavailable",
                )
            })?;
            (Some(hex::encode(sealed)), true)
        }
        None => match &previous {
            Some(row)
                if row.password_sealed.is_some()
                    && (row.host != host || row.username != username) =>
            {
                // A saved password never follows the account to another server or login.
                (None, true)
            }
            Some(row) => (row.password_sealed.clone(), false),
            None => (None, false),
        },
    };

    let now = core.now();
    let next = SettingsRow {
        enabled: i64::from(enabled),
        host,
        port,
        security,
        username,
        password_sealed: new_sealed,
        from_address,
        from_name,
        reply_to,
        updated_at: now,
    };
    let before = previous
        .as_ref()
        .map(|row| Value::Object(row.to_settings()));
    let mut after = next.to_settings();
    after.insert("passwordChanged".to_string(), Value::Bool(password_changed));

    let transaction = core.conn.unchecked_transaction().map_err(MailError::db)?;
    transaction
        .execute(
            "INSERT INTO mail_settings
               (id, enabled, host, port, security, username, password_sealed,
                from_address, from_name, reply_to, updated_at, updated_by_user_id)
             VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
               enabled = excluded.enabled,
               host = excluded.host,
               port = excluded.port,
               security = excluded.security,
               username = excluded.username,
               password_sealed = excluded.password_sealed,
               from_address = excluded.from_address,
               from_name = excluded.from_name,
               reply_to = excluded.reply_to,
               updated_at = excluded.updated_at,
               updated_by_user_id = excluded.updated_by_user_id",
            params![
                next.enabled,
                next.host.as_str(),
                next.port,
                next.security.as_str(),
                next.username.as_deref(),
                next.password_sealed.as_deref(),
                next.from_address.as_str(),
                next.from_name.as_deref(),
                next.reply_to.as_deref(),
                next.updated_at,
                actor,
            ],
        )
        .map_err(MailError::db)?;
    audit::write(
        &transaction,
        now,
        actor,
        Entry {
            actor: None,
            entity: "mail_settings",
            entity_id: "1",
            action: "save",
            before,
            after: Some(Value::Object(after)),
        },
    )
    .map_err(MailError::db)?;
    transaction.commit().map_err(MailError::db)?;

    let mut out = Map::new();
    out.insert("settings".to_string(), Value::Object(next.to_settings()));
    Ok(out)
}

fn send_test(core: &mut Core, payload: &Value) -> Result<Map<String, Value>, MailError> {
    let row = read_row(&core.conn)?
        .ok_or_else(|| MailError::new("MAIL_NOT_CONFIGURED", "mail_not_configured"))?;
    let password = unseal_password(core, &row)?;
    let to = payload
        .get("to")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mail = row.message(
        password,
        vec![to],
        Vec::new(),
        "ERP test message".to_string(),
        "Email sending is set up correctly.".to_string(),
        Vec::new(),
    );
    if let Err(message) = core.host.send_mail(&mail) {
        return Err(MailError::new(
            "MAIL_SEND_FAILED",
            send_failure(&message, &mail),
        ));
    }
    Ok(Map::new())
}

fn send_failure(message: &str, mail: &OutgoingMail) -> String {
    let scrubbed = scrub_transport_error(message, mail.password.as_deref().unwrap_or(""));
    format!("mail_send_failed: {scrubbed}")
}

/// The document's label; refuses missing, deleted and unsendable documents
/// (D11 steps 2 and 3).
fn document_label(
    conn: &Connection,
    document_type: &str,
    document_id: &str,
) -> Result<String, MailError> {
    let (table, label, status) = match document_type {
        "sales_invoice" => ("sales_invoices", "document_number", "status"),
        "sales_quote" => ("sales_quotes", "document_number", "''"),
        "sales_order" => ("sales_orders", "document_number", "status"),
        "sales_credit_note" => ("sales_credit_notes", "document_number", "status"),
        "delivery_order" => ("delivery_orders", "document_number", "status"),
        "purchase_order" => ("purchase_orders", "document_number", "status"),
        "purchase_debit_note" => ("purchase_debit_notes", "document_number", "status"),
        _ => ("customers", "code", "''"),
    };
    let row: Option<(Option<String>, String)> = conn
        .query_row(
            &format!("SELECT {label}, {status} FROM {table} WHERE id = ?1 AND deleted_at IS NULL"),
            [document_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(MailError::db)?;
    let Some((label, status)) = row else {
        return Err(MailError::new(
            "NOT_FOUND",
            format!("document_not_found: {document_id}"),
        ));
    };
    let label = label.unwrap_or_else(|| document_id.to_string());
    let sendable = match document_type {
        "sales_invoice" => status == "posted" || status == "paid",
        "sales_credit_note" | "purchase_debit_note" => status == "posted",
        "sales_order" | "purchase_order" => status != "cancelled",
        "delivery_order" => status != "void",
        _ => true,
    };
    if !sendable {
        return Err(MailError::new(
            "MAIL_DOCUMENT_NOT_SENDABLE",
            format!("mail_document_not_sendable: {label}"),
        ));
    }
    Ok(label)
}

fn addresses(payload: &Value, key: &str) -> Vec<String> {
    payload
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Record one attempt; only names, sizes and hashes of the files are kept.
fn write_log(
    core: &Core,
    request: &Request,
    actor: Option<&str>,
    (to, cc, subject): (&[String], &[String], &str),
    attachments: &[MailAttachment],
    error: Option<&str>,
) -> Result<String, MailError> {
    let id = nanoid::nanoid!();
    let files: Vec<Value> = attachments.iter().map(MailAttachment::meta).collect();
    core.conn
        .execute(
            "INSERT INTO mail_log
               (id, document_type, document_id, to_addresses, cc_addresses, subject, attachments,
                status, error, sent_by_user_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                id,
                request.document_type,
                request.document_id,
                json!(to).to_string(),
                json!(cc).to_string(),
                subject,
                Value::Array(files).to_string(),
                if error.is_none() { "sent" } else { "failed" },
                error,
                actor,
                core.now(),
            ],
        )
        .map_err(MailError::db)?;
    Ok(id)
}

const LOG_SQL: &str = "SELECT l.id, l.document_type, l.document_id, l.to_addresses,
       l.cc_addresses, l.subject, l.attachments, l.status, l.error, l.sent_by_user_id,
       u.username, l.created_at
  FROM mail_log l JOIN users u ON u.id = l.sent_by_user_id";

fn log_json(row: &rusqlite::Row) -> rusqlite::Result<Value> {
    let list = |index: usize| -> rusqlite::Result<Value> {
        let raw: String = row.get(index)?;
        Ok(serde_json::from_str(&raw).unwrap_or_else(|_| json!([])))
    };
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "documentType": row.get::<_, String>(1)?,
        "documentId": row.get::<_, String>(2)?,
        "to": list(3)?,
        "cc": list(4)?,
        "subject": row.get::<_, String>(5)?,
        "attachments": list(6)?,
        "status": row.get::<_, String>(7)?,
        "error": row.get::<_, Option<String>>(8)?,
        "sentByUserId": row.get::<_, String>(9)?,
        "sentByUsername": row.get::<_, String>(10)?,
        "createdAt": row.get::<_, i64>(11)?,
    }))
}

fn send_document(core: &mut Core, payload: &Value, actor: Option<&str>) -> Value {
    match try_send(core, payload, actor) {
        Ok(value) => value,
        Err(error) => envelope(Err(error)),
    }
}

fn try_send(core: &mut Core, payload: &Value, actor: Option<&str>) -> Result<Value, MailError> {
    let string = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    // D11 steps 1-5 refuse without writing anything.
    let settings = read_row(&core.conn)?
        .ok_or_else(|| MailError::new("MAIL_NOT_CONFIGURED", "mail_not_configured"))?;
    if settings.enabled != 1 {
        return Err(MailError::new("MAIL_DISABLED", "mail_disabled"));
    }
    let request = Request {
        // `mail:send` has no reason: a credit note states its stored one.
        reason: None,
        ..Request::from_payload(payload)
    };
    let label = document_label(&core.conn, request.document_type, request.document_id)?;
    let name = safe_name(&label);
    let mut ubl = None;
    if payload.get("attachEinvoice").and_then(Value::as_bool) == Some(true) {
        if !matches!(request.document_type, "sales_invoice" | "sales_credit_note") {
            return Err(MailError::new(
                "EINVOICE_NOT_EXPORTABLE",
                format!("einvoice_not_exportable: {label}"),
            ));
        }
        match prepare(&core.conn, &request) {
            Ok(prepared) => {
                ubl = Some(MailAttachment {
                    filename: format!("{name}.xml"),
                    content_type: "application/xml".to_string(),
                    content: prepared.xml.into_bytes(),
                });
            }
            Err(error) => return Ok(error.envelope()),
        }
    }
    let password = unseal_password(core, &settings)?;
    let (to, cc, subject) = (
        addresses(payload, "to"),
        addresses(payload, "cc"),
        string("subject"),
    );

    let Ok(pdf) = core.host.render_pdf(&string("html")) else {
        let message = "mail_pdf_failed";
        let log_id = write_log(
            core,
            &request,
            actor,
            (&to, &cc, &subject),
            &[],
            Some(message),
        )?;
        return Ok(json!({
            "ok": false,
            "code": "MAIL_PDF_FAILED",
            "message": message,
            "logId": log_id,
        }));
    };
    let mut attachments = vec![MailAttachment {
        filename: format!("{}-{name}.pdf", request.document_type),
        content_type: "application/pdf".to_string(),
        content: pdf,
    }];
    attachments.extend(ubl);
    let mail = settings.message(password, to, cc, subject, string("body"), attachments);
    let failure = core
        .host
        .send_mail(&mail)
        .err()
        .map(|message| send_failure(&message, &mail));
    let log_id = write_log(
        core,
        &request,
        actor,
        (&mail.to, &mail.cc, &mail.subject),
        &mail.attachments,
        failure.as_deref(),
    )?;
    if let Some(message) = failure {
        return Ok(json!({
            "ok": false,
            "code": "MAIL_SEND_FAILED",
            "message": message,
            "logId": log_id,
        }));
    }
    let log = core
        .conn
        .query_row(&format!("{LOG_SQL} WHERE l.id = ?1"), [&log_id], log_json)
        .map_err(MailError::db)?;
    Ok(json!({ "ok": true, "log": log }))
}

/// The latest 100 attempts for one document, newest first.
fn list_log(core: &Core, payload: &Value) -> Result<Map<String, Value>, MailError> {
    let request = Request::from_payload(payload);
    let mut statement = core
        .conn
        .prepare(&format!(
            "{LOG_SQL} WHERE l.document_type = ?1 AND l.document_id = ?2
             ORDER BY l.created_at DESC, l.rowid DESC LIMIT 100"
        ))
        .map_err(MailError::db)?;
    let log = statement
        .query_map([request.document_type, request.document_id], log_json)
        .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
        .map_err(MailError::db)?;
    let mut out = Map::new();
    out.insert("log".to_string(), Value::Array(log));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_mail() -> OutgoingMail {
        OutgoingMail {
            host: "smtp.example.test".to_string(),
            port: 587,
            security: "starttls".to_string(),
            username: Some("erp@kita.example".to_string()),
            password: Some("s3cret-Pa55".to_string()),
            from_address: "billing@kita.example".to_string(),
            from_name: Some("Kita GmbH".to_string()),
            reply_to: None,
            to: vec!["ap@muster.example".to_string()],
            cc: vec![],
            subject: "Invoice".to_string(),
            text: "Hello".to_string(),
            attachments: vec![MailAttachment {
                filename: "invoice.pdf".to_string(),
                content_type: "application/pdf".to_string(),
                content: b"abc".to_vec(),
            }],
        }
    }

    #[test]
    fn record_uses_camel_case_and_lowercase_sha256() {
        let value = sample_mail().record();
        assert_eq!(value["host"], json!("smtp.example.test"));
        assert_eq!(value["port"], json!(587));
        assert_eq!(value["security"], json!("starttls"));
        assert_eq!(value["username"], json!("erp@kita.example"));
        assert_eq!(value["password"], json!("s3cret-Pa55"));
        assert_eq!(value["fromAddress"], json!("billing@kita.example"));
        assert_eq!(value["fromName"], json!("Kita GmbH"));
        assert_eq!(value["replyTo"], Value::Null);
        assert_eq!(value["to"], json!(["ap@muster.example"]));
        assert_eq!(value["cc"], json!([]));
        assert_eq!(value["attachments"][0]["filename"], json!("invoice.pdf"));
        assert_eq!(
            value["attachments"][0]["contentType"],
            json!("application/pdf")
        );
        assert_eq!(value["attachments"][0]["size"], json!(3));
        assert_eq!(
            value["attachments"][0]["sha256"],
            json!("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(
            value["attachments"][0]["sha256"]
                .as_str()
                .unwrap()
                .to_lowercase(),
            value["attachments"][0]["sha256"].as_str().unwrap()
        );
        let object = value.as_object().unwrap();
        assert!(!object.contains_key("from_address"));
        assert!(!object.contains_key("content_type"));
    }

    #[test]
    fn scrub_replaces_password_newlines_and_cuts_at_500_scalars() {
        assert_eq!(
            scrub_transport_error("535 auth failed for s3cret-Pa55", "s3cret-Pa55"),
            "535 auth failed for ***"
        );
        assert_eq!(
            scrub_transport_error("pw and pw again", "pw"),
            "*** and *** again"
        );
        assert_eq!(
            scrub_transport_error("line1\r\nline2\nline3\rline4", ""),
            "line1  line2 line3 line4"
        );
        assert_eq!(scrub_transport_error("short", ""), "short");

        // 499 ASCII scalars + one two-byte scalar ('é') at the cut: the cut
        // counts scalar values, so 'é' stays whole and the tail is dropped.
        let mut input = "a".repeat(499);
        input.push('é');
        input.push_str(&"z".repeat(10));
        let scrubbed = scrub_transport_error(&input, "");
        assert_eq!(scrubbed.chars().count(), 500);
        assert!(scrubbed.ends_with('é'));
        assert_eq!(scrubbed.len(), 501);
    }
}
