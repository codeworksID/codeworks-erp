//! Indonesian payroll arithmetic: BPJS contributions and PPh 21.
//!
//! A direct port of `src/main/payroll/tax.ts` (the TypeScript is the
//! oracle): amount rounding half up to whole rupiah, the TER tables with
//! inclusive upper bounds, the December Pasal 17 true-up, BPJS wage caps
//! and Kepmenaker 102/2004 overtime.

use std::str::FromStr;

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{json, Value};

use crate::jsfmt;

pub(crate) const TER_A: &[(i64, &str)] = &[
    (5400000, "0"),
    (5650000, "0.25"),
    (5950000, "0.5"),
    (6300000, "0.75"),
    (6750000, "1"),
    (7500000, "1.25"),
    (8550000, "1.5"),
    (9650000, "1.75"),
    (10050000, "2"),
    (10350000, "2.25"),
    (10700000, "2.5"),
    (11050000, "3"),
    (11600000, "3.5"),
    (12500000, "4"),
    (13750000, "5"),
    (15100000, "6"),
    (16950000, "7"),
    (19750000, "8"),
    (24150000, "9"),
    (26450000, "10"),
    (28000000, "11"),
    (30050000, "12"),
    (32400000, "13"),
    (35400000, "14"),
    (39100000, "15"),
    (43850000, "16"),
    (47800000, "17"),
    (51400000, "18"),
    (56300000, "19"),
    (62200000, "20"),
    (68600000, "21"),
    (77500000, "22"),
    (89000000, "23"),
    (103000000, "24"),
    (125000000, "25"),
    (157000000, "26"),
    (206000000, "27"),
    (337000000, "28"),
    (454000000, "29"),
    (550000000, "30"),
    (695000000, "31"),
    (910000000, "32"),
    (1400000000, "33"),
    (i64::MAX, "34"),
];

pub(crate) const TER_B: &[(i64, &str)] = &[
    (6200000, "0"),
    (6500000, "0.25"),
    (6850000, "0.5"),
    (7300000, "0.75"),
    (9200000, "1"),
    (10750000, "1.5"),
    (11250000, "2"),
    (11600000, "2.5"),
    (12600000, "3"),
    (13600000, "4"),
    (14950000, "5"),
    (16400000, "6"),
    (18450000, "7"),
    (21850000, "8"),
    (26000000, "9"),
    (27700000, "10"),
    (29350000, "11"),
    (31450000, "12"),
    (33950000, "13"),
    (37100000, "14"),
    (41100000, "15"),
    (45800000, "16"),
    (49500000, "17"),
    (53800000, "18"),
    (58500000, "19"),
    (64000000, "20"),
    (71000000, "21"),
    (80000000, "22"),
    (93000000, "23"),
    (109000000, "24"),
    (129000000, "25"),
    (163000000, "26"),
    (211000000, "27"),
    (374000000, "28"),
    (459000000, "29"),
    (555000000, "30"),
    (704000000, "31"),
    (957000000, "32"),
    (1405000000, "33"),
    (i64::MAX, "34"),
];

pub(crate) const TER_C: &[(i64, &str)] = &[
    (6600000, "0"),
    (6950000, "0.25"),
    (7350000, "0.5"),
    (7800000, "0.75"),
    (8850000, "1"),
    (9800000, "1.25"),
    (10950000, "1.5"),
    (11200000, "1.75"),
    (12050000, "2"),
    (12950000, "3"),
    (14150000, "4"),
    (15550000, "5"),
    (17050000, "6"),
    (19500000, "7"),
    (22700000, "8"),
    (26600000, "9"),
    (28100000, "10"),
    (30100000, "11"),
    (32600000, "12"),
    (35400000, "13"),
    (38900000, "14"),
    (43000000, "15"),
    (47400000, "16"),
    (51200000, "17"),
    (55800000, "18"),
    (60400000, "19"),
    (66700000, "20"),
    (74500000, "21"),
    (83200000, "22"),
    (95600000, "23"),
    (110000000, "24"),
    (134000000, "25"),
    (169000000, "26"),
    (221000000, "27"),
    (390000000, "28"),
    (463000000, "29"),
    (561000000, "30"),
    (709000000, "31"),
    (965000000, "32"),
    (1419000000, "33"),
    (i64::MAX, "34"),
];
pub const PTKP_STATUSES: [&str; 8] = ["TK/0", "TK/1", "TK/2", "TK/3", "K/0", "K/1", "K/2", "K/3"];

/// decimal.js keeps 20 significant digits after each operation.
fn rs(d: Decimal) -> Decimal {
    jsfmt::round_significant(&d, 20)
}

pub fn parse(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap_or_default()
}

/// Whole rupiah, half up (decimal.js `ROUND_HALF_UP`).
pub fn whole(d: Decimal) -> String {
    d.round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
        .to_string()
}

fn rupiah(d: Decimal) -> Decimal {
    d.round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
}

fn pct(base: Decimal, rate: &str) -> Decimal {
    rupiah(rs(rs(base * parse(rate)) / Decimal::from(100)))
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

pub fn ptkp_amount(status: &str) -> Decimal {
    let married = status.starts_with("K/");
    let dependents = status
        .chars()
        .last()
        .and_then(|c| c.to_digit(10))
        .unwrap_or(0);
    Decimal::from(54_000_000_i64)
        + if married {
            Decimal::from(4_500_000_i64)
        } else {
            Decimal::ZERO
        }
        + Decimal::from(dependents) * Decimal::from(4_500_000_i64)
}

pub fn ter_category(status: &str) -> &'static str {
    match status {
        "TK/0" | "TK/1" | "K/0" => "A",
        "K/3" => "C",
        _ => "B",
    }
}

pub fn ter_rate(category: &str, gross: Decimal) -> &'static str {
    let table = match category {
        "A" => TER_A,
        "C" => TER_C,
        _ => TER_B,
    };
    for (upper, rate) in table {
        if gross <= Decimal::from(*upper) {
            return rate;
        }
    }
    "34"
}

/// Pasal 17 (UU HPP) on annual taxable income (PKP).
pub fn pasal17(pkp: Decimal) -> Decimal {
    let layers: [(i64, i64); 5] = [
        (60_000_000, 5),
        (250_000_000, 15),
        (500_000_000, 25),
        (5_000_000_000, 30),
        (i64::MAX, 35),
    ];
    let mut tax = Decimal::ZERO;
    let mut lower = Decimal::ZERO;
    for (upper, rate) in layers {
        if pkp <= lower {
            break;
        }
        let top = if upper == i64::MAX {
            pkp
        } else {
            Decimal::from(upper)
        };
        let slice = dmin(pkp, top) - lower;
        tax = rs(tax + rs(rs(slice * Decimal::from(rate)) / Decimal::from(100)));
        lower = if upper == i64::MAX {
            pkp
        } else {
            Decimal::from(upper)
        };
    }
    tax
}

#[derive(Debug, Clone)]
pub struct PayrollConfig {
    pub kes_employer: String,
    pub kes_employee: String,
    pub kes_cap: String,
    pub jht_employer: String,
    pub jht_employee: String,
    pub jp_employer: String,
    pub jp_employee: String,
    pub jp_cap: String,
    pub jkk: String,
    pub jkm: String,
    pub work_days_per_month: String,
    pub overtime_divisor: String,
}

/// Config keys in the TypeScript object order (the stored JSON order).
pub const CONFIG_KEYS: [&str; 12] = [
    "kesEmployer",
    "kesEmployee",
    "kesCap",
    "jhtEmployer",
    "jhtEmployee",
    "jpEmployer",
    "jpEmployee",
    "jpCap",
    "jkk",
    "jkm",
    "workDaysPerMonth",
    "overtimeDivisor",
];

impl Default for PayrollConfig {
    fn default() -> Self {
        Self {
            kes_employer: "4".to_string(),
            kes_employee: "1".to_string(),
            kes_cap: "12000000".to_string(),
            jht_employer: "3.7".to_string(),
            jht_employee: "2".to_string(),
            jp_employer: "2".to_string(),
            jp_employee: "1".to_string(),
            jp_cap: "10547400".to_string(),
            jkk: "0.24".to_string(),
            jkm: "0.3".to_string(),
            work_days_per_month: "21".to_string(),
            overtime_divisor: "173".to_string(),
        }
    }
}

impl PayrollConfig {
    pub fn set(&mut self, key: &str, value: String) {
        match key {
            "kesEmployer" => self.kes_employer = value,
            "kesEmployee" => self.kes_employee = value,
            "kesCap" => self.kes_cap = value,
            "jhtEmployer" => self.jht_employer = value,
            "jhtEmployee" => self.jht_employee = value,
            "jpEmployer" => self.jp_employer = value,
            "jpEmployee" => self.jp_employee = value,
            "jpCap" => self.jp_cap = value,
            "jkk" => self.jkk = value,
            "jkm" => self.jkm = value,
            "workDaysPerMonth" => self.work_days_per_month = value,
            "overtimeDivisor" => self.overtime_divisor = value,
            _ => {}
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "kesEmployer": self.kes_employer,
            "kesEmployee": self.kes_employee,
            "kesCap": self.kes_cap,
            "jhtEmployer": self.jht_employer,
            "jhtEmployee": self.jht_employee,
            "jpEmployer": self.jp_employer,
            "jpEmployee": self.jp_employee,
            "jpCap": self.jp_cap,
            "jkk": self.jkk,
            "jkm": self.jkm,
            "workDaysPerMonth": self.work_days_per_month,
            "overtimeDivisor": self.overtime_divisor,
        })
    }
}

pub struct OvertimeInput<'a> {
    pub wage: Decimal,
    pub divisor: &'a str,
    pub workday_hours: &'a str,
    pub workday_days: &'a str,
    pub restday_hours: &'a str,
    pub restday_days: &'a str,
}

/// Kepmenaker 102/2004 overtime (five-day week).
pub fn overtime_pay(input: &OvertimeInput<'_>) -> Decimal {
    let divisor = parse(input.divisor);
    let hourly = rs(input.wage
        / if divisor > Decimal::ZERO {
            divisor
        } else {
            Decimal::from(173)
        });
    let wd_hours = parse(input.workday_hours);
    let wd_days = dmin(parse(input.workday_days), wd_hours);
    let wd_first = if wd_hours > Decimal::ZERO {
        dmax(wd_days, Decimal::ONE)
    } else {
        Decimal::ZERO
    };
    let workday = rs(
        rs(dmin(wd_first, wd_hours) * Decimal::from_str("1.5").unwrap_or_default())
            + rs(dmax(rs(wd_hours - wd_first), Decimal::ZERO) * Decimal::from(2)),
    );
    let rd_hours = parse(input.restday_hours);
    let rd_days = if rd_hours > Decimal::ZERO {
        dmax(parse(input.restday_days), Decimal::ONE)
    } else {
        Decimal::ZERO
    };
    let base = dmin(rd_hours, rs(rd_days * Decimal::from(8)));
    let ninth = dmin(dmax(rs(rd_hours - base), Decimal::ZERO), rd_days);
    let beyond = dmax(rs(rs(rd_hours - base) - ninth), Decimal::ZERO);
    let restday = rs(rs(base * Decimal::from(2))
        + rs(ninth * Decimal::from(3))
        + rs(beyond * Decimal::from(4)));
    rupiah(rs(hourly * rs(workday + restday)))
}

pub struct LineInput {
    pub ptkp: String,
    pub salary: String,
    pub allowance: String,
    pub overtime: String,
    pub overtime_pay: String,
    pub daily_allowance: String,
    pub bonus: String,
    pub thr: String,
    pub unpaid_deduction: String,
    pub other_deduction: String,
    pub loan_deduction: String,
    pub bpjs_kesehatan: bool,
    pub bpjs_ketenagakerjaan: bool,
    pub final_period: bool,
    pub months_worked: i64,
    pub ytd_gross: String,
    pub ytd_pph21: String,
    pub ytd_deductible: String,
}

pub struct LineResult {
    pub earnings: String,
    pub overtime_pay: String,
    pub daily_allowance: String,
    pub unpaid_deduction: String,
    pub kes_employer: String,
    pub kes_employee: String,
    pub jht_employer: String,
    pub jht_employee: String,
    pub jp_employer: String,
    pub jp_employee: String,
    pub jkk: String,
    pub jkm: String,
    pub taxable_gross: String,
    pub ter_category: String,
    pub ter_rate: Option<f64>, // REAL: src/main/payroll/tax.ts:333
    pub pph21: String,
    pub net_pay: String,
    pub employer_bpjs: String,
}

impl LineResult {
    /// The computed figures in `PayrollLineResult` key order (result_json).
    pub fn to_json(&self) -> Value {
        json!({
            "earnings": self.earnings,
            "overtimePay": self.overtime_pay,
            "dailyAllowance": self.daily_allowance,
            "unpaidDeduction": self.unpaid_deduction,
            "kesEmployer": self.kes_employer,
            "kesEmployee": self.kes_employee,
            "jhtEmployer": self.jht_employer,
            "jhtEmployee": self.jht_employee,
            "jpEmployer": self.jp_employer,
            "jpEmployee": self.jp_employee,
            "jkk": self.jkk,
            "jkm": self.jkm,
            "taxableGross": self.taxable_gross,
            "terCategory": self.ter_category,
            "terRate": self.ter_rate,
            "pph21": self.pph21,
            "netPay": self.net_pay,
            "employerBpjs": self.employer_bpjs,
        })
    }
}

pub fn compute_line(input: &LineInput, config: &PayrollConfig) -> LineResult {
    let salary = parse(&input.salary);
    let allowance = parse(&input.allowance);
    let ot_pay = parse(&input.overtime_pay);
    let daily = parse(&input.daily_allowance);
    let unpaid = dmin(parse(&input.unpaid_deduction), rs(salary + allowance));
    let earnings = rs(rs(rs(rs(
        rs(rs(rs(salary + allowance) + daily) + parse(&input.overtime)) + ot_pay,
    ) + parse(&input.bonus))
        + parse(&input.thr))
        - unpaid);
    let wage = rs(salary + allowance);
    let zero = Decimal::ZERO;

    let kes_base = dmin(wage, parse(&config.kes_cap));
    let kes_employer = if input.bpjs_kesehatan {
        pct(kes_base, &config.kes_employer)
    } else {
        zero
    };
    let kes_employee = if input.bpjs_kesehatan {
        pct(kes_base, &config.kes_employee)
    } else {
        zero
    };
    let tk = input.bpjs_ketenagakerjaan;
    let jht_employer = if tk {
        pct(wage, &config.jht_employer)
    } else {
        zero
    };
    let jht_employee = if tk {
        pct(wage, &config.jht_employee)
    } else {
        zero
    };
    let jp_base = dmin(wage, parse(&config.jp_cap));
    let jp_employer = if tk {
        pct(jp_base, &config.jp_employer)
    } else {
        zero
    };
    let jp_employee = if tk {
        pct(jp_base, &config.jp_employee)
    } else {
        zero
    };
    let jkk = if tk { pct(wage, &config.jkk) } else { zero };
    let jkm = if tk { pct(wage, &config.jkm) } else { zero };

    let taxable_gross = rs(rs(rs(earnings + jkk) + jkm) + kes_employer);
    let category = ter_category(&input.ptkp);
    let mut rate_text: Option<&'static str> = None;
    let pph21: Decimal;
    if !input.final_period {
        let rate = ter_rate(category, taxable_gross);
        rate_text = Some(rate);
        pph21 = rupiah(rs(rs(taxable_gross * parse(rate)) / Decimal::from(100)));
    } else {
        let annual_gross = rs(parse(&input.ytd_gross) + taxable_gross);
        let months = input.months_worked.clamp(1, 12);
        let biaya = dmin(
            rs(rs(annual_gross * Decimal::from(5)) / Decimal::from(100)),
            Decimal::from(500_000_i64) * Decimal::from(months),
        );
        let deductible = rs(rs(parse(&input.ytd_deductible) + jht_employee) + jp_employee);
        let neto = rs(rs(annual_gross - biaya) - deductible);
        let pkp_raw = rs(neto - ptkp_amount(&input.ptkp));
        let pkp = if pkp_raw > zero {
            rs(pkp_raw / Decimal::from(1000)).floor() * Decimal::from(1000)
        } else {
            zero
        };
        pph21 = rupiah(pasal17(pkp)) - parse(&input.ytd_pph21);
    }
    let net_pay = rs(rs(rs(
        rs(rs(rs(earnings - kes_employee) - jht_employee) - jp_employee) - pph21,
    ) - parse(&input.other_deduction))
        - parse(&input.loan_deduction));
    let employer_bpjs = rs(rs(rs(rs(kes_employer + jht_employer) + jp_employer) + jkk) + jkm);
    LineResult {
        earnings: whole(earnings),
        overtime_pay: whole(ot_pay),
        daily_allowance: whole(daily),
        unpaid_deduction: whole(unpaid),
        kes_employer: whole(kes_employer),
        kes_employee: whole(kes_employee),
        jht_employer: whole(jht_employer),
        jht_employee: whole(jht_employee),
        jp_employer: whole(jp_employer),
        jp_employee: whole(jp_employee),
        jkk: whole(jkk),
        jkm: whole(jkm),
        taxable_gross: whole(taxable_gross),
        ter_category: category.to_string(),
        ter_rate: rate_text.map(|rate| rate.parse::<f64>().unwrap_or(0.0)), // REAL: src/main/payroll/tax.ts:414
        pph21: whole(pph21),
        net_pay: whole(net_pay),
        employer_bpjs: whole(employer_bpjs),
    }
}

/// Ported from `tests/payroll-tax.test.ts` and `tests/payroll-plus.test.ts`.
/// The published tables are copied from `src/main/payroll/tax.ts`
/// (PP 58/2023), not from the tables above.
#[cfg(test)]
mod tests {
    use super::*;

    fn dec(value: i64) -> Decimal {
        Decimal::from(value)
    }

    fn line() -> LineInput {
        let zero = || "0".to_string();
        LineInput {
            ptkp: "TK/0".to_string(),
            salary: "10000000".to_string(),
            allowance: zero(),
            overtime: zero(),
            overtime_pay: zero(),
            daily_allowance: zero(),
            bonus: zero(),
            thr: zero(),
            unpaid_deduction: zero(),
            other_deduction: zero(),
            loan_deduction: zero(),
            bpjs_kesehatan: false,
            bpjs_ketenagakerjaan: false,
            final_period: false,
            months_worked: 1,
            ytd_gross: zero(),
            ytd_pph21: zero(),
            ytd_deductible: zero(),
        }
    }

    #[test]
    fn ter_tables_are_the_published_ones() {
        const PUBLISHED_A: [(i64, &str); 44] = [
            (5_400_000, "0"),
            (5_650_000, "0.25"),
            (5_950_000, "0.5"),
            (6_300_000, "0.75"),
            (6_750_000, "1"),
            (7_500_000, "1.25"),
            (8_550_000, "1.5"),
            (9_650_000, "1.75"),
            (10_050_000, "2"),
            (10_350_000, "2.25"),
            (10_700_000, "2.5"),
            (11_050_000, "3"),
            (11_600_000, "3.5"),
            (12_500_000, "4"),
            (13_750_000, "5"),
            (15_100_000, "6"),
            (16_950_000, "7"),
            (19_750_000, "8"),
            (24_150_000, "9"),
            (26_450_000, "10"),
            (28_000_000, "11"),
            (30_050_000, "12"),
            (32_400_000, "13"),
            (35_400_000, "14"),
            (39_100_000, "15"),
            (43_850_000, "16"),
            (47_800_000, "17"),
            (51_400_000, "18"),
            (56_300_000, "19"),
            (62_200_000, "20"),
            (68_600_000, "21"),
            (77_500_000, "22"),
            (89_000_000, "23"),
            (103_000_000, "24"),
            (125_000_000, "25"),
            (157_000_000, "26"),
            (206_000_000, "27"),
            (337_000_000, "28"),
            (454_000_000, "29"),
            (550_000_000, "30"),
            (695_000_000, "31"),
            (910_000_000, "32"),
            (1_400_000_000, "33"),
            (i64::MAX, "34"),
        ];

        const PUBLISHED_B: [(i64, &str); 40] = [
            (6_200_000, "0"),
            (6_500_000, "0.25"),
            (6_850_000, "0.5"),
            (7_300_000, "0.75"),
            (9_200_000, "1"),
            (10_750_000, "1.5"),
            (11_250_000, "2"),
            (11_600_000, "2.5"),
            (12_600_000, "3"),
            (13_600_000, "4"),
            (14_950_000, "5"),
            (16_400_000, "6"),
            (18_450_000, "7"),
            (21_850_000, "8"),
            (26_000_000, "9"),
            (27_700_000, "10"),
            (29_350_000, "11"),
            (31_450_000, "12"),
            (33_950_000, "13"),
            (37_100_000, "14"),
            (41_100_000, "15"),
            (45_800_000, "16"),
            (49_500_000, "17"),
            (53_800_000, "18"),
            (58_500_000, "19"),
            (64_000_000, "20"),
            (71_000_000, "21"),
            (80_000_000, "22"),
            (93_000_000, "23"),
            (109_000_000, "24"),
            (129_000_000, "25"),
            (163_000_000, "26"),
            (211_000_000, "27"),
            (374_000_000, "28"),
            (459_000_000, "29"),
            (555_000_000, "30"),
            (704_000_000, "31"),
            (957_000_000, "32"),
            (1_405_000_000, "33"),
            (i64::MAX, "34"),
        ];

        const PUBLISHED_C: [(i64, &str); 41] = [
            (6_600_000, "0"),
            (6_950_000, "0.25"),
            (7_350_000, "0.5"),
            (7_800_000, "0.75"),
            (8_850_000, "1"),
            (9_800_000, "1.25"),
            (10_950_000, "1.5"),
            (11_200_000, "1.75"),
            (12_050_000, "2"),
            (12_950_000, "3"),
            (14_150_000, "4"),
            (15_550_000, "5"),
            (17_050_000, "6"),
            (19_500_000, "7"),
            (22_700_000, "8"),
            (26_600_000, "9"),
            (28_100_000, "10"),
            (30_100_000, "11"),
            (32_600_000, "12"),
            (35_400_000, "13"),
            (38_900_000, "14"),
            (43_000_000, "15"),
            (47_400_000, "16"),
            (51_200_000, "17"),
            (55_800_000, "18"),
            (60_400_000, "19"),
            (66_700_000, "20"),
            (74_500_000, "21"),
            (83_200_000, "22"),
            (95_600_000, "23"),
            (110_000_000, "24"),
            (134_000_000, "25"),
            (169_000_000, "26"),
            (221_000_000, "27"),
            (390_000_000, "28"),
            (463_000_000, "29"),
            (561_000_000, "30"),
            (709_000_000, "31"),
            (965_000_000, "32"),
            (1_419_000_000, "33"),
            (i64::MAX, "34"),
        ];

        assert_eq!(TER_A, PUBLISHED_A);
        assert_eq!(TER_B, PUBLISHED_B);
        assert_eq!(TER_C, PUBLISHED_C);
        // Every bound is inclusive; one rupiah more is the next bracket.
        for (category, table) in [
            ("A", &PUBLISHED_A[..]),
            ("B", &PUBLISHED_B[..]),
            ("C", &PUBLISHED_C[..]),
        ] {
            for pair in table.windows(2) {
                let ((upper, rate), (next_upper, next_rate)) = (pair[0], pair[1]);
                assert!(next_upper > upper);
                assert_eq!(ter_rate(category, dec(upper)), rate, "{category} {upper}");
                assert_eq!(
                    ter_rate(category, dec(upper + 1)),
                    next_rate,
                    "{category} {upper} + 1"
                );
            }
        }
    }

    #[test]
    fn ter_categories_follow_ptkp() {
        for (status, category) in [
            ("TK/0", "A"),
            ("TK/1", "A"),
            ("K/0", "A"),
            ("TK/2", "B"),
            ("TK/3", "B"),
            ("K/1", "B"),
            ("K/2", "B"),
            ("K/3", "C"),
        ] {
            assert_eq!(ter_category(status), category, "{status}");
        }
    }

    #[test]
    fn ptkp_amounts() {
        // Rp54 jt, + Rp4,5 jt if married, + Rp4,5 jt per dependent.
        for (status, amount) in [
            ("TK/0", 54_000_000),
            ("TK/1", 58_500_000),
            ("TK/2", 63_000_000),
            ("TK/3", 67_500_000),
            ("K/0", 58_500_000),
            ("K/1", 63_000_000),
            ("K/2", 67_500_000),
            ("K/3", 72_000_000),
        ] {
            assert_eq!(ptkp_amount(status), dec(amount), "{status}");
        }
    }

    #[test]
    fn pasal17_layers_are_progressive() {
        assert_eq!(pasal17(dec(60_000_000)), dec(3_000_000));
        assert_eq!(pasal17(dec(100_000_000)), dec(9_000_000));
        // 3m + 28.5m + 62.5m + 30% of 500m = 244m.
        assert_eq!(pasal17(dec(1_000_000_000)), dec(244_000_000));
    }

    #[test]
    fn ordinary_months_use_ter_on_the_monthly_gross() {
        let result = compute_line(&line(), &PayrollConfig::default());
        assert_eq!(result.ter_category, "A");
        assert_eq!(result.ter_rate, Some(2.0));
        assert_eq!(result.pph21, "200000");
        assert_eq!(result.net_pay, "9800000");
    }

    #[test]
    fn december_trues_the_year_up_with_pasal17() {
        // 11 x 200,000 withheld; 120m - 6m biaya jabatan - 54m PTKP = 60m -> 3m.
        let result = compute_line(
            &LineInput {
                final_period: true,
                months_worked: 12,
                ytd_gross: "110000000".to_string(),
                ytd_pph21: "2200000".to_string(),
                ..line()
            },
            &PayrollConfig::default(),
        );
        assert_eq!(result.ter_rate, None);
        assert_eq!(result.pph21, "800000");
        assert_eq!(result.net_pay, "9200000");
    }

    #[test]
    fn bpjs_caps_taxable_benefits_and_employee_shares() {
        let result = compute_line(
            &LineInput {
                salary: "15000000".to_string(),
                allowance: "1000000".to_string(),
                bpjs_kesehatan: true,
                bpjs_ketenagakerjaan: true,
                ..line()
            },
            &PayrollConfig::default(),
        );
        // Kesehatan on the 12m cap; JP on the 10,547,400 cap; the rest on 16m.
        assert_eq!(result.kes_employer, "480000");
        assert_eq!(result.kes_employee, "120000");
        assert_eq!(result.jht_employee, "320000");
        assert_eq!(result.jht_employer, "592000");
        assert_eq!(result.jp_employee, "105474");
        assert_eq!(result.jp_employer, "210948");
        assert_eq!(result.jkk, "38400");
        assert_eq!(result.jkm, "48000");
        // 16m + 38,400 + 48,000 + 480,000 -> TER A 7%.
        assert_eq!(result.taxable_gross, "16566400");
        assert_eq!(result.ter_rate, Some(7.0));
        assert_eq!(result.pph21, "1159648");
        assert_eq!(result.net_pay, "14294878");
    }

    #[test]
    fn overtime_follows_kepmenaker_102_2004() {
        // Wage 3,460,000 / 173 = 20,000 an hour.
        let hours = |workday: (&str, &str), restday: (&str, &str)| {
            overtime_pay(&OvertimeInput {
                wage: dec(3_460_000),
                divisor: "173",
                workday_hours: workday.0,
                workday_days: workday.1,
                restday_hours: restday.0,
                restday_days: restday.1,
            })
        };
        // 5 hours over 2 days: 2 x 1.5 + 3 x 2 = 9.
        assert_eq!(hours(("5", "2"), ("0", "0")), dec(180_000));
        // 10 hours on one rest day: 8 x 2 + 1 x 3 + 1 x 4 = 23.
        assert_eq!(hours(("0", "0"), ("10", "1")), dec(460_000));
    }
}
