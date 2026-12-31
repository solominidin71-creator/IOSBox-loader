import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FiBookOpen, FiUpload, FiSearch, FiRefreshCw } from "react-icons/fi";
import { useTranslation } from "react-i18next";
import type { DeviceInfo } from "../Device";
import "./InstalledApps.css";

type PurchasedApp = {
  id: string | null;
  bundleId: string | null;
  name: string;
  version: string | null;
  purchaseDate: string | null;
  kind: string | null;
};

export function PurchaseHistory({ device }: { device: DeviceInfo | null }) {
  const { t } = useTranslation();
  const [apps, setApps] = useState<PurchasedApp[] | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [comparison, setComparison] = useState<{ udid: string; installed: Set<string> } | null>(null);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const installed = comparison?.udid === device?.udid ? comparison?.installed : undefined;
  const filtered = useMemo(() => (apps ?? []).filter(app =>
    (!onlyMissing || !installed || (!!app.bundleId && !installed.has(app.bundleId))) &&
    [app.name, app.bundleId, app.id, app.version].some(value =>
      value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    )), [apps, query, installed, onlyMissing]);

  const load = async () => {
    setError("");
    setBusy(true);
    try {
      const file = await open({ multiple: true, filters: [{name: "JSON", extensions: ["json", "jsonl"]}] });
      if (!file) return;
      const result = await invoke<PurchasedApp[]>("import_purchase_history", { paths: Array.isArray(file) ? file : [file] });
      setApps(result);
      setOnlyMissing(false);
    } catch { setError(t("purchase_history.import_error")); }
    finally { setBusy(false); }
  };

  const compare = async () => {
    if (!device) return;
    setError("");
    setBusy(true);
    setComparison(null);
    setOnlyMissing(false);
    try {
      const list = await invoke<{bundleId: string}[]>("list_installed_apps", { expectedUdid: device.udid });
      setComparison({ udid: device.udid, installed: new Set(list.map(app => app.bundleId)) });
    } catch { setError(t("installed_apps.error")); }
    finally { setBusy(false); }
  };

  return <section className="installed-apps purchase-history">
    <header className="installed-apps-header">
      <div>
        <h2>{t("purchase_history.title")}</h2>
        <p>{t("purchase_history.local_only")}</p>
      </div>
      <button disabled={busy} onClick={load}><FiUpload aria-hidden="true"/> {t("purchase_history.import")}</button>
    </header>
    <details className="purchase-history-help" open={apps === null ? true : undefined}>
      <summary>{t("purchase_history.how")}</summary>
      <p>{t("purchase_history.instructions")}</p>
      <code>ipatool auth login</code>
      <code>ipatool list-purchases --platform iphone --max-results 100 --page 1 --format json &gt; history-1.json</code>
      <p>{t("purchase_history.pages")}</p>
      <button onClick={async () => {
        try { await openUrl("https://github.com/majd/ipatool/releases/tag/v2.6.0"); }
        catch { setError(t("app.open_link_failed")); }
      }}>{t("purchase_history.helper")}</button>
    </details>
    {busy && <p role="status">{t("purchase_history.loading")}</p>}
    {error && <p role="alert">{error}</p>}
    {apps !== null && <>
      <div className="installed-apps-toolbar">
        <label className="installed-apps-search"><FiSearch aria-hidden="true"/>
          <input type="search" value={query} onChange={e => setQuery(e.target.value)}
            aria-label={t("installed_apps.search")} placeholder={t("installed_apps.search")} />
        </label>
        <button disabled={!device || busy} onClick={compare}><FiRefreshCw aria-hidden="true"/> {t("purchase_history.compare")}</button>
        {installed && <label className="installed-apps-filter"><input type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)}/>{t("purchase_history.missing_only")}</label>}
      </div>
      <p role="status" className="installed-apps-summary">{t("installed_apps.count", { shown: filtered.length, total: apps.length })}</p>
      {filtered.length === 0 && <p>{t("installed_apps.empty")}</p>}
      <ul className="installed-apps-list" aria-label={t("purchase_history.title")}>
        {filtered.map(app => <li key={app.id ? "id:" + app.id : "bundle:" + app.bundleId} className="installed-app-row">
          <span className="installed-app-symbol"><FiBookOpen aria-hidden="true"/></span>
          <div className="installed-app-info">
            <strong>{app.name}</strong>
            <span className="installed-app-bundle">{[app.bundleId, app.id ? "App Store ID: " + app.id : null].filter(Boolean).join(" · ")}</span>
            {app.version && <span>{t("version")} {app.version}</span>}
          </div>
          <div className="installed-app-meta">
            {app.kind && <span>{app.kind}</span>}
            {app.purchaseDate && <span>{app.purchaseDate.slice(0, 10)}</span>}
            {installed && <span>{t(!app.bundleId ? "installed_apps.status_unknown" : installed.has(app.bundleId) ? "installed_apps.installed" : "purchase_history.not_installed")}</span>}
          </div>
        </li>)}
      </ul>
      <p className="installed-apps-note">{t("purchase_history.imported_notice")}</p>
    </>}
  </section>;
}
