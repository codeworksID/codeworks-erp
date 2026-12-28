//! `einvoice:validate` and `einvoice:export` (plan e-invoicing, D9), plus the
//! prepared document `mail:send` attaches. Mirrors `src/main/einvoice/export.ts`.

use std::fs;

use rusqlite::Connection;
use serde_json::{json, Value};

use super::build::{build_model, safe_name, Request};
use super::config::EinvoiceError;
use super::ubl::to_xml;
use super::validate::{validate, Issue};
use crate::audit::{self, Entry};
use crate::dispatch::Core;

pub(crate) struct Prepared {
    pub format: String,
    pub label: String,
    pub xml: String,
    pub warnings: Vec<Value>,
}

fn error_count(issues: &[Issue]) -> usize {
    issues.iter().filter(|issue| issue.error).count()
}

fn issues_json(issues: &[Issue]) -> Vec<Value> {
    issues.iter().map(Issue::to_json).collect()
}

pub(super) fn check(conn: &Connection, payload: &Value) -> Result<Value, EinvoiceError> {
    let model = build_model(conn, &Request::from_payload(payload))?;
    let issues = validate(&model);
    Ok(json!({
        "ok": true,
        "format": model.format,
        "valid": error_count(&issues) == 0,
        "issues": issues_json(&issues),
    }))
}

/// The file text, or `EINVOICE_INVALID` listing every issue.
pub(crate) fn prepare(conn: &Connection, request: &Request) -> Result<Prepared, EinvoiceError> {
    let model = build_model(conn, request)?;
    let issues = validate(&model);
    let errors = error_count(&issues);
    if errors > 0 {
        return Err(EinvoiceError::Invalid {
            errors,
            issues: issues_json(&issues),
        });
    }
    Ok(Prepared {
        xml: to_xml(&model),
        format: model.format,
        label: model.label,
        warnings: issues_json(&issues),
    })
}

/// Write `<data dir>/exports/einvoice-<format>-<label>.xml` and audit it.
pub(super) fn export(
    core: &Core,
    now: i64,
    actor: Option<&str>,
    payload: &Value,
) -> Result<Value, EinvoiceError> {
    let request = Request::from_payload(payload);
    let prepared = prepare(&core.conn, &request)?;
    let Some(dir) = core.exports_dir() else {
        return Err(EinvoiceError::Internal(
            "the data folder is not configured".to_string(),
        ));
    };
    let io = |error: std::io::Error| EinvoiceError::Internal(error.to_string());
    let file = format!(
        "einvoice-{}-{}.xml",
        prepared.format,
        safe_name(&prepared.label)
    );
    fs::create_dir_all(&dir).map_err(io)?;
    let path = dir.join(&file);
    fs::write(&path, &prepared.xml).map_err(io)?;
    audit::write(
        &core.conn,
        now,
        actor,
        Entry {
            actor: None,
            entity: "einvoice_export",
            entity_id: request.document_id,
            action: "create",
            before: None,
            after: Some(json!({
                "documentType": request.document_type,
                "documentNumber": prepared.label,
                "format": prepared.format,
                "file": file,
            })),
        },
    )?;
    Ok(json!({
        "ok": true,
        "format": prepared.format,
        "path": path.to_string_lossy(),
        "warnings": prepared.warnings,
    }))
}
