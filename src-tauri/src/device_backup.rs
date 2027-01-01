//! Encrypted, device-level backups. Never restore or modify the device here.
use std::{future::Future, io::{Read, Write}, path::{Path, PathBuf, Component}, pin::Pin, sync::{Arc, Mutex}, time::Duration};
use idevice::{IdeviceService, IdeviceError, lockdown::LockdownClient,
    services::mobilebackup2::{BackupDelegate, BackupProgress, DirEntryInfo, FsBackupDelegate, MobileBackup2Client}};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tokio_util::sync::CancellationToken;
use crate::{device::{DeviceInfoMutex, get_provider}, error::AppError};

fn err(s: &str) -> AppError { AppError::Misc(s.into()) }
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus { percent: Option<f64>, bytes: u64 }
#[derive(Default)]
pub struct BackupState {
    active: Mutex<Option<CancellationToken>>,
    progress: Arc<Mutex<BackupStatus>>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRecord { id: String, created: String, version: String, encrypted: bool }

fn storage(app: &AppHandle) -> Result<PathBuf, AppError> {
    Ok(app.path().app_local_data_dir().map_err(|_| err("backup_storage"))?.join("Backups"))
}
fn valid_component(s: &str) -> bool {
    if s.is_empty() || s == "." || s == ".." || (s.ends_with('.') || s.ends_with(' ')) || s.chars().any(|c| c.is_control() || matches!(c, ':'|'\\'|'/'|'*'|'?'|'"'|'<'|'>'|'|')) { return false; }
    let stem = s.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    !matches!(stem.as_str(), "CON"|"PRN"|"AUX"|"NUL"|"CONIN$"|"CONOUT$") &&
        !((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len()==4) &&
        !stem.chars().any(|c| matches!(c, '¹'|'²'|'³'))
}
fn regular_path(path: &Path) -> bool {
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
                if record.encrypted && record.id==name {result.push(record);}
            }
        }
    }
    result.sort_by(|a,b|b.created.cmp(&a.created));Ok(result)
}

#[tauri::command]
pub async fn start_device_backup(app:AppHandle,device_state:State<'_,DeviceInfoMutex>,state:State<'_,BackupState>,expected_udid:String)->Result<BackupRecord,AppError> {
    let device=device_state.lock().map_err(|_|err("backup_device_changed"))?.as_ref().map(|d|d.info.clone()).ok_or(AppError::NoDeviceSelected)?;
    if device.udid!=expected_udid || device.connection_type!="USB" || device.udid.is_empty() || device.udid.len()>128 ||
        !device.udid.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'-') {return Err(err("backup_connect_usb"));}
    let token=CancellationToken::new();
    {
        let mut active=state.active.lock().map_err(|_|err("backup_busy"))?;
        if active.is_some(){return Err(err("backup_busy"))}
        *active=Some(token.clone());
    }
    if let Ok(mut progress)=state.progress.lock(){*progress=BackupStatus::default();}
    let result=async {
        let provider=get_provider(&device).await.map_err(|_|err("backup_connect_usb"))?;
        // Never initiate an unencrypted backup or change the device's encryption setting.
        let mut lockdown=LockdownClient::connect(&provider).await.map_err(|_|err("backup_connect_usb"))?;
        let encrypt=lockdown.get_value(Some("WillEncrypt"),Some("com.apple.mobile.backup")).await.map_err(|_|err("backup_encryption_required"))?;
        if encrypt.as_boolean()!=Some(true){return Err(err("backup_encryption_required"));}
        drop(lockdown);
        let parent=storage(&app)?;
        tokio::fs::create_dir_all(&parent).await.map_err(|_|err("backup_storage"))?;
        if !regular_path(&parent){return Err(err("backup_storage"));}
        let id=uuid::Uuid::new_v4().to_string();
        let partial=parent.join(format!("{id}.partial"));
        tokio::fs::create_dir(&partial).await.map_err(|_|err("backup_storage"))?;
        let delegate=GuardedDelegate{root:partial.clone(),progress:state.progress.clone()};
        let operation=async {
            let mut client=MobileBackup2Client::connect(&provider).await.map_err(|_|err("backup_connect_usb"))?;
            let mut options=plist::Dictionary::new();
            options.insert("ForceFullBackup".into(),plist::Value::Boolean(true));
            let reply=client.backup_from_path(&partial,Some(&device.udid),Some(options),&delegate).await.map_err(|_|err("backup_failed"))?;
            let _=tokio::time::timeout(Duration::from_secs(3),client.disconnect()).await;
            if reply.as_ref().and_then(|d|d.get("ErrorCode")).and_then(|v|v.as_unsigned_integer())!=Some(0){return Err(err("backup_failed"));}
            let base=partial.join(&device.udid);
            for name in ["Manifest.plist","Manifest.db","Status.plist"] {
                let p=base.join(name);
                if !delegate.safe(&p)||!p.is_file(){return Err(err("backup_incomplete"));}
            }
            let manifest=plist::Value::from_file(base.join("Manifest.plist")).map_err(|_|err("backup_incomplete"))?;
            let status=plist::Value::from_file(base.join("Status.plist")).map_err(|_|err("backup_incomplete"))?;
            if manifest.as_dictionary().and_then(|d|d.get("IsEncrypted")).and_then(|v|v.as_boolean())!=Some(true) ||
               status.as_dictionary().and_then(|d|d.get("SnapshotState")).and_then(|v|v.as_string())!=Some("finished") {
                return Err(err("backup_incomplete"));
            }
            let record=BackupRecord{id:id.clone(),created:chrono::Utc::now().to_rfc3339(),version:device.version.clone(),encrypted:true};
            let data=serde_json::to_vec_pretty(&record).map_err(|_|err("backup_storage"))?;
            tokio::fs::write(partial.join("iosbox-backup.json"),data).await.map_err(|_|err("backup_storage"))?;
            tokio::fs::rename(&partial,parent.join(&id)).await.map_err(|_|err("backup_storage"))?;
            Ok(record)
        };
        let outcome=tokio::select! {
            _=token.cancelled()=>Err(err("backup_cancelled")),
            value=tokio::time::timeout(Duration::from_secs(24*60*60),operation)=>value.unwrap_or_else(|_|Err(err("backup_failed"))),
        };
        // Interrupted directories are not published as usable backups.
        if outcome.is_err(){let _=tokio::fs::remove_dir_all(&partial).await;}
        outcome
    }.await;
    if let Ok(mut active)=state.active.lock(){*active=None;}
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
