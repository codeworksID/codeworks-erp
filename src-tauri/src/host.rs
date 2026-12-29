//! Tauri implementation of the shell services declared in `erp_core::host`:
//! native file dialogs, shell restart, Windows-protected storage and, on
//! Windows, PDF rendering through WebView2.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use erp_core::error::CoreError;
use erp_core::host::{FileFilter, Host, HttpResponse, PdfFailure, PrintMethod, PrintOutcome};
use erp_core::mail::OutgoingMail;
use tauri::AppHandle;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::mail;

/// How long `render_pdf` waits for the whole WebView2 print job.
#[cfg(windows)]
const PDF_TIMEOUT: Duration = Duration::from_secs(30);

/// Folder for PDFs handed to the system viewer (mirrors `offscreen.ts`).
const SYSTEM_PRINT_DIR: &str = "erp-print-jobs";

/// Hard ceiling on a `http_get` body (design D10: 1 MiB).
const MAX_HTTP_BODY_BYTES: u64 = 1024 * 1024;

/// The real host: dialogs and restarts go through Tauri, secrets through DPAPI.
pub struct TauriHost {
    pub app: AppHandle,
    pub updater: UpdaterState,
}

/// Shared between the startup update task and the IPC host methods (D11).
#[derive(Clone)]
pub struct UpdaterState {
    inner: Arc<Mutex<UpdaterSlot>>,
}

struct UpdaterSlot {
    state: String,
    version: Option<String>,
    ready: Option<(Update, Vec<u8>)>,
}

impl UpdaterState {
    /// `disabled` when the build supplied no pubkey/repo; otherwise `idle`
    /// until the startup task reports a check.
    pub fn new(configured: bool) -> Self {
        Self {
            inner: Arc::new(Mutex::new(UpdaterSlot {
                state: if configured { "idle" } else { "disabled" }.to_string(),
                version: None,
                ready: None,
            })),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, UpdaterSlot> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn set_state(&self, state: &str, version: Option<String>) {
        let mut slot = self.lock();
        slot.state = state.to_string();
        slot.version = version;
    }

    fn set_ready(&self, update: Update, bytes: Vec<u8>) {
        let version = update.version.clone();
        let mut slot = self.lock();
        slot.state = "ready".to_string();
        slot.version = Some(version);
        slot.ready = Some((update, bytes));
    }

    fn status(&self) -> (String, Option<String>) {
        let slot = self.lock();
        (slot.state.clone(), slot.version.clone())
    }

    fn take_ready(&self) -> Option<(Update, Vec<u8>)> {
        let mut slot = self.lock();
        let ready = slot.ready.take();
        if ready.is_some() {
            slot.state = "idle".to_string();
            slot.version = None;
        }
        ready
    }
}

/// Check, download (never install) and leave the update ready, off the main
/// thread (design D11). Only called when the plugin was registered.
pub fn spawn_update_check(app: &AppHandle, state: &UpdaterState, owner: &str, repo: &str) {
    let app = app.clone();
    let state = state.clone();
    let owner = owner.to_string();
    let repo = repo.to_string();
    tauri::async_runtime::spawn(async move {
        if staging_skips() {
            state.set_state("disabled", None);
            return;
        }
        let endpoint = match tauri::Url::parse(&format!(
            "https://github.com/{owner}/{repo}/releases/latest/download/latest.json"
        )) {
            Ok(url) => url,
            Err(_) => {
                state.set_state("error", None);
                return;
            }
        };
        let updater = match app
            .updater_builder()
            .endpoints(vec![endpoint])
            .and_then(|builder| builder.build())
        {
            Ok(updater) => updater,
            Err(_) => {
                state.set_state("error", None);
                return;
            }
        };
        state.set_state("checking", None);
        match updater.check().await {
            Ok(Some(update)) => {
                state.set_state("downloading", None);
                match update.download(|_, _| {}, || {}).await {
                    Ok(bytes) => state.set_ready(update, bytes),
                    Err(_) => state.set_state("error", None),
                }
            }
            Ok(None) => state.set_state("idle", None),
            Err(_) => state.set_state("error", None),
        }
    });
}

/// `UPDATE_STAGED_PERCENT` like Electron: missing/bogus means everyone, and a
/// dice roll above the percentage skips this launch.
fn staging_skips() -> bool {
    let raw = std::env::var("UPDATE_STAGED_PERCENT").unwrap_or_default();
    let percent = match raw.trim().parse::<f64>() {
        Ok(value) if value.is_finite() => value.clamp(0.0, 100.0).round(),
        _ => 100.0,
    };
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.subsec_nanos())
        .unwrap_or(0);
    let dice = (nanos % 10_000) as f64 / 100.0;
    dice > percent
}

#[cfg(not(windows))]
fn secure_storage_unavailable() -> CoreError {
    CoreError::Invalid("Secure storage is not available on this PC".to_string())
}

/// Documents are text, styles and embedded pictures. Whatever a customer name
/// or a note may contain, a page being printed loads nothing from a network or
/// from this PC.
fn isolated(html: &str) -> String {
    const POLICY: &str = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:\">";
    let lower = html.to_ascii_lowercase();
    let after = |tag: &str| -> Option<usize> {
        let start = lower.find(tag)?;
        Some(start + lower[start..].find('>')? + 1)
    };
    // As early as the document allows: a policy only covers what follows it.
    let at = after("<head")
        .filter(|at| !lower[..*at].contains("<body"))
        .or_else(|| after("<html"))
        .or_else(|| after("<!doctype"))
        .unwrap_or(0);
    format!("{}{POLICY}{}", &html[..at], &html[at..])
}

impl TauriHost {
    /// A file dialog that belongs to the app window: it stays in front, and
    /// the window behind it waits.
    fn file_dialog(&self) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
        let dialog = self.app.dialog().file();
        match self.app.get_webview_window("main") {
            Some(window) => dialog.set_parent(&window),
            None => dialog,
        }
    }

    /// `print_html` for the `system` method (D12): render the document to a
    /// PDF, drop it in the print-jobs folder and open it with the system
    /// viewer, answering `openedExternally`. When rendering or opening fails,
    /// fall back to today's browser-HTML path so printing still works.
    fn print_html_system(&mut self, html: &str, title: Option<&str>) -> PrintOutcome {
        if let Ok(bytes) = self.render_pdf(html) {
            let millis = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_millis());
            let path = std::env::temp_dir()
                .join(SYSTEM_PRINT_DIR)
                .join(print_file_name(title, millis));
            prune_print_jobs(&std::env::temp_dir().join(SYSTEM_PRINT_DIR));
            let write = std::fs::create_dir_all(path.parent().unwrap_or_else(|| Path::new("")))
                .and_then(|()| std::fs::write(&path, bytes));
            if write.is_ok() {
                let error = self.open_path(&path);
                return PrintOutcome {
                    success: error.is_empty(),
                    failure_reason: error,
                    external: true,
                };
            }
        }
        self.print_html_browser(html)
    }

    /// Today's print path: write the HTML to a temp file and hand it to the
    /// default browser through the opener.
    fn print_html_browser(&mut self, html: &str) -> PrintOutcome {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis());
        let path =
            std::env::temp_dir().join(format!("erp-print-{}-{millis}.html", std::process::id()));
        if let Err(error) = std::fs::write(&path, isolated(html)) {
            return PrintOutcome {
                success: false,
                failure_reason: error.to_string(),
                external: false,
            };
        }
        let error = self.open_path(&path);
        if error.is_empty() {
            PrintOutcome {
                success: true,
                failure_reason: String::new(),
                external: true,
            }
        } else {
            PrintOutcome {
                success: false,
                failure_reason: error,
                external: false,
            }
        }
    }
}

/// The viewer may still hold a recent file, so jobs stay for a day.
fn prune_print_jobs(dir: &Path) {
    const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|time| time.elapsed().is_ok_and(|age| age > MAX_AGE));
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// File-name-safe version of a document title ("INV-017/2026" →
/// "INV-017-2026"), mirroring `printFileName` in `offscreen.ts`.
fn print_file_name(title: Option<&str>, now_millis: u128) -> String {
    let mut base: String = title
        .unwrap_or("document")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '.' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    while base.contains("--") {
        base = base.replace("--", "-");
    }
    let trimmed = base
        .trim_start_matches(['-', '.', ' '])
        .trim_end_matches(['-', '.', ' ']);
    let base = if trimmed.is_empty() {
        "document"
    } else {
        &trimmed[..trimmed.len().min(80)]
    };
    format!("{base}-{now_millis}.pdf")
}

impl Host for TauriHost {
    fn pick_folder(&mut self) -> Option<PathBuf> {
        self.file_dialog()
            .blocking_pick_folder()
            .and_then(|path| path.into_path().ok())
    }

    fn pick_backup_file(&mut self) -> Option<PathBuf> {
        self.file_dialog()
            .add_filter("CodeWorks ERP backup", &["erpbak"])
            .blocking_pick_file()
            .and_then(|path| path.into_path().ok())
    }

    fn request_restart(&mut self) {
        let app = self.app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(250));
            app.restart();
        });
    }

    fn sealing_available(&self) -> bool {
        cfg!(windows)
    }

    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, CoreError> {
        #[cfg(windows)]
        {
            erp_core::host::dpapi_seal(plain)
        }
        #[cfg(not(windows))]
        {
            let _ = plain;
            Err(secure_storage_unavailable())
        }
    }

    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, CoreError> {
        #[cfg(windows)]
        {
            erp_core::host::dpapi_unseal(sealed)
        }
        #[cfg(not(windows))]
        {
            let _ = sealed;
            Err(secure_storage_unavailable())
        }
    }

    fn pick_open_file(&mut self, filters: &[FileFilter]) -> Option<PathBuf> {
        let mut dialog = self.file_dialog();
        for filter in filters {
            let extensions: Vec<&str> = filter.extensions.iter().map(String::as_str).collect();
            dialog = dialog.add_filter(&filter.name, &extensions);
        }
        dialog
            .blocking_pick_file()
            .and_then(|path| path.into_path().ok())
    }

    fn pick_save_path(&mut self, default_path: &str, filters: &[FileFilter]) -> Option<PathBuf> {
        let mut dialog = self.file_dialog();
        for filter in filters {
            let extensions: Vec<&str> = filter.extensions.iter().map(String::as_str).collect();
            dialog = dialog.add_filter(&filter.name, &extensions);
        }
        if !default_path.is_empty() {
            let path = Path::new(default_path);
            if let Some(name) = path.file_name() {
                dialog = dialog.set_file_name(name.to_string_lossy());
            }
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    dialog = dialog.set_directory(parent);
                }
            }
        }
        dialog
            .blocking_save_file()
            .and_then(|path| path.into_path().ok())
    }

    fn open_path(&mut self, path: &Path) -> String {
        match self
            .app
            .opener()
            .open_path(path.to_string_lossy().into_owned(), None::<&str>)
        {
            Ok(()) => String::new(),
            Err(error) => error.to_string(),
        }
    }

    fn render_pdf(&mut self, html: &str) -> Result<Vec<u8>, PdfFailure> {
        #[cfg(windows)]
        {
            webview2::render_pdf(&self.app, &isolated(html))
        }
        #[cfg(not(windows))]
        {
            let _ = html;
            Err(PdfFailure::Printer(
                "PDF rendering needs Windows".to_string(),
            ))
        }
    }

    fn print_html(&mut self, html: &str, title: Option<&str>, method: PrintMethod) -> PrintOutcome {
        match method {
            // One way to print here: the PDF opens in the system's own viewer.
            PrintMethod::System | PrintMethod::Dialog => self.print_html_system(html, title),
        }
    }

    fn downloads_dir(&self) -> Option<PathBuf> {
        self.app.path().download_dir().ok()
    }

    fn http_get(&mut self, url: &str) -> Result<HttpResponse, String> {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(10))
            .build();
        let response = match agent.get(url).call() {
            Ok(response) => response,
            Err(ureq::Error::Status(_status, response)) => response,
            Err(error) => return Err(error.to_string()),
        };
        let status = response.status();
        let mut body = String::new();
        response
            .into_reader()
            .take(MAX_HTTP_BODY_BYTES + 1)
            .read_to_string(&mut body)
            .map_err(|error| error.to_string())?;
        if body.len() as u64 > MAX_HTTP_BODY_BYTES {
            return Err("response body exceeds 1 MiB".to_string());
        }
        Ok(HttpResponse { status, body })
    }

    fn send_mail(&mut self, mail: &OutgoingMail) -> Result<(), String> {
        mail::send(mail)
    }

    fn update_status(&mut self) -> (String, Option<String>) {
        self.updater.status()
    }

    fn install_update(&mut self) -> Result<(), String> {
        let Some((update, bytes)) = self.updater.take_ready() else {
            return Err("not ready".to_string());
        };
        if let Err(error) = update.install(&bytes) {
            // Keep the download, so the button can be pressed again.
            self.updater.set_ready(update, bytes);
            return Err(error.to_string());
        }
        let app = self.app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(250));
            app.restart();
        });
        Ok(())
    }
}

/// PDF rendering in a hidden WebView2 window, Windows only.
#[cfg(windows)]
mod webview2 {
    use super::PDF_TIMEOUT;
    use base64ct::{Base64, Encoding};
    use erp_core::host::PdfFailure;
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
    use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::HSTRING;

    /// A4 portrait in inches.
    const A4_WIDTH_INCHES: f64 = 8.27;
    const A4_HEIGHT_INCHES: f64 = 11.69;

    /// Render `html` to PDF bytes (D12): write the HTML to a temp file, load
    /// it in a hidden `WebviewWindow`, wait for the page to load, then through
    /// `with_webview` call `ICoreWebView2_7::PrintToPdf` to another temp file,
    /// read the bytes back and close the window. The whole job must finish
    /// within [`PDF_TIMEOUT`]; any COM or load error becomes `Printer`.
    pub fn render_pdf(app: &AppHandle, html: &str) -> Result<Vec<u8>, PdfFailure> {
        let started = Instant::now();
        let dir = temp_job_dir();
        let result = render_document(app, html, &dir, started);
        let _ = std::fs::remove_dir_all(&dir);
        result
    }

    fn render_document(
        app: &AppHandle,
        html: &str,
        dir: &Path,
        started: Instant,
    ) -> Result<Vec<u8>, PdfFailure> {
        let html_path = dir.join("document.html");
        write_document(&html_path, html)?;
        let url = tauri::Url::from_file_path(&html_path)
            .map_err(|_| PdfFailure::Load("could not address the print document".to_string()))?;

        // Page-load gate (D12): the document must finish loading before
        // printing. Tauri's on_page_load hook maps to WebView2's
        // NavigationCompleted, so it fires once the temp document's DOM is
        // ready; the builder hook signals it through the load channel.
        let (loaded_tx, loaded_rx) = mpsc::channel::<Result<(), String>>();
        let load_signal = std::sync::Mutex::new(Some(loaded_tx));
        let profile = app.state::<crate::window::Profile>();
        let document = url.clone();
        // Closing a window frees its name a moment later, so each job has its own.
        static JOB: AtomicU64 = AtomicU64::new(0);
        let label = format!("erp-pdf-render-{}", JOB.fetch_add(1, Ordering::Relaxed));
        let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
            .title("ERP PDF export")
            .visible(false)
            .skip_taskbar(true)
            // A document is text and pictures: no scripts, no other pages.
            .disable_javascript()
            .on_navigation(move |target| *target == document)
            .additional_browser_args(&profile.browser_args)
            .on_page_load(move |_window, payload| {
                if payload.event() == tauri::webview::PageLoadEvent::Finished {
                    if let Ok(mut guard) = load_signal.lock() {
                        if let Some(tx) = guard.take() {
                            let _ = tx.send(Ok(()));
                        }
                    }
                }
            });
        if let Some(folder) = &profile.folder {
            builder = builder.data_directory(folder.clone());
        }
        let window = builder
            .build()
            .map_err(|error| PdfFailure::Load(error.to_string()))?;

        let outcome = print_loaded_document(&window, started, &loaded_rx);
        let _ = window.destroy();
        outcome
    }

    /// Print the loaded document. The page-load signal and the `PrintToPdf`
    /// completion both arrive as channel messages; the remaining budget is
    /// the timeout window, and a late or missing signal becomes `Timeout`.
    fn print_loaded_document(
        window: &tauri::WebviewWindow,
        started: Instant,
        loaded_rx: &mpsc::Receiver<Result<(), String>>,
    ) -> Result<Vec<u8>, PdfFailure> {
        wait_for(loaded_rx, started)?;

        // `with_webview` runs on the webview's UI thread, where WebView2
        // wants to be called; the completed handler reports back on the
        // print channel.
        let (printed_tx, printed_rx) = mpsc::channel::<Result<Vec<u8>, String>>();
        window
            .with_webview(move |webview| {
                // The handler reports once the PDF is ready; an error here
                // means printing never started.
                if let Err(message) = print_in_webview(&webview, printed_tx.clone()) {
                    let _ = printed_tx.send(Err(message));
                }
            })
            .map_err(|error| PdfFailure::Printer(error.to_string()))?;
        wait_for(&printed_rx, started)
    }

    /// The browser's own print-to-PDF. `preferCSSPageSize` makes the paper size
    /// and orientation chosen in the document designer count (WebView2's
    /// `PrintToPdf` ignores them); a document that names none is A4.
    fn print_in_webview(
        webview: &tauri::webview::PlatformWebview,
        printed: mpsc::Sender<Result<Vec<u8>, String>>,
    ) -> Result<(), String> {
        let options = serde_json::json!({
            "printBackground": true,
            "preferCSSPageSize": true,
            "paperWidth": A4_WIDTH_INCHES,
            "paperHeight": A4_HEIGHT_INCHES,
        });
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
            move |error: windows::core::Result<()>, answer: String| -> windows::core::Result<()> {
                let outcome = error
                    .map_err(|error| error.to_string())
                    .and_then(|()| pdf_bytes(&answer));
                let _ = printed.send(outcome);
                Ok(())
            },
        ));
        unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| {
                    core.CallDevToolsProtocolMethod(
                        &HSTRING::from("Page.printToPDF"),
                        &HSTRING::from(options.to_string()),
                        &handler,
                    )
                })
                .map_err(|error| error.to_string())
        }
    }

    /// The PDF in the answer: `{ "data": "<base64>" }`.
    fn pdf_bytes(answer: &str) -> Result<Vec<u8>, String> {
        let answer: serde_json::Value =
            serde_json::from_str(answer).map_err(|error| error.to_string())?;
        let data = answer
            .get("data")
            .and_then(serde_json::Value::as_str)
            .ok_or("the browser returned no PDF")?;
        let bytes = Base64::decode_vec(data).map_err(|error| error.to_string())?;
        if bytes.starts_with(b"%PDF-") {
            Ok(bytes)
        } else {
            Err("the browser returned something else than a PDF".to_string())
        }
    }

    /// Wait for one channel message inside the remaining budget.
    fn wait_for<T>(
        receiver: &mpsc::Receiver<Result<T, String>>,
        started: Instant,
    ) -> Result<T, PdfFailure> {
        let remaining = PDF_TIMEOUT
            .checked_sub(started.elapsed())
            .unwrap_or(Duration::from_secs(0));
        match receiver.recv_timeout(remaining) {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(message)) => Err(PdfFailure::Printer(message)),
            Err(_) => Err(PdfFailure::Timeout),
        }
    }

    fn write_document(path: &Path, html: &str) -> Result<(), PdfFailure> {
        // The job folder is new for every document.
        let folder = path.parent().map_or(Ok(()), std::fs::create_dir_all);
        let write = folder
            .and_then(|()| std::fs::File::create(path))
            .and_then(|mut file| file.write_all(html.as_bytes()).and_then(|()| file.flush()));
        write.map_err(|error| PdfFailure::Printer(error.to_string()))
    }

    fn temp_job_dir() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos());
        std::env::temp_dir().join(format!("erp-pdf-{}-{nanos}", std::process::id()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn print_file_names_are_safe_and_never_empty() {
        for (title, expected) in [
            (Some("INV-017/2026"), "INV-017-2026-5.pdf"),
            (Some("../..\\x"), "x-5.pdf"),
            (Some("領収書"), "document-5.pdf"),
            (None, "document-5.pdf"),
        ] {
            assert_eq!(print_file_name(title, 5), expected);
        }
        let long = "a".repeat(300);
        assert_eq!(print_file_name(Some(&long), 5).len(), 80 + "-5.pdf".len());
    }

    #[test]
    fn a_printed_page_gets_its_policy_before_anything_can_load() {
        for (html, before) in [
            (
                "<!DOCTYPE html><html><head lang='x'><style></style></head>",
                "<!DOCTYPE html><html><head lang='x'>",
            ),
            (
                "<!doctype html><style>a{}</style><h1>x</h1>",
                "<!doctype html>",
            ),
            ("<h1>x</h1>", ""),
            ("<html><body><head></body></html>", "<html>"),
            ("İ<html><p>é</p>", "İ<html>"),
        ] {
            let page = isolated(html);
            assert!(
                page.starts_with(&format!("{before}<meta http-equiv")),
                "{page}"
            );
        }
    }

    #[test]
    fn an_unconfigured_build_never_updates() {
        let state = UpdaterState::new(false);
        assert_eq!(state.status(), ("disabled".to_string(), None));
        assert!(state.take_ready().is_none());
        assert_eq!(state.status().0, "disabled");
        assert_eq!(UpdaterState::new(true).status().0, "idle");
    }
}
