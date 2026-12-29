import { Copy, FileText, Plus, X } from "lucide-react";
import { shareTextLimits, type ShareTextBlock } from "../../shared/share-text";
import { t } from "./i18n";

export function ShareTextEditor({ blocks, onChange }: { blocks: ShareTextBlock[]; onChange: (blocks: ShareTextBlock[]) => void }) {
  return <div className="share-text-blocks">
    {blocks.map((block, index) => {
      const update = (patch: Partial<ShareTextBlock>) => onChange(blocks.map((existing, i) => i === index ? { ...existing, ...patch } : existing));
      return <fieldset key={index} className="share-text-editor">
        <label className="compact-field"><span>{t("Titel (optional)")}</span>
          <input value={block.title ?? ""} maxLength={shareTextLimits.title} onChange={(e) => update({ title: e.target.value })} />
        </label>
        <label className="compact-field"><span>{t("Text oder Befehl")}</span>
          <textarea required value={block.text} maxLength={shareTextLimits.text} onChange={(e) => update({ text: e.target.value })} />
        </label>
        <button type="button" className="secondary" onClick={() => onChange(blocks.filter((_, i) => i !== index))}><X size={16} aria-hidden="true" /> {t("Textblock entfernen")}</button>
      </fieldset>;
    })}
    {blocks.length < shareTextLimits.blocks && <button type="button" className="secondary" onClick={() => onChange([...blocks, { text: "" }])}><Plus size={16} aria-hidden="true" /> {t("Textblock hinzufügen")}</button>}
  </div>;
}

export function ShareTextBlocks({ blocks, onCopy }: { blocks: ShareTextBlock[]; onCopy: (text: string) => void }) {
  return <div className="share-text-blocks">
    {blocks.map((block, index) => <section key={index} className="share-text-block">
      <div className="share-text-header">
        <h2><FileText size={16} aria-hidden="true" /> {block.title || t("Textblock")}</h2>
        <button type="button" className="secondary" onClick={() => onCopy(block.text)}><Copy size={16} aria-hidden="true" /> {t("Kopieren")}</button>
      </div>
      <pre>{block.text}</pre>
    </section>)}
  </div>;
}
