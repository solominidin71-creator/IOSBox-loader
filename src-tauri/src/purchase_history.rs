use std::{collections::BTreeMap, fs::File, io::Read, path::Path};
use serde::Serialize;
use serde_json::Value;
use crate::error::AppError;

const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_FILES: usize = 20;
const MAX_APPS: usize = 20_000;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchasedApp {
    id: Option<String>,
    bundle_id: Option<String>,
    name: String,
    version: Option<String>,
    purchase_date: Option<String>,
    kind: Option<String>,
}

fn text_field(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        value.get(*key).and_then(Value::as_str)
            .map(str::trim).filter(|s| !s.is_empty() && s.len() <= 1024)
            .map(str::to_owned)
    })
}

fn app_from_value(value: &Value) -> Option<PurchasedApp> {
    let name = text_field(value, &["name", "trackName"])?;
    let id = ["id", "trackId", "appId"].iter().find_map(|key| {
        let v = value.get(*key)?;
        if let Some(n) = v.as_u64().filter(|n| *n > 0) {
            Some(n.to_string())
        } else {
            v.as_str().filter(|s| !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit()))
                .map(str::to_owned)
        }
    });
    let bundle_id = text_field(value, &["bundleID", "bundleId"]);
    if id.is_none() && bundle_id.is_none() { return None; }
    Some(PurchasedApp {
        id,
        bundle_id,
        name,
        version: text_field(value, &["version"]),
        purchase_date: text_field(value, &["purchaseDate"]),
        kind: text_field(value, &["kind"]),
    })
}

fn decode(bytes: &[u8]) -> Result<String, AppError> {
    let invalid = || AppError::Misc("Invalid purchase history file encoding".into());
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let le = bytes[0] == 0xff;
        let body = &bytes[2..];
        if body.len() % 2 != 0 { return Err(invalid()); }
        let words: Vec<u16> = body.chunks_exact(2)
            .map(|pair| if le { u16::from_le_bytes([pair[0], pair[1]]) } else { u16::from_be_bytes([pair[0], pair[1]]) }).collect();
        return String::from_utf16(&words).map_err(|_| invalid());
    }
    std::str::from_utf8(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes))
        .map(str::to_owned).map_err(|_| invalid())
}

fn add_record(value: &Value, apps: &mut BTreeMap<String, PurchasedApp>) -> Result<bool, AppError> {
    let Some(items) = value.get("apps").and_then(Value::as_array) else { return Ok(false); };
    if items.len() > MAX_APPS { return Err(AppError::Misc("Purchase history is too large".into())); }
    for value in items {
        let Some(app) = app_from_value(value) else { continue };
        let key = app.id.as_ref().map(|id| format!("id:{id}"))
            .or_else(|| app.bundle_id.as_ref().map(|bundle| format!("bundle:{bundle}")));
        if let Some(key) = key {
            if apps.len() >= MAX_APPS && !apps.contains_key(&key) {
                return Err(AppError::Misc("Purchase history is too large".into()));
            }
            apps.entry(key).and_modify(|previous| {
                if previous.bundle_id.is_none() { previous.bundle_id = app.bundle_id.clone(); }
                if previous.version.is_none() { previous.version = app.version.clone(); }
                if previous.purchase_date.is_none() { previous.purchase_date = app.purchase_date.clone(); }
                if previous.kind.is_none() { previous.kind = app.kind.clone(); }
            }).or_insert(app);
        }
    }
    Ok(true)
}

fn parse_history(text: &str, apps: &mut BTreeMap<String, PurchasedApp>) -> Result<(), AppError> {
    let mut found = false;
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        found = add_record(&value, apps)?;
    } else {
        for line in text.lines().filter(|l| !l.trim().is_empty()) {
            let value: Value = serde_json::from_str(line)
                .map_err(|_| AppError::Misc("Invalid JSON purchase history".into()))?;
            found |= add_record(&value, apps)?;
        }
    }
    if !found { return Err(AppError::Misc("No purchase history records found".into())); }
    Ok(())
}

#[tauri::command]
pub async fn import_purchase_history(paths: Vec<String>) -> Result<Vec<PurchasedApp>, AppError> {
    if paths.is_empty() || paths.len() > MAX_FILES {
        return Err(AppError::Misc("Select between one and twenty history files".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut apps = BTreeMap::new();
        for path in paths {
            let path = Path::new(&path);
            if !matches!(path.extension().and_then(|v| v.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("json" | "jsonl")) {
                return Err(AppError::Misc("Unsupported purchase history file type".into()));
            }
            let file = File::open(path).map_err(|_| AppError::Misc("Unable to open purchase history file".into()))?;
            if !file.metadata().map_err(|_| AppError::Misc("Unable to inspect history file".into()))?.is_file() {
                return Err(AppError::Misc("Purchase history must be a regular file".into()));
            }
            let mut bytes = Vec::new();
            file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)
                .map_err(|_| AppError::Misc("Unable to read purchase history file".into()))?;
            if bytes.len() as u64 > MAX_FILE_BYTES {
                return Err(AppError::Misc("Purchase history file is too large".into()));
            }
            parse_history(&decode(&bytes)?, &mut apps)?;
        }
        let mut result: Vec<_> = apps.into_values().collect();
        result.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then_with(|| a.id.cmp(&b.id)));
        Ok(result)
    }).await.map_err(|_| AppError::Misc("Unable to import purchase history".into()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_both_schemas_and_deduplicates() {
        let mut apps = BTreeMap::new();
        parse_history(r#"{"count":1,"apps":[{"id":123,"name":"First","bundleID":"com.example.first","version":"1.0"}]}"#, &mut apps).unwrap();
        parse_history(r#"{"count":1,"apps":[{"id":"123","name":"First","purchaseDate":"2024-01-01","kind":"iOS App"}]}"#, &mut apps).unwrap();
        assert_eq!(apps.len(), 1);
        assert_eq!(apps["id:123"].bundle_id.as_deref(), Some("com.example.first"));
        assert_eq!(apps["id:123"].kind.as_deref(), Some("iOS App"));
    }
    #[test]
    fn reads_json_lines_and_rejects_unrelated_or_invalid_files() {
        let mut apps = BTreeMap::new();
        parse_history("{\"level\":\"info\"}\n{\"apps\":[{\"id\":12,\"name\":\"Test\"}]}", &mut apps).unwrap();
        assert_eq!(apps.len(), 1);
        assert!(parse_history(r#"{"email":"unused"}"#, &mut apps).is_err());
        assert!(parse_history("invalid", &mut apps).is_err());
    }
    #[test]
    fn supports_windows_utf16_and_utf8_bom() {
        let mut bytes = vec![0xff, 0xfe];
        for word in "Привет".encode_utf16() { bytes.extend_from_slice(&word.to_le_bytes()); }
        assert_eq!(decode(&bytes).unwrap(), "Привет");
        assert_eq!(decode(b"\xef\xbb\xbf{}").unwrap(), "{}");
    }
}
