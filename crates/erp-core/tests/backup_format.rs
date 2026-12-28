//! Locked tests for plan tauri-port-backup: scheduler time maths, snapshot
//! names, restore-name rules and the `.erpbak` format, including a file
//! written by the TypeScript app (src/main/backup/offsite.ts `encryptBackup`).
//!
//! The DPAPI test at the bottom only builds and runs on Windows.

use chrono::{Duration, FixedOffset, TimeZone};
use erp_core::{offsite, restore, schedule, snapshot};

/// `.erpbak` written by the TypeScript `encryptBackup` with password
/// "café-recovery" (NFC), salt 00..0f, createdAt 2027-01-15T08:00:00.000Z,
/// source `erp-20270115-080000-manual.zip`.
const TS_FILE_HEX: &[&str] = &[
    "435745525042414b01000000ba7b226b6466223a7b226e616d65223a22736372797074222c224e223a33323736382c22",
    "72223a382c2270223a317d2c2273616c74223a2241414543417751464267634943516f4c4441304f44773d3d222c2269",
    "76223a226141414f5562436e494a31506e6b3350222c22637265617465644174223a22323032372d30312d3135543038",
    "3a30303a30302e3030305a222c22736f75726365223a226572702d32303237303131352d3038303030302d6d616e7561",
    "6c2e7a6970227df56d1b9e2365cb5e91b2f9bda3c1993100081e6911f2e7c0afc0514d0bdb1cc0d9a07206111cd8da2c",
    "5804855a4b79e2cb3b6cf9f517966ab9f998",
];
const TS_PLAIN_HEX: &str =
    "436f6465576f726b7320706172697479207061796c6f616420e28094206e6f742061207265616c207a6970";
const TS_KEY_HEX: &str = "1a616e91d55c0671af30a0a0aa50d7a57f1e85d38dfaa7a4c7f47d71c1a15290";
const SALT_HEX: &str = "000102030405060708090a0b0c0d0e0f";
const PASSWORD_NFD: &str = "cafe\u{301}-recovery";
const PASSWORD_NFC: &str = "caf\u{e9}-recovery";

fn ts_file() -> Vec<u8> {
    hex::decode(TS_FILE_HEX.concat()).expect("hex")
}

fn header_len(file: &[u8]) -> usize {
    u32::from_be_bytes([file[9], file[10], file[11], file[12]]) as usize
}

fn wib(y: i32, mo: u32, d: u32, h: u32, mi: u32, s: u32) -> chrono::DateTime<FixedOffset> {
    FixedOffset::east_opt(7 * 3600)
        .expect("offset")
        .with_ymd_and_hms(y, mo, d, h, mi, s)
        .single()
        .expect("date")
}

// ── Scheduler ───────────────────────────────────────────────────────────

#[test]
fn next_fire_is_the_next_occurrence_of_the_hour_in_local_time() {
    assert_eq!(
        schedule::millis_until_next_hour(3, &wib(2027, 1, 15, 2, 0, 0)),
        3_600_000
    );
    assert_eq!(
        schedule::millis_until_next_hour(3, &wib(2027, 1, 15, 3, 0, 0)),
        86_400_000
    );
    let half_second_late = wib(2027, 1, 15, 3, 0, 0) + Duration::milliseconds(500);
    assert_eq!(
        schedule::millis_until_next_hour(3, &half_second_late),
        86_399_500
    );
    assert_eq!(
        schedule::millis_until_next_hour(3, &wib(2027, 1, 15, 23, 30, 0)),
        12_600_000
    );
    assert_eq!(
        schedule::millis_until_next_hour(0, &wib(2027, 1, 15, 0, 0, 1)),
        86_399_000
    );
    assert_eq!(
        schedule::millis_until_next_hour(3, &wib(2027, 12, 31, 4, 0, 0)),
        82_800_000
    );
}

#[test]
fn catch_up_runs_when_there_is_no_snapshot_or_the_newest_is_older_than_a_day() {
    let now = 1_800_000_000_000_i64;
    assert_eq!(schedule::CATCH_UP_AFTER_MS, 86_400_000);
    assert!(schedule::catch_up_due(None, now));
    assert!(!schedule::catch_up_due(Some(now - 3_600_000), now));
    assert!(!schedule::catch_up_due(Some(now - 86_400_000), now));
    assert!(schedule::catch_up_due(Some(now - 86_400_001), now));
    assert!(!schedule::catch_up_due(Some(now + 60_000), now));
}

// ── Snapshot names ──────────────────────────────────────────────────────

#[test]
fn snapshot_stamps_are_utc() {
    assert_eq!(snapshot::stamp_utc(1_800_000_000), "20270115-080000");
    assert_eq!(snapshot::stamp_utc(0), "19700101-000000");
}

#[test]
fn snapshot_names_parse_like_the_typescript_regex() {
    assert_eq!(
        snapshot::parse_snapshot_name("erp-20270115-080000.zip"),
        Some((1_800_000_000_000, "auto", 0))
    );
    assert_eq!(
        snapshot::parse_snapshot_name("erp-20270115-080000-manual-12.zip"),
        Some((1_800_000_000_000, "manual", 12))
    );
    assert_eq!(
        snapshot::parse_snapshot_name("erp-20270115-080000-3.zip"),
        Some((1_800_000_000_000, "auto", 3))
    );
    for bad in [
        "erp-2027.zip",
        "ERP-20270115-080000.zip",
        "erp-20270115-080000.zip.sha256",
        "erp-20270115-080000-manual.zip.bak",
        "erp-20270115-080000-weekly.zip",
        "pre-migrate-20270115-080000-000.db",
        "erp-2027011\u{ff15}-080000.zip",
    ] {
        assert_eq!(snapshot::parse_snapshot_name(bad), None, "{bad}");
    }
}

#[test]
fn restore_names_are_bare_file_names_only() {
    for good in ["erp-20270115-080000.zip", "a.zip", "A_b-c.1.zip"] {
        assert!(restore::is_valid_snapshot_name(good), "{good}");
    }
    let longest = format!("{}.zip", "a".repeat(128));
    assert!(restore::is_valid_snapshot_name(&longest));
    let too_long = format!("{}.zip", "a".repeat(129));
    for bad in [
        "",
        ".zip",
        ".hidden.zip",
        "../erp.zip",
        "sub/erp.zip",
        "sub\\erp.zip",
        "C:erp.zip",
        "C:\\erp.zip",
        "/erp.zip",
        "erp..zip",
        "erp name.zip",
        "erp.ZIP",
        "erp.db",
        "\u{e9}rp.zip",
        too_long.as_str(),
    ] {
        assert!(!restore::is_valid_snapshot_name(bad), "{bad}");
    }
}

// ── .erpbak format ──────────────────────────────────────────────────────

#[test]
fn the_key_is_scrypt_n32768_r8_p1_of_the_nfc_password() {
    let salt = hex::decode(SALT_HEX).expect("hex");
    let composed = offsite::derive_key(PASSWORD_NFC, &salt).expect("derive");
    let decomposed = offsite::derive_key(PASSWORD_NFD, &salt).expect("derive");
    assert_eq!(hex::encode(composed), TS_KEY_HEX);
    assert_eq!(decomposed, composed);
}

#[test]
fn a_file_written_by_the_typescript_app_decrypts() {
    let file = ts_file();
    let header = offsite::read_backup_header(&file).expect("header");
    assert_eq!(header.created_at, "2027-01-15T08:00:00.000Z");
    assert_eq!(header.source, "erp-20270115-080000-manual.zip");
    let out = offsite::decrypt_backup(&file, PASSWORD_NFD).expect("decrypt");
    assert_eq!(hex::encode(&out.plain), TS_PLAIN_HEX);
    assert_eq!(out.created_at, "2027-01-15T08:00:00.000Z");
}

#[test]
fn encrypt_writes_the_typescript_layout() {
    let salt = hex::decode(SALT_HEX).expect("hex");
    let key = offsite::derive_key(PASSWORD_NFC, &salt).expect("derive");
    let plain = b"zip bytes";
    let file = offsite::encrypt_backup(
        plain,
        &key,
        &salt,
        "2027-01-15T08:00:00.000Z",
        "erp-20270115-080000-manual.zip",
    )
    .expect("encrypt");
    assert_eq!(&file[0..8], b"CWERPBAK");
    assert_eq!(file[8], 1);
    let len = header_len(&file);
    let header = std::str::from_utf8(&file[13..13 + len]).expect("utf8");
    let iv = header
        .split("\"iv\":\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("iv");
    assert_eq!(iv.len(), 16, "12-byte IV in base64");
    let expected = format!(
        "{{\"kdf\":{{\"name\":\"scrypt\",\"N\":32768,\"r\":8,\"p\":1}},\"salt\":\"AAECAwQFBgcICQoLDA0ODw==\",\"iv\":\"{iv}\",\"createdAt\":\"2027-01-15T08:00:00.000Z\",\"source\":\"erp-20270115-080000-manual.zip\"}}"
    );
    assert_eq!(header, expected);
    assert_eq!(file.len(), 13 + len + plain.len() + 16);
    let out = offsite::decrypt_backup(&file, PASSWORD_NFD).expect("decrypt");
    assert_eq!(out.plain, plain.to_vec());

    // A fresh IV every time.
    let again = offsite::encrypt_backup(
        plain,
        &key,
        &salt,
        "2027-01-15T08:00:00.000Z",
        "erp-20270115-080000-manual.zip",
    )
    .expect("encrypt");
    assert_ne!(again, file);
}

#[test]
fn a_wrong_password_or_any_changed_byte_is_refused() {
    let file = ts_file();
    let wrong = offsite::decrypt_backup(&file, "cafe-recovery").expect_err("wrong password");
    assert_eq!(wrong.code, "WRONG_PASSWORD");
    assert_eq!(wrong.message, "Wrong password, or the file is damaged");

    // The header is authenticated: change one letter of `source`.
    let mut header_changed = file.clone();
    let at = header_changed
        .windows(6)
        .position(|w| w == b"manual")
        .expect("source in header");
    header_changed[at] = b'M';
    let err = offsite::decrypt_backup(&header_changed, PASSWORD_NFD).expect_err("header changed");
    assert_eq!(err.code, "WRONG_PASSWORD");

    let mut body_changed = file.clone();
    let index = body_changed.len() - 20;
    body_changed[index] ^= 0x01;
    let err = offsite::decrypt_backup(&body_changed, PASSWORD_NFD).expect_err("body changed");
    assert_eq!(err.code, "WRONG_PASSWORD");
}

#[test]
fn a_file_that_is_not_a_backup_is_refused() {
    let file = ts_file();
    let len = header_len(&file);
    let mut bad_magic = file.clone();
    bad_magic[0] = b'X';
    let mut bad_version = file.clone();
    bad_version[8] = 2;
    let truncated = file[..13 + len + 15].to_vec();
    let mut zero_len = file.clone();
    zero_len[9..13].copy_from_slice(&0u32.to_be_bytes());
    let mut huge_len = file.clone();
    huge_len[9..13].copy_from_slice(&4097u32.to_be_bytes());
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("empty", Vec::new()),
        ("text", b"just text".to_vec()),
        ("magic", bad_magic),
        ("version", bad_version),
        ("truncated", truncated),
        ("zero length", zero_len),
        ("huge length", huge_len),
    ];
    for (name, bytes) in cases {
        let err = offsite::read_backup_header(&bytes).expect_err(name);
        assert_eq!(err.code, "NOT_A_BACKUP", "{name}");
        assert_eq!(err.message, "Not a CodeWorks ERP backup file", "{name}");
    }

    // Header only, no data.
    let mut empty_payload = file[..13 + len].to_vec();
    empty_payload.extend_from_slice(&[0u8; 16]);
    let err = offsite::decrypt_backup(&empty_payload, PASSWORD_NFD).expect_err("empty");
    assert_eq!(err.code, "NOT_A_BACKUP");
    assert_eq!(err.message, "Backup file is empty");
}

#[test]
fn unsupported_key_settings_are_refused() {
    let file = ts_file();
    let len = header_len(&file);
    let header = std::str::from_utf8(&file[13..13 + len]).expect("utf8");
    for (from, to) in [
        ("\"N\":32768", "\"N\":2097152"),
        ("\"r\":8", "\"r\":17"),
        ("\"p\":1", "\"p\":5"),
        ("\"N\":32768", "\"N\":30000"),
    ] {
        let changed = header.replacen(from, to, 1);
        let mut bytes = file[..9].to_vec();
        bytes.extend_from_slice(&(changed.len() as u32).to_be_bytes());
        bytes.extend_from_slice(changed.as_bytes());
        bytes.extend_from_slice(&file[13 + len..]);
        let err = offsite::decrypt_backup(&bytes, PASSWORD_NFD).expect_err(to);
        assert_eq!(err.code, "NOT_A_BACKUP", "{to}");
        assert_eq!(err.message, "Unsupported backup settings", "{to}");
    }
}

// ── Windows secure storage ──────────────────────────────────────────────

#[cfg(windows)]
#[test]
fn dpapi_seals_for_this_user_and_round_trips() {
    let plain = br#"{"salt":"s","key":"k","check":"c"}"#;
    let sealed = erp_core::host::dpapi_seal(plain).expect("seal");
    assert_ne!(sealed.as_slice(), plain.as_slice());
    assert!(!sealed.windows(plain.len()).any(|w| w == plain));
    assert_eq!(
        erp_core::host::dpapi_unseal(&sealed).expect("unseal"),
        plain.to_vec()
    );
    let mut broken = sealed.clone();
    let mid = broken.len() / 2;
    broken[mid] ^= 0xff;
    assert!(erp_core::host::dpapi_unseal(&broken).is_err());
}
