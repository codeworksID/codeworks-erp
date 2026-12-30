//! The app window: only this app's own pages, the saved language, and one
//! shared WebView2 profile for it and the hidden PDF window.

use std::path::{Path, PathBuf};

use erp_core::electron_import::ImportReport;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

/// Windows sharing a WebView2 profile must be created with the same options,
/// or WebView2 refuses the second one. Kept as app state for the PDF window.
pub struct Profile {
    pub folder: Option<PathBuf>,
    pub browser_args: String,
}

/// wry's own defaults, which any custom argument would replace.
const DEFAULT_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

impl Profile {
    /// Native date pickers follow the browser's language, so match the app's.
    pub fn new(data_dir: &Path, folder: Option<PathBuf>) -> Self {
        let tag = match erp_core::ui_locale::read(data_dir).unwrap_or("en") {
            "id" => "id-ID",
            "es" => "es-ES",
            "pt" => "pt-BR",
            "fr" => "fr-FR",
            "de" => "de-DE",
            "zh" => "zh-CN",
            "ja" => "ja-JP",
            "hi" => "hi-IN",
            _ => "en-GB",
        };
        Profile {
            folder,
            browser_args: format!("{DEFAULT_BROWSER_ARGS} --lang={tag}"),
        }
    }
}

fn is_own_page(url: &Url) -> bool {
    let own = matches!(
        (url.scheme(), url.host_str()),
        ("http" | "https", Some("tauri.localhost")) | ("tauri", _)
    );
    // macOS asks for frames too. A page the app wrote itself, such as the
    // preview of an invoice, has this address; no window can go there.
    let own = own || url.as_str() == "about:srcdoc";
    own || (cfg!(debug_assertions) && url.host_str() == Some("localhost"))
}

const MOVING: &str = "moving";

/// Shown while the data of the previous version is copied.
pub fn open_moving(app: &AppHandle, language_dir: &Path) -> tauri::Result<()> {
    let profile = app.state::<Profile>();
    let locale = erp_core::ui_locale::read(language_dir).unwrap_or("en");
    let page = WebviewUrl::App(format!("moving.html#{locale}").into());
    let mut window = WebviewWindowBuilder::new(app, MOVING, page)
        .title("CodeWorks ERP")
        .inner_size(520.0, 170.0)
        .resizable(false)
        .maximizable(false)
        .closable(false)
        .center()
        .additional_browser_args(&profile.browser_args)
        .on_navigation(is_own_page);
    if let Some(folder) = &profile.folder {
        window = window.data_directory(folder.clone());
    }
    window.build().map(drop)
}

pub fn close_moving(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MOVING) {
        let _ = window.destroy();
    }
}

/// What did not come along, if anything.
pub fn move_notice(report: &ImportReport, old: Option<&Path>) -> Option<String> {
    const SHOWN: usize = 8;
    let mut parts = Vec::new();
    if !report.skipped.is_empty() {
        let mut files = report
            .skipped
            .iter()
            .take(SHOWN)
            .cloned()
            .collect::<Vec<_>>();
        if report.skipped.len() > SHOWN {
            files.push(format!(
                "and {} more, listed in logs\\main.log",
                report.skipped.len() - SHOWN
            ));
        }
        parts.push(format!(
            "Your data was moved, but these files could not be read:\n\n{}\n\nThey are still in {}. Keep that folder and contact support.",
            files.join("\n"),
            old.unwrap_or(Path::new("the old folder")).display()
        ));
    }
    if report.dropped_restore {
        parts.push("You asked version 0.1.0 to restore a backup, and that had not happened yet. Restore it again from the Backup page.".to_string());
    }
    (!parts.is_empty()).then(|| parts.join("\n\n"))
}

/// What the sign-in page cannot say about a restore: after a backup of another
/// PC, who signs in; and a failure that could not even be written down.
pub fn restore_notice(report: &erp_core::boot::BootReport, data_dir: &Path) -> Option<String> {
    if let Some(username) = &report.sign_in_as {
        return Some(format!(
            "The backup of another PC was restored. Sign in as \"{username}\" with the password you use now. Everybody else needs a new password: give it to them in Settings > Users."
        ));
    }
    let is_told = erp_core::restore::read_last_result(data_dir)["success"] == false;
    match &report.restore {
        Some(Err(reason)) if !is_told => Some(format!(
            "The backup could not be restored ({reason}). Your data is as it was before."
        )),
        _ => None,
    }
}

pub fn show_notice(app: &AppHandle, text: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    app.dialog()
        .message(text)
        .title("CodeWorks ERP")
        .kind(MessageDialogKind::Warning)
        .show(|_| {});
}

/// The app window. Right after a restart the previous run may still be closing
/// its browser, and WebView2 refuses the profile until it has: wait for it.
pub fn open(app: &AppHandle, data_dir: &Path, setup_unfinished: bool) -> tauri::Result<()> {
    const TRIES: u32 = 40;
    for attempt in 1.. {
        match build(app, data_dir, setup_unfinished) {
            Ok(window) => {
                harden(&window);
                keep_helper_window(app);
                break;
            }
            Err(error) if attempt < TRIES && error.to_string().contains("0x8007139F") => {
                if attempt == 1 {
                    crate::log::info("the previous window is still closing, waiting");
                }
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// The size of the app window on this screen.
#[derive(Debug, PartialEq)]
struct Fit {
    size: (f64, f64),
    min: (f64, f64),
    maximized: bool,
}

/// `room` is the screen without the taskbar, in the units pages use. On a small
/// or strongly scaled screen the window fills it; at the usual size its lower
/// edge would lie behind the taskbar.
fn fit(room: (f64, f64)) -> Fit {
    const SIZE: (f64, f64) = (1280.0, 800.0);
    const MIN: (f64, f64) = (1024.0, 700.0);
    // The title bar and the borders around the page.
    const FRAME: (f64, f64) = (16.0, 40.0);
    let free = (room.0 - FRAME.0, room.1 - FRAME.1);
    let within = |want: (f64, f64)| (want.0.min(free.0), want.1.min(free.1));
    Fit {
        size: within(SIZE),
        min: within(MIN),
        maximized: free.0 < SIZE.0 || free.1 < SIZE.1,
    }
}

fn fit_to_screen(app: &AppHandle) -> Fit {
    let room = app.primary_monitor().ok().flatten().map(|screen| {
        let area = screen
            .work_area()
            .size
            .to_logical::<f64>(screen.scale_factor());
        (area.width, area.height)
    });
    fit(room.unwrap_or((f64::INFINITY, f64::INFINITY)))
}

fn build(
    app: &AppHandle,
    data_dir: &Path,
    setup_unfinished: bool,
) -> tauri::Result<tauri::WebviewWindow> {
    let profile = app.state::<Profile>();
    let fit = fit_to_screen(app);
    let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("CodeWorks ERP")
        .inner_size(fit.size.0, fit.size.1)
        .min_inner_size(fit.min.0, fit.min.1)
        .maximized(fit.maximized)
        .center()
        .additional_browser_args(&profile.browser_args)
        .on_navigation(is_own_page)
        .on_new_window(|_, _| NewWindowResponse::Deny);
    if let Some(folder) = &profile.folder {
        window = window.data_directory(folder.clone());
    }
    // The screens keep their language in the browser profile. A new profile
    // (first start after moving from 0.1.0) takes the one saved next to the data.
    if let Some(locale) = erp_core::ui_locale::read(data_dir) {
        window = window.initialization_script(format!(
            "try {{ if (!localStorage.getItem('erp.locale')) localStorage.setItem('erp.locale', '{locale}') }} catch {{}}"
        ));
    }
    // The first-run setup goes on where version 0.1.0 left it.
    if setup_unfinished {
        window = window.initialization_script(
            "try { if (!localStorage.getItem('erp.setup.moved')) { localStorage.setItem('erp.setup.moved', '1'); localStorage.setItem('erp.setup.pending', '1') } } catch {}",
        );
    }
    // WebKit's own menu offers to reload the page. `harden` is the Windows way.
    if cfg!(all(target_os = "macos", not(debug_assertions))) {
        window = window.initialization_script(
            "addEventListener('contextmenu', (event) => event.preventDefault())",
        );
    }
    window.build()
}

/// Quit in the menu, Cmd+Q, Quit in the Dock and logging out end a Mac app
/// without closing its window, so nobody would ask about unsaved changes. Close
/// the window instead: that asks, and the app ends with its last window.
#[cfg(target_os = "macos")]
pub fn ask_before_quitting(app: &AppHandle) {
    use objc2::ffi::class_addMethod;
    use objc2::runtime::{AnyObject, Imp, Sel};
    use objc2::{sel, MainThreadMarker};
    use objc2_app_kit::NSApplication;
    use std::sync::OnceLock;

    static APP: OnceLock<AppHandle> = OnceLock::new();
    const CANCEL: usize = 0;
    const NOW: usize = 1;

    extern "C-unwind" fn should_terminate(_: &AnyObject, _: Sel, _: &AnyObject) -> usize {
        match APP.get().and_then(|app| app.get_webview_window("main")) {
            Some(window) if window.close().is_ok() => CANCEL,
            _ => NOW,
        }
    }

    let _ = APP.set(app.clone());
    let _ = app.run_on_main_thread(|| {
        let Some(main) = MainThreadMarker::new() else {
            return;
        };
        let Some(delegate) = NSApplication::sharedApplication(main).delegate() else {
            return;
        };
        let delegate: &AnyObject = (*delegate).as_ref();
        // SAFETY: the function has the signature of `applicationShouldTerminate:`,
        // which "Q@:@" describes. Nothing is replaced if the class has its own.
        unsafe {
            let method = std::mem::transmute::<
                extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> usize,
                Imp,
            >(should_terminate);
            class_addMethod(
                std::ptr::from_ref(delegate.class()).cast_mut(),
                sel!(applicationShouldTerminate:),
                method,
                c"Q@:@".as_ptr(),
            );
        }
    });
}

/// Tauri keeps a hidden window that carries its events. Programs that ask every
/// window of the app to close (`taskkill`, some installers) also reach that one,
/// and without it the app can neither close nor end. So it ignores the request;
/// the app window still gets its own.
fn keep_helper_window(app: &AppHandle) {
    #[cfg(windows)]
    {
        use windows::core::w;
        use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
        use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
        use windows::Win32::UI::WindowsAndMessaging::{
            FindWindowExW, GetWindowThreadProcessId, WM_CLOSE,
        };

        unsafe extern "system" fn ignore_close(
            window: HWND,
            message: u32,
            wparam: WPARAM,
            lparam: LPARAM,
            _id: usize,
            _data: usize,
        ) -> LRESULT {
            if message == WM_CLOSE {
                return LRESULT(0);
            }
            unsafe { DefSubclassProc(window, message, wparam, lparam) }
        }

        // Only the thread that owns a window may do this.
        let _ = app.run_on_main_thread(|| unsafe {
            let mut last = None;
            while let Ok(window) = FindWindowExW(None, last, w!("Tao Thread Event Target"), None) {
                let mut process = 0;
                GetWindowThreadProcessId(window, Some(&mut process));
                if process == std::process::id() {
                    let _ = SetWindowSubclass(window, Some(ignore_close), 1, 0);
                }
                last = Some(window);
            }
        });
    }
    #[cfg(not(windows))]
    let _ = app;
}

/// No browser menu and no browser shortcuts (reload, print page) in the
/// released app: it is not a web page to the people using it.
fn harden(window: &tauri::WebviewWindow) {
    #[cfg(all(windows, not(debug_assertions)))]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
        use windows::core::Interface;
        let _ = window.with_webview(|webview| unsafe {
            if let Ok(settings) = webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.Settings())
            {
                let _ = settings.SetAreDefaultContextMenusEnabled(false);
                if let Ok(settings) = settings.cast::<ICoreWebView2Settings3>() {
                    let _ = settings.SetAreBrowserAcceleratorKeysEnabled(false);
                }
            }
        });
    }
    #[cfg(not(all(windows, not(debug_assertions))))]
    let _ = window;
}

/// Tell the person why the app cannot start. There may be no window yet, so
/// this is a plain message box of the system.
pub fn show_start_error(message: &str) {
    message_box("CodeWorks ERP could not start", message, false);
}

/// A yes or no question before there is a window. Closing it means no.
pub fn ask_at_start(question: &str) -> bool {
    message_box("CodeWorks ERP", question, true)
}

fn message_box(title: &str, message: &str, ask: bool) -> bool {
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, IDYES, MB_ICONERROR, MB_ICONWARNING, MB_OK, MB_YESNO,
        };
        let style = if ask {
            MB_YESNO | MB_ICONWARNING
        } else {
            MB_OK | MB_ICONERROR
        };
        let title = HSTRING::from(title);
        let text = HSTRING::from(message);
        // SAFETY: both strings outlive the call, which blocks until closed.
        unsafe { MessageBoxW(None, &text, &title, style) == IDYES }
    }
    #[cfg(target_os = "macos")]
    {
        use objc2_core_foundation::{CFString, CFUserNotification};
        /// `kCFUserNotificationStopAlertLevel` and `...CautionAlertLevel`.
        const STOP: usize = 0;
        const CAUTION: usize = 2;
        /// `kCFUserNotificationDefaultResponse`: the first button.
        const FIRST: usize = 0;
        let (level, first, second) = if ask {
            (CAUTION, "Yes", Some(CFString::from_str("No")))
        } else {
            (STOP, "OK", None)
        };
        let mut answer = usize::MAX;
        // SAFETY: works without a running event loop and from any thread, and
        // blocks until closed. `answer` outlives the call.
        let shown = unsafe {
            CFUserNotification::display_alert(
                0.0,
                level,
                None,
                None,
                None,
                Some(&CFString::from_str(title)),
                Some(&CFString::from_str(message)),
                Some(&CFString::from_str(first)),
                second.as_deref(),
                None,
                &mut answer,
            )
        };
        // The low two bits name the button.
        ask && shown == 0 && answer & 3 == FIRST
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = ask;
        eprintln!("{title}: {message}");
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_apps_own_pages_open() {
        let own = |url: &str| is_own_page(&Url::parse(url).expect("url"));
        for url in [
            "tauri://localhost/",
            "http://tauri.localhost/",
            "about:srcdoc",
        ] {
            assert!(own(url), "{url}");
        }
        for url in ["https://example.com/", "file:///etc/hosts", "about:blank"] {
            assert!(!own(url), "{url}");
        }
    }

    #[test]
    fn the_window_never_lies_behind_the_taskbar() {
        let usual = Fit {
            size: (1280.0, 800.0),
            min: (1024.0, 700.0),
            maximized: false,
        };
        assert_eq!(fit((1920.0, 1040.0)), usual);
        assert_eq!(fit((f64::INFINITY, f64::INFINITY)), usual);
        // A 1366x768 laptop, and Full HD at 150 and 175 percent.
        for room in [(1366.0, 728.0), (1280.0, 680.0), (1097.0, 577.0)] {
            let small = fit(room);
            assert!(small.maximized, "{room:?}");
            for inner in [small.size, small.min] {
                assert!(inner.0 < room.0 && inner.1 < room.1, "{room:?}: {small:?}");
            }
        }
    }
}
