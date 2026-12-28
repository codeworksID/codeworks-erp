//! Local-calendar helpers built on `chrono::Local`.
//!
//! Every value is a unix-second timestamp taken from `Core::now()`.

use chrono::{Datelike, Local, LocalResult, NaiveDate, TimeZone};

/// Local calendar year, month and day.
pub fn local_ymd(unix: i64) -> (i32, u32, u32) {
    match Local.timestamp_opt(unix, 0).single() {
        Some(dt) => (dt.year(), dt.month(), dt.day()),
        None => (1970, 1, 1),
    }
}

/// `YYYY-MM-DD` of the local date for `unix`.
pub fn local_date_string(unix: i64) -> String {
    let (year, month, day) = local_ymd(unix);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Unix seconds of local midnight on the given date.
///
/// `None` when the date does not exist. On a DST gap the earliest valid
/// instant of that date is returned.
pub fn local_midnight(year: i32, month: u32, day: u32) -> Option<i64> {
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let midnight = date.and_hms_opt(0, 0, 0)?;
    match Local.from_local_datetime(&midnight) {
        LocalResult::Single(dt) => return Some(dt.timestamp()),
        LocalResult::Ambiguous(first, second) => {
            return Some(first.timestamp().min(second.timestamp()));
        }
        LocalResult::None => {}
    }

    // Midnight falls in a DST gap; walk forward to the first valid minute.
    for minute in 1..=(24 * 60) {
        let candidate = midnight + chrono::Duration::minutes(minute);
        match Local.from_local_datetime(&candidate) {
            LocalResult::Single(dt) => return Some(dt.timestamp()),
            LocalResult::Ambiguous(first, second) => {
                return Some(first.timestamp().min(second.timestamp()));
            }
            LocalResult::None => {}
        }
    }
    None
}
