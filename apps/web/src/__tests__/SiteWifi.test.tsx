// Contracts §177.2 on screen: Settings → Organization → Sites — the field «Plant Wi-Fi networks»
// as a chip list (Add and Enter add, × removes, ten at most, 1–32 characters, each once), the
// Wi-Fi column of the Sites table, and what Save writes: `wifi_ssids` only when the list changed,
// `null` when it was emptied, a name typed but not added added at Save, a bad one stopping the save.

import { testkit } from "@lkup/sync";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { createAdminRig, SITE_1 } from "./admin-rig.tsx";

configure({ asyncUtilTimeout: 8_000 });

const ROUTES = <Route path="/settings/organization" element={<OrganizationPage />} />;

type Rig = Awaited<ReturnType<typeof createAdminRig>>;

const wifiOf = (rig: Rig, id = SITE_1) => rig.authority.store.get("site", id)?.fields.wifi_ssids;

/** Opens the edit form of Site 1. */
async function openEdit(rig: Rig): Promise<HTMLElement> {
  render(<rig.App path="/settings/organization" routes={ROUTES} />);
  const sites = await screen.findByRole("table", { name: "Sites" });
  const row = (await within(sites).findByText("Site 1")).closest("tr") as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
  return screen.findByRole("form", { name: "Edit site" });
}

/** The field's input, its Add button and the names in the list. */
function field(form: HTMLElement) {
  const box = within(form).getByTestId("site-wifi");
  return {
    input: within(box).getByLabelText(/^Plant Wi-Fi networks/) as HTMLInputElement,
    add: within(box).getByRole("button", { name: "Add network" }),
    names: () =>
      within(box)
        .queryAllByTestId("site-wifi-chip")
        .map((c) => c.querySelector(".ui-mono")?.textContent),
    remove: (name: string) =>
      fireEvent.click(within(box).getByRole("button", { name: `Remove ${name}` })),
  };
}

/** What the sync log holds for Site 1's updates, newest last: the payload keys of each. */
async function updateKeys(rig: Rig): Promise<string[][]> {
  const pulled = await rig.authority.pull(0, { node_id: rig.node.node_id });
  return pulled.ops
    .filter((o) => o.entity === "site" && o.entity_id === SITE_1 && o.kind === "update")
    .map((o) => Object.keys(o.payload).filter((k) => k !== "updated_at" && k !== "_base"));
}

describe("Settings → Organization → Sites → Plant Wi-Fi networks (contracts §177.2)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("adds names with Add and Enter, removes one, saves the list and shows it in the table", async () => {
    const rig = await createAdminRig(1771);
    const form = await openEdit(rig);
    const wifi = field(form);
    expect(wifi.names()).toEqual([]);

    fireEvent.change(wifi.input, { target: { value: "  Plant-Floor " } });
    fireEvent.click(wifi.add);
    expect(wifi.names()).toEqual(["Plant-Floor"]);
    expect(wifi.input.value).toBe("");

    // Enter adds the name and does not save the form
    fireEvent.change(wifi.input, { target: { value: "Plant guest" } });
    fireEvent.keyDown(wifi.input, { key: "Enter" });
    expect(wifi.names()).toEqual(["Plant-Floor", "Plant guest"]);
    fireEvent.change(wifi.input, { target: { value: "Office" } });
    fireEvent.keyDown(wifi.input, { key: "Enter" });
    wifi.remove("Plant guest");
    expect(wifi.names()).toEqual(["Plant-Floor", "Office"]);
    expect(wifiOf(rig) ?? null).toBeNull();
    expect(screen.queryByRole("form", { name: "Edit site" })).not.toBeNull();

    fireEvent.click(within(form).getByRole("button", { name: "Save site" }));
    await waitFor(() => expect(wifiOf(rig)).toEqual(["Plant-Floor", "Office"]));
    await waitFor(() => expect(screen.queryByTestId("site-form")).toBeNull());
    const row = within(screen.getByRole("table", { name: "Sites" }))
      .getByText("Site 1")
      .closest("tr") as HTMLElement;
    expect(row.textContent).toContain("Plant-Floor, Office");
    // the other site names none
    expect(
      within(screen.getByRole("table", { name: "Sites" }))
        .getByText("Site 2")
        .closest("tr")?.textContent,
    ).toContain("—");
  });

  it("refuses an empty name, a name over 32 characters, a repeat (after the trim) and an eleventh, with nothing saved", async () => {
    const rig = await createAdminRig(1772);
    const form = await openEdit(rig);
    const wifi = field(form);
    const alert = () =>
      within(form)
        .queryAllByRole("alert")
        .map((a) => a.textContent);

    fireEvent.keyDown(wifi.input, { key: "Enter" });
    expect(alert()).toEqual(["Type the name of a network first."]);

    fireEvent.change(wifi.input, { target: { value: "x".repeat(33) } });
    fireEvent.click(wifi.add);
    expect(alert()).toEqual(["A network name is at most 32 characters and 32 bytes."]);
    expect(wifi.names()).toEqual([]);

    // a name with seventeen two-byte characters is short enough in characters and too long in bytes
    fireEvent.change(wifi.input, { target: { value: "é".repeat(17) } });
    fireEvent.click(wifi.add);
    expect(alert()).toHaveLength(1);
    expect(wifi.names()).toEqual([]);

    fireEvent.change(wifi.input, { target: { value: "Plant" } });
    fireEvent.click(wifi.add);
    fireEvent.change(wifi.input, { target: { value: " Plant " } });
    fireEvent.click(wifi.add);
    expect(alert()).toEqual(["That network is already in the list."]);
    // typing again clears the message; capitals make another name
    fireEvent.change(wifi.input, { target: { value: "plant" } });
    expect(alert()).toEqual([]);
    fireEvent.click(wifi.add);
    expect(wifi.names()).toEqual(["Plant", "plant"]);

    for (let i = 3; i <= 10; i += 1) {
      fireEvent.change(wifi.input, { target: { value: `Net ${i}` } });
      fireEvent.click(wifi.add);
    }
    expect(wifi.names()).toHaveLength(10);
    fireEvent.change(wifi.input, { target: { value: "Eleventh" } });
    fireEvent.click(wifi.add);
    expect(alert()).toEqual(["A site names at most 10 networks."]);
    expect(wifi.names()).toHaveLength(10);

    // Save with the eleventh still typed does not save either
    fireEvent.click(within(form).getByRole("button", { name: "Save site" }));
    expect(alert()).toEqual(["A site names at most 10 networks."]);
    expect(await updateKeys(rig)).toEqual([]);
    expect(wifiOf(rig) ?? null).toBeNull();
  });

  it("a name typed but not added is added at Save; the write names wifi_ssids only when the list changed", async () => {
    const rig = await createAdminRig(1773);
    const form = await openEdit(rig);
    fireEvent.change(field(form).input, { target: { value: "Plant" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save site" }));
    await waitFor(() => expect(wifiOf(rig)).toEqual(["Plant"]));
    await waitFor(() => expect(screen.queryByTestId("site-form")).toBeNull());
    expect(await updateKeys(rig)).toEqual([["wifi_ssids"]]);

    // a second edit that changes only the code leaves the list out of its write
    const sites = screen.getByRole("table", { name: "Sites" });
    fireEvent.click(
      within(within(sites).getByText("Site 1").closest("tr") as HTMLElement).getByRole("button", {
        name: "Edit",
      }),
    );
    const again = await screen.findByRole("form", { name: "Edit site" });
    expect(field(again).names()).toEqual(["Plant"]);
    fireEvent.change(within(again).getByLabelText(/^Code/), { target: { value: "MAIN" } });
    fireEvent.click(within(again).getByRole("button", { name: "Save site" }));
    await waitFor(() => expect(rig.authority.store.get("site", SITE_1)?.fields.code).toBe("MAIN"));
    expect(await updateKeys(rig)).toEqual([["wifi_ssids"], ["code"]]);
    expect(wifiOf(rig)).toEqual(["Plant"]);
  });

  it("emptying the list writes null, not an empty array", async () => {
    const rig = await createAdminRig(1774);
    await testkit.pushAccepted(rig.authority, rig.system, [
      await rig.system.op("site", SITE_1, "update", { wifi_ssids: ["Plant"] }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const form = await openEdit(rig);
    const wifi = field(form);
    expect(wifi.names()).toEqual(["Plant"]);
    wifi.remove("Plant");
    fireEvent.click(within(form).getByRole("button", { name: "Save site" }));
    await waitFor(() => expect(wifiOf(rig)).toBeNull());
    expect(await updateKeys(rig)).toContainEqual(["wifi_ssids"]);
  });

  it("a new site is created with its names, and with none when the list is empty", async () => {
    const rig = await createAdminRig(1775);
    render(<rig.App path="/settings/organization" routes={ROUTES} />);
    const create = async (name: string, names: string[]) => {
      fireEvent.click(await screen.findByRole("button", { name: "Add site" }));
      const form = await screen.findByTestId("site-form");
      fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: name } });
      for (const ssid of names) {
        fireEvent.change(field(form).input, { target: { value: ssid } });
        fireEvent.click(field(form).add);
      }
      fireEvent.click(within(form).getByRole("button", { name: "Add site" }));
      await waitFor(() => expect(screen.queryByTestId("site-form")).toBeNull());
    };
    await create("Annex", ["Annex-WiFi"]);
    await create("Depot", []);
    await waitFor(() => {
      const byName = (n: string) =>
        [...rig.authority.store.scan("site")].find((s) => s.fields.name === n)?.fields;
      expect(byName("Annex")?.wifi_ssids).toEqual(["Annex-WiFi"]);
      expect(byName("Depot")).toBeDefined();
      expect(
        "wifi_ssids" in (byName("Depot") ?? {}) ? byName("Depot")?.wifi_ssids : null,
      ).toBeNull();
    });
  });
});
