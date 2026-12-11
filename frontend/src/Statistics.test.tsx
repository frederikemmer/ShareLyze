// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Statistics } from "./Statistics";

async function withStatistics(check: (container: HTMLDivElement, requests: URL[]) => Promise<void>) {
  const requests: URL[] = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (path: string) => {
    const url = new URL(path, "http://localhost");
    requests.push(url);
    if (url.pathname === "/api/analytics/report") {
      return Response.json({ total: 0, links: [] });
    }
    if (url.pathname === "/api/analytics/timeline") {
      const from = new Date(url.searchParams.get("from") + "T00:00:00.000Z");
      const to = new Date(url.searchParams.get("to") + "T00:00:00.000Z");
      to.setUTCDate(to.getUTCDate() + 1);
      return Response.json({ from: from.toISOString(), to: to.toISOString(), resolution: url.searchParams.get("resolution"), rows: [] });
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <Statistics data={null} dateTimeSettings={{ region: "auto", timeFormat: "auto" }}
        slug="new-share" onSlugChange={vi.fn()} />,
    ));
    await check(container, requests);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
}

it("selects a linked share with no events and scopes both statistics requests", async () => {
  await withStatistics(async (container, requests) => {
    expect(container.querySelector<HTMLSelectElement>(".statistics-scope select")?.value).toBe("new-share");
    expect(requests.map(url => [url.pathname, url.searchParams.get("slug")])).toEqual([
      ["/api/analytics/report", "new-share"],
      ["/api/analytics/timeline", "new-share"],
    ]);
    expect(container.querySelector(".statistics-chart-card .empty-state")).not.toBeNull();
  });
});

it("applies a traffic filter and preserves it when additional filters are collapsed", async () => {
  await withStatistics(async (container, requests) => {
    const toggle = container.querySelector<HTMLButtonElement>(".statistics-filter-toggle")!;
    const panel = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(panel.hidden).toBe(true);
    await act(async () => toggle.click());
    expect(panel.hidden).toBe(false);

    const traffic = panel.querySelector("select")!;
    await act(async () => {
      traffic.value = "bots";
      traffic.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(requests.slice(-2).map(url => [url.searchParams.get("slug"), url.searchParams.get("traffic")]))
      .toEqual([["new-share", "bots"], ["new-share", "bots"]]);

    const count = requests.length;
    await act(async () => toggle.click());
    expect(panel.hidden).toBe(true);
    expect(toggle.querySelector(".statistics-filter-dot")).not.toBeNull();
    expect(traffic.value).toBe("bots");
    expect(requests).toHaveLength(count);
  });
});
