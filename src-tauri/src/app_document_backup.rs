//! Local copies of Documents that the app exposes through Apple's House Arrest.
//! Never claim access to private app domains or keychain. Restore adds only missing files.
use std::{path::{Path,PathBuf},time::Duration};
use idevice::{IdeviceService, IdeviceError, afc::{AfcClient, errors::AfcError, opcode::{AfcFopenMode,LinkType}}, house_arrest::HouseArrestClient, installation_proxy::InstallationProxyClient};
use serde::{Deserialize,Serialize};
use tauri::{AppHandle,Manager,State};
use tokio::io::AsyncReadExt;
use crate::{device::{DeviceInfoMutex,get_provider},device_backup::{BackupState,regular_path,valid_component},error::AppError,installed_apps::export_documents_impl};

const MAX_BYTES:u64=2*1024*1024*1024;
const MAX_ENTRIES:usize=20_000;
fn err(s:&str)->AppError{AppError::Misc(s.into())}
fn valid_id(id:&str)->bool{uuid::Uuid::parse_str(id).is_ok_and(|v|v.to_string()==id)}
fn valid_bundle(bundle:&str)->bool{!bundle.is_empty()&&bundle.len()<=255&&valid_component(bundle)&&bundle.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'-'|b'_'))}
fn root(app:&AppHandle)->Result<PathBuf,AppError>{Ok(app.path().app_local_data_dir().map_err(|_|err("docs_storage"))?.join("DocumentCopies"))}
#[derive(Clone,Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
pub struct AppDocumentBackup{id:String,bundle_id:String,created:String,files:usize,bytes:u64}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub struct RestoreReport{restored:usize,skipped:usize}
async fn load_record(folder:&Path)->Result<AppDocumentBackup,AppError>{
    if !regular_path(folder)||!folder.is_dir(){return Err(err("docs_storage"));}
    let path=folder.join("copy.json");
    if !regular_path(&path)||!tokio::fs::metadata(&path).await.is_ok_and(|m|m.is_file()&&m.len()<8192){return Err(err("docs_invalid"));}
    let data=tokio::fs::read(path).await.map_err(|_|err("docs_invalid"))?;
    let record:AppDocumentBackup=serde_json::from_slice(&data).map_err(|_|err("docs_invalid"))?;
    if !valid_id(&record.id)||folder.file_name().and_then(|v|v.to_str())!=Some(record.id.as_str())||!valid_bundle(&record.bundle_id)||record.bytes>MAX_BYTES||record.files==0||record.files>MAX_ENTRIES{return Err(err("docs_invalid"));}
    Ok(record)
}
#[tauri::command]
pub async fn list_app_document_backups(app:AppHandle)->Result<Vec<AppDocumentBackup>,AppError>{
    let parent=root(&app)?;
    if !parent.exists(){return Ok(vec![]);}
    if !regular_path(&parent){return Err(err("docs_storage"));}
    let mut entries=tokio::fs::read_dir(parent).await.map_err(|_|err("docs_storage"))?;
    let mut result=vec![];
    while let Some(entry)=entries.next_entry().await.map_err(|_|err("docs_storage"))?{
        if result.len()>=2000{break;}
        if let Ok(record)=load_record(&entry.path()).await{result.push(record);}
    }
    result.sort_by(|a,b|b.created.cmp(&a.created));Ok(result)
}

#[tauri::command]
pub async fn create_app_document_backup(app:AppHandle,device_state:State<'_,DeviceInfoMutex>,state:State<'_,BackupState>,expected_udid:String,bundle_id:String)->Result<AppDocumentBackup,AppError>{
    if !valid_bundle(&bundle_id){return Err(err("docs_invalid"));}
    let token=state.begin()?;
    let result=async{
        let parent=root(&app)?;
        tokio::fs::create_dir_all(&parent).await.map_err(|_|err("docs_storage"))?;
        if !regular_path(&parent){return Err(err("docs_storage"));}
        let id=uuid::Uuid::new_v4().to_string();
        let partial=parent.join(format!("{id}.partial"));
        tokio::fs::create_dir(&partial).await.map_err(|_|err("docs_storage"))?;
        state.phase("documents");
        let operation=async{
            let report=export_documents_impl(&device_state,expected_udid,bundle_id.clone(),partial.to_string_lossy().into_owned(),Some(&state)).await.map_err(|e|{
                let code=e.to_string();
                if code.contains("does not expose")||code.contains("does not permit"){err("docs_unavailable")}else if code.contains("unavailable"){err("docs_connection")}else{err("docs_failed")}
            })?;
            if report.files==0{return Err(err("docs_empty"));}
            let exported=PathBuf::from(report.folder);
            if exported.parent()!=Some(partial.as_path())||!regular_path(&exported){return Err(err("docs_invalid"));}
            let documents=exported.join("Documents");
            if !regular_path(&documents)||!documents.is_dir(){return Err(err("docs_invalid"));}
            tokio::fs::rename(documents,partial.join("Documents")).await.map_err(|_|err("docs_storage"))?;
            tokio::fs::remove_dir_all(exported).await.map_err(|_|err("docs_storage"))?;
            let record=AppDocumentBackup{id:id.clone(),bundle_id,created:chrono::Utc::now().to_rfc3339(),files:report.files,bytes:report.bytes};
            let data=serde_json::to_vec_pretty(&record).map_err(|_|err("docs_storage"))?;
            tokio::fs::write(partial.join("copy.json"),data).await.map_err(|_|err("docs_storage"))?;
            Ok(record)
        };
        let outcome=tokio::select!{
            _=token.cancelled()=>Err(err("backup_cancelled")),
            v=operation=>v,
        };
        match outcome{
            Ok(record)=>{if tokio::fs::rename(&partial,parent.join(&id)).await.is_err(){let _=tokio::fs::remove_dir_all(&partial).await;return Err(err("docs_storage"));}Ok(record)}
            Err(e)=>{let _=tokio::fs::remove_dir_all(&partial).await;Err(e)}
        }
    }.await;
    state.finish();result
}

async fn remote_exists(afc:&mut AfcClient,path:&str)->Result<Option<String>,AppError>{
    match afc.get_file_info_raw(path.to_string()).await{
        Ok(info)=>Ok(Some(info.get("st_ifmt").cloned().ok_or_else(||err("docs_restore_failed"))?)),
        Err(IdeviceError::Afc(AfcError::ObjectNotFound))=>Ok(None),
        Err(_)=>Err(err("docs_restore_failed")),
    }
}

// Preflight the entire local tree before connecting; never follow links or restore arbitrary paths.
async fn collect_files(base:&Path,record:&AppDocumentBackup)->Result<Vec<(String,PathBuf,u64)>,AppError>{
    if !regular_path(base)||!base.is_dir(){return Err(err("docs_invalid"));}
    let mut pending=vec![(base.to_path_buf(),String::new(),0usize)];
    let mut entries=0usize;let mut total=0u64;let mut files=vec![];
    while let Some((folder,relative,depth))=pending.pop(){
        if depth>64{return Err(err("docs_invalid"));}
        let mut rd=tokio::fs::read_dir(folder).await.map_err(|_|err("docs_invalid"))?;
        while let Some(entry)=rd.next_entry().await.map_err(|_|err("docs_invalid"))?{
            entries+=1;
            let name=entry.file_name().into_string().map_err(|_|err("docs_invalid"))?;
            let path=entry.path();
            if entries>MAX_ENTRIES||!valid_component(&name)||!regular_path(&path){return Err(err("docs_invalid"));}
            let rel=if relative.is_empty(){name}else{format!("{relative}/{name}")};
            let meta=tokio::fs::symlink_metadata(&path).await.map_err(|_|err("docs_invalid"))?;
            if meta.is_dir(){pending.push((path,rel,depth+1));}
            else if meta.is_file(){total=total.checked_add(meta.len()).ok_or_else(||err("docs_invalid"))?;if total>MAX_BYTES{return Err(err("docs_invalid"));}files.push((rel,path,meta.len()));}
            else{return Err(err("docs_invalid"));}
        }
    }
    if record.files!=files.len()||record.bytes!=total{return Err(err("docs_invalid"));}
    Ok(files)
}

#[tauri::command]
pub async fn restore_app_documents(app:AppHandle,device_state:State<'_,DeviceInfoMutex>,state:State<'_,BackupState>,expected_udid:String,bundle_id:String,backup_id:String)->Result<RestoreReport,AppError>{
    if !valid_id(&backup_id)||!valid_bundle(&bundle_id){return Err(err("docs_invalid"));}
    let token=state.begin()?;
    let result=async{
        let parent=root(&app)?;
        if !regular_path(&parent){return Err(err("docs_storage"));}
        let folder=parent.join(backup_id);
        let record=load_record(&folder).await?;
        if record.bundle_id!=bundle_id{return Err(err("docs_invalid"));}
        let files=collect_files(&folder.join("Documents"),&record).await?;
        let device=device_state.lock().map_err(|_|err("backup_device_changed"))?.as_ref().map(|d|d.info.clone()).ok_or(AppError::NoDeviceSelected)?;
        if device.udid!=expected_udid{return Err(err("backup_device_changed"));}
        let provider=get_provider(&device).await.map_err(|_|err("docs_unavailable"))?;
        let mut proxy=InstallationProxyClient::connect(&provider).await.map_err(|_|err("docs_unavailable"))?;
        let apps=proxy.get_apps(Some("User"),Some(vec![bundle_id.clone()])).await.map_err(|_|err("docs_unavailable"))?;
        let info=apps.get(&bundle_id).and_then(|v|v.as_dictionary()).ok_or_else(||err("docs_unavailable"))?;
        if info.get("IsDemotedApp").and_then(|v|v.as_boolean())==Some(true){return Err(err("docs_unavailable"));}
        drop(proxy);
        let mut afc=HouseArrestClient::connect(&provider).await.map_err(|_|err("docs_unavailable"))?.vend_documents(bundle_id).await.map_err(|_|err("docs_unavailable"))?;
        state.phase("restoring");
        let mut restored=0;let mut skipped=0;
        for (relative,local,size) in files{
            if token.is_cancelled(){return Err(err("docs_restore_cancelled"));}
            if device_state.lock().map_err(|_|err("backup_device_changed"))?.as_ref().is_none_or(|d|d.info.udid!=expected_udid){return Err(err("backup_device_changed"));}
            let mut dir="/Documents".to_string();
            let parts:Vec<&str>=relative.split('/').collect();
            for component in &parts[..parts.len()-1]{
                dir.push('/');dir.push_str(component);
                match remote_exists(&mut afc,&dir).await?{
                    Some(t) if t=="S_IFDIR"=>(),
                    None=>{afc.mk_dir(dir.clone()).await.map_err(|_|err("docs_restore_failed"))?;},
                    _=>return Err(err("docs_restore_conflict")),
                }
            }
            let target=format!("/Documents/{relative}");
            if remote_exists(&mut afc,&target).await?.is_some(){skipped+=1;continue;}
            let temp=format!("{dir}/.iosbox-{}.partial",uuid::Uuid::new_v4());
            let transfer=tokio::time::timeout(Duration::from_secs(900),async{
                if !regular_path(&local){return Err(err("docs_invalid"));}
                let mut input=tokio::fs::File::open(local).await.map_err(|_|err("docs_invalid"))?;
                let mut output=afc.open(temp.clone(),AfcFopenMode::WrOnly).await.map_err(|_|err("docs_restore_failed"))?;
                let mut buf=vec![0u8;256*1024];let mut transferred=0u64;
                loop{
                    if token.is_cancelled(){return Err(err("docs_restore_cancelled"));}
                    let n=input.read(&mut buf).await.map_err(|_|err("docs_invalid"))?;
                    if n==0{break;}
                    transferred+=n as u64;
                    if transferred>size{return Err(err("docs_invalid"));}
                    output.write_entire(&buf[..n]).await.map_err(|_|err("docs_restore_failed"))?;
                    state.add_bytes(n as u64);
                }
                output.close().await.map_err(|_|err("docs_restore_failed"))?;
                if transferred!=size{return Err(err("docs_invalid"));}
                // Link creation is atomic and refuses an existing destination. No rename/overwrite fallback.
                match afc.link(temp.clone(),target.clone(),LinkType::Hardlink).await{
                    Ok(())=>Ok(true),
                    Err(IdeviceError::Afc(AfcError::ObjectExists))=>Ok(false),
                    Err(_)=>Err(err("docs_restore_link_unsupported")),
                }
            }).await;
            let _=tokio::time::timeout(Duration::from_secs(3),afc.remove(temp)).await;
            match transfer{
                Ok(Ok(true))=>restored+=1,
                Ok(Ok(false))=>skipped+=1,
                Ok(Err(e))=>return Err(e),
                Err(_)=>return Err(err("docs_restore_failed")),
            }
        }
        Ok(RestoreReport{restored,skipped})
    }.await;
    state.finish();result
}

#[cfg(test)]
mod tests{
    use super::*;
    #[tokio::test]
    async fn rejects_empty_document_backup(){
        let folder=std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        tokio::fs::create_dir(&folder).await.unwrap();
        let record=AppDocumentBackup{id:folder.file_name().unwrap().to_string_lossy().into_owned(),bundle_id:"com.example.app".into(),created:"2027-01-02T00:00:00Z".into(),files:0,bytes:0};
        tokio::fs::write(folder.join("copy.json"),serde_json::to_vec(&record).unwrap()).await.unwrap();
        let result=load_record(&folder).await;
        let _=tokio::fs::remove_dir_all(&folder).await;
        assert!(result.is_err());
    }
    #[test]fn validates_ids(){assert!(valid_bundle("com.example.app"));assert!(!valid_bundle("../secret"));assert!(!valid_id("../copy"));}
}
