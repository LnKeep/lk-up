// Parts tidy-up on the web (contracts §94): Merge duplicates… on the kept part's page — two sites'
// copies of one bearing become one org-wide part in one `writeMany`, the stock per site the same
// sum, the machine row re-pointed, the duplicate's page says where it went and its old label opens
// the kept part; Stock by site → Limits… sets site 2's own minimum and maximum, which the lamp,
// Reorder and the list's Below minimum at site 2 read; Receive… in packs of 10 receives packs × 10
// at the pack's price ÷ 10. All against the in-process authority on the real matrix.

import { PersistentClientNode } from "@lkup/db-client";
import { type LocalWrite, testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { createRig, type Rig, SITE_1, SITE_2 } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/parts" element={<PartsPage />} />
    <Route path="/parts/:id" element={<PartDetailPage />} />
  </Routes>
);

async function seed(rig: Rig, ops: Array<Promise<Awaited<ReturnType<testkit.TestNode["op"]>>>>) {
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, await Promise.all(ops));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

async function serverHas(check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(check()).toBe(true);
  }, SLOW);
}

/** Σ live delta per site of the given parts on the authority. */
function stockBySite(rig: Rig, ids: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of rig.authority.store.scan("inventory_movement")) {
    if (m.cls !== "row" || m.retracted_by !== null || m.fields.retracts != null) continue;
    if (!ids.includes(String(m.fields.part_id))) continue;
    const site = String(m.fields.site_id);
    out[site] = (out[site] ?? 0) + Number(m.fields.delta);
  }
  return out;
}

interface Plant {
  rooms: Record<string, string>;
  asset2: string;
}

async function storerooms(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const rooms = { [SITE_1]: system.newId(), [SITE_2]: system.newId() };
  const asset2 = system.newId();
  await seed(rig, [
    system.op("storeroom", rooms[SITE_1] as string, "create", { site_id: SITE_1 }),
    system.op("storeroom", rooms[SITE_2] as string, "create", { site_id: SITE_2 }),
    system.op("asset", asset2, "create", { site_id: SITE_2, name: "Press B", code: "B-1" }),
  ]);
  return { rooms, asset2 };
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

describe("parts tidy-up (contracts §94)", { timeout: 60_000 }, () => {
  it("Merge duplicates…: site 2's copy joins site 1's part, which becomes shared; the stock per site and the machine move, history stays", async () => {
    const rig = await createRig(9400, { role: "manager", siteRoles: BOTH, systemWrites: true });
    const p = await storerooms(rig);
    const { system } = rig.stand;
    const kept = system.newId();
    const dup = system.newId();
    const fit = system.newId();
    await seed(rig, [
      system.op("part", kept, "create", {
        site_id: SITE_1,
        name: "Bearing 6204",
        code: "P-0042",
        unit: "pc",
        min_qty: 2,
      }),
      system.op("part", dup, "create", {
        site_id: SITE_2,
        name: "Bearing 6204-2RS",
        code: "P-0042",
        unit: "pc",
        min_qty: 4,
      }),
    ]);
    const receipt = (part: string, site: string, delta: number) =>
      system.op("inventory_movement", system.newId(), "append", {
        site_id: site,
        part_id: part,
        storeroom_id: p.rooms[site],
        delta,
        reason: "receipt",
      });
    await seed(rig, [
      receipt(kept, SITE_1, 5),
      receipt(dup, SITE_2, 3),
      system.op("part_compatibility", fit, "create", {
        site_id: SITE_2,
        part_id: dup,
        asset_id: p.asset2,
      }),
    ]);
    const before = stockBySite(rig, [kept, dup]);
    render(<rig.App path={`/parts/${kept}`}>{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("part-merge", {}, SLOW));
    const sheet = screen.getByTestId("merge-sheet");
    fireEvent.change(within(sheet).getByTestId("merge-search"), { target: { value: "2RS" } });
    const candidate = await within(sheet).findByTestId("merge-candidate", {}, SLOW);
    expect(candidate.getAttribute("data-part")).toBe(dup);
    fireEvent.click(within(candidate).getByRole("button", { name: "Pick" }));
    // the preview: shared by all sites, site 2's 3 pc move, one machine row
    expect(within(sheet).getByTestId("merge-shared")).toBeTruthy();
    const stock = within(sheet).getAllByTestId("merge-stock");
    expect(stock.map((s) => [s.getAttribute("data-site"), s.textContent])).toEqual([
      [SITE_1, expect.stringContaining("5 pc")],
      [SITE_2, expect.stringContaining("3 pc")],
    ]);
    expect(within(sheet).getByTestId("merge-counts").textContent).toContain("1 machine row");
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(within(sheet).getByTestId("merge-confirm"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    const ops = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(ops.map((o) => `${o.entity}/${o.kind}`)).toEqual([
      "part/update",
      "part/update",
      "part_site_limits/create",
      "part_compatibility/update",
      "inventory_movement/append",
      "inventory_movement/append",
      "part/delete",
    ]);
    await serverHas(() => rig.authority.store.get("part", dup)?.fields.deleted_at != null);
    expect(stockBySite(rig, [kept])).toEqual(before);
    expect(stockBySite(rig, [dup])).toEqual({ [SITE_2]: 0 });
    expect(rig.authority.store.get("part", kept)?.fields.site_id).toBeNull();
    expect(rig.authority.store.get("part_compatibility", fit)?.fields.part_id).toBe(kept);
    // site 2 keeps the duplicate's minimum of 4
    const limits = [...rig.authority.store.scan("part_site_limits")].map((r) => r.fields);
    expect(limits).toEqual([
      expect.objectContaining({ site_id: SITE_2, part_id: kept, min_qty: 4 }),
    ]);
    // the page lists the part merged here; the duplicate's page says where it went
    expect(await screen.findByTestId("part-merged", {}, SLOW)).toBeTruthy();
    cleanup();
    render(<rig.App path={`/parts/${dup}`}>{ROUTES}</rig.App>);
    const into = await screen.findByTestId("part-merged-into", {}, SLOW);
    expect(into.getAttribute("href")).toBe(`/parts/${kept}`);
  });

  it("Merge duplicates… counts and re-points asset templates: A 2 + B 3 on one template becomes one line A = 5 (contracts §96.1)", async () => {
    const rig = await createRig(9406, { role: "manager", siteRoles: BOTH, systemWrites: true });
    const { system } = rig.stand;
    const a = system.newId();
    const b = system.newId();
    const tpl = system.newId();
    await seed(rig, [
      system.op("part", a, "create", { site_id: SITE_1, name: "Belt A", code: "B-1", unit: "pc" }),
      system.op("part", b, "create", { site_id: SITE_1, name: "Belt B", code: "B-2", unit: "pc" }),
      system.op("asset_template", tpl, "create", {
        site_id: SITE_1,
        name: "Filler",
        bom: [
          { part_id: a, qty: 2 },
          { part_id: b, qty: 3 },
        ],
      }),
    ]);
    render(<rig.App path={`/parts/${a}`}>{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("part-merge", {}, SLOW));
    const sheet = screen.getByTestId("merge-sheet");
    fireEvent.change(within(sheet).getByTestId("merge-search"), { target: { value: "Belt B" } });
    const candidate = await within(sheet).findByTestId("merge-candidate", {}, SLOW);
    fireEvent.click(within(candidate).getByRole("button", { name: "Pick" }));
    expect(within(sheet).getByTestId("merge-counts").textContent).toContain("1 asset template");
    fireEvent.click(within(sheet).getByTestId("merge-confirm"));
    await serverHas(() => rig.authority.store.get("part", b)?.fields.deleted_at != null);
    expect(rig.authority.store.get("asset_template", tpl)?.fields.bom).toEqual([
      { part_id: a, qty: 5 },
    ]);
  });

  it("Limits… sets site 2's own minimum and maximum: the lamp, Reorder and Below minimum at site 2 read them", async () => {
    const rig = await createRig(9401, { role: "manager", siteRoles: BOTH, systemWrites: true });
    const p = await storerooms(rig);
    const { system } = rig.stand;
    const shared = system.newId();
    await seed(rig, [
      system.op("part", shared, "create", {
        site_id: null,
        name: "V-belt A42",
        code: "SH-7",
        unit: "pc",
        min_qty: 2,
        max_qty: 6,
      }),
    ]);
    await seed(rig, [
      system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_2,
        part_id: shared,
        storeroom_id: p.rooms[SITE_2],
        delta: 4,
        reason: "receipt",
      }),
    ]);
    render(<rig.App path={`/parts/${shared}`}>{ROUTES}</rig.App>);
    const line = async () =>
      (await screen.findAllByTestId("part-site", {}, SLOW)).find(
        (l) => l.getAttribute("data-site") === SITE_2,
      ) as HTMLElement;
    // 4 against the part's minimum 2: fine, nothing to order
    expect(
      within(await line())
        .getByTestId("part-stock")
        .getAttribute("data-level"),
    ).toBe("ok");
    fireEvent.click(within(await line()).getByTestId("part-site-limits"));
    const sheet = screen.getByTestId("site-limits-sheet");
    fireEvent.change(within(sheet).getByLabelText(/^Minimum/), { target: { value: "5" } });
    fireEvent.change(within(sheet).getByLabelText(/^Maximum/), { target: { value: "3" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    expect(await within(sheet).findByText("The maximum is below the minimum.")).toBeTruthy();
    fireEvent.change(within(sheet).getByLabelText(/^Maximum/), { target: { value: "12" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    await serverHas(() => [...rig.authority.store.scan("part_site_limits")].length === 1);
    await waitFor(
      () =>
        expect(within(screen.getByTestId("part-sites")).getByTestId("part-site-own")).toBeTruthy(),
      SLOW,
    );
    const now = await line();
    expect(within(now).getByTestId("part-stock").getAttribute("data-level")).toBe("stop");
    expect(within(now).getByTestId("part-site-reorder").textContent).toBe("Reorder 8 pc");
    // the list at site 2 reads the site's limits
    cleanup();
    render(<rig.App path={`/parts?site=${SITE_2}`}>{ROUTES}</rig.App>);
    const row = (await screen.findByRole("link", { name: "V-belt A42" }, SLOW)).closest(
      "tr",
    ) as HTMLElement;
    expect(within(row).getByTestId("part-stock").getAttribute("data-level")).toBe("stop");
    expect(within(row).getByTestId("part-row-reorder").textContent).toBe("8 pc");
    expect(screen.getByTestId("parts-below").textContent).toContain("1");
    // and «Use the part's» goes back to 2 to 6
    cleanup();
    render(<rig.App path={`/parts/${shared}`}>{ROUTES}</rig.App>);
    fireEvent.click(within(await line()).getByTestId("part-site-limits"));
    fireEvent.click(screen.getByTestId("site-limits-reset"));
    await serverHas(() =>
      [...rig.authority.store.scan("part_site_limits")].every((r) => r.fields.deleted_at != null),
    );
  });

  it("Receive… in packs of 10: 3 packs are 30 pc, $25.00 a pack is $2.50 a piece, the note says so", async () => {
    const rig = await createRig(9402, { role: "manager", siteRoles: BOTH, systemWrites: true });
    const p = await storerooms(rig);
    const { system } = rig.stand;
    const part = system.newId();
    await seed(rig, [
      system.op("part", part, "create", {
        site_id: SITE_1,
        name: "Fuse 2A",
        code: "P-0100",
        unit: "pc",
        unit_cost: 2,
      }),
    ]);
    render(<rig.App path={`/parts/${part}`}>{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("part-receive", {}, SLOW));
    const sheet = screen.getByTestId("receive-sheet");
    fireEvent.change(within(sheet).getByTestId("receive-pack"), { target: { value: "10" } });
    // the part's cost shown per pack while it was not typed over
    expect((within(sheet).getByLabelText(/^Price per pack/) as HTMLInputElement).value).toBe("20");
    fireEvent.change(within(sheet).getByLabelText(/^Packs/), { target: { value: "3" } });
    fireEvent.change(within(sheet).getByLabelText(/^Price per pack/), { target: { value: "25" } });
    expect(screen.getByTestId("movement-preview").textContent).toContain("Receives 30 pc");
    fireEvent.click(within(sheet).getByRole("button", { name: "Receive" }));
    await serverHas(() =>
      [...rig.authority.store.scan("inventory_movement")].some((m) => m.fields.part_id === part),
    );
    const m = [...rig.authority.store.scan("inventory_movement")].find(
      (r) => r.fields.part_id === part,
    );
    expect(m?.fields).toMatchObject({
      delta: 30,
      unit_cost_at: 2.5,
      reason: "receipt",
      storeroom_id: p.rooms[SITE_1],
      note: "3 packs of 10 pc",
    });
  });
});
