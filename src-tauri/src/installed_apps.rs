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
    name: String,
    version: Option<String>,
    build: Option<String>,
    offloaded: Option<bool>,
    backup_eligible: Option<bool>,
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
