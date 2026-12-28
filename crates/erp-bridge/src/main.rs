//! JSON-lines bridge around erp_core::Core.

use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use erp_core::error::CoreError;
use erp_core::host::{FileFilter, Host, HttpResponse, PdfFailure, PrintMethod, PrintOutcome};
use erp_core::mail::OutgoingMail;
use erp_core::rusqlite::params_from_iter;
use erp_core::rusqlite::types::{Value as SqlValue, ValueRef};
use erp_core::{ArgonParams, Core, CoreConfig, Sender};
use serde_json::{json, Map, Value};

const SEAL_PREFIX: &[u8] = b"TESTSEAL";

/// Answers the host gives the core, plus the restart counter the tests read.
struct BridgeState {
    folder: Option<PathBuf>,
    file: Option<PathBuf>,
    open_file: Option<PathBuf>,
    save_path: Option<PathBuf>,
    open_path_error: String,
    opened_paths: Vec<String>,
    save_dialogs: Vec<Value>,
    http_responses: HashMap<String, HttpResponse>,
    http_error: String,
    http_gets: Vec<String>,
    pdf_mode: String,
    sealing: bool,
    mail_error: String,
    mails: Vec<Value>,
    restarts: u64,
}

impl Default for BridgeState {
    fn default() -> Self {
        Self {
            folder: None,
            file: None,
            open_file: None,
            save_path: None,
            open_path_error: String::new(),
            opened_paths: Vec::new(),
            save_dialogs: Vec::new(),
            http_responses: HashMap::new(),
            http_error: String::new(),
            http_gets: Vec::new(),
            pdf_mode: "load".to_string(),
            sealing: true,
            mail_error: String::new(),
            mails: Vec::new(),
            restarts: 0,
        }
    }
}

/// Test-only host: dialog answers are set from the test process and sealing
/// is a reversible `TESTSEAL` prefix.
struct BridgeHost(Arc<Mutex<BridgeState>>);

impl BridgeHost {
    fn state(&self) -> Result<std::sync::MutexGuard<'_, BridgeState>, CoreError> {
        self.0
            .lock()
            .map_err(|_| CoreError::Invalid("bridge state is poisoned".to_string()))
    }
}

impl Host for BridgeHost {
    fn pick_folder(&mut self) -> Option<PathBuf> {
        self.state().ok().and_then(|state| state.folder.clone())
    }

    fn pick_backup_file(&mut self) -> Option<PathBuf> {
        self.state().ok().and_then(|state| state.file.clone())
    }

    fn request_restart(&mut self) {
        if let Ok(mut state) = self.state() {
            state.restarts = state.restarts.saturating_add(1);
        }
    }

    fn sealing_available(&self) -> bool {
        self.state().is_ok_and(|state| state.sealing)
    }

    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, CoreError> {
        let state = self.state()?;
        if !state.sealing {
            return Err(secure_storage_unavailable());
        }
        let mut sealed = Vec::with_capacity(SEAL_PREFIX.len() + plain.len());
        sealed.extend_from_slice(SEAL_PREFIX);
        sealed.extend_from_slice(plain);
        Ok(sealed)
    }

    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, CoreError> {
        let state = self.state()?;
        if !state.sealing {
            return Err(secure_storage_unavailable());
        }
        match sealed.strip_prefix(SEAL_PREFIX) {
            Some(plain) => Ok(plain.to_vec()),
            None => Err(secure_storage_unavailable()),
        }
    }

    fn pick_open_file(&mut self, _filters: &[FileFilter]) -> Option<PathBuf> {
        self.state().ok().and_then(|state| state.open_file.clone())
    }

    fn pick_save_path(&mut self, default_path: &str, filters: &[FileFilter]) -> Option<PathBuf> {
        let Ok(mut state) = self.state() else {
            return None;
        };
        let filters: Vec<Value> = filters
            .iter()
            .map(|filter| {
                json!({
                    "name": filter.name,
                    "extensions": filter.extensions,
                })
            })
            .collect();
        state.save_dialogs.push(json!({
            "defaultPath": default_path,
            "filters": filters,
        }));
        state.save_path.clone()
    }

    fn open_path(&mut self, path: &Path) -> String {
        let Ok(mut state) = self.state() else {
            return "Bridge state is poisoned".to_string();
        };
        state.opened_paths.push(path.to_string_lossy().into_owned());
        state.open_path_error.clone()
    }

    fn render_pdf(&mut self, _html: &str) -> Result<Vec<u8>, PdfFailure> {
        let Ok(state) = self.state() else {
            return Err(PdfFailure::Load("Bridge state is poisoned".to_string()));
        };
        match state.pdf_mode.as_str() {
            "ok" => Ok(b"%PDF-1.4 bridge".to_vec()),
            "printer" => Err(PdfFailure::Printer(
                "The print dialog is not available in the bridge".to_string(),
            )),
            "timeout" => Err(PdfFailure::Timeout),
            _ => Err(PdfFailure::Load(
                "No PDF renderer is available in the bridge".to_string(),
            )),
        }
    }

    fn print_html(
        &mut self,
        _html: &str,
        _title: Option<&str>,
        _method: PrintMethod,
    ) -> PrintOutcome {
        PrintOutcome {
            success: false,
            failure_reason: "Printing is not available in the bridge".to_string(),
            external: false,
        }
    }

    fn downloads_dir(&self) -> Option<PathBuf> {
        None
    }

    fn http_get(&mut self, url: &str) -> Result<HttpResponse, String> {
        let Ok(mut state) = self.state() else {
            return Err("bridge state is poisoned".to_string());
        };
        state.http_gets.push(url.to_string());
        if !state.http_error.is_empty() {
            return Err(state.http_error.clone());
        }
        match state.http_responses.get(url) {
            Some(response) => Ok(response.clone()),
            None => Err("not_configured".to_string()),
        }
    }

    fn send_mail(&mut self, mail: &OutgoingMail) -> Result<(), String> {
        let Ok(mut state) = self.state() else {
            return Err("bridge state is poisoned".to_string());
        };
        state.mails.push(mail.record());
        if state.mail_error.is_empty() {
            Ok(())
        } else {
            Err(state.mail_error.clone())
        }
    }
}

fn secure_storage_unavailable() -> CoreError {
    CoreError::Invalid("Secure storage is not available on this PC".to_string())
}

fn response(id: Value, ok: bool, result: Value, error: Option<&str>) -> Value {
    match error {
        Some(message) => json!({ "id": id, "ok": ok, "error": message }),
        None => json!({ "id": id, "ok": ok, "result": result }),
    }
}

fn require_str<'a>(request: &'a Value, field: &str) -> Result<&'a str, String> {
    request
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing or invalid field: {field}"))
}

fn argon_field(argon: &Value, field: &str) -> Result<u32, String> {
    let raw = argon
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("missing or invalid field: argon.{field}"))?;
    u32::try_from(raw).map_err(|_| format!("field out of range: argon.{field}"))
}

fn init_core(request: &Value, state: &Arc<Mutex<BridgeState>>) -> Result<Core, String> {
    match state.lock() {
        Ok(mut current) => *current = BridgeState::default(),
        Err(_) => return Err("bridge state is poisoned".to_string()),
    }

    let db_path = require_str(request, "dbPath")?.to_owned();
    let migrations_dir = PathBuf::from(require_str(request, "migrationsDir")?);
    let pepper = require_str(request, "pepper")?.to_owned();
    let argon_value = request
        .get("argon")
        .ok_or_else(|| "missing or invalid field: argon".to_string())?;
    let argon = ArgonParams {
        memory_cost: argon_field(argon_value, "memoryCost")?,
        time_cost: argon_field(argon_value, "timeCost")?,
        parallelism: argon_field(argon_value, "parallelism")?,
    };
    let data_dir = match request.get("dataDir") {
        None => None,
        Some(Value::String(dir)) => Some(PathBuf::from(dir)),
        Some(_) => return Err("missing or invalid field: dataDir".to_string()),
    };
    let backups = match &data_dir {
        Some(dir) => Some(dir.join("backups")),
        None => backups_dir(request)?,
    };

    let boot_data_dir = if db_path == ":memory:" {
        None
    } else {
        data_dir.as_ref()
    };
    if let Some(dir) = boot_data_dir {
        if let Err(error) =
            erp_core::boot::prepare(dir, std::path::Path::new(&db_path), &migrations_dir)
        {
            return Err(error.to_string());
        }
    }

    let mut core = Core::open(CoreConfig {
        db_path,
        migrations_dir,
        pepper,
        argon,
        app_version: "0.1.0".to_string(),
        system_language: "en-US".to_string(),
        backups_dir: backups,
        suppress_welcome: false,
    })
    .map_err(|error| error.to_string())?;

    if let Some(dir) = data_dir {
        core.attach_data_dir(dir)
            .map_err(|error| error.to_string())?;
    }
    core.set_host(Box::new(BridgeHost(state.clone())));
    Ok(core)
}

/// `init.backupsDir` is an optional directory path.
fn backups_dir(request: &Value) -> Result<Option<PathBuf>, String> {
    match request.get("backupsDir") {
        None => Ok(None),
        Some(Value::String(dir)) => Ok(Some(PathBuf::from(dir))),
        Some(_) => Err("missing or invalid field: backupsDir".to_string()),
    }
}

fn json_to_sql(value: &Value) -> Result<SqlValue, String> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::Bool(flag) => SqlValue::Integer(i64::from(*flag)),
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                SqlValue::Integer(integer)
            } else if let Some(unsigned) = number.as_u64() {
                let integer = i64::try_from(unsigned)
                    .map_err(|_| "integer parameter out of range".to_string())?;
                SqlValue::Integer(integer)
            } else {
                SqlValue::Real(
                    number
                        .as_f64()
                        .ok_or_else(|| "invalid number parameter".to_string())?,
                )
            }
        }
        Value::String(text) => SqlValue::Text(text.clone()),
        _ => return Err("unsupported parameter type".to_string()),
    })
}

fn parse_params(request: &Value) -> Result<Vec<SqlValue>, String> {
    match request.get("params") {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => items.iter().map(json_to_sql).collect(),
        Some(_) => Err("params must be an array".to_string()),
    }
}

fn to_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

fn value_ref_to_json(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(integer) => json!(integer),
        ValueRef::Real(real) => json!(real),
        ValueRef::Text(text) => Value::String(String::from_utf8_lossy(text).into_owned()),
        ValueRef::Blob(bytes) => Value::String(to_hex(bytes)),
    }
}

fn sql_op(core: &Core, request: &Value) -> Result<Value, String> {
    let query = require_str(request, "query")?;
    let params = parse_params(request)?;

    let mut statement = core
        .connection()
        .prepare(query)
        .map_err(|error| error.to_string())?;
    let columns: Vec<String> = statement
        .column_names()
        .iter()
        .map(|name| (*name).to_owned())
        .collect();
    let mut rows = statement
        .query(params_from_iter(params.iter()))
        .map_err(|error| error.to_string())?;

    let mut result = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let mut object = Map::new();
        for (index, column) in columns.iter().enumerate() {
            let value = row.get_ref(index).map_err(|error| error.to_string())?;
            object.insert(column.clone(), value_ref_to_json(value));
        }
        result.push(Value::Object(object));
    }
    Ok(Value::Array(result))
}

fn exec_op(core: &Core, request: &Value) -> Result<Value, String> {
    let query = require_str(request, "query")?;
    let params = parse_params(request)?;
    core.connection()
        .execute(query, params_from_iter(params.iter()))
        .map_err(|error| error.to_string())?;
    Ok(Value::Null)
}

fn set_now_op(core: &mut Core, request: &Value) -> Result<Value, String> {
    let now = match request.get("now") {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => Some(
            number
                .as_i64()
                .ok_or_else(|| "invalid field: now".to_string())?,
        ),
        Some(_) => return Err("invalid field: now".to_string()),
    };
    core.set_now(now);
    Ok(Value::Null)
}

fn invoke_op(core: &mut Core, request: &Value) -> Result<Value, String> {
    let sender = request
        .get("sender")
        .ok_or_else(|| "missing or invalid field: sender".to_string())?;
    let id = sender
        .get("id")
        .and_then(Value::as_u64)
        .ok_or_else(|| "missing or invalid field: sender.id".to_string())?;
    let trusted = sender
        .get("trusted")
        .and_then(Value::as_bool)
        .ok_or_else(|| "missing or invalid field: sender.trusted".to_string())?;
    let subframe = sender
        .get("subframe")
        .and_then(Value::as_bool)
        .ok_or_else(|| "missing or invalid field: sender.subframe".to_string())?;
    let channel = require_str(request, "channel")?;
    let payload = request.get("payload").cloned().unwrap_or(Value::Null);
    Ok(core.invoke(
        &Sender {
            id,
            trusted,
            subframe,
        },
        channel,
        payload,
    ))
}

fn seed_user_op(core: &mut Core, request: &Value) -> Result<Value, String> {
    let username = require_str(request, "username")?;
    let password = require_str(request, "password")?;
    let role = require_str(request, "role")?;
    core.seed_user(username, password, role)
        .map(|id| json!({ "id": id }))
        .map_err(|error| error.to_string())
}

fn set_dialog_op(request: &Value, state: &Arc<Mutex<BridgeState>>) -> Result<Value, String> {
    let folder = match request.get("folder") {
        Some(Value::Null) => None,
        Some(Value::String(path)) => Some(PathBuf::from(path)),
        _ => return Err("missing or invalid field: folder".to_string()),
    };
    let file = match request.get("file") {
        Some(Value::Null) => None,
        Some(Value::String(path)) => Some(PathBuf::from(path)),
        _ => return Err("missing or invalid field: file".to_string()),
    };
    let mut current = state
        .lock()
        .map_err(|_| "bridge state is poisoned".to_string())?;
    current.folder = folder;
    current.file = file;
    Ok(Value::Null)
}

fn set_mail_op(request: &Value, state: &Arc<Mutex<BridgeState>>) -> Result<Value, String> {
    let error = request
        .get("error")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing or invalid field: error".to_string())?;
    let mut current = state
        .lock()
        .map_err(|_| "bridge state is poisoned".to_string())?;
    current.mail_error = error.to_string();
    current.mails.clear();
    Ok(Value::Null)
}

fn mail_calls_op(state: &Arc<Mutex<BridgeState>>) -> Result<Value, String> {
    let current = state
        .lock()
        .map_err(|_| "bridge state is poisoned".to_string())?;
    Ok(json!({ "mails": current.mails.clone() }))
}

fn set_sealing_op(request: &Value, state: &Arc<Mutex<BridgeState>>) -> Result<Value, String> {
    let available = request
        .get("available")
        .and_then(Value::as_bool)
        .ok_or_else(|| "missing or invalid field: available".to_string())?;
    let mut current = state
        .lock()
        .map_err(|_| "bridge state is poisoned".to_string())?;
    current.sealing = available;
    Ok(Value::Null)
}

fn restart_requests_op(state: &Arc<Mutex<BridgeState>>) -> Result<Value, String> {
    let current = state
        .lock()
        .map_err(|_| "bridge state is poisoned".to_string())?;
    Ok(json!(current.restarts))
}

fn set_host_op(request: &Value, state: &Arc<Mutex<BridgeState>>) -> Result<Value, String> {
    let open_file = match request.get("openFile") {
        None | Some(Value::Null) => None,
        Some(Value::String(path)) => Some(PathBuf::from(path)),
        Some(_) => return Err("missing or invalid field: openFile".to_string()),
    };
    let save_path = match request.get("savePath") {
        None | Some(Value::Null) => None,
        Some(Value::String(path)) => Some(PathBuf::from(path)),
        Some(_) => return Err("missing or invalid field: savePath".to_string()),
    };
    let open_path_error = match request.get("openPathError") {
        None => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(_) => return Err("missing or invalid field: openPathError".to_string()),
    };
    let http_responses = match request.get("httpResponses") {
        None => HashMap::new(),
        Some(Value::Object(answers)) => {
            let mut parsed = HashMap::with_capacity(answers.len());
            for (url, answer) in answers {
                let Value::Object(answer) = answer else {
                    return Err("missing or invalid field: httpResponses".to_string());
                };
                let status = answer
                    .get("status")
                    .and_then(Value::as_u64)
                    .filter(|status| *status <= u16::MAX as u64)
                    .ok_or_else(|| "missing or invalid field: httpResponses".to_string())?;
                let body = answer
                    .get("body")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing or invalid field: httpResponses".to_string())?;
                parsed.insert(
                    url.clone(),
                    HttpResponse {
                        status: status as u16,
                        body: body.to_string(),
                    },
                );
            }
            parsed
        }
        Some(_) => return Err("missing or invalid field: httpResponses".to_string()),
    };
    let http_error = match request.get("httpError") {
        None => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(_) => return Err("missing or invalid field: httpError".to_string()),
    };
    let pdf_mode = match request.get("pdf") {
        None => "load".to_string(),
        Some(Value::String(mode))
            if ["load", "printer", "timeout", "ok"].contains(&mode.as_str()) =>
        {
            mode.clone()
        }
        Some(_) => return Err("missing or invalid field: pdf".to_string()),
    };
    let mut current = state
        .lock()
        .map_err(|_| "bridge state is poisoned".to_string())?;
    current.open_file = open_file;
    current.save_path = save_path;
    current.open_path_error = open_path_error;
    current.http_responses = http_responses;
    current.http_error = http_error;
    current.pdf_mode = pdf_mode;
    current.opened_paths.clear();
    current.save_dialogs.clear();
    current.http_gets.clear();
    Ok(Value::Null)
}

fn host_calls_op(state: &Arc<Mutex<BridgeState>>) -> Result<Value, String> {
    let current = state
        .lock()
        .map_err(|_| "bridge state is poisoned".to_string())?;
    Ok(json!({
        "openedPaths": current.opened_paths.clone(),
        "saveDialogs": current.save_dialogs.clone(),
        "httpGets": current.http_gets.clone(),
    }))
}

fn with_core<T>(
    core: &Option<Core>,
    operation: impl FnOnce(&Core) -> Result<T, String>,
) -> Result<T, String> {
    match core {
        Some(core) => operation(core),
        None => Err("not initialized".to_string()),
    }
}

fn handle(
    request: Value,
    core: &mut Option<Core>,
    state: &Arc<Mutex<BridgeState>>,
) -> (Value, bool) {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let op = request.get("op").and_then(Value::as_str).unwrap_or("");

    if op == "shutdown" {
        return (response(id, true, Value::Null, None), true);
    }

    let outcome = match op {
        "init" => init_core(&request, state).map(|opened| {
            *core = Some(opened);
            Value::Null
        }),
        "sql" => with_core(core, |core| sql_op(core, &request)),
        "exec" => with_core(core, |core| exec_op(core, &request)),
        "setNow" => match core {
            Some(core) => set_now_op(core, &request),
            None => Err("not initialized".to_string()),
        },
        "resetSessions" => match core {
            Some(core) => {
                core.reset_sessions();
                Ok(Value::Null)
            }
            None => Err("not initialized".to_string()),
        },
        "invoke" => match core {
            Some(core) => invoke_op(core, &request),
            None => Err("not initialized".to_string()),
        },
        "seedUser" => match core {
            Some(core) => seed_user_op(core, &request),
            None => Err("not initialized".to_string()),
        },
        "setDialog" => match core {
            Some(_) => set_dialog_op(&request, state),
            None => Err("not initialized".to_string()),
        },
        "setHost" => match core {
            Some(_) => set_host_op(&request, state),
            None => Err("not initialized".to_string()),
        },
        "hostCalls" => match core {
            Some(_) => host_calls_op(state),
            None => Err("not initialized".to_string()),
        },
        "setMail" => match core {
            Some(_) => set_mail_op(&request, state),
            None => Err("not initialized".to_string()),
        },
        "mailCalls" => match core {
            Some(_) => mail_calls_op(state),
            None => Err("not initialized".to_string()),
        },
        "setSealing" => match core {
            Some(_) => set_sealing_op(&request, state),
            None => Err("not initialized".to_string()),
        },
        "restartRequests" => match core {
            Some(_) => restart_requests_op(state),
            None => Err("not initialized".to_string()),
        },
        "runScheduledBackup" => match core {
            Some(core) => core
                .run_scheduled_backup()
                .map(|path| json!({ "path": path }))
                .map_err(|error| error.to_string()),
            None => Err("not initialized".to_string()),
        },
        "catchUpDue" => with_core(core, |core| Ok(json!(core.catch_up_due()))),
        _ => Err(format!("unknown op: {op}")),
    };

    match outcome {
        Ok(result) => (response(id, true, result, None), false),
        Err(message) => (response(id, false, Value::Null, Some(&message)), false),
    }
}

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut core: Option<Core> = None;
    let state = Arc::new(Mutex::new(BridgeState::default()));

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let (reply, shutdown) = match serde_json::from_str::<Value>(trimmed) {
            Ok(request) => handle(request, &mut core, &state),
            Err(_) => (
                response(Value::Null, false, Value::Null, Some("invalid json")),
                false,
            ),
        };
        let _ = writeln!(stdout, "{reply}");
        let _ = stdout.flush();
        if shutdown {
            return;
        }
    }
}
