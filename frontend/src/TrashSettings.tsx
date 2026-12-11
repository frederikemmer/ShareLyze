import { t } from "./i18n";
import { useEffect, useState } from "react";
import { Folder, Link2, RotateCcw } from "lucide-react";
import type { DateTimeSettings } from "../../backend/src/date-time-settings";
import { DeleteIcon } from "./DeleteIcon";
import { formatTimestamp } from "./date-time";
import { SettingsSection } from "./SettingsSection";

type Entry = {
  id: string;
  slug: string;
  kind: "share" | "link";
  detail: string | null;
  deletedAt: string;
  expiresAt: string;
  canRestore: boolean;
  legacy: boolean;
};

export function TrashSettings({ request, dateTimeSettings, onChanged, notify }: {
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
  dateTimeSettings: DateTimeSettings;
  onChanged: () => Promise<void>;
  notify: (message: string, error?: boolean) => void;
}) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [days, setDays] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const path = "/api/settings/trash";

  async function load(signal?: AbortSignal) {
    try {
      const result = await request<{ entries: Entry[]; days: number }>(path, { signal });
      if (signal?.aborted) return;
      setEntries(result.entries);
      setDays(String(result.days));
      setLoadError(false);
    } catch {
      if (!signal?.aborted) setLoadError(true);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [request]);

  async function saveDays() {
    setBusy(true);
    try {
      await request("/api/settings/retention", { method: "PATCH", body: JSON.stringify({ deletedShareDays: Number(days) }) });
      await load();
      notify(t("Aufbewahrungsfrist gespeichert."));
    } catch {
      notify(t("Die Aufbewahrungsfrist konnte nicht gespeichert werden."), true);
    } finally { setBusy(false); }
  }

  async function action(entry: Entry, restore: boolean) {
    if (!restore && !window.confirm(t("/{0} endgültig löschen?", entry.slug))) return;
    setBusy(true);
    try {
      await request(`${path}/${encodeURIComponent(entry.id)}${restore ? "/restore" : ""}`, { method: restore ? "POST" : "DELETE" });
      await load();
      notify(restore
        ? entry.legacy ? t("/{0} wurde wiederhergestellt. Prüfe den Zugriffsschutz und aktiviere den Link in den Freigaben.", entry.slug) : t("/{0} wurde wiederhergestellt.", entry.slug)
        : t("/{0} wurde endgültig gelöscht. Der Kurzname ist wieder frei.", entry.slug));
      await onChanged();
    } catch {
      await load();
      notify(restore ? t("Der Eintrag konnte nicht wiederhergestellt werden.") : t("Der Eintrag konnte nicht endgültig gelöscht werden."), true);
    } finally { setBusy(false); }
  }

  const date = (value: string) => formatTimestamp(value, dateTimeSettings, navigator.language);
  return <SettingsSection title={t("Papierkorb")} help={t("Kurzlinks und Freigaben lassen sich bis zum Ende der Frist wiederherstellen. Endgültiges Löschen gibt den Kurznamen zur Neuvergabe frei.")}>
    {loadError && <p role="alert">{t("Der Papierkorb konnte nicht geladen werden.")} <button type="button" className="secondary" onClick={() => void load()}>{t("Erneut laden")}</button></p>}
    {entries && <>
      <form className="trash-retention" onSubmit={event => { event.preventDefault(); void saveDays(); }}>
        <label className="compact-field"><span>{t("Aufbewahrung (Tage)")}</span><input type="number" min={1} max={3650} required disabled={busy} value={days} onChange={event => setDays(event.target.value)} /></label>
        <button disabled={busy}>{t("Speichern")}</button>
      </form>
      {entries.length === 0 ? <p>{t("Der Papierkorb ist leer.")}</p> : <ul className="managed-list trash-list">
        {entries.map(entry => <li key={entry.id}>
          <div className="managed-row trash-row">
            <div className="share-identity">
              <span className="share-kind" title={entry.kind === "share" ? t("Freigabe") : t("Kurzlink")}>{entry.kind === "share" ? <Folder size={16} aria-hidden="true" /> : <Link2 size={16} aria-hidden="true" />}</span>
              <div className="trash-identity">
                <strong>/{entry.slug}</strong>
                {entry.detail && <small title={entry.detail}>{entry.detail}</small>}
              </div>
            </div>
            <div className="trash-dates">
              <small>{t("Gelöscht am {0}", date(entry.deletedAt))}</small>
              <small>{entry.canRestore ? t("Wiederherstellbar bis {0}", date(entry.expiresAt)) : t("Wiederherstellung nicht verfügbar")}</small>
            </div>
            <div className="managed-actions link-editor-actions">
              {entry.canRestore && <button type="button" className="share-action" title={t("Wiederherstellen")} aria-label={t("/{0} wiederherstellen", entry.slug)} disabled={busy} onClick={() => void action(entry, true)}><RotateCcw size={16} aria-hidden="true" /></button>}
              <button type="button" className="share-action delete-action" title={t("Endgültig löschen")} aria-label={t("/{0} endgültig löschen", entry.slug)} disabled={busy} onClick={() => void action(entry, false)}><DeleteIcon /></button>
            </div>
          </div>
        </li>)}
      </ul>}
    </>}
  </SettingsSection>;
}
