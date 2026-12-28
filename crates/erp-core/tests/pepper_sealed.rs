//! Sealed install pepper (design D13): `load_or_create_install_pepper_sealed`.
//!
//! Covered:
//!   - a new file is sealed (`D` + sealed bytes) when the sealer is available,
//!     plain (`P` + hex) when it is not;
//!   - a sealed file reloads to the same pepper and is not rewritten;
//!   - a plain file is migrated to `D` in place, keeps the same pepper, and
//!     leaves no `.tmp` file behind;
//!   - a sealed file that cannot be unsealed, or a sealed file on a machine
//!     without the sealer, is an error and the file is left untouched;
//!   - the plain function still reads `P` files (bridge path).

use std::cell::Cell;
use std::fs;
use std::path::PathBuf;

use erp_core::pepper::{
    load_or_create_install_pepper, load_or_create_install_pepper_sealed, PepperSealer,
};

/// Test sealer: XOR with 0x5A behind a `SEAL` header, so sealed bytes never
/// contain the plain hex text.
struct XorSealer {
    available: bool,
    fail_unseal: bool,
    seals: Cell<u32>,
}

impl XorSealer {
    fn new(available: bool) -> Self {
        Self {
            available,
            fail_unseal: false,
            seals: Cell::new(0),
        }
    }
}

impl PepperSealer for XorSealer {
    fn available(&self) -> bool {
        self.available
    }
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        self.seals.set(self.seals.get() + 1);
        let mut out = b"SEAL".to_vec();
        out.extend(plain.iter().map(|b| b ^ 0x5A));
        Ok(out)
    }
    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        if self.fail_unseal || !sealed.starts_with(b"SEAL") {
            return Err("unseal failed".to_string());
        }
        Ok(sealed[4..].iter().map(|b| b ^ 0x5A).collect())
    }
}

fn fresh_dir(name: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("erp-pepper-sealed-{}-{}", name, std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64
        && s.chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

#[test]
fn new_pepper_is_sealed_when_the_sealer_is_available() {
    let dir = fresh_dir("new-sealed");
    let sealer = XorSealer::new(true);
    let pepper = load_or_create_install_pepper_sealed(&dir, &sealer).expect("create");
    assert!(is_hex64(&pepper));

    let raw = fs::read(dir.join("auth-pepper.bin")).expect("file exists");
    assert_eq!(raw[0], b'D');
    assert!(
        !raw.windows(64).any(|w| w == pepper.as_bytes()),
        "plain text leaked"
    );
    assert_eq!(sealer.unseal(&raw[1..]).unwrap(), pepper.as_bytes());

    let again = load_or_create_install_pepper_sealed(&dir, &sealer).expect("reload");
    assert_eq!(again, pepper);
    assert_eq!(sealer.seals.get(), 1, "reload must not reseal");
    assert_eq!(fs::read(dir.join("auth-pepper.bin")).unwrap(), raw);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn new_pepper_is_plain_when_the_sealer_is_unavailable() {
    let dir = fresh_dir("new-plain");
    let sealer = XorSealer::new(false);
    let pepper = load_or_create_install_pepper_sealed(&dir, &sealer).expect("create");
    let raw = fs::read(dir.join("auth-pepper.bin")).expect("file exists");
    assert_eq!(raw[0], b'P');
    assert_eq!(&raw[1..], pepper.as_bytes());
    assert_eq!(sealer.seals.get(), 0);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_plain_file_is_migrated_to_sealed_with_the_same_pepper() {
    let dir = fresh_dir("migrate");
    let plain = load_or_create_install_pepper(&dir).expect("plain create");
    let sealer = XorSealer::new(true);

    let migrated = load_or_create_install_pepper_sealed(&dir, &sealer).expect("migrate");
    assert_eq!(migrated, plain);
    let raw = fs::read(dir.join("auth-pepper.bin")).unwrap();
    assert_eq!(raw[0], b'D');
    assert_eq!(sealer.unseal(&raw[1..]).unwrap(), plain.as_bytes());
    assert!(!dir.join("auth-pepper.bin.tmp").exists());

    let again = load_or_create_install_pepper_sealed(&dir, &sealer).expect("reload");
    assert_eq!(again, plain);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_plain_file_stays_plain_without_the_sealer() {
    let dir = fresh_dir("plain-stays");
    let plain = load_or_create_install_pepper(&dir).expect("plain create");
    let before = fs::read(dir.join("auth-pepper.bin")).unwrap();
    let sealer = XorSealer::new(false);
    assert_eq!(
        load_or_create_install_pepper_sealed(&dir, &sealer).unwrap(),
        plain
    );
    assert_eq!(fs::read(dir.join("auth-pepper.bin")).unwrap(), before);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn an_unreadable_sealed_file_is_an_error_and_is_left_alone() {
    let dir = fresh_dir("unseal-fails");
    let good = XorSealer::new(true);
    load_or_create_install_pepper_sealed(&dir, &good).expect("create");
    let before = fs::read(dir.join("auth-pepper.bin")).unwrap();

    let broken = XorSealer {
        available: true,
        fail_unseal: true,
        seals: Cell::new(0),
    };
    let err = load_or_create_install_pepper_sealed(&dir, &broken).unwrap_err();
    assert!(
        err.to_string()
            .contains("install pepper could not be unsealed"),
        "got: {err}"
    );

    let missing = XorSealer::new(false);
    let err = load_or_create_install_pepper_sealed(&dir, &missing).unwrap_err();
    assert!(err
        .to_string()
        .contains("install pepper could not be unsealed"));

    assert_eq!(fs::read(dir.join("auth-pepper.bin")).unwrap(), before);
    assert_eq!(broken.seals.get() + missing.seals.get(), 0);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn the_plain_loader_refuses_a_sealed_file() {
    let dir = fresh_dir("plain-refuses");
    load_or_create_install_pepper_sealed(&dir, &XorSealer::new(true)).expect("create");
    assert!(load_or_create_install_pepper(&dir).is_err());
    let _ = fs::remove_dir_all(&dir);
}
