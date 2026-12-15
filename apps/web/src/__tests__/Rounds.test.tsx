// Rounds on the device (contracts §62): a work order with several assets. On its page "Assets"
// lists the main asset first and the others in order with their progress; the checklist answers
// the opened asset (its answers carry `asset_id`, the main asset's none); a listed asset is skipped
// with a reason; the Done sheet names what is missing per asset and lets a skipped one go; a Fail
// that asks for a work order on asset 3 points at the corrective derived for asset 3. The work
// order form adds, reorders and removes the round's assets and writes them with the work order in
// one batch; the list shows "+2" and the asset filter finds the round by a listed asset; an
// asset's page lists the round it is in.

import { correctiveWorkOrderId, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderEditPage, WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

const CHECKLIST = {
  version: 1,
  items: [
    {
      id: "g",
      label: "Guard intact?",
      kind: "pass_fail",
      required: true,
      fail_creates_wo: true,
    },
    { id: "n", label: "Note", kind: "text" },
  ],
};

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/work-orders" element={<WorkOrdersPage />} />
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/work-orders/:id/edit" element={<WorkOrderEditPage />} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

/** Three fillers on site 1, synced. */
async function seedFillers(rig: Rig): Promise<[string, string, string]> {
  const { system } = rig.stand;
  const ids = [system.newId(), system.newId(), system.newId()] as [string, string, string];
  await pushAccepted(
    rig.authority,
    system,
    await Promise.all(
      ids.map((id, i) =>
        system.op("asset", id, "create", { site_id: SITE_1, name: `Filler ${i + 1}` }),
      ),
    ),
  );
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return ids;
}

/** A round on Filler 1 listing Filler 2 and Filler 3; returns the work order and the two rows. */
async function seedRound(rig: Rig, fillers: [string, string, string], extra = {}) {
  const [f1, f2, f3] = fillers;
  const wo = await seedWorkOrder(rig, {
    type: "inspection",
    title: "Filler round",
    asset_id: f1,
    checklist_snapshot: CHECKLIST,
    ...extra,
  });
  const { system } = rig.stand;
  const rows = [system.newId(), system.newId()];
  await pushAccepted(rig.authority, system, [
    await system.op("work_order_asset", rows[0] ?? "", "create", {
      site_id: SITE_1,
      work_order_id: wo,
      asset_id: f2,
      position: 1,
    }),
    await system.op("work_order_asset", rows[1] ?? "", "create", {
      site_id: SITE_1,
      work_order_id: wo,
      asset_id: f3,
      position: 2,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return { wo, rows };
}

function assetRow(asset: string): HTMLElement {
  const found = screen
    .getAllByTestId("wo-round-asset")
    .find((li) => li.getAttribute("data-asset") === asset);
  if (!found) throw new Error(`asset ${asset} not shown`);
  return found;
}

function item(id: string): HTMLElement {
  const found = screen
    .getAllByTestId("wo-checklist-item")
    .find((li) => li.getAttribute("data-item") === id);
  if (!found) throw new Error(`item ${id} not shown`);
  return found;
}

function answers(rig: Rig, wo: string) {
  return [...rig.authority.store.scan("checklist_result")]
    .filter((s) => s.cls === "row" && s.fields.work_order_id === wo)
    .map((s) => [s.fields.item_id, s.fields.pass ?? null, s.fields.asset_id ?? null]);
}

describe("rounds (contracts §62)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("the assigned operator answers the main asset, opens asset 3 and fails its guard, skips asset 2 with a reason; Done waits for asset 2 until it is skipped", async () => {
    const rig = await createRig(6201, "operator");
    const fillers = await seedFillers(rig);
    const [f1, f2, f3] = fillers;
    const { wo, rows } = await seedRound(rig, fillers, { assignee_id: rig.person.actor_id });
    renderAt(rig, `/work-orders/${wo}`);
    const round = await screen.findByTestId("wo-round");
    expect(within(round).getByTestId("wo-round-progress").textContent).toBe("0 of 3 answered");
    expect(
      within(round)
        .getAllByTestId("wo-round-asset")
        .map((li) => li.getAttribute("data-asset")),
    ).toEqual([f1, f2, f3]);
    // the main asset is open first
    expect(screen.getByTestId("wo-checklist-asset").textContent).toBe("Asset: A-0001 · Filler 1");

    fireEvent.click(within(item("g")).getByRole("button", { name: "Pass" }));
    await waitFor(() => expect(answers(rig, wo)).toEqual([["g", true, null]]));
    await waitFor(() =>
      expect(within(assetRow(f1)).getByTestId("wo-round-state").textContent).toBe("1 of 2 items"),
    );

    // asset 3: the same checklist, empty; a Fail names the asset and its corrective
    fireEvent.click(within(assetRow(f3)).getByTestId("wo-round-open"));
    expect(screen.getByTestId("wo-checklist-asset").textContent).toBe("Asset: A-0003 · Filler 3");
    expect(item("g").getAttribute("data-answer")).toBe("");
    fireEvent.click(within(item("g")).getByRole("button", { name: "Fail" }));
    await waitFor(() =>
      expect(answers(rig, wo)).toEqual([
        ["g", true, null],
        ["g", false, f3],
      ]),
    );
    expect(within(item("g")).getByTestId("wo-checklist-corrective").textContent).toBe(
      "A corrective work order will be created",
    );
    // the id the page waits for is the server's, for asset 3
    const failed = [...rig.authority.store.scan("checklist_result")].find(
      (s) => s.cls === "row" && s.fields.pass === false,
    );
    if (failed?.cls !== "row") throw new Error("no failed answer");
    const derived = await correctiveWorkOrderId(
      wo,
      "g",
      failed.op_id,
      Number(failed.fields.at),
      f3,
    );
    expect(derived).not.toBe(
      await correctiveWorkOrderId(wo, "g", failed.op_id, Number(failed.fields.at)),
    );

    // the note of asset 3, then of the main asset: every item of both answered
    fireEvent.change(within(item("n")).getByLabelText("Answer to Note"), {
      target: { value: "Seal worn" },
    });
    fireEvent.click(within(item("n")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(answers(rig, wo)).toContainEqual(["n", null, f3]));
    fireEvent.click(within(assetRow(f1)).getByTestId("wo-round-open"));
    fireEvent.change(within(item("n")).getByLabelText("Answer to Note"), {
      target: { value: "Clean" },
    });
    fireEvent.click(within(item("n")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(answers(rig, wo)).toContainEqual(["n", null, null]));
    await waitFor(() =>
      expect(within(round).getByTestId("wo-round-progress").textContent).toBe("2 of 3 answered"),
    );

    // Done: asset 2 still needs its required item
    const bar = screen.getByRole("group", { name: "Status actions" });
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("In progress"));
    await waitFor(() =>
      expect(within(bar).getByRole("button", { name: "Done" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(within(bar).getByTestId("wo-done-required").textContent).toBe(
      "Answer the required checklist items first: A-0002 · Filler 2: 1. Guard intact?",
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel" }));

    // skip asset 2 with a reason (an operator may: the matrix lets them skip only)
    fireEvent.click(within(assetRow(f2)).getByTestId("wo-round-skip"));
    fireEvent.change(within(assetRow(f2)).getByTestId("wo-round-skip-reason"), {
      target: { value: "Door locked" },
    });
    fireEvent.click(within(assetRow(f2)).getByRole("button", { name: "Skip" }));
    await waitFor(() =>
      expect(
        rig.authority.store.get("work_order_asset", rows[0] ?? "")?.fields.skipped_reason,
      ).toBe("Door locked"),
    );
    expect(within(assetRow(f2)).getByTestId("wo-round-state").textContent).toBe(
      "Skipped: Door locked",
    );
    expect(within(round).getByTestId("wo-round-progress").textContent).toBe(
      "2 of 2 answered · 1 skipped",
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(within(bar).queryByTestId("wo-done-required")).toBeNull();
    // Unskip brings it back
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(assetRow(f2)).getByTestId("wo-round-unskip"));
    await waitFor(() =>
      expect(
        rig.authority.store.get("work_order_asset", rows[0] ?? "")?.fields.skipped_reason,
      ).toBeNull(),
    );
  });

  it("a work order with one asset shows no Assets section and answers without an asset, as before", async () => {
    const rig = await createRig(6202, "technician");
    const [f1] = await seedFillers(rig);
    const wo = await seedWorkOrder(rig, {
      title: "Single",
      asset_id: f1,
      checklist_snapshot: CHECKLIST,
    });
    renderAt(rig, `/work-orders/${wo}`);
    await screen.findByTestId("wo-checklist");
    expect(screen.queryByTestId("wo-round")).toBeNull();
    expect(screen.queryByTestId("wo-checklist-asset")).toBeNull();
    fireEvent.click(within(item("g")).getByRole("button", { name: "Pass" }));
    await waitFor(() => expect(answers(rig, wo)).toEqual([["g", true, null]]));
    const row = [...rig.authority.store.scan("checklist_result")][0];
    expect(row && "asset_id" in row.fields).toBe(false);
  });

  it("the work order form: Add asset, reorder, remove — the work order and its assets in one batch; an edit writes only what changed", async () => {
    const rig = await createRig(6203, "technician");
    const [f1, f2, f3] = await seedFillers(rig);
    renderAt(rig, `/work-orders/new?asset=${f1}`);
    const form = await screen.findByRole("form", { name: "Work order" });
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Filler round" } });
    const field = within(form).getByTestId("round-assets");
    const add = within(field).getByTestId("round-asset-add") as HTMLSelectElement;
    // the main asset is never offered
    expect([...add.options].map((o) => o.value)).toEqual(["", f2, f3]);
    fireEvent.change(add, { target: { value: f2 } });
    fireEvent.change(within(field).getByTestId("round-asset-add"), { target: { value: f3 } });
    fireEvent.click(within(field).getByRole("button", { name: "Move A-0003 · Filler 3 up" }));
    expect(
      within(field)
        .getAllByTestId("round-asset")
        .map((li) => li.getAttribute("data-asset") ?? "main"),
    ).toEqual(["main", f3, f2]);
    // the form writes nothing until Create
    expect(await rig.db.outbox()).toEqual([]);
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Filler round" })).toBeTruthy();
    await waitFor(() =>
      expect(
        [...rig.authority.store.scan("work_order_asset")].map((r) => [
          r.fields.asset_id,
          r.fields.position,
        ]),
      ).toEqual([
        [f3, 1],
        [f2, 2],
      ]),
    );
    const wo = [...rig.authority.store.scan("work_order")][0]?.entity_id ?? "";

    // the edit: remove Filler 3 — one delete, a position update, nothing else
    renderAt(rig, `/work-orders/${wo}/edit`);
    const edit = (await screen.findAllByRole("form", { name: "Work order" })).at(-1) as HTMLElement;
    const editField = within(edit).getByTestId("round-assets");
    fireEvent.click(within(editField).getByRole("button", { name: "Remove A-0003 · Filler 3" }));
    const before = rig.authority.log.length;
    fireEvent.click(within(edit).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(
        rig.authority.log
          .slice(before)
          .map((e) => [e.op.entity, e.op.kind, e.receipt.result.status]),
      ).toEqual([
        ["work_order_asset", "delete", "accepted"],
        ["work_order_asset", "update", "accepted"],
      ]),
    );
  });

  it("the list shows +2 beside the main asset and the asset filter finds the round by a listed asset; the asset page lists the round", async () => {
    const rig = await createRig(6204, "technician");
    const fillers = await seedFillers(rig);
    const [, , f3] = fillers;
    const { wo } = await seedRound(rig, fillers);
    renderAt(rig, `/work-orders?asset=${f3}&assignee=`);
    const more = await screen.findByTestId("wo-round-more");
    expect(more.textContent).toBe("+2");
    expect(screen.getByRole("link", { name: /Filler round/ }).getAttribute("href")).toBe(
      `/work-orders/${wo}`,
    );
    renderAt(rig, `/assets/${f3}`);
    const line = await screen.findByTestId("asset-wo-round");
    expect(line.textContent).toBe("in round WO-1");
  });
});
