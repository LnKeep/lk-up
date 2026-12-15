// Custom roles in the app (contracts §118.6): the device learns its switches from the synced
// `custom_role` rows and its own memberships, so every `canWrite` gate follows — the work order page
// of «Technician without parts» has no Use / Return / Reserve and still has Start; Close and Reopen
// disappear with their switch; the role gates (triage, approvals, Receive…) ask the switch too — and a
// refusal that still reaches the server reads in Needs attention with the role's name. The money
// rendering of «See costs» is a later pass.

import { canWrite, ROLE_SWITCHES, type RoleSwitch } from "@lkup/schema";
import { type AttentionItem, testkit } from "@lkup/sync";
import { render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { groupAttention, useAttentionWords } from "../lib/attention-words.tsx";
import { mayDecidePo, mayReceivePo } from "../lib/purchasing.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { AssetsPage } from "../pages/AssetsPage.tsx";
import { PartFormPage } from "../pages/PartFormPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { RequestsPage } from "../pages/RequestsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { useActor, useStore } from "../sync/replica.ts";
import { createRig, type Rig, SITE_1, SITE_2, seedWorkOrder } from "./sync-rig.tsx";

const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const SLOW = { timeout: 10_000 };
const { pushAccepted } = testkit;

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.10.0",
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
  vi.restoreAllMocks();
  clearSessionToken();
});

const ROUTES = (
  <Routes>
    <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
  </Routes>
);

/** The words of Needs attention for a refused op of the rig person, as the card would read them. */
async function attentionWordsFor(
  rig: Rig,
  refused: {
    entity: string;
    kind: "append" | "update" | "create";
    payload: Record<string, unknown>;
    reason: string;
  },
) {
  const { result } = renderHook(() => ({ words: useAttentionWords(), store: useStore() }), {
    wrapper: ({ children }) => <rig.App>{children}</rig.App>,
  });
  await waitFor(() => expect(result.current.store).not.toBeNull());
  const item: AttentionItem = {
    op: {
      op_id: "01J9Z3M4Q8R2T6V0W5X7Y9ZOP1",
      hlc: "h0001",
      node_id: rig.node.node_id,
      actor_id: rig.person.actor_id,
      entity: refused.entity,
      entity_id: "01J9Z3M4Q8R2T6V0W5X7Y9ZEN1",
      kind: refused.kind,
      payload: refused.payload,
      schema_v: 1,
      sig: "",
    },
    receipt: null,
    reason: refused.reason,
    status: "open",
  };
  const group = groupAttention([item])[0];
  if (!group) throw new Error("no group");
  return result.current.words(group, result.current.store);
}

/** Gives the rig person a custom role at a site (1 unless said), written by the stand's admin and synced in. */
async function giveRole(
  rig: Rig,
  base: "technician" | "manager" | "operator" | "viewer",
  name: string,
  switches: RoleSwitch[],
  site: string = SITE_1,
): Promise<string> {
  const { system } = rig.stand;
  const role = system.newId();
  const membership = [...rig.authority.store.scan("membership")].find(
    (m) => m.fields.person_id === rig.person.actor_id && m.fields.site_id === site,
  );
  if (!membership) throw new Error("no membership");
  await pushAccepted(rig.authority, system, [
    await system.op("custom_role", role, "create", { name, base_role: base, switches }),
    await system.op("membership", membership.entity_id, "update", {
      role: base,
      custom_role_id: role,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return role;
}

/** The storeroom and one stocked part at site 1, written by the stand's system. */
async function stock(rig: Rig): Promise<void> {
  const { system } = rig.stand;
  const room = system.newId();
  const part = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("storeroom", room, "create", {
      site_id: SITE_1,
      name: "Storeroom",
      code: "MAIN",
    }),
    await system.op("part", part, "create", {
      site_id: SITE_1,
      name: "Bearing 6205",
      code: "P-0007",
      unit: "pc",
      unit_cost: 12.5,
    }),
  ]);
  rig.clock.advance(1000);
  await pushAccepted(rig.authority, system, [
    await system.op("inventory_movement", system.newId(), "append", {
      site_id: SITE_1,
      part_id: part,
      storeroom_id: room,
      delta: 5,
      reason: "receipt",
      unit_cost_at: 12.5,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

describe("the actor of a device carries its switches", { timeout: 60_000 }, () => {
  it("useActor: site_switches from the person's membership and the synced role; none without a custom role", async () => {
    const plain = await createRig(7000, "technician");
    const a = renderHook(() => useActor(), {
      wrapper: ({ children }) => <plain.App>{children}</plain.App>,
    });
    await waitFor(() => expect(a.result.current?.role).toBe("technician"));
    expect(a.result.current && "site_switches" in a.result.current).toBe(false);
    a.unmount();

    const rig = await createRig(7001, "technician");
    await giveRole(rig, "technician", "Technician without parts", ["use_parts"]);
    const b = renderHook(() => useActor(), {
      wrapper: ({ children }) => <rig.App>{children}</rig.App>,
    });
    await waitFor(() =>
      expect(b.result.current?.site_switches).toEqual({ [SITE_1]: ["use_parts"] }),
    );
    // the matrix reads it: a consumption is refused, a receipt-free neighbour is not
    const actor = b.result.current;
    if (!actor) throw new Error("no actor");
    const refused = canWrite(actor, "inventory_movement", "append", {
      site_id: SITE_1,
      reason: "consumption",
    });
    expect(refused.ok).toBe(false);
    expect((refused as { reason: string }).reason).toMatch(/^role_switch_off: use_parts: /);
    expect(
      canWrite(actor, "comment", "append", { entity: "work_order", entity_id: "x" }, undefined, {
        parent: () => ({ id: "x", site_id: SITE_1, status: "open" }),
      }).ok,
    ).toBe(true);
    expect(ROLE_SWITCHES).toContain("use_parts");
  });
});

describe("the work order page follows the switches", { timeout: 60_000 }, () => {
  it("Technician without parts: no Use, Return or Reserve; Start is still there — and with the switch on, Use is back", async () => {
    // control: a plain technician has them
    const control = await createRig(7010, { role: "technician", systemWrites: true });
    await stock(control);
    const woControl = await seedWorkOrder(control, {
      title: "Rotor",
      assignee_id: control.person.actor_id,
    });
    const first = render(<control.App path={`/work-orders/${woControl}`}>{ROUTES}</control.App>);
    expect(await screen.findByTestId("wo-parts-use", {}, SLOW)).toBeTruthy();
    expect(screen.getByTestId("wo-parts-reserve")).toBeTruthy();
    first.unmount();

    const rig = await createRig(7011, { role: "technician", systemWrites: true });
    await stock(rig);
    const role = await giveRole(rig, "technician", "Technician without parts", ["use_parts"]);
    const wo = await seedWorkOrder(rig, { title: "Rotor", assignee_id: rig.person.actor_id });
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("wo-parts", {}, SLOW);
    expect(within(section).queryByTestId("wo-parts-use")).toBeNull();
    expect(within(section).queryByTestId("wo-parts-reserve")).toBeNull();
    const bar = screen.getByRole("group", { name: "Status actions" });
    expect(within(bar).getByRole("button", { name: "Start" })).toBeTruthy();
    // the admin ticks «Use, return and reserve parts» again: after the next sync the button shows
    const { system } = rig.stand;
    rig.clock.advance(1000);
    // an update names the value it saw (`_base`, as `localWrite` adds): the admin's view is current
    const held = rig.authority.store.get("custom_role", role);
    const seen = held?.cls === "editable" ? (held._clocks.switches?.op_id ?? null) : null;
    await pushAccepted(rig.authority, system, [
      await system.op("custom_role", role, "update", { switches: [], _base: { switches: seen } }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    // the page's own node syncs on `online`, like the app after a minute of waiting
    await waitFor(() => {
      window.dispatchEvent(new Event("online"));
      expect(screen.queryByTestId("wo-parts-use")).not.toBeNull();
    }, SLOW);
  });

  it("Manager without stock adjustments: Return… on a work order's part is still there (a return to it is not an adjustment) (review L3)", async () => {
    const rig = await createRig(7015, { role: "manager", systemWrites: true });
    await stock(rig);
    const { system } = rig.stand;
    const wo = await seedWorkOrder(rig, { title: "Rotor", assignee_id: rig.person.actor_id });
    // one part used on it, so there is something to return
    const part = [...rig.authority.store.scan("part")][0];
    const room = [...rig.authority.store.scan("storeroom")][0];
    rig.clock.advance(1000);
    await pushAccepted(rig.authority, system, [
      await system.op("inventory_movement", system.newId(), "append", {
        site_id: SITE_1,
        part_id: part?.entity_id,
        storeroom_id: room?.entity_id,
        delta: -1,
        reason: "consumption",
        work_order_id: wo,
      }),
    ]);
    await giveRole(rig, "manager", "Manager without stock adjustments", ["adjust_stock"]);
    render(<rig.App path={`/work-orders/${wo}`}>{ROUTES}</rig.App>);
    const section = await screen.findByTestId("wo-parts", {}, SLOW);
    await waitFor(() => expect(within(section).queryByTestId("wo-parts-use")).not.toBeNull(), SLOW);
    expect(within(section).queryByTestId("wo-parts-return")).not.toBeNull();
  });

  it("Technician, finished locked: the checklist of a done work order cannot be answered; an open one can (review L3)", async () => {
    const checklist = {
      version: 1,
      items: [{ id: "a", label: "Guard intact?", kind: "pass_fail" }],
    };
    // control: a plain technician can still answer on a done work order
    const control = await createRig(7016, { role: "technician", systemWrites: true });
    const doneControl = await seedWorkOrder(control, {
      title: "Guard check",
      status: "done",
      checklist_snapshot: checklist,
      assignee_id: control.person.actor_id,
    });
    const first = render(<control.App path={`/work-orders/${doneControl}`}>{ROUTES}</control.App>);
    const pass = (await screen.findByRole("button", { name: "Pass" }, SLOW)) as HTMLButtonElement;
    expect(pass.disabled).toBe(false);
    first.unmount();

    const rig = await createRig(7017, { role: "technician", systemWrites: true });
    const done = await seedWorkOrder(rig, {
      title: "Guard check",
      status: "done",
      checklist_snapshot: checklist,
      assignee_id: rig.person.actor_id,
    });
    const open = await seedWorkOrder(rig, {
      title: "Guard check, open",
      checklist_snapshot: checklist,
      assignee_id: rig.person.actor_id,
    });
    await giveRole(rig, "technician", "Technician, finished locked", ["edit_finished_work_orders"]);
    const second = render(<rig.App path={`/work-orders/${done}`}>{ROUTES}</rig.App>);
    await waitFor(async () => {
      const button = (await screen.findByRole("button", { name: "Pass" })) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    }, SLOW);
    second.unmount();
    render(<rig.App path={`/work-orders/${open}`}>{ROUTES}</rig.App>);
    const openPass = (await screen.findByRole(
      "button",
      { name: "Pass" },
      SLOW,
    )) as HTMLButtonElement;
    expect(openPass.disabled).toBe(false);
  });

  it("Close is hidden with close_work_orders off; Reopen stays; the neighbour switch hides Reopen instead", async () => {
    const rig = await createRig(7020, "manager");
    const done = await seedWorkOrder(rig, { title: "Finished", status: "done" });
    const first = render(<rig.App path={`/work-orders/${done}`}>{ROUTES}</rig.App>);
    let bar = await screen.findByRole("group", { name: "Status actions" });
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Close", "Reopen"]);
    first.unmount();

    await giveRole(rig, "manager", "Manager who does not close", ["close_work_orders"]);
    const second = render(<rig.App path={`/work-orders/${done}`}>{ROUTES}</rig.App>);
    await waitFor(async () => {
      bar = await screen.findByRole("group", { name: "Status actions" });
      expect(
        within(bar)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["Reopen"]);
    }, SLOW);
    second.unmount();

    const other = await createRig(7021, "manager");
    const doneToo = await seedWorkOrder(other, { title: "Finished", status: "done" });
    await giveRole(other, "manager", "Manager who does not reopen", ["reopen_work_orders"]);
    render(<other.App path={`/work-orders/${doneToo}`}>{ROUTES}</other.App>);
    await waitFor(async () => {
      bar = await screen.findByRole("group", { name: "Status actions" });
      expect(
        within(bar)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(["Close"]);
    }, SLOW);
  });

  it("Edit is hidden on a finished work order with edit_finished_work_orders off, and back on an open one", async () => {
    const rig = await createRig(7030, "manager");
    const done = await seedWorkOrder(rig, { title: "Finished", status: "done" });
    const open = await seedWorkOrder(rig, { title: "Still open" });
    await giveRole(rig, "manager", "Manager who leaves history alone", [
      "edit_finished_work_orders",
    ]);
    const first = render(<rig.App path={`/work-orders/${done}`}>{ROUTES}</rig.App>);
    await screen.findByRole("group", { name: "Status actions" });
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    first.unmount();
    render(<rig.App path={`/work-orders/${open}`}>{ROUTES}</rig.App>);
    expect(await screen.findByRole("link", { name: "Edit" })).toBeTruthy();
  });
});

describe("the role gates ask the switch too (contracts §118.6)", { timeout: 60_000 }, () => {
  it("mayDecidePo and mayReceivePo: a manager without PO approval or without stock work cannot", async () => {
    const rig = await createRig(7040, "manager");
    const actorOf = async () => {
      const { result } = renderHook(() => useActor(), {
        wrapper: ({ children }) => <rig.App>{children}</rig.App>,
      });
      await waitFor(() => expect(result.current).not.toBeNull());
      return result.current;
    };
    const po = {
      id: "01J9Z3M4Q8R2T6V0W5X7Y9ZPO1",
      site_id: SITE_1,
      status: "approved",
      auto: false,
    } as never;
    const manager = await actorOf();
    expect(mayDecidePo(manager, SITE_1)).toBe(true);
    expect(mayReceivePo(manager, po)).toBe(true);

    const { system } = rig.stand;
    const membership = [...rig.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === rig.person.actor_id,
    );
    const noApprove = system.newId();
    await pushAccepted(rig.authority, system, [
      await system.op("custom_role", noApprove, "create", {
        name: "No PO approval",
        base_role: "manager",
        switches: ["approve_purchase_orders"],
      }),
      await system.op("membership", membership?.entity_id as string, "update", {
        role: "manager",
        custom_role_id: noApprove,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const limited = await waitForSwitches(rig);
    expect(mayDecidePo(limited, SITE_1)).toBe(false);
    // Receive… is its own switches: receiving stock (adjust_stock) and writing the PO
    expect(mayReceivePo(limited, po)).toBe(true);
  });
});

async function waitForSwitches(rig: Rig) {
  const { result } = renderHook(() => useActor(), {
    wrapper: ({ children }) => <rig.App>{children}</rig.App>,
  });
  await waitFor(() => expect(result.current?.site_switches).toBeDefined());
  return result.current;
}

/** The asset page's Edit link (the page has other links named Edit). */
const editLink = (asset: string) => document.querySelector(`a[href="/assets/${asset}/edit"]`);

describe("the pages of the switched actions (contracts §118.6)", { timeout: 60_000 }, () => {
  it("edit_assets off: no Add asset, no Edit on the asset; the manager keeps both without it", async () => {
    const rig = await createRig(7060, "manager");
    const asset = rig.stand.system.newId();
    await pushAccepted(rig.authority, rig.stand.system, [
      await rig.stand.system.op("asset", asset, "create", {
        site_id: SITE_1,
        name: "Press",
        code: "A-1",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const routes = (
      <Routes>
        <Route path="/assets" element={<AssetsPage />} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/parts" element={<PartsPage />} />
      </Routes>
    );
    const control = render(<rig.App path="/assets">{routes}</rig.App>);
    expect(await screen.findByRole("link", { name: "Add asset" }, SLOW)).toBeTruthy();
    control.unmount();
    const controlPage = render(<rig.App path={`/assets/${asset}`}>{routes}</rig.App>);
    await waitFor(() => expect(editLink(asset)).not.toBeNull(), SLOW);
    controlPage.unmount();

    await giveRole(rig, "manager", "Manager without assets", ["edit_assets"]);
    const list = render(<rig.App path="/assets">{routes}</rig.App>);
    await screen.findByRole("heading", { level: 1, name: "Assets" }, SLOW);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Add asset" })).toBeNull());
    expect(screen.queryByRole("link", { name: "Import CSV" })).toBeNull();
    // the labels are a read: still there
    expect(screen.getByRole("link", { name: "Print labels" })).toBeTruthy();
    list.unmount();
    render(<rig.App path={`/assets/${asset}`}>{routes}</rig.App>);
    await screen.findByRole("heading", { level: 1, name: "Press" }, SLOW);
    await waitFor(() => expect(editLink(asset)).toBeNull());
  });

  it("edit_parts off: no Add part or Import on the Parts page", async () => {
    const rig = await createRig(7061, "manager");
    await giveRole(rig, "manager", "Manager without parts catalog", ["edit_parts"]);
    render(
      <rig.App path="/parts">
        <Routes>
          <Route path="/parts" element={<PartsPage />} />
        </Routes>
      </rig.App>,
    );
    await screen.findByRole("heading", { level: 1, name: "Parts" }, SLOW);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Add part" })).toBeNull());
    expect(screen.queryByRole("link", { name: "Import CSV" })).toBeNull();
    expect(screen.getByRole("link", { name: "Counts" })).toBeTruthy();
  });
});

describe("a gate asks «is there a site where I may» (review L5, contracts §118.6)", {
  timeout: 60_000,
}, () => {
  const BOTH = { [SITE_1]: "manager", [SITE_2]: "manager" } as const;
  const routes = (
    <Routes>
      <Route path="/assets" element={<AssetsPage />} />
      <Route path="/assets/:id" element={<AssetDetailPage />} />
      <Route path="/parts" element={<PartsPage />} />
      <Route path="/parts/new" element={<PartFormPage />} />
      <Route path="/requests" element={<RequestsPage />} />
    </Routes>
  );

  it("Add asset and Import CSV stay while any site lets the manager; they go when no site does", async () => {
    const rig = await createRig(7070, { role: "manager", siteRoles: BOTH });
    // plain at A, without assets at B: A allows them
    await giveRole(rig, "manager", "Manager without assets", ["edit_assets"], SITE_2);
    const first = render(<rig.App path="/assets">{routes}</rig.App>);
    expect(await screen.findByRole("link", { name: "Add asset" }, SLOW)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Import CSV" })).toBeTruthy();
    first.unmount();
    // without assets at A too: no site left
    await giveRole(rig, "manager", "Manager without assets at A", ["edit_assets"], SITE_1);
    render(<rig.App path="/assets">{routes}</rig.App>);
    await screen.findByRole("heading", { level: 1, name: "Assets" }, SLOW);
    await waitFor(() => expect(screen.queryByRole("link", { name: "Add asset" })).toBeNull());
    expect(screen.queryByRole("link", { name: "Import CSV" })).toBeNull();
  });

  it("Add part and Import CSV: the same — and the part form follows edit_parts, not edit_assets", async () => {
    const rig = await createRig(7071, { role: "manager", siteRoles: BOTH });
    await giveRole(rig, "manager", "Manager without parts catalog", ["edit_parts"], SITE_2);
    const first = render(<rig.App path="/parts">{routes}</rig.App>);
    expect(await screen.findByRole("link", { name: "Add part" }, SLOW)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Import CSV" })).toBeTruthy();
    first.unmount();
    // the form opens, for the one site where parts may be written (no site to choose)
    const form = render(<rig.App path="/parts/new">{routes}</rig.App>);
    expect(await screen.findByLabelText("Name", {}, SLOW)).toBeTruthy();
    expect(screen.queryByText("No site to add parts to")).toBeNull();
    expect(screen.queryByLabelText("Site")).toBeNull();
    form.unmount();

    // a manager without assets (the other switch) keeps the part form, with both sites to choose
    const other = await createRig(7072, { role: "manager", siteRoles: BOTH });
    await giveRole(other, "manager", "Manager without assets", ["edit_assets"], SITE_1);
    await giveRole(other, "manager", "Manager without assets too", ["edit_assets"], SITE_2);
    render(<other.App path="/parts/new">{routes}</other.App>);
    const select = (await screen.findByLabelText("Site", {}, SLOW)) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(
      expect.arrayContaining([SITE_1, SITE_2]),
    );
    expect(screen.queryByText("No site to add parts to")).toBeNull();
  });

  it("the part form is closed to a manager whose every site took edit_parts away", async () => {
    const rig = await createRig(7073, "manager");
    await giveRole(rig, "manager", "Manager without parts catalog", ["edit_parts"]);
    render(<rig.App path="/parts/new">{routes}</rig.App>);
    expect(await screen.findByText("Your role does not allow this", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("It takes away editing parts, limits and storerooms.")).toBeTruthy();
    expect(screen.queryByLabelText("Site")).toBeNull();
  });

  it("the Requests page is the triage view where a site lets the manager triage, the plain list where none does", async () => {
    const rig = await createRig(7074, { role: "manager", siteRoles: BOTH });
    const triageText = "Problems reported from the floor, waiting for triage.";
    const plainText = "Problems reported on your sites.";
    // triage off at B only: A still triages
    await giveRole(rig, "manager", "Manager who cannot triage", ["triage_requests"], SITE_2);
    const first = render(<rig.App path="/requests">{routes}</rig.App>);
    expect(await screen.findByText(triageText, {}, SLOW)).toBeTruthy();
    first.unmount();
    // off at A too
    await giveRole(rig, "manager", "Manager who cannot triage at A", ["triage_requests"], SITE_1);
    render(<rig.App path="/requests">{routes}</rig.App>);
    expect(await screen.findByText(plainText, {}, SLOW)).toBeTruthy();
    expect(screen.queryByText(triageText)).toBeNull();
  });

  it("a scan's New work order asks the matrix for the machine's site: create_work_orders off hides it, others do not", async () => {
    const rig = await createRig(7075, { role: "technician", systemWrites: true });
    const asset = rig.stand.system.newId();
    await pushAccepted(rig.authority, rig.stand.system, [
      await rig.stand.system.op("asset", asset, "create", {
        site_id: SITE_1,
        name: "Press",
        code: "A-1",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const first = render(<rig.App path={`/assets/${asset}?from=scan`}>{routes}</rig.App>);
    expect(await screen.findByTestId("landing-new-wo", {}, SLOW)).toBeTruthy();
    first.unmount();
    await giveRole(rig, "technician", "Technician who cannot create", ["create_work_orders"]);
    render(<rig.App path={`/assets/${asset}?from=scan`}>{routes}</rig.App>);
    await screen.findByTestId("scan-landing", {}, SLOW);
    await waitFor(() => expect(screen.queryByTestId("landing-new-wo")).toBeNull());
  });
});

describe("Needs attention names the switch (contracts §118.6)", { timeout: 60_000 }, () => {
  it("reads the role's name and the switch; the old wording stays for a plain « may not » reason", async () => {
    const rig = await createRig(7050, "technician");
    await giveRole(rig, "technician", "Technician without parts", ["use_parts"]);
    const words = await attentionWordsFor(rig, {
      entity: "inventory_movement",
      kind: "append",
      payload: { site_id: SITE_1, reason: "consumption" },
      reason: "role_switch_off: use_parts: this role may not use, return or reserve parts",
    });
    expect(words.reason).toBe(
      "Your role «Technician without parts» does not allow this: Use, return and reserve parts. Discard the change, or ask an administrator.",
    );
    // wrapped by a nested rule, the same card
    const wrapped = await attentionWordsFor(rig, {
      entity: "attachment_link",
      kind: "append",
      payload: { site_id: SITE_1 },
      reason:
        "technician may not append files of this purchase order: role_switch_off: write_purchase_orders: this role may not create or edit purchase orders",
    });
    expect(wrapped.reason).toContain("Create and edit purchase orders");
    expect(wrapped.reason).toContain("«Technician without parts»");
    // without a custom role in the view at the record's site: the plain sentence
    const elsewhere = await attentionWordsFor(rig, {
      entity: "inventory_movement",
      kind: "append",
      payload: { site_id: "01J9Z3M4Q8R2T6V0W5X7Y9ZSIT" },
      reason: "role_switch_off: use_parts: this role may not use, return or reserve parts",
    });
    expect(elsewhere.reason).toBe(
      "Your role does not allow this: Use, return and reserve parts. Discard the change, or ask an administrator.",
    );
    // a stale save of a role's switches (review M1): the sentence of the role page
    const stale = await attentionWordsFor(rig, {
      entity: "custom_role",
      kind: "update",
      payload: { switches: [] },
      reason: "stale_write: switches",
    });
    expect(stale.reason).toBe("This role was changed on another device. Reload and try again.");
    // the old wording for a reason that is only « may not »
    const old = await attentionWordsFor(rig, {
      entity: "inventory_movement",
      kind: "append",
      payload: { site_id: SITE_1 },
      reason: "technician may not delete work orders",
    });
    expect(old.reason).toBe(
      "You are not allowed to make this change. Discard it, or ask a manager to make it.",
    );
  });
});
