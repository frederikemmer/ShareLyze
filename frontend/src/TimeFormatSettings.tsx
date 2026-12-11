import { useEffect, useRef, useState } from "react";
import type { DateTimePreferences, TimeFormat } from "../../backend/src/date-time-settings";
import { SettingsSection } from "./SettingsSection";
import { createAutosave } from "./autosave";
import { t } from "./i18n";

export const browserDateTime: DateTimePreferences = { region: "auto", timeFormat: "auto", guestTimeFormat: "auto" };

function TimeFormatSelect({ label, value, disabled, onChange }: {
  label: string;
  value: TimeFormat;
  disabled: boolean;
  onChange: (value: TimeFormat) => void;
}) {
  return <label className="compact-field">
    <span>{label}</span>
    <select value={value} disabled={disabled} onChange={event => onChange(event.target.value as TimeFormat)}>
      <option value="auto">{t("Browser")}</option>
      <option value="24">{t("24 Stunden")}</option>
      <option value="12">{t("12 Stunden")}</option>
    </select>
  </label>;
}

export function TimeFormatSettings({ value, onChange, notify }: {
  value: DateTimePreferences;
  onChange: (value: DateTimePreferences) => void;
  notify: (message: string, error?: boolean) => void;
}) {
  const callbacks = useRef({ onChange, notify });
  callbacks.current = { onChange, notify };
  const current = useRef(value);
  const [loaded, setLoaded] = useState(false);
  const [saver] = useState(() => createAutosave<DateTimePreferences>(async preferences => {
    const response = await fetch("/api/settings/datetime", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(preferences),
    });
    if (!response.ok) throw new Error(t("Zeitformat konnte nicht gespeichert werden."));
  }, () => callbacks.current.notify(t("Zeitformat übernommen.")), error =>
    callbacks.current.notify(error instanceof Error ? error.message : t("Speichern fehlgeschlagen."), true)));

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/settings/datetime", { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error(t("Zeitformat konnte nicht geladen werden."));
      const result = await response.json() as DateTimePreferences;
      if (controller.signal.aborted) return;
      current.current = { ...browserDateTime, ...result };
      callbacks.current.onChange(current.current);
      setLoaded(true);
    }).catch(error => {
      if (!controller.signal.aborted) callbacks.current.notify(error.message, true);
    });
    return () => { controller.abort(); saver.cancel(); };
  }, [saver]);

  function update(field: "timeFormat" | "guestTimeFormat", next: TimeFormat) {
    current.current = { ...current.current, [field]: next };
    onChange(current.current);
    saver.schedule(current.current);
  }

  return <SettingsSection title={t("Zeitformat")}>
    <div className="region-settings">
      <TimeFormatSelect label={t("Zeitformat der Verwaltung")} value={value.timeFormat} disabled={!loaded}
        onChange={next => update("timeFormat", next)} />
      <TimeFormatSelect label={t("Standardzeitformat für Gäste")} value={value.guestTimeFormat} disabled={!loaded}
        onChange={next => update("guestTimeFormat", next)} />
    </div>
  </SettingsSection>;
}
