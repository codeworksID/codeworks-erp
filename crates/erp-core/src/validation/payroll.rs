//! Request validation for the `payroll:*` channels.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::validate::{
    optional_bool, optional_nullable_integer_range, optional_nullable_string_max, optional_string,
    optional_string_matches, require_array, require_enum, require_integer_range,
    require_string_len, require_string_matches,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

const PTKP_STATUSES: [&str; 8] = ["TK/0", "TK/1", "TK/2", "TK/3", "K/0", "K/1", "K/2", "K/3"];

fn whole() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d+(\.\d+)?$").expect("valid whole regex"))
}

fn period() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d{4}-(0[1-9]|1[0-2])$").expect("valid period regex"))
}

fn cash_code() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| Regex::new(r"^\d{3,6}$").expect("valid cash code regex"))
}

fn validate_allowance(item: &Map<String, Value>) -> Result<(), String> {
    require_string_len(item, "name", 1, Some(80))?;
    require_string_matches(item, "amount", whole())?;
    require_enum(item, "kind", &["fixed", "daily"])
}

fn required_allowances(object: &Map<String, Value>) -> Result<(), String> {
    let items = require_array(object, "allowances", 0, 20)?;
    for item in items {
        match item {
            Value::Object(map) => validate_allowance(map)?,
            _ => return Err("allowances: not an object".to_string()),
        }
    }
    Ok(())
}

fn optional_allowances(object: &Map<String, Value>) -> Result<(), String> {
    if object.contains_key("allowances") {
        required_allowances(object)
    } else {
        Ok(())
    }
}

/// `employeeFields` shared by create (required) and update (partial).
fn employee_fields(object: &Map<String, Value>, required: bool) -> Result<(), String> {
    if required {
        require_string_len(object, "name", 1, Some(160))?;
        require_enum(object, "ptkpStatus", &PTKP_STATUSES)?;
        require_string_matches(object, "baseSalary", whole())?;
    } else {
        if object.contains_key("name") {
            require_string_len(object, "name", 1, Some(160))?;
        }
        if object.contains_key("ptkpStatus") {
            require_enum(object, "ptkpStatus", &PTKP_STATUSES)?;
        }
        optional_string_matches(object, "baseSalary", whole())?;
    }
    optional_nullable_string_max(object, "nik", 20)?;
    optional_nullable_string_max(object, "npwp", 25)?;
    optional_nullable_string_max(object, "position", 80)?;
    optional_nullable_integer_range(object, "joinDate", 0, MAX_SAFE_INTEGER)?;
    optional_nullable_integer_range(object, "endDate", 0, MAX_SAFE_INTEGER)?;
    optional_string_matches(object, "fixedAllowance", whole())?;
    optional_bool(object, "bpjsKesehatan")?;
    optional_bool(object, "bpjsKetenagakerjaan")?;
    optional_nullable_string_max(object, "bankName", 80)?;
    optional_nullable_string_max(object, "bankAccount", 40)?;
    optional_bool(object, "overtimeEligible")?;
    optional_string_matches(object, "annualLeave", whole())?;
    optional_allowances(object)
}

fn line_field(object: &Map<String, Value>, key: &str) -> Result<(), String> {
    optional_string_matches(object, key, whole())
}

pub(crate) fn validate(channel: &str, object: &Map<String, Value>) -> Result<(), String> {
    match channel {
        "payroll:listEmployees" | "payroll:listRuns" | "payroll:getConfig" => Ok(()),
        "payroll:createEmployee" => employee_fields(object, true),
        "payroll:updateEmployee" => {
            require_string_len(object, "id", 1, None)?;
            employee_fields(object, false)?;
            optional_bool(object, "isActive")
        }
        "payroll:getRun" | "payroll:deleteRun" | "payroll:voidRun" | "payroll:voidLoan" => {
            require_string_len(object, "id", 1, None)
        }
        "payroll:createRun" => require_string_matches(object, "period", period()),
        "payroll:updateLine" => {
            require_string_len(object, "lineId", 1, None)?;
            for key in [
                "overtime",
                "bonus",
                "thr",
                "otherDeduction",
                "loanDeduction",
                "unpaidDays",
                "leaveDays",
                "otWorkdayHours",
                "otWorkdayDays",
                "otRestdayHours",
                "otRestdayDays",
            ] {
                line_field(object, key)?;
            }
            Ok(())
        }
        "payroll:postRun" => {
            require_string_len(object, "runId", 1, None)?;
            require_string_matches(object, "cashAccountCode", cash_code())
        }
        "payroll:calculateThr" => require_string_len(object, "runId", 1, None),
        "payroll:listLoans" => optional_string(object, "employeeId"),
        "payroll:createLoan" => {
            require_string_len(object, "employeeId", 1, None)?;
            require_integer_range(object, "date", 0, MAX_SAFE_INTEGER)?;
            require_string_matches(object, "amount", whole())?;
            require_string_matches(object, "installment", whole())?;
            optional_nullable_string_max(object, "note", 200)?;
            require_string_matches(object, "cashAccountCode", cash_code())
        }
        "payroll:setConfig" => {
            for key in [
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
            ] {
                optional_string_matches(object, key, whole())?;
            }
            Ok(())
        }
        other => Err(format!("{other}: unknown payroll channel")),
    }
}
