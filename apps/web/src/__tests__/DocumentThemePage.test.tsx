// Settings → Documents (contracts §135.5): the saved theme is shown, a preset brings its own
// colours and font, a typed hex only counts once it is a colour, Save writes
// `org.settings.document_theme` with the preset and what differs from it (the other keys kept),
// the sample is asked from the server for the draft theme; a manager reads and cannot save. Under
// the theme, **Machine case sheet** (contracts §155.3): an admin saves the cost of a downtime hour
// into `org.settings.downtime_hour_cost` (the other keys kept), an empty box removes it, a bad
// amount is refused before Save; a manager reads it and cannot change it.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { DocumentThemePage, previewPath, settingOf } from "../pages/settings/DocumentThemePage.tsx";
import { createAdminRig, SITE_1 } from "./admin-rig.tsx";

const ROUTES = <Route path="/settings/documents" element={<DocumentThemePage />} />;

function orgSettings(rig: Awaited<ReturnType<typeof createAdminRig>>): Record<string, unknown> {
  const org = [...rig.authority.store.scan("org")][0];
  return (org?.fields.settings as Record<string, unknown> | null) ?? {};
}

describe("Settings → Documents", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("settingOf keeps the preset and only what differs; previewPath carries the whole theme", () => {
    expect(
      settingOf({
        preset: "formal",
        primary: "#1f3a5f",
        secondary: "#6b6460",
        font: "source_serif",
      }),
    ).toEqual({
      preset: "formal",
    });
    expect(
      settingOf({
        preset: "modern",
        primary: "#c23a3f",
        secondary: "#45474d",
        font: "source_sans",
      }),
    ).toEqual({
      preset: "modern",
      primary: "#c23a3f",
      font: "source_sans",
    });
    expect(
      previewPath({
        preset: "andon",
        primary: "#15804d",
        secondary: "#45474d",
        font: "source_sans",
      }),
    ).toBe(
      "/api/print/theme-preview.pdf?preset=andon&primary=%2315804d&secondary=%2345474d&font=source_sans",
    );
  });

  it("an admin picks Formal, types a colour and saves; the org's other settings ride along", async () => {
    const rig = await createAdminRig(90, {
      api: (call) =>
        call.path.startsWith("/api/print/theme-preview.pdf")
          ? { status: 200, body: {} }
          : undefined,
    });
    const org = [...rig.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    await testkit.pushAccepted(rig.authority, rig.system, [
      await rig.system.op("org", org.entity_id, "update", {
        settings: { ...(org.fields.settings as object), anonymous_reports: false },
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    render(<rig.App path="/settings/documents" routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "Document theme" });
    expect((screen.getByTestId("theme-preset-modern") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("theme-save") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId("theme-preset-formal"));
    expect((screen.getByTestId("theme-primary") as HTMLInputElement).value).toBe("#1f3a5f");
    expect((screen.getByTestId("theme-font") as HTMLSelectElement).value).toBe("source_serif");

    // a half-typed hex is not a colour yet: the draft keeps navy until it is
    fireEvent.change(screen.getByTestId("theme-primary"), { target: { value: "#c2" } });
    expect(
      (screen.getByTestId("theme-primary") as HTMLInputElement).getAttribute("aria-invalid"),
    ).toBe("true");
    fireEvent.change(screen.getByTestId("theme-primary"), { target: { value: "#C23A3F" } });
    expect((screen.getByTestId("theme-primary") as HTMLInputElement).value).toBe("#C23A3F");

    fireEvent.click(screen.getByTestId("theme-save"));
    await waitFor(() => {
      expect(orgSettings(rig).document_theme).toEqual({ preset: "formal", primary: "#c23a3f" });
    });
    // the other keys stayed
    expect(orgSettings(rig).anonymous_reports).toBe(false);
    await waitFor(() =>
      expect((screen.getByTestId("theme-save") as HTMLButtonElement).disabled).toBe(true),
    );
  });

  it("a manager sees the saved theme and has no Save", async () => {
    const rig = await createAdminRig(91, { role: "manager", sites: [SITE_1] });
    const org = [...rig.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    await testkit.pushAccepted(rig.authority, rig.system, [
      await rig.system.op("org", org.entity_id, "update", {
        settings: { ...(org.fields.settings as object), document_theme: { preset: "andon" } },
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    render(<rig.App path="/settings/documents" routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "Document theme" });
    await waitFor(() =>
      expect((screen.getByTestId("theme-preset-andon") as HTMLInputElement).checked).toBe(true),
    );
    expect((screen.getByTestId("theme-preset-andon") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByTestId("theme-save")).toBeNull();
    expect(screen.getByText("Admins choose the theme; managers see it here.")).toBeTruthy();
  });

  it("an admin sets the cost of a downtime hour, the other settings ride along, an empty box removes it", async () => {
    const rig = await createAdminRig(92);
    const org = [...rig.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    await testkit.pushAccepted(rig.authority, rig.system, [
      await rig.system.op("org", org.entity_id, "update", {
        settings: { ...(org.fields.settings as object), document_theme: { preset: "andon" } },
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    render(<rig.App path="/settings/documents" routes={ROUTES} />);
    await screen.findByRole("heading", { level: 1, name: "Document theme" });
    const box = (await screen.findByTestId("case-cost")) as HTMLInputElement;
    const save = screen.getByTestId("case-cost-save") as HTMLButtonElement;
    expect(box.value).toBe("");
    expect(save.disabled).toBe(true);

    // an amount that is not money, with a third decimal, or not above zero is refused before Save
    for (const bad of ["abc", "12.345", "0"]) {
      fireEvent.change(box, { target: { value: bad } });
      expect(box.getAttribute("aria-invalid")).toBe("true");
      expect(save.disabled).toBe(true);
    }
    fireEvent.change(box, { target: { value: "1200.50" } });
    expect(box.getAttribute("aria-invalid")).toBeNull();
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(orgSettings(rig).downtime_hour_cost).toBe(1200.5));
    expect(orgSettings(rig).document_theme).toEqual({ preset: "andon" });
    await waitFor(() => expect(save.disabled).toBe(true));
    expect(box.value).toBe("1200.50");

    // an empty box removes the key and nothing else
    fireEvent.change(box, { target: { value: "" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect("downtime_hour_cost" in orgSettings(rig)).toBe(false));
    expect(orgSettings(rig).document_theme).toEqual({ preset: "andon" });
  });

  it("a manager sees the cost of a downtime hour and cannot change it", async () => {
    const rig = await createAdminRig(93, { role: "manager", sites: [SITE_1] });
    const org = [...rig.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    await testkit.pushAccepted(rig.authority, rig.system, [
      await rig.system.op("org", org.entity_id, "update", {
        settings: { ...(org.fields.settings as object), downtime_hour_cost: 850 },
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    render(<rig.App path="/settings/documents" routes={ROUTES} />);
    const box = (await screen.findByTestId("case-cost")) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe("850.00"));
    expect(box.disabled).toBe(true);
    expect(screen.queryByTestId("case-cost-save")).toBeNull();
    expect(screen.getByText("Admins set the cost; managers see it here.")).toBeTruthy();
  });
});
