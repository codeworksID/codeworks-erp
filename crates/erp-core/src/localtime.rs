//! Local-calendar helpers built on `chrono::Local`.
//!
//! Every value is a unix-second timestamp taken from `Core::now()`.
//!
//! The date of a document is a calendar day in local time; the clock time it
//! was stored with means nothing (forms have sent midnight, noon and "now").
//! So every balance "as of" a moment covers that whole day ([`day_end`]), and
//! lists that keep a running balance order by [`day_number`] first and by
//! order of entry (rowid) within the day.

use chrono::{Datelike, Days, Local, LocalResult, NaiveDate, TimeZone};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params_from_iter, Connection, OptionalExtension};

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
    midnight_in(&Local, year, month, day)
}

fn midnight_in<Tz: TimeZone>(tz: &Tz, year: i32, month: u32, day: u32) -> Option<i64> {
    let date = NaiveDate::from_ymd_opt(year, month, day)?;
    let midnight = date.and_hms_opt(0, 0, 0)?;
    match tz.from_local_datetime(&midnight) {
        LocalResult::Single(dt) => return Some(dt.timestamp()),
        LocalResult::Ambiguous(first, second) => {
            return Some(first.timestamp().min(second.timestamp()));
        }
        LocalResult::None => {}
    }

    // Midnight falls in a DST gap; walk forward to the first valid minute.
    for minute in 1..=(24 * 60) {
        let candidate = midnight + chrono::Duration::minutes(minute);
        match tz.from_local_datetime(&candidate) {
            LocalResult::Single(dt) => return Some(dt.timestamp()),
            LocalResult::Ambiguous(first, second) => {
                return Some(first.timestamp().min(second.timestamp()));
            }
            LocalResult::None => {}
        }
    }
    None
}

/// `2026-12-28 21:40:05` in local time, for log lines.
pub fn log_stamp(unix: i64) -> String {
    Local.timestamp_opt(unix, 0).single().map_or_else(
        || unix.to_string(),
        |instant| instant.format("%Y-%m-%d %H:%M:%S").to_string(),
    )
}

/// The calendar day of `unix` as a day count: equal for two moments of the
/// same local day, one apart for neighbouring days.
pub fn day_number(unix: i64) -> i64 {
    day_number_in(&Local, unix)
}

/// First second of the local day `unix` falls on.
pub fn day_start(unix: i64) -> i64 {
    day_start_in(&Local, unix)
}

/// Last second of the local day `unix` falls on (a day may last 23 or 25
/// hours). A value beyond the calendar, such as "no upper bound", is kept.
pub fn day_end(unix: i64) -> i64 {
    day_end_in(&Local, unix)
}

fn date_in<Tz: TimeZone>(tz: &Tz, unix: i64) -> Option<NaiveDate> {
    tz.timestamp_opt(unix, 0)
        .single()
        .map(|moment| moment.date_naive())
}

fn day_number_in<Tz: TimeZone>(tz: &Tz, unix: i64) -> i64 {
    match date_in(tz, unix) {
        Some(date) => i64::from(date.num_days_from_ce()),
        None => unix.signum().saturating_mul(i64::MAX),
    }
}

fn day_start_in<Tz: TimeZone>(tz: &Tz, unix: i64) -> i64 {
    date_in(tz, unix)
        .and_then(|date| midnight_in(tz, date.year(), date.month(), date.day()))
        .unwrap_or(unix)
}

fn day_end_in<Tz: TimeZone>(tz: &Tz, unix: i64) -> i64 {
    date_in(tz, unix)
        .and_then(|date| date.checked_add_days(Days::new(1)))
        .and_then(|next| midnight_in(tz, next.year(), next.month(), next.day()))
        .map_or(unix, |next| next.saturating_sub(1).max(unix))
}

/// The stretch of whole local days one page of a newest-first list lies in.
pub(crate) struct DayWindow {
    pub from: i64,
    pub to: i64,
    /// Rows of the window that belong to earlier pages.
    pub skip: usize,
}

/// Find the days that rows `offset .. offset + limit` (newest day first) of
/// `source` fall on. `source` is `table WHERE condition`, `limit < 0` means
/// no limit. A day is one contiguous run of `ts_utc`, so an index on it
/// answers this without sorting the table; the caller reads the window,
/// orders it with [`newest_day_first`] and cuts the page out.
pub(crate) fn day_window(
    conn: &Connection,
    source: &str,
    binds: &[SqlValue],
    limit: i64,
    offset: i64,
) -> rusqlite::Result<Option<DayWindow>> {
    let ts_at = |position: i64| -> rusqlite::Result<Option<i64>> {
        let sql = format!("SELECT ts_utc FROM {source} ORDER BY ts_utc DESC LIMIT 1 OFFSET ?");
        let mut values = binds.to_vec();
        values.push(SqlValue::Integer(position));
        conn.query_row(&sql, params_from_iter(values), |row| row.get(0))
            .optional()
    };
    let offset = offset.max(0);
    if limit == 0 {
        return Ok(None);
    }
    let Some(newest) = ts_at(offset)? else {
        return Ok(None);
    };
    let to = day_end(newest);
    let oldest = if limit < 0 {
        None
    } else {
        ts_at(offset.saturating_add(limit - 1))?
    };
    let from = oldest.map_or(i64::MIN, day_start);
    let newer: i64 = if offset == 0 {
        0
    } else {
        let sql = format!("SELECT COUNT(*) FROM {source} AND ts_utc > ?");
        let mut values = binds.to_vec();
        values.push(SqlValue::Integer(to));
        conn.query_row(&sql, params_from_iter(values), |row| row.get(0))?
    };
    Ok(Some(DayWindow {
        from,
        to,
        skip: usize::try_from(offset - newer).unwrap_or(0),
    }))
}

/// Order `(ts_utc, rowid, row)` oldest day first, by order of entry within
/// a day. Rows with the same rowid (lines of one entry) keep their order.
pub(crate) fn oldest_day_first<T>(mut rows: Vec<(i64, i64, T)>) -> Vec<T> {
    // By time first, so the calendar is asked once per day and not per row.
    rows.sort_by_key(|(ts, _, _)| *ts);
    let mut start = 0;
    while let Some((ts, _, _)) = rows.get(start) {
        let last = day_end(*ts);
        let end = start + rows[start..].partition_point(|(ts, _, _)| *ts <= last);
        rows[start..end].sort_by_key(|(_, rowid, _)| *rowid);
        start = end;
    }
    rows.into_iter().map(|(_, _, row)| row).collect()
}

/// Order `(ts_utc, rowid, row)` newest day first, last entered first within
/// a day, and cut one page out of its [`DayWindow`].
pub(crate) fn newest_day_first<T>(rows: Vec<(i64, i64, T)>, skip: usize, limit: i64) -> Vec<T> {
    let take = usize::try_from(limit).unwrap_or(usize::MAX);
    oldest_day_first(rows)
        .into_iter()
        .rev()
        .skip(skip)
        .take(take)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono_tz::Tz;

    fn at(tz: Tz, y: i32, m: u32, d: u32, h: u32) -> i64 {
        tz.with_ymd_and_hms(y, m, d, h, 0, 0)
            .earliest()
            .expect("valid time")
            .timestamp()
    }

    #[test]
    fn a_day_keeps_its_length_across_clock_changes() {
        // (zone, day, hours): ordinary, spring forward, fall back, and a
        // zone whose clocks change at midnight itself.
        let cases = [
            (Tz::Asia__Jakarta, (2026, 12, 29), 24),
            (Tz::America__New_York, (2026, 3, 8), 23),
            (Tz::America__New_York, (2026, 11, 1), 25),
            (Tz::Europe__Berlin, (2026, 3, 29), 23),
            (Tz::America__Sao_Paulo, (2018, 11, 4), 23),
            (Tz::America__Sao_Paulo, (2018, 2, 17), 25),
        ];
        for (tz, (y, m, d), hours) in cases {
            let noon = at(tz, y, m, d, 12);
            let (start, end) = (day_start_in(&tz, noon), day_end_in(&tz, noon));
            assert_eq!(end + 1 - start, hours * 3600, "{tz} {y}-{m}-{d}");
            for moment in [start, noon, end] {
                assert_eq!(day_start_in(&tz, moment), start, "{tz}");
                assert_eq!(day_end_in(&tz, moment), end, "{tz}");
                assert_eq!(day_number_in(&tz, moment), day_number_in(&tz, noon), "{tz}");
            }
            assert_eq!(day_number_in(&tz, end + 1), day_number_in(&tz, noon) + 1);
            assert_eq!(day_number_in(&tz, start - 1), day_number_in(&tz, noon) - 1);
        }
    }

    #[test]
    fn a_bound_beyond_the_calendar_stays_open() {
        let open = 9_007_199_254_740_991;
        assert_eq!(day_end(open), open);
        assert_eq!(day_start(open), open);
        assert!(day_number(open) > day_number(4_000_000_000));
    }
}
