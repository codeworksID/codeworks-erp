//! Install pepper file - the per-install secret mixed into every password hash.
//!
//! Covered:
//!   - the first call creates `auth-pepper.bin` (and the folder) with a
//!     random 64-character lowercase hex pepper;
//!   - later calls return the same pepper and do not rewrite the file;
//!   - file layout: one marker byte `P`, then the pepper as UTF-8;
//!   - on Unix the file is readable and writable by its owner only;
//!   - two installs get different peppers;
//!   - a damaged file is an error, never a silent new pepper (that would
//!     lock every existing user out).

use std::fs;
use std::path::PathBuf;

use erp_core::pepper::load_or_create_install_pepper;

fn fresh_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("erp-pepper-{}-{}", name, std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

#[test]
fn creates_the_pepper_once_and_reloads_it() {
    let dir = fresh_dir("create").join("nested");
    let first = load_or_create_install_pepper(&dir).expect("create pepper");
    assert_eq!(first.len(), 64);
    assert!(first
        .chars()
        .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)));

    let raw = fs::read(dir.join("auth-pepper.bin")).expect("pepper file exists");
    assert_eq!(raw[0], b'P');
    assert_eq!(&raw[1..], first.as_bytes());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(dir.join("auth-pepper.bin"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    let second = load_or_create_install_pepper(&dir).expect("reload pepper");
    assert_eq!(first, second);
    assert_eq!(fs::read(dir.join("auth-pepper.bin")).unwrap(), raw);

    let _ = fs::remove_dir_all(dir.parent().unwrap());
}

#[test]
fn two_installs_get_different_peppers() {
    let a_dir = fresh_dir("a");
    let b_dir = fresh_dir("b");
    let a = load_or_create_install_pepper(&a_dir).unwrap();
    let b = load_or_create_install_pepper(&b_dir).unwrap();
    assert_ne!(a, b);
    let _ = fs::remove_dir_all(a_dir);
    let _ = fs::remove_dir_all(b_dir);
}

#[test]
fn a_damaged_pepper_file_is_an_error() {
    let dir = fresh_dir("damaged");
    fs::create_dir_all(&dir).unwrap();

    fs::write(dir.join("auth-pepper.bin"), b"").unwrap();
    assert!(load_or_create_install_pepper(&dir).is_err());

    fs::write(dir.join("auth-pepper.bin"), b"Xabcdef").unwrap();
    assert!(load_or_create_install_pepper(&dir).is_err());

    fs::write(dir.join("auth-pepper.bin"), b"P").unwrap();
    assert!(load_or_create_install_pepper(&dir).is_err());

    let _ = fs::remove_dir_all(dir);
}
