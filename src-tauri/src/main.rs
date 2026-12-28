#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod host;
mod mail;

use std::path::PathBuf;
use std::sync::Mutex;

use erp_core::{ArgonParams, Core, CoreConfig, Sender};
use tauri::Manager;

struct AppState(Mutex<Core>);

/// DPAPI-backed sealer for the install pepper: only Windows can seal.
struct DpapiSealer;

impl erp_core::pepper::PepperSealer for DpapiSealer {
    fn available(&self) -> bool {
        cfg!(windows)
    }

    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        #[cfg(windows)]
        {
            erp_core::host::dpapi_seal(plain).map_err(|error| error.to_string())
        }
        #[cfg(not(windows))]
        {
            let _ = plain;
            Err("Secure storage is not available on this PC".to_string())
        }
    }

    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        #[cfg(windows)]
        {
            erp_core::host::dpapi_unseal(sealed).map_err(|error| error.to_string())
        }
        #[cfg(not(windows))]
        {
            let _ = sealed;
            Err("Secure storage is not available on this PC".to_string())
        }
    }
}

#[tauri::command(async)]
fn ipc_invoke(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AppState>,
    channel: String,
    payload: Option<serde_json::Value>,
) -> serde_json::Value {
    let sender = Sender {
        id: 1,
        trusted: window.label() == "main",
        subframe: false,
    };
    let mut core = state
        .0
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    core.invoke(
        &sender,
        &channel,
        payload.unwrap_or(serde_json::Value::Null),
    )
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

fn main() {
    let updater_env = updater_env();
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    if let Some((pubkey, _, _)) = updater_env {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().pubkey(pubkey).build());
    }
    builder
        .setup(move |app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let pepper =
                erp_core::pepper::load_or_create_install_pepper_sealed(&data_dir, &DpapiSealer)?;

            let migrations_dir = match std::env::var("ERP_MIGRATIONS_DIR") {
                Ok(dir) if !dir.trim().is_empty() => PathBuf::from(dir),
                _ => {
                    #[cfg(debug_assertions)]
                    {
                        PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../drizzle"))
                    }
                    #[cfg(not(debug_assertions))]
                    {
                        app.path()
                            .resolve("drizzle", tauri::path::BaseDirectory::Resource)?
                    }
                }
            };

            let db_path = data_dir.join("erp.db");

            // Restore a requested snapshot and take the pre-migration safety
            // copy before anything opens the database.
            erp_core::boot::prepare(&data_dir, &db_path, &migrations_dir)?;

            let config = CoreConfig {
                db_path: db_path.to_string_lossy().into_owned(),
                migrations_dir,
                pepper,
                argon: ArgonParams::default(),
                app_version: app.package_info().version.to_string(),
                system_language: String::new(),
                backups_dir: Some(data_dir.join("backups")),
                suppress_welcome: false,
            };

            let mut core = Core::open(config)?;
            for problem in erp_core::boot::finish(&mut core)? {
                eprintln!("start-up: {problem}");
            }
            core.attach_data_dir(data_dir.clone())?;
            let updater_state = host::UpdaterState::new(updater_env.is_some());
            if let Some((_, owner, repo)) = updater_env {
                host::spawn_update_check(app.handle(), &updater_state, owner, repo);
            }
            core.set_host(Box::new(host::TauriHost {
                app: app.handle().clone(),
                updater: updater_state,
            }));

            app.manage(AppState(Mutex::new(core)));

            let app_handle = app.handle().clone();
            std::thread::spawn(move || {
                {
                    let state = app_handle.state::<AppState>();
                    let mut core = state
                        .0
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if core.catch_up_due() {
                        if let Err(error) = core.run_scheduled_backup() {
                            eprintln!("nightly backup failed: {error}");
                        }
                    }
                }

                loop {
                    let delay = erp_core::schedule::millis_until_next_local_hour(3).max(0);
                    std::thread::sleep(std::time::Duration::from_millis(delay as u64));
                    let state = app_handle.state::<AppState>();
                    let mut core = state
                        .0
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Err(error) = core.run_scheduled_backup() {
                        eprintln!("nightly backup failed: {error}");
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![ipc_invoke])
        .run(tauri::generate_context!())
        .expect("error while running CodeWorks ERP");
}
