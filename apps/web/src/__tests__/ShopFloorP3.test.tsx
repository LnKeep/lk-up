// The shop-floor pass P3 (contracts §139): a vendor barcode resolves to the part by its
// manufacturer part number (§139.1), the last cause and action texts of a machine (§139.4), the
// unread ids a background round brought in (§139.5), and the Add reading tile of the scan landing
// (§139.3) against the in-process authority.

import type { EditableState, ReadableStore } from "@lkup/sync";
import { testkit } from "@lkup/sync";
import { render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { resolveScan } from "../lib/asset-open.ts";
import { recentCloseTexts } from "../lib/close-texts.ts";
import { newUnread, unreadIdsOf } from "../lib/notifications.tsx";
import { partByBarcode } from "../lib/parts.tsx";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function state(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { entity, entity_id: id, cls: "editable", fields } as unknown as EditableState;
}

describe("partByBarcode and resolveScan (contracts §139.1)", () => {
  const parts = [
    { id: "p1", code: "P-0042", mpn: "6205-2RS" },
    { id: "p2", code: "P-0043", mpn: null },
    { id: "p3", code: "P-0044", mpn: "4006381333931", merged_into: "p1" },
  ];

  it("the code first, then the manufacturer part number, case-insensitive and trimmed", () => {
    expect(partByBarcode(parts, "p-0043")?.id).toBe("p2");
    expect(partByBarcode(parts, " 6205-2rs ")?.id).toBe("p1");
    expect(partByBarcode(parts, "4006381333931")).toBeUndefined(); // a merged duplicate
    expect(partByBarcode(parts, "")).toBeUndefined();
  });

  it("a scanned EAN opens the part whose manufacturer number it is", () => {
    const ctx = { assets: [], instanceId: "I1", parts, partsEnabled: true };
    expect(resolveScan("6205-2RS", ctx)).toEqual({ to: "/parts/p1?from=scan" });
    expect(resolveScan("0000000000000", ctx)).toEqual({
      error: { code: "not_found", assetCode: "0000000000000" },
    });
  });
});

describe("recentCloseTexts (contracts §139.4)", () => {
  const wos = [
    state("work_order", "w1", {
      asset_id: "A",
      status: "done",
      cause: "Worn belt",
      action: "Replaced the belt",
      done_at: 10,
    }),
    state("work_order", "w2", {
      asset_id: "A",
      status: "closed",
      cause: "worn belt ",
      action: "Tensioned",
      closed_at: 30,
    }),
    state("work_order", "w3", {
      asset_id: "A",
      status: "done",
      cause: "Low oil",
      action: "",
      done_at: 20,
    }),
    state("work_order", "w4", {
      asset_id: "A",
      status: "open",
      cause: "Not yet",
      action: "Not yet",
      updated_at: 99,
    }),
    state("work_order", "w5", {
      asset_id: "B",
      status: "done",
      cause: "Elsewhere",
      action: "x",
      done_at: 50,
    }),
    state("work_order", "w6", {
      asset_id: "A",
      status: "done",
      cause: "Sensor",
      action: "Cleaned",
      done_at: 5,
    }),
  ];

  it("the distinct texts of the machine's finished work, newest first, three at most", () => {
    expect(recentCloseTexts(wos, "A", "cause", "none")).toEqual(["worn belt", "Low oil", "Sensor"]);
    expect(recentCloseTexts(wos, "A", "action", "none")).toEqual([
      "Tensioned",
      "Replaced the belt",
      "Cleaned",
    ]);
  });

  it("leaves out the current work order and gives nothing without a machine", () => {
    expect(recentCloseTexts(wos, "A", "cause", "w2")).toEqual(["Low oil", "Worn belt", "Sensor"]);
    expect(recentCloseTexts(wos, null, "cause", "none")).toEqual([]);
  });
});

describe("unreadIdsOf and newUnread (contracts §139.5)", () => {
  function store(rows: EditableState[]): ReadableStore {
    const byId = new Map(rows.map((r) => [`${r.entity}|${r.entity_id}`, r]));
    return {
      get: (entity: string, id: string) => byId.get(`${entity}|${id}`),
      scan: (entity: string) => rows.filter((r) => r.entity === entity),
    } as unknown as ReadableStore;
  }

  it("the person's live, unread, known-kind notifications; a deleted record's left out", () => {
    const rows = [
      state("notification", "n1", {
        person_id: "me",
        kind: "wo_assigned",
        entity: "work_order",
        entity_id: "w1",
      }),
      state("notification", "n2", {
        person_id: "me",
        kind: "wo_assigned",
        entity: "work_order",
        entity_id: "w1",
        read_at: 5,
      }),
      state("notification", "n3", {
        person_id: "you",
        kind: "wo_assigned",
        entity: "work_order",
        entity_id: "w1",
      }),
      state("notification", "n4", {
        person_id: "me",
        kind: "no_such_kind",
        entity: "work_order",
        entity_id: "w1",
      }),
      state("notification", "n5", {
        person_id: "me",
        kind: "wo_assigned",
        entity: "work_order",
        entity_id: "gone",
      }),
      state("work_order", "w1", { title: "Alive" }),
      state("work_order", "gone", { title: "Gone", deleted_at: 1 }),
    ];
    expect([...unreadIdsOf(store(rows), "me")]).toEqual(["n1"]);
    expect([...unreadIdsOf(store(rows), null)]).toEqual([]);
  });

  it("newUnread is what the later set has that the earlier had not", () => {
    expect(newUnread(new Set(["a"]), new Set(["a", "b", "c"]))).toEqual(["b", "c"]);
    expect(newUnread(new Set(["a", "b"]), new Set(["a"]))).toEqual([]);
  });
});

describe("the scan landing's Add reading tile (contracts §139.3)", { timeout: 30_000 }, () => {
  async function seedBySystem(
    rig: Rig,
    entity: string,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const { system } = rig.stand;
    const id = system.newId();
    await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    return id;
  }
  function renderAt(rig: Rig, path: string) {
    return render(
      <rig.App path={path}>
        <Routes>
          <Route path="/assets/:id" element={<AssetDetailPage />} />
        </Routes>
      </rig.App>,
    );
  }
  beforeEach(async () => {
    await activateLocale("en");
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(null, { status: 404 }),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearSessionToken();
  });

  it("shows the tile only when the machine has a meter, and it opens the first meter's form", async () => {
    const rig = await createRig(5901, "technician");
    const bare = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press", code: "P-1" });
    const metered = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Chiller",
      code: "C-1",
    });
    await seedBySystem(rig, "meter", {
      site_id: SITE_1,
      asset_id: metered,
      name: "Run hours",
      unit: "h",
      kind: "counter",
    });
    await seedWorkOrder(rig, { title: "Keep the landing", asset_id: metered });
    const first = renderAt(rig, `/assets/${bare}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(within(landing).queryByTestId("landing-add-reading")).toBeNull();
    first.unmount();

    renderAt(rig, `/assets/${metered}?from=scan`);
    const tile = await screen.findByTestId("landing-add-reading", {}, SLOW);
    expect(tile.textContent).toBe("Add reading");
    expect(tile.getAttribute("href")).toBe(
      `/assets/${metered}?from=scan&reading=first#asset-meters-title`,
    );
    // the meters section is on the page; the form opens through the URL the tile sets
    expect(screen.getByTestId("asset-meters")).toBeTruthy();
    expect(screen.queryByTestId("reading-form")).toBeNull();
    renderAt(rig, `/assets/${metered}?from=scan&reading=first`);
    await waitFor(() => expect(screen.getAllByTestId("reading-form")).toHaveLength(1), SLOW);
  });
});
