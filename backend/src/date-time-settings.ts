import type Database from "better-sqlite3";

export type TimeFormat = "auto" | "12" | "24";
export type DateTimeSettings = { region: "auto" | "de-DE" | "en-GB" | "en-US"; timeFormat: TimeFormat };
export type DateTimePreferences = DateTimeSettings & { guestTimeFormat: TimeFormat };

const defaults: DateTimePreferences = { region: "auto", timeFormat: "auto", guestTimeFormat: "auto" };

export function validateDateTimeSettings(value: unknown, fallback: TimeFormat = "auto"): DateTimePreferences {
  const settings = value as DateTimePreferences;
  if (!settings || !["auto", "de-DE", "en-GB", "en-US"].includes(settings.region)) {
    throw new Error("Invalid date/time settings");
  }
  const guestTimeFormat = settings.guestTimeFormat === undefined ? fallback : settings.guestTimeFormat;
  if (!["auto", "12", "24"].includes(settings.timeFormat) || !["auto", "12", "24"].includes(guestTimeFormat)) {
    throw new Error("Invalid date/time settings");
  }
  return { region: settings.region, timeFormat: settings.timeFormat, guestTimeFormat };
}

export function getDateTimeSettings(db: Database.Database): DateTimePreferences {
  const row = db.prepare("SELECT value FROM settings WHERE key='date_time_defaults'").get() as { value: string } | undefined;
  return row ? validateDateTimeSettings(JSON.parse(row.value)) : { ...defaults };
}
