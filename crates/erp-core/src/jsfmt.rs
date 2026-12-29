//! Formatting helpers that reproduce JavaScript / decimal.js output.
//!
//! `String#trim`, `Number#toString` and decimal.js' `toString` / `toFixed`
//! are the reference; the parity suite compares the strings they produce.

use std::cmp::Ordering;
use std::str::FromStr;

use rust_decimal::{Decimal, RoundingStrategy};

use crate::error::CoreError;

/// Trim what JavaScript `String#trim` trims.
///
/// JavaScript does not trim U+0085 (NEL) while Rust's `char::is_whitespace`
/// does; U+FEFF is trimmed by JavaScript but is not whitespace in Rust.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// Parse a decimal string the way decimal.js does for ordinary notation.
pub fn parse_decimal(s: &str) -> Result<Decimal, CoreError> {
    Decimal::from_str(s)
        .or_else(|_| Decimal::from_scientific(s))
        .map_err(|_| CoreError::Invalid("invalid decimal".to_string()))
}

/// decimal.js `toString()`: plain notation outside `[1e-7, 1e21)`.
pub fn decimal_to_string(d: &Decimal) -> String {
    let mantissa = d.mantissa();
    if mantissa == 0 {
        return "0".to_string();
    }

    let negative = mantissa < 0;
    let mut digits = mantissa.unsigned_abs().to_string();
    let mut scale = d.scale();
    while scale > 0 && digits.ends_with('0') {
        digits.pop();
        scale -= 1;
    }

    let digit_count = digits.len() as i32;
    let exponent = digit_count - 1 - scale as i32;

    if exponent <= -7 || exponent >= 21 {
        let mut coefficient = digits.clone();
        while coefficient.len() > 1 && coefficient.ends_with('0') {
            coefficient.pop();
        }
        let mut text = String::new();
        if negative {
            text.push('-');
        }
        text.push_str(&coefficient[..1]);
        if coefficient.len() > 1 {
            text.push('.');
            text.push_str(&coefficient[1..]);
        }
        text.push('e');
        if exponent >= 0 {
            text.push('+');
        } else {
            text.push('-');
        }
        text.push_str(&exponent.abs().to_string());
        return text;
    }

    let mut text = String::new();
    if negative {
        text.push('-');
    }
    if scale == 0 {
        text.push_str(&digits);
    } else if scale as usize >= digits.len() {
        text.push_str("0.");
        text.push_str(&"0".repeat(scale as usize - digits.len()));
        text.push_str(&digits);
    } else {
        let split = digits.len() - scale as usize;
        text.push_str(&digits[..split]);
        text.push('.');
        text.push_str(&digits[split..]);
    }
    text
}

/// decimal.js `toFixed(dp)`: half-up rounding, exactly `dp` decimals.
///
/// The sign follows the input: a negative input that rounds to zero keeps
/// its minus sign (`-0.00001` at 4 dp prints `-0.0000`).
pub fn to_fixed(d: &Decimal, dp: u32) -> String {
    let rounded = d.round_dp_with_strategy(dp, RoundingStrategy::MidpointAwayFromZero);
    let negative = d.is_sign_negative() && !d.is_zero();
    let mut magnitude = rounded.abs();
    magnitude.rescale(dp);
    let mut text = magnitude.to_string();
    if negative {
        text.insert(0, '-');
    }
    text
}

/// Half-up (away from zero) to `digits` significant digits.
pub fn round_significant(d: &Decimal, digits: u32) -> Decimal {
    if d.is_zero() || digits == 0 {
        return *d;
    }
    // Few enough digits already: nothing to round. Every money sum takes this way.
    if 10u128
        .checked_pow(digits)
        .is_some_and(|limit| d.mantissa().unsigned_abs() < limit)
    {
        return *d;
    }
    let exponent = significant_exponent(d);
    let dp = digits as i32 - 1 - exponent;
    if dp >= 0 {
        return d.round_dp_with_strategy(dp as u32, RoundingStrategy::MidpointAwayFromZero);
    }

    // Round to a power of ten: shift the value down by `k` digits, round to
    // an integer, then shift back up.
    let k = (-dp) as u32;
    let shifted = Decimal::try_from_i128_with_scale(d.mantissa(), d.scale() + k).unwrap_or(*d);
    let rounded = shifted.round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero);
    match rounded.mantissa().checked_mul(10i128.pow(k)) {
        Some(mantissa) => Decimal::try_from_i128_with_scale(mantissa, 0).unwrap_or(rounded),
        None => rounded,
    }
}

/// Exponent of the most significant digit (`1234` -> 3, `0.000000123` -> -7).
fn significant_exponent(d: &Decimal) -> i32 {
    let digit_count = d.mantissa().unsigned_abs().to_string().len() as i32;
    digit_count - 1 - d.scale() as i32
}

/// The order `String#localeCompare` gives under the root / `en-US` collation
/// for identifiers made of `[A-Za-z0-9_-]`: punctuation before digits before
/// letters, letters compared case-insensitively, lowercase winning ties.
pub fn locale_compare_ids(a: &str, b: &str) -> Ordering {
    let primary_a: Vec<u32> = a.chars().map(primary_weight).collect();
    let primary_b: Vec<u32> = b.chars().map(primary_weight).collect();
    let primary = primary_a.cmp(&primary_b);
    if primary != Ordering::Equal {
        return primary;
    }
    for (left, right) in a.chars().zip(b.chars()) {
        if left != right {
            return if left.is_ascii_lowercase() {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
    }
    Ordering::Equal
}

/// `String#localeCompare` under the root / `en-US` collation, extended from
/// identifiers to names: space (0) < `_` < `-` < digits < letters
/// case-insensitively; ties are broken by lowercase before uppercase at the
/// first differing letter. Other characters sort after `-` and before digits
/// by code point (a documented approximation of CLDR).
pub fn locale_compare_text(a: &str, b: &str) -> Ordering {
    let primary_a: Vec<u32> = a.chars().map(text_weight).collect();
    let primary_b: Vec<u32> = b.chars().map(text_weight).collect();
    let primary = primary_a.cmp(&primary_b);
    if primary != Ordering::Equal {
        return primary;
    }
    for (left, right) in a.chars().zip(b.chars()) {
        let left_upper = left.is_ascii_uppercase();
        let right_upper = right.is_ascii_uppercase();
        if left_upper != right_upper {
            return left_upper.cmp(&right_upper);
        }
    }
    Ordering::Equal
}

fn text_weight(c: char) -> u32 {
    match c {
        ' ' => 0,
        '_' => 1,
        '-' => 2,
        '0'..='9' => 1000 + (c as u32 - '0' as u32),
        'a'..='z' => 2000 + (c as u32 - 'a' as u32),
        'A'..='Z' => 2000 + (c as u32 - 'A' as u32),
        other => 100 + (other as u32).min(899),
    }
}

/// ECMAScript `Number::toString`: the shortest round-trip digits Rust prints,
/// laid out with the same plain / exponential switch as JavaScript.
pub fn js_number_to_string(x: f64, // REAL: src/main/import/pipeline.ts:316
) -> String {
    if x.is_nan() {
        return "NaN".to_string();
    }
    if x.is_infinite() {
        return if x.is_sign_negative() {
            "-Infinity".to_string()
        } else {
            "Infinity".to_string()
        };
    }
    if x == 0.0 {
        return "0".to_string();
    }
    let formatted = format!("{x:e}");
    let Some(index) = formatted.find('e') else {
        return formatted;
    };
    let exponent = match formatted[index + 1..].parse::<i32>() {
        Ok(value) => value,
        Err(_) => return formatted,
    };
    let mantissa = &formatted[..index];
    let negative = mantissa.starts_with('-');
    let mantissa = mantissa.trim_start_matches('-');
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exponent + 1;

    let mut text = String::new();
    if negative {
        text.push('-');
    }
    if k <= n && n <= 21 {
        text.push_str(&digits);
        for _ in 0..(n - k) {
            text.push('0');
        }
    } else if 0 < n && n <= 21 {
        text.push_str(&digits[..n as usize]);
        text.push('.');
        text.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        text.push_str("0.");
        for _ in 0..(-n) {
            text.push('0');
        }
        text.push_str(&digits);
    } else {
        text.push_str(&digits[..1]);
        if digits.len() > 1 {
            text.push('.');
            text.push_str(&digits[1..]);
        }
        text.push('e');
        if n > 0 {
            text.push('+');
        }
        text.push_str(&(n - 1).to_string());
    }
    text
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::*;

    #[test]
    fn locale_compare_text_sorts_names_like_icu_root() {
        let mut values = [
            "Charlie", "bravo", "alpha", "Alpha", "a b", "a-b", "a_b", "a1",
        ];
        values.sort_by(|a, b| locale_compare_text(a, b));
        assert_eq!(
            values,
            ["a b", "a_b", "a-b", "a1", "alpha", "Alpha", "bravo", "Charlie"]
        );
    }

    #[test]
    fn round_significant_only_touches_longer_numbers() {
        for (text, rounded) in [
            ("99999999999999999999", "99999999999999999999"),
            ("-1234567890.1234567890", "-1234567890.1234567890"),
            ("12345678901234567890.5", "12345678901234567891"),
            ("0.123456789012345678905", "0.12345678901234567891"),
            ("123456789012345678905", "123456789012345678910"),
        ] {
            let value = parse_decimal(text).expect("decimal");
            assert_eq!(round_significant(&value, 20).to_string(), rounded);
        }
    }

    #[test]
    fn js_number_to_string_matches_ecmascript() {
        assert_eq!(js_number_to_string(1e21), "1e+21");
        assert_eq!(js_number_to_string(1500.5), "1500.5");
        assert_eq!(
            js_number_to_string(123456789012345680000.0),
            "123456789012345680000"
        );
        assert_eq!(js_number_to_string(0.000001), "0.000001");
        assert_eq!(js_number_to_string(1e-7), "1e-7");
        assert_eq!(js_number_to_string(-0.0), "0");
        assert_eq!(js_number_to_string(0.1 + 0.2), "0.30000000000000004");
    }
}

fn primary_weight(c: char) -> u32 {
    match c {
        '_' => 0,
        '-' => 1,
        '0'..='9' => 2 + (c as u32 - '0' as u32),
        'a'..='z' | 'A'..='Z' => 12 + (c.to_ascii_lowercase() as u32 - 'a' as u32),
        other => 1_000 + other as u32,
    }
}
