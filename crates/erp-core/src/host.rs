//! Platform services the core cannot do by itself: file dialogs, restarting
//! the shell and Windows-protected storage. Tests and the bridge install a
//! stand-in; the Tauri app installs the real one.

use std::path::{Path, PathBuf};

use crate::dispatch::Core;
use crate::error::CoreError;
use crate::mail::OutgoingMail;

/// One file-dialog filter: a display name and the extensions it accepts.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct FileFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

/// How `print_html` should print: through the system print dialog or Tauri's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrintMethod {
    System,
    Dialog,
}

/// Why the host could not render a PDF.
#[derive(Debug, Clone)]
pub enum PdfFailure {
    /// The document could not be loaded (TS: openDocument threw) -> reason 'error'.
    Load(String),
    /// Rendering failed (TS: printToPDF rejected) -> reason 'no_printers' + HTML fallback.
    Printer(String),
    /// Rendering did not finish in time -> reason 'pdf_timeout' + HTML fallback.
    Timeout,
}

/// One HTTP answer from the shell: the transport is the host's job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

/// Result of handing an HTML document to the host for printing.
#[derive(Debug, Clone)]
pub struct PrintOutcome {
    pub success: bool,
    pub failure_reason: String,
    pub external: bool,
}

/// The shell services a [`Core`] may call.
pub trait Host: Send {
    fn pick_folder(&mut self) -> Option<PathBuf>;
    fn pick_backup_file(&mut self) -> Option<PathBuf>;
    fn request_restart(&mut self);
    fn sealing_available(&self) -> bool;
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, CoreError>;
    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, CoreError>;
    fn pick_open_file(&mut self, filters: &[FileFilter]) -> Option<PathBuf>;
    fn pick_save_path(&mut self, default_path: &str, filters: &[FileFilter]) -> Option<PathBuf>;
    /// '' when the file opened, else the error text (Electron `shell.openPath` contract).
    fn open_path(&mut self, path: &Path) -> String;
    fn render_pdf(&mut self, html: &str) -> Result<Vec<u8>, PdfFailure>;
    fn print_html(&mut self, html: &str, title: Option<&str>, method: PrintMethod) -> PrintOutcome;
    /// The user's Downloads folder, used for the Save dialog's default path.
    fn downloads_dir(&self) -> Option<PathBuf>;
    /// GET a URL through the shell's HTTP client. No client -> `not_configured`.
    fn http_get(&mut self, _url: &str) -> Result<HttpResponse, String> {
        Err("not_configured".to_string())
    }
    /// Send one email through the shell's SMTP client. No transport -> `not_configured`.
    fn send_mail(&mut self, _mail: &OutgoingMail) -> Result<(), String> {
        Err("not_configured".to_string())
    }
    /// The updater state and its downloaded version, if any.
    fn update_status(&mut self) -> (String, Option<String>) {
        ("disabled".to_string(), None)
    }
    /// Install the downloaded update and restart the shell.
    fn install_update(&mut self) -> Result<(), String> {
        Err("not ready".to_string())
    }
}

/// Host used on headless machines and in the parity bridge before a real one
/// is installed: no dialogs, no restart, no secure storage.
pub struct NoHost;

fn secure_storage_unavailable() -> CoreError {
    CoreError::Invalid("Secure storage is not available on this PC".to_string())
}

impl Host for NoHost {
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
        Err(secure_storage_unavailable())
    }

    fn unseal(&self, _sealed: &[u8]) -> Result<Vec<u8>, CoreError> {
        Err(secure_storage_unavailable())
    }

    fn pick_open_file(&mut self, _filters: &[FileFilter]) -> Option<PathBuf> {
        None
    }

    fn pick_save_path(&mut self, _default_path: &str, _filters: &[FileFilter]) -> Option<PathBuf> {
        None
    }

    fn open_path(&mut self, _path: &Path) -> String {
        "Opening files is not available".to_string()
    }

    fn render_pdf(&mut self, _html: &str) -> Result<Vec<u8>, PdfFailure> {
        Err(PdfFailure::Load("No PDF renderer is available".to_string()))
    }

    fn print_html(
        &mut self,
        _html: &str,
        _title: Option<&str>,
        _method: PrintMethod,
    ) -> PrintOutcome {
        PrintOutcome {
            success: false,
            failure_reason: "Printing is not available".to_string(),
            external: false,
        }
    }

    fn downloads_dir(&self) -> Option<PathBuf> {
        None
    }
}

impl Core {
    /// Install the shell host used by dialogs, restarting and secure storage.
    pub fn set_host(&mut self, host: Box<dyn Host>) {
        self.host = host;
    }
}

#[cfg(windows)]
fn dpapi(input: &[u8], seal: bool) -> Result<Vec<u8>, CoreError> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let unavailable =
        || CoreError::Invalid("Secure storage is not available on this PC".to_string());
    let length = u32::try_from(input.len()).map_err(|_| unavailable())?;
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: length,
        pbData: input.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    // SAFETY: both blobs point at valid memory for the duration of the call;
    // the description, entropy, reserved and prompt pointers are null, which
    // DPAPI accepts. DPAPI writes the owned output blob on success.
    let ok = unsafe {
        if seal {
            CryptProtectData(
                &in_blob,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        } else {
            CryptUnprotectData(
                &in_blob,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        }
    };
    if ok == 0 {
        return Err(unavailable());
    }

    // SAFETY: on success DPAPI allocated `out_blob.pbData` with `cbData` bytes
    // through LocalAlloc; copy them out, then hand the allocation back.
    let bytes = unsafe {
        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let copy = slice.to_vec();
        LocalFree(out_blob.pbData.cast());
        copy
    };
    Ok(bytes)
}

/// Encrypt `plain` with the current Windows user's DPAPI key.
#[cfg(windows)]
pub fn dpapi_seal(plain: &[u8]) -> Result<Vec<u8>, CoreError> {
    dpapi(plain, true)
}

/// Decrypt `sealed`, produced by [`dpapi_seal`] for the same Windows user.
#[cfg(windows)]
pub fn dpapi_unseal(sealed: &[u8]) -> Result<Vec<u8>, CoreError> {
    dpapi(sealed, false)
}
