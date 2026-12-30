//! Printing to PDF through WebKit.
//!
//! WebKit takes the paper from the print job, and only newer versions also read
//! the document's `@page` rule. So the rule is taken out of the document and
//! applied to the job: the same result on every macOS.

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::mpsc;

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, ProtocolObject};
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSPrintInfo, NSPrintJobSavingURL, NSPrintOperation, NSPrintSaveJob, NSPrintingPaginationMode,
    NSWindow,
};
use objc2_foundation::{NSCopying, NSObject, NSSize, NSString, NSURL};
use objc2_web_kit::WKWebView;

const POINTS_PER_MM: f64 = 72.0 / 25.4;

/// WebKit prints a CSS inch as 0.8 * 96 points. This makes it 72 again. The
/// scaling factor of the print job would do that too, but it leaves the lines
/// as short as before. The padding keeps borders at the right edge, which
/// rounding would cut off. The space below the last line goes, because WebKit
/// starts an empty page for it when it does not fit; this style comes last in
/// the body, so the line before it is the second last.
const TRUE_SIZE: &str = "<style>html{zoom:0.9375;padding-right:2px}\
    body,body>:nth-last-child(2){margin-bottom:0!important}</style>";

/// The sheet a document asks for, in points.
#[derive(Debug, Clone, PartialEq)]
pub struct Paper {
    width: f64,
    height: f64,
    /// Top, right, bottom, left.
    margins: [f64; 4],
}

impl Default for Paper {
    /// What WebView2 uses for a document that names nothing: A4, 0.4 inch.
    fn default() -> Self {
        Paper {
            width: 595.0,
            height: 842.0,
            margins: [28.8; 4],
        }
    }
}

/// The document in its true size and without its `@page` rule, and the paper
/// that rule describes.
pub fn paper(html: &str) -> (String, Paper) {
    let mut paper = Paper::default();
    // Only in the style sheet: a note may say "@page" too.
    let rule = html.find("<style").and_then(|style| {
        let end = style + html[style..].find("</style")?;
        let start = style + html[style..end].find("@page")?;
        let open = start + html[start..end].find('{')?;
        let close = open + html[open..end].find('}')?;
        Some((start, open, close))
    });
    let Some((start, open, close)) = rule else {
        return (format!("{html}{TRUE_SIZE}"), paper);
    };
    for declaration in html[open + 1..close].split(';') {
        let Some((name, value)) = declaration.split_once(':') else {
            continue;
        };
        let words: Vec<&str> = value.split_whitespace().collect();
        match name.trim() {
            "size" => {
                if let Some((width, height)) = sheet_size(&words) {
                    (paper.width, paper.height) = (width, height);
                }
            }
            "margin" => {
                let sides: Option<Vec<f64>> = words.iter().map(|word| length(word)).collect();
                match sides.as_deref() {
                    Some(&[all]) => paper.margins = [all; 4],
                    Some(&[y, x]) => paper.margins = [y, x, y, x],
                    Some(&[top, x, bottom]) => paper.margins = [top, x, bottom, x],
                    Some(&[top, right, bottom, left]) => {
                        paper.margins = [top, right, bottom, left];
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    let html = format!("{}{}{TRUE_SIZE}", &html[..start], &html[close + 1..]);
    (html, paper)
}

/// The names the document designer offers. Anything else is not valid CSS there
/// ("80mm auto") and leaves the paper as it is, like in WebView2.
fn sheet_size(words: &[&str]) -> Option<(f64, f64)> {
    let (width, height) = match words.first()?.to_ascii_lowercase().as_str() {
        "a4" => (595.0, 842.0),
        "a5" => (420.0, 595.0),
        "letter" => (612.0, 792.0),
        "legal" => (612.0, 1008.0),
        _ => return None,
    };
    match words.get(1) {
        Some(&"landscape") => Some((height, width)),
        Some(&"portrait") | None => Some((width, height)),
        Some(_) => None,
    }
}

fn length(word: &str) -> Option<f64> {
    if word == "0" {
        return Some(0.0);
    }
    word.strip_suffix("mm")?
        .parse::<f64>()
        .ok()
        .filter(|millimetres| *millimetres >= 0.0)
        .map(|millimetres| millimetres * POINTS_PER_MM)
}

struct Job {
    file: PathBuf,
    printed: mpsc::Sender<Result<Vec<u8>, String>>,
}

define_class!(
    // SAFETY: NSObject has no rules for subclasses, and this one has no Drop.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "ErpPdfJob"]
    #[ivars = Job]
    struct PdfJob;

    impl PdfJob {
        #[unsafe(method(printOperationDidRun:success:contextInfo:))]
        fn did_run(&self, _operation: &NSPrintOperation, success: Bool, context: *mut c_void) {
            // SAFETY: `print` gave this object away as the context, once. It goes
            // when this call has returned.
            if let Some(job) = unsafe { Retained::from_raw(context.cast::<PdfJob>()) } {
                let _ = Retained::autorelease_ptr(job);
            }
            let job = self.ivars();
            let outcome = if success.as_bool() {
                std::fs::read(&job.file).map_err(|error| error.to_string())
            } else {
                Err("macOS could not print the document".to_string())
            };
            let _ = job.printed.send(outcome.and_then(|bytes| {
                if bytes.starts_with(b"%PDF-") {
                    Ok(bytes)
                } else {
                    Err("macOS returned something else than a PDF".to_string())
                }
            }));
        }
    }
);

impl PdfJob {
    fn new(main: MainThreadMarker, job: Job) -> Retained<Self> {
        let this = Self::alloc(main).set_ivars(job);
        // SAFETY: NSObject's own `init`.
        unsafe { msg_send![super(this), init] }
    }
}

/// Save the loaded document to `file` as a paged PDF. No panel is shown and no
/// printer is needed.
pub fn print(
    webview: &tauri::webview::PlatformWebview,
    paper: &Paper,
    file: &Path,
    printed: mpsc::Sender<Result<Vec<u8>, String>>,
) -> Result<(), String> {
    let main = MainThreadMarker::new().ok_or("printing needs the main thread")?;
    // SAFETY: Tauri hands out its live WKWebView and NSWindow on the main thread.
    let (view, window) = unsafe {
        (
            webview.inner().cast::<WKWebView>().as_ref(),
            webview.ns_window().cast::<NSWindow>().as_ref(),
        )
    };
    let (view, window) = view.zip(window).ok_or("the print window is gone")?;

    let info = NSPrintInfo::new();
    info.setPaperSize(NSSize::new(paper.width, paper.height));
    let [top, right, bottom, left] = paper.margins;
    info.setTopMargin(top);
    info.setRightMargin(right);
    info.setBottomMargin(bottom);
    info.setLeftMargin(left);
    info.setHorizontallyCentered(false);
    info.setVerticallyCentered(false);
    info.setHorizontalPagination(NSPrintingPaginationMode::Automatic);
    info.setVerticalPagination(NSPrintingPaginationMode::Automatic);
    let url = NSURL::fileURLWithPath(&NSString::from_str(&file.to_string_lossy()));
    // SAFETY: a URL is what this key takes.
    unsafe {
        info.setJobDisposition(NSPrintSaveJob);
        let url: &AnyObject = url.as_ref();
        let key: &ProtocolObject<dyn NSCopying> = ProtocolObject::from_ref(NSPrintJobSavingURL);
        info.dictionary().setObject_forKey(url, key);
    }

    // SAFETY: `did_run` has the signature AppKit documents for this selector, and
    // the context keeps the delegate alive until then.
    unsafe {
        let operation = view.printOperationWithPrintInfo(&info);
        operation.setShowsPrintPanel(false);
        operation.setShowsProgressPanel(false);
        // WebKit's print view starts out empty, and an empty view prints nothing.
        if let Some(pages) = operation.view() {
            pages.setFrame(view.bounds());
        }
        let job = PdfJob::new(
            main,
            Job {
                file: file.to_path_buf(),
                printed,
            },
        );
        let delegate = Retained::into_raw(job);
        operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
            window,
            Some((*delegate).as_ref()),
            Some(sel!(printOperationDidRun:success:contextInfo:)),
            delegate.cast(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_rule_moves_from_the_document_to_the_job() {
        let page = |rule: &str| paper(&format!("<style>a{{}} {rule} b{{}}</style><p>@page</p>"));
        let (html, sheet) = page("@page { size: A4 landscape;\n margin: 12mm 15mm 15mm 20mm; }");
        assert_eq!(
            html,
            format!("<style>a{{}}  b{{}}</style><p>@page</p>{TRUE_SIZE}")
        );
        assert_eq!((sheet.width, sheet.height), (842.0, 595.0));
        let mm: Vec<i64> = sheet
            .margins
            .iter()
            .map(|side| (side / POINTS_PER_MM).round() as i64)
            .collect();
        assert_eq!(mm, [12, 15, 15, 20]);

        let (_, letter) = page("@page { size: letter portrait; }");
        assert_eq!((letter.width, letter.height), (612.0, 792.0));
        assert_eq!(letter.margins, Paper::default().margins);

        // The till's receipt.
        let (_, receipt) = page("@page { size: 80mm auto; margin: 4mm; }");
        assert_eq!((receipt.width, receipt.height), (595.0, 842.0));
        assert_eq!(receipt.margins, [4.0 * POINTS_PER_MM; 4]);
    }

    #[test]
    fn a_document_without_a_page_rule_is_left_alone() {
        for html in ["<p>@page { size: A5 }</p>", "<style>a{}</style>", ""] {
            assert_eq!(
                paper(html),
                (format!("{html}{TRUE_SIZE}"), Paper::default())
            );
        }
    }
}
