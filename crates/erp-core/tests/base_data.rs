//! Base-data helpers that the parity suite cannot reach from TypeScript.
//!
//! Covered:
//!   - `jsfmt::decimal_to_string` prints a decimal exactly like decimal.js
//!     `toString()` (trailing zeros dropped, exponent form below 1e-7 and
//!     from 1e21);
//!   - `jsfmt::to_fixed` matches decimal.js `toFixed(dp)` with half-up
//!     rounding;
//!   - `jsfmt::js_trim` trims what JavaScript `String#trim` trims;
//!   - `onboarding:getStatus` counts only backup archives whose names match
//!     the app's snapshot pattern and that are regular files.

use std::fs;
use std::path::PathBuf;
use std::str::FromStr;

use erp_core::jsfmt::{decimal_to_string, js_trim, to_fixed};
use erp_core::rust_decimal::Decimal;
use erp_core::{ArgonParams, Core, CoreConfig, Sender};
use serde_json::{json, Value};

fn d(text: &str) -> Decimal {
    Decimal::from_str(text).expect("decimal literal")
}

#[test]
fn decimal_to_string_matches_decimal_js() {
    let cases = [
        ("16250.50", "16250.5"),
        ("16100.000", "16100"),
        ("0", "0"),
        ("0.000", "0"),
        ("-12.3400", "-12.34"),
        ("0.000001", "0.000001"),
        ("0.00000123", "0.00000123"),
        ("0.0000001", "1e-7"),
        ("0.000000123", "1.23e-7"),
        ("0.0000000001", "1e-10"),
        ("-0.00000005", "-5e-8"),
        ("123456789012.0000000001", "123456789012.0000000001"),
        ("999999999999999999999", "999999999999999999999"),
        ("1000000000000000000000", "1e+21"),
        ("1234000000000000000000", "1.234e+21"),
    ];
    for (input, expected) in cases {
        assert_eq!(decimal_to_string(&d(input)), expected, "input {input}");
    }
}

#[test]
fn to_fixed_rounds_half_up_like_decimal_js() {
    let cases = [
        ("1.23455", 4, "1.2346"),
        ("1.23454", 4, "1.2345"),
        ("-1.23455", 4, "-1.2346"),
        ("-0.00001", 4, "-0.0000"),
        ("2.5", 0, "3"),
        ("-2.5", 0, "-3"),
        ("10", 4, "10.0000"),
        ("0", 4, "0.0000"),
        ("128602.664", 4, "128602.6640"),
    ];
    for (input, dp, expected) in cases {
        assert_eq!(to_fixed(&d(input), dp), expected, "input {input} dp {dp}");
    }
}

#[test]
fn js_trim_matches_string_trim() {
    assert_eq!(js_trim("  CUST-1 \t\n"), "CUST-1");
    assert_eq!(js_trim("\u{feff}\u{a0}code\u{2003}"), "code");
    assert_eq!(js_trim("\u{85}x\u{85}"), "\u{85}x\u{85}");
    assert_eq!(js_trim("\u{200b}x"), "\u{200b}x");
    assert_eq!(js_trim("   "), "");
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("erp-base-data-{}-{}", name, std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn open_core(backups_dir: Option<PathBuf>) -> Core {
    let migrations = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle");
    match Core::open(CoreConfig {
        db_path: ":memory:".to_string(),
        migrations_dir: migrations,
        pepper: "base-data-test".to_string(),
        argon: ArgonParams {
            memory_cost: 1024,
            time_cost: 2,
            parallelism: 1,
        },
        app_version: "0.1.0".to_string(),
        system_language: "en-US".to_string(),
        backups_dir,
        suppress_welcome: false,
    }) {
        Ok(core) => core,
        Err(error) => panic!("open core: {error}"),
    }
}

fn sign_in(core: &mut Core) -> Sender {
    core.seed_user("root", "root-pass-1", "admin")
        .expect("seed admin");
    let sender = Sender {
        id: 1,
        trusted: true,
        subframe: false,
    };
    let res = core.invoke(
        &sender,
        "auth:login",
        json!({ "username": "root", "password": "root-pass-1" }),
    );
    assert_eq!(res["ok"], Value::Bool(true), "login: {res}");
    sender
}

#[test]
fn onboarding_counts_only_snapshot_archives() {
    let dir = temp_dir("backups");
    fs::write(dir.join("erp-20270115-080000.zip"), b"zip").unwrap();
    fs::write(dir.join("erp-20270116-080000-manual-2.zip"), b"zip").unwrap();
    fs::write(dir.join("erp-20270116-080000.zip.sha256"), b"hash").unwrap();
    fs::write(dir.join("notes.txt"), b"x").unwrap();
    fs::write(dir.join("erp-2027-01-15.zip"), b"x").unwrap();
    fs::create_dir_all(dir.join("erp-20270117-080000.zip")).unwrap();
    // Counted: the manual and numbered variants, and a nonsense date (the
    // app only checks the digit pattern).
    for name in [
        "erp-20270115-080000-manual.zip",
        "erp-20270115-080000-3.zip",
        "erp-29991399-999999.zip",
    ] {
        fs::write(dir.join(name), b"zip").unwrap();
    }
    // Not counted: wrong case, wrong suffix order, trailing dash, extra
    // digit, and non-ASCII digits.
    for name in [
        "ERP-20270115-080000.zip",
        "erp-20270115-080000.ZIP",
        "erp-20270115-080000-2-manual.zip",
        "erp-20270115-080000-manual-.zip",
        "erp-20270115-0800001.zip",
        "erp-\u{0662}\u{0660}\u{0662}\u{0667}\u{0660}\u{0661}\u{0661}\u{0665}-080000.zip",
    ] {
        fs::write(dir.join(name), b"zip").unwrap();
    }

    let mut core = open_core(Some(dir.clone()));
    let sender = sign_in(&mut core);
    let res = core.invoke(&sender, "onboarding:getStatus", json!({}));
    assert_eq!(res["ok"], Value::Bool(true), "{res}");
    assert_eq!(res["status"]["backups"], json!(5), "{res}");
    assert_eq!(res["status"]["suppressWelcome"], json!(false));

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn onboarding_reports_zero_backups_without_a_folder() {
    let mut core = open_core(None);
    let sender = sign_in(&mut core);
    let res = core.invoke(&sender, "onboarding:getStatus", json!({}));
    assert_eq!(res["status"]["backups"], json!(0), "{res}");

    let missing =
        std::env::temp_dir().join(format!("erp-base-data-missing-{}", std::process::id()));
    let _ = fs::remove_dir_all(&missing);
    let mut core = open_core(Some(missing));
    let sender = sign_in(&mut core);
    let res = core.invoke(&sender, "onboarding:getStatus", json!({}));
    assert_eq!(res["status"]["backups"], json!(0), "{res}");
}
