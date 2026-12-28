//! UBL 2.1 writer for the e-invoice model (plan e-invoicing, D7). Mirrors
//! `src/main/einvoice/xml-ubl.ts` byte for byte.

use rust_decimal::Decimal;

use super::build::{m2, Line, Model, Party, TaxGroup};
use super::national::{is_danish_domestic, is_german_domestic};
use crate::reports::xml::el_a;

const CAC: &str = "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2";
const CBC: &str = "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2";

type Lines = Vec<String>;

/// CustomizationID, ProfileID and tax scheme of a format.
fn profile(format: &str) -> (&'static str, &'static str, &'static str) {
    match format {
        "pint-sg" => (
            "urn:peppol:pint:billing-1@sg-1",
            "urn:peppol:bis:billing",
            "GST",
        ),
        "pint-aunz" => (
            "urn:peppol:pint:billing-1@aunz-1",
            "urn:peppol:bis:billing",
            "GST",
        ),
        _ => (
            "urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0",
            "urn:fdc:peppol.eu:2017:poacc:billing:01:1.0",
            "VAT",
        ),
    }
}

/// A `cbc:` element; nothing when the value is empty.
fn leaf(name: &str, value: Option<&str>) -> Lines {
    leaf_a(name, None, value)
}

/// A `cbc:` element with one attribute.
fn leaf_a(name: &str, attr: Option<(&str, Option<&str>)>, value: Option<&str>) -> Lines {
    el_a("", &format!("cbc:{name}"), attr.as_slice(), value)
        .into_iter()
        .collect()
}

/// A `cac:` element around its children; nothing when there are none.
fn node(name: &str, children: Vec<Lines>) -> Lines {
    let inner = children.concat();
    if inner.is_empty() {
        return inner;
    }
    let mut out = Vec::with_capacity(inner.len() + 2);
    out.push(format!("<cac:{name}>"));
    out.extend(inner.into_iter().map(|line| format!("  {line}")));
    out.push(format!("</cac:{name}>"));
    out
}

fn party(wrapper: &str, party: &Party, scheme: &str) -> Lines {
    let address = match party.country.as_deref() {
        Some(country) => node(
            "PostalAddress",
            vec![
                leaf("StreetName", party.street.as_deref()),
                leaf("CityName", party.city.as_deref()),
                leaf("PostalZone", party.postal_code.as_deref()),
                node("Country", vec![leaf("IdentificationCode", Some(country))]),
            ],
        ),
        None => Vec::new(),
    };
    let tax = match party.vat_id.as_deref() {
        Some(vat_id) => node(
            "PartyTaxScheme",
            vec![
                leaf("CompanyID", Some(vat_id)),
                node("TaxScheme", vec![leaf("ID", Some(scheme))]),
            ],
        ),
        None => Vec::new(),
    };
    node(
        wrapper,
        vec![node(
            "Party",
            vec![
                leaf_a(
                    "EndpointID",
                    Some(("schemeID", party.endpoint_scheme.as_deref())),
                    party.endpoint_id.as_deref(),
                ),
                address,
                tax,
                node(
                    "PartyLegalEntity",
                    vec![
                        leaf("RegistrationName", Some(&party.name)),
                        leaf_a(
                            "CompanyID",
                            Some(("schemeID", party.legal_id_scheme.as_deref())),
                            party.legal_id.as_deref(),
                        ),
                    ],
                ),
                node(
                    "Contact",
                    vec![
                        // German rules want a contact point and phone; the company is the contact.
                        leaf(
                            "Name",
                            Some(party.name.as_str()).filter(|_| !party.phone.is_empty()),
                        ),
                        leaf("Telephone", Some(&party.phone)),
                        leaf("ElectronicMail", Some(&party.email)),
                    ],
                ),
            ],
        )],
    )
}

/// BR-53-GST-SG: a document total in SGD, carried as a document reference.
fn sgd_reference(document_type: &str, amount: Option<Decimal>) -> Lines {
    match amount {
        Some(amount) => node(
            "AdditionalDocumentReference",
            vec![
                leaf("ID", Some("SGD")),
                leaf("DocumentTypeCode", Some(document_type)),
                leaf("DocumentDescription", Some(&m2(amount))),
            ],
        ),
        None => Vec::new(),
    }
}

fn subtotal(
    model: &Model,
    group: &TaxGroup,
    currency: Option<(&str, Option<&str>)>,
    scheme: &str,
) -> Lines {
    // DE-R-014 wants a rate in the summary even where no VAT applies.
    let percent = match group.percent.as_deref() {
        None if is_german_domestic(model) => Some("0"),
        percent => percent,
    };
    let exempt = matches!(
        group.internal_category.as_str(),
        "E" | "AE" | "K" | "G" | "O"
    );
    let code = group
        .exemption
        .code
        .as_deref()
        .filter(|code| exempt && !matches!(*code, "ES33" | "ESN33"));
    let reason = group.exemption.text.as_deref().filter(|_| exempt);
    node(
        "TaxSubtotal",
        vec![
            leaf_a("TaxableAmount", currency, Some(&m2(group.taxable))),
            leaf_a("TaxAmount", currency, Some(&m2(group.tax))),
            node(
                "TaxCategory",
                vec![
                    leaf("ID", Some(&group.category)),
                    leaf("Percent", percent),
                    leaf("TaxExemptionReasonCode", code),
                    leaf("TaxExemptionReason", reason),
                    node("TaxScheme", vec![leaf("ID", Some(scheme))]),
                ],
            ),
        ],
    )
}

fn document_line(model: &Model, index: usize, line: &Line, root: &str, scheme: &str) -> Lines {
    let currency = Some(("currencyID", Some(model.currency.as_str())));
    let unit = Some(("unitCode", Some(line.unit_code)));
    let quantity = if model.credit_note {
        "CreditedQuantity"
    } else {
        "InvoicedQuantity"
    };
    node(
        &format!("{root}Line"),
        vec![
            leaf("ID", Some(&(index + 1).to_string())),
            leaf_a(quantity, unit, Some(&line.qty)),
            leaf_a("LineExtensionAmount", currency, Some(&m2(line.net))),
            node(
                "Item",
                vec![
                    leaf("Name", Some(&line.name)),
                    node(
                        "SellersItemIdentification",
                        vec![leaf("ID", line.sku.as_deref())],
                    ),
                    node(
                        "ClassifiedTaxCategory",
                        vec![
                            leaf("ID", Some(&line.out_category)),
                            leaf("Percent", line.out_percent.as_deref()),
                            node("TaxScheme", vec![leaf("ID", Some(scheme))]),
                        ],
                    ),
                ],
            ),
            node(
                "Price",
                vec![
                    leaf_a("PriceAmount", currency, Some(&line.price)),
                    leaf_a("BaseQuantity", unit, line.base_qty.as_deref()),
                ],
            ),
        ],
    )
}

/// Serialise the model; the caller has already checked the rules.
pub(super) fn to_xml(model: &Model) -> String {
    let (customization, profile_id, scheme) = profile(&model.format);
    let root = if model.credit_note {
        "CreditNote"
    } else {
        "Invoice"
    };
    let currency = Some(("currencyID", Some(model.currency.as_str())));

    let delivery = if model.lines.iter().any(|line| line.category == "K") {
        node(
            "Delivery",
            vec![
                leaf("ActualDeliveryDate", Some(&model.issue_date)),
                node(
                    "DeliveryLocation",
                    vec![node(
                        "Address",
                        vec![
                            leaf("CityName", model.buyer.city.as_deref()),
                            leaf("PostalZone", model.buyer.postal_code.as_deref()),
                            node(
                                "Country",
                                vec![leaf("IdentificationCode", model.buyer.country.as_deref())],
                            ),
                        ],
                    )],
                ),
            ],
        )
    } else {
        Vec::new()
    };
    let payment = match model.payment_account_id.as_deref() {
        Some(account) if !model.credit_note || is_german_domestic(model) => node(
            "PaymentMeans",
            vec![
                // 58 is a transfer to an IBAN; Danish rules do not allow the general 30.
                leaf(
                    "PaymentMeansCode",
                    Some(if is_danish_domestic(model) {
                        "58"
                    } else {
                        "30"
                    }),
                ),
                leaf("PaymentID", Some(&model.label)),
                node(
                    "PayeeFinancialAccount",
                    vec![
                        leaf("ID", Some(account)),
                        leaf("Name", model.payment_account_name.as_deref()),
                        node(
                            "FinancialInstitutionBranch",
                            vec![leaf("ID", model.payment_bic.as_deref())],
                        ),
                    ],
                ),
            ],
        ),
        _ => Vec::new(),
    };
    let mut tax_total = vec![leaf_a("TaxAmount", currency, Some(&m2(model.tax_total)))];
    tax_total.extend(
        model
            .groups
            .iter()
            .map(|group| subtotal(model, group, currency, scheme)),
    );
    let sgd_total = match &model.sgd {
        Some(sgd) => node(
            "TaxTotal",
            vec![leaf_a(
                "TaxAmount",
                Some(("currencyID", Some("SGD"))),
                Some(&m2(sgd.tax)),
            )],
        ),
        None => Vec::new(),
    };
    let rounding = (!model.rounding.is_zero()).then(|| m2(model.rounding));

    let mut body = vec![
        leaf("CustomizationID", Some(customization)),
        leaf("ProfileID", Some(profile_id)),
        leaf("ID", Some(&model.label)),
        leaf("UUID", model.uuid.as_deref()),
        leaf("IssueDate", Some(&model.issue_date)),
        leaf("DueDate", model.due_date.as_deref()),
        if model.credit_note {
            leaf("CreditNoteTypeCode", Some("381"))
        } else {
            leaf("InvoiceTypeCode", Some("380"))
        },
        leaf("Note", model.reason.as_deref()),
        leaf("DocumentCurrencyCode", Some(&model.currency)),
        leaf("TaxCurrencyCode", model.sgd.as_ref().map(|_| "SGD")),
        leaf("BuyerReference", model.buyer_reference.as_deref()),
        node(
            "BillingReference",
            vec![node(
                "InvoiceDocumentReference",
                vec![leaf("ID", model.invoice_number.as_deref())],
            )],
        ),
        sgd_reference(
            "sgdtotal-excl-gst",
            model.sgd.as_ref().map(|sgd| sgd.exclusive),
        ),
        sgd_reference(
            "sgdtotal-incl-gst",
            model.sgd.as_ref().map(|sgd| sgd.inclusive),
        ),
        party("AccountingSupplierParty", &model.seller, scheme),
        party("AccountingCustomerParty", &model.buyer, scheme),
        delivery,
        payment,
        node(
            "PaymentTerms",
            vec![leaf(
                "Note",
                Some(&format!("Net {} days", model.terms_days)),
            )],
        ),
        node("TaxTotal", tax_total),
        sgd_total,
        node(
            "LegalMonetaryTotal",
            vec![
                leaf_a("LineExtensionAmount", currency, Some(&m2(model.line_total))),
                leaf_a("TaxExclusiveAmount", currency, Some(&m2(model.line_total))),
                leaf_a(
                    "TaxInclusiveAmount",
                    currency,
                    Some(&m2(model.inclusive_total)),
                ),
                leaf_a("PayableRoundingAmount", currency, rounding.as_deref()),
                leaf_a("PayableAmount", currency, Some(&m2(model.payable))),
            ],
        ),
    ];
    body.extend(
        model
            .lines
            .iter()
            .enumerate()
            .map(|(index, line)| document_line(model, index, line, root, scheme)),
    );

    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str(&format!(
        "<{root} xmlns=\"urn:oasis:names:specification:ubl:schema:xsd:{root}-2\" \
         xmlns:cac=\"{CAC}\" xmlns:cbc=\"{CBC}\">\n"
    ));
    for line in body.concat() {
        out.push_str("  ");
        out.push_str(&line);
        out.push('\n');
    }
    out.push_str(&format!("</{root}>\n"));
    out
}
