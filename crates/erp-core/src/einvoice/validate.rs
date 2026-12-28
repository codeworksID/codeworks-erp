//! Offline e-invoice rules (plan e-invoicing, D8), run on the model in the
//! table's order. Mirrors `src/main/einvoice/validate.ts`.

use rust_decimal::Decimal;
use serde_json::{json, Value};

use super::build::{Line, Model, Party};
use super::national::check_national_rules;

pub(super) struct Issue {
    pub rule: String,
    pub error: bool,
    pub field: &'static str,
    pub message: String,
}

impl Issue {
    pub fn to_json(&self) -> Value {
        json!({
            "rule": self.rule,
            "severity": if self.error { "error" } else { "warning" },
            "field": self.field,
            "message": self.message,
        })
    }
}

fn allowed(format: &str, category: &str) -> bool {
    match category {
        "S" | "Z" | "E" | "G" | "O" => true,
        "AE" | "K" => format == "peppol-bis-3",
        _ => false,
    }
}

struct ZeroRated {
    code: &'static str,
    name: &'static str,
    reason: bool,
    both: bool,
}

/// Categories whose rate must be zero, with their names in the messages.
const ZERO_RATED: [ZeroRated; 5] = [
    ZeroRated {
        code: "Z",
        name: "Z (zero rated)",
        reason: false,
        both: false,
    },
    ZeroRated {
        code: "E",
        name: "E (exempt)",
        reason: true,
        both: false,
    },
    ZeroRated {
        code: "AE",
        name: "AE (reverse charge)",
        reason: true,
        both: true,
    },
    ZeroRated {
        code: "K",
        name: "K (intra-community supply)",
        reason: true,
        both: true,
    },
    ZeroRated {
        code: "G",
        name: "G (export)",
        reason: true,
        both: false,
    },
];

fn has_reason(line: &Line) -> bool {
    line.exemption.code.is_some() || line.exemption.text.is_some()
}

fn lacks_prefix(vat_id: Option<&str>) -> bool {
    vat_id.is_some_and(|vat| {
        let bytes = vat.as_bytes();
        bytes.len() < 2 || !bytes[..2].iter().all(u8::is_ascii_uppercase)
    })
}

fn lacks_legal_id(party: &Party, scheme: &str) -> bool {
    party.legal_id.is_none() || party.legal_id_scheme.as_deref() != Some(scheme)
}

fn sg_code(line: &Line) -> Option<&str> {
    line.exemption
        .code
        .as_deref()
        .filter(|code| matches!(*code, "ES33" | "ESN33"))
}

pub(super) struct Checks(Vec<Issue>);

impl Checks {
    pub(super) fn check(
        &mut self,
        failed: bool,
        rule: impl Into<String>,
        field: &'static str,
        message: impl Into<String>,
    ) {
        if failed {
            self.0.push(Issue {
                rule: rule.into(),
                error: true,
                field,
                message: message.into(),
            });
        }
    }
}

pub(super) fn validate(model: &Model) -> Vec<Issue> {
    let mut out = Checks(Vec::new());
    party_rules(model, &mut out);
    line_rules(model, &mut out);
    outside_scope_rules(model, &mut out);
    out.check(
        model.sgd_unavailable,
        "ERP-E10",
        "BT-6",
        "PINT SG needs the GST amount in SGD, but the base currency is not SGD.",
    );
    out.check(
        model.rounding.abs() >= Decimal::ONE,
        "ERP-E01",
        "BT-115",
        "The stored invoice total does not match its lines.",
    );
    check_national_rules(model, &mut out);

    // The unit map never answers C62 itself, so C62 on an item means "unknown".
    let mut unknown: Vec<&str> = Vec::new();
    for line in &model.lines {
        if let Some(uom) = line.uom.as_deref() {
            if line.unit_code == "C62" && !unknown.contains(&uom) {
                unknown.push(uom);
            }
        }
    }
    let mut issues = out.0;
    issues.extend(unknown.into_iter().map(|uom| Issue {
        rule: "ERP-W01".to_string(),
        error: false,
        field: "BT-130",
        message: format!("Unit \"{uom}\" has no UN/ECE code; C62 (one) is used."),
    }));
    issues
}

fn party_rules(model: &Model, out: &mut Checks) {
    let (seller, buyer) = (&model.seller, &model.buyer);
    let (seller_country, buyer_country) = (seller.country.as_deref(), buyer.country.as_deref());
    let bis = model.format == "peppol-bis-3";
    let aunz = model.format == "pint-aunz";

    out.check(
        seller.name.is_empty(),
        "BR-06",
        "BT-27",
        "Seller name is required.",
    );
    out.check(
        seller.endpoint_id.is_none(),
        "PEPPOL-EN16931-R020",
        "BT-34",
        "Seller electronic address (endpoint) is required.",
    );
    out.check(
        seller.vat_id.is_none() && seller.legal_id.is_none(),
        "BR-CO-26",
        "BT-31",
        "A seller VAT identifier or legal registration identifier is required.",
    );
    out.check(
        bis && lacks_prefix(seller.vat_id.as_deref()),
        "BR-CO-09",
        "BT-31",
        "The seller VAT identifier must start with a two-letter country prefix.",
    );
    out.check(
        bis && lacks_prefix(buyer.vat_id.as_deref()),
        "BR-CO-09",
        "BT-48",
        "The buyer VAT identifier must start with a two-letter country prefix.",
    );
    out.check(
        aunz && seller_country == Some("AU") && lacks_legal_id(seller, "0151"),
        "ALIGNED-IBR-001-AUNZ",
        "BT-30",
        "An Australian seller needs its ABN as legal registration identifier (scheme 0151).",
    );
    out.check(
        aunz && seller_country == Some("NZ") && lacks_legal_id(seller, "0088"),
        "ALIGNED-IBR-002-AUNZ",
        "BT-30",
        "A New Zealand seller needs its NZBN as legal registration identifier (scheme 0088).",
    );
    out.check(
        model.sg_trigger && (seller.street.is_none() || seller.postal_code.is_none()),
        "BR-106-GST-SG",
        "BT-35",
        "PINT SG needs the seller street and postal code.",
    );
    out.check(
        model.sg_trigger && seller.legal_id.is_none(),
        "BR-112-GST-SG",
        "BT-30",
        "PINT SG needs the seller legal registration identifier.",
    );
    out.check(
        buyer.endpoint_id.is_none(),
        "PEPPOL-EN16931-R010",
        "BT-49",
        "Buyer electronic address (endpoint) is required.",
    );
    out.check(
        buyer_country.is_none(),
        "BR-11",
        "BT-55",
        "Buyer country code is required.",
    );
    out.check(
        aunz && buyer_country == Some("AU") && lacks_legal_id(buyer, "0151"),
        "ALIGNED-IBR-004-AUNZ",
        "BT-47",
        "An Australian buyer needs its ABN as legal registration identifier (scheme 0151).",
    );
    out.check(
        aunz && buyer_country == Some("NZ") && lacks_legal_id(buyer, "0088"),
        "ALIGNED-IBR-005-AUNZ",
        "BT-47",
        "A New Zealand buyer needs its NZBN as legal registration identifier (scheme 0088).",
    );
    out.check(
        model.sg_trigger && (buyer.street.is_none() || buyer.postal_code.is_none()),
        "BR-107-GST-SG",
        "BT-50",
        "PINT SG needs the buyer street and postal code.",
    );
    out.check(
        model.ng_mode && buyer.vat_id.is_some(),
        "BR-NG-02-GST-SG",
        "BT-48",
        "A seller without a GST number must not state the buyer GST identifier.",
    );
    out.check(
        model.buyer_reference.is_none(),
        "PEPPOL-EN16931-R003",
        "BT-10",
        "A buyer reference is required.",
    );
    out.check(
        model.sg_trigger && model.credit_note && model.reason.is_none(),
        "BR-111-GST-SG",
        "BT-22",
        "A PINT SG credit note needs the reason for the credit.",
    );
}

fn line_rules(model: &Model, out: &mut Checks) {
    let lines = &model.lines;
    let format = model.format.as_str();
    let seller_vat = model.seller.vat_id.is_some();
    let buyer_vat = model.buyer.vat_id.is_some();

    out.check(
        lines.is_empty(),
        "BR-16",
        "BG-25",
        "The document needs at least one line.",
    );
    out.check(
        lines.iter().any(|line| line.name.is_empty()),
        "BR-25",
        "BT-153",
        "Every line needs an item name.",
    );
    if let Some(line) = lines.iter().find(|line| !allowed(format, &line.category)) {
        out.check(
            true,
            "ERP-E11",
            "BT-118",
            format!(
                "Tax category {} cannot be used in format {format}.",
                line.category
            ),
        );
    }
    if format != "pint-sg" {
        if let Some(code) = lines.iter().find_map(sg_code) {
            out.check(
                true,
                "ERP-E12",
                "BT-121",
                format!("Exemption reason code {code} is only valid in format pint-sg."),
            );
        }
    }

    let mut standard = lines.iter().filter(|line| line.category == "S").peekable();
    out.check(
        if model.ng_mode {
            lines.iter().any(|line| line.rate > Decimal::ZERO)
        } else {
            standard.peek().is_some() && !seller_vat
        },
        "BR-S-02",
        "BT-31",
        "Lines in category S (standard rate) need the seller VAT identifier.",
    );
    out.check(
        standard.any(|line| line.rate.is_zero()),
        "BR-S-05",
        "BT-152",
        "Lines in category S (standard rate) must have a rate above 0 %.",
    );
    for ZeroRated {
        code,
        name,
        reason,
        both,
    } in ZERO_RATED
    {
        let own: Vec<&Line> = lines.iter().filter(|line| line.category == code).collect();
        if own.is_empty() {
            continue;
        }
        if both {
            out.check(
                !seller_vat || !buyer_vat,
                format!("BR-{code}-02"),
                "BT-31",
                format!("Category {name} needs the seller and buyer VAT identifiers."),
            );
        } else {
            out.check(
                !model.ng_mode && !seller_vat,
                format!("BR-{code}-02"),
                "BT-31",
                format!("Lines in category {name} need the seller VAT identifier."),
            );
        }
        out.check(
            own.iter().any(|line| !line.rate.is_zero()),
            format!("BR-{code}-05"),
            "BT-152",
            format!("Lines in category {name} must have a 0 % rate."),
        );
        out.check(
            reason && own.iter().any(|line| !has_reason(line)),
            format!("BR-{code}-10"),
            "BT-121",
            format!("Category {name} needs an exemption reason code or text."),
        );
    }
}

/// BR-O-*: category O, outside Singapore only.
fn outside_scope_rules(model: &Model, out: &mut Checks) {
    let outside: Vec<&Line> = model
        .lines
        .iter()
        .filter(|line| line.category == "O")
        .collect();
    if model.format == "pint-sg" || outside.is_empty() {
        return;
    }
    out.check(
        model.seller.vat_id.is_some() || model.buyer.vat_id.is_some(),
        "BR-O-02",
        "BT-31",
        "Category O (not subject to VAT) must not carry seller or buyer VAT identifiers.",
    );
    out.check(
        outside.iter().any(|line| !line.rate.is_zero()),
        "BR-O-05",
        "BT-152",
        "Lines in category O (not subject to VAT) must have a 0 % rate.",
    );
    out.check(
        outside.iter().any(|line| !has_reason(line)),
        "BR-O-10",
        "BT-121",
        "Category O (not subject to VAT) needs an exemption reason code or text.",
    );
    out.check(
        outside.len() < model.lines.len(),
        "BR-O-11",
        "BT-118",
        "An invoice with category O must not contain other categories.",
    );
}
