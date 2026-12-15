// Contracts §32: Settings → Organization → Address for links — one of the server's addresses or a
// typed one in `org.settings.link_url`, empty = automatic; the other keys of `settings` survive.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import type { ServerInfo } from "../lib/admin.ts";
import { clearSessionToken } from "../lib/session.ts";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { createAdminRig, type FakeCall, SITE_1 } from "./admin-rig.tsx";

const ROUTES = <Route path="/settings/organization" element={<OrganizationPage />} />;

const SERVER: Partial<ServerInfo> = {
  addresses: [
    "https://100.101.102.103:8434/",
    "https://192.168.1.44:8434/",
    "https://plant-pc.local:8434/",
    "https://127.0.0.1:8434/",
  ],
  link_url: "https://192.168.1.44:8434",
  link_url_automatic: "https://192.168.1.44:8434",
};

function serverApi(call: FakeCall) {
  if (call.method === "GET" && call.path === "/api/admin/server") {
    return { status: 200, body: SERVER };
  }
  return undefined;
}

describe("Settings → Organization: address for links", { timeout: 20_000 }, () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("an admin picks a server address, types another one, and goes back to automatic", async () => {
    const rig = await createAdminRig(240, { api: serverApi });
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const settings = () => [...rig.authority.store.scan("org")][0]?.fields.settings;
    // a key another form owns, to see it survive
    fireEvent.click(await screen.findByLabelText("Accept problem reports without sign-in"));
    await waitFor(() => expect(settings()).toEqual({ anonymous_reports: false }));
    rig.clock.advance(1000);

    const form = screen.getByRole("form", { name: "Address for links" });
    const select = within(form).getByLabelText("Address for links") as HTMLSelectElement;
    await waitFor(() =>
      expect(select.selectedOptions[0]?.textContent).toBe("Automatic (https://192.168.1.44:8434)"),
    );
    // the server's addresses without the trailing slash, loopback left out
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Automatic (https://192.168.1.44:8434)",
      "https://100.101.102.103:8434",
      "https://192.168.1.44:8434",
      "https://plant-pc.local:8434",
      "Another address…",
    ]);
    const save = within(form).getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);

    fireEvent.change(select, { target: { value: "https://plant-pc.local:8434" } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(settings()).toEqual({
        anonymous_reports: false,
        link_url: "https://plant-pc.local:8434",
      }),
    );
    rig.clock.advance(1000);

    // typed: a trailing slash is dropped; a wrong one is refused before anything is written
    fireEvent.change(select, { target: { value: "other" } });
    const typed = within(form).getByLabelText("Address") as HTMLInputElement;
    fireEvent.change(typed, { target: { value: "http://cmms.plant.example" } });
    fireEvent.click(save);
    expect((await within(form).findByRole("alert")).textContent).toContain(
      "Enter an address like https://192.168.1.44:8434",
    );
    expect((settings() as Record<string, unknown>).link_url).toBe("https://plant-pc.local:8434");
    fireEvent.change(typed, { target: { value: " https://cmms.plant.example/ " } });
    fireEvent.click(save);
    await waitFor(() =>
      expect((settings() as Record<string, unknown>).link_url).toBe("https://cmms.plant.example"),
    );
    // the stored address is not one of the server's: it shows as typed
    await waitFor(() => expect(select.value).toBe("other"));
    expect((within(form).getByLabelText("Address") as HTMLInputElement).value).toBe(
      "https://cmms.plant.example",
    );
    rig.clock.advance(1000);

    fireEvent.change(select, { target: { value: "" } });
    fireEvent.click(save);
    await waitFor(() => expect(settings()).toEqual({ anonymous_reports: false }));
  });

  it("a manager sees the choice but cannot change it, and the server is not asked", async () => {
    const rig = await createAdminRig(241, { role: "manager", sites: [SITE_1], api: serverApi });
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const form = await screen.findByRole("form", { name: "Address for links" });
    const select = within(form).getByLabelText("Address for links") as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.selectedOptions[0]?.textContent).toBe("Automatic");
    expect(within(form).queryByRole("button", { name: "Save" })).toBeNull();
    expect(rig.calls.filter((c) => c.path === "/api/admin/server")).toEqual([]);
  });
});
