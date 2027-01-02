//! Device-level backups using the current Apple backup encryption setting. No automatic encryption changes or device restores.
use std::{future::Future, io::{Read, Write}, path::{Path, PathBuf, Component}, pin::Pin, sync::{Arc, Mutex}, time::Duration};
use idevice::{IdeviceService, IdeviceError, lockdown::LockdownClient,
    provider::IdeviceProvider, afc::{AfcClient, opcode::{AfcFopenMode, AfcLockOp}}, notification_proxy::NotificationProxyClient,
    installation_proxy::InstallationProxyClient,
    services::mobilebackup2::{BackupDelegate, BackupProgress, DirEntryInfo, FsBackupDelegate, MobileBackup2Client}};
use serde::{Deserialize, Serialize};
use futures::FutureExt;
use std::panic::AssertUnwindSafe;
use tauri::{AppHandle, Manager, State};
use tokio_util::sync::CancellationToken;
use crate::{device::{DeviceInfoMutex, get_provider}, error::AppError};

fn err(s: &str) -> AppError { AppError::Misc(s.into()) }
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus { percent: Option<f64>, bytes: u64, phase: String }
#[derive(Default)]
pub struct BackupState {
    active: Mutex<Option<CancellationToken>>,
    progress: Arc<Mutex<BackupStatus>>,
}
impl BackupState {
    pub(crate) fn begin(&self) -> Result<CancellationToken,AppError> {
        let token=CancellationToken::new();
        let mut active=self.active.lock().map_err(|_|err("backup_busy"))?;
        if active.is_some(){return Err(err("backup_busy"));}
        *active=Some(token.clone());
        if let Ok(mut p)=self.progress.lock(){*p=BackupStatus{phase:"connecting".into(),..Default::default()};}
        Ok(token)
    }
    pub(crate) fn finish(&self){if let Ok(mut active)=self.active.lock(){*active=None;}}
    pub(crate) fn phase(&self,phase:&str){if let Ok(mut p)=self.progress.lock(){p.phase=phase.into();}}
    pub(crate) fn add_bytes(&self,bytes:u64){if let Ok(mut p)=self.progress.lock(){p.bytes=p.bytes.saturating_add(bytes);}}
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRecord { id: String, created: String, version: String, encrypted: bool }

fn storage(app: &AppHandle) -> Result<PathBuf, AppError> {
    Ok(app.path().app_local_data_dir().map_err(|_| err("backup_storage"))?.join("Backups"))
}
pub(crate) fn valid_component(s: &str) -> bool {
    if s.is_empty() || s == "." || s == ".." || (s.ends_with('.') || s.ends_with(' ')) || s.chars().any(|c| c.is_control() || matches!(c, ':'|'\\'|'/'|'*'|'?'|'"'|'<'|'>'|'|')) { return false; }
    let stem = s.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    !matches!(stem.as_str(), "CON"|"PRN"|"AUX"|"NUL"|"CONIN$"|"CONOUT$") &&
        !((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len()==4) &&
        !stem.chars().any(|c| matches!(c, '¹'|'²'|'³'))
}
pub(crate) fn regular_path(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(m) => {
            if m.file_type().is_symlink() { return false; }
            #[cfg(windows)] {
                use std::os::windows::fs::MetadataExt;
                if m.file_attributes() & 0x400 != 0 { return false; } // reparse point
            }
            m.is_dir() || m.is_file()
        },
        Err(e) => e.kind()==std::io::ErrorKind::NotFound,
    }
}
struct GuardedDelegate { root: PathBuf, progress: Arc<Mutex<BackupStatus>> }
type Task<'a,T> = Pin<Box<dyn Future<Output=Result<T,IdeviceError>> + Send + 'a>>;
impl GuardedDelegate {
    fn safe(&self, p: &Path) -> bool {
        let Ok(rest)=p.strip_prefix(&self.root) else {return false};
        let mut current=self.root.clone();
        if !regular_path(&current) { return false; }
        for c in rest.components() {
            let Component::Normal(n)=c else {return false};
            if !n.to_str().is_some_and(valid_component) {return false;}
            current.push(n);
            if !regular_path(&current) {return false;}
        }
        true
    }
    fn check(&self,p:&Path) -> Result<(),IdeviceError> {
        if self.safe(p) {Ok(())} else {Err(IdeviceError::InternalError("Unsafe backup path".into()))}
    }
}
impl BackupDelegate for GuardedDelegate {
    fn get_free_disk_space(&self,p:&Path)->u64 { if self.safe(p) { FsBackupDelegate.get_free_disk_space(p) } else {0} }
    fn open_file_read<'a>(&'a self,p:&'a Path)->Task<'a,Box<dyn Read+Send>> {Box::pin(async move {self.check(p)?;FsBackupDelegate.open_file_read(p).await})}
    fn create_file_write<'a>(&'a self,p:&'a Path)->Task<'a,Box<dyn Write+Send>> {Box::pin(async move {self.check(p)?;FsBackupDelegate.create_file_write(p).await})}
    fn create_dir_all<'a>(&'a self,p:&'a Path)->Task<'a,()> {Box::pin(async move {self.check(p)?;FsBackupDelegate.create_dir_all(p).await})}
    fn remove<'a>(&'a self,p:&'a Path)->Task<'a,()> {Box::pin(async move {self.check(p)?;if p==self.root.as_path(){return Err(IdeviceError::InternalError("Invalid backup root removal".into()));}FsBackupDelegate.remove(p).await})}
    fn rename<'a>(&'a self,a:&'a Path,b:&'a Path)->Task<'a,()> {Box::pin(async move {self.check(a)?;self.check(b)?;if a==self.root.as_path()||b==self.root.as_path(){return Err(IdeviceError::InternalError("Invalid backup root move".into()));}FsBackupDelegate.rename(a,b).await})}
    fn copy<'a>(&'a self,a:&'a Path,b:&'a Path)->Task<'a,()> {Box::pin(async move {self.check(a)?;self.check(b)?;FsBackupDelegate.copy(a,b).await})}
    fn exists<'a>(&'a self,p:&'a Path)->Pin<Box<dyn Future<Output=bool>+Send+'a>> {Box::pin(async move {self.safe(p)&&FsBackupDelegate.exists(p).await})}
    fn is_dir<'a>(&'a self,p:&'a Path)->Pin<Box<dyn Future<Output=bool>+Send+'a>> {Box::pin(async move {self.safe(p)&&FsBackupDelegate.is_dir(p).await})}
    fn list_dir<'a>(&'a self,p:&'a Path)->Task<'a,Vec<DirEntryInfo>> {Box::pin(async move {self.check(p)?;FsBackupDelegate.list_dir(p).await})}
    fn on_progress(&self,p:BackupProgress) {
        if let Ok(mut s)=self.progress.lock() {
            s.percent=if p.overall_progress.is_finite() && p.overall_progress>=0.0 {Some(p.overall_progress.clamp(0.0,99.9))} else {None};
            s.bytes=p.session_bytes_done;
            s.phase="transferring".into();
        }
    }
}
#[tauri::command]
pub fn device_backup_progress(state:State<'_,BackupState>)->BackupStatus {
    state.progress.lock().map(|p|p.clone()).unwrap_or_default()
}
#[tauri::command]
pub fn cancel_device_backup(state:State<'_,BackupState>) {
    if let Ok(guard)=state.active.lock() {if let Some(token)=guard.as_ref(){token.cancel();}}
}
#[tauri::command]
pub async fn list_device_backups(app:AppHandle)->Result<Vec<BackupRecord>,AppError> {
    let dir=storage(&app)?;
    if !dir.exists(){return Ok(vec![])}
    let mut entries=tokio::fs::read_dir(dir).await.map_err(|_|err("backup_storage"))?;
    let mut result=vec![];
    while let Some(entry)=entries.next_entry().await.map_err(|_|err("backup_storage"))? {
        let Ok(name)=entry.file_name().into_string() else {continue};
        if uuid::Uuid::parse_str(&name).is_err() || !regular_path(&entry.path()) {continue}
        let meta=entry.path().join("iosbox-backup.json");
        if !regular_path(&meta) || !tokio::fs::metadata(&meta).await.is_ok_and(|m|m.is_file()&&m.len()<8192){continue}
        if let Ok(bytes)=tokio::fs::read(meta).await {
            if let Ok(record)=serde_json::from_slice::<BackupRecord>(&bytes) {
                if record.id==name {result.push(record);}
            }
        }
    }
    result.sort_by(|a,b|b.created.cmp(&a.created));Ok(result)
}


fn selected_usb(device_state:&DeviceInfoMutex,expected_udid:&str)->Result<crate::device::DeviceInfo,AppError>{
    let device=device_state.lock().map_err(|_|err("backup_device_changed"))?.as_ref().map(|d|d.info.clone()).ok_or(AppError::NoDeviceSelected)?;
    if device.udid!=expected_udid || device.connection_type!="USB" || device.udid.is_empty() || device.udid.len()>128 ||
        !device.udid.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'-'){return Err(err("backup_connect_usb"));}
    Ok(device)
}

async fn backup_session(provider:&dyn IdeviceProvider)->Result<(LockdownClient,bool,Option<Vec<u8>>),AppError>{
    let pairing=provider.get_pairing_file().await.map_err(|_|err("backup_pairing"))?;
    let mut lockdown=LockdownClient::connect(provider).await.map_err(|_|err("backup_connect_usb"))?;
    let legacy=lockdown.start_session(&pairing).await.map_err(|_|err("backup_pairing"))?;
    Ok((lockdown,legacy,pairing.escrow_bag))
}

async fn encryption_state(lockdown:&mut LockdownClient)->Option<bool>{
    lockdown.get_value(Some("WillEncrypt"),Some("com.apple.mobile.backup")).await.ok().and_then(|v|v.as_boolean())
}

#[tauri::command]
pub async fn device_backup_encryption(device_state:State<'_,DeviceInfoMutex>,expected_udid:String)->Result<Option<bool>,AppError>{
    let device=selected_usb(&device_state,&expected_udid)?;
    let result=AssertUnwindSafe(tokio::time::timeout(Duration::from_secs(20),async{
        let provider=get_provider(&device).await.map_err(|_|err("backup_connect_usb"))?;
        let (mut lockdown,_,_)=backup_session(&provider).await?;
        let result=encryption_state(&mut lockdown).await;
        let _=lockdown.stop_session().await;
        Ok(result)
    })).catch_unwind().await.map_err(|_|err("backup_internal"))?;
    result.map_err(|_|err("backup_pairing"))?
}

// Generate the standard host-side display metadata before asking the iPhone to back up.
async fn write_info(lockdown:&mut LockdownClient,provider:&dyn IdeviceProvider,base:&Path,device:&crate::device::DeviceInfo)->Result<(),AppError>{
    let raw=lockdown.get_value(None,None).await.map_err(|_|err("backup_metadata"))?;
    let source=raw.as_dictionary().ok_or_else(||err("backup_metadata"))?;
    let mut info=plist::Dictionary::new();
    for (from,to) in [("BuildVersion","Build Version"),("DeviceName","Device Name"),("DeviceName","Display Name"),("ProductType","Product Type"),("ProductVersion","Product Version"),("SerialNumber","Serial Number")] {
        if let Some(value)=source.get(from){info.insert(to.into(),value.clone());}
    }
    info.insert("Target Identifier".into(),device.udid.clone().into());
    info.insert("Target Type".into(),"Device".into());
    info.insert("Unique Identifier".into(),device.udid.to_ascii_uppercase().into());
    info.insert("GUID".into(),uuid::Uuid::new_v4().simple().to_string().to_uppercase().into());
    info.insert("Last Backup Date".into(),plist::Value::Date(plist::Date::from(std::time::SystemTime::now())));
    let settings=lockdown.get_value(None,Some("com.apple.iTunes")).await.unwrap_or(plist::Value::Dictionary(plist::Dictionary::new()));
    info.insert("iTunes Settings".into(),settings);
    let version=lockdown.get_value(Some("MinITunesVersion"),Some("com.apple.mobile.iTunes")).await.unwrap_or("10.0.1".into());
    info.insert("iTunes Version".into(),version);
    let mut proxy=InstallationProxyClient::connect(provider).await.map_err(|_|err("backup_metadata"))?;
    let installed=proxy.get_apps(Some("User"),None).await.map_err(|_|err("backup_metadata"))?;
    let mut apps=plist::Dictionary::new();
    let mut ids=Vec::new();
    for (id,value) in installed{
        ids.push(plist::Value::String(id.clone()));
        if let Some(data)=value.as_dictionary(){
            if let (Some(sinf),Some(meta))=(data.get("ApplicationSINF"),data.get("iTunesMetadata")){
                let mut app=plist::Dictionary::new();
                app.insert("ApplicationSINF".into(),sinf.clone());
                app.insert("iTunesMetadata".into(),meta.clone());
                apps.insert(id,plist::Value::Dictionary(app));
            }
        }
    }
    info.insert("Installed Applications".into(),plist::Value::Array(ids));
    info.insert("Applications".into(),plist::Value::Dictionary(apps));
    info.insert("iTunes Files".into(),plist::Value::Dictionary(plist::Dictionary::new()));
    // Host display metadata, not proof of restore compatibility.
    plist::Value::Dictionary(info).to_file_xml(base.join("Info.plist")).map_err(|_|err("backup_metadata"))
}

#[tauri::command]
pub async fn start_device_backup(app:AppHandle,device_state:State<'_,DeviceInfoMutex>,state:State<'_,BackupState>,expected_udid:String,allow_unencrypted:bool)->Result<BackupRecord,AppError> {
    let device=selected_usb(&device_state,&expected_udid)?;
    let token=state.begin()?;
    let result=AssertUnwindSafe(async {
        let parent=storage(&app)?;
        tokio::fs::create_dir_all(&parent).await.map_err(|_|err("backup_storage"))?;
        if !regular_path(&parent){return Err(err("backup_storage"));}
        let id=uuid::Uuid::new_v4().to_string();
        let partial=parent.join(format!("{id}.partial"));
        let base=partial.join(&device.udid);
        tokio::fs::create_dir(&partial).await.map_err(|_|err("backup_storage"))?;
        let delegate=GuardedDelegate{root:partial.clone(),progress:state.progress.clone()};
        let attempt=async{
            let provider=get_provider(&device).await.map_err(|_|err("backup_connect_usb"))?;
            let (mut lockdown,legacy,escrow)=backup_session(&provider).await?;
            let encryption=encryption_state(&mut lockdown).await;
            if encryption!=Some(true)&&!allow_unencrypted{
                return Err(err(if encryption==Some(false){"backup_encryption_required"}else{"backup_encryption_unknown"}));
            }
            // Standard paired-host escrow for the MobileBackup2 service; never change the backup password.
            let (port,ssl)=lockdown.start_service_with_escrow(MobileBackup2Client::service_name().to_string(),escrow).await.map_err(|_|err("backup_service"))?;
            let mut connection=provider.connect(port).await.map_err(|_|err("backup_service"))?;
            if ssl {connection.start_session(&provider.get_pairing_file().await.map_err(|_|err("backup_pairing"))?,legacy).await.map_err(|_|err("backup_service"))?;}
            connection.set_udid(device.udid.clone());
            let mut client=MobileBackup2Client::from_stream(connection).await.map_err(|_|err("backup_protocol"))?;
            let mut afc=AfcClient::connect(&provider).await.map_err(|_|err("backup_sync_lock"))?;
            let mut notify=NotificationProxyClient::connect(&provider).await.map_err(|_|err("backup_sync_lock"))?;
            state.phase("waiting");
            notify.post_notification("com.apple.itunes-mobdev.syncWillStart").await.map_err(|_|err("backup_sync_lock"))?;
            let lock_result=AssertUnwindSafe(async{
                let mut file=afc.open("/com.apple.itunes.lock_sync",AfcFopenMode::Rw).await.map_err(|_|err("backup_sync_lock"))?;
                notify.post_notification("com.apple.itunes-mobdev.syncLockRequest").await.map_err(|_|err("backup_sync_lock"))?;
                let mut locked=false;
                for _ in 0..40 {
                    if token.is_cancelled(){break;}
                    match file.lock(AfcLockOp::ExclusiveLock).await {
                        Ok(())=>{locked=true;break;}
                        Err(IdeviceError::Afc(idevice::afc::errors::AfcError::OpWouldBlock))=>tokio::time::sleep(Duration::from_millis(250)).await,
                        Err(_)=>break,
                    }
                }
                if !locked{return Err(err(if token.is_cancelled(){"backup_cancelled"}else{"backup_sync_lock"}));}
                let operation=async {
                    notify.post_notification("com.apple.itunes-mobdev.syncDidStart").await.map_err(|_|err("backup_sync_lock"))?;
                    tokio::fs::create_dir(&base).await.map_err(|_|err("backup_storage"))?;
                    write_info(&mut lockdown,&provider,&base,&device).await?;
                    let _=lockdown.stop_session().await;
                    let mut options=plist::Dictionary::new();
                    options.insert("ForceFullBackup".into(),plist::Value::Boolean(true));
                    state.phase("waiting");
                    let reply=client.backup_from_path(&partial,Some(&device.udid),Some(options),&delegate).await.map_err(|_|err("backup_failed"))?;
                    if reply.as_ref().and_then(|d|d.get("ErrorCode")).and_then(|v|v.as_unsigned_integer())!=Some(0){return Err(err("backup_failed"));}
                    state.phase("checking");
                    for name in ["Info.plist","Manifest.plist","Manifest.db","Status.plist"] {
                        let p=base.join(name);
                        if !delegate.safe(&p)||!p.is_file(){return Err(err("backup_incomplete"));}
                    }
                    let manifest=plist::Value::from_file(base.join("Manifest.plist")).map_err(|_|err("backup_incomplete"))?;
                    let status=plist::Value::from_file(base.join("Status.plist")).map_err(|_|err("backup_incomplete"))?;
                    let encrypted=manifest.as_dictionary().and_then(|d|d.get("IsEncrypted")).and_then(|v|v.as_boolean()).ok_or_else(||err("backup_incomplete"))?;
                    if (!allow_unencrypted&&!encrypted) || (encryption==Some(true)&&!encrypted) ||
                        status.as_dictionary().and_then(|d|d.get("SnapshotState")).and_then(|v|v.as_string())!=Some("finished"){
                        return Err(err("backup_incomplete"));
                    }
                    Ok(BackupRecord{id:id.clone(),created:chrono::Utc::now().to_rfc3339(),version:device.version.clone(),encrypted})
                };
                let outcome=tokio::select!{
                    _=token.cancelled()=>Err(err("backup_cancelled")),
                    value=AssertUnwindSafe(tokio::time::timeout(Duration::from_secs(24*60*60),operation)).catch_unwind()=>match value{Ok(Ok(result))=>result,Ok(Err(_))=>Err(err("backup_failed")),Err(_)=>Err(err("backup_internal"))},
                };
                let _=tokio::time::timeout(Duration::from_secs(3),client.disconnect()).await;
                let _=tokio::time::timeout(Duration::from_secs(3),file.lock(AfcLockOp::Unlock)).await;
                let _=tokio::time::timeout(Duration::from_secs(3),file.close()).await;
                outcome
            }).catch_unwind().await.unwrap_or_else(|_|Err(err("backup_internal")));
            let _=tokio::time::timeout(Duration::from_secs(3),notify.post_notification("com.apple.itunes-mobdev.syncDidFinish")).await;
            lock_result
        };
        let outcome=AssertUnwindSafe(attempt).catch_unwind().await.unwrap_or_else(|_|Err(err("backup_internal")));
        match outcome{
            Ok(record)=>{
                let data=serde_json::to_vec_pretty(&record).map_err(|_|err("backup_storage"))?;
                if tokio::fs::write(partial.join("iosbox-backup.json"),data).await.is_err()||tokio::fs::rename(&partial,parent.join(&id)).await.is_err(){
                    let _=tokio::fs::remove_dir_all(&partial).await;
                    return Err(err("backup_storage"));
                }
                Ok(record)
            }
            Err(e)=>{let _=tokio::fs::remove_dir_all(&partial).await;Err(e)}
        }
    }).catch_unwind().await.unwrap_or_else(|_|Err(err("backup_internal")));
    state.finish();
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn rejects_windows_special_names() {
        for name in ["..","CON","COM1.txt","file:stream","a\\b","x."] {assert!(!valid_component(name));}
        assert!(valid_component("Manifest.plist"));
    }
}
