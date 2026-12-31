use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex, mpsc::{self, Receiver}},
    time::Duration,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, State};
use crate::error::AppError;

#[derive(Default)]
pub struct AppStoreBridgeState(Arc<Mutex<Option<Bridge>>>);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreApp {
    id: Option<String>,
    bundle_id: Option<String>,
    name: String,
    version: Option<String>,
    purchase_date: Option<String>,
    kind: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreResponse {
    bridge: bool,
    status: String,
    email: Option<String>,
    error_code: Option<String>,
    apps: Option<Vec<StoreApp>>,
    page: Option<u32>,
    total: Option<u32>,
    count: Option<u32>,
}

impl StoreResponse {
    fn signed_out() -> Self {
        Self { bridge:true, status:"signed_out".into(), email:None, error_code:None,
            apps:None, page:None, total:None, count:None }
    }
}

struct Bridge {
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
    fn start(app: &AppHandle) -> Result<Self, AppError> {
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
        Ok(Self { child, input, responses })
    }

    fn send(&mut self, req: Value) -> Result<StoreResponse, AppError> {
        serde_json::to_writer(&mut self.input, &req)
            .map_err(|_| AppError::Misc("Unable to send App Store request".into()))?;
        self.input.write_all(b"\n").and_then(|_| self.input.flush())
            .map_err(|_| AppError::Misc("Unable to send App Store request".into()))?;
        self.responses.recv_timeout(Duration::from_secs(300))
            .map_err(|_| AppError::Misc("App Store helper timed out or stopped".into()))
    }
}

async fn call(app: AppHandle, state: Arc<Mutex<Option<Bridge>>>, req: Value, start: bool) -> Result<StoreResponse, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock().map_err(|_| AppError::Misc("App Store session unavailable".into()))?;
        if guard.is_none() {
            if !start { return Ok(StoreResponse::signed_out()); }
            *guard = Some(Bridge::start(&app)?);
        }
        let result = guard.as_mut().ok_or(AppError::Misc("App Store session unavailable".into()))?.send(req);
        if result.is_err() { *guard = None; }
        result
    }).await.map_err(|_| AppError::Misc("App Store request interrupted".into()))?
}

#[tauri::command]
pub async fn appstore_status(app: AppHandle, state: State<'_, AppStoreBridgeState>) -> Result<StoreResponse, AppError> {
    call(app, state.0.clone(), json!({"action":"status"}), false).await
}

#[tauri::command]
pub async fn appstore_login(app: AppHandle, state: State<'_, AppStoreBridgeState>, email: String, password: String, code: String) -> Result<StoreResponse, AppError> {
    if email.trim().is_empty() || email.len() > 320 || password.is_empty() || password.len() > 1024 || code.len() > 10 {
        return Err(AppError::Misc("Invalid App Store credentials input".into()));
    }
    call(app, state.0.clone(), json!({"action":"login","email":email,"password":password,"code":code}), true).await
}

#[tauri::command]
pub async fn appstore_list(app: AppHandle, state: State<'_, AppStoreBridgeState>, page: u32) -> Result<StoreResponse, AppError> {
    if !(1..=200).contains(&page) { return Err(AppError::Misc("Invalid App Store page".into())); }
    call(app, state.0.clone(), json!({"action":"list","page":page}), false).await
}

#[tauri::command]
pub async fn appstore_logout(state: State<'_, AppStoreBridgeState>) -> Result<(), AppError> {
    let state = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = state.lock().map_err(|_| AppError::Misc("App Store session unavailable".into()))?;
        // Closing the child clears the in-memory credentials/cookies.
        *guard = None;
        Ok(())
    }).await.map_err(|_| AppError::Misc("App Store logout interrupted".into()))?
}
