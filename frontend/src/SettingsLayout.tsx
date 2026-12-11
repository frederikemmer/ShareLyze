import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Globe, HardDrive, Link2, Search, Shield } from "lucide-react";
import type { Message } from "../../shared/i18n";
import { t, useLanguage } from "./i18n";

const literalKeywords = ["PUBLIC_ORIGIN", "TRUSTED_PROXIES", "Docker Compose"] as const;
type LiteralKeyword = typeof literalKeywords[number];

const categories = [
  { title: "Links", icon: Link2, items: [
    ["origin", "Öffentliche Linkadresse", "Domain", "PUBLIC_ORIGIN"],
    ["slugs", "Kurznamen", "Stellen", "Zeichensatz", "Schreibweise"],
  ] },
  { title: "Zugriff & Datenschutz", icon: Shield, items: [
    ["proxy", "Vertrauenswürdige Proxys", "Erlaubte Proxy-Adressen (eine pro Zeile)", "TRUSTED_PROXIES"],
    ["geo", "Standort und Netzanbieter", "Standortdaten aktualisieren"],
  ] },
  { title: "Dateien & Speicher", icon: HardDrive, items: [
    ["sources", "Speicherquellen", "Docker Compose"],
    ["uploads", "Upload-Filter", "Ausgeschlossene Namen"],
    ["retention", "Aufbewahrung", "Statistiken (Tage, leer = dauerhaft)", "Nicht zugeordnete Uploads (Tage)", "Vorschau-Cache (Tage)"],
    ["trash", "Papierkorb", "Aufbewahrung (Tage)"],
    ["cache", "Vorschau-Cache", "Vorschauen vorbereiten", "Cache leeren"],
  ] },
  { title: "Darstellung", icon: Globe, items: [
    ["region", "Region und Zeitformat", "Region", "Zeitformat"],
  ] },
] as const satisfies readonly {
  title: Message;
  icon: typeof Link2;
  items: readonly (readonly [string, Message, ...(Message | LiteralKeyword)[]])[];
}[];

type SettingId = typeof categories[number]["items"][number][0];
const Jump = createContext<{ id: SettingId } | null>(null);
const ItemJump = createContext<object | null>(null);

export function SettingsItem({ id, children }: { id: SettingId; children: ReactNode }) {
  const jump = useContext(Jump);
  const target = jump?.id === id ? jump : null;
  const item = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (target) item.current?.focus();
  }, [target]);
  return <ItemJump.Provider value={target}>
    <div ref={item} tabIndex={-1}>{children}</div>
  </ItemJump.Provider>;
}

export function useSettingsDisclosure() {
  const target = useContext(ItemJump);
  const [disclosure, setDisclosure] = useState<{ target: object | null; open: boolean }>({ target: null, open: false });
  if (target && target !== disclosure.target) setDisclosure({ target, open: true });
  return [disclosure.open, () => setDisclosure({ target, open: !disclosure.open })] as const;
}

const normalize = (value: string) => value.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ß/g, "ss");

export function SettingsLayout({ links, privacy, storage, display }: {
  links: ReactNode; privacy: ReactNode; storage: ReactNode; display: ReactNode;
}) {
  useLanguage();
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState("");
  const [jump, setJump] = useState<{ id: SettingId } | null>(null);
  const sections = [links, privacy, storage, display];
  const terms = normalize(query).trim().split(/\s+/).filter(Boolean);
  const searching = terms.length > 0;
  const results = searching ? categories.flatMap(({ title: category, items }, index) =>
    items.filter(([, title, ...keywords]) => {
      const text = normalize([t(category), t(title), ...keywords.map(keyword =>
        literalKeywords.some(literal => literal === keyword)
          ? keyword : t(keyword as Message))].join(" "));
      return terms.every(term => text.includes(term));
    }).map(([id, title]) => ({ id, title, category, index }))) : [];

  function select(index: number, id?: SettingId) {
    setActive(index);
    setQuery("");
    if (id) setJump({ id });
  }

  return <>
    <header className="settings-page-heading">
      <h1>{t("Einstellungen")}</h1>
      <label className="search-field settings-search">
        <Search size={16} aria-hidden="true"/>
        <input type="search" aria-label={t("Einstellungen suchen")} placeholder={t("Einstellungen suchen")} value={query} onChange={event => setQuery(event.target.value)}/>
      </label>
    </header>
    <div className="settings-workspace">
      <nav className="share-mode-toggle settings-categories" aria-label={t("Einstellungsbereiche")}>
        {categories.map(({ title, icon: Icon }, index) =>
          <button type="button" key={title} aria-pressed={index === active} aria-controls={`settings-category-${index}`} onClick={() => select(index)}>
            <Icon size={16} aria-hidden="true"/>{t(title)}
          </button>)}
      </nav>
      <div className="settings-panels">
        <Jump.Provider value={jump}>
          {categories.map(({ title }, index) => <div key={title} id={`settings-category-${index}`} hidden={searching || index !== active}>
            <h2 className="settings-category-heading">{t(title)}</h2>
            {sections[index]}
          </div>)}
        </Jump.Provider>
        {searching && <div>
          <h2 className="settings-category-heading">{t("Suchergebnisse")}</h2>
          <p role="status">{results.length ? t("Gefundene Einstellungen: {0}", results.length) : t("Keine Einstellung gefunden.")}</p>
          <ul className="stat-list settings-results">
            {results.map(({ id, title, category, index }) => <li key={id}>
              <button type="button" className="link-create-toggle" onClick={() => select(index, id)}>
                <span>{t(title)}<small>{t(category)}</small></span><ChevronRight size={16} aria-hidden="true"/>
              </button>
            </li>)}
          </ul>
        </div>}
      </div>
    </div>
  </>;
}
