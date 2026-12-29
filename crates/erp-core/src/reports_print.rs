//! PDF rendering and HTML printing for `reports:toPdf` and `reports:print`.
//!
//! Mirrors `src/main/ipc/reports-handler.ts` and `src/main/reports/pdf.ts`:
//! a load failure is `reason: 'error'`, a rendering rejection writes the
//! printable HTML fallback and is `reason: 'no_printers'`, success writes
//! `<data>/exports/<filename>.pdf`. Printing uses the `print.method`
//! setting, else the platform default (macOS: dialog, elsewhere: system).

use std::path::Path;

use rusqlite::OptionalExtension;
use serde_json::{json, Value};

use crate::dispatch::Core;
use crate::files::save_export;
use crate::guard;
use crate::host::{Host, PdfFailure, PrintMethod};

fn render_to_pdf(host: &mut dyn Host, exports: Option<&Path>, html: &str, filename: &str) -> Value {
    // Render first: a load failure is an answer on its own and must not
    // depend on a data folder (the bridge's `init` gate has none yet).
    let rendered = host.render_pdf(html);
    let downloads = host.downloads_dir();
    let save = |extension: &str, bytes: &[u8]| {
        let name = format!("{filename}.{extension}");
        save_export(downloads.as_deref(), exports, &name, bytes)
    };
    let (reason, message) = match rendered {
        Ok(bytes) => {
            return match save("pdf", &bytes) {
                Ok(path) => json!({ "ok": true, "path": path.to_string_lossy() }),
                Err(error) => guard::internal_error(&error.to_string()),
            }
        }
        Err(PdfFailure::Load(message)) => {
            return json!({
                "ok": false,
                "reason": "error",
                "message": format!("Could not load document for printToPDF: {message}"),
            })
        }
        Err(PdfFailure::Printer(message)) => ("no_printers", message),
        Err(PdfFailure::Timeout) => (
            "pdf_timeout",
            "printToPDF did not resolve within 30000ms".to_string(),
        ),
    };
    match save("html", html.as_bytes()) {
        Ok(fallback) => json!({
            "ok": false,
            "reason": reason,
            "fallbackPath": fallback.to_string_lossy(),
            "message": message,
        }),
        Err(error) => guard::internal_error(&error.to_string()),
    }
}

fn print_method(core: &Core) -> PrintMethod {
    let setting: Option<String> = core
        .conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'print.method'",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap_or(None);
    match setting.as_deref() {
        Some("dialog") => PrintMethod::Dialog,
        Some("system") => PrintMethod::System,
        _ if cfg!(target_os = "macos") => PrintMethod::Dialog,
        _ => PrintMethod::System,
    }
}

fn print_with(host: &mut dyn Host, html: &str, title: Option<&str>, method: PrintMethod) -> Value {
    let outcome = host.print_html(html, title, method);
    if outcome.success {
        if outcome.external {
            json!({ "ok": true, "openedExternally": true })
        } else {
            json!({ "ok": true })
        }
    } else {
        let cancelled = outcome.failure_reason.to_lowercase().contains("cancel");
        let mut envelope = json!({
            "ok": false,
            "reason": if cancelled { "cancelled" } else { "error" },
        });
        if !outcome.failure_reason.is_empty() {
            envelope["message"] = Value::String(outcome.failure_reason);
        }
        envelope
    }
}

pub(crate) fn to_pdf(core: &mut Core, payload: &Value) -> Value {
    let (Some(html), Some(filename)) = (
        payload.get("html").and_then(Value::as_str),
        payload.get("filename").and_then(Value::as_str),
    ) else {
        return guard::internal_error("pdf request missing");
    };
    let exports = core.exports_dir();
    render_to_pdf(core.host.as_mut(), exports.as_deref(), html, filename)
}

pub(crate) fn print(core: &mut Core, payload: &Value) -> Value {
    let Some(html) = payload.get("html").and_then(Value::as_str) else {
        return guard::internal_error("print request missing");
    };
    let title = payload.get("title").and_then(Value::as_str);
    let method = print_method(core);
    print_with(core.host.as_mut(), html, title, method)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{ArgonParams, CoreConfig};
    use crate::error::CoreError;
    use crate::host::{FileFilter, PrintOutcome};
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;

    struct FakeHost {
        pdf: Result<Vec<u8>, PdfFailure>,
    }

    impl Host for FakeHost {
        fn pick_folder(&mut self) -> Option<PathBuf> {
            None
        }
        fn pick_backup_file(&mut self) -> Option<PathBuf> {
            None
        }
        fn request_restart(&mut self) {}
        fn sealing_available(&self) -> bool {
            false
        }
        fn seal(&self, _plain: &[u8]) -> Result<Vec<u8>, CoreError> {
            Err(CoreError::Invalid("unavailable".to_string()))
        }
        fn unseal(&self, _sealed: &[u8]) -> Result<Vec<u8>, CoreError> {
            Err(CoreError::Invalid("unavailable".to_string()))
        }
        fn pick_open_file(&mut self, _filters: &[FileFilter]) -> Option<PathBuf> {
            None
        }
        fn pick_save_path(
            &mut self,
            _default_path: &str,
            _filters: &[FileFilter],
        ) -> Option<PathBuf> {
            None
        }
        fn open_path(&mut self, _path: &Path) -> String {
            String::new()
        }
        fn render_pdf(&mut self, _html: &str) -> Result<Vec<u8>, PdfFailure> {
            self.pdf.clone()
        }
        fn print_html(
            &mut self,
            _html: &str,
            _title: Option<&str>,
            _method: PrintMethod,
        ) -> PrintOutcome {
            PrintOutcome {
                success: true,
                failure_reason: String::new(),
                external: false,
            }
        }
        fn downloads_dir(&self) -> Option<PathBuf> {
            None
        }
    }

    fn exports_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("erp-reports-print-{}", nanoid::nanoid!()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn core_without_data_dir() -> Core {
        let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
        Core::open(CoreConfig {
            db_path: ":memory:".to_string(),
            migrations_dir: migrations,
            pepper: "pepper".to_string(),
            argon: ArgonParams {
                memory_cost: 8192,
                time_cost: 1,
                parallelism: 1,
            },
            app_version: "test".to_string(),
            system_language: "id".to_string(),
            backups_dir: None,
            suppress_welcome: true,
        })
        .expect("open core")
    }

    #[test]
    fn ok_writes_the_pdf() {
        let dir = exports_dir();
        let mut host = FakeHost {
            pdf: Ok(b"%PDF-1.7 parity".to_vec()),
        };
        let envelope = render_to_pdf(&mut host, Some(&dir), "<html></html>", "laporan");
        assert_eq!(envelope["ok"], true);
        let path = dir.join("laporan.pdf");
        assert_eq!(
            envelope["path"],
            Value::String(path.to_string_lossy().into_owned())
        );
        assert_eq!(fs::read(&path).expect("pdf"), b"%PDF-1.7 parity");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn printer_failure_writes_the_html_fallback() {
        let dir = exports_dir();
        let mut host = FakeHost {
            pdf: Err(PdfFailure::Printer("no printers".to_string())),
        };
        let envelope = render_to_pdf(&mut host, Some(&dir), "<html>fallback</html>", "laporan");
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["reason"], "no_printers");
        assert_eq!(envelope["message"], "no printers");
        let fallback = dir.join("laporan.html");
        assert_eq!(
            envelope["fallbackPath"],
            Value::String(fallback.to_string_lossy().into_owned())
        );
        assert_eq!(
            fs::read_to_string(&fallback).expect("html"),
            "<html>fallback</html>"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn timeout_writes_the_html_fallback() {
        let dir = exports_dir();
        let mut host = FakeHost {
            pdf: Err(PdfFailure::Timeout),
        };
        let envelope = render_to_pdf(&mut host, Some(&dir), "<html>timeout</html>", "laporan");
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["reason"], "pdf_timeout");
        assert_eq!(
            envelope["message"],
            "printToPDF did not resolve within 30000ms"
        );
        let fallback = dir.join("laporan.html");
        assert_eq!(
            envelope["fallbackPath"],
            Value::String(fallback.to_string_lossy().into_owned())
        );
        assert_eq!(
            fs::read_to_string(&fallback).expect("html"),
            "<html>timeout</html>"
        );
        assert!(!dir.join("laporan.pdf").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_failure_is_an_error_without_a_fallback() {
        let dir = exports_dir();
        let mut host = FakeHost {
            pdf: Err(PdfFailure::Load("boom".to_string())),
        };
        let envelope = render_to_pdf(&mut host, Some(&dir), "<html></html>", "laporan");
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["reason"], "error");
        assert_eq!(
            envelope["message"],
            "Could not load document for printToPDF: boom"
        );
        assert!(envelope.get("fallbackPath").is_none());
        assert!(!dir.join("laporan.html").exists());
        assert!(!dir.join("laporan.pdf").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_failure_needs_no_data_dir() {
        let mut core = core_without_data_dir();
        assert!(core.data_dir.is_none());
        core.set_host(Box::new(FakeHost {
            pdf: Err(PdfFailure::Load("x".to_string())),
        }));
        let envelope = to_pdf(
            &mut core,
            &json!({ "html": "<html></html>", "filename": "laporan" }),
        );
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["reason"], "error");
        assert_eq!(
            envelope["message"],
            "Could not load document for printToPDF: x"
        );
        assert!(envelope.get("fallbackPath").is_none());
        assert!(core.data_dir.is_none());
    }
}
