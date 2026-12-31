import { useEffect, useMemo, useState } from "react";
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

type StoreReply = {
  status: "signed_out" | "signed_in" | "two_factor" | "ok" | "error";
  email?: string | null;
  errorCode?: string | null;
  apps?: PurchasedApp[] | null;
  page?: number | null;
  total?: number | null;
  count?: number | null;
};
const appKey = (app: PurchasedApp) => app.id ? "id:" + app.id : "bundle:" + app.bundleId;

export function PurchaseHistory({ device, primaryEmail }: { device: DeviceInfo | null; primaryEmail: string | null }) {
  const { t } = useTranslation();
  const [apps, setApps] = useState<PurchasedApp[] | null>(null);
  const [source, setSource] = useState<"import" | "live">("import");
  const [account, setAccount] = useState<string | null>(null);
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
      <button disabled={busy || checking} onClick={load}><FiUpload aria-hidden="true"/> {t("purchase_history.import")}</button>
    </header>
    <div className="purchase-history-account">
      {checking ? <p role="status">{t("purchase_history.connecting")}</p> : account ? <div className="purchase-history-account-row">
        <div><strong>{t("purchase_history.account_connected")}</strong><p>{account}</p></div>
        <button type="button" disabled={busy || checking} onClick={() => refreshLive(1)}>{t("purchase_history.load_live")}</button>
        <button type="button" disabled={busy || checking} onClick={logout}>{t("purchase_history.logout")}</button>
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
          <button type="submit" disabled={busy || checking}>{t(twoFactor ? "purchase_history.verify" : "purchase_history.sign_in")}</button>
          {twoFactor && <button type="button" disabled={busy} onClick={logout}>{t("common.cancel")}</button>}
        </div>
      </form>}
    </div>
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
        <button disabled={!device || busy} onClick={compare}><FiRefreshCw aria-hidden="true"/> {t("purchase_history.compare")}</button>
        {installed && <label className="installed-apps-filter"><input type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)}/>{t("purchase_history.missing_only")}</label>}
      </div>
      <p role="status" className="installed-apps-summary">{t("installed_apps.count", { shown: filtered.length, total: apps.length })}
        {source === "live" && " · " + t("purchase_history.live_total", { loaded: apps.length, total })}
      </p>
      {filtered.length === 0 && <p>{t("installed_apps.empty")}</p>}
      <ul className="installed-apps-list" aria-label={t("purchase_history.title")}>
        {filtered.map(app => <li key={appKey(app)} className="installed-app-row">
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
      {source === "live" && hasMore && <button type="button" disabled={busy} onClick={() => refreshLive(page + 1)}>{t("purchase_history.more")}</button>}
      <p className="installed-apps-note">{t(source === "live" ? "purchase_history.live_notice" : "purchase_history.imported_notice")}</p>
    </>}
  </section>;
}
