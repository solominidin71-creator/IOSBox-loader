import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ask, open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { FiBookOpen, FiUpload, FiSearch, FiRefreshCw, FiDownload, FiSmartphone, FiGlobe, FiLayers, FiCheckCircle, FiFilter, FiPause, FiPlay, FiTablet, FiAlertCircle, FiStar } from "react-icons/fi";
import { useTranslation } from "react-i18next";
import { useStore } from "../StoreContext";
import type { DeviceInfo } from "../Device";
import { deviceModelName } from "../deviceModels";
import "./InstalledApps.css";
import { Modal } from "../components/Modal";
import { referenceCatalog, referenceById, referenceGroups, collectionFor } from "../data/referenceCatalog";

type DeviceApp = {bundleId:string;storeId?:string|null;name:string;version?:string|null};
type PurchasedApp = {
  referenceOnly?:boolean;
  id: string | null;
  bundleId: string | null;
  name: string;
  version: string | null;
  purchaseDate: string | null;
  kind: string | null;
  iconUrl?: string | null;
  artist?: string | null;
  genre?: string | null;
};

type StoreVersion = {id:string;displayVersion?:string|null;releaseDate?:string|null;releaseDateEstimated?:boolean;minimumOs?:string|null;latest:boolean};
type StoreReply = {
  status: "signed_out" | "signed_in" | "two_factor" | "ok" | "error";
  email?: string | null;
  country?: string | null;
  errorCode?: string | null;
  apps?: PurchasedApp[] | null;
  page?: number | null;
  total?: number | null;
  count?: number | null;
  versions?: StoreVersion[] | null;
  version?: StoreVersion | null;
  minimumOs?: string | null;
  iconUrl?: string | null;
};
type ProbeResult = {status:"available"|"denied"|"unknown";versions:StoreVersion[];iconUrl?:string|null;error?:string};
const probeResult = (r:StoreReply):ProbeResult => r.status==="ok"&&!!r.versions?.length ? {status:"available",versions:r.versions,iconUrl:r.iconUrl} : {status:r.errorCode==="license_required"?"denied":"unknown",versions:[],error:r.errorCode??(r.status==="signed_out"?"session_expired":"versions_failed")};
const stopProbe = (code?:string) => !!code && (/^apple_http_(?:204|429|403|5\d\d)$/.test(code)||["apple_rate_limit","session_expired","network_request","bridge_unavailable","apple_response","sap_init","sap_sign"].includes(code));
type SortMode = "newest"|"catalog"|"name"|"minimum"|"oldest";
type Compatibility = "compatible"|"incompatible"|"unknown";
const osParts=(value?:string|null)=>value&&/^\d{1,3}(\.\d{1,3}){0,2}$/.test(value)?value.split(".").reduce((n,v,i)=>n+Number(v)*1000**(2-i),0):null;
const compatibility=(minimum?:string|null,device?:string|null):Compatibility=>{
  const a=osParts(minimum),b=osParts(device);return a===null||b===null?"unknown":a<=b?"compatible":"incompatible";
};
const orderKnown=(a:number|null,b:number|null,descending=false)=>a===null?(b===null?0:1):b===null?-1:descending?b-a:a-b;
const versionDate=(v?:StoreVersion)=>v?.releaseDate&&/^\d{4}-\d{2}-\d{2}$/.test(v.releaseDate)&&Number.isFinite(Date.parse(v.releaseDate))?Date.parse(v.releaseDate):null;
const AUTO_METADATA_LIMIT=12;
// Preserve catalogue order for equal keys, but never let undated entries displace dated ones.
const versionSortOrder=(mode:SortMode,a:StoreVersion|undefined,b:StoreVersion|undefined)=>mode==="minimum"?orderKnown(osParts(a?.minimumOs),osParts(b?.minimumOs)):orderKnown(versionDate(a),versionDate(b),mode==="newest");
function VersionFacts({version,deviceOS}:{version?:StoreVersion;deviceOS?:string}){
  const {t}=useTranslation();if(!version)return null;
  const state=compatibility(version.minimumOs,deviceOS);
  return <div className="catalog-version-facts">
    {version.displayVersion&&<span>v{version.displayVersion}{osParts(version.minimumOs)!==null?" · iOS "+version.minimumOs+"+":""}</span>}
    {version.releaseDate&&<span>{t(version.releaseDateEstimated?"reference_catalog.file_date":"reference_catalog.release_date",{date:version.releaseDate})}</span>}
    {deviceOS&&<span className={"catalog-compat-state "+state}>{t("reference_catalog.compat_"+state,{os:deviceOS})}</span>}
  </div>;
}
const appKey = (app: PurchasedApp) => app.id ? "id:" + app.id : "bundle:" + app.bundleId;

type DownloadJob = { id: string; name: string; path: string; status: "queued" | "running" | "done" | "failed"; error?: string; versionId?: string; minimumOs?: string };
const mobileApp = (app: PurchasedApp) => (app.kind ?? "").split(", ").some(kind => kind === "iphone" || kind === "ipad");
function AppIcon({ app }: { app: PurchasedApp }) {
  const [failed, setFailed] = useState(false);
  return <span className="store-app-icon">{app.iconUrl && !failed ?
    <img src={app.iconUrl} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> :
    <FiBookOpen aria-hidden="true"/>}</span>;
}
function RestoreAvailabilityBadge() {
  const {t}=useTranslation();
  return <span className="catalog-restore-badge" title={t("reference_catalog.restore_hint")}><FiCheckCircle aria-hidden="true"/>{t("reference_catalog.restore_available")}</span>;
}
const loginErrorKey=(code?:string|null)=>code==="apple_http_204"?"purchase_history.apple_http_204":code==="apple_http_429"||code==="apple_rate_limit"?"purchase_history.apple_rate_limit":code==="apple_response"?"purchase_history.apple_response":"purchase_history.login_failed";
export type StoreAuthState = "connecting" | "connected" | "verify" | "required";
export type DeviceConnectionStatus = "checking"|"connected"|"disconnected"|"unknown"|"unselected";
export function PurchaseHistory({ device, deviceConnection, primaryEmail, onQueueActive, onAuthState, visible, onNotice, onTutorial }: { onTutorial:()=>void; visible:boolean; device: DeviceInfo | null; deviceConnection:DeviceConnectionStatus; primaryEmail: string | null; onQueueActive: (active: boolean) => void; onAuthState: (value: {accountKey:string;status:StoreAuthState}) => void; onNotice: (kind:"success"|"warning"|"info",title:string,detail?:string)=>void }) {
  const { t } = useTranslation();
  const [apps, setApps] = useState<PurchasedApp[] | null>(null);
  const [source, setSource] = useState<"import" | "live">("import");
  const [account, setAccount] = useState<string | null>(null);
  const [country, setCountry] = useState("");
  const [queue, setQueue] = useState<DownloadJob[]>([]);
  const [queuePaused,setQueuePaused]=useState(false);
  const [favorites,setFavorites]=useStore<string[]>("catalogFavoriteAppIds",[]);
  const [favoritesOnly,setFavoritesOnly]=useState(false);
  const favoriteIds=Array.isArray(favorites)?favorites:[];
  const toggleFavorite=(id?:string|null)=>{if(!id||!/^\d+$/.test(id))return;setFavorites(favoriteIds.includes(id)?favoriteIds.filter(v=>v!==id):[...favoriteIds,id]);};
  const favoriteButton=(id?:string|null)=>id&&/^\d+$/.test(id)?<button type="button" className={"catalog-favorite"+(favoriteIds.includes(id)?" selected":"")} aria-pressed={favoriteIds.includes(id)} title={t(favoriteIds.includes(id)?"reference_catalog.favorite_remove":"reference_catalog.favorite_add")} aria-label={t(favoriteIds.includes(id)?"reference_catalog.favorite_remove":"reference_catalog.favorite_add")} onClick={()=>toggleFavorite(id)}><FiStar aria-hidden="true"/></button>:null;
  const [choosing, setChoosing] = useState(false);
  const [versionApp,setVersionApp]=useState<PurchasedApp|null>(null);
  const [genre,setGenre]=useState("");
  const [referenceGroup,setReferenceGroup]=useState("all");
  const [referenceLimit,setReferenceLimit]=useState(24);
  const [probeResults,setProbeResults]=useState<Record<string,ProbeResult>>({});
  const probeRef=useRef<Record<string,ProbeResult>>({});
  const scanGate=useRef<Promise<void>>(Promise.resolve());
  const [scanPaused,setScanPaused]=useState(false);
  const [scanAll,setScanAll]=useState(false);
  const [availableOnly,setAvailableOnly]=useState(false);
  const [sortMode,setSortMode]=useState<SortMode>("newest");
  const [compatFilter,setCompatFilter]=useState<"all"|Compatibility>("all");
  const [metadataPass,setMetadataPass]=useState(0);
  const [catalogMetadataRunning,setCatalogMetadataRunning]=useState(false);
  const [catalogMetadataError,setCatalogMetadataError]=useState("");
  const attemptedMetadata=useRef(new Set<string>());
  const probeFlight=useRef<{id:string;promise:Promise<StoreReply>}|null>(null);
  const lookUpVersions=(id:string)=>{
    const existing=probeFlight.current;
    if(existing?.id===id)return existing.promise;
    const promise=invoke<StoreReply>("appstore_versions",{id});
    const flight={id,promise};probeFlight.current=flight;
    void promise.then(()=>{if(probeFlight.current===flight)probeFlight.current=null;},()=>{if(probeFlight.current===flight)probeFlight.current=null;});
    return promise;
  };
  const [scanRunning,setScanRunning]=useState(false);
  const [scanError,setScanError]=useState("");
  const [scanGeneration,setScanGeneration]=useState(0);
  const rememberProbe=(id:string,result:ProbeResult)=>{probeRef.current={...probeRef.current,[id]:result};setProbeResults(probeRef.current);};
  const resetProbes=()=>{attemptedMetadata.current.clear();setMetadataPass(0);setCatalogMetadataError("");probeRef.current={};setProbeResults({});setScanError("");setScanGeneration(n=>n+1);};
  const loadAllStop=useRef(false);
  const autoLoaded=useRef(false);
  const [loadingAll,setLoadingAll]=useState(false);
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
  const [comparison, setComparison] = useState<{ udid: string; installed: Set<string>; apps: DeviceApp[] } | null>(null);
  const [onlyMissing, setOnlyMissing] = useState(false);
  const installed = comparison?.udid === device?.udid ? comparison?.installed : undefined;
  const deviceApps = comparison?.udid === device?.udid ? comparison?.apps : undefined;
  const checkedDevice=useRef("");
  const genres=useMemo(()=>Array.from(new Set((apps??[]).map(app=>app.genre).filter((g):g is string=>!!g))).sort((a,b)=>a.localeCompare(b)),[apps]);
  const searchTerm = useMemo(() => {const term=query.trim(); const urlId=term.match(/^https?:\/\/apps\.apple\.com\/[^\s]*\/id(\d+)(?:[?#/]|$)/i);return (urlId?.[1]??term).toLocaleLowerCase();},[query]);
  const filtered = useMemo(() => (apps ?? []).filter(app =>
    (!genre || app.genre===genre) && (referenceGroup==="all" || collectionFor(app.id,app.name)===referenceGroup) &&
    (!onlyMissing || !installed || (!!app.bundleId && !installed.has(app.bundleId))) &&
    [app.name, app.artist, app.bundleId, app.id, app.version, referenceById.get(app.id??"")?.alias].some(value =>
      value?.toLocaleLowerCase().includes(searchTerm)
    )), [apps, searchTerm, installed, onlyMissing, genre,referenceGroup]);
  const unmatched=useMemo(()=>{const loaded=new Set((apps??[]).map(app=>app.id));const term=searchTerm;return referenceCatalog.filter(row=>!loaded.has(row.id)&&(referenceGroup==="all"||row.group===referenceGroup)&&(row.alias.toLocaleLowerCase().includes(term)||row.id.includes(term)));},[apps,searchTerm,referenceGroup]);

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
    const more=(reply.count ?? rows.length) > 0 && target * 100 < (reply.total ?? 0) && target < 200;
    setHasMore(more);
    setApps(previous => {
      const result = new Map<string, PurchasedApp>();
      if (target > 1) for (const app of previous ?? []) result.set(appKey(app), app);
      for (const app of rows) result.set(appKey(app), app);
      return Array.from(result.values());
    });
    if (target === 1) {
      resetProbes();
      autoLoaded.current=false;
      checkedDevice.current="";
      setOnlyMissing(false);
      setComparison(null);
    }
    return more;
  };

  useEffect(() => {
    let active = true;
    setChecking(true);
    resetProbes();setScanPaused(false);setScanAll(false);setAvailableOnly(false);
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
        setError(t(loginErrorKey(reply.errorCode)));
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
        setError(t(loginErrorKey(reply.errorCode)));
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

  useEffect(() => { onQueueActive(queueActive || choosing || !!versionApp || loadingAll); }, [queueActive, choosing, versionApp, loadingAll, onQueueActive]);
  useEffect(()=>()=>{loadAllStop.current=true;},[]);
  useEffect(() => {
    if (running.current||queuePaused) return;
    const job = queue.find(item => item.status === "queued");
    if (!job) return;
    running.current = true;
    setQueue(previous => previous.map<DownloadJob>(item => item === job ? {...item, status:"running"} : item));
    void invoke<StoreReply>("appstore_download", {id:job.id, path:job.path, versionId:job.versionId??null}).then(reply => {
      running.current = false;
      onNotice(reply.status==="ok"?"success":"warning",t(reply.status==="ok"?"notifications.download_done":"notifications.download_failed"),job.name);
      setQueue(previous => previous.map<DownloadJob>(item => item.path === job.path && item.status === "running" ?
        {...item,status:reply.status === "ok" ? "done" : "failed",error:reply.status === "ok" ? undefined : reply.errorCode ?? "session_expired",minimumOs:reply.minimumOs??undefined} : item));
    }).catch(() => {
      running.current = false;
      onNotice("warning",t("notifications.download_failed"),job.name);
      setQueue(previous => previous.map<DownloadJob>(item => item.path === job.path && item.status === "running" ?
        {...item,status:"failed",error:"bridge_unavailable"} : item));
    });
  }, [queue,queuePaused,onNotice,t]);

  const enqueue = async (app: PurchasedApp, selected?:StoreVersion) => {
    if (!app.id || !account || source !== "live" || !mobileApp(app) || (selected && !selected.displayVersion)) return;
    onQueueActive(true);
    setChoosing(true);
    try {
      const path = await save({defaultPath:"app-"+app.id+(selected? "-"+selected.id:"")+".ipa",filters:[{name:"IPA",extensions:["ipa"]}]});
      if (!path) return;
      const id = app.id;
      setQueue(previous => previous.some(item => item.path === path && (item.status === "running" || item.status === "queued")) ? previous :
        [...previous,{id,name:app.name+(selected? " · "+selected.displayVersion:""),path,versionId:selected?.id,status:"queued" as const}]);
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

  const loadAll = async () => {
    if(busy||!account||!hasMore||source!=="live")return;
    setLoadingAll(true);setBusy(true);setError("");setDiagnostic("");loadAllStop.current=false;
    try{
      for(let next=page+1;next<=200&&!loadAllStop.current;next++){
        if(!await fetchLive(next))break;
      }
    }catch{setError(t("purchase_history.history_failed"));}
    finally{setLoadingAll(false);setBusy(false);}
  };
  useEffect(()=>{
    if(!visible||!account||source!=="live"||!hasMore||checking||busy||queueActive||choosing||versionApp||autoLoaded.current)return;
    autoLoaded.current=true;
    void loadAll();
  },[visible,account,source,hasMore,checking,busy,queueActive,choosing,versionApp]);
  const logout = async () => {
    setBusy(true);
    setError("");
    setDiagnostic("");
    try {
      await invoke("appstore_logout");
      resetProbes();setScanPaused(false);setScanAll(false);
      setAccount(null);
      setCountry("");
      setQueue([]);setQueuePaused(false);
      setVersionApp(null);setGenre("");checkedDevice.current="";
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
      const list = await invoke<DeviceApp[]>("list_installed_apps", { expectedUdid: device.udid });
      setComparison({ udid: device.udid, installed: new Set(list.map(app => app.bundleId)), apps:list });
    } catch { setError(t("installed_apps.error")); }
    finally { setBusy(false); }
  };

  useEffect(()=>{
    if(!visible||!device||!account||checking||busy||loadingAll||queueActive||versionApp||checkedDevice.current===device.udid)return;
    checkedDevice.current=device.udid;
    let active=true;
    let completed=false;
    invoke<DeviceApp[]>("list_installed_apps",{expectedUdid:device.udid}).then(list=>{
        completed=true;
        if(active)setComparison({udid:device.udid,installed:new Set(list.map(app=>app.bundleId)),apps:list});
    }).catch(()=>{completed=true;});
    return()=>{active=false;if(!completed&&checkedDevice.current===device.udid)checkedDevice.current="";};
  },[visible,device?.udid,account,checking,busy,loadingAll,queueActive,versionApp]);
  const showReference=(id:string,name:string,bundleId:string|null=null)=>{
    if(!account||source!=="live"||busy||queueActive||choosing)return;
    setVersionApp({id,name,bundleId,version:null,purchaseDate:null,kind:"iphone",referenceOnly:true,iconUrl:probeRef.current[id]?.iconUrl||deviceArtwork[id]||publicArtwork[id]});
  };
  const loadedIds=new Set((apps??[]).map(app=>app.id));
  const loadedBundles=new Set((apps??[]).map(app=>app.bundleId));
  const localCandidates=(deviceApps??[]).filter(app=>!loadedBundles.has(app.bundleId)&&(!app.storeId||(!loadedIds.has(app.storeId)&&!referenceById.has(app.storeId)))&&
      (referenceGroup==="all"||collectionFor(app.storeId??null,app.name)===referenceGroup)&&
      [app.name,app.bundleId,app.storeId,referenceById.get(app.storeId??"")?.alias].some(v=>v?.toLocaleLowerCase().includes(searchTerm)));
  // Only actual Apple responses enter the access cache. Scope changes pause old work.
  const scanIds=useMemo(()=>{
    const ids=unmatched.map(row=>row.id);
    for(const app of deviceApps??[]) {
      if(app.storeId&&/^\d+$/.test(app.storeId)&&!(apps??[]).some(a=>a.id===app.storeId)&&
        (referenceGroup==="all"||collectionFor(app.storeId,app.name)===referenceGroup)&&
        [app.name,app.bundleId,app.storeId,referenceById.get(app.storeId)?.alias].some(v=>v?.toLocaleLowerCase().includes(searchTerm)))ids.push(app.storeId);
    }
    const unique=[...new Set(ids)];
    return referenceGroup==="all"&&!searchTerm&&!scanAll?[]:unique;
  },[unmatched,deviceApps,apps,referenceGroup,searchTerm,scanAll]);
  const [publicArtwork,setPublicArtwork]=useState<Record<string,string>>({});
  const publicArtworkRef=useRef<Record<string,string>>({});
  const artworkCountry=useRef("");
  const artworkIds=useMemo(()=>unmatched.slice(0,referenceGroup==="all"&&!searchTerm?referenceLimit:undefined).map(row=>row.id),[unmatched,referenceGroup,searchTerm,referenceLimit]);
  useEffect(()=>{
    if(artworkCountry.current!==country){artworkCountry.current=country;publicArtworkRef.current={};setPublicArtwork({});}
    if(!visible||!country||!account)return;
    const pending=artworkIds.filter(id=>!Object.prototype.hasOwnProperty.call(publicArtworkRef.current,id));
    let active=true;
    const timer=window.setTimeout(()=>{void (async()=>{
      for(let i=0;active&&i<pending.length;i+=100){
        const ids=pending.slice(i,i+100);
        try{
          const result=await invoke<Record<string,string>>("appstore_catalog_artwork",{ids,country});
          if(!active)return;
          const next={...publicArtworkRef.current};for(const id of ids)next[id]=result[id]??"";
          publicArtworkRef.current=next;setPublicArtwork(next);
        }catch{break;}
      }
    })();},250);
    return()=>{active=false;window.clearTimeout(timer);};
  },[visible,account,country,artworkIds]);
  const [deviceArtwork,setDeviceArtwork]=useState<Record<string,string>>({});
  useEffect(()=>{
    setDeviceArtwork({});
    if(!device||!deviceApps?.length||!visible)return;
    const candidates=deviceApps.filter(a=>!!a.storeId&&referenceById.has(a.storeId));
    let active=true;const urls:string[]=[];
    void (async()=>{for(let i=0;active&&i<candidates.length;i+=12){const batch=candidates.slice(i,i+12);try{const icons=await invoke<Record<string,number[]>>("get_installed_app_icons",{expectedUdid:device.udid,bundleIds:batch.map(a=>a.bundleId)});if(!active)break;const next:Record<string,string>={};for(const app of batch){const bytes=icons[app.bundleId];if(app.storeId&&bytes?.length){const url=URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:"image/png"}));urls.push(url);next[app.storeId]=url;}}setDeviceArtwork(old=>({...old,...next}));}catch{break;}}})();
    return()=>{active=false;urls.forEach(url=>URL.revokeObjectURL(url));};
  },[device?.udid,deviceApps,visible]);
  const scanDone=scanIds.filter(id=>!!probeResults[id]).length;
  const scanFinished=scanIds.length>0&&scanDone===scanIds.length;
  const scanPercent=scanIds.length?Math.round(scanDone*100/scanIds.length):0;
  useEffect(()=>{
    if(!visible||!account||source!=="live"||checking||busy||loadingAll||queueActive||choosing||versionApp||installChoice||scanPaused||!scanIds.some(id=>!probeRef.current[id]))return;
    let cancelled=false;
    const run=scanGate.current.catch(()=>{}).then(async()=>{
      if(cancelled)return;
      setScanRunning(true);
      try {
        let failures=0;
        let metadataRemaining=Math.max(0,AUTO_METADATA_LIMIT-scanIds.filter(id=>attemptedMetadata.current.has(id)).length);
        for(const id of scanIds){
          if(cancelled)break;
          if(probeRef.current[id])continue;
          let result:ProbeResult;
          try {result=probeResult(await lookUpVersions(id));}
          catch {result={status:"unknown",versions:[],error:"bridge_unavailable"};}
          if(cancelled)break;
          if(stopProbe(result.error)){setScanError(result.error??"versions_failed");setScanPaused(true);break;}
          // Read the latest version's date before publishing this scan result. The
          // currently selected sort therefore updates as each checked result arrives.
          const latest=result.status==="available"?result.versions.find(v=>v.latest&&!v.displayVersion):undefined;
          if(latest&&metadataRemaining>0&&!attemptedMetadata.current.has(id)){
            metadataRemaining--;
            attemptedMetadata.current.add(id);
            let metadata:StoreReply;
            await new Promise(resolve=>window.setTimeout(resolve,1500));
            if(cancelled){attemptedMetadata.current.delete(id);break;}
            try{metadata=await invoke<StoreReply>("appstore_version_metadata",{id,versionId:latest.id});}
            catch{metadata={status:"error",errorCode:"bridge_unavailable"};}
            if(cancelled){attemptedMetadata.current.delete(id);break;}
            if(metadata.status==="ok"&&metadata.version?.id===latest.id){
              const version=metadata.version;
              result={...result,versions:result.versions.map(row=>row.id===version.id?version:row)};
            }else if(metadata.status==="signed_out"||stopProbe(metadata.errorCode??undefined)){
              // Keep the confirmed availability, but stop further Apple calls.
              rememberProbe(id,result);
              const code=metadata.errorCode??"session_expired";
              setCatalogMetadataError(code);setScanError(code);setScanPaused(scanIds.some(candidate=>!probeRef.current[candidate]));break;
            }
          }
          rememberProbe(id,result);
          failures=result.status==="unknown"?failures+1:0;
          if(failures>=3){setScanError(result.error??"versions_failed");setScanPaused(true);break;}
          await new Promise(resolve=>window.setTimeout(resolve,1500));
        }
        if(!cancelled&&scanIds.every(id=>!!probeRef.current[id])){
          const available=scanIds.filter(id=>probeRef.current[id]?.status==="available").length;
          const unknown=scanIds.filter(id=>probeRef.current[id]?.status==="unknown").length;
          onNotice(unknown?"info":"success",t("notifications.scan_done"),t("notifications.scan_detail",{checked:scanIds.length,available,unknown}));
        }
      }finally{if(!cancelled)setScanRunning(false);}
    });
    scanGate.current=run;
    return()=>{cancelled=true;setScanRunning(false);};
  },[visible,account,source,checking,busy,loadingAll,queueActive,choosing,versionApp,installChoice,scanPaused,scanIds,scanGeneration,onNotice,t]);
  const availableRefs=unmatched.filter(row=>probeResults[row.id]?.status==="available");
  const availableCount=new Set([...availableRefs.map(row=>row.id),...localCandidates.filter(app=>!!app.storeId&&probeResults[app.storeId]?.status==="available").map(app=>app.storeId)]).size;
  const hasAccessCandidates=unmatched.length>0||localCandidates.some(app=>!!app.storeId);
  const isRestoreAvailable=(id?:string|null)=>!!(source==="live"&&account&&id&&probeResults[id]?.status==="available"&&probeResults[id]?.versions.length);
  const shownReferences=(availableOnly?availableRefs:unmatched).filter(row=>!onlyMissing||!deviceApps?.some(app=>app.storeId===row.id));
  const shownReferenceCount=referenceGroup==="all"&&!searchTerm?referenceLimit:shownReferences.length;
  const shownLocalCandidates=(!onlyMissing&&(referenceGroup!=="all"||!!searchTerm)?localCandidates:[]).filter(app=>!availableOnly||!!app.storeId&&probeResults[app.storeId]?.status==="available");
  const deviceOS=deviceConnection==="connected"?device?.version:undefined;
  const latestFor=(id?:string|null)=>id?probeResults[id]?.versions.find(v=>v.latest):undefined;
  const matchingMetadataIds=scanIds.filter(id=>probeResults[id]?.status==="available"&&latestFor(id)&&!latestFor(id)?.displayVersion);
  // Only enrich confirmed results in the current scan, not the entire purchase library.
  useEffect(()=>{
    if(!visible||!account||source!=="live"||!scanFinished||scanRunning||scanPaused||busy||checking||loadingAll||queueActive||choosing||versionApp||installChoice||catalogMetadataError)return;
    const remaining=Math.max(0,AUTO_METADATA_LIMIT-scanIds.filter(id=>attemptedMetadata.current.has(id)).length);
    const ids=scanIds.filter(id=>!attemptedMetadata.current.has(id)&&probeRef.current[id]?.status==="available"&&probeRef.current[id]?.versions.some(v=>v.latest&&!v.displayVersion)).slice(0,remaining);
    if(!ids.length)return;
    let cancelled=false;
    const run=scanGate.current.catch(()=>{}).then(async()=>{
      if(cancelled)return;setCatalogMetadataRunning(true);
      try{
        for(const id of ids){
          if(cancelled)break;
          const version=probeRef.current[id]?.versions.find(v=>v.latest&&!v.displayVersion);if(!version||attemptedMetadata.current.has(id))continue;
          attemptedMetadata.current.add(id);
          let reply:StoreReply;
          try{reply=await invoke<StoreReply>("appstore_version_metadata",{id,versionId:version.id});}
          catch{reply={status:"error",errorCode:"bridge_unavailable"};}
          if(cancelled){attemptedMetadata.current.delete(id);break;}
          const result=probeRef.current[id];
          if(reply.status==="ok"&&reply.version?.id===version.id&&result?.status==="available"){
            const meta=reply.version;rememberProbe(id,{...result,versions:result.versions.map(v=>v.id===meta.id?meta:v)});
          }else if(reply.status==="signed_out"||stopProbe(reply.errorCode??undefined)){setCatalogMetadataError(reply.errorCode??"session_expired");break;}
          await new Promise(resolve=>window.setTimeout(resolve,1500));
        }
      }finally{if(!cancelled)setCatalogMetadataRunning(false);}
    });
    scanGate.current=run;
    return()=>{cancelled=true;setCatalogMetadataRunning(false);};
  },[visible,account,source,scanFinished,scanRunning,scanPaused,busy,checking,loadingAll,queueActive,choosing,versionApp,installChoice,scanIds,scanGeneration,metadataPass,catalogMetadataError]);
  const entries=[
    ...filtered.map(app=>({kind:"purchase" as const,app,name:app.name,id:app.id})),
    ...shownReferences.map(row=>({kind:"reference" as const,row,name:row.alias,id:row.id})),
    ...shownLocalCandidates.map(local=>({kind:"device" as const,local,name:local.name,id:local.storeId}))
  ].filter(e=>!favoritesOnly||!!e.id&&favoriteIds.includes(e.id)).filter(e=>!deviceOS||compatFilter==="all"||compatibility(latestFor(e.id)?.minimumOs,deviceOS)===compatFilter);
  if(sortMode!=="catalog")entries.sort((a,b)=>{
    const va=latestFor(a.id),vb=latestFor(b.id);
    const diff=sortMode==="name"?a.name.localeCompare(b.name):versionSortOrder(sortMode,va,vb);
    // For equal/unknown date or iOS keys, confirmed availability comes first.
    return diff||(sortMode!=="name"?Number(isRestoreAvailable(b.id))-Number(isRestoreAvailable(a.id)):0);
  });
  let referenceShown=0;
  const visibleEntries=entries.filter(e=>e.kind!=="reference"||referenceShown++<shownReferenceCount);
  const referenceApp=(id:string,name:string,bundleId:string|null=null):PurchasedApp=>({id,name,bundleId,version:null,purchaseDate:null,kind:"iphone",referenceOnly:true,iconUrl:probeResults[id]?.iconUrl||deviceArtwork[id]||publicArtwork[id]});
  const resumeProbe=()=>{setScanError("");setCatalogMetadataError("");setScanPaused(false);setScanGeneration(n=>n+1);};
  const retryUnknown=()=>{for(const id of scanIds){if(probeRef.current[id]?.status==="unknown")delete probeRef.current[id];}probeRef.current={...probeRef.current};setProbeResults(probeRef.current);resumeProbe();};
  return <section className="installed-apps purchase-history">
    <header className="installed-apps-header">
      <div>
        <h2>{t("purchase_history.title")}</h2>
        <p>{t("purchase_history.live_subtitle")}</p>
      </div>
      <div className="catalog-header-actions"><button type="button" onClick={onTutorial}><FiBookOpen aria-hidden="true"/> {t("tutorial.open")}</button><button disabled={busy || checking || queueActive || choosing || scanRunning} onClick={load}><FiUpload aria-hidden="true"/> {t("purchase_history.import")}</button></div>
    </header>
    <div className="purchase-history-account">
      {checking ? <p role="status">{t("purchase_history.connecting")}</p> : account ? <div className="purchase-history-account-row store-session-card">
        <div className="store-session-info"><span className="store-session-check"><FiCheckCircle aria-hidden="true"/></span><div className="store-session-copy"><strong>{t("purchase_history.account_connected")}</strong><p>{account}</p></div></div>
        <div className={"store-session-device "+deviceConnection}>
          <span className="store-session-device-icon">{device?.productType?.startsWith("iPad")?<FiTablet aria-hidden="true"/>:<FiSmartphone aria-hidden="true"/>}</span>
          <div className="store-session-copy">
            {device&&<><strong>{deviceModelName(device.productType)??device.name}</strong><p>{[deviceModelName(device.productType)&&device.name!==deviceModelName(device.productType)?device.name:null,(device.productType?.startsWith("iPad")?"iPadOS":"iOS")+" "+device.version,device.connectionType==="Network"?"Wi-Fi":device.connectionType==="USB"?"USB":null].filter(Boolean).join(" · ")}</p></>}
            <span className="store-device-state" role="status">{deviceConnection==="connected"?<FiCheckCircle aria-hidden="true"/>:deviceConnection==="disconnected"||deviceConnection==="unknown"?<FiAlertCircle aria-hidden="true"/>:null}{t(deviceConnection==="disconnected"&&device?.productType?.startsWith("iPad")?"purchase_history.device_disconnected_ipad":"purchase_history.device_"+deviceConnection)}</span>
          </div>
        </div>
        <div className="store-session-actions"><button type="button" disabled={busy || checking || queueActive || choosing || scanRunning} onClick={() => refreshLive(1)}>{t("purchase_history.load_live")}</button>
        <button type="button" disabled={busy || checking || queueActive || choosing || scanRunning} onClick={logout}>{t("purchase_history.logout")}</button></div>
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
      <div className="store-download-title"><strong>{t("purchase_history.download_queue")}</strong><div className="catalog-header-actions">{queueActive&&<button type="button" aria-pressed={queuePaused} onClick={()=>setQueuePaused(v=>!v)}>{queuePaused?<FiPlay aria-hidden="true"/>:<FiPause aria-hidden="true"/>}{t(queuePaused?"reference_catalog.queue_resume":"reference_catalog.queue_pause")}</button>}<button disabled={queueActive} onClick={() => {setQueue([]);setQueuePaused(false);}}>{t("purchase_history.clear_queue")}</button></div></div>
      {queue.map((job,index) => <div className="store-download-row" key={job.path+index}>
        <span className="store-job-name">{job.name}</span><span className={"store-job-state store-job-"+job.status}>{t("purchase_history.job_"+job.status)}{job.error ? " · "+job.error : ""}{job.minimumOs ? " · iOS "+job.minimumOs+"+" : ""}</span>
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
    {busy && <p role="status">{t("purchase_history.loading")}</p>}
    {error && <div className="purchase-history-diagnostic" role="alert"><p>{error}</p>{diagnostic && <><p>{t("purchase_history.diagnostic_label")}: <code>{diagnostic}</code></p><button type="button" onClick={() => navigator.clipboard.writeText(diagnostic).catch(() => {})}>{t("common.copy_to_clipboard")}</button></>}</div>}
    {apps !== null && <>
      <div className="installed-apps-toolbar">
        <label className="installed-apps-search"><FiSearch aria-hidden="true"/>
          <input type="search" value={query} onChange={e => setQuery(e.target.value)}
            aria-label={t("reference_catalog.search")} placeholder={t("reference_catalog.search")} />
        </label>
        <button disabled={!device || busy || queueActive} onClick={compare}><FiRefreshCw aria-hidden="true"/> {t("purchase_history.compare")}</button>
        {installed && <label className="installed-apps-filter"><input type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)}/>{t("purchase_history.missing_only")}</label>}
      </div>
      <div className="catalog-quick-filters" role="group" aria-label={t("reference_catalog.group")}>
        {referenceGroups.map(g=><button type="button" className={referenceGroup===g?"selected":""} aria-pressed={referenceGroup===g} key={g} onClick={()=>{setReferenceGroup(g);setGenre("");setReferenceLimit(24);setScanAll(false);}}>{t("reference_catalog."+g)}</button>)}
      </div>
      <div className="catalog-controls catalog-library-controls"><div className="catalog-filter-group"><label className="catalog-genre-control"><span>{t("versions.category")}</span><select value={genre} onChange={e=>setGenre(e.target.value)}><option value="">{t("versions.all_categories")}</option>{genres.map(g=><option key={g}>{g}</option>)}</select></label>
        {source==="live"&&account&&hasAccessCandidates&&<button type="button" className={"catalog-availability-filter"+(availableCount>0?" has-available":"")+(availableOnly?" selected":"")} aria-pressed={availableOnly} onClick={()=>setAvailableOnly(v=>!v)}><FiFilter aria-hidden="true"/><span>{t("reference_catalog.available_only")}</span><span className="catalog-filter-count">{availableCount}</span>{availableOnly&&<FiCheckCircle aria-hidden="true"/>}</button>}
      </div>{source==="live"&&hasMore&&!loadingAll&&<button disabled={busy||queueActive} onClick={()=>{autoLoaded.current=true;void loadAll();}}>{t("versions.load_all")}</button>}{loadingAll&&<button onClick={()=>{loadAllStop.current=true;}}>{t("common.cancel")}</button>}</div>
      <div className="catalog-sort-toolbar">
        <button type="button" className={"catalog-favorites-filter"+(favoritesOnly?" selected":"")} aria-pressed={favoritesOnly} onClick={()=>setFavoritesOnly(v=>!v)}><FiStar aria-hidden="true"/> {t("reference_catalog.favorites")} · {favoriteIds.length}</button>
        <label className="catalog-genre-control"><span>{t("reference_catalog.sort")}</span><select value={sortMode} onChange={e=>setSortMode(e.target.value as SortMode)}>{(["newest","catalog","name","minimum","oldest"] as const).map(mode=><option key={mode} value={mode}>{t("reference_catalog.sort_"+mode)}</option>)}</select></label>
        {deviceOS&&<div className="catalog-compat-filters" role="group" aria-label={t("reference_catalog.compatibility")}>{(["all","compatible","incompatible","unknown"] as const).map(mode=><button type="button" className={mode+" "+(compatFilter===mode?"selected":"")} aria-pressed={compatFilter===mode} key={mode} onClick={()=>setCompatFilter(mode)}>{t(mode==="all"?"reference_catalog.all":"reference_catalog.compat_"+mode,{os:deviceOS})}</button>)}</div>}
      </div>
      <p role="status" className="installed-apps-summary">{t(source==="live"?"reference_catalog.purchase_count":"installed_apps.count", { shown: visibleEntries.filter(e=>e.kind==="purchase").length, total: apps.length })}
        {source === "live" && " · " + t("purchase_history.live_total", { loaded: apps.length, total })}
        {source==="live"&&" · "+t("reference_catalog.result_count",{count:visibleEntries.length})}
      </p>
      {source==="live"&&apps.length<total&&<div className="catalog-history-progress" role="status"><p>{t(loadingAll?"reference_catalog.loading_all":"reference_catalog.partial",{loaded:apps.length,total})}</p><progress max={Math.max(total,1)} value={Math.min(apps.length,total)}/></div>}
      {source==="live"&&account&&hasAccessCandidates&&<section className={"catalog-access-status"+(scanFinished&&!scanRunning?" complete":"")} aria-label={t("reference_catalog.auto_title")}>
        <div className="catalog-scan-heading">
          <div className="catalog-scan-identity">
            <span className="catalog-scan-icon">{scanFinished&&!scanRunning?<FiCheckCircle aria-hidden="true"/>:scanRunning?<FiRefreshCw className="catalog-spin" aria-hidden="true"/>:<FiSearch aria-hidden="true"/>}</span>
            <div className="catalog-scan-copy"><strong>{t("reference_catalog.auto_title")}</strong><span>{t(scanFinished&&!scanRunning?"reference_catalog.scan_complete":scanPaused?"reference_catalog.scan_paused":scanRunning?"reference_catalog.scan_running":scanIds.length?"reference_catalog.scan_waiting":"reference_catalog.select_collection")}</span></div>
          </div>
          <div className="catalog-scan-actions">
            <span className={"catalog-scan-found"+(availableCount>0?" has-available":"")}><FiCheckCircle aria-hidden="true"/>{t("reference_catalog.found_count",{count:availableCount})}</span>
            {scanRunning?<button type="button" onClick={()=>setScanPaused(true)}><FiPause aria-hidden="true"/>{t("reference_catalog.pause")}</button>:scanPaused&&!scanFinished?<button type="button" onClick={resumeProbe}><FiPlay aria-hidden="true"/>{t("reference_catalog.resume")}</button>:null}
            {referenceGroup==="all"&&!searchTerm&&!scanAll&&<button type="button" onClick={()=>{setScanAll(true);resumeProbe();}}>{t("reference_catalog.scan_all")}</button>}
            {scanIds.some(id=>probeResults[id]?.status==="unknown")&&!scanRunning&&<button type="button" onClick={retryUnknown}>{t("reference_catalog.retry_unknown")}</button>}
          </div>
        </div>
        {scanIds.length>0&&<div className="catalog-scan-progress"><div className="catalog-scan-numbers"><span>{t("reference_catalog.checked_count",{checked:scanDone,total:scanIds.length})}</span><strong>{scanPercent}%</strong></div><progress aria-label={t("reference_catalog.auto_title")} max={scanIds.length} value={scanDone}/></div>}
        {scanError&&<p role="status">{t("reference_catalog.scan_stopped")} ({scanError})</p>}
      </section>}
      {catalogMetadataRunning&&<p role="status">{t("reference_catalog.metadata_checking")}</p>}
      {catalogMetadataError&&<p role="status">{t("reference_catalog.metadata_stopped")} ({catalogMetadataError})</p>}
      {!catalogMetadataRunning&&scanFinished&&matchingMetadataIds.length>0&&<div className="catalog-controls"><button type="button" disabled={busy||queueActive||scanPaused} onClick={()=>{for(const id of scanIds)attemptedMetadata.current.delete(id);setCatalogMetadataError("");setMetadataPass(n=>n+1);}}>{t("reference_catalog.metadata_more")}</button></div>}
      {visibleEntries.length===0&&!scanRunning&&<p>{t(availableOnly&&hasAccessCandidates&&!scanFinished?"reference_catalog.waiting_results":source==="live"&&apps.length<total?"reference_catalog.search_incomplete":"installed_apps.empty")}</p>}
      <ul className="store-app-grid" aria-label={t("purchase_history.title")}>
        {visibleEntries.map(entry=>{if(entry.kind==="purchase"){const app=entry.app;return <li key={appKey(app)} className={"store-app-card"+(isRestoreAvailable(app.id)?" restore-available":"")}>
          <div className="store-card-main">
          <AppIcon key={app.iconUrl ?? ""} app={app}/>
          <div className="installed-app-info">
            <strong>{app.name}</strong>
            {source==="live"&&<span className="catalog-owned">{t("versions.owned")}</span>}
            {isRestoreAvailable(app.id)&&<RestoreAvailabilityBadge/>}
            {referenceById.has(app.id??"")&&<span>{t("reference_catalog.alias",{name:referenceById.get(app.id??"")?.alias})}</span>}
            {app.artist && <span>{app.artist}</span>}
            {latestFor(app.id)?.displayVersion?<VersionFacts version={latestFor(app.id)} deviceOS={deviceOS}/>:app.version&&<span>{t("version")} {app.version}</span>}
          </div>{favoriteButton(app.id)}</div>
          <div className="store-card-meta">
            {app.kind && <span>{app.kind}</span>}
            {app.purchaseDate && <span>{app.purchaseDate.slice(0, 10)}</span>}
            {installed && <span>{t(!app.bundleId ? "installed_apps.status_unknown" : installed.has(app.bundleId) ? "installed_apps.installed" : "purchase_history.not_installed")}</span>}
          </div>
          <details className="store-card-details"><summary>{t("common.more_details")}</summary><span className="installed-app-bundle">{[app.bundleId, app.id ? "App Store ID: " + app.id : null].filter(Boolean).join(" · ")}</span></details>
            {source === "live" && app.id && /^\d+$/.test(app.id) && <div className="store-row-actions">
              <button disabled={busy || checking || queueActive || choosing} onClick={() => setInstallChoice(app)}><FiSmartphone aria-hidden="true"/>{t("purchase_history.on_iphone")}</button>
              {mobileApp(app) && <button disabled={!account || busy || checking || choosing || queue.some(job => job.id === app.id && (job.status === "queued" || job.status === "running"))} onClick={() => setVersionApp(app)}><FiLayers aria-hidden="true"/>{t("versions.choose")}</button>}
              {mobileApp(app) && <button className="store-latest-download" disabled={!account||busy||checking||choosing||queue.some(job=>job.id===app.id&&(job.status==="queued"||job.status==="running"))} onClick={()=>void enqueue(app)}><FiDownload aria-hidden="true"/>{t("versions.download_latest")}</button>}
            </div>}
        </li>;}if(entry.kind==="reference"){const row=entry.row;
          const local=deviceApps?.find(app=>app.storeId===row.id);
          const app=referenceApp(row.id,row.alias,local?.bundleId??null);
          const result=probeResults[row.id];
          const latest=result?.versions.find(v=>v.latest);
          return <li className={"store-app-card"+(isRestoreAvailable(row.id)?" restore-available":"")} key={"reference:"+row.id}>
            <div className="store-card-main"><AppIcon key={app.iconUrl??""} app={app}/><div className="installed-app-info"><strong>{row.alias}</strong>
              {isRestoreAvailable(row.id)?<RestoreAvailabilityBadge/>:<span>{t(result?.status==="denied"?"reference_catalog.denied":result?.status==="unknown"?"reference_catalog.unknown":"reference_catalog.pending")}</span>}
              {result?.status==="available"&&<><VersionFacts version={latest} deviceOS={deviceOS}/><span>{t("versions.choose")}: {result.versions.length}</span></>}
              {local&&<span>{t("reference_catalog.on_device")}: {local.name}</span>}
            </div>{favoriteButton(row.id)}</div>
            <details className="store-card-details"><summary>{t("common.more_details")}</summary><span>App Store ID: {row.id}</span></details>
            <div className="store-row-actions"><button disabled={!account||source!=="live"||busy||queueActive||choosing} onClick={()=>showReference(row.id,row.alias,local?.bundleId??null)}><FiLayers aria-hidden="true"/>{t("versions.choose")}</button>
              {result?.status==="available"&&<button disabled={busy||queueActive||choosing} onClick={()=>void enqueue(app)}><FiDownload aria-hidden="true"/>{t("versions.download_latest")}</button>}
            </div>
          </li>;
        }
        const local=entry.local;
          const app=referenceApp(local.storeId??"",local.name,local.bundleId);
          const result=local.storeId?probeResults[local.storeId]:undefined;
          return <li className={"store-app-card"+(isRestoreAvailable(local.storeId)?" restore-available":"")} key={"device:"+local.bundleId}>
            <div className="store-card-main"><AppIcon key={app.iconUrl??""} app={app}/><div className="installed-app-info"><strong>{local.name}</strong><span>{t("reference_catalog.on_device")}</span>
              {local.version&&<span>{t("version")} {local.version}</span>}{latestFor(local.storeId)&&<VersionFacts version={latestFor(local.storeId)} deviceOS={deviceOS}/>}
              {isRestoreAvailable(local.storeId)?<RestoreAvailabilityBadge/>:<span>{t(!local.storeId?"reference_catalog.no_store_id":result?.status==="denied"?"reference_catalog.denied":result?.status==="unknown"?"reference_catalog.unknown":"reference_catalog.pending")}</span>}
            </div>{favoriteButton(local.storeId)}</div>
            <details className="store-card-details"><summary>{t("common.more_details")}</summary><span className="installed-app-bundle">{[local.bundleId,local.storeId?"App Store ID: "+local.storeId:null].filter(Boolean).join(" · ")}</span></details>
            {local.storeId&&<div className="store-row-actions"><button disabled={!account||source!=="live"||busy||queueActive||choosing} onClick={()=>showReference(local.storeId!,local.name,local.bundleId)}><FiLayers aria-hidden="true"/>{t("versions.choose")}</button>
              {result?.status==="available"&&<button disabled={busy||queueActive||choosing} onClick={()=>void enqueue(app)}><FiDownload aria-hidden="true"/>{t("versions.download_latest")}</button>}
            </div>}
          </li>;
        })}
      </ul>
      {source==="live"&&hasMore&&<div className="catalog-controls"><button type="button" disabled={busy||queueActive} onClick={()=>refreshLive(page+1)}>{t("purchase_history.more")}</button></div>}
      {entries.filter(e=>e.kind==="reference").length>shownReferenceCount&&<div className="catalog-controls"><button onClick={()=>setReferenceLimit(n=>n+24)}>{t("reference_catalog.more")}</button></div>}
      {(shownReferences.length>0||shownLocalCandidates.length>0)&&<p className="installed-apps-note">{t("reference_catalog.notice")}{shownLocalCandidates.length>0&&" "+t("reference_catalog.device_notice")}</p>}
      {(availableCount>0||filtered.some(app=>isRestoreAvailable(app.id)))&&source==="live"&&account&&<p className="installed-apps-note">{t("reference_catalog.restore_hint")}</p>}
      <p className="installed-apps-note">{t(source === "live" ? "purchase_history.live_notice" : "purchase_history.imported_notice")}</p>
    </>}
    {versionApp && <VersionPicker key={versionApp.id} app={versionApp} initialProbe={versionApp.id?probeResults[versionApp.id]:undefined} lookUpVersions={lookUpVersions} onProbe={result=>{if(versionApp.id)rememberProbe(versionApp.id,result);}} onMetadata={meta=>{const id=versionApp.id;if(!id)return;const cached=probeRef.current[id];if(cached?.status==="available")rememberProbe(id,{...cached,versions:cached.versions.map(row=>row.id===meta.id?meta:row)});}} device={deviceConnection==="connected"?device:null} close={()=>setVersionApp(null)} onDownload={async(v)=>{await enqueue(versionApp,v);setVersionApp(null);}}/>}
  </section>;
}

// Apple's current version comes first. External IDs then descend as recent-build candidates;
// marketing version names are never inferred from IDs, and are loaded from IPA metadata.
const recentVersions=(rows:StoreVersion[])=>[...rows].sort((a,b)=>a.latest!==b.latest?(a.latest?-1:1):b.id.length-a.id.length||(a.id===b.id?0:a.id>b.id?-1:1));

function VersionPicker({app,device,close,onDownload,initialProbe,onProbe,onMetadata,lookUpVersions}:{app:PurchasedApp;device:DeviceInfo|null;close:()=>void;onDownload:(v:StoreVersion)=>Promise<void>;initialProbe?:ProbeResult;onProbe:(result:ProbeResult)=>void;onMetadata:(meta:StoreVersion)=>void;lookUpVersions:(id:string)=>Promise<StoreReply>}) {
  const {t}=useTranslation();
  const [versions,setVersions]=useState<StoreVersion[]>([]);
  const [artwork,setArtwork]=useState(initialProbe?.iconUrl||app.iconUrl);
  const [selected,setSelected]=useState("");
  const [filter,setFilter]=useState("");
  const [loading,setLoading]=useState(true);
  const [metadataActive,setMetadataActive]=useState<string|null>(null);
  const [metadataFailures,setMetadataFailures]=useState<Record<string,string>>({});
  const [autoPaused,setAutoPaused]=useState(false);
  const [autoCount,setAutoCount]=useState(6);
  const metadataFlight=useRef(false);
  const [saving,setSaving]=useState(false);
  const [installing,setInstalling]=useState(false);
  const [installedMessage,setInstalledMessage]=useState("");
  const [error,setError]=useState("");
  const [reload,setReload]=useState(0);
  const active=useRef(true);
  useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
  useEffect(()=>{
    let live=true;
    setLoading(true);setError("");setVersions([]);setSelected("");setMetadataFailures({});setAutoPaused(false);setAutoCount(6);
    if(reload===0&&initialProbe?.status==="available"){const rows=recentVersions(initialProbe.versions);setVersions(rows);setSelected(rows.find(v=>v.latest)?.id??rows[0]?.id??"");setLoading(false);return()=>{live=false;};}
    if(reload===0&&initialProbe?.status==="denied"){setError("license_required");setLoading(false);return()=>{live=false;};}
    if(!app.id){setError("invalid_input");setLoading(false);return()=>{live=false;};}
    lookUpVersions(app.id).then(r=>{
      if(!live)return;
      onProbe(probeResult(r));if(r.iconUrl)setArtwork(r.iconUrl);
      if(r.status!=="ok"){setError(r.errorCode??"versions_failed");return;}
      const rows=recentVersions(r.versions??[]);
      setVersions(rows);setSelected(rows.find(v=>v.latest)?.id??rows[0]?.id??"");
    }).catch(()=>{if(live)setError("bridge_unavailable");}).finally(()=>{if(live)setLoading(false);});
    return()=>{live=false;};
  },[app.id,reload]);
  const chosen=versions.find(v=>v.id===selected);
  const incompatible=compatibility(chosen?.minimumOs,device?.version)==="incompatible";
  const bestCompatible=device?recentVersions(versions).filter(v=>v.displayVersion&&compatibility(v.minimumOs,device.version)==="compatible").sort((a,b)=>a.latest!==b.latest?(a.latest?-1:1):orderKnown(versionDate(a),versionDate(b),true))[0]:undefined;
  const recent=versions.slice(0,autoCount);
  const recentResolved=recent.filter(v=>!!v.displayVersion).length;
  const selectedFailure=chosen&&!chosen.displayVersion?metadataFailures[chosen.id]:undefined;
  const metadataTarget=chosen&&!chosen.displayVersion&&!selectedFailure?chosen:
    !autoPaused?recent.find(row=>!row.displayVersion&&!metadataFailures[row.id]):undefined;
  const resolving=metadataActive===selected;
  useEffect(()=>{
    if(loading||saving||installing||!app.id||!metadataTarget||metadataActive||metadataFlight.current)return;
    const id=app.id, versionId=metadataTarget.id;
    const timer=window.setTimeout(()=>{
      if(!active.current||metadataFlight.current)return;
      metadataFlight.current=true;setMetadataActive(versionId);
      const fail=(code:string)=>{
        if(!active.current)return;
        setMetadataFailures(old=>({...old,[versionId]:code}));
        if(stopProbe(code))setAutoPaused(true);
      };
      void invoke<StoreReply>("appstore_version_metadata",{id,versionId}).then(r=>{
        if(!active.current)return;
        if(r.status!=="ok"||!r.version?.displayVersion){fail(r.errorCode??"version_metadata_failed");return;}
        const meta=r.version;
        setVersions(prev=>prev.map(row=>row.id===meta.id?meta:row));
        onMetadata(meta);
      }).catch(()=>fail("bridge_unavailable")).finally(()=>{
        metadataFlight.current=false;
        if(active.current)setMetadataActive(null);
      });
    },metadataTarget.id===selected?0:450);
    return()=>window.clearTimeout(timer);
  },[app.id,metadataTarget?.id,metadataActive,loading,saving,installing,selected]);
  const retryMetadata=()=>{
    setMetadataFailures({});setAutoPaused(false);setError("");
  };
  const install=async(rollback:boolean)=>{
    if(incompatible||!chosen?.displayVersion||!device||device.connectionType!=="USB"||loading||saving||resolving||installing)return;
    setInstalling(true);setError("");setInstalledMessage("");
    try {
      const confirmed=await ask(t(rollback?"versions.confirm_rollback":"versions.confirm_install",{app:app.name,version:chosen.displayVersion,device:device.name}));
      if(!confirmed)return;
      await invoke("appstore_install_version",{id:app.id,versionId:chosen.id,expectedUdid:device.udid,rollback});
      if(active.current)setInstalledMessage(t("versions.installed",{version:chosen.displayVersion}));
    }catch(e){
      if(active.current){
        const code=typeof e==="object"&&e!==null&&"message" in e?String(e.message):"";
        const known=["install_connect_usb","install_metadata_missing","install_incompatible","install_not_installed","install_not_older","install_use_rollback","install_rejected","install_verification_failed","install_download_failed","install_device_check_failed","install_transfer_failed","session_expired"];
        setError(known.includes(code)?t("versions."+code):t("versions.install_failed"));
      }
    }finally{if(active.current)setInstalling(false);}
  };
  const visible=versions.filter(v=>[v.id,v.displayVersion].some(value=>value?.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())));
  if(!loading&&!versions.length&&error==="license_required")return <Modal isOpen close={close}><section className="version-picker" role="dialog" aria-label={t("reference_catalog.unavailable_title")}><h2>{t("reference_catalog.unavailable_title")}</h2><p>{app.name}</p><p>{t("reference_catalog.license_required")}</p><div className="version-install-actions"><button onClick={()=>setReload(n=>n+1)}>{t("common.refresh")}</button><button onClick={close}>{t("common.cancel")}</button></div></section></Modal>;
  return <Modal isOpen close={saving||installing?undefined:close}>
    <section className="version-picker" role="dialog" aria-label={t("versions.choose")}>
      <div className="store-card-main"><AppIcon key={artwork??""} app={{...app,iconUrl:artwork}}/><div className="installed-app-info"><h2>{app.name}</h2><span>{app.artist}</span><span>{t(app.referenceOnly?(versions.length?"reference_catalog.access_verified":"reference_catalog.access_unverified"):"versions.owned")}</span></div></div>
      {device&&<p>{device.name} · iOS {device.version}</p>}
      <div className="catalog-controls"><h3>{t("versions.choose")} ({versions.length})</h3><button disabled={loading||!!metadataActive||saving||installing} onClick={()=>setReload(n=>n+1)}>{t("common.refresh")}</button></div>
      <input type="search" aria-label={t("versions.search_versions")} placeholder={t("versions.search_versions")} value={filter} onChange={e=>setFilter(e.target.value)}/>
      {loading&&<p role="status">{t("versions.loading")}</p>}
      {!loading&&!versions.length&&!error&&<p>{t("versions.empty")}</p>}
      <div className="version-rows" role="radiogroup" aria-label={t("versions.choose")}>{visible.map(v=><label key={v.id} className={selected===v.id?"selected":""}>
        <input type="radio" name="app-version" checked={selected===v.id} disabled={saving||installing} onChange={()=>{setError("");setSelected(v.id);}}/>
        <span><strong>{v.displayVersion?("v"+v.displayVersion):metadataFailures[v.id]?t("versions.metadata_unavailable"):metadataActive===v.id||(!autoPaused&&recent.some(row=>row.id===v.id))?t("versions.metadata_pending"):t("versions.metadata_not_loaded")}</strong><small>{t("versions.build_label",{id:v.id})}</small></span>
        {v.latest&&<span className="version-latest">{t("versions.latest")}</span>}{v.releaseDate&&<small title={t(v.releaseDateEstimated?"reference_catalog.file_date":"reference_catalog.release_date",{date:v.releaseDate})}>{v.releaseDate}{v.releaseDateEstimated?"*":""}</small>}{v.minimumOs&&osParts(v.minimumOs)!==null&&<small className={"catalog-compat-state "+compatibility(v.minimumOs,device?.version)}>iOS {v.minimumOs}+{device?" · "+t("reference_catalog.compat_"+compatibility(v.minimumOs,device.version),{os:device.version}):""}</small>}
      </label>)}</div>
      {!loading&&recent.length>0&&recentResolved<recent.length&&<div className="version-metadata-progress" role="status"><span>{t("versions.metadata_progress",{done:recentResolved,total:recent.length})}</span>{metadataActive&&<FiRefreshCw className="catalog-spin" aria-hidden="true"/>}</div>}
      {filter.trim()&&versions.some(row=>!row.displayVersion)&&<p className="installed-apps-note">{t("versions.search_partial")}</p>}
      {selectedFailure&&<p role="alert">{selectedFailure==="session_expired"?t("versions.session_expired"):t("versions.metadata_unavailable")+" ("+selectedFailure+")"}</p>}
      {!loading&&versions.some(row=>!row.displayVersion)&&<div className="catalog-controls version-metadata-actions">
        {autoCount<versions.length&&<button type="button" disabled={saving||installing} onClick={()=>{setAutoCount(n=>Math.min(n+5,versions.length));setAutoPaused(false);}}>{t("versions.resolve_more")}</button>}
        {(autoPaused||Object.keys(metadataFailures).length>0)&&<button type="button" disabled={!!metadataActive||saving||installing} onClick={retryMetadata}>{t("versions.retry_metadata")}</button>}
      </div>}
      {error&&<p role="alert">{error==="license_required"?t("reference_catalog.license_required"):error==="session_expired"?t("versions.session_expired"):t("versions.error")+" ("+error+")"}</p>}
      <p className="installed-apps-note">{t("reference_catalog.compat_notice")}</p>{bestCompatible&&bestCompatible.id!==selected&&<button type="button" disabled={saving||installing} onClick={()=>{setFilter("");setSelected(bestCompatible.id);setError("");}}>{t("reference_catalog.choose_compatible")}</button>}
      <button className="version-download" disabled={!chosen?.displayVersion||loading||resolving||saving||installing} onClick={async()=>{if(!chosen)return;setSaving(true);try{await onDownload(chosen);}finally{if(active.current)setSaving(false);}}}><FiDownload aria-hidden="true"/> {t("versions.download")}</button>
      <div className="version-install-actions"><button disabled={incompatible||!device||device.connectionType!=="USB"||!chosen?.displayVersion||loading||resolving||saving||installing} onClick={()=>void install(false)}><FiSmartphone aria-hidden="true"/> {t("versions.install")}</button><button disabled={incompatible||!device||device.connectionType!=="USB"||!chosen?.displayVersion||loading||resolving||saving||installing} onClick={()=>void install(true)}>{t("versions.rollback")}</button></div>
      {installing&&<p role="status">{t("versions.installing")}</p>}
      {installedMessage&&<p role="status">{installedMessage}</p>}
      <p className="installed-apps-note">{t("versions.install_notice")}</p>
    </section>
  </Modal>;
}
