//! Only the project's own signed stable channel is permitted.
use tauri::{App, AppHandle, Manager};

const CHANNEL: &str = "https://github.com/solominidin71-creator/IOSBox-loader/releases/latest/download/latest.json";

fn enabled(app: &AppHandle) -> bool {
    if cfg!(any(target_os = "android", target_os = "ios")) { return false; }
    let Some(config) = app.config().plugins.0.get("updater") else { return false };
    let key = config.get("pubkey").and_then(|v| v.as_str()).unwrap_or_default();
    let endpoints = config.get("endpoints").and_then(|v| v.as_array());
    !key.trim().is_empty() && endpoints.is_some_and(|e| e.len() == 1 && e[0].as_str() == Some(CHANNEL))
}

pub fn configure(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if enabled(app.handle()) {
        app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
    }
    Ok(())
}

#[tauri::command]
pub fn iosbox_updater_available(app: AppHandle) -> bool { enabled(&app) }
