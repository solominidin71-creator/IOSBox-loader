import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { FiGrid, FiRefreshCw, FiSearch } from "react-icons/fi";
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

export function InstalledApps({ device }: { device: DeviceInfo }) {
  const { t } = useTranslation();
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [onlyOffloaded, setOnlyOffloaded] = useState(false);

  useEffect(() => {
    let active = true;
    setStatus("loading");
    setApps([]);
    invoke<InstalledApp[]>("list_installed_apps", { expectedUdid: device.udid })
      .then((result) => {
        if (!active) return;
        setApps(result);
        setStatus("ready");
      })
      .catch(() => {
        if (active) setStatus("error");
      });
    return () => { active = false; };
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

  const offloaded = apps.filter(app => app.offloaded === true).length;
  return (
    <section className="installed-apps">
      <header className="installed-apps-header">
        <div>
          <h2>{t("installed_apps.title")}</h2>
          <p>{device.name} · {device.productType?.startsWith("iPad") ? "iPadOS" : "iOS"} {device.version}</p>
        </div>
        <button type="button" disabled={status === "loading"} onClick={() => setRefresh(n => n + 1)}>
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
      {status === "ready" && <p className="installed-apps-summary" role="status">
        {t("installed_apps.count", { shown: filtered.length, total: apps.length })} · {t("installed_apps.offloaded_count", { count: offloaded })}
      </p>}
      {status === "loading" && <p role="status">{t("installed_apps.loading")}</p>}
      {status === "error" && <p role="alert">{t("installed_apps.error")}</p>}
      {status === "ready" && filtered.length === 0 && <p role="status">{t("installed_apps.empty")}</p>}
      {status === "ready" && filtered.length > 0 && <ul className="installed-apps-list" aria-label={t("installed_apps.title")}>
        {filtered.map(app => <li key={app.bundleId} className="installed-app-row">
          <span className="installed-app-symbol"><FiGrid aria-hidden="true" /></span>
          <div className="installed-app-info">
            <strong>{app.name}</strong>
            <span className="installed-app-bundle">{app.bundleId}</span>
            <span className="installed-app-version">{t("version")} {app.version ?? app.build ?? "—"}
              {app.version && app.build && app.build !== app.version ? ` (${app.build})` : ""}
            </span>
          </div>
          <div className="installed-app-meta">
            <span className={app.offloaded === true ? "installed-app-offloaded" : ""}>
              {t(app.offloaded === true ? "installed_apps.offloaded" : app.offloaded === false ? "installed_apps.installed" : "installed_apps.status_unknown")}
            </span>
            <span>{t(app.backupEligible === true ? "installed_apps.backup_eligible" : app.backupEligible === false ? "installed_apps.backup_unavailable" : "installed_apps.backup_unknown")}</span>
          </div>
        </li>)}
      </ul>}
      <p className="installed-apps-note">{t("installed_apps.read_only")}</p>
    </section>
  );
}
