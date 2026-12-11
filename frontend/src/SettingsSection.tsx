import { useSettingsDisclosure } from "./SettingsLayout";
import { t } from "./i18n";
import { useId, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { SettingsHelp } from "./SettingsHelp";

export function SettingsSection({title, help, children}: {title:string; help?:ReactNode; children:ReactNode}) {
  const [open,toggleOpen]=useSettingsDisclosure();
  const id=useId();
  return <div className="settings-block">
    <div className="proxy-settings-heading"><button type="button" className="proxy-settings-toggle" aria-expanded={open} aria-controls={id} onClick={toggleOpen}><ChevronRight size={18} aria-hidden="true"/><h2>{title}</h2></button>{help && <SettingsHelp label={t("Hinweise zu {0}", title)}>{help}</SettingsHelp>}</div>
    <div id={id} hidden={!open} className="settings-section-content">{children}</div>
  </div>;
}
