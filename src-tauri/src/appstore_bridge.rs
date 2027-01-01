use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex, atomic::{AtomicU64, Ordering}, mpsc::{self, Receiver}},
    time::Duration,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, State};
use crate::error::AppError;

#[derive(Default)]
pub struct AppStoreBridgeState(Arc<BridgeState>);

#[derive(Default)]
struct BridgeState {
    session: Mutex<Option<Bridge>>,
    pending: Mutex<Option<(String, String)>>,
    epoch: AtomicU64,
}

impl AppStoreBridgeState {
    // Queue the second Apple authentication for the frontend's background status request.
    // Credentials are consumed once; never persisted by this bridge.
    pub fn queue_primary(&self, email: String, password: String) {
        if let Ok(mut pending) = self.0.pending.lock() {
            self.0.epoch.fetch_add(1, Ordering::SeqCst);
            *pending = Some((email, password));
        }
        self.discard_stale();
    }

    pub fn clear_primary(&self) {
        if let Ok(mut pending) = self.0.pending.lock() {
            self.0.epoch.fetch_add(1, Ordering::SeqCst);
            *pending = None;
        }
        self.discard_stale();
    }

    fn discard_stale(&self) {
        let state = self.0.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Ok(mut guard) = state.session.lock() {
                if guard.as_ref().is_some_and(|b| b.epoch != state.epoch.load(Ordering::SeqCst)) {
                    *guard = None;
                }
            }
        });
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreApp {
    id: Option<String>,
    bundle_id: Option<String>,
    name: String,
    version: Option<String>,
    purchase_date: Option<String>,
    kind: Option<String>,
    icon_url: Option<String>,
    artist: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreResponse {
    bridge: bool,
    status: String,
    email: Option<String>,
    country: Option<String>,
    error_code: Option<String>,
    apps: Option<Vec<StoreApp>>,
    page: Option<u32>,
    total: Option<u32>,
    count: Option<u32>,
}

impl StoreResponse {
    fn signed_out() -> Self {
        Self { bridge:true, status:"signed_out".into(), email:None, country:None, error_code:None,
            apps:None, page:None, total:None, count:None }
    }
}

struct Bridge {
    epoch: u64,
    child: Child,
    input: ChildStdin,
    responses: Receiver<StoreResponse>,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Bridge {
    fn start(app: &AppHandle, epoch: u64) -> Result<Self, AppError> {
        let path = app.path().resource_dir()
            .map_err(|_| AppError::Misc("App Store helper directory unavailable".into()))?
            .join("appstore").join("iosbox-appstore.exe");
        if !cfg!(target_os = "windows") || !path.is_file() {
            return Err(AppError::Misc("App Store helper unavailable in this build".into()));
        }
        let mut command = Command::new(path);
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command.spawn().map_err(|_| AppError::Misc("Unable to start App Store helper".into()))?;
        let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::Misc("App Store helper pipes unavailable".into()));
        };
        let (sender, responses) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(output).lines() {
                let Ok(line) = line else { break };
                // Ignore auxiliary output. Never forward raw helper output to logs.
                if let Ok(value) = serde_json::from_str::<StoreResponse>(&line) {
                    if value.bridge && sender.send(value).is_err() { break; }
                }
            }
        });
        Ok(Self { epoch, child, input, responses })
    }

    fn send(&mut self, req: Value) -> Result<StoreResponse, AppError> {
        serde_json::to_writer(&mut self.input, &req)
            .map_err(|_| AppError::Misc("Unable to send App Store request".into()))?;
        self.input.write_all(b"\n").and_then(|_| self.input.flush())
            .map_err(|_| AppError::Misc("Unable to send App Store request".into()))?;
        let timeout = if req.get("action").and_then(Value::as_str) == Some("download") { 1800 } else { 300 };
        self.responses.recv_timeout(Duration::from_secs(timeout))
            .map_err(|_| AppError::Misc("App Store helper timed out or stopped".into()))
    }
}

async fn call(app: AppHandle, state: Arc<BridgeState>, epoch: u64, mut req: Value, mut start: bool) -> Result<StoreResponse, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.session.lock().map_err(|_| AppError::Misc("App Store session unavailable".into()))?;
        if state.epoch.load(Ordering::SeqCst) != epoch { return Ok(StoreResponse::signed_out()); }
        if guard.as_ref().is_some_and(|b| b.epoch != epoch) { *guard = None; }
        if req.get("action").and_then(Value::as_str) == Some("status") {
            let mut pending = state.pending.lock().map_err(|_| AppError::Misc("App Store session unavailable".into()))?;
            if state.epoch.load(Ordering::SeqCst) != epoch { return Ok(StoreResponse::signed_out()); }
            if let Some((email, password)) = pending.take() {
                req = json!({"action":"login","email":email,"password":password});
                start = true;
            }
        }
        if guard.is_none() {
            if !start { return Ok(StoreResponse::signed_out()); }
            *guard = Some(Bridge::start(&app, epoch)?);
        }
        let result = guard.as_mut().ok_or(AppError::Misc("App Store session unavailable".into()))?.send(req);
        if state.epoch.load(Ordering::SeqCst) != epoch {
            *guard = None;
            return Ok(StoreResponse::signed_out());
        }
        if result.is_err() { *guard = None; }
        result
    }).await.map_err(|_| AppError::Misc("App Store request interrupted".into()))?
}

#[tauri::command]
pub async fn appstore_status(app: AppHandle, state: State<'_, AppStoreBridgeState>) -> Result<StoreResponse, AppError> {
    let epoch = state.0.epoch.load(Ordering::SeqCst);
    call(app, state.0.clone(), epoch, json!({"action":"status"}), false).await
}

#[tauri::command]
pub async fn appstore_login(app: AppHandle, state: State<'_, AppStoreBridgeState>, email: String, password: String, code: String) -> Result<StoreResponse, AppError> {
    let epoch = state.0.epoch.load(Ordering::SeqCst);
    if !code.is_empty() {
        if code.len()!=6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err(AppError::Misc("Invalid App Store verification code".into()));
        }
        return call(app, state.0.clone(), epoch, json!({"action":"verify","code":code}), false).await;
    }
    if email.trim().is_empty() || email.len() > 320 || password.is_empty() || password.len() > 1024 {
        return Err(AppError::Misc("Invalid App Store credentials input".into()));
    }
    call(app, state.0.clone(), epoch, json!({"action":"login","email":email,"password":password}), true).await
}

#[tauri::command]
pub async fn appstore_list(app: AppHandle, state: State<'_, AppStoreBridgeState>, page: u32) -> Result<StoreResponse, AppError> {
    if !(1..=200).contains(&page) { return Err(AppError::Misc("Invalid App Store page".into())); }
    let epoch = state.0.epoch.load(Ordering::SeqCst);
    call(app, state.0.clone(), epoch, json!({"action":"list","page":page}), false).await
}

#[tauri::command]
pub fn appstore_logout(state: State<'_, AppStoreBridgeState>) {
    state.clear_primary();
}

#[tauri::command]
pub async fn appstore_download(app: AppHandle, state: State<'_, AppStoreBridgeState>, id: String, path: String) -> Result<StoreResponse, AppError> {
    let target = std::path::Path::new(&path);
    if id.parse::<u64>().ok().filter(|n| *n > 0).is_none() || !target.is_absolute() ||
        !target.extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("ipa")) {
        return Err(AppError::Misc("Invalid download destination".into()));
    }
    let epoch = state.0.epoch.load(Ordering::SeqCst);
    call(app, state.0.clone(), epoch, json!({"action":"download","id":id,"path":path}), false).await
}
