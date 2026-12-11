import english from "./messages.en.json";

export type Language = "de" | "en";
export type Message = keyof typeof english;
export const defaultLanguage: Language = "en";
export const languageCookie = "sharelyze_language";

export function supportedLanguage(locale: string): Language | undefined {
  const language = locale.toLowerCase().split("-")[0];
  return language === "en" || language === "de" ? language : undefined;
}

export function savedLanguage(cookies: string): Language | undefined {
  const value = cookies.split(";").map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith(languageCookie + "="))?.slice(languageCookie.length + 1);
  return value === "de" || value === "en" ? value : undefined;
}

export function translate(language: Language, message: Message, ...values: (string | number)[]): string {
  const text = language === "en" ? english[message] : message;
  return text.replace(/\{(\d+)\}/g, (placeholder, index) => String(values[Number(index)] ?? placeholder));
}
