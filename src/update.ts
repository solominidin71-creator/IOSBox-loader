import { invoke } from "@tauri-apps/api/core";
import { check } from "@tauri-apps/plugin-updater";
import { ask } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { toast } from "sonner";
import i18n from "./i18next";

let checking = false;
let announcedVersion:string|null=null;
export async function checkForUpdates(manual = false, blocked: () => boolean = () => true, onNotice?: (kind:"success"|"warning"|"info",title:string,detail?:string)=>void) {
  if (checking) return;
  checking = true;
  try {
    if (!await invoke<boolean>("iosbox_updater_available")) {
      if (manual) toast.info(i18n.t("update.not_configured"));
      return;
    }
    if (manual && blocked()) { toast.info(i18n.t("update.busy")); return; }
    const update = await check();
    if (!update) {
      announcedVersion=null;
      if (manual) {toast.success(i18n.t("update.current"));onNotice?.("success",i18n.t("update.current"));}
      return;
    }
    if(announcedVersion!==update.version||manual){onNotice?.("info",i18n.t("update.available_notice",{version:update.version}));announcedVersion=update.version;}
    if (!manual) {
      toast.info(i18n.t("update.available_notice", {version:update.version}));
      return;
    }
    if (!await ask(i18n.t("update.new_version_available", {version:update.version}))) return;
    if (blocked()) { toast.info(i18n.t("update.busy")); return; }
    await toast.promise(update.downloadAndInstall(), {
      loading: i18n.t("update.updating"),
      success: i18n.t("update.downloaded_restarting"),
      error: i18n.t("update.failed_safe"),
    }).unwrap();
    await relaunch();
  } catch {
    if (manual) {toast.error(i18n.t("update.failed_safe"));onNotice?.("warning",i18n.t("update.failed_safe"));}
  } finally { checking = false; }
}
