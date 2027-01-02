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
    genre: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreVersion {
    id: String,
    display_version: Option<String>,
    release_date: Option<String>,
    release_date_estimated: Option<bool>,
    minimum_os: Option<String>,
    latest: bool,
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
    versions: Option<Vec<StoreVersion>>,
    version: Option<StoreVersion>,
    minimum_os: Option<String>,
    bundle_id: Option<String>,
    actual_version: Option<String>,
    icon_url: Option<String>,
}

impl StoreResponse {
    fn signed_out() -> Self {
        Self { bridge:true, status:"signed_out".into(), email:None, country:None, error_code:None,
            apps:None, page:None, total:None, count:None, versions:None, version:None, minimum_os:None, bundle_id:None, actual_version:None, icon_url:None }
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
pub async fn appstore_download(app: AppHandle, state: State<'_, AppStoreBridgeState>, id: String, path: String, version_id: Option<String>) -> Result<StoreResponse, AppError> {
    if version_id.as_ref().is_some_and(|v| !valid_version_id(v)) { return Err(AppError::Misc("Invalid version ID".into())); }
    let target = std::path::Path::new(&path);
    if id.parse::<u64>().ok().filter(|n| *n > 0).is_none() || !target.is_absolute() ||
        !target.extension().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("ipa")) {
        return Err(AppError::Misc("Invalid download destination".into()));
    }
    let epoch = state.0.epoch.load(Ordering::SeqCst);
    call(app, state.0.clone(), epoch, json!({"action":"download","id":id,"path":path,"versionId":version_id.unwrap_or_default()}), false).await
}

fn valid_version_id(id: &str) -> bool {
    id.parse::<u64>().ok().is_some_and(|n| n > 0 && n.to_string() == id)
}

// Public metadata is independent of the authenticated helper and cannot block version checks.
// It sends only a bounded set of public App Store IDs and the storefront code.
#[tauri::command]
pub async fn appstore_catalog_artwork(ids: Vec<String>, country: String) -> Result<std::collections::HashMap<String,String>, AppError> {
    use std::collections::{HashMap, HashSet};
    if ids.is_empty() || ids.len()>100 || ids.iter().any(|id|!valid_version_id(id)) ||
        country.len()!=2 || !country.bytes().all(|b|b.is_ascii_alphabetic()) {
        return Err(AppError::Misc("Invalid catalog lookup".into()));
    }
    let allowed: HashSet<_> = ids.iter().cloned().collect();
    let mut url = reqwest::Url::parse("https://itunes.apple.com/lookup")
        .map_err(|_| AppError::Misc("Catalog unavailable".into()))?;
    url.query_pairs_mut().append_pair("id",&ids.join(",")).append_pair("country",&country.to_ascii_lowercase()).append_pair("entity","software");
    let unavailable = || AppError::Misc("Catalog unavailable".into());
    let client = reqwest::Client::builder().timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none()).build().map_err(|_|unavailable())?;
    let mut response = client.get(url).send().await.map_err(|_|unavailable())?;
    if !response.status().is_success() { return Err(unavailable()); }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_|unavailable())? {
        if body.len()+chunk.len()>4*1024*1024 { return Err(unavailable()); }
        body.extend_from_slice(&chunk);
    }
    let parsed: Value = serde_json::from_slice(&body).map_err(|_|unavailable())?;
    let mut result = HashMap::new();
    if let Some(items)=parsed.get("results").and_then(Value::as_array) {
        for item in items {
            let Some(id)=item.get("trackId").and_then(Value::as_u64).map(|id|id.to_string()) else {continue};
            if !allowed.contains(&id) {continue}
            let Some(raw)=item.get("artworkUrl100").and_then(Value::as_str) else {continue};
            let Ok(icon)=reqwest::Url::parse(raw) else {continue};
            if icon.scheme()=="https" && icon.username().is_empty() && icon.password().is_none() && icon.port().is_none()
                && icon.host_str().is_some_and(|host|host.ends_with(".mzstatic.com")) {
                result.insert(id,raw.to_owned());
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn appstore_versions(app: AppHandle, state: State<'_, AppStoreBridgeState>, id: String) -> Result<StoreResponse, AppError> {
    if !valid_version_id(&id) { return Err(AppError::Misc("Invalid app ID".into())); }
    let epoch = state.0.epoch.load(Ordering::SeqCst);
    call(app, state.0.clone(), epoch, json!({"action":"versions","id":id}), false).await
}

#[tauri::command]
pub async fn appstore_version_metadata(app: AppHandle, state: State<'_, AppStoreBridgeState>, id: String, version_id: String) -> Result<StoreResponse, AppError> {
    if !valid_version_id(&id) || !valid_version_id(&version_id) { return Err(AppError::Misc("Invalid version ID".into())); }
    let epoch = state.0.epoch.load(Ordering::SeqCst);
    call(app, state.0.clone(), epoch, json!({"action":"version_metadata","id":id,"versionId":version_id}), false).await
}

// Compare numeric iOS/app marketing versions; unknown formats are not guessed.
fn numeric_version(value: &str) -> Option<Vec<u64>> {
    if value.is_empty() || value.len()>64 { return None; }
    let mut parts: Vec<u64> = value.split('.').map(|p| p.parse::<u64>().ok()).collect::<Option<_>>()?;
    while parts.last()==Some(&0) && parts.len()>1 { parts.pop(); }
    Some(parts)
}

#[tauri::command]
pub async fn appstore_install_version(
    app: AppHandle, state: State<'_, AppStoreBridgeState>,
    device_state: State<'_, crate::device::DeviceInfoMutex>,
    id: String, version_id: String, expected_udid: String, rollback: bool,
) -> Result<(), AppError> {
    use idevice::{IdeviceService, afc::{AfcClient, opcode::AfcFopenMode}, installation_proxy::InstallationProxyClient};
    use tokio::io::AsyncReadExt;
    let err = |s: &str| AppError::Misc(s.into());
    if !valid_version_id(&id) || !valid_version_id(&version_id) { return Err(err("invalid_input")); }
    let selected = || {
        device_state.lock().ok().and_then(|d| d.as_ref().map(|d|d.info.clone()))
            .filter(|d| d.udid==expected_udid && d.connection_type=="USB")
            .ok_or_else(||err("install_connect_usb"))
    };
    let device=selected()?;
    let epoch=state.0.epoch.load(Ordering::SeqCst);
    let root=app.path().app_local_data_dir().map_err(|_|err("destination_unavailable"))?.join("PendingAppInstall");
    tokio::fs::create_dir_all(&root).await.map_err(|_|err("destination_unavailable"))?;
    if std::fs::symlink_metadata(&root).map_or(true,|m|!m.is_dir()||m.file_type().is_symlink()) {return Err(err("destination_unavailable"));}
    let job=uuid::Uuid::new_v4().to_string();
    let folder=root.join(&job);
    tokio::fs::create_dir(&folder).await.map_err(|_|err("destination_unavailable"))?;
    let path=folder.join("app.ipa");
    let result=async {
        let reply=call(app.clone(),state.0.clone(),epoch,json!({"action":"download","id":id,"versionId":version_id,"path":path}),false).await?;
        if reply.status!="ok" {return Err(err("install_download_failed"));}
        let bundle=reply.bundle_id.as_deref().filter(|v|!v.is_empty()&&v.len()<=255).ok_or_else(||err("install_metadata_missing"))?;
        let version=reply.actual_version.as_deref().ok_or_else(||err("install_metadata_missing"))?;
        let minimum=reply.minimum_os.as_deref().and_then(numeric_version).ok_or_else(||err("install_metadata_missing"))?;
        let os=numeric_version(&device.version).ok_or_else(||err("install_metadata_missing"))?;
        if os<minimum {return Err(err("install_incompatible"));}
        if state.0.epoch.load(Ordering::SeqCst)!=epoch {return Err(err("session_expired"));}
        let current=selected()?;
        let provider=crate::device::get_provider(&current).await.map_err(|_|err("install_connect_usb"))?;
        let mut proxy=InstallationProxyClient::connect(&provider).await.map_err(|_|err("install_connect_usb"))?;
        let installed=proxy.get_apps(Some("User"),None).await.map_err(|_|err("install_device_check_failed"))?;
        let existing=installed.get(bundle);
        if rollback && existing.is_none(){return Err(err("install_not_installed"));}
        if let Some(info)=existing {
            let from=info.as_dictionary().and_then(|d|d.get("CFBundleShortVersionString")).and_then(|v|v.as_string()).and_then(numeric_version).ok_or_else(||err("install_metadata_missing"))?;
            let to=numeric_version(version).ok_or_else(||err("install_metadata_missing"))?;
            if rollback && to>=from {return Err(err("install_not_older"));}
            if !rollback && to<from {return Err(err("install_use_rollback"));}
        }
        let mut afc=AfcClient::connect(&provider).await.map_err(|_|err("install_connect_usb"))?;
        if afc.list_dir("PublicStaging").await.is_err(){afc.mk_dir("PublicStaging").await.map_err(|_|err("install_transfer_failed"))?;}
        let remote=format!("PublicStaging/iosbox-{job}.ipa");
        let transfer=async {
            let mut input=tokio::fs::File::open(&path).await.map_err(|_|err("install_transfer_failed"))?;
            let mut output=afc.open(remote.clone(),AfcFopenMode::WrOnly).await.map_err(|_|err("install_transfer_failed"))?;
            let mut buf=vec![0u8;256*1024];
            loop {
                let read=input.read(&mut buf).await.map_err(|_|err("install_transfer_failed"))?;
                if read==0 {break;}
                output.write_entire(&buf[..read]).await.map_err(|_|err("install_transfer_failed"))?;
            }
            output.close().await.map_err(|_|err("install_transfer_failed"))
        }.await;
        let installed_result=async {
            transfer?;
            selected()?;
            if state.0.epoch.load(Ordering::SeqCst)!=epoch {return Err(err("session_expired"));}
            // Never uninstall an existing app or bypass iOS signature/license checks.
            let mut options=plist::Dictionary::new();
            options.insert("PackageType".into(),plist::Value::String("Customer".into()));
            let options=Some(plist::Value::Dictionary(options));
            let res=if existing.is_some(){proxy.upgrade(remote.clone(),options).await}else{proxy.install(remote.clone(),options).await};
            res.map_err(|_|err("install_rejected"))?;
            let actual=proxy.get_apps(Some("User"),None).await.map_err(|_|err("install_verification_failed"))?;
            if actual.get(bundle).and_then(|v|v.as_dictionary()).and_then(|d|d.get("CFBundleShortVersionString")).and_then(|v|v.as_string())!=Some(version) {
                return Err(err("install_verification_failed"));
            }
            Ok(())
        }.await;
        let _=afc.remove(remote).await;
        installed_result
    }.await;
    let _=tokio::fs::remove_dir_all(&folder).await;
    result
}
#[cfg(test)]
mod version_tests {
    use super::*;
    #[test] fn compares_dotted_versions() {
        assert!(numeric_version("16.7.16")>numeric_version("15.0"));
        assert_eq!(numeric_version("17.0"),numeric_version("17"));
        assert!(numeric_version("17-beta").is_none());
    }
}
