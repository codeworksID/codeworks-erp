//! Nightly schedule maths and the Core methods the shell calls.

use chrono::{DateTime, Duration, LocalResult, NaiveDate, TimeZone};

use crate::clock;
use crate::dispatch::Core;
use crate::error::CoreError;

/// A catch-up backup runs at start when the newest snapshot is older than this.
pub const CATCH_UP_AFTER_MS: i64 = 86_400_000;

fn resolve_local<Tz: TimeZone>(result: LocalResult<DateTime<Tz>>) -> Option<DateTime<Tz>> {
    result.earliest()
}

/// Local midnight-based occurrence of `hour` on `date`; a DST gap moves it
/// forward by one hour, the way JavaScript's `Date#setHours` does.
fn occurrence_on<Tz: TimeZone>(zone: &Tz, date: NaiveDate, hour: u32) -> Option<DateTime<Tz>> {
    let naive = date.and_hms_opt(hour, 0, 0)?;
    resolve_local(zone.from_local_datetime(&naive))
        .or_else(|| resolve_local(zone.from_local_datetime(&(naive + Duration::hours(1)))))
}

/// Milliseconds until the next occurrence of `hour` (0-23) in `now`'s zone.
///
/// Mirrors `Date#setHours(hour, 0, 0, 0)` followed by adding a day until the
/// target is strictly after `now` (so exactly on the hour means tomorrow).
pub fn millis_until_next_hour<Tz: TimeZone>(hour: u32, now: &DateTime<Tz>) -> i64 {
    let zone = now.timezone();
    let mut date = now.date_naive();
    let now_ms = now.timestamp_millis();
    loop {
        let Some(target) = occurrence_on(&zone, date, hour) else {
            return CATCH_UP_AFTER_MS;
        };
        let target_ms = target.timestamp_millis();
        if target_ms > now_ms {
            return target_ms - now_ms;
        }
        let Some(next) = date.succ_opt() else {
            return CATCH_UP_AFTER_MS;
        };
        date = next;
    }
}

/// Milliseconds until the next local occurrence of `hour`.
pub fn millis_until_next_local_hour(hour: u32) -> i64 {
    millis_until_next_hour(hour, &clock::local_now())
}

/// A catch-up backup is due when there is no snapshot or it is over a day old.
pub fn catch_up_due(newest_ms: Option<i64>, now_ms: i64) -> bool {
    match newest_ms {
        None => true,
        Some(newest) => now_ms - newest > CATCH_UP_AFTER_MS,
    }
}

impl Core {
    /// Take the nightly auto snapshot, copy it off-site, then rotate to 7.
    pub fn run_scheduled_backup(&mut self) -> Result<String, CoreError> {
        let Some((_, backups_dir)) = self.backup_dirs() else {
            return Err(CoreError::Invalid("backups are not configured".to_string()));
        };
        let meta = self.create_snapshot("auto")?;
        crate::offsite_channels::copy_after_snapshot(self, std::path::Path::new(&meta.path));
        crate::snapshot::prune_snapshots(&backups_dir, 7, Some("auto"));
        Ok(meta.path)
    }

    /// Whether a start-up catch-up backup should run.
    pub fn catch_up_due(&self) -> bool {
        let Some((_, backups_dir)) = self.backup_dirs() else {
            return false;
        };
        let newest = crate::snapshot::list_snapshots(&backups_dir, None)
            .first()
            .map(|meta| meta.created_at);
        catch_up_due(newest, self.now() * 1000)
    }
}
