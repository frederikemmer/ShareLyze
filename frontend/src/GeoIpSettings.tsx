import { t } from "./i18n";
import { useEffect, useState } from "react";
import { SettingsSection } from "./SettingsSection";
export type GeoIpStatus={available:boolean;running:boolean;phase:string;downloadedBytes:number;error:string;cityReady:boolean;asnReady:boolean;cityDate:string|null;asnDate:string|null};
function geoIpError(error: string) {
  const download = /^DB-IP-Download fehlgeschlagen \(HTTP (\d+)\)\.$/.exec(error);
  if (download) return t("DB-IP-Download fehlgeschlagen (HTTP {0}).", download[1]);
  switch (error) {
    case "Falscher GeoIP-Datenbanktyp.":
    case "Ungültige GeoIP-Datenbank.":
    case "GeoIP-Datenbank ist zu groß.":
    case "Download zu groß.":
    case "Datenbank zu groß.":
      return t(error);
    default:
      return t("GeoIP-Aktualisierung fehlgeschlagen.");
  }
}

export function GeoIpSettings() {
  const [status,setStatus]=useState<GeoIpStatus|null>(null),[error,setError]=useState("");
  useEffect(() => {
    const controller=new AbortController();
    const load=() => {void fetch("/api/geoip",{signal:controller.signal}).then(async response => {if(!response.ok) throw new Error(t("GeoIP-Status konnte nicht geladen werden."));setStatus(await response.json());}).catch(e => {if(e.name!=="AbortError") setError(e.message);});};
    load();const timer=setInterval(load,3000);
    return () => {controller.abort();clearInterval(timer);};
  },[]);
  return <SettingsSection title={t("Standort und Netzanbieter")} help={t("Die kostenlosen DB-IP-Lite-Datenbanken werden lokal verwendet und monatlich aktualisiert; Besucher-IPs werden nicht an DB-IP gesendet. Standorte sind Näherungen und können insbesondere bei VPN, Mobilfunk und Proxys abweichen.")}>
    {status && <><p role="status">{t("Standortdaten: {0} · Netzanbieter: {1}",
      (status.cityReady ? t("installiert") : t("fehlen")) + (status.cityDate ? " · " + new Date(status.cityDate).toLocaleDateString() : ""),
      (status.asnReady ? t("installiert") : t("fehlen")) + (status.asnDate ? " · " + new Date(status.asnDate).toLocaleDateString() : ""))}</p>
      {status.running && <p role="status">{t("Download {0} · {1} MiB empfangen",
        status.phase === "city" ? t("Standorte") : t("Netzanbieter"), (status.downloadedBytes / 1024**2).toFixed(1))}</p>}
      {status.error && <p role="alert" title={status.error}>{geoIpError(status.error)} {t("Vorhandene Datenbanken bleiben bei einem fehlgeschlagenen Download verfügbar.")}</p>}
      <button type="button" disabled={!status.available || status.running} onClick={() => {
        setError("");
        void fetch("/api/geoip/update",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}).then(async response => {if(!response.ok) throw new Error(t("GeoIP-Download konnte nicht gestartet werden."));setStatus(await response.json());}).catch(e => setError(e.message));
      }}>{status.cityReady ? t("Standortdaten aktualisieren") : t("Standortdaten installieren")}</button>
      {!status.available && <p>{t("Für GeoIP wird ein beschreibbares Konfigurationsverzeichnis benötigt.")}</p>}
    </>}
    {error && <p role="alert">{error}</p>}
    <p className="muted">{t("Erster Download: etwa 130 MB, zusätzlich Arbeitsspeicher und Platz für entpackte Daten.")} <a href="https://db-ip.com" target="_blank" rel="noreferrer">IP Geolocation by DB-IP</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a></p>
  </SettingsSection>;
}
