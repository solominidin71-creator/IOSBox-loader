import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import { FiGrid, FiRefreshCw, FiSearch, FiSave } from "react-icons/fi";
import type { DeviceInfo } from "../Device";
import "./InstalledApps.css";

type InstalledApp = {
  bundleId: string;
  name: string;
  version: string | null;
  build: string | null;
  offloaded: boolean | null;
  backupEligible: boolean | null;
};

export function InstalledApps({ device, onBackupActive }: { device: DeviceInfo; onBackupActive:(active:boolean)=>void }) {
  const { t } = useTranslation();
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [icons, setIcons] = useState<Record<string,string>>({});
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [onlyOffloaded, setOnlyOffloaded] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [exportMessage, setExportMessage] = useState<{ok:boolean; text:string} | null>(null);

  useEffect(() => {
    let active = true;
    const createdUrls: string[] = [];
    setIcons({});
    setStatus("loading");
    setApps([]);
    invoke<InstalledApp[]>("list_installed_apps", { expectedUdid: device.udid })
      .then(async (result) => {
        if (!active) return;
        setApps(result);
        setStatus("ready");
        // Request local PNGs in small batches without delaying the app list.
        const ids = result.map(app => app.bundleId).filter(id => /^[A-Za-z0-9._-]{1,255}$/.test(id));
        for (let i=0; active && i<ids.length; i+=12) {
          try {
            const batch = await invoke<Record<string,number[]>>("get_installed_app_icons", {expectedUdid:device.udid,bundleIds:ids.slice(i,i+12)});
            if (!active) break;
            const next: Record<string,string> = {};
            for (const [id,bytes] of Object.entries(batch)) {
              if (!ids.slice(i,i+12).includes(id) || !bytes.length) continue;
              const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:"image/png"}));
              createdUrls.push(url);
              next[id] = url;
            }
            setIcons(previous => ({...previous,...next}));
            // If every icon fails in the first batch, don't hammer an unavailable service.
            if (i===0 && Object.keys(next).length===0) break;
          } catch { break; }
        }
      })
      .catch(() => {
        if (active) setStatus("error");
      });
    return () => { active = false; createdUrls.forEach(url => URL.revokeObjectURL(url)); };
  }, [device.udid, refresh]);

  const filtered = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return apps.filter(app =>
      (!onlyOffloaded || app.offloaded === true) &&
      [app.name, app.bundleId, app.version, app.build].some(value =>
        value?.toLocaleLowerCase().includes(term)
      )
    );
  }, [apps, query, onlyOffloaded]);

  const exportDocuments = async (app: InstalledApp) => {
    if (exporting || app.offloaded === true || app.backupEligible === false) return;
    setExporting(app.bundleId); onBackupActive(true); setExportMessage(null);
    try {
      const directory = await open({directory:true,multiple:false});
      if (typeof directory !== "string") return;
      const report = await invoke<{folder:string;files:number;bytes:number}>("export_app_documents", {expectedUdid:device.udid,bundleId:app.bundleId,directory});
      setExportMessage({ok:true,text:t("installed_apps.export_done",{files:report.files,folder:report.folder})});
    } catch { setExportMessage({ok:false,text:t("installed_apps.export_failed")}); }
    finally { setExporting(null); onBackupActive(false); }
  };

  const offloaded = apps.filter(app => app.offloaded === true).length;
  return (
    <section className="installed-apps">
      <header className="installed-apps-header">
        <div>
          <h2>{t("installed_apps.title")}</h2>
          <p>{device.name} · {device.productType?.startsWith("iPad") ? "iPadOS" : "iOS"} {device.version}</p>
        </div>
        <button type="button" disabled={status === "loading" || !!exporting} onClick={() => setRefresh(n => n + 1)}>
          <FiRefreshCw aria-hidden="true" /> {t("common.refresh")}
        </button>
      </header>
      <div className="installed-apps-toolbar">
        <label className="installed-apps-search">
          <FiSearch aria-hidden="true" />
          <input type="search" value={query} onChange={e => setQuery(e.target.value)}
            aria-label={t("installed_apps.search")} placeholder={t("installed_apps.search")} />
        </label>
        <label className="installed-apps-filter">
          <input type="checkbox" checked={onlyOffloaded} onChange={e => setOnlyOffloaded(e.target.checked)} />
          {t("installed_apps.offloaded_only")}
        </label>
      </div>
      {exportMessage && <p className="documents-export-message" role={exportMessage.ok ? "status" : "alert"}>{exportMessage.text}</p>}
      {exporting && <p role="status">{t("installed_apps.export_running")}</p>}
      {status === "ready" && <p className="installed-apps-summary" role="status">
        {t("installed_apps.count", { shown: filtered.length, total: apps.length })} · {t("installed_apps.offloaded_count", { count: offloaded })}
      </p>}
      {status === "loading" && <p role="status">{t("installed_apps.loading")}</p>}
      {status === "error" && <p role="alert">{t("installed_apps.error")}</p>}
      {status === "ready" && filtered.length === 0 && <p role="status">{t("installed_apps.empty")}</p>}
      {status === "ready" && filtered.length > 0 && <ul className="store-app-grid" aria-label={t("installed_apps.title")}>
        {filtered.map(app => <li key={app.bundleId} className="store-app-card">
          <div className="store-card-main">
          <span className="store-app-icon">{icons[app.bundleId] ? <img src={icons[app.bundleId]} alt="" loading="lazy"/> : <FiGrid aria-hidden="true" />}</span>
          <div className="installed-app-info">
            <strong>{app.name}</strong>
            <span className="installed-app-version">{t("version")} {app.version ?? app.build ?? "—"}
              {app.version && app.build && app.build !== app.version ? ` (${app.build})` : ""}
            </span>
          </div></div>
          <div className="store-card-meta">
            <span className={app.offloaded === true ? "installed-app-offloaded" : ""}>
              {t(app.offloaded === true ? "installed_apps.offloaded" : app.offloaded === false ? "installed_apps.installed" : "installed_apps.status_unknown")}
            </span>
            <span>{t(app.backupEligible === true ? "installed_apps.backup_eligible" : app.backupEligible === false ? "installed_apps.backup_unavailable" : "installed_apps.backup_unknown")}</span>
          </div>
          <details className="store-card-details"><summary>{t("common.more_details")}</summary><span className="installed-app-bundle">{app.bundleId}</span></details>
          <div className="store-row-actions"><button title={t("installed_apps.export_notice")} disabled={!!exporting || app.offloaded === true || app.backupEligible === false} onClick={()=>exportDocuments(app)}><FiSave aria-hidden="true"/>{t("installed_apps.export_documents")}</button></div>
        </li>)}
      </ul>}
      <p className="installed-apps-note">{t("installed_apps.export_notice")}</p>
    </section>
  );
}
