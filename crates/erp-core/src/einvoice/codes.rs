//! Reference code lists shared by both engines (plan e-invoicing D13).
//!
//! `src/shared/data/einvoice-codes.json` is the single source; the
//! TypeScript app imports the same file.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde::Deserialize;

const CODES_JSON: &str = include_str!("../../../../src/shared/data/einvoice-codes.json");

#[derive(Deserialize)]
struct CodesFile {
    eas: Vec<String>,
    units: HashMap<String, Vec<String>>,
    #[serde(rename = "sgCategories")]
    sg_categories: HashMap<String, String>,
    #[serde(rename = "sgExemptionReasonCode")]
    sg_exemption_reason_code: String,
    #[serde(rename = "sgNoVatCategory")]
    sg_no_vat_category: String,
    vatex: Vec<String>,
    icd: Vec<String>,
}

struct Codes {
    eas: Vec<String>,
    unit_by_key: HashMap<String, String>,
    sg_categories: HashMap<String, String>,
    sg_exemption_reason_code: String,
    sg_no_vat_category: String,
    vatex: Vec<String>,
    icd: Vec<String>,
}

fn codes() -> &'static Codes {
    static CODES: OnceLock<Codes> = OnceLock::new();
    CODES.get_or_init(|| {
        let parsed: CodesFile =
            serde_json::from_str(CODES_JSON).expect("valid einvoice-codes.json");
        let mut unit_by_key = HashMap::new();
        for (code, keys) in parsed.units {
            for key in keys {
                unit_by_key.insert(key, code.clone());
            }
        }
        Codes {
            eas: parsed.eas,
            unit_by_key,
            sg_categories: parsed.sg_categories,
            sg_exemption_reason_code: parsed.sg_exemption_reason_code,
            sg_no_vat_category: parsed.sg_no_vat_category,
            vatex: parsed.vatex,
            icd: parsed.icd,
        }
    })
}

/// True when `code` is in the Peppol EAS list.
pub fn is_eas(code: &str) -> bool {
    codes().eas.iter().any(|candidate| candidate == code)
}

/// True when `code` is in the closed VATEX list.
pub fn is_vatex(code: &str) -> bool {
    codes().vatex.iter().any(|candidate| candidate == code)
}

/// True when `code` is in the ISO 6523 ICD list.
pub fn is_icd(code: &str) -> bool {
    codes().icd.iter().any(|candidate| candidate == code)
}

/// UN/ECE Rec 20/21 unit code for a free-text unit; unknown values fall back
/// to `C62` (one).
pub fn unit_code_for(uom: &str) -> &'static str {
    let key = uom.trim().to_lowercase();
    codes()
        .unit_by_key
        .get(&key)
        .map(String::as_str)
        .unwrap_or("C62")
}

/// PINT SG aligned tax category code for an internal category.
pub fn sg_category(category: &str) -> Option<&'static str> {
    codes().sg_categories.get(category).map(String::as_str)
}

pub fn sg_exemption_reason_code() -> &'static str {
    &codes().sg_exemption_reason_code
}

pub fn sg_no_vat_category() -> &'static str {
    &codes().sg_no_vat_category
}

fn digits(value: &str) -> Option<Vec<u32>> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(value.bytes().map(|b| u32::from(b - b'0')).collect())
}

/// D4 identifier check digits. The six schemes with a Peppol rule are
/// checked; any other scheme has no check and answers true.
pub fn check_identifier(scheme: &str, value: &str) -> bool {
    match scheme {
        "0088" => {
            // GLN: 13 digits, data digits weighted 3,1,3,... from the right.
            let Some(d) = digits(value) else {
                return false;
            };
            if d.len() != 13 {
                return false;
            }
            let mut sum = 0u32;
            for i in 0..12 {
                let weight = if i % 2 == 0 { 3 } else { 1 };
                sum += d[11 - i] * weight;
            }
            (10 - (sum % 10)) % 10 == d[12]
        }
        "0151" => {
            // ABN: first digit minus 1, then weights 10..19, sum mod 89 = 0.
            let Some(d) = digits(value) else {
                return false;
            };
            if d.len() != 11 {
                return false;
            }
            const WEIGHTS: [i64; 11] = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
            let mut sum = 0i64;
            for (i, weight) in WEIGHTS.iter().enumerate() {
                let digit = i64::from(d[i]) - if i == 0 { 1 } else { 0 };
                sum += digit * weight;
            }
            sum % 89 == 0
        }
        "0192" => {
            // NO org. no.: 9 digits, weights 3,2,7,6,5,4,3,2; mod-11 check digit.
            let Some(d) = digits(value) else {
                return false;
            };
            if d.len() != 9 || d.iter().all(|&digit| digit == 0) {
                return false;
            }
            const WEIGHTS: [u32; 8] = [3, 2, 7, 6, 5, 4, 3, 2];
            let sum: u32 = WEIGHTS.iter().enumerate().map(|(i, w)| d[i] * w).sum();
            let expected = (11 - (sum % 11)) % 11;
            expected != 10 && expected == d[8]
        }
        "0184" => {
            // DK CVR: format only, with or without the DK prefix.
            let digits_only = value.strip_prefix("DK").unwrap_or(value);
            digits_only.len() == 8 && digits_only.bytes().all(|b| b.is_ascii_digit())
        }
        "0208" => {
            // BE enterprise no.: last two digits = 97 - (first eight mod 97).
            let Some(d) = digits(value) else {
                return false;
            };
            if d.len() != 10 {
                return false;
            }
            let first_eight: u32 = d[..8].iter().fold(0, |acc, &digit| acc * 10 + digit);
            let last_two = d[8] * 10 + d[9];
            last_two == 97 - (first_eight % 97)
        }
        "0007" => {
            // SE org. no.: Luhn over the first 9 digits, check digit is the 10th.
            let Some(d) = digits(value) else {
                return false;
            };
            if d.len() != 10 {
                return false;
            }
            let mut sum = 0u32;
            for (i, &digit) in d.iter().take(9).enumerate() {
                let mut product = digit * if i % 2 == 0 { 2 } else { 1 };
                if product > 9 {
                    product -= 9;
                }
                sum += product;
            }
            (10 - (sum % 10)) % 10 == d[9]
        }
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gln_check_digit() {
        assert!(check_identifier("0088", "4000001123452"));
        assert!(!check_identifier("0088", "4000001123453"));
        assert!(!check_identifier("0088", "400000112345"));
    }

    #[test]
    fn abn_check_digit() {
        assert!(check_identifier("0151", "51824753556"));
        assert!(!check_identifier("0151", "51824753557"));
        assert!(!check_identifier("0151", "5182475355"));
    }

    #[test]
    fn norway_check_digit() {
        assert!(check_identifier("0192", "923609016"));
        assert!(!check_identifier("0192", "923609017"));
        assert!(!check_identifier("0192", "000000000"));
    }

    #[test]
    fn denmark_format() {
        assert!(check_identifier("0184", "DK12345678"));
        assert!(check_identifier("0184", "12345678"));
        assert!(!check_identifier("0184", "DK1234567X"));
        assert!(!check_identifier("0184", "DK1234567"));
    }

    #[test]
    fn belgium_check_digit() {
        assert!(check_identifier("0208", "0403123486"));
        assert!(!check_identifier("0208", "0403123487"));
    }

    #[test]
    fn sweden_luhn() {
        assert!(check_identifier("0007", "5560360793"));
        assert!(!check_identifier("0007", "5560360794"));
    }

    #[test]
    fn unknown_scheme_has_no_check() {
        assert!(check_identifier("9930", "DE123456789"));
        assert!(check_identifier("not-a-scheme", "anything"));
    }

    #[test]
    fn unit_code_map_with_c62_fallback() {
        assert_eq!(unit_code_for("pcs"), "H87");
        assert_eq!(unit_code_for("  Kg "), "KGM");
        assert_eq!(unit_code_for("m2"), "MTK");
        assert_eq!(unit_code_for("buah"), "H87");
        assert_eq!(unit_code_for("zak"), "C62");
        assert_eq!(unit_code_for(""), "C62");
    }

    #[test]
    fn reference_lists_loaded_from_json() {
        assert!(is_eas("0088"));
        assert!(!is_eas("9999"));
        assert!(is_icd("0007"));
        assert!(!is_icd("0092"));
        assert!(is_vatex("VATEX-EU-132"));
        assert_eq!(sg_category("E"), Some("ES33"));
        assert_eq!(sg_category("X"), None);
        assert_eq!(sg_exemption_reason_code(), "ESN33");
        assert_eq!(sg_no_vat_category(), "NG");
    }
}
