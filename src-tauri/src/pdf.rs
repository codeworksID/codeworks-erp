//! PDF rendering in a hidden window of the system's own browser engine:
//! WebView2 on Windows, WebKit on macOS.

use erp_core::host::PdfFailure;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg_attr(windows, path = "pdf/windows.rs")]
#[cfg_attr(target_os = "macos", path = "pdf/macos.rs")]
mod engine;

/// How long `render_pdf` waits for the whole print job.
const PDF_TIMEOUT: Duration = Duration::from_secs(30);

/// Render `html` to PDF bytes (D12): write the HTML to a temp file, load
/// it in a hidden `WebviewWindow`, wait for the page to load, then through
/// `with_webview` let the platform's engine print it, and close the window.
/// The whole job must finish within [`PDF_TIMEOUT`].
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
    let (html, paper) = engine::paper(html);
    write_document(&html_path, &html)?;
    let url = tauri::Url::from_file_path(&html_path)
        .map_err(|_| PdfFailure::Load("could not address the print document".to_string()))?;

    // Page-load gate (D12): the document must finish loading before
    // printing. Tauri's on_page_load hook fires once the temp document is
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

    let outcome = print_loaded_document(&window, paper, dir, started, &loaded_rx);
    let _ = window.destroy();
    outcome
}

/// Print the loaded document. The page-load signal and the print
/// completion both arrive as channel messages; the remaining budget is
/// the timeout window, and a late or missing signal becomes `Timeout`.
fn print_loaded_document(
    window: &tauri::WebviewWindow,
    paper: engine::Paper,
    dir: &Path,
    started: Instant,
    loaded_rx: &mpsc::Receiver<Result<(), String>>,
) -> Result<Vec<u8>, PdfFailure> {
    wait_for(loaded_rx, started)?;

    // `with_webview` runs on the webview's UI thread, where the engine
    // wants to be called; the completed handler reports back on the
    // print channel.
    let (printed_tx, printed_rx) = mpsc::channel::<Result<Vec<u8>, String>>();
    let file = dir.join("document.pdf");
    window
        .with_webview(move |webview| {
            // The handler reports once the PDF is ready; an error here
            // means printing never started.
            if let Err(message) = engine::print(&webview, &paper, &file, printed_tx.clone()) {
                let _ = printed_tx.send(Err(message));
            }
        })
        .map_err(|error| PdfFailure::Printer(error.to_string()))?;
    wait_for(&printed_rx, started)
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
