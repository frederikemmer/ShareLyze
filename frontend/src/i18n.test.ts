import { expect, it } from "vitest";
import english from "../../shared/messages.en.json";
import { savedLanguage, supportedLanguage, translate } from "../../shared/i18n";

it("keeps all placeholders in both languages and translates dynamic labels", () => {
  const placeholders = (text: string) => [...new Set(text.match(/\{\d+\}/g) ?? [])].sort();
  for (const [german, translation] of Object.entries(english)) {
    expect(translation.trim(), german).not.toBe("");
    expect(placeholders(translation), german).toEqual(placeholders(german));
  }
  expect(translate("de", "Freigabe /{0} löschen", "dateien")).toBe("Freigabe /dateien löschen");
  expect(translate("en", "Freigabe /{0} löschen", "dateien")).toBe("Delete share /dateien");
  expect(translate("en", "Anfrage fehlgeschlagen ({0}).", 0)).toBe("Request failed (0).");
});

it("recognizes supported browser locales and reads valid saved preferences", () => {
  expect(supportedLanguage("en-GB")).toBe("en");
  expect(supportedLanguage("de-AT")).toBe("de");
  expect(supportedLanguage("fr-FR")).toBeUndefined();
  expect(savedLanguage("session=abc; sharelyze_language=en")).toBe("en");
  expect(savedLanguage("sharelyze_language=fr")).toBeUndefined();
});
