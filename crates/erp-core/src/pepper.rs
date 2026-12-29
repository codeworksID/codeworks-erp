//! Install pepper file - the per-install secret mixed into every password hash.
//!
//! Layout of `<dir>/auth-pepper.bin`: one marker byte followed by the pepper.
//! `P` stores it as UTF-8 text; `D` stores it sealed by a [`PepperSealer`]
//! (DPAPI on Windows). On first use the file is created with 32 random
//! bytes rendered as 64 lowercase hex characters, owner-read/write only.
//! A damaged file is an error: silently minting a new pepper would lock
//! every existing account out.

use std::fs;
use std::io::Write;
use std::path::Path;

use rand::rngs::OsRng;
use rand::RngCore;

use crate::error::CoreError;

/// File name inside the install data directory.
pub const PEPPER_FILE_NAME: &str = "auth-pepper.bin";

/// Marker byte in front of the plain pepper text.
const MARKER: u8 = b'P';

/// Marker byte in front of sealed pepper bytes.
const SEALED_MARKER: u8 = b'D';

/// A machine-local protector for the install pepper (DPAPI on Windows).
pub trait PepperSealer {
    /// Whether this machine can seal and unseal.
    fn available(&self) -> bool;
    /// Protect the plain pepper text.
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String>;
    /// Recover the plain pepper text from [`Self::seal`] output.
    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, String>;
}

/// Returns the pepper stored next to the database, creating it on first use.
pub fn load_or_create_install_pepper(dir: &std::path::Path) -> Result<String, CoreError> {
    let path = dir.join(PEPPER_FILE_NAME);
    if path.exists() {
        let raw = fs::read(&path)?;
        return parse_pepper(&raw);
    }

    fs::create_dir_all(dir)?;
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    let pepper = hex::encode(bytes);

    let mut content = Vec::with_capacity(1 + pepper.len());
    content.push(MARKER);
    content.extend_from_slice(pepper.as_bytes());
    write_private(&path, &content)?;

    Ok(pepper)
}

/// Returns the pepper, sealing a new or plain file when the machine supports it.
///
/// A plain `P` file is rewritten as `D` + sealed bytes in place (temporary file
/// then rename) and keeps its pepper. A sealed file that cannot be unsealed, or
/// one seen on a machine without sealing support, is an error and stays intact.
pub fn load_or_create_install_pepper_sealed(
    dir: &Path,
    sealer: &dyn PepperSealer,
) -> Result<String, CoreError> {
    let path = dir.join(PEPPER_FILE_NAME);
    if path.exists() {
        let raw = fs::read(&path)?;
        return match raw.first().copied() {
            Some(SEALED_MARKER) => {
                if !sealer.available() {
                    return Err(unseal_error());
                }
                let plain = sealer.unseal(&raw[1..]).map_err(|_| unseal_error())?;
                String::from_utf8(plain).map_err(|_| unseal_error())
            }
            Some(MARKER) => {
                let pepper = parse_pepper(&raw)?;
                if !sealer.available() {
                    return Ok(pepper);
                }
                let sealed = sealer.seal(pepper.as_bytes()).map_err(|_| seal_error())?;
                write_sealed(&path, &sealed)?;
                Ok(pepper)
            }
            _ => parse_pepper(&raw),
        };
    }

    fs::create_dir_all(dir)?;
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    let pepper = hex::encode(bytes);

    let content = if sealer.available() {
        let sealed = sealer.seal(pepper.as_bytes()).map_err(|_| seal_error())?;
        sealed_content(&sealed)
    } else {
        plain_content(&pepper)
    };
    write_private(&path, &content)?;

    Ok(pepper)
}

fn unseal_error() -> CoreError {
    CoreError::Invalid("install pepper could not be unsealed".to_string())
}

fn seal_error() -> CoreError {
    CoreError::Invalid("install pepper could not be sealed".to_string())
}

fn plain_content(pepper: &str) -> Vec<u8> {
    let mut content = Vec::with_capacity(1 + pepper.len());
    content.push(MARKER);
    content.extend_from_slice(pepper.as_bytes());
    content
}

fn sealed_content(sealed: &[u8]) -> Vec<u8> {
    let mut content = Vec::with_capacity(1 + sealed.len());
    content.push(SEALED_MARKER);
    content.extend_from_slice(sealed);
    content
}

/// Put the pepper of a restored backup in place. It is plain text until the
/// next start seals it for this PC.
pub fn write_install_pepper(dir: &Path, pepper: &str) -> Result<(), CoreError> {
    parse_pepper(&plain_content(pepper))?;
    replace(&dir.join(PEPPER_FILE_NAME), &plain_content(pepper))
}

/// Write `D` + `sealed` over the pepper file.
fn write_sealed(path: &Path, sealed: &[u8]) -> Result<(), CoreError> {
    replace(path, &sealed_content(sealed))
}

/// Write to a temporary file, then rename: the old content or the new one,
/// never half of either.
fn replace(path: &Path, content: &[u8]) -> Result<(), CoreError> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = std::path::PathBuf::from(tmp);
    // A previous migration may have been interrupted between writing the
    // temporary file and renaming it; drop the leftover and start clean.
    let _ = fs::remove_file(&tmp);
    if let Err(error) = write_private(&tmp, content) {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    if let Err(error) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(error.into());
    }
    Ok(())
}

/// Validate `P` + non-empty UTF-8.
fn parse_pepper(raw: &[u8]) -> Result<String, CoreError> {
    if raw.len() < 2 {
        return Err(CoreError::Invalid(
            "install pepper file is too short".to_string(),
        ));
    }
    if raw[0] != MARKER {
        return Err(CoreError::Invalid(
            "install pepper file has an invalid marker".to_string(),
        ));
    }
    let text = std::str::from_utf8(&raw[1..])
        .map_err(|_| CoreError::Invalid("install pepper file is not UTF-8".to_string()))?;
    Ok(text.to_string())
}

/// Create the file with owner-only permissions (Unix) and write `content`.
fn write_private(path: &Path, content: &[u8]) -> Result<(), CoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(content)?;
        // On the disk before anything relies on it: without it nobody signs in.
        file.sync_all()?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)?;
        file.write_all(content)?;
        // On the disk before anything relies on it: without it nobody signs in.
        file.sync_all()?;
        Ok(())
    }
}
