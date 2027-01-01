import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FiBookOpen, FiUpload, FiSearch, FiRefreshCw, FiDownload, FiSmartphone, FiGlobe } from "react-icons/fi";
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
  iconUrl?: string | null;
  artist?: string | null;
};

type StoreReply = {
  status: "signed_out" | "signed_in" | "two_factor" | "ok" | "error";
  email?: string | null;
  country?: string | null;
  errorCode?: string | null;
  apps?: PurchasedApp[] | null;
  page?: number | null;
  total?: number | null;
  count?: number | null;
};
const appKey = (app: PurchasedApp) => app.id ? "id:" + app.id : "bundle:" + app.bundleId;

type DownloadJob = { id: string; name: string; path: string; status: "queued" | "running" | "done" | "failed"; error?: string };
const mobileApp = (app: PurchasedApp) => (app.kind ?? "").split(", ").some(kind => kind === "iphone" || kind === "ipad");
function AppIcon({ app }: { app: PurchasedApp }) {
  const [failed, setFailed] = useState(false);
  return <span className="store-app-icon">{app.iconUrl && !failed ?
    <img src={app.iconUrl} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> :
    <FiBookOpen aria-hidden="true"/>}</span>;
}
export type StoreAuthState = "connecting" | "connected" | "verify" | "required";
export function PurchaseHistory({ device, primaryEmail, onQueueActive, onAuthState }: { device: DeviceInfo | null; primaryEmail: string | null; onQueueActive: (active: boolean) => void; onAuthState: (value: {accountKey:string;status:StoreAuthState}) => void }) {
  const { t } = useTranslation();
  const [apps, setApps] = useState<PurchasedApp[] | null>(null);
  const [source, setSource] = useState<"import" | "live">("import");
  const [account, setAccount] = useState<string | null>(null);
  const [country, setCountry] = useState("");
  const [queue, setQueue] = useState<DownloadJob[]>([]);
  const [choosing, setChoosing] = useState(false);
  const [installChoice, setInstallChoice] = useState<PurchasedApp | null>(null);
  const running = useRef(false);
  const queueActive = queue.some(job => job.status === "queued" || job.status === "running");
  const [email, setEmail] = useState(primaryEmail ?? "");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [twoFactor, setTwoFactor] = useState(false);
  const [checking, setChecking] = useState(true);
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [diagnostic, setDiagnostic] = useState("");
  useEffect(() => { onAuthState({accountKey:primaryEmail ?? "",status:checking || busy && !account && !twoFactor ? "connecting" : account ? "connected" : twoFactor ? "verify" : "required"}); }, [primaryEmail, checking, busy, account, twoFactor, onAuthState]);
  const [comparison, setComparison] = useState<{ udid: string; installed: Set<string> } | null>(null);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const installed = comparison?.udid === device?.udid ? comparison?.installed : undefined;
  const filtered = useMemo(() => (apps ?? []).filter(app =>
    (!onlyMissing || !installed || (!!app.bundleId && !installed.has(app.bundleId))) &&
    [app.name, app.bundleId, app.id, app.version].some(value =>
      value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    )), [apps, query, installed, onlyMissing]);

  const fetchLive = async (target: number) => {
    const reply = await invoke<StoreReply>("appstore_list", { page: target });
    if (reply.status === "signed_out") {
      setAccount(null);
      setApps(null);
      setHasMore(false);
      throw new Error("signed out");
    }
    if (reply.status !== "ok") { setDiagnostic(reply.errorCode ?? "history_failed"); throw new Error("history failed"); }
    const rows = reply.apps ?? [];
    if (reply.country) setCountry(reply.country);
    setSource("live");
    setPage(reply.page ?? target);
    setTotal(reply.total ?? rows.length);
    setHasMore((reply.count ?? rows.length) > 0 && target * 100 < (reply.total ?? 0) && target < 200);
    setApps(previous => {
      const result = new Map<string, PurchasedApp>();
      if (target > 1) for (const app of previous ?? []) result.set(appKey(app), app);
      for (const app of rows) result.set(appKey(app), app);
      return Array.from(result.values());
    });
    if (target === 1) {
      setOnlyMissing(false);
      setComparison(null);
    }
  };

  useEffect(() => {
    let active = true;
    setChecking(true);
    setError("");
    setDiagnostic("");
    setAccount(null);
    setTwoFactor(false);
    invoke<StoreReply>("appstore_status").then(async reply => {
      if (!active) return;
      if (reply.status === "signed_in") {
        setAccount(reply.email || t("purchase_history.account_connected"));
        setCountry(reply.country ?? "");
        setSource("live");
        try { await fetchLive(1); } catch { if (active) setError(t("purchase_history.history_failed")); }
      } else if (reply.status === "two_factor") {
        setEmail(reply.email ?? primaryEmail ?? "");
        setTwoFactor(true);
      } else if (reply.status === "error") {
        setDiagnostic(reply.errorCode ?? "login_failed");
        setError(t("purchase_history.login_failed"));
      }
    }).catch(() => { if (active) { setDiagnostic("bridge_unavailable"); setError(t("purchase_history.live_error")); } })
      .finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, [primaryEmail]);

  const login = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setDiagnostic("");
    try {
      const reply = await invoke<StoreReply>("appstore_login", { email: (primaryEmail ?? email).trim(), password, code });
      if (reply.status === "two_factor") {
        setTwoFactor(true);
        setPassword("");
        setCode("");
        return;
      }
      setPassword("");
      setCode("");
      setTwoFactor(false);
      if (reply.status !== "signed_in") {
        setDiagnostic(reply.errorCode ?? "login_failed");
        setError(t("purchase_history.login_failed"));
        return;
      }
      setAccount(reply.email || t("purchase_history.account_connected"));
        setCountry(reply.country ?? "");
      setApps(null);
      setSource("live");
      setHasMore(false);
      try { await fetchLive(1); } catch { setError(t("purchase_history.history_failed")); }
    } catch {
      setPassword("");
      setCode("");
      setTwoFactor(false);
      setDiagnostic("bridge_unavailable");
      setError(t("purchase_history.live_error"));
    } finally { setBusy(false); }
  };

  useEffect(() => { onQueueActive(queueActive || choosing); }, [queueActive, choosing, onQueueActive]);
  useEffect(() => {
    if (running.current) return;
    const job = queue.find(item => item.status === "queued");
    if (!job) return;
    running.current = true;
    setQueue(previous => previous.map<DownloadJob>(item => item === job ? {...item, status:"running"} : item));
    void invoke<StoreReply>("appstore_download", {id:job.id, path:job.path}).then(reply => {
      running.current = false;
      setQueue(previous => previous.map<DownloadJob>(item => item.path === job.path && item.status === "running" ?
        {...item,status:reply.status === "ok" ? "done" : "failed",error:reply.status === "ok" ? undefined : reply.errorCode ?? "session_expired"} : item));
    }).catch(() => {
      running.current = false;
      setQueue(previous => previous.map<DownloadJob>(item => item.path === job.path && item.status === "running" ?
        {...item,status:"failed",error:"bridge_unavailable"} : item));
    });
  }, [queue]);

  const enqueue = async (app: PurchasedApp) => {
    if (!app.id || !account || source !== "live" || !mobileApp(app)) return;
    onQueueActive(true);
    setChoosing(true);
    try {
      const path = await save({defaultPath:"app-"+app.id+".ipa",filters:[{name:"IPA",extensions:["ipa"]}]});
      if (!path) return;
      const id = app.id;
      setQueue(previous => previous.some(item => item.path === path && (item.status === "running" || item.status === "queued")) ? previous :
        [...previous,{id,name:app.name,path,status:"queued" as const}]);
    } catch { setError(t("purchase_history.download_error")); }
    finally { setChoosing(false); }
  };
  const storeUrl = (app: PurchasedApp) => "https://apps.apple.com/" + (country ? country + "/" : "") + "app/id" + app.id;
  const refreshLive = async (target: number) => {
    setBusy(true);
    setError("");
    setDiagnostic("");
    try { await fetchLive(target); }
    catch { setError(t("purchase_history.history_failed")); }
    finally { setBusy(false); }
  };

  const logout = async () => {
    setBusy(true);
    setError("");
    setDiagnostic("");
    try {
      await invoke("appstore_logout");
      setAccount(null);
      setCountry("");
      setQueue([]);
      setApps(null);
      setPage(0);
      setTotal(0);
      setHasMore(false);
      setComparison(null);
      setOnlyMissing(false);
      setPassword("");
      setCode("");
      setTwoFactor(false);
    } catch { setError(t("purchase_history.live_error")); }
    finally { setBusy(false); }
  };

  const load = async () => {
    setError("");
    setDiagnostic("");
    setBusy(true);
    try {
      const file = await open({ multiple: true, filters: [{name: "JSON", extensions: ["json", "jsonl"]}] });
      if (!file) return;
      const result = await invoke<PurchasedApp[]>("import_purchase_history", { paths: Array.isArray(file) ? file : [file] });
      setApps(result);
      setSource("import");
      setHasMore(false);
      setComparison(null);
      setOnlyMissing(false);
    } catch { setError(t("purchase_history.import_error")); }
    finally { setBusy(false); }
  };

  const compare = async () => {
    if (!device) return;
    setError("");
    setDiagnostic("");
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
        <p>{t("purchase_history.live_subtitle")}</p>
      </div>
      <button disabled={busy || checking || queueActive || choosing} onClick={load}><FiUpload aria-hidden="true"/> {t("purchase_history.import")}</button>
    </header>
    <div className="purchase-history-account">
      {checking ? <p role="status">{t("purchase_history.connecting")}</p> : account ? <div className="purchase-history-account-row">
        <div><strong>{t("purchase_history.account_connected")}</strong><p>{account}</p></div>
        <button type="button" disabled={busy || checking || queueActive || choosing} onClick={() => refreshLive(1)}>{t("purchase_history.load_live")}</button>
        <button type="button" disabled={busy || checking || queueActive || choosing} onClick={logout}>{t("purchase_history.logout")}</button>
      </div> : <form onSubmit={login} autoComplete="off">
        <h3>{t("purchase_history.sign_in")}</h3>
        <p>{t(twoFactor ? "purchase_history.second_factor_notice" : "purchase_history.session_notice")}</p>
        <div className="purchase-history-fields">
          {!twoFactor && <><label>{t("purchase_history.email")}<input type="text" required maxLength={320} autoComplete="off" disabled={busy || checking || !!primaryEmail}
            value={primaryEmail ?? email} onChange={event => setEmail(event.target.value)} /></label>
          <label>{t("purchase_history.password")}<input type="password" required maxLength={1024} autoComplete="off" disabled={busy || twoFactor || checking}
            value={password} onChange={event => setPassword(event.target.value)} /></label></>}
          {twoFactor && <label>{t("purchase_history.code")}<input type="text" required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} disabled={busy}
            value={code} onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0,6))} /></label>}
        </div>
        <div className="purchase-history-account-row">
          <button type="submit" disabled={busy || checking || queueActive || choosing}>{t(twoFactor ? "purchase_history.verify" : "purchase_history.sign_in")}</button>
          {twoFactor && <button type="button" disabled={busy} onClick={logout}>{t("common.cancel")}</button>}
        </div>
      </form>}
    </div>
    {account && <div className="store-country">
      <FiGlobe aria-hidden="true"/> <div><strong>{t("purchase_history.store_country")}</strong><p>{country ? country.toUpperCase() : t("installed_apps.status_unknown")}</p></div>
      <button disabled={queueActive || busy} onClick={() => openUrl("https://account.apple.com/").catch(() => setError(t("app.open_link_failed")))}>{t("purchase_history.change_country")}</button>
    </div>}
    {queue.length > 0 && <section className="store-downloads" aria-label={t("purchase_history.download_queue")}>
      <div className="store-download-title"><strong>{t("purchase_history.download_queue")}</strong><button disabled={queueActive} onClick={() => setQueue([])}>{t("purchase_history.clear_queue")}</button></div>
      {queue.map((job,index) => <div className="store-download-row" key={job.path+index}>
        <span className="store-job-name">{job.name}</span><span className={"store-job-state store-job-"+job.status}>{t("purchase_history.job_"+job.status)}{job.error ? " · "+job.error : ""}</span>
        {job.status === "queued" && <button onClick={() => setQueue(previous => previous.filter(item => item !== job))}>{t("common.cancel")}</button>}
      </div>)}
      {queueActive && <p>{t("purchase_history.keep_open")}</p>}
    </section>}
    {installChoice && <section className="store-install-choice" role="dialog" aria-label={t("purchase_history.on_iphone")}>
      <div className="store-download-title"><strong>{installChoice.name}</strong><button onClick={() => setInstallChoice(null)}>{t("common.cancel")}</button></div>
      <p>{t("purchase_history.install_notice")}</p>
      <button onClick={() => {void openUrl(storeUrl(installChoice)).catch(() => setError(t("app.open_link_failed")));}}>{t("purchase_history.open_store")}</button>
      <button onClick={() => {void navigator.clipboard.writeText(storeUrl(installChoice)).catch(() => setError(t("purchase_history.download_error")));}}>{t("purchase_history.copy_store_link")}</button>
    </section>}
    <details className="purchase-history-help">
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
    {error && <div className="purchase-history-diagnostic" role="alert"><p>{error}</p>{diagnostic && <><p>{t("purchase_history.diagnostic_label")}: <code>{diagnostic}</code></p><button type="button" onClick={() => navigator.clipboard.writeText(diagnostic).catch(() => {})}>{t("common.copy_to_clipboard")}</button></>}</div>}
    {apps !== null && <>
      <div className="installed-apps-toolbar">
        <label className="installed-apps-search"><FiSearch aria-hidden="true"/>
          <input type="search" value={query} onChange={e => setQuery(e.target.value)}
            aria-label={t("installed_apps.search")} placeholder={t("installed_apps.search")} />
        </label>
        <button disabled={!device || busy || queueActive} onClick={compare}><FiRefreshCw aria-hidden="true"/> {t("purchase_history.compare")}</button>
        {installed && <label className="installed-apps-filter"><input type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)}/>{t("purchase_history.missing_only")}</label>}
      </div>
      <p role="status" className="installed-apps-summary">{t("installed_apps.count", { shown: filtered.length, total: apps.length })}
        {source === "live" && " · " + t("purchase_history.live_total", { loaded: apps.length, total })}
      </p>
      {filtered.length === 0 && <p>{t("installed_apps.empty")}</p>}
      <ul className="store-app-grid" aria-label={t("purchase_history.title")}>
        {filtered.map(app => <li key={appKey(app)} className="store-app-card">
          <div className="store-card-main">
          <AppIcon key={app.iconUrl ?? ""} app={app}/>
          <div className="installed-app-info">
            <strong>{app.name}</strong>
            {app.artist && <span>{app.artist}</span>}
            {app.version && <span>{t("version")} {app.version}</span>}
          </div></div>
          <div className="store-card-meta">
            {app.kind && <span>{app.kind}</span>}
            {app.purchaseDate && <span>{app.purchaseDate.slice(0, 10)}</span>}
            {installed && <span>{t(!app.bundleId ? "installed_apps.status_unknown" : installed.has(app.bundleId) ? "installed_apps.installed" : "purchase_history.not_installed")}</span>}
          </div>
          <details className="store-card-details"><summary>{t("common.more_details")}</summary><span className="installed-app-bundle">{[app.bundleId, app.id ? "App Store ID: " + app.id : null].filter(Boolean).join(" · ")}</span></details>
            {source === "live" && app.id && /^\d+$/.test(app.id) && <div className="store-row-actions">
              <button onClick={() => setInstallChoice(app)}><FiSmartphone aria-hidden="true"/>{t("purchase_history.on_iphone")}</button>
              {mobileApp(app) && <button disabled={!account || busy || checking || choosing || queue.some(job => job.id === app.id && (job.status === "queued" || job.status === "running"))} onClick={() => enqueue(app)}><FiDownload aria-hidden="true"/>{t("purchase_history.download")}</button>}
            </div>}
        </li>)}
      </ul>
      {source === "live" && hasMore && <button type="button" disabled={busy || queueActive} onClick={() => refreshLive(page + 1)}>{t("purchase_history.more")}</button>}
      <p className="installed-apps-note">{t(source === "live" ? "purchase_history.live_notice" : "purchase_history.imported_notice")}</p>
    </>}
  </section>;
}
