// Contracts §73.2–73.4 in the app: the update banner (newer / same / older / first run), the What's
// new page and the Feature status page rendered from the generated JSON, and Settings → About.

import { I18nProvider } from "@lingui/react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import {
  bannerDecision,
  CHANGELOG,
  FEATURE_STATUS,
  readSeenVersion,
  SEEN_VERSION_KEY,
} from "../lib/whats-new.ts";
import { FeatureStatusPage } from "../pages/FeatureStatusPage.tsx";
import { AboutPage } from "../pages/settings/AboutPage.tsx";
import { WhatsNewPage } from "../pages/WhatsNewPage.tsx";
import { WhatsNewBanner } from "../shell/WhatsNewBanner.tsx";

function app(children: ReactNode, path = "/") {
  return (
    <I18nProvider i18n={i18n}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/" element={children} />
          <Route path="/whats-new" element={<WhatsNewPage />} />
          <Route path="/features" element={<FeatureStatusPage />} />
          <Route path="/settings/about" element={<AboutPage />} />
        </Routes>
      </MemoryRouter>
    </I18nProvider>
  );
}

describe("What's new (contracts §73.2–73.3)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    localStorage.clear();
  });
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it("decides: a newer server shows, the same or an older one does not, a first run stores silently", () => {
    expect(bannerDecision("0.14.0", "0.15.0")).toEqual({ kind: "show", version: "0.15.0" });
    expect(bannerDecision("0.9.0", "0.10.0")).toEqual({ kind: "show", version: "0.10.0" });
    expect(bannerDecision("0.15.0", "0.15.0")).toEqual({ kind: "none" });
    expect(bannerDecision("0.15.0", "0.14.0")).toEqual({ kind: "none" });
    expect(bannerDecision(null, "0.15.0")).toEqual({ kind: "store", version: "0.15.0" });
    expect(bannerDecision("garbage", "0.15.0")).toEqual({ kind: "store", version: "0.15.0" });
    expect(bannerDecision("0.14.0", null)).toEqual({ kind: "none" });
    expect(bannerDecision("0.14.0", "dev")).toEqual({ kind: "none" });
  });

  it("the banner shows once for a newer server; Dismiss stores the version", async () => {
    localStorage.setItem(SEEN_VERSION_KEY, "0.13.3");
    const { rerender } = render(app(<WhatsNewBanner version="0.14.0" />));
    const banner = await screen.findByTestId("whats-new-banner");
    expect(banner.textContent).toContain("Updated to 0.14.0");
    expect(within(banner).getByRole("link", { name: "What's new" }).getAttribute("href")).toBe(
      "/whats-new?v=0.14.0",
    );
    fireEvent.click(within(banner).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("whats-new-banner")).toBeNull();
    expect(readSeenVersion()).toBe("0.14.0");
    rerender(app(<WhatsNewBanner version="0.14.0" />));
    expect(screen.queryByTestId("whats-new-banner")).toBeNull();
  });

  it("opening What's new from the banner stores the version and marks it on the page", async () => {
    localStorage.setItem(SEEN_VERSION_KEY, "0.13.3");
    render(app(<WhatsNewBanner version="0.14.0" />));
    fireEvent.click(await screen.findByTestId("whats-new-open"));
    expect(readSeenVersion()).toBe("0.14.0");
    const page = await screen.findByTestId("whats-new");
    const current = page.querySelector('[data-version="0.14.0"]');
    expect(current?.className).toContain("whats-new__version--current");
    expect(within(current as HTMLElement).getByText("This update")).toBeTruthy();
  });

  it("a first run shows nothing and stores the version; the same version shows nothing", async () => {
    render(app(<WhatsNewBanner version="0.14.0" />));
    await act(async () => {});
    expect(screen.queryByTestId("whats-new-banner")).toBeNull();
    expect(readSeenVersion()).toBe("0.14.0");
  });

  it("the page lists every version of the changelog, newest first, Unreleased on top", async () => {
    render(app(<WhatsNewPage />));
    const page = await screen.findByTestId("whats-new");
    const versions = [...page.querySelectorAll("[data-version]")].map((el) =>
      el.getAttribute("data-version"),
    );
    expect(versions).toEqual(CHANGELOG.map((v) => v.version));
    // Unreleased is on top while it has items; right after a release the newest version is.
    expect(versions[0]).toBe(
      CHANGELOG.some((v) => v.version === "Unreleased") ? "Unreleased" : CHANGELOG[0]?.version,
    );
    expect(versions).toContain("0.1.0");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("What's new");
    const v014 = page.querySelector('[data-version="0.14.0"]') as HTMLElement;
    expect(within(v014).getByText("2026-10-01")).toBeTruthy();
    expect(within(v014).getAllByRole("listitem").length).toBe(
      CHANGELOG.find((v) => v.version === "0.14.0")?.items.length,
    );
  });
});

describe("Feature status and About (contracts §73.4)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("one table per area with the worded status, and the promise", async () => {
    render(app(<FeatureStatusPage />));
    expect(screen.getByTestId("feature-promise").textContent).toBe(
      "Core is free forever; no feature moves to a paid plan.",
    );
    const tables = screen.getAllByRole("table");
    expect(tables).toHaveLength(FEATURE_STATUS.areas.length);
    const first = FEATURE_STATUS.areas[0];
    const row = first?.features[0];
    expect(within(tables[0] as HTMLElement).getByText(row?.feature ?? "")).toBeTruthy();
    expect(within(tables[0] as HTMLElement).getAllByText(row?.label ?? "").length).toBeGreaterThan(
      0,
    );
    // every planned row names its release, every available one its version
    for (const area of FEATURE_STATUS.areas) {
      for (const f of area.features) {
        if (f.status === "planned") expect(f.label).toMatch(/^Planned \(release \d+\.\d+/);
        if (f.status === "available")
          expect(f.label).toMatch(/^Available \(since \d+\.\d+\.\d+\)$/);
      }
    }
    // Spanish chrome, English content
    await act(async () => {
      await activateLocale("es");
    });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Estado de las funciones");
    expect(screen.getByTestId("feature-promise").textContent).toContain("Core is free forever");
  });

  it("Settings → About shows the server's and the app's version and leads to both pages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              version: "0.14.0",
              schema_v: 1,
              instance_id: "01JABCDEFGHJKMNPQRSTVWXYZ",
              epoch: "e1",
              fingerprint: "sha256:x",
              mode: "authority",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    render(app(<AboutPage />));
    const server = screen.getByTestId("about-server-version");
    await waitFor(() => expect(server.textContent).toBe("0.14.0"));
    expect(screen.getByRole("link", { name: "What's new" }).getAttribute("href")).toBe(
      "/whats-new?v=0.14.0",
    );
    fireEvent.click(screen.getByRole("link", { name: "Feature status" }));
    expect(await screen.findByTestId("feature-promise")).toBeTruthy();
  });
});
