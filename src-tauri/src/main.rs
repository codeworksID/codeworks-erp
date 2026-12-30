#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod host;
mod log;
mod mail;
#[cfg(any(windows, target_os = "macos"))]
mod pdf;
mod secure;
mod window;

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use erp_core::boot::{self, BootReport};
use erp_core::electron_import::{self, ImportReport};
use erp_core::{localtime, ArgonParams, Core, CoreConfig, Reply, Sender};
use tauri::{AppHandle, Manager};

struct AppState(Mutex<Core>);

/// Locks the install pepper to this user of this computer.
struct MachineSealer;

impl erp_core::pepper::PepperSealer for MachineSealer {
    fn available(&self) -> bool {
        secure::AVAILABLE
    }

    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        secure::seal(plain).map_err(|error| error.to_string())
    }

    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        secure::unseal(sealed).map_err(|error| error.to_string())
    }
}

impl AppState {
    fn core(&self) -> MutexGuard<'_, Core> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn unexpected_error() -> serde_json::Value {
    serde_json::json!({
        "ok": false,
        "code": "INTERNAL_ERROR",
        "message": "unexpected_error",
    })
}

/// Answer one call of the page. Only the long part of a backup runs without
/// the core, on a thread of its own, so that every other call goes on.
#[tauri::command]
async fn ipc_invoke(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    channel: String,
    payload: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let sender = Sender {
        id: 1,
        trusted: window.label() == "main",
        subframe: false,
    };
    let payload = payload.unwrap_or(serde_json::Value::Null);
    // A bug in one action must answer, or its screen would wait for ever. The
    // panic hook has logged it, and an open transaction rolls back.
    let reply = {
        let mut core = state.core();
        catch_unwind(AssertUnwindSafe(|| core.start(&sender, &channel, payload)))
            .unwrap_or_else(|_| Reply::Now(unexpected_error()))
    };
    let backup = match reply {
        Reply::Now(answer) => return Ok(answer),
        Reply::AfterBackup(backup) => backup,
    };
    let Ok(done) = tauri::async_runtime::spawn_blocking(move || backup.run()).await else {
        return Ok(unexpected_error());
    };
    let mut core = state.core();
    Ok(catch_unwind(AssertUnwindSafe(|| core.finish_backup(done)))
        .unwrap_or_else(|_| unexpected_error()))
}

/// The updater is off unless the build baked in the pubkey and the feed.
fn updater_env() -> Option<(&'static str, &'static str, &'static str)> {
    match (
        option_env!("TAURI_UPDATER_PUBKEY"),
        option_env!("MAIN_VITE_UPDATE_OWNER"),
        option_env!("MAIN_VITE_UPDATE_REPO"),
    ) {
        (Some(pubkey), Some(owner), Some(repo))
            if !pubkey.trim().is_empty() && !owner.trim().is_empty() && !repo.trim().is_empty() =>
        {
            Some((pubkey, owner, repo))
        }
        _ => None,
    }
}

/// Where this run keeps its data and its browser profile, and where 0.1.0 (the
/// Electron app) kept its own.
struct Folders {
    data: PathBuf,
    profile: Option<PathBuf>,
    electron: Option<PathBuf>,
}

impl Folders {
    fn resolve(app: &tauri::App) -> tauri::Result<Self> {
        // Test runs only: a released app never lets an environment variable
        // redirect someone's data.
        #[cfg(any(debug_assertions, feature = "test-hooks"))]
        if let Some(dir) = std::env::var_os("ERP_DATA_DIR").filter(|dir| !dir.is_empty()) {
            let data = PathBuf::from(dir);
            return Ok(Folders {
                profile: Some(data.join("webview")),
                electron: std::env::var_os("ERP_ELECTRON_DIR").map(PathBuf::from),
                data,
            });
        }
        // `npm run dev` never opens the installed app's data.
        #[cfg(debug_assertions)]
        {
            let data = app.path().app_data_dir()?.with_extension("dev");
            Ok(Folders {
                profile: Some(data.join("webview")),
                electron: None,
                data,
            })
        }
        #[cfg(not(debug_assertions))]
        Ok(Folders {
            data: app.path().app_data_dir()?,
            profile: None,
            // 0.1.0 was made for Windows only.
            electron: if cfg!(windows) {
                Some(
                    app.path()
                        .data_dir()?
                        .join(electron_import::ELECTRON_DIR_NAME),
                )
            } else {
                None
            },
        })
    }
}

/// Test runs each have their own folder, so several may be open at once.
fn is_test_run() -> bool {
    #[cfg(any(debug_assertions, feature = "test-hooks"))]
    return std::env::var_os("ERP_DATA_DIR").is_some();
    #[cfg(not(any(debug_assertions, feature = "test-hooks")))]
    false
}

fn migrations_dir(app: &AppHandle) -> tauri::Result<PathBuf> {
    #[cfg(debug_assertions)]
    {
        let _ = app;
        Ok(PathBuf::from(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../drizzle"
        )))
    }
    #[cfg(not(debug_assertions))]
    {
        app.path()
            .resolve("drizzle", tauri::path::BaseDirectory::Resource)
    }
}

/// `boot::prepare`, and when the books are gone, the offer to bring back the
/// newest backup that works.
fn prepare(
    data_dir: &Path,
    db_path: &Path,
    migrations_dir: &Path,
) -> Result<BootReport, Box<dyn std::error::Error>> {
    let error = match boot::prepare(data_dir, db_path, migrations_dir) {
        Ok(report) => return Ok(report),
        Err(error) => error,
    };
    for backup in boot::rescue_backups(data_dir, db_path) {
        let made = localtime::log_stamp(backup.created_at / 1000);
        log::error(&format!(
            "the books are gone, offering the backup of {made}"
        ));
        if !window::ask_at_start(&format!(
            "The data file is missing or empty in {}.\n\nThere is a backup of {made}. Bring your data back from it? What was entered after that time is not in it.",
            data_dir.display()
        )) {
            break;
        }
        boot::request_rescue(data_dir, &backup)?;
        match boot::prepare(data_dir, db_path, migrations_dir) {
            Ok(report) => return Ok(report),
            Err(error) => log::error(&format!("that backup did not work: {error}")),
        }
    }
    Err(error.into())
}

/// Everything between "the process started" and "the core is ready".
fn open_core(
    app: &AppHandle,
    data_dir: &Path,
    electron_dir: Option<&Path>,
) -> Result<Opened, Box<dyn std::error::Error>> {
    let mut moved = None;
    if let Some(old) = electron_dir {
        moved = electron_import::import_if_needed(old, data_dir, &MachineSealer)?;
    }
    if let Some(report) = &moved {
        log::info("moved the data of the previous version");
        for file in &report.skipped {
            log::error(&format!("could not move {file}"));
        }
    }
    let migrations_dir = migrations_dir(app)?;
    if !migrations_dir.join("meta").join("_journal.json").is_file() {
        return Err(
            "Some program files are missing. Install CodeWorks ERP again. Your data is safe."
                .into(),
        );
    }
    let db_path = data_dir.join("erp.db");

    // Finish or undo a restore and take the safety copy before migrations.
    // First of all: it may replace the database and the password file.
    let report = prepare(data_dir, &db_path, &migrations_dir)?;
    if erp_core::db_version::is_newer(&db_path, &migrations_dir)? {
        return Err("Your data was last used with a newer version of CodeWorks ERP. Install that version or a later one. Nothing was changed.".into());
    }
    if let Some(outcome) = &report.restore {
        log::info(&format!("restore: {outcome:?}"));
        if outcome.is_ok() {
            electron_import::repair_mail_passwords(electron_dir, data_dir, &MachineSealer)?;
        }
    }

    let pepper = erp_core::pepper::load_or_create_install_pepper_sealed(data_dir, &MachineSealer)?;

    let mut core = Core::open(CoreConfig {
        db_path: db_path.to_string_lossy().into_owned(),
        migrations_dir,
        pepper,
        argon: ArgonParams::default(),
        app_version: app.package_info().version.to_string(),
        system_language: String::new(),
        backups_dir: Some(data_dir.join("backups")),
        suppress_welcome: cfg!(any(debug_assertions, feature = "test-hooks"))
            && std::env::var("ERP_DEV_NO_ONBOARDING").is_ok_and(|value| value == "1"),
    })?;
    for problem in erp_core::boot::finish(&mut core)? {
        log::error(&format!("start-up: {problem}"));
    }
    core.attach_data_dir(data_dir.to_path_buf())?;
    Ok(Opened {
        core,
        moved,
        restore_notice: window::restore_notice(&report, data_dir),
    })
}

/// The core, and what to tell the person once the window is there.
struct Opened {
    core: Core,
    moved: Option<ImportReport>,
    restore_notice: Option<String>,
}

/// Open the core and then the window. The person is told when that fails.
fn start(app: &AppHandle, folders: &Folders) {
    let data_dir = &folders.data;
    let result = catch_unwind(AssertUnwindSafe(|| {
        open_core(app, data_dir, folders.electron.as_deref())
            .and_then(|opened| open_app(app, folders, opened))
    }))
    .unwrap_or_else(|_| Err("something unexpected went wrong. Please contact support".into()));
    if let Err(error) = result {
        log::error(&format!("could not start: {error}"));
        let details = log::path()
            .map(|path| format!("\n\nDetails: {}", path.display()))
            .unwrap_or_default();
        window::show_start_error(&format!(
            "{}{details}",
            advice(&error.to_string(), data_dir)
        ));
        std::process::exit(1);
    }
}

/// What to do about a start error, where SQLite only names it.
fn advice(error: &str, data_dir: &Path) -> String {
    let folder = data_dir.display();
    // The import explains itself, and its files are in the old folder.
    if error.starts_with("The earlier data could not be moved") {
        return error.to_string();
    }
    if error.contains("file is not a database") || error.contains("malformed") {
        format!(
            "The data file erp.db is damaged. Do not delete anything in {folder}. The \"backups\" folder there holds copies of your data. Please contact support to bring one back.\n\n({error})"
        )
    } else if error.contains("disk is full")
        || error.contains(if cfg!(windows) {
            "os error 112"
        } else {
            "os error 28)"
        })
    {
        format!("This disk is full. Make room, then start again. Your data is in {folder}.\n\n({error})")
    } else if cfg!(target_os = "macos") && error.contains("install pepper could not be") {
        format!(
            "CodeWorks ERP could not read its key in the macOS keychain. Without it nobody can sign in. Start again, enter the password of your Mac when macOS asks for it, and choose Always Allow. Your data is safe in {folder}.\n\n({error})"
        )
    } else {
        error.to_string()
    }
}

fn open_app(
    app: &AppHandle,
    folders: &Folders,
    Opened {
        mut core,
        moved,
        restore_notice,
    }: Opened,
) -> Result<(), Box<dyn std::error::Error>> {
    let updater_env = updater_env();
    let updater_state = host::UpdaterState::new(updater_env.is_some());
    if let Some((_, owner, repo)) = updater_env {
        host::spawn_update_check(app, &updater_state, owner, repo);
    }
    core.set_host(Box::new(host::TauriHost {
        app: app.clone(),
        updater: updater_state,
    }));

    // Before the window: the page calls the core as soon as it loads.
    app.manage(AppState(Mutex::new(core)));
    let moved = moved.unwrap_or_default();
    window::open(app, &folders.data, moved.setup_unfinished)?;
    #[cfg(target_os = "macos")]
    window::ask_before_quitting(app);
    window::close_moving(app);
    log::info("window open");
    if let Some(notice) = window::move_notice(&moved, folders.electron.as_deref()) {
        window::show_notice(app, &notice);
    }
    if let Some(notice) = restore_notice {
        window::show_notice(app, &notice);
    }

    let app = app.clone();
    std::thread::spawn(move || nightly_backups(&app));
    Ok(())
}

/// Look every ten minutes rather than sleep until three: a PC that was
/// asleep at that hour then catches up soon after waking.
fn nightly_backups(app: &AppHandle) {
    loop {
        // The core is held only to take hold of the books, for milliseconds.
        let begun = {
            let state = app.state::<AppState>();
            let mut core = state.core();
            catch_unwind(AssertUnwindSafe(|| {
                core.backup_due().then(|| core.begin_scheduled_backup())
            }))
            .unwrap_or(None)
        };
        if let Some(Err(error)) = begun.map(|begun| begun.and_then(|backup| backup.run().result()))
        {
            log::error(&format!("nightly backup failed: {error}"));
        }
        std::thread::sleep(std::time::Duration::from_secs(600));
    }
}

/// Panics go to the log: a released app has no console.
fn log_panics() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::error(&format!("panic: {info}"));
        default(info);
    }));
}

/// What has to work before the core can open.
fn set_up(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let folders = Folders::resolve(app)?;
    std::fs::create_dir_all(&folders.data)?;
    log::init(&folders.data);
    log::info(&format!("starting {}", app.package_info().version));

    let app = app.handle().clone();
    let old = folders
        .electron
        .clone()
        .filter(|old| electron_import::is_needed(old, &folders.data));
    let language_dir = old.as_deref().unwrap_or(&folders.data);
    app.manage(window::Profile::new(language_dir, folders.profile.clone()));
    if old.is_some() {
        // Copying years of data takes a while: show that it is happening,
        // and copy outside the thread that draws windows.
        window::open_moving(&app, language_dir)?;
        std::thread::spawn(move || start(&app, &folders));
    } else {
        start(&app, &folders);
    }
    Ok(())
}

fn main() {
    log_panics();
    // First, so a second start hands over before it touches the database.
    let mut builder = tauri::Builder::default();
    if !is_test_run() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.webview_windows().values().next() {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    }
    builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    if let Some((pubkey, _, _)) = updater_env() {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().pubkey(pubkey).build());
    }
    builder
        .setup(|app| {
            if let Err(error) = set_up(app) {
                log::error(&format!("could not start: {error}"));
                window::show_start_error(&error.to_string());
                std::process::exit(1);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![ipc_invoke])
        .run(tauri::generate_context!())
        .expect("error while running CodeWorks ERP");
}
