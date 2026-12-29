//! Printing to PDF through WebView2.

use std::path::Path;
use std::sync::mpsc;

use base64ct::{Base64, Encoding};
use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
use windows::core::HSTRING;

/// A4 portrait in inches.
const A4_WIDTH_INCHES: f64 = 8.27;
const A4_HEIGHT_INCHES: f64 = 11.69;

/// WebView2 reads the paper from the document's own `@page` rule.
pub struct Paper;

pub fn paper(html: &str) -> (String, Paper) {
    (html.to_string(), Paper)
}

/// The browser's own print-to-PDF. `preferCSSPageSize` makes the paper size
/// and orientation chosen in the document designer count (WebView2's
/// `PrintToPdf` ignores them); a document that names none is A4.
pub fn print(
    webview: &tauri::webview::PlatformWebview,
    _paper: &Paper,
    _file: &Path,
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
