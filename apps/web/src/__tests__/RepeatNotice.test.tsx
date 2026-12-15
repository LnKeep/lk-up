// «Same as last time» (contracts §154) against the in-process authority on the real matrix: a
// technician starting a work order on a machine fixed three days ago sees the note, the button copies
// the estimate into the form and the codes, cause, parts and a `related` link into the one save;
// Undo drops the copy; a fix past 30 days or still open shows nothing; the request form fills the
// title and the kind and writes no link; the asset card's Reliability prints Repeats.

import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { RequestNewPage } from "../pages/RequestNewPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const DAY = 86_400_000;

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/requests/new" element={<RequestNewPage />} />
        <Route path="/requests/:id" element={<h1>Request page</h1>} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

async function seed(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
  kind: "create" | "update" | "append" = "create",
  id?: string,
): Promise<string> {
  const { system } = rig.stand;
  const entityId = id ?? system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, entityId, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return entityId;
}

interface Plant {
  machine: string;
  gearbox: string;
  room: string;
  bearing: string;
  brd: string;
  noi: string;
  wea: string;
}

/** A machine with a gearbox, a storeroom with a bearing in stock, two problem codes and a cause code. */
async function plant(rig: Rig): Promise<Plant> {
  const p = {
    machine: await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Filler",
      code: "A-1",
      kind: "machine",
    }),
    gearbox: "",
    room: await seed(rig, "storeroom", { site_id: SITE_1, name: "Storeroom", code: "MAIN" }),
    bearing: await seed(rig, "part", {
      site_id: SITE_1,
      code: "P-1",
      name: "Bearing 6205",
      unit: "pc",
    }),
    brd: await seed(rig, "failure_code", {
      kind: "problem",
      code: "BRD",
      name: "Breakdown",
      active: true,
    }),
    noi: await seed(rig, "failure_code", {
      kind: "problem",
      code: "NOI",
      name: "Noise",
      active: true,
    }),
    wea: await seed(rig, "failure_code", {
      kind: "cause",
      code: "WEA",
      name: "Wear",
      active: true,
    }),
  };
  p.gearbox = await seed(rig, "asset", {
    site_id: SITE_1,
    name: "Gearbox",
    code: "A-2",
    kind: "sub_assembly",
    parent_id: p.machine,
  });
  await seed(
    rig,
    "inventory_movement",
    {
      site_id: SITE_1,
      part_id: p.bearing,
      storeroom_id: p.room,
      delta: 10,
      reason: "receipt",
    },
    "append",
  );
  return p;
}

/** A done corrective work order closed `daysAgo` days ago, with the fix's codes when given. */
async function fixed(
  rig: Rig,
  assetId: string,
  daysAgo: number,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const id = await seedWorkOrder(rig, {
    asset_id: assetId,
    type: "corrective",
    status: "done",
    ...extra,
  });
  await seed(rig, "work_order", { closed_at: Date.now() - daysAgo * DAY }, "update", id);
  return id;
}

function newWorkOrderId(rig: Rig, except: readonly string[]): string | undefined {
  return [...rig.authority.store.scan("work_order")]
    .map((s) => s.entity_id)
    .find((id) => !except.includes(id));
}

function linksOf(rig: Rig) {
  return [...rig.authority.store.scan("wo_link")].map((s) => ({
    from: s.fields.from_id,
    to: s.fields.to_id,
    kind: s.fields.kind,
  }));
}

function liveReservations(rig: Rig) {
  return [...rig.authority.store.scan("part_reservation")].filter(
    (s) => s.cls === "editable" && s.fields.deleted_at == null,
  );
}

async function serverHas(rig: Rig, check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    void rig.loop.syncNow();
    expect(check()).toBe(true);
  }, SLOW);
}

describe("«Same as last time» on the work order form (contracts §154.2)", {
  timeout: 90_000,
}, () => {
  it("shows the note, copies the earlier fix and saves the work order with its link and parts", async () => {
    const rig = await createRig(5701, "technician");
    const p = await plant(rig);
    const earlier = await fixed(rig, p.gearbox, 3, {
      title: "Belt slipping",
      problem_code_id: p.brd,
      cause_code_id: p.wea,
      cause: "Belt worn",
      estimate_min: 90,
    });
    await seed(
      rig,
      "inventory_movement",
      {
        site_id: SITE_1,
        part_id: p.bearing,
        storeroom_id: p.room,
        delta: -3,
        reason: "consumption",
        work_order_id: earlier,
      },
      "append",
    );
    await seed(
      rig,
      "inventory_movement",
      {
        site_id: SITE_1,
        part_id: p.bearing,
        storeroom_id: p.room,
        delta: 1,
        reason: "return",
        work_order_id: earlier,
      },
      "append",
    );

    renderAt(rig, `/work-orders/new?asset=${p.machine}`);
    const form = await screen.findByRole("form", { name: "Work order" }, SLOW);
    // a fix of the gearbox answers for the machine, 3 days ago, by the 30-day rule
    const note = await screen.findByTestId("repeat-notice", {}, SLOW);
    expect(note.getAttribute("data-kind")).toBe("same_machine");
    expect(note.getAttribute("data-days")).toBe("3");
    expect(note.getAttribute("data-wo")).toBe(earlier);
    expect(within(note).getByText("This machine was repaired recently")).toBeTruthy();
    expect(within(note).getByText("Fixed 3 days ago")).toBeTruthy();
    expect(within(note).getByTestId("repeat-link").textContent).toBe("WO-1 · Belt slipping");

    fireEvent.click(within(note).getByTestId("repeat-copy"));
    expect(within(note).getByTestId("repeat-copied").textContent).toBe(
      "Copied from WO-1: problem BRD · Breakdown, cause WEA · Wear, estimate 1:30, 1 part reserved. It will be linked as related.",
    );
    expect((within(form).getByTestId("estimate-input") as HTMLInputElement).value).toBe("1:30");
    // nothing typed is touched, and nothing is written yet
    expect((within(form).getByLabelText("Title") as HTMLInputElement).value).toBe("");
    expect(await rig.db.outbox()).toEqual([]);

    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "Belt slipping again" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));

    const created = (): string | undefined => newWorkOrderId(rig, [earlier]);
    await serverHas(rig, () => created() !== undefined && liveReservations(rig).length === 1);
    const id = created() ?? "";
    expect(rig.authority.store.get("work_order", id)?.fields).toMatchObject({
      title: "Belt slipping again",
      problem_code_id: p.brd,
      cause_code_id: p.wea,
      cause: "Belt worn",
      estimate_min: 90,
      asset_id: p.machine,
      status: "open",
    });
    // the description and the action of the earlier one are not copied
    expect(rig.authority.store.get("work_order", id)?.fields.action).toBeUndefined();
    expect(linksOf(rig)).toEqual([{ from: id, to: earlier, kind: "related" }]);
    // the parts it used, net of the return: 3 − 1 = 2, held (reserved), not consumed
    expect(liveReservations(rig)[0]?.fields).toMatchObject({
      work_order_id: id,
      part_id: p.bearing,
      storeroom_id: p.room,
      qty: 2,
      site_id: SITE_1,
    });
    expect(
      [...rig.authority.store.scan("inventory_movement")].filter(
        (s) => s.fields.work_order_id === id,
      ),
    ).toEqual([]);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Belt slipping again" }, SLOW),
    ).toBeTruthy();
  });

  it("Undo drops the copy and gives the typed estimate back; the save then carries nothing of it", async () => {
    const rig = await createRig(5702, "technician");
    const p = await plant(rig);
    const earlier = await fixed(rig, p.machine, 5, {
      title: "Belt slipping",
      problem_code_id: p.brd,
      estimate_min: 90,
    });
    renderAt(rig, `/work-orders/new?asset=${p.machine}`);
    const form = await screen.findByRole("form", { name: "Work order" }, SLOW);
    fireEvent.change(within(form).getByTestId("estimate-input"), { target: { value: "0:45" } });
    fireEvent.click(await screen.findByTestId("repeat-copy", {}, SLOW));
    expect((within(form).getByTestId("estimate-input") as HTMLInputElement).value).toBe("1:30");
    fireEvent.click(screen.getByTestId("repeat-undo"));
    expect((within(form).getByTestId("estimate-input") as HTMLInputElement).value).toBe("0:45");
    expect(screen.queryByTestId("repeat-copied")).toBeNull();
    expect(screen.getByTestId("repeat-copy")).toBeTruthy();

    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Belt again" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    await serverHas(rig, () => newWorkOrderId(rig, [earlier]) !== undefined);
    const fields = rig.authority.store.get(
      "work_order",
      newWorkOrderId(rig, [earlier]) ?? "",
    )?.fields;
    expect(fields).toMatchObject({ title: "Belt again", estimate_min: 45 });
    expect(fields?.problem_code_id).toBeUndefined();
    expect(linksOf(rig)).toEqual([]);
    expect(liveReservations(rig)).toEqual([]);
  });

  it("shows nothing for a fix past 30 days, work still open, a preventive one, or another machine", async () => {
    const rig = await createRig(5703, "technician");
    const p = await plant(rig);
    await fixed(rig, p.machine, 31);
    await seedWorkOrder(rig, { asset_id: p.machine, type: "corrective", status: "in_progress" });
    await fixed(rig, p.machine, 2, { type: "preventive" });
    const other = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Capper",
      code: "A-9",
      kind: "machine",
    });
    await fixed(rig, other, 1);
    renderAt(rig, `/work-orders/new?asset=${p.machine}`);
    await screen.findByRole("form", { name: "Work order" }, SLOW);
    expect(screen.queryByTestId("repeat-notice")).toBeNull();
  });
});

describe("«Same as last time» on the request form (contracts §154.3)", { timeout: 90_000 }, () => {
  it("fills the title and writes no link; Undo gives the title back", async () => {
    const rig = await createRig(5704, "technician");
    const p = await plant(rig);
    const earlier = await fixed(rig, p.machine, 7, { title: "Belt slipping" });
    renderAt(rig, `/requests/new?asset=${p.machine}`);
    const note = await screen.findByTestId("repeat-notice", {}, SLOW);
    expect(note.getAttribute("data-days")).toBe("7");
    const form = screen.getByTestId("request-form");
    const title = within(form).getByLabelText("What is wrong?") as HTMLInputElement;
    fireEvent.change(title, { target: { value: "Belt" } });
    fireEvent.click(within(note).getByTestId("repeat-copy"));
    expect(title.value).toBe("Belt slipping");
    expect(within(note).getByTestId("repeat-copied").textContent).toBe(
      "Filled in from WO-1: the title and the kind of problem.",
    );
    fireEvent.click(within(note).getByTestId("repeat-undo"));
    expect(title.value).toBe("Belt");
    fireEvent.click(await screen.findByTestId("repeat-copy"));
    fireEvent.click(within(form).getByRole("button", { name: /^(Send|Report)/ }));
    await serverHas(rig, () => [...rig.authority.store.scan("request")].length === 1);
    expect([...rig.authority.store.scan("request")][0]?.fields).toMatchObject({
      title: "Belt slipping",
      asset_id: p.machine,
    });
    expect(linksOf(rig)).toEqual([]);
    expect(newWorkOrderId(rig, [earlier])).toBeUndefined();
  });
});

describe("Repeats on the asset card (contracts §154.4)", { timeout: 90_000 }, () => {
  it("counts the machine's fixes that came back within 90 days, parts included", async () => {
    const rig = await createRig(5705, "technician");
    const p = await plant(rig);
    // the same problem code on the machine and on its gearbox, 40 and 10 days ago: one repeat
    await fixed(rig, p.machine, 40, { problem_code_id: p.brd });
    await fixed(rig, p.gearbox, 10, { problem_code_id: p.brd });
    // another code and a fix without one are never repeats
    await fixed(rig, p.machine, 5, { problem_code_id: p.noi });
    await fixed(rig, p.machine, 4);
    renderAt(rig, `/assets/${p.machine}`);
    const block = await screen.findByTestId("asset-reliability", {}, SLOW);
    expect(within(block).getByTestId("reliability-repeats").textContent).toMatch(/^Repeats: 1 — /);
    // the gearbox's own card counts only its own work orders: no pair
    cleanup();
    renderAt(rig, `/assets/${p.gearbox}`);
    const part = await screen.findByTestId("asset-reliability", {}, SLOW);
    expect(within(part).getByTestId("reliability-repeats").textContent).toMatch(/^Repeats: 0 — /);
    expect(within(part).getByTestId("reliability-repeats").textContent).toContain(
      "within 90 days of the previous one",
    );
  });
});
