//! Reference data shared with the TypeScript engine (plan global-ready, D1).
//!
//! The JSON files under `src/shared/data/` are the single source: this
//! module embeds them with `include_str!` and parses each once into a
//! `OnceLock`, so both engines answer from identical data.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::de::DeserializeOwned;
use serde::Deserialize;

const COUNTRIES_JSON: &str = include_str!("../../../src/shared/data/countries.json");
const CURRENCIES_JSON: &str = include_str!("../../../src/shared/data/currencies.json");
const TAX_PRESETS_JSON: &str = include_str!("../../../src/shared/data/tax-presets.json");
const DEFAULT_ACCOUNT_NAMES_JSON: &str =
    include_str!("../../../src/shared/data/default-account-names.json");

#[derive(Debug, Clone, Deserialize)]
pub struct Country {
    pub code: String,
    pub name: String,
    pub currency: String,
    pub locale: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Currency {
    pub code: String,
    pub name: String,
    pub symbol: String,
    pub decimals: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaxCode {
    pub code: String,
    pub name: String,
    pub rate: String,
    pub kind: String,
    pub is_withholding: bool,
    pub output_account_code: Option<String>,
    pub input_account_code: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaxPreset {
    pub country: String,
    pub name: String,
    pub tax_label: String,
    pub tax_id_label: String,
    pub rates_as_of: String,
    pub rounding: String,
    pub default_sales: Option<String>,
    pub default_purchase: Option<String>,
    pub codes: Vec<TaxCode>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BilingualName {
    pub id: String,
    pub en: String,
}

fn parse<T: DeserializeOwned>(raw: &'static str, file: &str) -> T {
    serde_json::from_str(raw).unwrap_or_else(|err| panic!("invalid {file}: {err}"))
}

static COUNTRIES: OnceLock<Vec<Country>> = OnceLock::new();
static CURRENCIES: OnceLock<Vec<Currency>> = OnceLock::new();
static TAX_PRESETS: OnceLock<Vec<TaxPreset>> = OnceLock::new();
static DEFAULT_ACCOUNT_NAMES: OnceLock<BTreeMap<String, BilingualName>> = OnceLock::new();

/// Every ISO 3166-1 alpha-2 country, sorted by code.
pub fn countries() -> &'static [Country] {
    COUNTRIES
        .get_or_init(|| parse(COUNTRIES_JSON, "countries.json"))
        .as_slice()
}

/// Every active ISO 4217 currency, sorted by code.
pub fn currencies() -> &'static [Currency] {
    CURRENCIES
        .get_or_init(|| parse(CURRENCIES_JSON, "currencies.json"))
        .as_slice()
}

/// The tax presets of design D4, in preset order.
pub fn tax_presets() -> &'static [TaxPreset] {
    TAX_PRESETS
        .get_or_init(|| parse(TAX_PRESETS_JSON, "tax-presets.json"))
        .as_slice()
}

pub fn find_country(code: &str) -> Option<&'static Country> {
    countries().iter().find(|country| country.code == code)
}

pub fn find_currency(code: &str) -> Option<&'static Currency> {
    currencies().iter().find(|currency| currency.code == code)
}

/// The country's tax preset, or `None` when it has none.
pub fn preset_for(country: &str) -> Option<&'static TaxPreset> {
    tax_presets()
        .iter()
        .find(|preset| preset.country == country)
}

/// ISO 4217 minor units; a code the catalogue does not know has two.
pub fn currency_decimals(code: &str) -> u32 {
    find_currency(code).map_or(2, |currency| currency.decimals)
}

/// Seeded chart-of-accounts names by code (Indonesian and English).
pub fn default_account_names() -> &'static BTreeMap<String, BilingualName> {
    DEFAULT_ACCOUNT_NAMES
        .get_or_init(|| parse(DEFAULT_ACCOUNT_NAMES_JSON, "default-account-names.json"))
}

pub fn default_account_name(code: &str) -> Option<&'static BilingualName> {
    default_account_names().get(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_three_data_files_parse() {
        assert_eq!(countries().len(), 249);
        assert!(currencies().len() > 150);
        assert_eq!(tax_presets().len(), 16);
        assert_eq!(default_account_names().len(), 41);
    }

    #[test]
    fn countries_are_sorted_and_unique() {
        let mut codes: Vec<&str> = countries()
            .iter()
            .map(|country| country.code.as_str())
            .collect();
        let mut sorted = codes.clone();
        sorted.sort_unstable();
        sorted.dedup();
        codes.sort_unstable();
        assert_eq!(codes, sorted);
    }

    #[test]
    fn every_country_currency_exists() {
        for country in countries() {
            assert!(
                find_currency(&country.currency).is_some(),
                "{} names unknown currency {}",
                country.code,
                country.currency
            );
        }
    }

    #[test]
    fn decimals_and_presets_match_the_design() {
        assert_eq!(currency_decimals("IDR"), 0);
        assert_eq!(currency_decimals("KWD"), 3);
        assert_eq!(currency_decimals("USD"), 2);
        assert_eq!(currency_decimals("ZZZ"), 2);
        assert_eq!(
            preset_for("GB").map(|preset| preset.tax_label.as_str()),
            Some("VAT")
        );
        assert!(preset_for("JP").is_none());
        let canada = preset_for("CA").expect("CA preset");
        assert_eq!(canada.codes[0].code, "GST5");
        assert_eq!(canada.codes[0].name, "GST 5%");
        assert_eq!(
            default_account_name("1100").map(|name| name.en.as_str()),
            Some("Cash")
        );
    }
}
