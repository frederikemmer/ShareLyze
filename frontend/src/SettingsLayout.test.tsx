// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { setLanguage, t, useLanguage } from "./i18n";
import { SettingsItem, SettingsLayout } from "./SettingsLayout";
import { SettingsSection } from "./SettingsSection";

it("shows and focuses settings found in either language without replacing form drafts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const find = <T extends HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
  const click = async (selector: string) => act(async () => find(selector).click());
  const enterSearch = async (query: string) => act(async () => {
    const input = find<HTMLInputElement>('input[type="search"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  function Example() {
    useLanguage();
    return <SettingsLayout
      links={<SettingsItem id="origin"><SettingsSection title={t("Öffentliche Linkadresse")}><input id="draft" defaultValue="https://example.org"/></SettingsSection></SettingsItem>}
      privacy={<SettingsItem id="proxy"><SettingsSection title={t("Vertrauenswürdige Proxys")}><input id="proxy-draft"/></SettingsSection></SettingsItem>}
      storage={null}
      display={null}
    />;
  }

  try {
    await act(async () => {
      setLanguage("de");
      root.render(<Example/>);
    });
    expect(find("#settings-category-0 h2").textContent).toBe("Öffentliche Linkadresse");
    expect(find("#draft").closest("[hidden]")).toBeNull();
    expect(container.querySelector(".settings-panels button[aria-expanded]")).toBeNull();
    await enterSearch("vertrauenswurdige proxy");
    expect(find(".settings-results button").textContent).toContain("Vertrauenswürdige Proxys");
    await click(".settings-results button");
    expect(find("#settings-category-1").hidden).toBe(false);
    expect(find("#proxy-draft").closest("[hidden]")).toBeNull();
    expect(document.activeElement).toBe(find("#settings-category-1 [tabindex]"));

    await act(async () => setLanguage("en"));
    await enterSearch("domain");
    expect(find(".settings-results button").textContent).toContain("Public link URL");
    await click(".settings-results button");
    const draft = find<HTMLInputElement>("#draft");
    draft.value = "https://draft.example.org";
    await click('.settings-categories [aria-controls="settings-category-1"]');
    expect(find("#proxy-draft").closest("[hidden]")).toBeNull();
    await click('.settings-categories [aria-controls="settings-category-0"]');
    expect(find("#draft")).toBe(draft);
    expect(draft.value).toBe("https://draft.example.org");

    await enterSearch("no matching setting");
    expect(find('[role="status"]').textContent).toBe("No settings found.");
  } finally {
    await act(async () => { root.unmount(); setLanguage("de"); });
    container.remove();
    vi.unstubAllGlobals();
  }
});
