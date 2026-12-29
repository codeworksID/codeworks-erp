//! Making a backup without keeping anybody waiting.
//!
//! A backup of years of books takes half a minute. The core is only needed for
//! the first few milliseconds of it: [`Core::begin_backup`] opens a second,
//! read-only connection to every database and starts a read transaction on
//! each. From then on those connections see the books of that one moment, while
//! the core goes on writing (SQLite's write-ahead log keeps both apart).
//! [`BackupJob::run`] does the rest and needs no core: copy, check, zip,
//! off-site copy, rotation. [`Core::finish_backup`] writes the audit row.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, InterruptHandle, OpenFlags};
use serde_json::{json, Value};

use crate::audit::{self, Entry};
use crate::dispatch::Core;
use crate::error::CoreError;
use crate::offsite::{self, OffsiteError};
use crate::offsite_channels;
use crate::schedule;
use crate::snapshot::{self, Contents, MissingCompany, SnapshotMeta};

/// Reason code: another backup is still being made.
pub(crate) const RUNNING: &str = "backup_running";
/// Reason code: a restore took over.
pub(crate) const CANCELLED: &str = "backup_cancelled";

/// Holds the copies while they are zipped; a start clears what is left of it.
const WORK_DIR: &str = "backup-work";
/// Pages per step: a cancelled backup stops within a few of these.
const PAGES_PER_STEP: i32 = 2_000;
/// How long a restore request waits for a cancelled backup to stop.
const STOP_WITHIN: Duration = Duration::from_secs(60);

/// A database as it was when this was made, whatever is written after.
pub(crate) struct View(Connection);

impl View {
    pub(crate) fn of(live: &Connection) -> rusqlite::Result<View> {
        match live.path().filter(|path| !path.is_empty()) {
            Some(path) => {
                let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
                conn.execute_batch("BEGIN")?;
                // The transaction starts with the first read.
                conn.query_row("SELECT COUNT(*) FROM sqlite_master", [], |_| Ok(()))?;
                Ok(View(conn))
            }
            // Nobody else can open a database in memory: copy it now.
            None => {
                let mut copy = Connection::open_in_memory()?;
                Backup::new(live, &mut copy)?.step(-1)?;
                Ok(View(copy))
            }
        }
    }

    /// Write the whole database to `dest`. Nothing relies on the file after a
    /// power cut, so it is not forced onto the disk.
    pub(crate) fn copy_to(&self, dest: &Path, stop: &Stop) -> Result<(), CoreError> {
        let mut copy = Connection::open(dest)?;
        copy.pragma_update(None, "synchronous", "OFF")?;
        let backup = Backup::new(&self.0, &mut copy)?;
        loop {
            stop.check()?;
            match backup.step(PAGES_PER_STEP)? {
                StepResult::Done => return Ok(()),
                StepResult::More => {}
                // Somebody else holds the copy, a virus scanner for one.
                _ => std::thread::sleep(Duration::from_millis(20)),
            }
        }
    }
}

/// Lets a restore stop a backup that is under way.
#[derive(Clone, Default)]
pub(crate) struct Stop {
    asked: Arc<AtomicBool>,
    /// The long query under way, if any.
    query: Arc<Mutex<Option<InterruptHandle>>>,
}

impl Stop {
    pub(crate) fn check(&self) -> Result<(), CoreError> {
        if self.asked.load(Ordering::SeqCst) {
            return Err(CoreError::Invalid(CANCELLED.to_string()));
        }
        Ok(())
    }

    /// Run a query that [`stop_running`] can interrupt.
    pub(crate) fn during<T>(&self, conn: &Connection, query: impl FnOnce() -> T) -> T {
        *lock(&self.query) = Some(conn.get_interrupt_handle());
        let result = query();
        *lock(&self.query) = None;
        result
    }

    /// A reader that fails once a stop was asked for.
    pub(crate) fn reading<R: Read>(&self, source: R) -> impl Read + use<'_, R> {
        Stoppable { source, stop: self }
    }
}

struct Stoppable<'a, R> {
    source: R,
    stop: &'a Stop,
}

impl<R: Read> Read for Stoppable<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.stop
            .check()
            .map_err(|error| io::Error::other(error.to_string()))?;
        self.source.read(buffer)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The backup under way per data folder: never two at once.
static UNDER_WAY: Mutex<BTreeMap<PathBuf, Stop>> = Mutex::new(BTreeMap::new());

/// Frees the place when the backup ends, however it ends.
struct Place {
    data_dir: PathBuf,
    stop: Stop,
}

impl Place {
    fn take(data_dir: &Path) -> Option<Place> {
        let mut under_way = lock(&UNDER_WAY);
        if under_way.contains_key(data_dir) {
            return None;
        }
        let stop = Stop::default();
        under_way.insert(data_dir.to_path_buf(), stop.clone());
        Some(Place {
            data_dir: data_dir.to_path_buf(),
            stop,
        })
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.data_dir.join(WORK_DIR));
        lock(&UNDER_WAY).remove(&self.data_dir);
    }
}

pub(crate) fn is_running(data_dir: &Path) -> bool {
    lock(&UNDER_WAY).contains_key(data_dir)
}

/// Stop a backup that is under way and wait until it has let go of every
/// file. False when it did not in time.
pub(crate) fn stop_running(data_dir: &Path) -> bool {
    let started = Instant::now();
    loop {
        let Some(stop) = lock(&UNDER_WAY).get(data_dir).cloned() else {
            return true;
        };
        if started.elapsed() > STOP_WITHIN {
            return false;
        }
        stop.asked.store(true, Ordering::SeqCst);
        // Every time round: the query may only just have started.
        if let Some(query) = lock(&stop.query).as_ref() {
            query.interrupt();
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Remove what a backup left behind when the app was closed during it. Only
/// while none is under way.
pub(crate) fn clear_unfinished(data_dir: &Path) {
    let _ = fs::remove_dir_all(data_dir.join(WORK_DIR));
    snapshot::remove_unfinished(&data_dir.join("backups"));
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Purpose {
    /// Copied off-site when that is set up, then rotated to the newest 7.
    Nightly,
    /// "Back up now": copied off-site when that is set up.
    Manual,
    /// "Back up and copy now": the off-site copy is what was asked for.
    CopyNow,
    /// The books as they are when a restore is requested.
    BeforeRestore,
}

impl Purpose {
    fn kind(self) -> &'static str {
        match self {
            Purpose::Nightly => "auto",
            _ => "manual",
        }
    }
}

/// A backup that has seen the books and needs the core no more.
pub struct BackupJob {
    purpose: Purpose,
    actor: Option<String>,
    now: i64,
    backups_dir: PathBuf,
    contents: Contents,
    offsite: Option<offsite::Target>,
    /// Last: the files above are closed before the place is free.
    place: Place,
}

/// A backup that ended, well or not.
pub struct BackupDone {
    purpose: Purpose,
    actor: Option<String>,
    now: i64,
    snapshot: Result<SnapshotMeta, CoreError>,
    offsite: Option<Result<PathBuf, OffsiteError>>,
}

impl BackupJob {
    /// Do everything that takes long. Never call it with the core locked.
    pub fn run(self) -> BackupDone {
        let snapshot = catch_unwind(AssertUnwindSafe(|| self.make_snapshot()))
            .unwrap_or_else(|_| Err(CoreError::Invalid("unexpected_error".to_string())));
        // A backup that had to give way is no failure to warn about.
        if !matches!(&snapshot, Err(error) if error.to_string() == CANCELLED) {
            schedule::record_outcome(&self.place.data_dir, self.now * 1000, &snapshot);
        }
        let offsite = match (&snapshot, &self.offsite) {
            (Ok(meta), Some(target)) => Some(offsite::copy_snapshot_offsite(
                target,
                Path::new(&meta.path),
                self.now,
            )),
            _ => None,
        };
        if snapshot.is_ok() && self.purpose == Purpose::Nightly {
            snapshot::prune_snapshots(&self.backups_dir, 7, Some("auto"), self.now * 1000);
        }
        BackupDone {
            purpose: self.purpose,
            actor: self.actor.clone(),
            now: self.now,
            snapshot,
            offsite,
        }
    }

    fn make_snapshot(&self) -> Result<SnapshotMeta, CoreError> {
        let work = self.place.data_dir.join(WORK_DIR);
        fs::create_dir_all(&work)?;
        snapshot::create_snapshot(
            &self.contents,
            &self.backups_dir,
            self.now,
            self.purpose.kind(),
            &work,
            &self.place.stop,
        )
    }
}

impl BackupDone {
    pub fn result(self) -> Result<SnapshotMeta, CoreError> {
        self.snapshot
    }
}

impl Core {
    /// Take hold of the books as they are now. Takes milliseconds.
    pub(crate) fn begin_backup(
        &mut self,
        purpose: Purpose,
        actor: Option<&str>,
    ) -> Result<BackupJob, CoreError> {
        let Some((data_dir, backups_dir)) = self.backup_dirs() else {
            return Err(CoreError::Invalid("backups are not configured".to_string()));
        };
        let Some(place) = Place::take(&data_dir) else {
            return Err(CoreError::Invalid(RUNNING.to_string()));
        };
        clear_unfinished(&data_dir);
        let contents = self.contents_now().inspect_err(|error| {
            let failed = Err(CoreError::Invalid(snapshot::reason(error)));
            schedule::record_outcome(&data_dir, self.now_ms(), &failed);
        })?;
        let offsite = match purpose {
            Purpose::BeforeRestore => None,
            Purpose::CopyNow => offsite_channels::target(self),
            _ => offsite_channels::target(self).filter(offsite::Target::has_password),
        };
        Ok(BackupJob {
            purpose,
            actor: actor.map(str::to_string),
            now: self.now(),
            backups_dir,
            contents,
            offsite,
            place,
        })
    }

    /// A view of every database, all of the same moment: nothing else writes
    /// while the core is held.
    fn contents_now(&mut self) -> Result<Contents, CoreError> {
        let all: Vec<MissingCompany> = self
            .home_conn()
            .prepare("SELECT id, name FROM companies WHERE id > 1 ORDER BY id")?
            .query_map([], |row| {
                Ok(MissingCompany {
                    id: row.get(0)?,
                    name: row.get(1)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut companies = Vec::new();
        let mut missing = Vec::new();
        // Opening one may write to it, so all are opened before any is viewed.
        for company in &all {
            let _ = self.company_available(company.id);
        }
        for company in all {
            match self.opened_company(company.id).map(View::of) {
                Some(Ok(view)) => companies.push((company, view)),
                _ => missing.push(company),
            }
        }
        Ok(Contents {
            home: View::of(self.home_conn())?,
            companies,
            missing,
            pepper: self.config.pepper.clone(),
        })
    }

    /// Write down who made the backup and answer the call that asked for it.
    pub fn finish_backup(&mut self, done: BackupDone) -> Value {
        match done.purpose {
            Purpose::CopyNow => offsite_channels::copied(self, done),
            _ => self.finish_manual(done),
        }
    }

    fn finish_manual(&mut self, done: BackupDone) -> Value {
        let meta = match &done.snapshot {
            Ok(meta) => meta,
            Err(error) => return super::failure(error),
        };
        let after = json!({
            "path": meta.path,
            "sizeBytes": meta.size_bytes,
            "sha256": meta.sha256,
        });
        match self.audit_backup(&done, &meta.path, after) {
            Ok(()) => json!({ "ok": true, "meta": meta.to_json() }),
            Err(error) => super::failure(&error),
        }
    }

    pub(crate) fn audit_backup(
        &self,
        done: &BackupDone,
        entity_id: &str,
        after: Value,
    ) -> Result<(), CoreError> {
        audit::write(
            self.home_conn(),
            done.now,
            done.actor.as_deref(),
            Entry {
                actor: None,
                entity: "backup",
                entity_id,
                action: "backup",
                before: None,
                after: Some(after),
            },
        )
    }
}

impl BackupDone {
    /// The snapshot and its off-site copy, for "Back up and copy now".
    pub(crate) fn copied(&self) -> Result<(&SnapshotMeta, &Path), OffsiteError> {
        let meta = self
            .snapshot
            .as_ref()
            .map_err(|error| offsite::failed(snapshot::reason(error)))?;
        match &self.offsite {
            Some(Ok(file)) => Ok((meta, file)),
            Some(Err(error)) => Err(error.clone()),
            None => Err(offsite::failed("no off-site folder")),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::thread;

    use super::*;
    use crate::{boot, restore, ArgonParams, CoreConfig, Reply, Sender};

    const NOW: i64 = 1_800_000_000;
    const WINDOW: Sender = Sender {
        id: 1,
        trusted: true,
        subframe: false,
    };

    struct Folder(PathBuf);

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    impl Folder {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("erp-job-{}", nanoid::nanoid!())))
        }

        fn backups(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(self.0.join("backups"))
                .into_iter()
                .flatten()
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| !name.ends_with(".sha256"))
                .collect();
            names.sort();
            names
        }
    }

    /// Two companies, and an administrator signed in to the main one.
    fn open(folder: &Folder) -> Core {
        let mut core = Core::open(CoreConfig {
            db_path: folder.0.join("erp.db").to_string_lossy().into_owned(),
            migrations_dir: migrations(),
            pepper: "test-pepper".to_string(),
            argon: ArgonParams {
                memory_cost: 1024,
                time_cost: 2,
                parallelism: 1,
            },
            app_version: "0.0.0-test".to_string(),
            system_language: String::new(),
            backups_dir: Some(folder.0.join("backups")),
            suppress_welcome: true,
        })
        .expect("open");
        core.set_now(Some(NOW));
        core.attach_data_dir(folder.0.clone()).expect("folder");
        core.conn
            .execute_batch("INSERT INTO companies (id, name, created_at) VALUES (2, 'Beta', 0)")
            .expect("company");
        core.create_company_file(2).expect("file");
        core.seed_user("boss", "boss-pass-1", "admin")
            .expect("user");
        let signed_in = core.invoke(
            &WINDOW,
            "auth:login",
            json!({ "username": "boss", "password": "boss-pass-1" }),
        );
        assert_eq!(signed_in["ok"], json!(true), "{signed_in}");
        core
    }

    fn migrations() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle")
    }

    fn note(core: &mut Core, text: &str) {
        for id in [1, 2] {
            core.company_conn(id)
                .expect("company")
                .execute(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?, '', 0)",
                    [format!("note.{text}")],
                )
                .expect("note");
        }
    }

    /// The notes in one database of a snapshot.
    fn notes_in(zip: &str, entry: &str) -> Vec<String> {
        let folder = Folder::new();
        fs::create_dir_all(&folder.0).expect("folder");
        let file = folder.0.join("probe.db");
        let mut archive = zip::ZipArchive::new(fs::File::open(zip).expect("zip")).expect("zip");
        let mut packed = archive.by_name(entry).expect("entry");
        io::copy(&mut packed, &mut fs::File::create(&file).expect("probe")).expect("unzip");
        let conn = Connection::open(&file).expect("open");
        let mut statement = conn
            .prepare("SELECT key FROM settings WHERE key LIKE 'note.%' ORDER BY key")
            .expect("query");
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .expect("rows");
        rows.map(|row| row.expect("row")).collect()
    }

    #[test]
    fn people_work_on_during_a_backup_and_it_holds_one_moment() {
        let folder = Folder::new();
        let mut core = open(&folder);
        note(&mut core, "before");
        let Reply::AfterBackup(backup) = core.start(&WINDOW, "backup:createNow", json!({})) else {
            panic!("the long part is left to the caller");
        };
        // Written after the start, before anything is copied.
        note(&mut core, "after");
        let other = core.invoke(&WINDOW, "masters:saveCustomer", json!({ "name": "Later" }));
        assert_eq!(other["ok"], json!(true), "{other}");
        // The log may be folded in at any time without disturbing the view.
        core.conn
            .query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))
            .expect("checkpoint");

        let done = thread::spawn(move || backup.run()).join().expect("run");
        let answer = core.finish_backup(done);
        assert_eq!(answer["ok"], json!(true), "{answer}");
        let zip = answer["meta"]["path"].as_str().expect("path");
        for entry in ["erp.db", "companies/company-2.db"] {
            assert_eq!(notes_in(zip, entry), ["note.before"], "{entry}");
        }
        let by: String = core
            .conn
            .query_row(
                "SELECT u.username FROM audit_log a JOIN users u ON u.id = a.actor_user_id
                  WHERE a.entity = 'backup'",
                [],
                |row| row.get(0),
            )
            .expect("audit row");
        assert_eq!(by, "boss");
        assert!(!folder.0.join(WORK_DIR).exists());
    }

    #[test]
    fn never_two_backups_at_once() {
        let folder = Folder::new();
        let mut core = open(&folder);
        assert!(core.backup_due());
        let nightly = core.begin_scheduled_backup().expect("first");
        assert!(!core.backup_due());
        let refused = core.invoke(&WINDOW, "backup:createNow", json!({}));
        assert_eq!(refused["reason"], json!(RUNNING), "{refused}");
        nightly.run().result().expect("the first one goes on");
        assert_eq!(folder.backups().len(), 1);
        // Being refused is no failure of a backup.
        assert!(schedule::problem(&folder.0).is_none());
        let next = core.invoke(&WINDOW, "backup:createNow", json!({}));
        assert_eq!(next["ok"], json!(true), "{next}");
    }

    #[test]
    fn a_restore_request_stops_the_backup_under_way() {
        let folder = Folder::new();
        let mut core = open(&folder);
        let made = core.invoke(&WINDOW, "backup:createNow", json!({}));
        let path = PathBuf::from(made["meta"]["path"].as_str().expect("path"));
        let name = path.file_name().expect("name").to_string_lossy();

        let nightly = core.begin_scheduled_backup().expect("begin");
        let running = thread::spawn(move || {
            thread::sleep(Duration::from_millis(200));
            nightly.run().result()
        });
        restore::request_by_name(&mut core, &name, None).expect("request");
        let stopped = running.join().expect("thread").expect_err("stopped");
        assert_eq!(stopped.to_string(), CANCELLED);
        // The chosen one and the copy made for the restore; no nightly one.
        assert_eq!(folder.backups().len(), 2);
        assert!(folder.backups().iter().all(|name| name.contains("manual")));
        assert!(schedule::problem(&folder.0).is_none());

        drop(core);
        let report = boot::prepare(&folder.0, &folder.0.join("erp.db"), &migrations());
        assert_eq!(report.expect("start").restore, Some(Ok(())));
    }

    #[test]
    fn a_long_check_can_be_interrupted() {
        let folder = Folder::new();
        let place = Place::take(&folder.0).expect("free");
        assert!(Place::take(&folder.0).is_none());
        let stop = place.stop.clone();
        let checking = thread::spawn(move || {
            let conn = Connection::open_in_memory().expect("open");
            let endless = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n)
                           SELECT COUNT(*) FROM n";
            let result = stop.during(&conn, || {
                conn.query_row(endless, [], |row| row.get::<_, i64>(0))
            });
            drop(place);
            result
        });
        assert!(stop_running(&folder.0));
        checking.join().expect("thread").expect_err("interrupted");
        assert!(Place::take(&folder.0).is_some());
    }

    #[test]
    fn a_start_clears_what_a_closed_app_left_of_a_backup() {
        let folder = Folder::new();
        drop(open(&folder));
        let work = folder.0.join(WORK_DIR);
        let backups = folder.0.join("backups");
        fs::create_dir_all(&work).expect("work");
        fs::create_dir_all(&backups).expect("backups");
        fs::write(work.join("erp.db"), "half").expect("copy");
        fs::write(backups.join("erp-20270101-030000.zip.part"), "half").expect("part");
        fs::write(backups.join("erp-20270101-030000.zip"), "whole").expect("zip");
        boot::prepare(&folder.0, &folder.0.join("erp.db"), &migrations()).expect("start");
        assert!(!work.exists());
        assert_eq!(folder.backups(), ["erp-20270101-030000.zip"]);
    }
}
