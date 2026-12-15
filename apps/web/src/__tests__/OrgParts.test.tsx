// Org-wide parts on the web (contracts §76.5): the part form's «All sites» makes one part for every
// site (`site_id` null); the list shows it on every site with the «All sites» chip and the Site
// filter (a site: its parts and the shared ones with that site's stock; «All sites (shared)»: the
// shared ones only); the part page sums the person's sites with a Stock by site breakdown and
// receives into the chosen site's storeroom; a technician of site 2 finds it under Use a part… on
// a site-2 work order and takes it from site 2's storeroom. All against the in-process authority
// on the real matrix, the storerooms written by the stand's system like the server.

import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { PartFormPage } from "../pages/PartFormPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, SITE_2, seedWorkOrder } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/parts" element={<PartsPage />} />
    <Route path="/parts/new" element={<PartFormPage />} />
    <Route path="/parts/:id" element={<PartDetailPage />} />
    <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
  </Routes>
);

/** Records written by the stand's system (the server, or a manager the test is not). */
async function seed(rig: Rig, ops: Array<Promise<Awaited<ReturnType<testkit.TestNode["op"]>>>>) {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, await Promise.all(ops));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

interface Plant {
  rooms: Record<string, string>;
  shared: string;
  local: string;
}

/** Both storerooms, an org-wide bearing (5 at site 1, 1 at site 2, minimum 2) and a site-1 seal. */
async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const rooms = { [SITE_1]: system.newId(), [SITE_2]: system.newId() };
  const shared = system.newId();
  const local = system.newId();
  await seed(rig, [
    system.op("storeroom", rooms[SITE_1] as string, "create", { site_id: SITE_1 }),
    system.op("storeroom", rooms[SITE_2] as string, "create", { site_id: SITE_2 }),
    system.op("part", shared, "create", {
      site_id: null,
      name: "Bearing 6204",
      code: "SH-1",
      unit: "pc",
      unit_cost: 4,
      min_qty: 2,
    }),
    system.op("part", local, "create", { site_id: SITE_1, name: "Seal", code: "P-0002" }),
  ]);
  const receipt = (site: string, delta: number) =>
    system.op("inventory_movement", system.newId(), "append", {
      site_id: site,
      part_id: shared,
      storeroom_id: rooms[site],
      delta,
      reason: "receipt",
    });
  await seed(rig, [receipt(SITE_1, 5), receipt(SITE_2, 1)]);
  return { rooms, shared, local };
}

function movementsOf(rig: Rig) {
  return [...rig.authority.store.scan("inventory_movement")].filter((s) => s.cls === "row");
}

async function serverHas(check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(check()).toBe(true);
  }, SLOW);
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.15.0",
          schema_v: 1,
          instance_id: INSTANCE,
          epoch: "e",
          fingerprint: "sha256:x",
          mode: "authority",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(null, { status: 404 });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearSessionToken();
});

const BOTH = { [SITE_1]: "manager", [SITE_2]: "manager" } as const;

describe("org-wide parts (contracts §76.5)", { timeout: 60_000 }, () => {
  it("the form's «All sites» creates one part with no site", async () => {
    const rig = await createRig(7600, { role: "manager", siteRoles: BOTH, systemWrites: true });
    render(<rig.App path="/parts/new">{ROUTES}</rig.App>);
    const form = await screen.findByTestId("part-form", {}, SLOW);
    const site = within(form).getByTestId("part-site") as HTMLSelectElement;
    expect([...site.options].map((o) => o.textContent)).toEqual(["Site 1", "Site 2", "All sites"]);
    // the default stays the person's (first) site
    expect(site.value).toBe(SITE_1);
    fireEvent.change(site, { target: { value: "" } });
    expect(form.textContent).toContain("One part for every site");
    fireEvent.change(within(form).getByLabelText(/^Name/), { target: { value: "V-belt A42" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add part" }));
    await serverHas(() =>
      [...rig.authority.store.scan("part")].some((p) => p.fields.name === "V-belt A42"),
    );
    const made = [...rig.authority.store.scan("part")].find((p) => p.fields.name === "V-belt A42");
    expect(made?.fields.site_id).toBeNull();
    expect(made?.fields.code).toMatch(/^P-\d{4}$/);
  });

  it("the list: the chip, the Site filter with that site's stock, the shared ones only", async () => {
    const rig = await createRig(7601, { role: "manager", siteRoles: BOTH, systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path="/parts">{ROUTES}</rig.App>);
    const link = await screen.findByRole("link", { name: "Bearing 6204" }, SLOW);
    const row = link.closest("tr") as HTMLElement;
    expect(within(row).getByTestId("part-org-wide").textContent).toBe("All sites");
    // no site: the person's sites summed
    expect(within(row).getByTestId("part-stock").textContent).toContain("6 pc");
    cleanup();
    render(<rig.App path={`/parts?site=${SITE_2}`}>{ROUTES}</rig.App>);
    const atB = (await screen.findByRole("link", { name: "Bearing 6204" }, SLOW)).closest(
      "tr",
    ) as HTMLElement;
    // site 2: 1 against the minimum 2 — below it there, and the site-1 seal is not listed
    expect(within(atB).getByTestId("part-stock").textContent).toContain("1 pc");
    expect(within(atB).getByTestId("part-stock").getAttribute("data-level")).toBe("stop");
    expect(screen.queryByRole("link", { name: "Seal" })).toBeNull();
    expect(screen.getByTestId("parts-below").textContent).toContain("1");
    cleanup();
    render(<rig.App path="/parts?site=shared">{ROUTES}</rig.App>);
    await screen.findByRole("link", { name: "Bearing 6204" }, SLOW);
    expect(screen.queryByRole("link", { name: "Seal" })).toBeNull();
    expect(screen.getByTestId("parts-count").textContent).toBe("1 part");
    expect(p.local).toBeTruthy();
  });

  it("the part page: Stock by site, and Receive into the chosen site's storeroom", async () => {
    const rig = await createRig(7602, { role: "manager", siteRoles: BOTH, systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path={`/parts/${p.shared}`}>{ROUTES}</rig.App>);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Bearing 6204" }, SLOW),
    ).toBeTruthy();
    expect(screen.getByTestId("part-org-wide")).toBeTruthy();
    const sites = screen.getByTestId("part-sites");
    const lines = within(sites).getAllByTestId("part-site");
    expect(lines.map((l) => [l.getAttribute("data-site"), l.textContent])).toEqual([
      [SITE_1, expect.stringContaining("5 pc")],
      [SITE_2, expect.stringContaining("1 pc")],
    ]);
    // site 2 is below its minimum: reorder back to it
    expect(within(lines[1] as HTMLElement).getByTestId("part-site-reorder").textContent).toBe(
      "Reorder 1 pc",
    );
    // the movements name their site
    const moves = within(screen.getByTestId("part-movements")).getAllByTestId("movement");
    expect(moves.map((m) => m.textContent).sort()).toEqual([
      expect.stringContaining("Site 1+5 pc"),
      expect.stringContaining("Site 2+1 pc"),
    ]);
    // Receive 3 at site 2
    fireEvent.change(screen.getByTestId("part-act-site"), { target: { value: SITE_2 } });
    fireEvent.click(screen.getByTestId("part-receive"));
    const sheet = screen.getByTestId("receive-sheet");
    fireEvent.change(within(sheet).getByLabelText(/^Quantity/), { target: { value: "3" } });
    expect(screen.getByTestId("movement-preview").textContent).toContain("Stock after: 4 pc");
    fireEvent.click(within(sheet).getByRole("button", { name: "Receive" }));
    await serverHas(() => movementsOf(rig).length === 3);
    const received = movementsOf(rig).find((m) => m.fields.delta === 3);
    expect(received?.fields).toMatchObject({
      site_id: SITE_2,
      storeroom_id: p.rooms[SITE_2],
      part_id: p.shared,
      reason: "receipt",
    });
    await waitFor(
      () =>
        expect(
          within(screen.getByTestId("part-sites")).getAllByTestId("part-site")[1]?.textContent,
        ).toContain("4 pc"),
      SLOW,
    );
  });

  it("a technician of site 2: Use a part… lists the shared part with site 2's stock and takes it from site 2", async () => {
    const rig = await createRig(7603, {
      role: "technician",
      siteRoles: { [SITE_2]: "technician" },
      systemWrites: true,
    });
    const p = await plant(rig);
    const wo = await seedWorkOrder(rig, {
      title: "Conveyor B bearing",
      site_id: SITE_2,
      assignee_id: rig.person.actor_id,
    });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("wo-parts", {}, SLOW);
    fireEvent.click(await within(section).findByTestId("wo-parts-use", {}, SLOW));
    const sheet = within(section).getByTestId("use-part-sheet");
    fireEvent.change(within(sheet).getByTestId("use-part-search"), {
      target: { value: "bearing" },
    });
    const picks = within(within(sheet).getByTestId("use-part-matches")).getAllByTestId(
      "use-part-pick",
    );
    expect(picks.map((li) => li.getAttribute("data-part"))).toEqual([p.shared]);
    const pick = picks[0] as HTMLElement;
    expect(within(pick).getByTestId("part-org-wide")).toBeTruthy();
    expect(within(pick).getByTestId("part-stock").textContent).toContain("1 pc");
    fireEvent.click(within(pick).getByRole("button", { name: "Use" }));
    fireEvent.click(within(section).getByTestId("use-part-confirm"));
    await serverHas(() => movementsOf(rig).some((m) => m.fields.reason === "consumption"));
    const used = movementsOf(rig).find((m) => m.fields.reason === "consumption");
    expect(used?.fields).toMatchObject({
      site_id: SITE_2,
      storeroom_id: p.rooms[SITE_2],
      part_id: p.shared,
      delta: -1,
      work_order_id: wo,
    });
  });
});
