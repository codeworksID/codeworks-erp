//! Barcode scanners plugged into this computer (`pos:scannerStatus`).
//!
//! Mirrors `src/main/pos/scanner.ts`: a till scanner works as a keyboard, so
//! the keyboard driver's own list of present devices is read, and product
//! names are looked up once per device on a background thread.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use regex::Regex;
use serde_json::{json, Value};

const LIST_KEY: &str = r"HKLM\SYSTEM\CurrentControlSet\Services\kbdhid\Enum";

/// USB vendor numbers of barcode scanner makers, with the brand people know.
const SCANNER_MAKERS: [(&str, &str); 7] = [
    ("0536", "Honeywell"),
    ("05E0", "Zebra"),
    ("05F9", "Datalogic"),
    ("065A", "Opticon"),
    ("076D", "Denso"),
    ("0C2E", "Honeywell"),
    ("1EAB", "Newland"),
];

fn regex(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("fixed pattern"))
}

/// Read `id -> connection` out of `reg query` text, each device once.
fn parse_keyboard_list(text: &str) -> BTreeMap<String, &'static str> {
    static USB: OnceLock<Regex> = OnceLock::new();
    static BLUETOOTH: OnceLock<Regex> = OnceLock::new();
    let usb = regex(&USB, r"(?i)HID\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})");
    let bluetooth = regex(
        &BLUETOOTH,
        r"(?i)_VID&[0-9A-F]{4}([0-9A-F]{4})_PID&([0-9A-F]{4})",
    );
    let mut found = BTreeMap::new();
    for line in text.lines() {
        let (hit, connection) = match (usb.captures(line), bluetooth.captures(line)) {
            (Some(hit), _) => (hit, "usb"),
            (None, Some(hit)) => (hit, "bluetooth"),
            (None, None) => continue,
        };
        let id = format!("{}:{}", &hit[1], &hit[2]).to_uppercase();
        found.entry(id).or_insert(connection);
    }
    found
}

/// Add the name and the guess. A maker's name stands in for a missing one.
fn describe(id: &str, connection: &str, product_name: Option<&str>) -> Value {
    static SCANNER_NAME: OnceLock<Regex> = OnceLock::new();
    let maker = SCANNER_MAKERS
        .iter()
        .find(|(vendor, _)| *vendor == &id[..4])
        .map(|(_, brand)| *brand);
    let named = product_name
        .is_some_and(|name| regex(&SCANNER_NAME, r"(?i)bar\s?code|scanner").is_match(name));
    json!({
        "id": id,
        "connection": connection,
        "name": product_name.or(maker),
        "likelyScanner": maker.is_some() || named,
    })
}

/// Output of a Windows system tool; `None` when it fails.
fn run(file: &str, args: &[&str]) -> Option<String> {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let mut command = Command::new(PathBuf::from(root).join("System32").join(file));
    command.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command.output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Product names by device id; `None` while looking, or when there is none.
fn names() -> &'static Mutex<HashMap<String, Option<String>>> {
    static NAMES: OnceLock<Mutex<HashMap<String, Option<String>>>> = OnceLock::new();
    NAMES.get_or_init(Mutex::default)
}

/// The known name, starting the lookup the first time a device is seen.
fn product_name(id: &str) -> Option<String> {
    let mut known = names().lock().ok()?;
    if let Some(name) = known.get(id) {
        return name.clone();
    }
    known.insert(id.to_string(), None);
    let id = id.to_string();
    std::thread::spawn(move || {
        // `id` is eight hex digits and a colon, safe to embed.
        let script = format!(
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8;\
             Get-PnpDevice -PresentOnly -InstanceId 'USB\\VID_{}&PID_{}\\*' | Select-Object -First 1 | \
             Get-PnpDeviceProperty -KeyName 'DEVPKEY_Device_BusReportedDeviceDesc' | ForEach-Object Data",
            &id[..4],
            &id[5..]
        );
        let output = run(
            r"WindowsPowerShell\v1.0\powershell.exe",
            &["-NoProfile", "-NonInteractive", "-Command", &script],
        );
        let name: String = output
            .unwrap_or_default()
            .trim()
            .chars()
            .take(100)
            .collect();
        if let (false, Ok(mut known)) = (name.is_empty(), names().lock()) {
            known.insert(id, Some(name));
        }
    });
    None
}

pub(crate) fn status() -> Value {
    let list = if cfg!(windows) {
        run("reg.exe", &["query", LIST_KEY])
    } else {
        None
    };
    let Some(text) = list else {
        return json!({ "ok": true, "supported": false, "devices": [] });
    };
    let devices: Vec<Value> = parse_keyboard_list(&text)
        .iter()
        .map(|(id, connection)| {
            let name = (*connection == "usb").then(|| product_name(id)).flatten();
            describe(id, connection, name.as_deref())
        })
        .collect();
    json!({ "ok": true, "supported": true, "devices": devices })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_each_present_device_once() {
        let text = "\r\n    Count    REG_DWORD    0x4\r\n\
            \x20   0    REG_SZ    HID\\VID_3151&PID_4015&MI_01&Col03\\a&1&0&0002\r\n\
            \x20   1    REG_SZ    HID\\VID_3151&PID_4015&MI_00\\a&2&0&0000\r\n\
            \x20   2    REG_SZ    HID\\Vid_05e0&Pid_1200\\7&3&0&0000\r\n\
            \x20   3    REG_SZ    HID\\{00001124-0000-1000-8000-00805f9b34fb}_VID&000204e8_PID&7021\\8&4&0&0000\r\n";
        let found: Vec<_> = parse_keyboard_list(text).into_iter().collect();
        assert_eq!(
            found,
            [
                ("04E8:7021".to_string(), "bluetooth"),
                ("05E0:1200".to_string(), "usb"),
                ("3151:4015".to_string(), "usb"),
            ]
        );
    }

    #[test]
    fn guesses_a_scanner_from_the_maker_or_the_name() {
        assert_eq!(
            describe("05E0:1200", "usb", None),
            json!({ "id": "05E0:1200", "connection": "usb", "name": "Zebra", "likelyScanner": true })
        );
        assert_eq!(
            describe("1234:0001", "usb", Some("USB BarCode Reader"))["likelyScanner"],
            true
        );
        assert_eq!(
            describe("3151:4015", "usb", Some("MonsGeek Keyboard"))["likelyScanner"],
            false
        );
        assert_eq!(describe("3151:4015", "usb", None)["name"], Value::Null);
    }
}
