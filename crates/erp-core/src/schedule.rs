//! Nightly schedule maths and the Core methods the shell calls.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use chrono::{DateTime, Duration, Local, LocalResult, NaiveDate, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::backup::job::{self, BackupJob, Purpose};
use crate::clock;
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::snapshot::{self, MissingCompany, SnapshotMeta};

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

/// The outcome of the latest backup when something was wrong with it. Gone
/// after a complete one.
pub(crate) const STATUS_FILENAME: &str = "backup-status.json";

/// After a failed backup the next automatic try waits this long.
const RETRY_AFTER_MS: i64 = 3_600_000;

/// The hour of the nightly backup, local time.
pub const NIGHTLY_HOUR: u32 = 3;

/// What was wrong with the latest backup.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Problem {
    /// Milliseconds.
    pub at: i64,
    /// Why there is no backup at all; `None` when only companies are missing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing: Vec<MissingCompany>,
}

impl Problem {
    /// `{at, reason?, missing?}` with company names, for the Backup page.
    pub fn to_json(&self) -> Value {
        let mut object = json!({ "at": self.at });
        if let Some(reason) = &self.reason {
            object["reason"] = json!(reason);
        }
        if !self.missing.is_empty() {
            let names: Vec<&str> = self.missing.iter().map(|c| c.name.as_str()).collect();
            object["missing"] = json!(names);
        }
        object
    }
}

/// Problems by data folder that could not be written down (a full disk).
static UNSAVED: Mutex<BTreeMap<PathBuf, Problem>> = Mutex::new(BTreeMap::new());

fn unsaved() -> MutexGuard<'static, BTreeMap<PathBuf, Problem>> {
    UNSAVED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Remember how a backup went.
pub(crate) fn record_outcome(
    data_dir: &Path,
    now_ms: i64,
    outcome: &Result<SnapshotMeta, CoreError>,
) {
    let path = data_dir.join(STATUS_FILENAME);
    let problem = match outcome {
        Ok(meta) if meta.missing.is_empty() => {
            unsaved().remove(data_dir);
            let _ = std::fs::remove_file(path);
            return;
        }
        Ok(meta) => Problem {
            at: now_ms,
            reason: None,
            missing: meta.missing.clone(),
        },
        Err(error) => Problem {
            at: now_ms,
            reason: Some(snapshot::reason(error)),
            missing: Vec::new(),
        },
    };
    let saved = serde_json::to_vec_pretty(&problem)
        .is_ok_and(|text| snapshot::write_durable(&path, &text).is_ok());
    if saved {
        unsaved().remove(data_dir);
    } else {
        unsaved().insert(data_dir.to_path_buf(), problem);
    }
}

/// What was wrong with the latest backup, if anything.
pub(crate) fn problem(data_dir: &Path) -> Option<Problem> {
    if let Some(problem) = unsaved().get(data_dir) {
        return Some(problem.clone());
    }
    let text = std::fs::read_to_string(data_dir.join(STATUS_FILENAME)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Whether the nightly backup should run now: `hour` has passed since the
/// newest snapshot of any kind. A PC that slept or was off at that hour is due
/// as soon as it is asked again. A try that failed less than an hour ago waits;
/// one "in the future" means the clock was set back and counts for nothing.
pub fn is_backup_due<Tz: TimeZone>(
    newest_ms: Option<i64>,
    failed_ms: Option<i64>,
    hour: u32,
    now: &DateTime<Tz>,
) -> bool {
    let now_ms = now.timestamp_millis();
    if failed_ms.is_some_and(|failed| (0..RETRY_AFTER_MS).contains(&(now_ms - failed))) {
        return false;
    }
    let Some(newest) = newest_ms else {
        return true;
    };
    // The latest time it was `hour`, today or yesterday.
    let today = now.date_naive();
    let slot = [Some(today), today.pred_opt()]
        .into_iter()
        .flatten()
        .filter_map(|date| occurrence_on(&now.timezone(), date, hour))
        .map(|at| at.timestamp_millis())
        .find(|at| *at <= now_ms);
    slot.is_some_and(|slot| newest < slot)
}

impl Core {
    /// Whether to call [`Core::begin_scheduled_backup`] now. Meant to be asked
    /// every few minutes, all day, and right after the start.
    pub fn backup_due(&self) -> bool {
        let Some((data_dir, backups_dir)) = self.backup_dirs() else {
            return false;
        };
        if job::is_running(&data_dir) {
            return false;
        }
        let now_ms = self.now_ms();
        let Some(now) = Local.timestamp_millis_opt(now_ms).earliest() else {
            return false;
        };
        let failed = problem(&data_dir)
            .filter(|problem| problem.reason.is_some())
            .map(|problem| problem.at);
        let newest = snapshot::newest_snapshot_ms(&backups_dir, now_ms);
        is_backup_due(newest, failed, NIGHTLY_HOUR, &now)
    }

    /// Take hold of the books for the nightly backup. [`BackupJob::run`] does
    /// the rest without the core.
    pub fn begin_scheduled_backup(&mut self) -> Result<BackupJob, CoreError> {
        self.begin_backup(Purpose::Nightly, None)
    }

    /// The whole nightly backup in one go, for tests and the bridge.
    pub fn run_scheduled_backup(&mut self) -> Result<String, CoreError> {
        let meta = self.begin_scheduled_backup()?.run().result()?;
        Ok(meta.path)
    }

    /// Whether the newest snapshot is over a day old. [`Core::backup_due`] is
    /// the question to ask on a timer.
    pub fn catch_up_due(&self) -> bool {
        let Some((_, backups_dir)) = self.backup_dirs() else {
            return false;
        };
        let now_ms = self.now_ms();
        catch_up_due(snapshot::newest_snapshot_ms(&backups_dir, now_ms), now_ms)
    }
}

/// Ported from `tests/backup-scheduler.test.ts`.
#[cfg(test)]
mod tests {
    use chrono::FixedOffset;

    use super::*;
    use crate::dispatch::{ArgonParams, CoreConfig};

    const T0: i64 = 1_800_000_000;
    const MINUTE: i64 = 60_000;

    /// 5 September 2026 in Jakarta time.
    fn at(hour: u32, minute: u32) -> DateTime<FixedOffset> {
        FixedOffset::east_opt(7 * 3600)
            .expect("offset")
            .with_ymd_and_hms(2026, 9, 5, hour, minute, 0)
            .single()
            .expect("date")
    }

    #[test]
    fn waits_until_the_next_occurrence_of_the_hour() {
        // Before the hour, after it, and across midnight.
        assert_eq!(millis_until_next_hour(3, &at(1, 30)), 90 * MINUTE);
        assert_eq!(millis_until_next_hour(3, &at(10, 0)), 17 * 60 * MINUTE);
        assert_eq!(millis_until_next_hour(3, &at(23, 30)), 210 * MINUTE);
        assert_eq!(millis_until_next_hour(0, &at(23, 59)), MINUTE);
        // Exactly on the hour means tomorrow, never right away.
        assert_eq!(millis_until_next_hour(3, &at(3, 0)), 24 * 60 * MINUTE);
    }

    #[test]
    fn catches_up_without_a_snapshot_or_with_one_over_a_day_old() {
        let now = T0 * 1000;
        assert!(catch_up_due(None, now));
        assert!(catch_up_due(Some(now - 25 * 60 * MINUTE), now));
        assert!(!catch_up_due(Some(now - 24 * 60 * MINUTE), now));
        assert!(!catch_up_due(Some(now - 60 * MINUTE), now));
    }

    fn zips(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .expect("backups folder")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".zip"))
            .collect();
        names.sort();
        names
    }

    /// Removes the test folder even when an assertion fails.
    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_failed_nightly_backup_deletes_no_old_copy() {
        let root = TempDir(std::env::temp_dir().join(format!("erp-sched-{}", nanoid::nanoid!())));
        let backups = root.0.join("backups");
        std::fs::create_dir_all(&backups).expect("backups folder");
        for day in 1..=9 {
            std::fs::write(backups.join(format!("erp-2026120{day}-030000.zip")), b"old")
                .expect("old copy");
        }
        // Every name for this second is taken, so the snapshot cannot be written.
        let stem = format!("erp-{}", crate::snapshot::stamp_utc(T0));
        std::fs::write(backups.join(format!("{stem}.zip")), b"").expect("taken name");
        for n in 1..1000 {
            std::fs::write(backups.join(format!("{stem}-{n}.zip")), b"").expect("taken name");
        }

        let mut core = Core::open(CoreConfig {
            db_path: ":memory:".to_string(),
            migrations_dir: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle"),
            pepper: "test-pepper".to_string(),
            argon: ArgonParams::default(),
            app_version: "0.1.0".to_string(),
            system_language: "en-US".to_string(),
            backups_dir: Some(backups.clone()),
            suppress_welcome: true,
        })
        .expect("open core");
        core.attach_data_dir(root.0.clone()).expect("data folder");
        core.set_now(Some(T0));

        let before = zips(&backups);
        assert_eq!(before.len(), 1009);
        let error = core
            .run_scheduled_backup()
            .expect_err("no free snapshot name");
        assert!(
            error.to_string().contains("could not reserve"),
            "unexpected failure: {error}"
        );
        assert_eq!(zips(&backups), before);

        // The next night works again, and only then old copies are rotated.
        core.set_now(Some(T0 + 86_400));
        let path = core.run_scheduled_backup().expect("next night");
        assert_eq!(zips(&backups).len(), 7);
        assert!(Path::new(&path).exists());
    }

    const HOUR: i64 = 60 * MINUTE;

    #[test]
    fn a_backup_is_due_once_the_hour_has_passed_since_the_newest_one() {
        let ms = |hour, minute| at(hour, minute).timestamp_millis();
        let due =
            |newest, failed, now: DateTime<FixedOffset>| is_backup_due(newest, failed, 3, &now);
        // Never backed up: right away.
        assert!(due(None, None, at(1, 0)));
        // Open all night: not before 3:00, then once.
        let yesterday = Some(ms(3, 0) - 24 * HOUR);
        assert!(!due(yesterday, None, at(2, 59)));
        assert!(due(yesterday, None, at(3, 0)));
        assert!(!due(Some(ms(3, 0)), None, at(3, 10)));
        assert!(!due(Some(ms(3, 0)), None, at(23, 59)));
        // Asleep or off at 3:00: as soon as it is asked, however late.
        assert!(due(yesterday, None, at(9, 41)));
        assert!(due(Some(ms(3, 0) - 240 * HOUR), None, at(1, 0)));
        // A manual backup of the evening does not replace the nightly one.
        assert!(due(Some(ms(3, 0) - 5 * HOUR), None, at(3, 5)));
    }

    #[test]
    fn a_failed_backup_waits_an_hour_before_the_next_try() {
        let failed = Some(at(3, 0).timestamp_millis());
        for (hour, minute, due) in [(3, 0, false), (3, 10, false), (3, 59, false), (4, 0, true)] {
            assert_eq!(is_backup_due(None, failed, 3, &at(hour, minute)), due);
        }
        // The clock was set back after the failure: that says nothing.
        assert!(is_backup_due(None, failed, 3, &at(2, 0)));
    }

    fn core_with_backups(root: &TempDir) -> (Core, PathBuf) {
        let backups = root.0.join("backups");
        let mut core = Core::open(CoreConfig {
            db_path: root.0.join("erp.db").to_string_lossy().into_owned(),
            migrations_dir: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle"),
            pepper: "test-pepper".to_string(),
            argon: ArgonParams::default(),
            app_version: "0.1.0".to_string(),
            system_language: "en-US".to_string(),
            backups_dir: Some(backups.clone()),
            suppress_welcome: true,
        })
        .expect("open core");
        core.attach_data_dir(root.0.clone()).expect("data folder");
        core.set_now(Some(T0));
        (core, backups)
    }

    fn temp_dir() -> TempDir {
        TempDir(std::env::temp_dir().join(format!("erp-sched-{}", nanoid::nanoid!())))
    }

    #[test]
    fn a_failure_is_remembered_until_a_backup_works() {
        let root = temp_dir();
        let (mut core, backups) = core_with_backups(&root);
        assert!(core.backup_due());
        // A file where the folder should be: nothing can be written.
        std::fs::write(&backups, "in the way").expect("file");
        core.run_scheduled_backup().expect_err("no folder");
        let found = problem(&root.0).expect("problem");
        assert_eq!((found.at, found.reason.is_some()), (T0 * 1000, true));
        assert!(!core.backup_due());
        core.set_now(Some(T0 + 3_600));
        assert!(core.backup_due());

        std::fs::remove_file(&backups).expect("out of the way");
        core.run_scheduled_backup().expect("works");
        assert!(problem(&root.0).is_none());
        assert!(!core.backup_due());
    }

    #[test]
    fn a_failure_is_remembered_when_it_cannot_be_written_down() {
        let root = temp_dir();
        std::fs::create_dir_all(root.0.join(STATUS_FILENAME)).expect("in the way");
        let failed = Err(CoreError::Invalid("no".to_string()));
        record_outcome(&root.0, 7, &failed);
        assert_eq!(problem(&root.0).expect("problem").at, 7);
    }

    #[test]
    fn a_wrong_clock_neither_stops_nor_eats_new_backups() {
        let root = temp_dir();
        let (mut core, backups) = core_with_backups(&root);
        const YEAR: i64 = 365 * 86_400;
        for night in 0..8 {
            core.set_now(Some(T0 + YEAR + night * 86_400));
            core.run_scheduled_backup().expect("a year ahead");
        }
        for night in 0..3 {
            core.set_now(Some(T0 + night * 86_400));
            assert!(core.backup_due(), "night {night}");
            let path = core.run_scheduled_backup().expect("right time");
            assert!(Path::new(&path).exists());
        }
        let right: Vec<String> = zips(&backups)
            .into_iter()
            .filter(|name| name.starts_with("erp-2027"))
            .collect();
        assert_eq!(right.len(), 3, "{right:?}");
        assert_eq!(zips(&backups).len(), 7);
    }

    #[test]
    fn a_missing_company_never_stops_the_others_or_loses_its_last_copy() {
        let root = temp_dir();
        let (mut core, backups) = core_with_backups(&root);
        for (id, name) in [(2, "Beta"), (3, "Gamma")] {
            core.connection()
                .execute(
                    "INSERT INTO companies (id, name, created_at) VALUES (?, ?, 0)",
                    rusqlite::params![id, name],
                )
                .expect("company");
            core.create_company_file(id).expect("file");
        }
        let complete = core.run_scheduled_backup().expect("complete");
        assert!(problem(&root.0).is_none());

        // Company 2 becomes unreadable.
        core.companies.clear();
        std::fs::write(root.0.join("companies/company-2.db"), "x".repeat(8192)).expect("damage");
        let mut last = String::new();
        for night in 1..=9 {
            core.set_now(Some(T0 + night * 86_400));
            last = core.run_scheduled_backup().expect("the others");
        }
        let missing = vec![MissingCompany {
            id: 2,
            name: "Beta".to_string(),
        }];
        assert_eq!(problem(&root.0).expect("problem").missing, missing);
        assert_eq!(snapshot::missing_companies(Path::new(&last)), missing);
        // The newest 7, and the last one that still holds company 2.
        assert_eq!(zips(&backups).len(), 8);
        assert!(Path::new(&complete).exists());
    }
}
