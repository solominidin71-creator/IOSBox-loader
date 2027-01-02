import { useCallback, useEffect, useRef, useState } from "react";
import "./App.css";
import { AppleID } from "./AppleID";
import { Device, DeviceInfo } from "./Device";
import { invoke } from "@tauri-apps/api/core";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  sideloadOperation,
  installSideStoreOperation,
  installLiveContainerOperation,
  Operation,
  OperationState,
  OperationUpdate,
} from "./components/operations";
import { listen } from "@tauri-apps/api/event";
import OperationView from "./components/OperationView";
import { toast } from "sonner";
import { Modal } from "./components/Modal";
import { LoaderTutorial } from "./components/LoaderTutorial";
import { Certificates } from "./pages/Certificates";
import { AppIds } from "./pages/AppIds";
import { Settings } from "./pages/Settings";
import { Pairing } from "./pages/Pairing";
import { InstalledApps } from "./pages/InstalledApps";
import { PurchaseHistory, type StoreAuthState, type DeviceConnectionStatus } from "./pages/PurchaseHistory";
import { getVersion } from "@tauri-apps/api/app";
import logo from "./iosbox-loader.svg";
import { GlassCard } from "./components/GlassCard";
import { useTranslation } from "react-i18next";
import { usePlatform } from "./PlatformContext";
import { useStore } from "./StoreContext";
import { FiDownload, FiSettings, FiList, FiRefreshCw, FiKey, FiLink, FiGrid, FiExternalLink, FiInfo, FiSmartphone, FiBookOpen, FiHome, FiBell, FiCheckCircle, FiAlertCircle } from "react-icons/fi";

type NoticeKind = "success" | "warning" | "info";
type Notice = { id:number; kind:NoticeKind; title:string; detail?:string; time:number };

function App() {
  const { t } = useTranslation();

  const [notices,setNotices]=useState<Notice[]>([]);
  const [unread,setUnread]=useState(0);
  const [notificationOpen,setNotificationOpen]=useState(false);
  const noticeSequence=useRef(0);
  const noticePanel=useRef<HTMLDivElement>(null);
  const pushNotice=useCallback((kind:NoticeKind,title:string,detail?:string)=>{
    const notice={id:++noticeSequence.current,kind,title,detail,time:Date.now()};
    setNotices(old=>[notice,...old].slice(0,30));
    setUnread(old=>Math.min(old+1,30));
  },[]);
  useEffect(()=>{if(notificationOpen)setUnread(0);},[notificationOpen,notices]);
  useEffect(()=>{
    if(!notificationOpen)return;
    const closeOutside=(event:PointerEvent)=>{if(!noticePanel.current?.contains(event.target as Node))setNotificationOpen(false);};
    const closeOnEscape=(event:KeyboardEvent)=>{if(event.key==="Escape")setNotificationOpen(false);};
    document.addEventListener("pointerdown",closeOutside);
    document.addEventListener("keydown",closeOnEscape);
    return()=>{document.removeEventListener("pointerdown",closeOutside);document.removeEventListener("keydown",closeOnEscape);};
  },[notificationOpen]);
  const onPairingRequest=useCallback(()=>pushNotice("info",t("notifications.pairing"),t("notifications.pairing_detail")),[pushNotice,t]);

  const [operationState, setOperationState] = useState<OperationState | null>(
    null,
  );
  const [loggedInAs, setLoggedInAs] = useState<string | null>(null);
  const [selectedDevice, setSelectedDevice] = useState<DeviceInfo | null>(null);
  const [connectionCheck,setConnectionCheck]=useState<{key:string;status:DeviceConnectionStatus}|null>(null);
  const deviceKey=selectedDevice?selectedDevice.udid+":"+selectedDevice.id:"";
  const deviceConnection:DeviceConnectionStatus=selectedDevice
    ? connectionCheck?.key===deviceKey?connectionCheck.status:"checking"
    : connectionCheck?.status==="disconnected"?"disconnected":"unselected";
  const lastDeviceConnection=useRef<{key:string;connected:boolean}|null>(null);
  const recordConnection=useCallback((device:DeviceInfo,connected:boolean)=>{
    const key=device.udid+":"+device.id;
    const status=connected?"connected":"disconnected";
    setConnectionCheck(old=>old?.key===key&&old.status===status?old:{key,status});
    if(lastDeviceConnection.current?.key===key&&lastDeviceConnection.current.connected===connected)return;
    lastDeviceConnection.current={key,connected};
    const title=t(connected?"purchase_history.device_connected":device.productType?.startsWith("iPad")?"purchase_history.device_disconnected_ipad":"purchase_history.device_disconnected");
    pushNotice(connected?"success":"warning",title);
    if(!connected)toast.warning(title,{id:"device-disconnected"});
  },[pushNotice,t]);
  const onDeviceLost=useCallback((device:DeviceInfo)=>recordConnection(device,false),[recordConnection]);
  useEffect(()=>{
    if(!selectedDevice)return;
    const device=selectedDevice,key=device.udid+":"+device.id;
    let active=true;
    let timer:number|undefined;
    const check=async()=>{
      try{
        const connected=await invoke<boolean>("is_device_connected",{device});
        if(!active)return;
        recordConnection(device,connected);
      }catch{
        if(active)setConnectionCheck(old=>old?.key===key&&old.status==="unknown"?old:{key,status:"unknown"});
      }finally{
        if(active)timer=window.setTimeout(()=>void check(),2000);
      }
    };
    void check();
    return()=>{active=false;window.clearTimeout(timer);};
  },[selectedDevice,recordConnection]);
  const [purchaseQueueActive, setPurchaseQueueActive] = useState(false);
  const [backupActive, setBackupActive] = useState(false);
  const [updateActive, setUpdateActive] = useState(false);
  const [activePage, setActivePage] = useState<"home" | "purchase-history" | "installed-apps">("home");
  const accountKey = loggedInAs ?? "";
  const [libraryMountedFor, setLibraryMountedFor] = useState<string | null>(null);
  const [storeAuth, setStoreAuth] = useState<{accountKey:string;status:StoreAuthState} | null>(null);
  const previousStoreConnection=useRef<string|null>(null);
  useEffect(()=>{
    const connected=storeAuth?.accountKey===accountKey&&storeAuth?.status==="connected";
    if(connected){if(previousStoreConnection.current!==accountKey)pushNotice("success",t("notifications.store_connected"));previousStoreConnection.current=accountKey;}
    else previousStoreConnection.current=null;
  },[storeAuth,accountKey,pushNotice,t]);
  useEffect(() => { if (activePage === "purchase-history") setLibraryMountedFor(accountKey); }, [activePage, accountKey]);
  const [openModal, setOpenModal] = useState<
    null | "certificates" | "appids" | "pairing"
  >(null);
  const [version, setVersion] = useState<string>("");

  const [logsOpen, setLogsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [tutorialOpen,setTutorialOpen]=useState(false);
  const [theme, setTheme] = useStore<"system" | "light" | "dark">("appearance", "system");
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    return () => { delete document.documentElement.dataset.theme; };
  }, [theme]);
  const openWebsite = async (url: string) => {
    try { await openUrl(url); }
    catch (error) { console.error("Unable to open link", error); toast.error(t("app.open_link_failed")); }
  };
  const refreshDevicesRef = useRef<(() => void) | null>(null);

  const [noKeyringAvailable, setNoKeyringAvailable] = useState<boolean>(false);
  const { platform } = usePlatform();

  const checkKeyring = useCallback(async () => {
    try {
      let available = await invoke<boolean>("keyring_available");
      setNoKeyringAvailable(!available);
    } catch (e) {
      console.error("Unable to check keyring availability:", e);
      setNoKeyringAvailable(true);
    }
  }, []);

  useEffect(() => {
    checkKeyring();
  }, [checkKeyring]);

  useEffect(() => {
    const fetchVersion = async () => {
      const version = await getVersion();
      setVersion(version === "1.0.0" ? "1.0" : version);
    };
    fetchVersion();
  }, []);

  const shortcutLabel = useCallback(
    (mac: string, windows: string, linux?: string) => {
      if (platform === "mac") return mac;
      if (platform === "linux") return linux ?? windows;
      return windows;
    },
    [platform],
  );

  const startOperation = useCallback(
    async (
      operation: Operation,
      params: { [key: string]: any },
    ): Promise<void> => {
      setOperationState({
        current: operation,
        started: [],
        failed: [],
        completed: [],
      });
      return new Promise<void>(async (resolve, reject) => {
        const unlistenFn = await listen<OperationUpdate>(
          "operation_" + operation.id,
          (event) => {
            setOperationState((old) => {
              if (old == null) return null;
              if (event.payload.updateType === "started") {
                return {
                  ...old,
                  started: [...old.started, event.payload.stepId],
                };
              } else if (event.payload.updateType === "finished") {
                return {
                  ...old,
                  completed: [...old.completed, event.payload.stepId],
                };
              } else if (event.payload.updateType === "failed") {
                return {
                  ...old,
                  failed: [
                    ...old.failed,
                    {
                      stepId: event.payload.stepId,
                      extraDetails: event.payload.extraDetails,
                    },
                  ],
                };
              }
              return old;
            });
          },
        );
        try {
          await invoke(operation.id + "_operation", params);
          unlistenFn();
          resolve();
        } catch (e) {
          unlistenFn();
          reject(e);
        }
      });
    },
    [setOperationState],
  );

  const ensuredLoggedIn = useCallback((): boolean => {
    if (loggedInAs) return true;
    toast.error(t("app.must_be_logged_in"));
    return false;
  }, [loggedInAs, t]);

  const ensureSelectedDevice = useCallback((): boolean => {
    if (selectedDevice) return true;
    toast.error(t("app.must_select_device"));
    return false;
  }, [selectedDevice, t]);

  const ensureConnectedDevice = useCallback(async () => {
    if (!selectedDevice) {
      toast.error(t("app.must_select_device"));
      return false;
    }
    try {
      if (await invoke<boolean>("is_device_connected", { device: selectedDevice })) return true;
      await invoke("set_selected_device", { device: null });
      recordConnection(selectedDevice,false);
      setSelectedDevice(null);
      refreshDevicesRef.current?.();

    } catch {
      toast.error(t("device.connection_check_failed"));
    }
    return false;
  }, [selectedDevice, t, recordConnection]);

  useEffect(() => {
    const handler = async (event: KeyboardEvent) => {
      if (backupActive || updateActive || event.key === undefined) return;
      const key = event.key.toLowerCase();
      const primaryPressed = platform === "mac" ? event.metaKey : event.ctrlKey;
      if (!primaryPressed) return;

      if (!event.shiftKey && key === "p") {
        event.preventDefault();
        if (!await ensureConnectedDevice()) return;
        setOpenModal("pairing");
      } else if (event.shiftKey && key === "c") {
        event.preventDefault();
        if (!ensuredLoggedIn()) return;
        setOpenModal("certificates");
      } else if (event.shiftKey && key === "a") {
        event.preventDefault();
        if (!ensuredLoggedIn()) return;
        setOpenModal("appids");
      } else if (!event.shiftKey && key === "r") {
        event.preventDefault();
        refreshDevicesRef.current?.();
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [platform, ensureConnectedDevice, ensuredLoggedIn, backupActive, updateActive]);

  return (
    <main className={`workspace${activePage !== "home" ? " workspace-library" : ""}`}>
      <header className="workspace-header">
        <div className="header-left">
          <div className="title-block">
            <img src={logo} alt={t("app.logo_alt")} className="logo" />
            <div className="brand-copy">
              <h1 className="title">iOSBox<span className="brand-domain">.ru</span></h1>
              <span className="brand-product">LOADER</span>
              <p className="subtitle">{t("app.brand_tagline")}</p>
            </div>
          </div>
        </div>
        <div className="header-actions">
          <select className="theme-select" aria-label={t("app.appearance")} value={theme}
            onChange={(e) => setTheme(e.target.value as "system" | "light" | "dark")}>
            <option value="system">{t("app.theme_system")}</option>
            <option value="light">{t("app.theme_light")}</option>
            <option value="dark">{t("app.theme_dark")}</option>
          </select>
          <button className="toolbar-button site-link" onClick={() => openWebsite("https://iosbox.ru/")}>
            iOSBox.ru <FiExternalLink aria-hidden="true" />
          </button>
          <button className="toolbar-button about-button" onClick={() => setAboutOpen(true)}>
            <FiInfo aria-hidden="true" /> {t("app.about")}
          </button>
          <div className="notification-anchor" ref={noticePanel}>
            <button type="button" className="toolbar-button notification-bell" aria-label={t("notifications.title")} aria-expanded={notificationOpen} title={t("notifications.title")} onClick={()=>setNotificationOpen(open=>!open)}>
              <FiBell aria-hidden="true"/>{unread>0&&<span className="notice-count">{unread}</span>}
            </button>
            {notificationOpen&&<section className="notification-panel" aria-label={t("notifications.title")}>
              <div className="notification-heading"><strong>{t("notifications.title")}</strong>{notices.length>0&&<button type="button" onClick={()=>{setNotices([]);setUnread(0);}}>{t("notifications.clear")}</button>}</div>
              {notices.length===0?<p className="notification-empty">{t("notifications.empty")}</p>:<div className="notification-list">{notices.map(notice=><div key={notice.id} className={"notification-row "+notice.kind}>
                <span className="notification-icon">{notice.kind==="success"?<FiCheckCircle/>:notice.kind==="warning"?<FiAlertCircle/>:<FiInfo/>}</span>
                <div className="notification-copy"><strong>{notice.title}</strong>{notice.detail&&<small>{notice.detail}</small>}<time dateTime={new Date(notice.time).toISOString()}>{new Date(notice.time).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}</time></div>
              </div>)}</div>}
            </section>}
          </div>
        </div>
      </header>
      <div className="workspace-body">
        <aside className="workspace-sidebar">
          <section className="workspace-section" inert={purchaseQueueActive || backupActive || updateActive}>
            <div className="section-header">
              <p className="section-label">{t("app.section_account")}</p>
            </div>
            <GlassCard className="panel sidebar-account-panel">
              <AppleID
                loggedInAs={loggedInAs}
                setLoggedInAs={setLoggedInAs}
                noKeyringAvailable={noKeyringAvailable}
              />
            </GlassCard>
          </section>
          <section className="workspace-section">
            <p className="section-label">{t("app.section_applications")}</p>
            <nav className="workspace-list workspace-library-nav" aria-label={t("app.section_applications")}>
              <button className="workspace-list-item" disabled={backupActive || updateActive} aria-current={activePage === "home" ? "page" : undefined} onClick={() => setActivePage("home")}>
                <span className="nav-label"><FiHome aria-hidden="true" />{t("app.home")}</span>
              </button>
              <button className="workspace-list-item library-nav-item" disabled={backupActive || updateActive} aria-current={activePage === "purchase-history" ? "page" : undefined} onClick={() => {setLibraryMountedFor(accountKey); setActivePage("purchase-history");}}>
                <span className="nav-label"><FiBookOpen aria-hidden="true" /><span className="nav-text"><strong>{t("purchase_history.title")}</strong><small>{t(loggedInAs && storeAuth?.accountKey === accountKey ? `purchase_history.auth_${storeAuth.status}` : "app.purchase_history_description")}</small></span></span>
                {purchaseQueueActive && <FiDownload aria-hidden="true" className="nav-download-active"/>}
              </button>
              <button className="workspace-list-item library-nav-item" disabled={backupActive} aria-current={activePage === "installed-apps" ? "page" : undefined} onClick={async () => {
                if (!await ensureConnectedDevice()) return;
                setActivePage("installed-apps");
              }}>
                <span className="nav-label"><FiSmartphone aria-hidden="true" /><span className="nav-text"><strong>{t("installed_apps.title")}</strong><small>{t("app.installed_apps_description")}</small></span></span>
              </button>
            </nav>
          </section>
          <section className="workspace-section" inert={backupActive || updateActive}>
            <p className="section-label">{t("app.section_management")}</p>
            <div className="workspace-list workspace-management-nav">
              <button className="workspace-list-item" onClick={() => setSettingsOpen(true)}>
                <span className="nav-label"><FiSettings aria-hidden="true" />{t("app.settings")}</span>
              </button>
              <button className="workspace-list-item" onClick={() => setLogsOpen(true)}>
                <span className="nav-label"><FiList aria-hidden="true" />{t("settings.view_logs")}</span>
                <span aria-hidden="true">{shortcutLabel("⌘L", "Ctrl+L")}</span>
              </button>
              <button
                className="workspace-list-item"
                onClick={async () => {
                  if (!await ensureConnectedDevice()) return;
                  setOpenModal("pairing");
                }}
              >
                <span className="nav-label"><FiLink aria-hidden="true" />{t("app.manage_pairing_file")}</span>
                <span aria-hidden="true">{shortcutLabel("⌘P", "Ctrl+P")}</span>
              </button>
              <button
                className="workspace-list-item"
                onClick={() => {
                  refreshDevicesRef.current?.();
                }}
              >
                <span className="nav-label"><FiRefreshCw aria-hidden="true" />{t("app.refresh_devices")}</span>
                <span aria-hidden="true">{shortcutLabel("⌘R", "Ctrl+R")}</span>
              </button>
              <button
                className="workspace-list-item"
                onClick={() => {
                  if (!ensuredLoggedIn()) return;
                  setOpenModal("certificates");
                }}
              >
                <span className="nav-label"><FiKey aria-hidden="true" />{t("app.certificates")}</span>
                <span aria-hidden="true">
                  {shortcutLabel("⌘⇧C", "Ctrl+Shift+C")}
                </span>
              </button>
              <button
                className="workspace-list-item"
                onClick={() => {
                  if (!ensuredLoggedIn()) return;
                  setOpenModal("appids");
                }}
              >
                <span className="nav-label"><FiGrid aria-hidden="true" />{t("app.app_ids")}</span>
                <span aria-hidden="true">
                  {shortcutLabel("⌘⇧A", "Ctrl+Shift+A")}
                </span>
              </button>
            </div>
          </section>
        </aside>
        <section className="workspace-content">
          <div className="dashboard-page" inert={updateActive} hidden={activePage !== "home"}>
          <section className="workspace-section">
            <div className="section-header">
              <p className="section-label">{t("app.devices")}</p>
              <span className="section-hint">
                {deviceConnection==="disconnected"?t(selectedDevice?.productType?.startsWith("iPad")?"purchase_history.device_disconnected_ipad":"purchase_history.device_disconnected"):selectedDevice
                  ? t("app.active_device", {
                      name: `${selectedDevice.name} (${selectedDevice.productType?.startsWith("iPad") ? "iPadOS" : "iOS"} ${selectedDevice.version})`,
                    })
                  : t("app.select_device")}
              </span>
            </div>
            <GlassCard className="panel device-panel">
              <Device
                selectedDevice={selectedDevice}
                setSelectedDevice={setSelectedDevice}
                onPairingRequest={onPairingRequest}
                onDeviceLost={onDeviceLost}
                registerRefresh={(fn) => {
                  refreshDevicesRef.current = fn ?? null;
                }}
              />
            </GlassCard>
          </section>
          <section className="workspace-section">
            <div className="section-header">
              <p className="section-label">{t("app.installers")}</p>
              <span className="section-hint">{t("app.choose_build")}</span>
            </div>
            <GlassCard className="panel installer-panel">
              <div className="install-options">
                <button className="ipa-primary"
                  onClick={async () => {
                    if (!ensuredLoggedIn() || !await ensureConnectedDevice()) return;
                    let path = await openFileDialog({
                      multiple: false,
                      filters: [
                        { name: t("app.ipa_files"), extensions: ["ipa"] },
                      ],
                    });
                    if (!path) return;
                    startOperation(sideloadOperation, {
                      appPath: path as string,
                    }).catch((e) => {
                      console.log(e.type);
                      console.error(e.message);
                    });
                  }}
                >
                  <FiDownload aria-hidden="true" className="ipa-icon" />
                  <span>{t("app.import_ipa")}</span>
                </button>
                <div className="build-grid">
                <button
                  onClick={async () => {
                    if (!ensuredLoggedIn() || !await ensureConnectedDevice()) return;
                    startOperation(installSideStoreOperation, {
                      nightly: false,
                      liveContainer: false,
                    }).catch((e) => {
                      console.log(e.type);
                      console.error(e.message);
                    });
                  }}
                >
                  <span className="build-dot stable-build" aria-hidden="true" /><span>{t("app.sidestore_stable")}</span>
                </button>
                <button
                  onClick={async () => {
                    if (!ensuredLoggedIn() || !await ensureConnectedDevice()) return;
                    startOperation(installSideStoreOperation, {
                      nightly: true,
                      liveContainer: false,
                    }).catch((e) => {
                      console.log(e.type);
                      console.error(e.message);
                    });
                  }}
                >
                  <span className="build-dot nightly-build" aria-hidden="true" /><span>{t("app.sidestore_nightly")}</span>
                </button>
                <button
                  onClick={async () => {
                    if (!ensuredLoggedIn() || !await ensureConnectedDevice()) return;
                    startOperation(installLiveContainerOperation, {
                      nightly: false,
                      liveContainer: true,
                    }).catch((e) => {
                      console.log(e.type);
                      console.error(e.message);
                    });
                  }}
                >
                  <span className="build-dot stable-build" aria-hidden="true" /><span>{t("app.livecontainer_sidestore_stable")}</span>
                </button>
                <button
                  onClick={async () => {
                    if (!ensuredLoggedIn() || !await ensureConnectedDevice()) return;
                    startOperation(installLiveContainerOperation, {
                      nightly: true,
                      liveContainer: true,
                    }).catch((e) => {
                      console.log(e.type);
                      console.error(e.message);
                    });
                  }}
                >
                  <span className="build-dot nightly-build" aria-hidden="true" /><span>{t("app.livecontainer_sidestore_nightly")}</span>
                </button>
                </div>
              </div>
            </GlassCard>
          </section>
          </div>
          {(!!loggedInAs || activePage === "purchase-history" || libraryMountedFor === accountKey) && <div className="library-page" inert={updateActive} hidden={activePage !== "purchase-history"}>
            <PurchaseHistory onTutorial={()=>setTutorialOpen(true)} visible={activePage==="purchase-history"} key={accountKey} device={selectedDevice} deviceConnection={deviceConnection} primaryEmail={loggedInAs} onQueueActive={setPurchaseQueueActive} onAuthState={setStoreAuth} onNotice={pushNotice}/>
          </div>}
          {activePage === "installed-apps" && <div className="library-page" inert={updateActive}>
            {selectedDevice ? <InstalledApps key={selectedDevice.udid} device={selectedDevice} onBackupActive={setBackupActive}/> : <div className="panel"><p>{t("app.must_select_device")}</p><button onClick={() => setActivePage("home")}>{t("app.home")}</button></div>}
          </div>}
          <Settings
            onTutorial={()=>{setSettingsOpen(false);setTutorialOpen(true);}}
            settingsOpen={settingsOpen}
            setSettingsOpen={setSettingsOpen}
            logsOpen={logsOpen}
            setLogsOpen={setLogsOpen}
            ensureSelectedDevice={ensureSelectedDevice}
            setSelectedDevice={setSelectedDevice}
            platform={platform}
            shortcutLabel={shortcutLabel}
            checkKeyring={checkKeyring}
            onUpdateActive={setUpdateActive}
            onNotice={pushNotice}
            updateBlocked={!!operationState || backupActive || purchaseQueueActive}
          />
          {operationState && (
            <OperationView
              operationState={operationState}
              closeMenu={() => setOperationState(null)}
            />
          )}
        </section>
      </div>
      <footer className="workspace-footer">
        <span className="version-pill footer-version">{t("version")} <strong>{version}</strong></span>
        <button className="footer-link" onClick={() => openWebsite("https://iosbox.ru/")}>iosbox.ru</button>
      </footer>
      {tutorialOpen&&<LoaderTutorial close={()=>setTutorialOpen(false)}/>}
      <Modal isOpen={aboutOpen} close={() => setAboutOpen(false)}>
        <div className="about-panel">
          <img src={logo} className="about-logo" alt={t("app.logo_alt")} />
          <h2>iOSBox.ru Loader</h2>
          <p>{t("app.brand_tagline")}</p>
          <span className="version-pill">{t("version")} {version}</span>
          <p className="about-credit">iOSBox.ru Loader © 2027</p>
          <div className="about-actions">
            <button onClick={() => openWebsite("https://iosbox.ru/")}>iOSBox.ru <FiExternalLink aria-hidden="true" /></button>
            <button onClick={() => openWebsite("https://github.com/solominidin71-creator/IOSBox-loader")}>{t("app.github")}</button>
          </div>
        </div>
      </Modal>
      <Modal
        isOpen={openModal === "certificates"}
        close={() => setOpenModal(null)}
      >
        <Certificates />
      </Modal>
      <Modal isOpen={openModal === "appids"} close={() => setOpenModal(null)}>
        <AppIds />
      </Modal>
      <Modal isOpen={openModal === "pairing"} close={() => setOpenModal(null)}>
        <Pairing />
      </Modal>
    </main>
  );
}

export default App;
