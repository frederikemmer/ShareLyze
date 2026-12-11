import { useSyncExternalStore } from "react";
import { defaultLanguage, languageCookie, supportedLanguage, translate, type Language, type Message } from "../../shared/i18n";

let language: Language = typeof document === "undefined" ? "de" :
  (navigator.languages ?? [navigator.language]).map(supportedLanguage).find(Boolean) ?? defaultLanguage;

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function getLanguage() { return language; }
export function useLanguage() { return useSyncExternalStore(subscribe, getLanguage, getLanguage); }

if (typeof document !== "undefined") document.documentElement.lang = language;

export function setLanguage(next: Language) {
  document.cookie = `${languageCookie}=${next}; Path=/; Max-Age=31536000; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
  applyLanguage(next);
}

export function applyLanguage(next: Language) {
  if (next === language) return;
  language = next;
  document.documentElement.lang = next;
  for (const listener of listeners) listener();
}

export function t(message: Message, ...values: (string | number)[]) {
  return translate(language, message, ...values);
}
