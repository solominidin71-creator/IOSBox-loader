import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FiBookOpen, FiCheckCircle, FiSmartphone, FiSearch, FiLayers, FiDownload, FiBell, FiShield, FiUser } from "react-icons/fi";
import { Modal } from "./Modal";
import "./LoaderTutorial.css";

const topics=["account","device","search","available","version","download","install","notifications","ipa"] as const;
const icons=[FiUser,FiSmartphone,FiSearch,FiCheckCircle,FiLayers,FiDownload,FiSmartphone,FiBell,FiShield];
export function LoaderTutorial({close}:{close:()=>void}){
  const {t}=useTranslation();
  const [step,setStep]=useState(0);
  const [selection,setSelection]=useState(1);
  const topic=topics[step], Icon=icons[step];
  return <Modal isOpen close={close} hideClose sizeFit>
    <section className="loader-tutorial" role="dialog" aria-modal="true" aria-label={t("tutorial.open")}>
      <header className="tutorial-header"><div><FiBookOpen aria-hidden="true"/><h2>{t("tutorial.title")}</h2></div><button type="button" onClick={close}>{t("tutorial.skip")}</button></header>
      <p className="tutorial-safe">{t("tutorial.sandbox")}</p>
      <progress aria-label={t("tutorial.progress",{step:step+1,total:topics.length})} max={topics.length} value={step+1}/>
      <div className="tutorial-layout">
        <nav className="tutorial-nav" aria-label={t("tutorial.title")}>{topics.map((item,i)=><button type="button" key={item} aria-current={i===step?"step":undefined} className={i===step?"selected":""} onClick={()=>setStep(i)}>{i+1}. {t("tutorial."+item+".title")}</button>)}</nav>
        <div className="tutorial-content">
          <h3><Icon aria-hidden="true"/> {t("tutorial."+topic+".title")}</h3>
          <p>{t("tutorial."+topic+".body")}</p>
          <div className="tutorial-demo">
            {topic==="account"&&<><FiCheckCircle className="tutorial-green"/><strong>{t("purchase_history.account_connected")}</strong><span>demo@example.invalid</span></>}
            {topic==="device"&&<><FiSmartphone/><strong>iPhone · iOS 16.7.16</strong><span className="tutorial-green">USB · {t("purchase_history.device_connected")}</span></>}
            {topic==="search"&&<><span className="tutorial-fake-input"><FiSearch/> iOSBox Demo</span><strong>iOSBox Demo</strong><span>v3.2 · iOS 15.0+</span></>}
            {topic==="available"&&<><strong>iOSBox Demo</strong><span className="tutorial-green"><FiCheckCircle/> {t("reference_catalog.restore_available")}</span><span>{t("reference_catalog.available_only")} · 1</span></>}
            {topic==="version"&&<><strong>iOSBox Demo</strong>{["3.4 · iOS 17.0+","3.2 · iOS 15.0+","2.8 · iOS 14.0+"].map((v,i)=><label className="tutorial-version" key={v}><input type="radio" name="tutorial-version" checked={selection===i} onChange={()=>setSelection(i)}/>v{v}<span className={i===0?"tutorial-warn":"tutorial-green"}>{t("reference_catalog.compat_"+(i===0?"incompatible":"compatible"),{os:"16.7.16"})}</span></label>)}</>}
            {topic==="download"&&<><FiDownload/><strong>iOSBox Demo.ipa</strong><span>{t("purchase_history.download_queue")}</span><progress max={100} value={100}/></>}
            {topic==="install"&&<><FiSmartphone/><strong>{t("versions.install")}</strong><span>iPhone · iOS 16.7.16</span><span className="tutorial-green"><FiCheckCircle/> {t("tutorial.demo_success")}</span></>}
            {topic==="notifications"&&<><FiBell/><strong>{t("notifications.title")}</strong><span className="tutorial-green">{t("notifications.scan_done")}</span><span>{t("purchase_history.device_disconnected")}</span></>}
            {topic==="ipa"&&<><FiShield/><strong>iOSBox Demo.ipa</strong><span>{t("tutorial.ipa.example")}</span></>}
          </div>
        </div>
      </div>
      <footer className="tutorial-footer"><span>{t("tutorial.progress",{step:step+1,total:topics.length})}</span><button type="button" disabled={step===0} onClick={()=>setStep(n=>n-1)}>{t("tutorial.back")}</button><button type="button" className="tutorial-next" onClick={()=>step===topics.length-1?close():setStep(n=>n+1)}>{t(step===topics.length-1?"tutorial.finish":"tutorial.next")}</button></footer>
    </section>
  </Modal>;
}
