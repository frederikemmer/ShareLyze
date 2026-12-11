import { useSyncExternalStore } from "react";
import { languageCookie, savedLanguage, supportedLanguage, translate, type Language, type Message } from "../../shared/i18n";

let language: Language = typeof document === "undefined" ? "de" :
  savedLanguage(document.cookie) ??
  (navigator.languages ?? [navigator.language]).map(supportedLanguage).find(Boolean) ??
  "de";

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function getLanguage() { return language; }
export function useLanguage() { return useSyncExternalStore(subscribe, getLanguage, getLanguage); }

if (typeof document !== "undefined") document.documentElement.lang = language;

export function setLanguage(next: Language) {
  if (next === language) return;
  language = next;
  document.documentElement.lang = next;
  document.cookie = `${languageCookie}=${next}; Path=/; Max-Age=31536000; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
  for (const listener of listeners) listener();
}

export function t(message: Message, ...values: (string | number)[]) {
  return translate(language, message, ...values);
}
