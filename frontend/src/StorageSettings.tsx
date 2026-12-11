import { t } from "./i18n";
import { SettingsSection } from "./SettingsSection";
import { SettingsItem } from "./SettingsLayout";
import { useEffect, useState } from "react";
import type { RetentionSettings } from "../../backend/src/retention";

type Settings = RetentionSettings & {analyticsLocked:boolean};
type Cache = {running:boolean;phase:string;total:number;completed:number;failed:number;error:string;bytes:number;files:number};
export function StorageSettings({notify}: {notify:(message:string,error?:boolean)=>void}) {
  const [settings,setSettings] = useState<Settings|null>(null);
  const [cache,setCache] = useState<Cache|null>(null);
  const [busy,setBusy] = useState(false);
  async function call(path:string, method="GET", body?:unknown) {
    const response = await fetch(path,{method,headers:{"Content-Type":"application/json"},...(body ? {body:JSON.stringify(body)} : {})});
    if (!response.ok) throw new Error(response.status === 409 ? t("Der Vorschau-Cache arbeitet noch. Bitte später erneut versuchen.") : t("Speichereinstellungen konnten nicht verarbeitet werden."));
    return response.json();
  }
  useEffect(() => {
    let alive=true;
    void call("/api/settings/retention").then(value => {if(alive) setSettings(value);}).catch(error => {if(alive) notify(error.message,true);});
    const poll = () => {void call("/api/previews").then(value => {if(alive) setCache(value);}).catch(error => {if(alive) notify(error.message,true);});};
    poll();
    const timer=setInterval(poll,3000);
    return () => {alive=false;clearInterval(timer);};
  },[]);
  async function action(path:string,method:string) {
    setBusy(true);
    try {await call(path,method);setCache(await call("/api/previews"));}
    catch(error) {notify((error as Error).message,true);}
    finally {setBusy(false);}
  }
  return <>
    <SettingsItem id="retention"><SettingsSection title={t("Aufbewahrung")} help={t("Die Fristen gelten für Statistiken, ungenutzte Uploads und Vorschauen. Die Frist für gelöschte Links steht im Papierkorb.")}>
    {settings && <form onSubmit={event => {
      event.preventDefault();setBusy(true);
      void call("/api/settings/retention","PATCH",{...(!settings.analyticsLocked ? {analyticsDays:settings.analyticsDays} : {}),orphanUploadDays:settings.orphanUploadDays,previewDays:settings.previewDays}).then(value => {setSettings(value);notify(t("Aufbewahrung gespeichert."));}).catch(error => notify(error.message,true)).finally(() => setBusy(false));
    }}>
      <label className="compact-field"><span>{t("Statistiken (Tage, leer = dauerhaft)")}</span><input type="number" min={1} max={3650} disabled={settings.analyticsLocked} value={settings.analyticsDays ?? ""} onChange={e => setSettings({...settings,analyticsDays:e.target.value === "" ? null : Number(e.target.value)})}/></label>
      {settings.analyticsLocked && <p>{t("Durch ANALYTICS_RETENTION_DAYS im Deployment festgelegt.")}</p>}
      {([["orphanUploadDays",t("Nicht zugeordnete Uploads (Tage)")],["previewDays",t("Vorschau-Cache (Tage)")]] as const).map(([key,label]) => <label className="compact-field" key={key}><span>{label}</span><input type="number" min={1} max={3650} required value={settings[key]} onChange={e => setSettings({...settings,[key]:Number(e.target.value)})}/></label>)}
      <button disabled={busy}>{t("Aufbewahrung speichern")}</button>
    </form>}</SettingsSection></SettingsItem>
    <SettingsItem id="cache"><SettingsSection title={t("Vorschau-Cache")} help={t("Vorschauen entstehen im Hintergrund und bei Zugriff. Der Cache ist auf 512 MiB begrenzt, wird stündlich bereinigt und kann neu aufgebaut werden.")}>
      {cache && <div role="status" aria-live="polite"><p>{cache.running ? t("Vorschauen werden vorbereitet") : t("Bereit")} · {t("{0} von {1} erstellt · {2} fehlgeschlagen", cache.completed, cache.total, cache.failed)}</p>{cache.running && <progress aria-label={t("Vorschau-Fortschritt")} max={Math.max(cache.total,1)} value={cache.completed+cache.failed}/>}<p>{t("{0} Cachedateien · {1} MiB", cache.files, (cache.bytes / 1024**2).toFixed(1))}</p>{cache.error && <p role="alert" title={cache.error}>{cache.error === "Mehr als 100.000 Einträge; weitere Vorschauen werden bei Zugriff erzeugt."
        ? t(cache.error) : t("Vorschauen konnten nicht vollständig vorbereitet werden.")}</p>}</div>}
      <div className="upload-actions"><button type="button" disabled={busy || cache?.running} onClick={() => void action("/api/previews/warm","POST")}>{t("Vorschauen vorbereiten")}</button><button type="button" className="secondary" disabled={busy || cache?.running} onClick={() => void action("/api/previews","DELETE")}>{t("Cache leeren")}</button></div>
    </SettingsSection></SettingsItem>
  </>;
}
