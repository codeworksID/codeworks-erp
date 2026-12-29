//! Secrets locked to this user of this computer: DPAPI on Windows, a key in
//! the login keychain on macOS.

#[cfg(not(windows))]
use erp_core::error::CoreError;

pub const AVAILABLE: bool = cfg!(any(windows, target_os = "macos"));

#[cfg(windows)]
pub use erp_core::host::{dpapi_seal as seal, dpapi_unseal as unseal};

#[cfg(target_os = "macos")]
pub use keychain::{seal, unseal};

#[cfg(not(any(windows, target_os = "macos")))]
pub fn seal(_plain: &[u8]) -> Result<Vec<u8>, CoreError> {
    Err(unavailable())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn unseal(_sealed: &[u8]) -> Result<Vec<u8>, CoreError> {
    Err(unavailable())
}

#[cfg(not(windows))]
fn unavailable() -> CoreError {
    CoreError::Invalid("Secure storage is not available on this PC".to_string())
}

/// One random key lives in the keychain; what it locks (nonce, then AES-256-GCM
/// ciphertext) stays in the app's own files.
#[cfg(target_os = "macos")]
mod keychain {
    use std::sync::Mutex;

    use aes_gcm::aead::rand_core::RngCore;
    use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
    use aes_gcm::{Aes256Gcm, Nonce};
    use erp_core::error::CoreError;
    use security_framework::passwords::{get_generic_password, set_generic_password};

    use super::unavailable;

    /// Development and test runs never touch the key of the installed app.
    const SERVICE: &str = if cfg!(any(debug_assertions, feature = "test-hooks")) {
        "com.codeworks.erp.dev"
    } else {
        "com.codeworks.erp.desktop"
    };
    const ACCOUNT: &str = "CodeWorks ERP";
    const NONCE_LEN: usize = 12;
    /// `errSecItemNotFound`.
    const NOT_FOUND: i32 = -25300;

    /// Read once per run: macOS may ask the person each time.
    static KEY: Mutex<Option<[u8; 32]>> = Mutex::new(None);

    /// `create` only when sealing. A key that went missing cannot be replaced
    /// for reading, and any other error must not overwrite one that is there.
    fn key(create: bool) -> Result<[u8; 32], CoreError> {
        let mut known = KEY.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(key) = *known {
            return Ok(key);
        }
        let stored = match get_generic_password(SERVICE, ACCOUNT) {
            Err(error) if create && error.code() == NOT_FOUND => {
                let mut fresh = [0u8; 32];
                OsRng.fill_bytes(&mut fresh);
                set_generic_password(SERVICE, ACCOUNT, &fresh)
                    .and_then(|()| get_generic_password(SERVICE, ACCOUNT))
            }
            other => other,
        };
        let stored = stored.map_err(|error| {
            crate::log::error(&format!("keychain: {error} ({})", error.code()));
            unavailable()
        })?;
        let key = <[u8; 32]>::try_from(stored.as_slice()).map_err(|_| unavailable())?;
        *known = Some(key);
        Ok(key)
    }

    pub fn seal(plain: &[u8]) -> Result<Vec<u8>, CoreError> {
        seal_with(&key(true)?, plain)
    }

    pub fn unseal(sealed: &[u8]) -> Result<Vec<u8>, CoreError> {
        unseal_with(&key(false)?, sealed)
    }

    fn seal_with(key: &[u8; 32], plain: &[u8]) -> Result<Vec<u8>, CoreError> {
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let locked = Aes256Gcm::new(key.into())
            .encrypt(&nonce, plain)
            .map_err(|_| unavailable())?;
        Ok([nonce.as_slice(), &locked].concat())
    }

    fn unseal_with(key: &[u8; 32], sealed: &[u8]) -> Result<Vec<u8>, CoreError> {
        if sealed.len() < NONCE_LEN {
            return Err(unavailable());
        }
        let (nonce, locked) = sealed.split_at(NONCE_LEN);
        Aes256Gcm::new(key.into())
            .decrypt(Nonce::from_slice(nonce), locked)
            .map_err(|_| unavailable())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_the_same_key_opens_an_unchanged_secret() {
            let sealed = seal_with(&[7; 32], b"pepper").expect("seal");
            assert!(!sealed.windows(6).any(|part| part == b"pepper"));
            assert_eq!(unseal_with(&[7; 32], &sealed).expect("unseal"), b"pepper");
            assert!(unseal_with(&[8; 32], &sealed).is_err());
            let mut changed = sealed.clone();
            *changed.last_mut().expect("bytes") ^= 1;
            assert!(unseal_with(&[7; 32], &changed).is_err());
            assert!(unseal_with(&[7; 32], b"short").is_err());
            assert_ne!(sealed, seal_with(&[7; 32], b"pepper").expect("seal"));
        }
    }
}
