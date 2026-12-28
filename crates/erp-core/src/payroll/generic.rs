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
