//! Generic payroll engine (plan global-ready, design D7).
//!
//! Direct port of `src/main/payroll/generic.ts` (the TypeScript is the
//! oracle): decimal strings in and out, every figure rounded half up to the
//! base currency's decimals, and brackets applied without intermediate
//! rounding.

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Map, Value};

use crate::jsfmt;
use crate::payroll::tax;

#[derive(Debug, Clone)]
pub struct SchemeItem {
    pub code: String,
    pub name: String,
    pub kind: String,
    pub calc: String,
    pub rate: Option<String>,
    pub amount: Option<String>,
    pub base: String,
    pub cap: Option<String>,
    pub pre_tax: bool,
}

#[derive(Debug, Clone)]
pub struct Bracket {
    pub up_to: Option<String>,
    pub rate: String,
}

#[derive(Debug, Clone)]
pub struct Scheme {
    pub items: Vec<SchemeItem>,
    pub annualize: bool,
    pub brackets: Vec<Bracket>,
    pub work_days_per_month: String,
    pub overtime_divisor: String,
    pub overtime_multiplier: String,
    pub restday_multiplier: String,
}

#[derive(Debug, Clone)]
pub struct GenericInput {
    pub salary: String,
    pub allowance: String,
    pub daily_allowance: String,
    pub unpaid_deduction: String,
    pub overtime: String,
    pub bonus: String,
    pub other_deduction: String,
    pub loan_deduction: String,
    pub overtime_eligible: bool,
    pub ot_workday_hours: String,
    pub ot_restday_hours: String,
}

#[derive(Debug, Clone)]
pub struct ResultItem {
    pub code: String,
    pub name: String,
    pub kind: String,
    pub amount: String,
}

#[derive(Debug, Clone)]
pub struct GenericResult {
    pub earnings: String,
    pub overtime_pay: String,
    pub daily_allowance: String,
    pub unpaid_deduction: String,
    pub taxable_gross: String,
    pub pph21: String,
    pub net_pay: String,
    pub employer_bpjs: String,
    pub employee_deductions: String,
    pub items: Vec<ResultItem>,
}

impl GenericResult {
    pub fn to_json(&self) -> Value {
        let items: Vec<Value> = self
            .items
            .iter()
            .map(|item| {
                json!({
                    "code": item.code,
                    "name": item.name,
                    "kind": item.kind,
                    "amount": item.amount,
                })
            })
            .collect();
        json!({
            "earnings": self.earnings,
            "overtimePay": self.overtime_pay,
            "dailyAllowance": self.daily_allowance,
            "unpaidDeduction": self.unpaid_deduction,
            "taxableGross": self.taxable_gross,
            "pph21": self.pph21,
            "netPay": self.net_pay,
            "employerBpjs": self.employer_bpjs,
            "employeeDeductions": self.employee_deductions,
            "items": items,
        })
    }
}

pub fn default_scheme() -> Scheme {
    Scheme {
        items: Vec::new(),
        annualize: true,
        brackets: Vec::new(),
        work_days_per_month: "21".to_string(),
        overtime_divisor: "173".to_string(),
        overtime_multiplier: "1.5".to_string(),
        restday_multiplier: "2".to_string(),
    }
}

impl Scheme {
    /// The scheme in canonical key order (what `payroll:getScheme` answers).
    pub fn to_json(&self) -> Value {
        let items: Vec<Value> = self.items.iter().map(SchemeItem::to_json).collect();
        let brackets: Vec<Value> = self
            .brackets
            .iter()
            .map(|b| {
                json!({
                    "upTo": match &b.up_to {
                        Some(up) => json!(up),
                        None => Value::Null,
                    },
                    "rate": b.rate,
                })
            })
            .collect();
        json!({
            "items": items,
            "incomeTax": {
                "annualize": self.annualize,
                "brackets": brackets,
            },
            "workDaysPerMonth": self.work_days_per_month,
            "overtimeDivisor": self.overtime_divisor,
            "overtimeMultiplier": self.overtime_multiplier,
            "restdayMultiplier": self.restday_multiplier,
        })
    }

    /// Rebuild the scheme from a JSON value in canonical order, dropping
    /// unknown keys. Missing fields keep the default.
    pub fn from_json(value: &Value) -> Scheme {
        let mut out = default_scheme();
        let Some(object) = value.as_object() else {
            return out;
        };
        if let Some(items) = object.get("items").and_then(Value::as_array) {
            out.items = items
                .iter()
                .filter_map(|item| {
                    let item = item.as_object()?;
                    Some(SchemeItem {
                        code: string_of(item.get("code")),
                        name: string_of(item.get("name")),
                        kind: string_of(item.get("kind")),
                        calc: string_of(item.get("calc")),
                        rate: nullable_string(item.get("rate")),
                        amount: nullable_string(item.get("amount")),
                        base: string_of(item.get("base")),
                        cap: nullable_string(item.get("cap")),
                        pre_tax: item.get("preTax").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect();
        }
        if let Some(income_tax) = object.get("incomeTax").and_then(Value::as_object) {
            out.annualize = income_tax
                .get("annualize")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            if let Some(brackets) = income_tax.get("brackets").and_then(Value::as_array) {
                out.brackets = brackets
                    .iter()
                    .filter_map(|bracket| {
                        let bracket = bracket.as_object()?;
                        Some(Bracket {
                            up_to: nullable_string(bracket.get("upTo")),
                            rate: string_of(bracket.get("rate")),
                        })
                    })
                    .collect();
            }
        }
        for (key, field) in [
            ("workDaysPerMonth", &mut out.work_days_per_month),
            ("overtimeDivisor", &mut out.overtime_divisor),
            ("overtimeMultiplier", &mut out.overtime_multiplier),
            ("restdayMultiplier", &mut out.restday_multiplier),
        ] {
            if let Some(value) = object.get(key).and_then(Value::as_str) {
                *field = value.to_string();
            }
        }
        out
    }

    /// The first rule the scheme breaks, or None. Checked in the design's
    /// order: per item in list order (duplicate, earning base, missing rate,
    /// missing amount), then per bracket (only the last may be open, then
    /// ascending), then that the last bracket is open.
    pub fn problem(&self) -> Option<String> {
        let mut seen: Vec<&str> = Vec::new();
        for item in &self.items {
            if seen.contains(&item.code.as_str()) {
                return Some(format!("duplicate item code: {}", item.code));
            }
            seen.push(&item.code);
            if item.kind == "earning" && item.base != "wage" {
                return Some(format!("earning items must use base wage: {}", item.code));
            }
            if item.calc == "percent" && item.rate.is_none() {
                return Some(format!("rate is required for percent items: {}", item.code));
            }
            if item.calc == "fixed" && item.amount.is_none() {
                return Some(format!("amount is required for fixed items: {}", item.code));
            }
        }
        let mut previous: Option<Decimal> = None;
        for (index, bracket) in self.brackets.iter().enumerate() {
            match &bracket.up_to {
                None => {
                    if index != self.brackets.len() - 1 {
                        return Some("only the last bracket may be open".to_string());
                    }
                    break;
                }
                Some(up_to) => {
                    let value = tax::parse(up_to);
                    if previous.is_some_and(|prev| value <= prev) {
                        return Some("brackets must ascend".to_string());
                    }
                    previous = Some(value);
                }
            }
        }
        if self
            .brackets
            .last()
            .is_some_and(|bracket| bracket.up_to.is_some())
        {
            return Some("the last bracket must be open".to_string());
        }
        None
    }
}

impl SchemeItem {
    fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("code".to_string(), json!(self.code));
        out.insert("name".to_string(), json!(self.name));
        out.insert("kind".to_string(), json!(self.kind));
        out.insert("calc".to_string(), json!(self.calc));
        out.insert(
            "rate".to_string(),
            match &self.rate {
                Some(rate) => json!(rate),
                None => Value::Null,
            },
        );
        out.insert(
            "amount".to_string(),
            match &self.amount {
                Some(amount) => json!(amount),
                None => Value::Null,
            },
        );
        out.insert("base".to_string(), json!(self.base));
        out.insert(
            "cap".to_string(),
            match &self.cap {
                Some(cap) => json!(cap),
                None => Value::Null,
            },
        );
        out.insert("preTax".to_string(), json!(self.pre_tax));
        Value::Object(out)
    }
}

fn string_of(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn nullable_string(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_string)
}

fn dmin(a: Decimal, b: Decimal) -> Decimal {
    if a < b {
        a
    } else {
        b
    }
}

fn dmax(a: Decimal, b: Decimal) -> Decimal {
    if a > b {
        a
    } else {
        b
    }
}

fn round_to(d: Decimal, decimals: u32) -> Decimal {
    d.round_dp_with_strategy(decimals, RoundingStrategy::MidpointAwayFromZero)
}

fn fixed(d: Decimal, decimals: u32) -> String {
    jsfmt::to_fixed(&round_to(d, decimals), decimals)
}

pub fn compute(input: &GenericInput, scheme: &Scheme, decimals: u32) -> GenericResult {
    let salary = tax::parse(&input.salary);
    let allowance = tax::parse(&input.allowance);
    let wage = salary + allowance;
    let daily = tax::parse(&input.daily_allowance);
    let unpaid = tax::parse(&input.unpaid_deduction);

    let mut ot_pay = Decimal::ZERO;
    if input.overtime_eligible {
        let divisor = tax::parse(&scheme.overtime_divisor);
        let hours = tax::parse(&input.ot_workday_hours) * tax::parse(&scheme.overtime_multiplier)
            + tax::parse(&input.ot_restday_hours) * tax::parse(&scheme.restday_multiplier);
        let denominator = if divisor > Decimal::ZERO {
            divisor
        } else {
            Decimal::from(173)
        };
        ot_pay = round_to(wage / denominator * hours, decimals);
    }

    let base_of = |item: &SchemeItem, gross: Decimal| -> Decimal {
        let raw = if item.base == "gross" { gross } else { wage };
        match &item.cap {
            Some(cap) => dmin(raw, tax::parse(cap)),
            None => raw,
        }
    };

    let amount_of = |item: &SchemeItem, gross: Decimal| -> Decimal {
        if item.calc == "percent" {
            round_to(
                base_of(item, gross) * tax::parse(item.rate.as_deref().unwrap_or("0"))
                    / Decimal::from(100),
                decimals,
            )
        } else {
            round_to(tax::parse(item.amount.as_deref().unwrap_or("0")), decimals)
        }
    };

    let mut earning_items = Decimal::ZERO;
    for item in &scheme.items {
        if item.kind == "earning" {
            earning_items += amount_of(item, wage);
        }
    }

    let earnings = salary
        + allowance
        + daily
        + tax::parse(&input.overtime)
        + ot_pay
        + tax::parse(&input.bonus)
        + earning_items
        - unpaid;

    let mut deduction_items = Decimal::ZERO;
    let mut pre_tax_deductions = Decimal::ZERO;
    let mut employer_items = Decimal::ZERO;
    let mut items = Vec::new();
    for item in &scheme.items {
        let amount = amount_of(item, earnings);
        items.push(ResultItem {
            code: item.code.clone(),
            name: item.name.clone(),
            kind: item.kind.clone(),
            amount: fixed(amount, decimals),
        });
        match item.kind.as_str() {
            "deduction" => {
                deduction_items += amount;
                if item.pre_tax {
                    pre_tax_deductions += amount;
                }
            }
            "employer" => employer_items += amount,
            _ => {}
        }
    }

    let taxable = earnings - pre_tax_deductions;
    let assessed = if scheme.annualize {
        taxable * Decimal::from(12)
    } else {
        taxable
    };
    let mut progressive = Decimal::ZERO;
    let mut lower = Decimal::ZERO;
    for bracket in &scheme.brackets {
        let upper = match &bracket.up_to {
            Some(up) => tax::parse(up),
            None => assessed,
        };
        if assessed <= lower {
            break;
        }
        progressive +=
            (dmin(assessed, upper) - lower) * tax::parse(&bracket.rate) / Decimal::from(100);
        lower = upper;
    }
    let tax = {
        let raw = if scheme.annualize {
            progressive / Decimal::from(12)
        } else {
            progressive
        };
        dmax(round_to(raw, decimals), Decimal::ZERO)
    };

    let net = earnings
        - deduction_items
        - tax
        - tax::parse(&input.other_deduction)
        - tax::parse(&input.loan_deduction);

    GenericResult {
        earnings: fixed(earnings, decimals),
        overtime_pay: fixed(ot_pay, decimals),
        daily_allowance: fixed(daily, decimals),
        unpaid_deduction: fixed(unpaid, decimals),
        taxable_gross: fixed(taxable, decimals),
        pph21: fixed(tax, decimals),
        net_pay: fixed(net, decimals),
        employer_bpjs: fixed(employer_items, decimals),
        employee_deductions: fixed(deduction_items, decimals),
        items,
    }
}

/// Ported from `tests/payroll-generic-engine.test.ts`; expected values are
/// the ones worked out by hand there.
#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> GenericInput {
        let zero = || "0".to_string();
        GenericInput {
            salary: zero(),
            allowance: zero(),
            daily_allowance: zero(),
            unpaid_deduction: zero(),
            overtime: zero(),
            bonus: zero(),
            other_deduction: zero(),
            loan_deduction: zero(),
            overtime_eligible: true,
            ot_workday_hours: zero(),
            ot_restday_hours: zero(),
        }
    }

    fn salary(amount: &str) -> GenericInput {
        GenericInput {
            salary: amount.to_string(),
            ..input()
        }
    }

    fn percent(code: &str, kind: &str, rate: &str) -> SchemeItem {
        SchemeItem {
            code: code.to_string(),
            name: code.to_string(),
            kind: kind.to_string(),
            calc: "percent".to_string(),
            rate: Some(rate.to_string()),
            amount: None,
            base: "wage".to_string(),
            cap: None,
            pre_tax: false,
        }
    }

    fn fixed_item(code: &str, kind: &str, amount: &str) -> SchemeItem {
        SchemeItem {
            calc: "fixed".to_string(),
            rate: None,
            amount: Some(amount.to_string()),
            ..percent(code, kind, "0")
        }
    }

    fn on_gross(item: SchemeItem) -> SchemeItem {
        SchemeItem {
            base: "gross".to_string(),
            ..item
        }
    }

    fn capped(item: SchemeItem, cap: &str) -> SchemeItem {
        SchemeItem {
            cap: Some(cap.to_string()),
            ..item
        }
    }

    fn pre_tax(item: SchemeItem) -> SchemeItem {
        SchemeItem {
            pre_tax: true,
            ..item
        }
    }

    fn with_items(items: Vec<SchemeItem>) -> Scheme {
        Scheme {
            items,
            ..default_scheme()
        }
    }

    fn with_tax(annualize: bool, brackets: &[(Option<&str>, &str)]) -> Scheme {
        Scheme {
            annualize,
            brackets: brackets
                .iter()
                .map(|(up_to, rate)| Bracket {
                    up_to: up_to.map(str::to_string),
                    rate: rate.to_string(),
                })
                .collect(),
            ..default_scheme()
        }
    }

    const TIERS: [(Option<&str>, &str); 3] =
        [(Some("1000"), "0"), (Some("2500"), "10"), (None, "25")];

    fn amounts(result: &GenericResult) -> Vec<&str> {
        result
            .items
            .iter()
            .map(|item| item.amount.as_str())
            .collect()
    }

    #[test]
    fn no_items_and_no_brackets_pay_the_wage_untaxed_in_key_order() {
        let result = compute(
            &GenericInput {
                allowance: "200".to_string(),
                ..salary("3000")
            },
            &default_scheme(),
            2,
        );
        assert_eq!(
            result.to_json().to_string(),
            concat!(
                r#"{"earnings":"3200.00","overtimePay":"0.00","dailyAllowance":"0.00","#,
                r#""unpaidDeduction":"0.00","taxableGross":"3200.00","pph21":"0.00","#,
                r#""netPay":"3200.00","employerBpjs":"0.00","employeeDeductions":"0.00","items":[]}"#
            )
        );
    }

    #[test]
    fn brackets_apply_to_the_monthly_figure_when_annualize_is_off() {
        // 1000 x 0% + 1500 x 10% + 500 x 25% = 0 + 150 + 125 = 275.
        let result = compute(&salary("3000"), &with_tax(false, &TIERS), 2);
        assert_eq!(result.taxable_gross, "3000.00");
        assert_eq!(result.pph21, "275.00");
        assert_eq!(result.net_pay, "2725.00");
    }

    #[test]
    fn annualizes_then_rounds_once_half_up() {
        // 6000 x 12 = 72000; 150 + 69500 x 25% = 17525; / 12 = 1460.41666.. -> 1460.42.
        let result = compute(&salary("6000"), &with_tax(true, &TIERS), 2);
        assert_eq!(result.pph21, "1460.42");
        assert_eq!(result.net_pay, "4539.58");
        // Inside the first, untaxed bracket: no tax.
        let low = compute(&salary("80"), &with_tax(true, &TIERS), 2);
        assert_eq!(low.pph21, "0.00");
    }

    #[test]
    fn caps_and_bases_of_percent_items_and_employer_items_leave_net_alone() {
        // wage 5000, bonus 1000 -> gross 6000.
        // A: 10% of min(5000, 4000) = 400; B: 10% of 6000 = 600;
        // C: 2% of min(6000, 5500) = 110; ER: 3% of 5000 = 150.
        let result = compute(
            &GenericInput {
                bonus: "1000".to_string(),
                ..salary("5000")
            },
            &with_items(vec![
                capped(percent("A", "deduction", "10"), "4000"),
                on_gross(percent("B", "deduction", "10")),
                capped(on_gross(percent("C", "deduction", "2")), "5500"),
                percent("ER", "employer", "3"),
            ]),
            2,
        );
        assert_eq!(
            result.to_json(),
            json!({
                "earnings": "6000.00",
                "overtimePay": "0.00",
                "dailyAllowance": "0.00",
                "unpaidDeduction": "0.00",
                "taxableGross": "6000.00",
                "pph21": "0.00",
                "netPay": "4890.00",
                "employerBpjs": "150.00",
                "employeeDeductions": "1110.00",
                "items": [
                    { "code": "A", "name": "A", "kind": "deduction", "amount": "400.00" },
                    { "code": "B", "name": "B", "kind": "deduction", "amount": "600.00" },
                    { "code": "C", "name": "C", "kind": "deduction", "amount": "110.00" },
                    { "code": "ER", "name": "ER", "kind": "employer", "amount": "150.00" },
                ],
            })
        );
    }

    #[test]
    fn pre_tax_deductions_lower_taxable_pay_others_only_net_pay() {
        // PEN 5% of 4000 = 200 pre-tax; UNION 50 after tax; taxable 3800:
        // 1500 x 10% + 1300 x 25% = 475; net = 4000 - 250 - 475 = 3275.
        let scheme = Scheme {
            items: vec![
                pre_tax(percent("PEN", "deduction", "5")),
                fixed_item("UNION", "deduction", "50"),
            ],
            ..with_tax(false, &TIERS)
        };
        let result = compute(&salary("4000"), &scheme, 2);
        assert_eq!(result.taxable_gross, "3800.00");
        assert_eq!(result.pph21, "475.00");
        assert_eq!(result.employee_deductions, "250.00");
        assert_eq!(result.net_pay, "3275.00");
    }

    #[test]
    fn earning_items_join_earnings_and_the_gross_base() {
        // MEAL 99.995 -> 100.00; BONUS 10% of min(2000, 1500) = 150;
        // gross = 2250; NI 10% of gross = 225.
        let result = compute(
            &salary("2000"),
            &with_items(vec![
                fixed_item("MEAL", "earning", "99.995"),
                capped(percent("BONUS", "earning", "10"), "1500"),
                on_gross(percent("NI", "deduction", "10")),
            ]),
            2,
        );
        assert_eq!(result.earnings, "2250.00");
        assert_eq!(result.employee_deductions, "225.00");
        assert_eq!(result.net_pay, "2025.00");
        assert_eq!(amounts(&result), ["100.00", "150.00", "225.00"]);
    }

    #[test]
    fn rounds_half_up_to_the_currency_decimals() {
        // 333333 x 1.25% = 4166.6625 -> 4167 (JPY, 0 dp) / 4166.66 (GBP, 2 dp).
        let scheme = with_items(vec![percent("SI", "deduction", "1.25")]);
        let yen = compute(&salary("333333"), &scheme, 0);
        assert_eq!(yen.earnings, "333333");
        assert_eq!(yen.employee_deductions, "4167");
        assert_eq!(yen.net_pay, "329166");
        assert_eq!(yen.pph21, "0");
        assert_eq!(amounts(&yen), ["4167"]);
        let pound = compute(&salary("333333"), &scheme, 2);
        assert_eq!(pound.earnings, "333333.00");
        assert_eq!(pound.employee_deductions, "4166.66");
        assert_eq!(pound.net_pay, "329166.34");
        assert_eq!(amounts(&pound), ["4166.66"]);
        // 1001 x 12 = 12012; 11012 x 10% / 12 = 91.766.. -> 92.
        let taxed = with_tax(true, &[(Some("1000"), "0"), (None, "10")]);
        assert_eq!(compute(&salary("1001"), &taxed, 0).pph21, "92");
    }

    #[test]
    fn overtime_from_hours_for_eligible_employees_only() {
        // wage 3460 / 173 = 20 an hour; 10 h x 1.5 + 4 h x 2 = 23 -> 460.
        let hours = GenericInput {
            allowance: "460".to_string(),
            ot_workday_hours: "10".to_string(),
            ot_restday_hours: "4".to_string(),
            ..salary("3000")
        };
        let paid = compute(&hours, &default_scheme(), 2);
        assert_eq!(paid.overtime_pay, "460.00");
        assert_eq!(paid.earnings, "3920.00");
        // Other multipliers from the scheme: 10 x 2 + 4 x 3 = 32 -> 640.
        let custom = Scheme {
            overtime_multiplier: "2".to_string(),
            restday_multiplier: "3".to_string(),
            ..default_scheme()
        };
        assert_eq!(compute(&hours, &custom, 2).overtime_pay, "640.00");
        let not_eligible = GenericInput {
            overtime_eligible: false,
            ..hours
        };
        let unpaid = compute(&not_eligible, &default_scheme(), 2);
        assert_eq!(unpaid.overtime_pay, "0.00");
        assert_eq!(unpaid.earnings, "3460.00");
    }

    #[test]
    fn earnings_and_net_take_every_typed_amount() {
        // 3000 + 100 + 210 + 50 + 300 - 142.86 = 3517.14; net - 20 - 30.
        let result = compute(
            &GenericInput {
                allowance: "100".to_string(),
                daily_allowance: "210".to_string(),
                overtime: "50".to_string(),
                bonus: "300".to_string(),
                unpaid_deduction: "142.86".to_string(),
                other_deduction: "20".to_string(),
                loan_deduction: "30".to_string(),
                ..salary("3000")
            },
            &default_scheme(),
            2,
        );
        assert_eq!(result.earnings, "3517.14");
        assert_eq!(result.daily_allowance, "210.00");
        assert_eq!(result.unpaid_deduction, "142.86");
        assert_eq!(result.taxable_gross, "3517.14");
        assert_eq!(result.net_pay, "3467.14");
    }

    #[test]
    fn negative_tax_is_floored_at_zero() {
        // earnings 100, PEN 300 pre-tax -> taxable -200; tax -20 -> 0.
        let scheme = Scheme {
            items: vec![pre_tax(fixed_item("PEN", "deduction", "300"))],
            ..with_tax(false, &[(None, "10")])
        };
        let result = compute(&salary("100"), &scheme, 2);
        assert_eq!(result.taxable_gross, "-200.00");
        assert_eq!(result.pph21, "0.00");
        assert_eq!(result.net_pay, "-200.00");
    }

    #[test]
    fn fixed_items_ignore_the_cap_and_the_rate() {
        let item = SchemeItem {
            rate: Some("50".to_string()),
            ..capped(fixed_item("X", "employer", "75.5"), "10")
        };
        let result = compute(&salary("1000"), &with_items(vec![item]), 2);
        assert_eq!(result.employer_bpjs, "75.50");
        assert_eq!(amounts(&result), ["75.50"]);
    }
}
