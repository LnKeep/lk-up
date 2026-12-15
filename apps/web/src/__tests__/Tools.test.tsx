// Tools check-in / check-out in the app (contracts §106), against the in-process authority on the
// real matrix: a technician checks a tool out to themselves with one tap and checks it in; Check
// out… lends it to a colleague for a work order with a due-back; an operator takes one for
// themselves only; a tool checked out by someone else while this phone was offline reads «Out
// twice» after the sync — both facts kept, a card under Sync → Needs attention for the later one,
// I have it closes the other; the Tools list with its state and the Out now view; a manager adds a
// tool.

import { testkit } from "@lkup/sync";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { SyncPage } from "../pages/SyncPage.tsx";
import { ToolsPage } from "../pages/ToolsPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/tools" element={<ToolsPage />} />
        <Route path="/sync" element={<SyncPage />} />
      </Routes>
    </rig.App>,
  );
}

/** An asset made a tool by the stand's system admin (loan 8 h), pulled into the rig. */
async function seedTool(rig: Rig, name = "Torque wrench"): Promise<string> {
  const { system } = rig.stand;
  const asset = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("asset", asset, "create", { site_id: SITE_1, name }),
    await system.op("tool", system.newId(), "create", {
      site_id: SITE_1,
      asset_id: asset,
      loan_hours: 8,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return asset;
}

/** A colleague of the site (a technician), created by the system admin. */
async function seedColleague(rig: Rig, name: string): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("person", id, "create", { name }),
    await system.op("membership", system.newId(), "create", {
      person_id: id,
      site_id: SITE_1,
      role: "technician",
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function facts(rig: Rig, entity: "tool_checkout" | "tool_checkin") {
  return [...rig.authority.store.scan(entity)].filter((s) => s.cls === "row");
}

describe("tools (contracts §106)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("a technician: Check out to me with the loan's due-back, then Check in; the history keeps both", async () => {
    const rig = await createRig(10611, "technician");
    const asset = await seedTool(rig);
    renderAt(rig, `/assets/${asset}?from=scan`);
    const section = await screen.findByTestId("tool-section", {}, SLOW);
    expect(within(section).getByTestId("tool-state").textContent).toContain("In the crib");
    expect(within(section).getByTestId("tool-history-empty")).toBeTruthy();
    const before = Date.now();
    fireEvent.click(within(section).getByTestId("tool-checkout-me"));
    await waitFor(() => expect(facts(rig, "tool_checkout")).toHaveLength(1), SLOW);
    const [out] = facts(rig, "tool_checkout");
    expect(out?.fields.person_id).toBe(rig.person.actor_id);
    // the due-back is the device's time of the tap + the tool's 8 h
    const due = out?.fields.due_back_at as number;
    expect(due).toBeGreaterThanOrEqual(before + 8 * 3_600_000);
    expect(due).toBeLessThanOrEqual(Date.now() + 8 * 3_600_000);
    await waitFor(() =>
      expect(screen.getByTestId("tool-state").textContent).toContain("Out to you since"),
    );
    expect(screen.queryByTestId("tool-checkout-me")).toBeNull();
    fireEvent.click(screen.getByTestId("tool-checkin"));
    await waitFor(() => expect(facts(rig, "tool_checkin")).toHaveLength(1), SLOW);
    expect(facts(rig, "tool_checkin")[0]?.fields.checkout_id).toBe(out?.entity_id);
    await waitFor(() =>
      expect(screen.getByTestId("tool-state").textContent).toContain("In the crib"),
    );
    const rows = screen.getAllByTestId("tool-history-row");
    expect(rows).toHaveLength(1);
    expect(within(rows[0] as HTMLElement).getByTestId("tool-history-back")).toBeTruthy();
  });

  it("Check out… lends it to a colleague for a work order with a due-back and a note", async () => {
    const rig = await createRig(10612, "technician");
    const asset = await seedTool(rig, "Crimper");
    const ann = await seedColleague(rig, "Ann Fitter");
    renderAt(rig, `/assets/${asset}`);
    fireEvent.click(await screen.findByTestId("tool-checkout", {}, SLOW));
    const sheet = await screen.findByTestId("tool-checkout-sheet");
    fireEvent.change(within(sheet).getByTestId("tool-checkout-person"), { target: { value: ann } });
    fireEvent.change(within(sheet).getByTestId("tool-checkout-due"), {
      target: { value: "2030-01-02T14:30" },
    });
    fireEvent.change(within(sheet).getByTestId("tool-checkout-note"), {
      target: { value: "For the guard bolts" },
    });
    fireEvent.click(within(sheet).getByTestId("tool-checkout-save"));
    await waitFor(() => expect(facts(rig, "tool_checkout")).toHaveLength(1), SLOW);
    const [out] = facts(rig, "tool_checkout");
    expect(out?.fields).toMatchObject({
      person_id: ann,
      by: rig.person.actor_id,
      due_back_at: new Date("2030-01-02T14:30").getTime(),
      note: "For the guard bolts",
    });
    await waitFor(() =>
      expect(screen.getByTestId("tool-state").textContent).toContain("Out to Ann Fitter since"),
    );
    // a technician may check it in for her
    expect(screen.getByTestId("tool-checkin")).toBeTruthy();
  });

  it("an operator takes a tool for themselves only and cannot check in a colleague's", async () => {
    const rig = await createRig(10613, "operator");
    const asset = await seedTool(rig, "Multimeter");
    renderAt(rig, `/assets/${asset}?from=scan`);
    fireEvent.click(await screen.findByTestId("tool-checkout", {}, SLOW));
    const person = within(await screen.findByTestId("tool-checkout-sheet")).getByTestId(
      "tool-checkout-person",
    ) as HTMLSelectElement;
    expect([...person.options].map((o) => o.value)).toEqual([rig.person.actor_id]);
    expect(person.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("tool-checkout-save"));
    await waitFor(() => expect(facts(rig, "tool_checkout")).toHaveLength(1), SLOW);
    await waitFor(() => expect(screen.getByTestId("tool-checkin")).toBeTruthy());
  });

  it("checked out by someone else while offline: both facts kept, out twice, a card for the later one; I have it closes the other", async () => {
    const rig = await createRig(10614, "technician");
    const asset = await seedTool(rig, "Insulation tester");
    renderAt(rig, `/assets/${asset}`);
    const me = await screen.findByTestId("tool-checkout-me", {}, SLOW);
    rig.flags.offline = true;
    // the desk lends it to the system admin first
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("tool_checkout", system.newId(), "append", {
        site_id: SITE_1,
        asset_id: asset,
        person_id: system.actor.actor_id,
      }),
    ]);
    rig.clock.advance(1000);
    // this phone, offline, takes it too: it never saw the other checkout
    fireEvent.click(me);
    await waitFor(() =>
      expect(screen.getByTestId("tool-state").textContent).toContain("Out to you since"),
    );
    rig.clock.advance(1000);
    rig.flags.offline = false;
    act(() => {
      globalThis.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(facts(rig, "tool_checkout")).toHaveLength(2), SLOW);
    expect(facts(rig, "tool_checkin")).toHaveLength(0);
    const twice = await screen.findByTestId("tool-twice", {}, SLOW);
    expect(twice.textContent).toContain("Out twice");
    expect(screen.getAllByTestId("tool-open")).toHaveLength(2);
    expect(rig.node.attention()).toEqual([]);
  });

  it("the card under Sync → Needs attention; I have it checks in the other checkout", async () => {
    const rig = await createRig(10615, "technician");
    const asset = await seedTool(rig, "Crimper");
    const { system } = rig.stand;
    const theirs = system.newId();
    await pushAccepted(rig.authority, system, [
      await system.op("tool_checkout", theirs, "append", {
        site_id: SITE_1,
        asset_id: asset,
        person_id: system.actor.actor_id,
      }),
    ]);
    rig.clock.advance(1000);
    // this person's own checkout, later by op clock, written past the replica (an offline phone)
    await rig.node.localWrite({
      entity: "tool_checkout",
      kind: "append",
      payload: { site_id: SITE_1, asset_id: asset, person_id: rig.person.actor_id },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    renderAt(rig, "/sync");
    const card = await screen.findByTestId("tool-conflict", {}, SLOW);
    expect(card.textContent).toContain("is checked out to both");
    expect(screen.queryByTestId("attention-empty")).toBeNull();
    fireEvent.click(within(card).getByTestId("tool-twice-mine"));
    await waitFor(() => expect(facts(rig, "tool_checkin")).toHaveLength(1), SLOW);
    expect(facts(rig, "tool_checkin")[0]?.fields.checkout_id).toBe(theirs);
    await waitFor(() => expect(screen.queryByTestId("tool-conflict")).toBeNull(), SLOW);
    expect(screen.getByTestId("attention-empty")).toBeTruthy();
  });

  it("Tools: the state of each tool, the Out now view, and a manager adds a tool", async () => {
    const rig = await createRig(10616, "manager");
    const wrench = await seedTool(rig, "Torque wrench");
    await seedTool(rig, "Crimper");
    const { system } = rig.stand;
    const spare = system.newId();
    await pushAccepted(rig.authority, system, [
      await system.op("tool_checkout", system.newId(), "append", {
        site_id: SITE_1,
        asset_id: wrench,
        person_id: system.actor.actor_id,
        due_back_at: rig.clock.now() - 60_000,
      }),
      await system.op("asset", spare, "create", { site_id: SITE_1, name: "Puller" }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, "/tools");
    await waitFor(() => expect(screen.getByTestId("tool-count").textContent).toBe("2 tools"), SLOW);
    const states = screen.getAllByTestId("tool-row-state").map((e) => e.textContent);
    // the overdue one first
    expect(states).toEqual(["Overdue", "In the crib"]);
    fireEvent.click(screen.getByTestId("tool-add"));
    const form = await screen.findByTestId("tool-add-form");
    fireEvent.change(within(form).getByTestId("tool-add-asset"), { target: { value: spare } });
    fireEvent.change(within(form).getByTestId("tool-add-hours"), { target: { value: "4" } });
    fireEvent.click(within(form).getByTestId("tool-add-save"));
    await waitFor(() => expect(screen.getByTestId("tool-count").textContent).toBe("3 tools"), SLOW);
    await waitFor(() => {
      const tool = [...rig.authority.store.scan("tool")].find((t) => t.fields.asset_id === spare);
      expect(tool?.fields).toMatchObject({ site_id: SITE_1, loan_hours: 4 });
    }, SLOW);
  });
});
