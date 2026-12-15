// Inventory counts on the web (contracts §104): a manager starts a blind count from Counts (a second
// one in the same storeroom is refused on the device); a technician counts offline by a typed code
// without seeing the expected quantity, a part outside the scope is counted as found; the manager's
// close is one `writeMany` of the `count` movements and then the status, keeps a movement made after
// the count on top of it and flags it; cancel writes no movement; the history line. Against the
// in-process authority on the real matrix and invariants.

import { PersistentClientNode } from "@lkup/db-client";
import { type LocalWrite, testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { PartDetailPage } from "../pages/PartDetailPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { StockCountPage } from "../pages/StockCountPage.tsx";
import { StockCountsPage } from "../pages/StockCountsPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const SLOW = { timeout: 10_000 };

const ROUTES = (
  <Routes>
    <Route path="/parts" element={<PartsPage />} />
    <Route path="/parts/counts" element={<StockCountsPage />} />
    <Route path="/parts/counts/:id" element={<StockCountPage />} />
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

function rows(rig: Rig, entity: string) {
  return [...rig.authority.store.scan(entity)];
}

/** Σ live delta of a part in a storeroom on the authority. */
function onHand(rig: Rig, partId: string, room: string): number {
  let sum = 0;
  for (const m of rows(rig, "inventory_movement")) {
    if (m.cls !== "row" || m.retracted_by !== null || m.fields.retracts != null) continue;
    if (m.fields.part_id === partId && m.fields.storeroom_id === room)
      sum += Number(m.fields.delta);
  }
  return sum;
}

interface Plant {
  main: string;
  bearing: string;
  seal: string;
}

/** The site's storeroom; a bearing (bin A-01, 10 in stock) and a seal (bin B-07, 4 in stock). */
async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const main = system.newId();
  const bearing = system.newId();
  const seal = system.newId();
  await seed(rig, [
    system.op("storeroom", main, "create", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    system.op("part", bearing, "create", {
      site_id: SITE_1,
      name: "Bearing 6204",
      code: "P-0042",
      unit: "pc",
      unit_cost: 2.5,
      bin: "A-01",
    }),
    system.op("part", seal, "create", {
      site_id: SITE_1,
      name: "Seal 40x62",
      code: "P-0007",
      unit: "pc",
      unit_cost: 1,
      bin: "B-07",
    }),
  ]);
  const receipt = (part: string, delta: number) =>
    system.op("inventory_movement", system.newId(), "append", {
      site_id: SITE_1,
      part_id: part,
      storeroom_id: main,
      delta,
      reason: "receipt",
    });
  await seed(rig, [receipt(bearing, 10), receipt(seal, 4)]);
  return { main, bearing, seal };
}

/** A count of the site's storeroom started by the server's admin. */
async function seedCount(rig: Rig, p: Plant, extra: Record<string, unknown> = {}) {
  const { system } = rig.stand;
  const id = system.newId();
  await seed(rig, [
    system.op("stock_count", id, "create", {
      site_id: SITE_1,
      storeroom_id: p.main,
      status: "open",
      blind: false,
      started_by: rig.person.actor_id,
      ...extra,
    }),
  ]);
  return id;
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.16.0",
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

describe("inventory counts (contracts §104)", { timeout: 60_000 }, () => {
  it("a manager starts a blind count from Counts; a second one in the same storeroom is refused on the device", async () => {
    const rig = await createRig(10401, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    render(<rig.App path="/parts">{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("parts-counts", {}, SLOW));
    const page = await screen.findByTestId("counts-page", {}, SLOW);
    expect(within(page).getByTestId("counts-open-empty")).toBeTruthy();
    fireEvent.click(within(page).getByTestId("count-start"));
    const form = within(page).getByTestId("count-form");
    expect((within(form).getByTestId("count-room") as HTMLSelectElement).value).toBe(p.main);
    fireEvent.change(within(form).getByTestId("count-bin"), { target: { value: "A-" } });
    fireEvent.click(within(form).getByTestId("count-blind"));
    fireEvent.click(within(form).getByTestId("count-save"));
    // The new count opens at once; the server has it.
    const view = await screen.findByTestId("count-page", {}, SLOW);
    const id = view.getAttribute("data-count") as string;
    await serverHas(() => rows(rig, "stock_count").some((r) => r.entity_id === id));
    expect(rig.authority.store.get("stock_count", id)?.fields).toMatchObject({
      storeroom_id: p.main,
      bin_prefix: "A-",
      blind: true,
      status: "open",
      started_by: rig.person.actor_id,
    });
    // The bin prefix narrows the list to the bearing; a manager sees the expected quantity.
    await waitFor(() =>
      expect(screen.getAllByTestId("count-row").map((r) => r.getAttribute("data-part"))).toEqual([
        p.bearing,
      ]),
    );
    expect(screen.getByTestId("count-expected").textContent).toBe("10 pc");
    expect(screen.getByTestId("count-blind-chip")).toBeTruthy();
    cleanup();
    render(<rig.App path="/parts/counts">{ROUTES}</rig.App>);
    const again = await screen.findByTestId("counts-page", {}, SLOW);
    await waitFor(() => expect(within(again).getAllByTestId("count-open-row")).toHaveLength(1));
    expect(within(again).getByTestId("count-progress").textContent).toBe("Counted 0 of 1");
    fireEvent.click(within(again).getByTestId("count-start"));
    const outbox = (await rig.db.outbox()).length;
    fireEvent.click(within(again).getByTestId("count-save"));
    expect((await within(again).findByTestId("count-problem")).textContent).toBe(
      "A count is already open in this storeroom.",
    );
    expect((await rig.db.outbox()).length).toBe(outbox);
  });

  it("a technician counts offline by a typed code without seeing the expected quantity; a part outside the scope is found", async () => {
    const rig = await createRig(10402, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    const id = await seedCount(rig, p, { blind: true, bin_prefix: "A-" });
    render(<rig.App path={`/parts/counts/${id}`}>{ROUTES}</rig.App>);
    await screen.findByTestId("count-page", {}, SLOW);
    await waitFor(() => expect(screen.getAllByTestId("count-row")).toHaveLength(1));
    expect(screen.queryByTestId("count-expected")).toBeNull();
    expect(screen.queryByTestId("count-close")).toBeNull();
    rig.flags.offline = true;
    fireEvent.change(screen.getByTestId("count-code"), { target: { value: "p-0042" } });
    fireEvent.click(screen.getByTestId("count-code-go"));
    const sheet = await screen.findByTestId("count-sheet");
    expect(sheet.getAttribute("data-part")).toBe(p.bearing);
    expect(within(sheet).queryByTestId("count-sheet-expected")).toBeNull();
    fireEvent.change(within(sheet).getByTestId("count-qty"), { target: { value: "-1" } });
    fireEvent.click(within(sheet).getByTestId("count-sheet-save"));
    expect(sheet.textContent).toContain("A count is zero or more.");
    fireEvent.change(within(sheet).getByTestId("count-qty"), { target: { value: "8" } });
    fireEvent.click(within(sheet).getByTestId("count-sheet-save"));
    await waitFor(() => expect(screen.queryByTestId("count-sheet")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("count-counted").textContent).toBe("8 pc"));
    // Offline: nothing reached the server yet, the line waits in the queue.
    expect(rows(rig, "stock_count_line")).toHaveLength(0);
    expect((await rig.appPending()).map((o) => o.entity)).toEqual(["stock_count_line"]);
    // The seal is outside the bins A-: counted as found.
    fireEvent.change(screen.getByTestId("count-code"), { target: { value: "P-0007" } });
    fireEvent.click(screen.getByTestId("count-code-go"));
    const found = await screen.findByTestId("count-sheet");
    expect(within(found).getByTestId("count-sheet-found")).toBeTruthy();
    fireEvent.change(within(found).getByTestId("count-qty"), { target: { value: "0" } });
    fireEvent.click(within(found).getByTestId("count-sheet-save"));
    await waitFor(() => expect(screen.getAllByTestId("count-row")).toHaveLength(2));
    expect(screen.getByTestId("count-found")).toBeTruthy();
    // An unknown code says so.
    fireEvent.change(screen.getByTestId("count-code"), { target: { value: "P-9999" } });
    fireEvent.click(screen.getByTestId("count-code-go"));
    expect((await screen.findByTestId("count-scan-error")).textContent).toBe(
      "That part is not on this device. Sync and try again.",
    );
    // Back online: both lines land, by the technician.
    rig.flags.offline = false;
    await serverHas(() => rows(rig, "stock_count_line").length === 2);
    const lines = rows(rig, "stock_count_line").map((r) => [
      r.fields.part_id,
      r.fields.qty,
      r.fields.by,
    ]);
    expect(lines).toEqual(
      expect.arrayContaining([
        [p.bearing, 8, rig.person.actor_id],
        [p.seal, 0, rig.person.actor_id],
      ]),
    );
  });

  it("the close is one writeMany of the count movements, then the status; a movement after the count is kept and flagged", async () => {
    const rig = await createRig(10403, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const id = await seedCount(rig, p);
    const { system } = rig.stand;
    // Counted 7 bearings and 4 seals; then 5 bearings were received.
    await seed(rig, [
      system.op("stock_count_line", system.newId(), "append", {
        site_id: SITE_1,
        count_id: id,
        part_id: p.bearing,
        qty: 7,
      }),
      system.op("stock_count_line", system.newId(), "append", {
        site_id: SITE_1,
        count_id: id,
        part_id: p.seal,
        qty: 4,
      }),
    ]);
    await seed(rig, [
      system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_1,
        part_id: p.bearing,
        storeroom_id: p.main,
        delta: 5,
        reason: "receipt",
      }),
    ]);
    render(<rig.App path={`/parts/counts/${id}`}>{ROUTES}</rig.App>);
    await screen.findByTestId("count-page", {}, SLOW);
    const rowOf = (part: string) =>
      screen
        .getAllByTestId("count-row")
        .find((r) => r.getAttribute("data-part") === part) as HTMLElement;
    await waitFor(() => expect(screen.getAllByTestId("count-row")).toHaveLength(2));
    expect(within(rowOf(p.bearing)).getByTestId("count-diff").textContent).toBe("-3 pc");
    expect(within(rowOf(p.bearing)).getByTestId("count-flag-moved").textContent).toContain("+5 pc");
    expect(within(rowOf(p.seal)).getByTestId("count-diff").textContent).toBe("=");
    fireEvent.click(screen.getByTestId("count-close"));
    const dialog = await screen.findByTestId("count-close-dialog");
    expect(within(dialog).getByTestId("count-close-summary").textContent).toContain(
      "Parts with a «Counted» movement: 1",
    );
    expect(within(dialog).getAllByTestId("count-close-line")).toHaveLength(1);
    expect(within(dialog).getByTestId("count-close-flagged")).toBeTruthy();
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(within(dialog).getByTestId("count-close-confirm"));
    await waitFor(() => expect(many).toHaveBeenCalledTimes(1), SLOW);
    const ops = many.mock.calls[0]?.[0] as LocalWrite[];
    expect(ops.map((o) => [o.entity, o.kind, o.payload.reason ?? o.payload.status])).toEqual([
      ["inventory_movement", "append", "count"],
      ["stock_count", "update", "closed"],
    ]);
    await serverHas(() => rig.authority.store.get("stock_count", id)?.fields.status === "closed");
    // 7 counted + the 5 received after the count; the seal untouched.
    expect(onHand(rig, p.bearing, p.main)).toBe(12);
    expect(onHand(rig, p.seal, p.main)).toBe(4);
    await waitFor(() =>
      expect(screen.getByTestId("count-status").getAttribute("data-status")).toBe("closed"),
    );
    expect(screen.queryByTestId("count-scan")).toBeNull();
    expect(screen.queryByTestId("count-flag-gap")).toBeNull();
    // The history line and the part page's «Counted» movement with its link.
    cleanup();
    render(<rig.App path="/parts/counts">{ROUTES}</rig.App>);
    const hist = await screen.findByTestId("count-history-row", {}, SLOW);
    expect(hist.getAttribute("data-status")).toBe("closed");
    expect(within(hist).getByTestId("count-outcome").textContent).toContain("1 corrected");
    expect(within(hist).getByTestId("count-outcome").textContent).toContain("7.50");
    cleanup();
    render(<rig.App path={`/parts/${p.bearing}`}>{ROUTES}</rig.App>);
    const moves = await screen.findByTestId("part-movements", {}, SLOW);
    const counted = within(moves)
      .getAllByTestId("movement")
      .find((m) => m.getAttribute("data-reason") === "count") as HTMLElement;
    expect(counted.textContent).toContain("Counted");
    expect(within(counted).getByTestId("movement-count").getAttribute("href")).toBe(
      `/parts/counts/${id}`,
    );
  });

  it("cancel writes no movement and closes the count for good", async () => {
    const rig = await createRig(10404, { role: "manager", systemWrites: true });
    const p = await plant(rig);
    const id = await seedCount(rig, p);
    const { system } = rig.stand;
    await seed(rig, [
      system.op("stock_count_line", system.newId(), "append", {
        site_id: SITE_1,
        count_id: id,
        part_id: p.bearing,
        qty: 2,
      }),
    ]);
    render(<rig.App path={`/parts/counts/${id}`}>{ROUTES}</rig.App>);
    fireEvent.click(await screen.findByTestId("count-cancel", {}, SLOW));
    fireEvent.click(
      within(await screen.findByTestId("count-cancel-dialog")).getByTestId("count-cancel-confirm"),
    );
    await serverHas(
      () => rig.authority.store.get("stock_count", id)?.fields.status === "cancelled",
    );
    expect(onHand(rig, p.bearing, p.main)).toBe(10);
    expect(rows(rig, "inventory_movement").some((m) => m.fields.reason === "count")).toBe(false);
    await waitFor(() =>
      expect(screen.getByTestId("count-status").getAttribute("data-status")).toBe("cancelled"),
    );
    expect(screen.queryByTestId("count-close")).toBeNull();
  });
});
