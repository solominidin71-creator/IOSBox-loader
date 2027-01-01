use idevice::{IdeviceService, installation_proxy::InstallationProxyClient};
use serde::Serialize;
use tauri::State;

use crate::{
    device::{DeviceInfoMutex, get_provider},
    error::AppError,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledApp {
    bundle_id: String,
    store_id: Option<String>,
    name: String,
    version: Option<String>,
    build: Option<String>,
    offloaded: Option<bool>,
    backup_eligible: Option<bool>,
}

// Only a positive numeric item ID reported by the device; never infer it from a name.
fn store_item_id(info: &plist::Dictionary) -> Option<String> {
    fn parse(value: &plist::Value) -> Option<String> {
        let n = value.as_unsigned_integer().or_else(|| value.as_string()?.parse::<u64>().ok())?;
        (n > 0 && n <= i64::MAX as u64).then(|| n.to_string())
    }
    if let Some(raw) = info.get("iTunesMetadata") {
        let decoded = raw.as_data().filter(|data|data.len() <= 2*1024*1024)
            .and_then(|data|plist::Value::from_reader(std::io::Cursor::new(data)).ok());
        if let Some(meta) = raw.as_dictionary().or_else(||decoded.as_ref().and_then(|v|v.as_dictionary())) {
            if let Some(id) = meta.get("itemId").or_else(||meta.get("itemID")).and_then(parse) { return Some(id); }
        }
    }
    info.get("StoreItemID").and_then(parse)
}

// Read metadata only; do not read app files or modify the device.
#[tauri::command]
pub async fn list_installed_apps(
    device_state: State<'_, DeviceInfoMutex>,
    expected_udid: String,
) -> Result<Vec<InstalledApp>, AppError> {
    let device = {
        let guard = device_state.lock().unwrap();
        guard.as_ref().map(|d| d.info.clone()).ok_or(AppError::NoDeviceSelected)?
    };
    if device.udid != expected_udid {
        return Err(AppError::Misc("Selected device changed".into()));
    }
    let provider = get_provider(&device).await?;
    let mut proxy = InstallationProxyClient::connect(&provider)
        .await
        .map_err(|e| AppError::DeviceComsWithMessage("Failed to connect to installation proxy".into(), e.to_string()))?;
    let raw = proxy.get_apps(Some("User"), None)
        .await
        .map_err(|e| AppError::DeviceComsWithMessage("Failed to get installed apps".into(), e.to_string()))?;

    let mut apps = Vec::new();
    for (bundle_id, value) in raw {
        let Some(info) = value.as_dictionary() else { continue };
        let string = |key: &str| info.get(key)
            .and_then(|v| v.as_string())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);
        let flag = |key: &str| info.get(key).and_then(|v| v.as_boolean());
        let demoted = flag("IsDemotedApp");
        let placeholder = flag("IsPlaceholder");
        let offloaded = match (demoted, placeholder) {
            (Some(true), _) => Some(true),
            (Some(false), Some(true)) => None,
            (Some(false), _) => Some(false),
            _ => None,
        };
        apps.push(InstalledApp {
            name: string("CFBundleDisplayName")
                .or_else(|| string("CFBundleName"))
                .unwrap_or_else(|| bundle_id.clone()),
            store_id: store_item_id(info),
            bundle_id,
            version: string("CFBundleShortVersionString"),
            build: string("CFBundleVersion"),
            offloaded,
            backup_eligible: flag("IsHostBackupEligible"),
        });
    }
    apps.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then_with(|| a.bundle_id.cmp(&b.bundle_id)));
    Ok(apps)
}

#[tauri::command]
pub async fn get_installed_app_icons(
    device_state: State<'_, DeviceInfoMutex>,
    expected_udid: String,
    bundle_ids: Vec<String>,
) -> Result<std::collections::BTreeMap<String, Vec<u8>>, AppError> {
    use idevice::springboardservices::SpringBoardServicesClient;
    use std::time::Duration;
    if bundle_ids.is_empty() || bundle_ids.len() > 12 || bundle_ids.iter().any(|id|
        id.is_empty() || id.len() > 255 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    ) {
        return Err(AppError::Misc("Invalid application icon request".into()));
    }
    let device = {
        let guard = device_state.lock().unwrap();
        guard.as_ref().map(|d| d.info.clone()).ok_or(AppError::NoDeviceSelected)?
    };
    if device.udid != expected_udid {
        return Err(AppError::Misc("Selected device changed".into()));
    }
    let provider = get_provider(&device).await?;
    let mut client = tokio::time::timeout(Duration::from_secs(8), SpringBoardServicesClient::connect(&provider))
        .await.map_err(|_| AppError::Misc("Device icon service timed out".into()))?
        .map_err(|_| AppError::Misc("Device icon service unavailable".into()))?;
    let mut icons = std::collections::BTreeMap::new();
    for id in bundle_ids {
        if device_state.lock().unwrap().as_ref().is_none_or(|d| d.info.udid != expected_udid) {
            break;
        }
        // A timeout may leave the stream out of sync; return completed icons only.
        match tokio::time::timeout(Duration::from_secs(3), client.get_icon_pngdata(id.clone())).await {
            Ok(Ok(bytes)) if bytes.len() <= 512 * 1024 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") => {
                icons.insert(id, bytes);
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    Ok(icons)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentsExport {
    pub(crate) folder: String,
    pub(crate) files: usize,
    pub(crate) bytes: u64,
}

fn safe_export_name(name: &str) -> bool {
    if name.is_empty() || name == "." || name == ".." || (name.ends_with('.') || name.ends_with(' ')) ||
        name.chars().any(|ch| ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')) {
        return false;
    }
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") &&
        !((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4) &&
        !stem.chars().any(|c| matches!(c, '¹' | '²' | '³'))
}

// Read only Documents that the installed app explicitly exposes via House Arrest.
// This is an export, not a full device/app backup, and does not restore or change iOS.
#[tauri::command]
pub async fn export_app_documents(
    device_state: State<'_, DeviceInfoMutex>, expected_udid: String, bundle_id: String, directory: String,
) -> Result<DocumentsExport, AppError> {
    export_documents_impl(&device_state,expected_udid,bundle_id,directory,None).await
}

pub(crate) async fn export_documents_impl(
    device_state:&DeviceInfoMutex, expected_udid:String, bundle_id:String, directory:String,
    progress:Option<&crate::device_backup::BackupState>,
) -> Result<DocumentsExport,AppError> {
    use idevice::{afc::opcode::AfcFopenMode, house_arrest::HouseArrestClient};
    use std::{path::PathBuf, time::Duration};
    use tokio::io::AsyncWriteExt;
    let err = |message: &str| AppError::Misc(message.into());
    let parent = PathBuf::from(directory);
    if !parent.is_absolute() || !parent.is_dir() || !safe_export_name(&bundle_id) || bundle_id.len() > 255 ||
        !bundle_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b,b'.'|b'-'|b'_')) {
        return Err(err("Invalid export destination or application"));
    }
    let device = {
        let guard = device_state.lock().unwrap();
        guard.as_ref().map(|d| d.info.clone()).ok_or(AppError::NoDeviceSelected)?
    };
    if device.udid != expected_udid { return Err(err("Selected device changed")); }
    let provider = get_provider(&device).await?;
    let mut proxy = InstallationProxyClient::connect(&provider).await.map_err(|_| err("App list unavailable"))?;
    let apps = proxy.get_apps(Some("User"),Some(vec![bundle_id.clone()])).await.map_err(|_| err("App list unavailable"))?;
    let info = apps.get(&bundle_id).and_then(|v| v.as_dictionary()).ok_or_else(|| err("Application not installed"))?;
    if info.get("IsDemotedApp").and_then(|v| v.as_boolean()) == Some(true) ||
        info.get("IsHostBackupEligible").and_then(|v| v.as_boolean()) == Some(false) {
        return Err(err("Device does not permit this export"));
    }
    drop(proxy);
    let mut afc = HouseArrestClient::connect(&provider).await.map_err(|_| err("App documents unavailable"))?
        .vend_documents(bundle_id.clone()).await.map_err(|_| err("App does not expose documents"))?;
    let folder = parent.join(format!("iOSBox-{}-{}",bundle_id,uuid::Uuid::new_v4()));
    tokio::fs::create_dir(&folder).await.map_err(|_| err("Cannot create export folder"))?;
    let local_root = folder.join("Documents");
    let result = tokio::time::timeout(Duration::from_secs(900), async {
        tokio::fs::create_dir(&local_root).await.map_err(|_| err("Cannot create documents folder"))?;
        let mut stack = vec![("/Documents".to_string(),local_root,0usize)];
        let mut files = 0usize;
        let mut entries = 0usize;
        let mut bytes = 0u64;
        while let Some((remote,local,depth)) = stack.pop() {
            if depth > 64 { return Err(err("Export directory depth limit")); }
            if device_state.lock().unwrap().as_ref().is_none_or(|d| d.info.udid != expected_udid) {
                return Err(err("Selected device changed"));
            }
            let names = afc.list_dir(remote.clone()).await.map_err(|_| err("Cannot read app documents"))?;
            for name in names {
                if name == "." || name == ".." { continue; }
                entries += 1;
                if entries > 20_000 || !safe_export_name(&name) { return Err(err("Unsupported file name or export entry limit")); }
                let rp = format!("{}/{}",remote,name);
                let lp = local.join(&name);
                let info = afc.get_file_info(rp.clone()).await.map_err(|_| err("Cannot read document metadata"))?;
                match info.st_ifmt.as_str() {
                    "S_IFDIR" => {
                        tokio::fs::create_dir(&lp).await.map_err(|_| err("Cannot create local folder"))?;
                        stack.push((rp,lp,depth+1));
                    }
                    "S_IFREG" if info.st_link_target.is_none() => {
                        let size = info.size as u64;
                        if size > 2 * 1024 * 1024 * 1024 || bytes.saturating_add(size) > 2 * 1024 * 1024 * 1024 {
                            return Err(err("Documents export exceeds 2 GB"));
                        }
                        let mut output = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&lp)
                            .await.map_err(|_| err("Cannot create local file"))?;
                        let mut input = afc.open(rp.clone(),AfcFopenMode::RdOnly).await.map_err(|_| err("Cannot open app document"))?;
                        let mut remaining = size;
                        while remaining > 0 {
                            let chunk = input.read_n(remaining.min(256*1024) as usize).await.map_err(|_| err("Cannot read app document"))?;
                            if chunk.is_empty() || chunk.len() as u64 > remaining { return Err(err("Document changed during export")); }
                            output.write_all(&chunk).await.map_err(|_| err("Cannot save document"))?;
                            if let Some(state)=progress{state.add_bytes(chunk.len() as u64);}
                            remaining -= chunk.len() as u64;
                        }
                        input.close().await.map_err(|_| err("Cannot close app document"))?;
                        let after = afc.get_file_info(rp).await.map_err(|_| err("Cannot recheck document"))?;
                        if after.size != info.size || after.modified != info.modified { return Err(err("Document changed during export")); }
                        output.flush().await.map_err(|_| err("Cannot finish local file"))?;
                        files += 1;
                        bytes += size;
                    }
                    _ => return Err(err("Unsupported document file type")),
                }
            }
        }
        let manifest = serde_json::json!({"format":"iosbox-documents-export-1","bundleId":bundle_id,
            "scope":"Documents only","files":files,"bytes":bytes});
        tokio::fs::write(folder.join("export.json"),serde_json::to_vec_pretty(&manifest).map_err(|_| err("Cannot create export manifest"))?)
            .await.map_err(|_| err("Cannot write export manifest"))?;
        Ok(DocumentsExport{folder:folder.to_string_lossy().into_owned(),files,bytes})
    }).await;
    match result {
        Ok(Ok(report)) => Ok(report),
        other => {
            let _ = tokio::fs::remove_dir_all(&folder).await;
            match other {
                Ok(Err(e)) => Err(e),
                _ => Err(err("Documents export timed out")),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_only_explicit_store_id() {
        let mut info=plist::Dictionary::new();
        let mut meta=plist::Dictionary::new();
        meta.insert("itemId".into(),plist::Value::Integer(492224193u64.into()));
        info.insert("iTunesMetadata".into(),plist::Value::Dictionary(meta));
        assert_eq!(store_item_id(&info).as_deref(),Some("492224193"));
        info.clear();
        info.insert("CFBundleName".into(),"Example bank".into());
        assert_eq!(store_item_id(&info),None);
    }
    #[test]
    fn rejects_unsafe_export_names() {
        for name in ["..", "a/b", "a\\b", "C:foo", "CON.txt", "a.", "x ", "LPT1"] {
            assert!(!safe_export_name(name));
        }
        assert!(safe_export_name("Копия.pdf"));
        assert!(safe_export_name("com.example.app"));
    }
}
