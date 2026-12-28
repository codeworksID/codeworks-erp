//! Money formatting and rate conversion.

use rust_decimal::{Decimal, RoundingStrategy};

use crate::error::CoreError;
use crate::jsfmt;

fn overflow() -> CoreError {
    CoreError::Invalid("[DecimalError] overflow".to_string())
}

/// `amount * rate`, decimal.js-rounded to 20 significant digits and then to
/// 4 decimal places (half away from zero).
pub fn to_base(amount: &Decimal, rate: &Decimal) -> Result<Decimal, CoreError> {
    let product = amount.checked_mul(*rate).ok_or_else(overflow)?;
    Ok(jsfmt::round_significant(&product, 20)
        .round_dp_with_strategy(4, RoundingStrategy::MidpointAwayFromZero))
}

/// A money column printed with four decimals.
pub fn money(d: &Decimal) -> String {
    jsfmt::to_fixed(d, 4)
}

#[cfg(test)]
mod tests {
    use super::to_base;
    use crate::error::CoreError;
    use rust_decimal::Decimal;
    use std::str::FromStr;

    #[test]
    fn to_base_propagates_overflow() {
        let amount = Decimal::from_str("100000000000000000000").unwrap();
        let rate = Decimal::from_str("1000000000").unwrap();
        match to_base(&amount, &rate) {
            Err(CoreError::Invalid(message)) => {
                assert_eq!(message, "[DecimalError] overflow")
            }
            other => panic!("expected overflow, got {other:?}"),
        }
    }
}
