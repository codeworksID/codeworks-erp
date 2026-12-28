//! Peppol BIS 3.0 national rules (PEPPOL-EN16931-UBL, "country specific"):
//! the fatal ones a file of this app can break. Mirrors
//! `src/main/einvoice/national.ts`: same order, rules and messages.
//!
//! Address rules come as groups: the first missing part names the rule.

use rust_decimal::Decimal;

use super::build::{Model, Party};
use super::codes::check_identifier;
use super::validate::Checks;

const SELLER_ADDRESS: &str =
    "Sellers in this country must state their street, city and postal code.";
const BUYER_ADDRESS: &str = "The buyer street, city and postal code are required.";
const PAYMENT: &str = "A bank account for the payment is required.";

/// `(value, rule, field)` in the rule book's order.
type Part<'a> = (&'a Option<String>, &'static str, &'static str);

fn digits(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|byte| byte.is_ascii_digit())
}

/// An IBAN by shape; the account field allows spaces.
fn is_iban(account: &str) -> bool {
    let compact: Vec<u8> = account.bytes().filter(|byte| *byte != b' ').collect();
    (15..=34).contains(&compact.len())
        && compact[..2].iter().all(u8::is_ascii_uppercase)
        && compact[2..4].iter().all(u8::is_ascii_digit)
        && compact[4..].iter().all(u8::is_ascii_alphanumeric)
}

fn domestic(model: &Model, country: &str) -> bool {
    model.format == "peppol-bis-3"
        && model.seller.country.as_deref() == Some(country)
        && model.buyer.country.as_deref() == Some(country)
}

/// Germany to Germany: rules DE-R-* apply, and credit notes repeat the account.
pub(super) fn is_german_domestic(model: &Model) -> bool {
    domestic(model, "DE")
}

/// Denmark to Denmark: a plain credit transfer (30) is not allowed.
pub(super) fn is_danish_domestic(model: &Model) -> bool {
    domestic(model, "DK")
}

fn complete(out: &mut Checks, parts: &[Part], message: &str) {
    if let Some((_, rule, field)) = parts.iter().find(|(value, _, _)| value.is_none()) {
        out.check(true, *rule, field, message);
    }
}

fn scheme(
    out: &mut Checks,
    party: &Party,
    allowed: &[&str],
    (rule, field): (&'static str, &'static str),
    required: bool,
    message: &str,
) {
    let failed = match party.legal_id {
        None => required,
        Some(_) => !allowed.contains(&party.legal_id_scheme.as_deref().unwrap_or("")),
    };
    out.check(failed, rule, field, message);
}

pub(super) fn check_national_rules(model: &Model, out: &mut Checks) {
    if model.format != "peppol-bis-3" {
        return;
    }
    let (seller, buyer) = (&model.seller, &model.buyer);
    let country = seller.country.as_deref().unwrap_or("");
    let buyer_country = buyer.country.as_deref().unwrap_or("");
    let vat = seller.vat_id.as_deref().map(|vat| vat.replace(' ', ""));
    let vat_country = match &vat {
        Some(vat) => vat.get(..2).unwrap_or(vat),
        None => country,
    };
    let account = model.payment_account_id.as_deref();

    if is_german_domestic(model) {
        german_rules(model, out);
    }
    if country == "NL" {
        dutch_rules(model, out);
    }
    if vat_country == "IT" {
        complete(
            out,
            &[
                (&seller.street, "IT-R-002", "BT-35"),
                (&seller.city, "IT-R-003", "BT-37"),
                (&seller.postal_code, "IT-R-004", "BT-38"),
            ],
            SELLER_ADDRESS,
        );
    }
    if let (Some(vat), "NO") = (&vat, vat_country) {
        let number = vat.get(2..).and_then(|rest| rest.strip_suffix("MVA"));
        out.check(
            !number.is_some_and(|number| check_identifier("0192", number)),
            "NO-R-001",
            "BT-31",
            "A Norwegian VAT number is NO, the nine-digit organisation number and MVA.",
        );
    }
    if country == "DK" {
        let cvr = "Danish companies are identified by their CVR number (scheme 0184).";
        let rule = if seller.legal_id.is_none() {
            "DK-R-002"
        } else {
            "DK-R-014"
        };
        scheme(out, seller, &["0184"], (rule, "BT-30"), true, cvr);
        if buyer_country == "DK" {
            out.check(
                !model.credit_note && account.is_some_and(|account| !is_iban(account)),
                "DK-R-005",
                "BT-84",
                "Between Danish companies the bank account must be an IBAN.",
            );
            scheme(out, buyer, &["0184"], ("DK-R-017", "BT-47"), false, cvr);
        }
    }
    if country == "SE" {
        let swedish_vat = vat.as_deref().and_then(|vat| vat.strip_prefix("SE"));
        out.check(
            swedish_vat.is_some_and(|number| !digits(number, 12)),
            "SE-R-001",
            "BT-31",
            "A Swedish VAT number is SE and twelve digits.",
        );
        out.check(
            seller
                .legal_id
                .as_deref()
                .is_some_and(|id| !check_identifier("0007", id)),
            "SE-R-004",
            "BT-30",
            "A Swedish organisation number has ten digits and a check digit.",
        );
        let rates = [6, 12, 25].map(Decimal::from);
        out.check(
            swedish_vat.is_some()
                && buyer_country == "SE"
                && model
                    .lines
                    .iter()
                    .any(|line| line.out_category == "S" && !rates.contains(&line.rate)),
            "SE-R-006",
            "BT-152",
            "Between Swedish companies the standard VAT rate is 6, 12 or 25 %.",
        );
    }
    if country == "IS" {
        icelandic_rules(model, out);
    }
    out.check(
        country == "GR" || vat_country == "GR" || vat_country == "EL",
        "GR-R-004-1",
        "BT-122",
        "Greek sellers need a MARK number from the tax authority, which this app cannot add.",
    );
}

fn german_rules(model: &Model, out: &mut Checks) {
    let (seller, buyer) = (&model.seller, &model.buyer);
    out.check(
        model.payment_account_id.is_none(),
        "DE-R-001",
        "BG-16",
        PAYMENT,
    );
    complete(
        out,
        &[
            (&seller.city, "DE-R-003", "BT-37"),
            (&seller.postal_code, "DE-R-004", "BT-38"),
        ],
        SELLER_ADDRESS,
    );
    out.check(
        seller.phone.is_empty(),
        "DE-R-006",
        "BT-42",
        "The seller telephone number is required.",
    );
    out.check(
        seller.email.is_empty(),
        "DE-R-007",
        "BT-43",
        "The seller email address is required.",
    );
    complete(
        out,
        &[
            (&buyer.city, "DE-R-008", "BT-52"),
            (&buyer.postal_code, "DE-R-009", "BT-53"),
        ],
        BUYER_ADDRESS,
    );
}

fn dutch_rules(model: &Model, out: &mut Checks) {
    let (seller, buyer) = (&model.seller, &model.buyer);
    let kvk = "Dutch companies are identified by their KvK (0106) or OIN (0190) number.";
    out.check(
        model.credit_note && model.invoice_number.is_none(),
        "NL-R-001",
        "BT-25",
        "A Dutch credit note must name the invoice it corrects.",
    );
    complete(
        out,
        &[
            (&seller.street, "NL-R-002", "BT-35"),
            (&seller.city, "NL-R-002", "BT-37"),
            (&seller.postal_code, "NL-R-002", "BT-38"),
        ],
        SELLER_ADDRESS,
    );
    scheme(
        out,
        seller,
        &["0106", "0190"],
        ("NL-R-003", "BT-30"),
        false,
        kvk,
    );
    if buyer.country.as_deref() == Some("NL") {
        complete(
            out,
            &[
                (&buyer.street, "NL-R-004", "BT-50"),
                (&buyer.city, "NL-R-004", "BT-52"),
                (&buyer.postal_code, "NL-R-004", "BT-53"),
            ],
            BUYER_ADDRESS,
        );
        scheme(
            out,
            buyer,
            &["0106", "0190"],
            ("NL-R-005", "BT-47"),
            false,
            kvk,
        );
    }
    out.check(
        !model.credit_note && model.payable > Decimal::ZERO && model.payment_account_id.is_none(),
        "NL-R-007",
        "BG-16",
        PAYMENT,
    );
}

fn icelandic_rules(model: &Model, out: &mut Checks) {
    let (seller, buyer) = (&model.seller, &model.buyer);
    let kennitala = "Icelandic companies are identified by their kennitala (scheme 0196).";
    scheme(
        out,
        seller,
        &["0196"],
        ("IS-R-002", "BT-30"),
        true,
        kennitala,
    );
    complete(
        out,
        &[
            (&seller.street, "IS-R-003", "BT-35"),
            (&seller.postal_code, "IS-R-003", "BT-38"),
        ],
        SELLER_ADDRESS,
    );
    if buyer.country.as_deref() == Some("IS") {
        scheme(
            out,
            buyer,
            &["0196"],
            ("IS-R-004", "BT-47"),
            true,
            kennitala,
        );
        complete(
            out,
            &[
                (&buyer.street, "IS-R-005", "BT-50"),
                (&buyer.postal_code, "IS-R-005", "BT-53"),
            ],
            BUYER_ADDRESS,
        );
    }
}
