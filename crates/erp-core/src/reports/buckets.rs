//! Time bucketing for report series (`src/main/reports/buckets.ts`).
//!
//! Buckets are local-calendar: `day` keys are `YYYY-MM-DD`, `week` keys the
//! Monday starting the ISO week, `month` keys `YYYY-MM`. A range longer than
//! 120 days is bucketed by month, longer than 31 days by week.

use chrono::{Datelike, Days, NaiveDate, Weekday};

use crate::localtime::{local_midnight, local_ymd};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Granularity {
    Day,
    Week,
    Month,
}

impl Granularity {
    pub(crate) fn parse(value: &str) -> Option<Granularity> {
        match value {
            "day" => Some(Granularity::Day),
            "week" => Some(Granularity::Week),
            "month" => Some(Granularity::Month),
            _ => None,
        }
    }
}

pub(crate) struct Bucket {
    pub(crate) key: String,
    pub(crate) from: i64,
    pub(crate) to: i64,
}

fn date_of(unix: i64) -> NaiveDate {
    let (year, month, day) = local_ymd(unix);
    // `local_ymd` only yields calendar-valid triples; the epoch day keeps the
    // previous fallback for a date chrono cannot represent.
    NaiveDate::from_ymd_opt(year, month, day).unwrap_or_default()
}

fn key_of(date: NaiveDate, granularity: Granularity) -> String {
    match granularity {
        Granularity::Month => format!("{:04}-{:02}", date.year(), date.month()),
        _ => format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day()),
    }
}

fn start_date(date: NaiveDate, granularity: Granularity) -> NaiveDate {
    match granularity {
        Granularity::Month => NaiveDate::from_ymd_opt(date.year(), date.month(), 1).unwrap_or(date),
        Granularity::Day => date,
        Granularity::Week => {
            let weekday = date.weekday();
            let offset = match weekday {
                Weekday::Mon => 0,
                Weekday::Tue => 1,
                Weekday::Wed => 2,
                Weekday::Thu => 3,
                Weekday::Fri => 4,
                Weekday::Sat => 5,
                Weekday::Sun => 6,
            };
            date.checked_sub_days(Days::new(offset)).unwrap_or(date)
        }
    }
}

fn next_date(start: NaiveDate, granularity: Granularity) -> NaiveDate {
    match granularity {
        Granularity::Month => {
            let (year, month) = if start.month() == 12 {
                (start.year() + 1, 1)
            } else {
                (start.year(), start.month() + 1)
            };
            NaiveDate::from_ymd_opt(year, month, 1).unwrap_or(start)
        }
        Granularity::Day => start.checked_add_days(Days::new(1)).unwrap_or(start),
        Granularity::Week => start.checked_add_days(Days::new(7)).unwrap_or(start),
    }
}

fn start_seconds(date: NaiveDate) -> i64 {
    local_midnight(date.year(), date.month(), date.day()).unwrap_or(0)
}

/// Bucket key for a unix-seconds timestamp.
pub(crate) fn bucket_key(unix: i64, granularity: Granularity) -> String {
    key_of(start_date(date_of(unix), granularity), granularity)
}

/// [`bucket_key`], read from the listed buckets when one holds the moment:
/// working out the local date again for every line is slow.
pub(crate) fn listed_key(buckets: &[Bucket], unix: i64, granularity: Granularity) -> String {
    let next = buckets.partition_point(|bucket| bucket.from <= unix);
    match next.checked_sub(1).and_then(|index| buckets.get(index)) {
        Some(bucket) if unix <= bucket.to => bucket.key.clone(),
        _ => bucket_key(unix, granularity),
    }
}

/// Every bucket overlapping `[from, to]`, capped at 1000.
pub(crate) fn enumerate_buckets(from: i64, to: i64, granularity: Granularity) -> Vec<Bucket> {
    let mut out = Vec::new();
    let mut start = start_date(date_of(from), granularity);
    loop {
        let start_ts = start_seconds(start);
        if start_ts > to || out.len() >= 1000 {
            break;
        }
        let next = next_date(start, granularity);
        out.push(Bucket {
            key: key_of(start, granularity),
            from: start_ts,
            to: start_seconds(next).saturating_sub(1),
        });
        start = next;
    }
    out
}

/// `≤ 31 days → day, ≤ 120 days → week, otherwise month`.
pub(crate) fn auto_granularity(from: i64, to: i64) -> Granularity {
    let days = (to - from) as f64 / 86_400.0; // REAL: src/main/reports/buckets.ts:77
    if days <= 31.0 {
        Granularity::Day
    } else if days <= 120.0 {
        Granularity::Week
    } else {
        Granularity::Month
    }
}
