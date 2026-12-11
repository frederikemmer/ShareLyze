import type { ReactNode } from "react";
import { t } from "./i18n";
import { SettingsHelp } from "./SettingsHelp";

export function SettingsSection({ title, help, children }: { title: string; help?: ReactNode; children: ReactNode }) {
  return <div className="settings-block">
    <div className="settings-section-heading">
      <h2>{title}</h2>
      {help && <SettingsHelp label={t("Hinweise zu {0}", title)}>{help}</SettingsHelp>}
    </div>
    <div className="settings-section-content">{children}</div>
  </div>;
}
