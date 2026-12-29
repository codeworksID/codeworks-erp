//! Whatever goes wrong at whatever moment, the next start ends with the old
//! books or the new ones, complete.

use std::panic::{catch_unwind, AssertUnwindSafe};

use super::fault::{self, Fault, PowerLost};
use super::*;
use crate::backup::job::{Stop, View};
use crate::snapshot::{Contents, MissingCompany};
use crate::{boot, db};

const OLD_PEPPER: &str = "old-pepper";
const NEW_PEPPER: &str = "new-pepper";

pub(super) fn migrations() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../drizzle")
}

/// Removed with everything in it, also when an assertion fails.
pub(super) struct Folder(pub PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        fault::arm(None);
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Folder {
    pub fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("erp-restore-{}", nanoid::nanoid!()));
        fs::create_dir_all(&dir).expect("folder");
        Self(dir)
    }

    /// Every file, by its path inside the folder.
    fn files(&self) -> Vec<(PathBuf, Vec<u8>)> {
        let mut files = Vec::new();
        let mut folders = vec![self.0.clone()];
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(folder).expect("read").flatten() {
                let path = entry.path();
                if path.is_dir() {
                    folders.push(path);
                } else {
                    let inside = path.strip_prefix(&self.0).expect("inside").to_path_buf();
                    files.push((inside, fs::read(&path).expect("file")));
                }
            }
        }
        files
    }

    pub fn db(&self) -> PathBuf {
        self.0.join("erp.db")
    }

    fn company(&self, id: i64) -> PathBuf {
        companies_dir(&self.db()).join(company_file_name(id))
    }

    pub fn start(&self) -> Result<boot::BootReport, CoreError> {
        boot::prepare(&self.0, &self.db(), &migrations())
    }

    /// Ask for the only snapshot in the folder.
    fn request(&self, requested_by: Option<&str>) {
        let snapshot = snapshot::list_snapshots(&self.0.join("backups"), None).remove(0);
        let marker = json!({ "snapshotPath": snapshot.path, "requestedBy": requested_by });
        fs::write(self.0.join(RESTORE_PENDING_FILENAME), marker.to_string()).expect("request");
    }

    fn pepper(&self) -> String {
        fs::read_to_string(self.0.join(PEPPER_FILE_NAME)).expect("pepper")[1..].to_string()
    }

    /// Which books are in place; anything mixed or incomplete is a failure.
    fn books(&self) -> &'static str {
        let home = customers(&self.db());
        if home == ["old", "old-in-log"] {
            assert_eq!(customers(&self.company(2)), ["old-2"]);
            assert_eq!(customers(&self.company(3)), ["old-3"]);
            assert_eq!(self.pepper(), OLD_PEPPER);
            "old"
        } else {
            assert_eq!(home, ["snap"]);
            assert_eq!(customers(&self.company(2)), ["snap-2"]);
            assert!(!self.company(3).exists());
            assert_eq!(self.pepper(), NEW_PEPPER);
            "new"
        }
    }

    /// The live names of the files set aside.
    fn kept(&self) -> Vec<(PathBuf, String)> {
        let mut kept: Vec<(PathBuf, String)> = kept_files(&self.0, &self.db())
            .into_iter()
            .map(|(path, live, _)| {
                let live = live
                    .file_name()
                    .expect("name")
                    .to_string_lossy()
                    .into_owned();
                (path, live)
            })
            .collect();
        kept.sort_by(|a, b| a.1.cmp(&b.1));
        kept
    }

    fn last_result(&self) -> Value {
        read_last_result(&self.0)
    }
}

/// A migrated database holding one customer per name.
fn database(path: &Path, names: &[&str]) -> Connection {
    static EMPTY: OnceLock<Vec<u8>> = OnceLock::new();
    let bytes = EMPTY.get_or_init(|| {
        let folder = Folder::new();
        let path = folder.0.join("empty.db");
        let mut conn = db::open(&path.to_string_lossy()).expect("open");
        db::apply_pragmas(&conn).expect("pragmas");
        db::migrate(&mut conn, &migrations()).expect("migrate");
        db::seed_currencies(&conn).expect("currencies");
        drop(conn);
        fs::read(&path).expect("bytes")
    });
    fs::create_dir_all(path.parent().expect("parent")).expect("dir");
    fs::write(path, bytes).expect("database");
    let conn = Connection::open(path).expect("open");
    db::apply_pragmas(&conn).expect("pragmas");
    insert(&conn, names);
    conn
}

fn insert(conn: &Connection, names: &[&str]) {
    for name in names {
        conn.execute(
            "INSERT INTO customers (id, code, name, default_currency) VALUES (?1, ?1, ?1, 'IDR')",
            [name],
        )
        .expect("customer");
    }
}

fn customers(path: &Path) -> Vec<String> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let mut statement = conn
        .prepare("SELECT name FROM customers ORDER BY rowid")
        .expect("query");
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .expect("rows");
    rows.map(|row| row.expect("row")).collect()
}

fn add_company(home: &Connection, id: i64, name: &str, created_at: i64) {
    home.execute(
        "INSERT INTO companies (id, name, created_at) VALUES (?, ?, ?)",
        rusqlite::params![id, name, created_at],
    )
    .expect("company");
}

/// A snapshot of anything, without a [`Core`].
pub(super) fn make_snapshot(
    contents: Contents,
    dir: &Path,
    now: i64,
    kind: &'static str,
) -> snapshot::SnapshotMeta {
    let work = Folder::new();
    snapshot::create_snapshot(&contents, dir, now, kind, &work.0, &Stop::default())
        .expect("snapshot")
}

fn beta() -> MissingCompany {
    MissingCompany {
        id: 2,
        name: "Beta".to_string(),
    }
}

/// Three companies in use, part of the main one still in its write-ahead log,
/// and a snapshot of a time with two companies and another password secret.
fn install() -> Folder {
    static TEMPLATE: OnceLock<Vec<(PathBuf, Vec<u8>)>> = OnceLock::new();
    let template = TEMPLATE.get_or_init(|| {
        let folder = Folder::new();
        let source = Folder::new();
        let home = database(&source.db(), &["snap"]);
        add_company(&home, 2, "Beta", 1);
        let second = database(&source.company(2), &["snap-2"]);
        make_snapshot(
            Contents {
                home: View::of(&home).expect("view"),
                companies: vec![(beta(), View::of(&second).expect("view"))],
                missing: Vec::new(),
                pepper: NEW_PEPPER.to_string(),
            },
            &folder.0.join("backups"),
            1_800_000_000,
            "manual",
        );

        let working = source.0.join("working.db");
        let live = database(&working, &["old"]);
        add_company(&live, 2, "Beta", 1);
        add_company(&live, 3, "Gamma", 2);
        live.pragma_update(None, "wal_autocheckpoint", 0)
            .expect("pragma");
        live.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
            .expect("checkpoint");
        insert(&live, &["old-in-log"]);
        for suffix in ["", "-wal"] {
            fs::copy(
                with_suffix(&working, suffix),
                with_suffix(&folder.db(), suffix),
            )
            .expect("copy");
        }
        database(&folder.company(2), &["old-2"]);
        database(&folder.company(3), &["old-3"]);
        pepper::write_install_pepper(&folder.0, OLD_PEPPER).expect("pepper");
        folder.files()
    });
    let folder = Folder::new();
    for (name, bytes) in template {
        let path = folder.0.join(name);
        fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        fs::write(path, bytes).expect("file");
    }
    folder
}

/// Start with a fault armed. True when the fault was reached.
fn start_with(folder: &Folder, at: u32, kind: Fault) -> bool {
    fault::arm(Some((at, kind)));
    let result = catch_unwind(AssertUnwindSafe(|| folder.start()));
    let reached = fault::steps() > at;
    fault::arm(None);
    if let Err(panic) = result {
        assert!(panic.is::<PowerLost>(), "a real panic at step {at}");
    }
    reached
}

fn assert_settled(folder: &Folder, context: &str) -> &'static str {
    let report = folder
        .start()
        .unwrap_or_else(|error| panic!("{context}: {error}"));
    let books = folder.books();
    assert!(
        !folder.0.join(RESTORE_PENDING_FILENAME).exists(),
        "{context}"
    );
    assert!(!folder.0.join(STAGE_FILENAME).exists(), "{context}");
    // Without a message only when nothing at all could be written.
    let told = &folder.last_result()["success"];
    assert!(
        *told == json!(books == "new") || (books == "old" && told.is_null()),
        "{context}: {told}"
    );
    if let Some(outcome) = report.restore {
        assert_eq!(outcome.is_ok(), books == "new", "{context}");
    }
    let kept: Vec<String> = folder.kept().into_iter().map(|(_, live)| live).collect();
    if books == "new" {
        assert_eq!(
            kept,
            ["auth-pepper.bin", "company-2.db", "company-3.db", "erp.db"],
            "{context}"
        );
        assert_eq!(customers(&folder.kept()[3].0), ["old", "old-in-log"]);
    } else {
        assert!(kept.is_empty(), "{context}: {kept:?}");
    }
    // Days later, nothing runs again.
    assert!(folder.start().expect("later start").restore.is_none());
    assert_eq!(folder.books(), books, "{context}");
    books
}

#[test]
fn a_restore_replaces_every_file_and_keeps_the_old_ones() {
    let folder = install();
    folder.request(None);
    assert_eq!(folder.start().expect("start").restore, Some(Ok(())));
    assert_eq!(assert_settled(&folder, "plain"), "new");
}

#[test]
fn a_fault_before_any_step_leaves_the_old_or_the_new_books() {
    for kind in [Fault::PowerLoss, Fault::Once, Fault::FromHere] {
        let mut ends = BTreeSet::new();
        let mut at = 0;
        loop {
            let folder = install();
            folder.request(None);
            if !start_with(&folder, at, kind) {
                break;
            }
            // Between the two starts every old file is somewhere, whole.
            for (live, content) in [
                (folder.db(), "old"),
                (folder.company(2), "old-2"),
                (folder.company(3), "old-3"),
            ] {
                let name = live
                    .file_name()
                    .expect("name")
                    .to_string_lossy()
                    .into_owned();
                let old = folder
                    .kept()
                    .into_iter()
                    .find(|(path, of)| *of == name && !path.to_string_lossy().ends_with("-wal"))
                    .map_or(live, |(path, _)| path);
                assert_eq!(customers(&old)[0], content, "step {at}");
            }
            ends.insert(assert_settled(&folder, &format!("step {at}")));
            at += 1;
        }
        assert!(at >= 14, "only {at} steps");
        assert!(ends.contains("old") && ends.contains("new"));
    }
}

/// The same with a second interruption while the first is being undone. Plain
/// files, so that every pair of moments can be tried.
#[test]
fn undoing_can_itself_be_interrupted() {
    let files = [
        ("a.db", Some("log-a"), true, true),
        ("b.db", None, true, false),
        ("c.db", None, false, true),
        ("d.db", Some("log-d"), false, true),
        ("e.db", Some("log-e"), true, true),
    ];
    let set_up = || {
        let folder = Folder::new();
        for (name, log, had_live, has_new) in files {
            let live = folder.0.join(name);
            if had_live {
                fs::write(&live, format!("old {name}")).expect("live");
            }
            if let Some(log) = log {
                fs::write(with_suffix(&live, "-wal"), log).expect("log");
            }
            if has_new {
                fs::write(folder.0.join(format!("new-{name}")), "new").expect("new");
            }
        }
        folder
    };
    let stage = Stage {
        format: 1,
        id: "20270101-000000".to_string(),
        phase: Phase::Swapping,
        audit: Value::Null,
        sign_in_as: None,
        files: files
            .iter()
            .map(|(name, _, had_live, has_new)| Swap {
                live: name.to_string(),
                new: has_new.then(|| format!("new-{name}")),
                had_live: *had_live,
            })
            .collect(),
    };
    let run = |at: u32, kind: Fault, action: &dyn Fn() -> io::Result<()>| {
        fault::arm(Some((at, kind)));
        let _ = catch_unwind(AssertUnwindSafe(action));
        let reached = fault::steps() > at;
        fault::arm(None);
        reached
    };
    let mut first = 0;
    loop {
        let mut second = 0;
        loop {
            let folder = set_up();
            let swap_cut = run(first, Fault::PowerLoss, &|| stage.swap(&folder.0));
            let undo_cut = run(second, Fault::PowerLoss, &|| stage.roll_back(&folder.0));
            stage.roll_back(&folder.0).expect("undo");
            for (name, log, had_live, _) in files {
                let live = folder.0.join(name);
                let context = format!("{name} after {first}, {second}");
                assert_eq!(
                    fs::read_to_string(&live).ok(),
                    had_live.then(|| format!("old {name}")),
                    "{context}"
                );
                assert_eq!(
                    fs::read_to_string(with_suffix(&live, "-wal"))
                        .ok()
                        .as_deref(),
                    log,
                    "{context}"
                );
            }
            if !undo_cut {
                if !swap_cut {
                    assert!(first >= 10);
                    return;
                }
                break;
            }
            second += 1;
        }
        first += 1;
    }
}

#[cfg(windows)]
mod held_files {
    use std::os::windows::fs::OpenOptionsExt;

    use super::*;

    /// Another program has the file open: it may be read and written, but not
    /// renamed or deleted.
    fn hold(path: &Path) -> File {
        fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(path)
            .expect("hold")
    }

    #[test]
    fn a_held_live_file_undoes_the_restore() {
        for name in [
            "erp.db",
            "companies/company-2.db",
            "companies/company-3.db",
            "auth-pepper.bin",
        ] {
            let folder = install();
            folder.request(None);
            let held = hold(&folder.0.join(name));
            let report = folder.start().expect("start");
            assert_eq!(
                report.restore,
                Some(Err("file_in_use".to_string())),
                "{name}"
            );
            assert_eq!(folder.books(), "old", "{name}");
            drop(held);
            assert_eq!(assert_settled(&folder, name), "old");
            assert_eq!(folder.last_result()["reason"], "file_in_use");
        }
    }

    #[test]
    fn a_held_copy_of_an_earlier_restore_does_not_matter() {
        let folder = install();
        let earlier = with_suffix(&folder.db(), RESTORE_BACKUP_SUFFIX);
        fs::write(&earlier, "earlier").expect("earlier copy");
        folder.request(None);
        let held = hold(&earlier);
        assert_eq!(folder.start().expect("start").restore, Some(Ok(())));
        drop(held);
        assert_eq!(folder.books(), "new");
        assert_eq!(fs::read_to_string(&earlier).expect("kept"), "earlier");
    }

    #[test]
    fn a_start_that_cannot_undo_stops_and_the_next_one_can() {
        let folder = install();
        folder.request(None);
        // Cut off with company 2 already set aside.
        let mut at = 0;
        while !(folder.kept().iter().any(|(_, live)| live == "company-2.db")
            && folder.db().exists())
        {
            let _ = fs::remove_file(folder.0.join(STAGE_FILENAME));
            folder.request(None);
            assert!(start_with(&folder, at, Fault::PowerLoss));
            at += 1;
        }
        let held = hold(&folder.kept()[0].0);
        let error = folder.start().expect_err("must not open mixed books");
        assert!(error.to_string().contains("do not delete"), "{error}");
        drop(held);
        assert_eq!(assert_settled(&folder, "after release"), "old");
    }
}

#[test]
fn a_refused_backup_uses_the_request_up_and_moves_nothing() {
    let folder = install();
    folder.request(None);
    let snapshot = snapshot::list_snapshots(&folder.0.join("backups"), None).remove(0);
    fs::write(&snapshot.path, "damaged").expect("damage");
    let report = folder.start().expect("start");
    assert_eq!(report.restore, Some(Err(MISMATCH.to_string())));
    assert_eq!(assert_settled(&folder, "refused"), "old");
}

#[test]
fn only_the_newest_sets_are_kept_but_never_the_last_copy_of_a_company() {
    let folder = install();
    let set = |file: PathBuf, id: &str| {
        let path = with_suffix(&file, &format!("{RESTORE_BACKUP_SUFFIX}{id}"));
        fs::write(&path, "kept").expect("kept");
        path
    };
    let old = set(folder.db(), "");
    let old_log = with_suffix(&old, "-wal");
    fs::write(&old_log, "log").expect("log");
    let first = set(folder.db(), "-20200101-000000");
    let gone = set(folder.company(9), "-20200101-000000");
    let second = set(folder.db(), "-20200102-000000");
    let third = set(folder.db(), "-20200103-000000");
    folder.request(None);
    assert_eq!(folder.start().expect("start").restore, Some(Ok(())));
    for path in [&old, &old_log, &first] {
        assert!(!path.exists(), "{}", path.display());
    }
    for path in [&gone, &second, &third] {
        assert!(path.exists(), "{}", path.display());
    }
}

/// Replace the snapshot by one without company 2.
fn leave_company_2_out(folder: &Folder, created_at: i64) {
    let source = Folder::new();
    let home = database(&source.db(), &["snap"]);
    add_company(&home, 2, "Beta", created_at);
    let backups = folder.0.join("backups");
    fs::remove_dir_all(&backups).expect("old snapshot");
    let meta = make_snapshot(
        Contents {
            home: View::of(&home).expect("view"),
            companies: Vec::new(),
            missing: vec![beta()],
            pepper: NEW_PEPPER.to_string(),
        },
        &backups,
        1_800_000_000,
        "auto",
    );
    assert_eq!(snapshot::missing_companies(Path::new(&meta.path)), [beta()]);
}

#[test]
fn a_company_the_backup_left_out_keeps_its_file() {
    let folder = install();
    leave_company_2_out(&folder, 1);
    folder.request(None);
    assert_eq!(folder.start().expect("start").restore, Some(Ok(())));
    assert_eq!(customers(&folder.db()), ["snap"]);
    assert_eq!(customers(&folder.company(2)), ["old-2"]);
}

#[test]
fn a_different_company_with_the_same_number_is_set_aside() {
    let folder = install();
    leave_company_2_out(&folder, 99);
    folder.request(None);
    assert_eq!(folder.start().expect("start").restore, Some(Ok(())));
    assert!(!folder.company(2).exists());
    let kept = folder.kept();
    let (path, _) = kept
        .iter()
        .find(|(_, live)| live == "company-2.db")
        .expect("kept");
    assert_eq!(customers(path), ["old-2"]);
}

#[test]
fn a_copy_left_by_an_earlier_build_is_put_back() {
    for (requested, reason) in [(true, "interrupted"), (false, "recovered_copy")] {
        let folder = install();
        if requested {
            folder.request(None);
        } else {
            fs::remove_dir_all(folder.0.join("backups")).expect("backups");
        }
        let kept = with_suffix(&folder.db(), RESTORE_BACKUP_SUFFIX);
        fs::rename(folder.db(), &kept).expect("cut off");
        fs::rename(
            with_suffix(&folder.db(), "-wal"),
            with_suffix(&kept, "-wal"),
        )
        .expect("log");
        let report = folder.start().expect("start");
        assert_eq!(report.restore, Some(Err(reason.to_string())));
        assert_eq!(folder.books(), "old");
        assert!(folder.start().expect("again").restore.is_none());
    }
}

#[test]
fn a_used_folder_without_its_database_is_an_error_not_a_new_start() {
    for trace in [
        "backups/erp-20270101-000000.zip",
        "companies/company-2.db",
        "erp.db.bak-pre-restore-20270101-000000",
    ] {
        for empty_file in [false, true] {
            let folder = Folder::new();
            assert!(!boot::has_traces(&folder.0));
            folder.start().expect("a new folder is fine");
            let path = folder.0.join(trace);
            fs::create_dir_all(path.parent().expect("parent")).expect("dir");
            fs::write(&path, "x").expect("trace");
            if empty_file {
                fs::write(folder.db(), "").expect("empty");
            }
            assert!(boot::has_traces(&folder.0), "{trace}");
            let error = folder.start().expect_err("books are missing");
            assert!(error.to_string().contains("erp.db is missing"), "{error}");
            assert_eq!(folder.db().exists(), empty_file);
        }
    }
}

#[test]
fn a_restore_brings_a_missing_database_back() {
    let folder = install();
    folder.request(None);
    fs::remove_file(folder.db()).expect("lose it");
    // Its log says nothing without it.
    assert_eq!(folder.start().expect("start").restore, Some(Ok(())));
    assert_eq!(customers(&folder.db()), ["snap"]);
}

#[test]
fn lost_books_can_be_brought_back_from_the_newest_backup_that_works() {
    let folder = install();
    let offered = |folder: &Folder| boot::rescue_backups(&folder.0, &folder.db());
    assert!(offered(&folder).is_empty(), "nothing is lost");

    let newer = folder.0.join("backups/erp-20300101-000000.zip");
    fs::write(&newer, "not a backup").expect("damaged backup");
    fs::remove_file(folder.db()).expect("lose it");
    folder.start().expect_err("books are missing");

    let backups = offered(&folder);
    assert_eq!(backups.len(), 2);
    assert_eq!(Path::new(&backups[0].path), newer);
    boot::request_rescue(&folder.0, &backups[0]).expect("ask");
    folder.start().expect_err("that one is damaged");
    assert_eq!(customers(&folder.company(3)), ["old-3"]);

    boot::request_rescue(&folder.0, &backups[1]).expect("ask");
    assert_eq!(folder.start().expect("start").restore, Some(Ok(())));
    assert_eq!(folder.books(), "new");
    assert!(offered(&folder).is_empty());
}
