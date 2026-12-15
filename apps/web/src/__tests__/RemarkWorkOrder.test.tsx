// **Make a work order** from a remark in the app (contracts §166.7): the button by role beside Seen
// and Fixed… (on the remark's page and in the machine's rows on the scan landing), the New work order
// form filled from the remark — the title and text of a remark everyone reads, the machine alone and
// «From a floor remark» for a floor-only one — and the save: the Accept path's one batch (the work
// order naming its source, the remark `accepted` with it, the machine's stops linked to the request).
// The in-process authority is the real matrix.

import { type EditableState, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import {
  mayMakeWorkOrder,
  remarkWorkOrderValues,
  workOrderFromRemarkPath,
} from "../lib/remarks.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { CrumbsProvider, useCrumbChain } from "../shell/crumbs.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 30_000;

/** The ancestors the open page gave the shell (`useCrumbs`, contracts §182.2), as text. */
function Chain() {
  const chain = useCrumbChain();
  return <output data-testid="chain">{chain?.map((c) => `${c.label} ${c.to}`).join(" | ")}</output>;
}

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <CrumbsProvider>
        <Chain />
        <Routes>
          <Route path="/assets/:id" element={<AssetDetailPage />} />
          <Route path="/requests/:id" element={<RequestDetailPage />} />
          <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
          <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        </Routes>
      </CrumbsProvider>
    </rig.App>,
  );
}

/** A record created by the stand's system admin (someone else), pulled into the rig. */
async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

let assetNo = 0;
const asset = (rig: Rig, name = "Press 4") =>
  seed(rig, "asset", { site_id: SITE_1, name, code: `P-${++assetNo}` });

let writerNo = 0;
/** A remark written by another operator ("Olga", a node of her own), so every role may answer it. */
async function olgasRemark(
  rig: Rig,
  assetId: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const olga = await testkit.createTestNode({
    seed: 92_000 + writerNo++,
    actor: testkit.actor(`olga${writerNo}`, "operator", [SITE_1]),
    clock: rig.clock,
  });
  await testkit.enrol(rig.stand, olga);
  const id = olga.newId();
  await pushAccepted(rig.authority, olga, [
    await olga.op("request", id, "create", {
      site_id: SITE_1,
      asset_id: assetId,
      kind: "remark",
      floor_only: false,
      title: "Belt squeaks",
      description: "Belt squeaks at start-up",
      status: "new",
      reporter_id: olga.actor.actor_id,
      reporter_name: "Olga",
      ...extra,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const fields = (rig: Rig, entity: string, id: string): Record<string, unknown> => {
  const s = rig.authority.store.get(entity, id);
  return (s?.fields as Record<string, unknown> | undefined) ?? {};
};
const workOrdersOf = (rig: Rig) =>
  [...rig.authority.store.scan("work_order")].flatMap((s) => (s.cls === "editable" ? [s] : []));

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

// ----- the pure part -----

describe("mayMakeWorkOrder and the form's values (contracts §166.7)", () => {
  const remark = (extra: Record<string, unknown> = {}): EditableState => ({
    cls: "editable",
    entity: "request",
    entity_id: "REMARK",
    fields: {
      site_id: SITE_1,
      asset_id: "ASSET",
      kind: "remark",
      floor_only: false,
      status: "new",
      title: "Belt squeaks",
      description: "Belt squeaks at start-up",
      reporter_id: "olga",
      ...extra,
    },
    _clocks: {},
  });
  const person = (role: "operator" | "technician" | "manager" | "admin" | "viewer") => ({
    person_id: role,
    role,
    site_ids: [SITE_1],
  });

  it("a technician, a manager and an administrator of the site; never an operator or a viewer", () => {
    for (const [role, ok] of [
      ["operator", false],
      ["viewer", false],
      ["technician", true],
      ["manager", true],
      ["admin", true],
    ] as const) {
      expect(mayMakeWorkOrder(person(role), remark(), true), role).toBe(ok);
    }
  });

  it("not once it is answered, not on a machine that is gone or missing, not for a request; a manager not on a floor-only one", () => {
    const tech = person("technician");
    expect(mayMakeWorkOrder(tech, remark({ status: "accepted" }), true)).toBe(false);
    expect(mayMakeWorkOrder(tech, remark({ status: "rejected" }), true)).toBe(false);
    expect(mayMakeWorkOrder(tech, remark(), false)).toBe(false);
    expect(mayMakeWorkOrder(tech, remark({ asset_id: null }), true)).toBe(false);
    expect(mayMakeWorkOrder(null, remark(), true)).toBe(false);
    expect(mayMakeWorkOrder(tech, remark({ kind: "request" }), true)).toBe(false);
    expect(mayMakeWorkOrder(tech, remark({ floor_only: true }), true)).toBe(true);
    expect(mayMakeWorkOrder(person("manager"), remark({ floor_only: true }), true)).toBe(false);
    expect(mayMakeWorkOrder(person("admin"), remark({ floor_only: true }), true)).toBe(true);
  });

  it("a custom role without «Create work orders» or without triage may not", () => {
    const base = { ...person("technician"), site_switches: {} as Record<string, string[]> };
    const noCreate = { ...base, site_switches: { [SITE_1]: ["create_work_orders"] } };
    const noTriage = { ...base, site_switches: { [SITE_1]: ["triage_requests"] } };
    expect(mayMakeWorkOrder(base as never, remark(), true)).toBe(true);
    expect(mayMakeWorkOrder(noCreate as never, remark(), true)).toBe(false);
    expect(mayMakeWorkOrder(noTriage as never, remark(), true)).toBe(false);
  });

  it("the form starts with the remark's site, machine, title and text; a floor-only one lends the machine alone", () => {
    expect(remarkWorkOrderValues(remark(), "From a floor remark")).toEqual({
      site_id: SITE_1,
      asset_id: "ASSET",
      title: "Belt squeaks",
      description: "Belt squeaks at start-up",
    });
    const floor = remarkWorkOrderValues(
      remark({ floor_only: true, title: "Guard is loose", description: "Guard is loose again" }),
      "From a floor remark",
    );
    expect(floor).toEqual({
      site_id: SITE_1,
      asset_id: "ASSET",
      title: "From a floor remark",
      description: "",
    });
    expect(JSON.stringify(floor)).not.toContain("Guard");
    expect(workOrderFromRemarkPath("A B")).toBe("/work-orders/new?remark=A%20B");
  });
});

// ----- the button -----

describe("Make a work order: the button by role", { timeout: SLOW_MS }, () => {
  it("on the remark's page: a technician and a manager have it (an administrator by the predicate above); a viewer and an operator do not", async () => {
    for (const [seedNo, role, has] of [
      [1900, "technician", true],
      [1901, "manager", true],
      [1903, "viewer", false],
      [1904, "operator", false],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const press = await asset(rig);
      const id = await olgasRemark(rig, press);
      const view = renderAt(rig, `/requests/${id}`);
      const page = await screen.findByTestId("request", {}, SLOW);
      const link = within(page).queryByRole("link", { name: "Make a work order" });
      if (has) {
        expect(link?.getAttribute("href"), role).toBe(`/work-orders/new?remark=${id}`);
        expect(link?.className, role).toContain("ui-btn");
      } else {
        expect(link, role).toBeNull();
      }
      view.unmount();
    }
  });

  it("not on a remark that is answered; a manager has none on a floor-only remark, an administrator and a technician do", async () => {
    const rig = await createRig(1905, "technician");
    const press = await asset(rig);
    const done = await olgasRemark(rig, press);
    await pushAccepted(rig.authority, rig.stand.system, [
      await rig.stand.system.op("request", done, "update", {
        status: "rejected",
        reject_reason: "ok",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const view = renderAt(rig, `/requests/${done}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    expect(within(page).queryByRole("link", { name: "Make a work order" })).toBeNull();
    view.unmount();

    const floor = await olgasRemark(rig, press, { floor_only: true });
    renderAt(rig, `/requests/${floor}`);
    const floorPage = await screen.findByTestId("request", {}, SLOW);
    expect(within(floorPage).getByRole("link", { name: "Make a work order" })).toBeTruthy();
  });

  it("in the machine's rows on the scan landing, small, beside Seen and Fixed…", async () => {
    const rig = await createRig(1906, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press);
    renderAt(rig, `/assets/${press}?from=scan`);
    const row = await screen.findByTestId("landing-remark-row", {}, SLOW);
    const link = within(row).getByTestId("landing-remark-make-wo");
    expect(link.getAttribute("href")).toBe(`/work-orders/new?remark=${id}`);
    expect(link.className).toContain("ui-btn--sm");
    expect(within(row).getByTestId("landing-remark-seen")).toBeTruthy();
    expect(within(row).getByTestId("landing-remark-fixed")).toBeTruthy();
  });

  it("a viewer's and an operator's rows have none", async () => {
    for (const [seedNo, role] of [
      [1907, "viewer"],
      [1908, "operator"],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const press = await asset(rig);
      await olgasRemark(rig, press);
      const view = renderAt(rig, `/assets/${press}?from=scan`);
      const row = await screen.findByTestId("landing-remark-row", {}, SLOW);
      expect(within(row).queryByTestId("landing-remark-make-wo"), role).toBeNull();
      view.unmount();
    }
  });
});

// ----- the form -----

describe("the New work order form made from a remark", { timeout: SLOW_MS }, () => {
  it("a remark everyone reads: site, machine, title and text prefilled, the way up leads to the remark", async () => {
    const rig = await createRig(1910, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press);
    renderAt(rig, `/work-orders/new?remark=${id}`);
    const form = await screen.findByRole("form", { name: "Work order" }, SLOW);
    expect((within(form).getByLabelText("Title") as HTMLInputElement).value).toBe("Belt squeaks");
    expect((within(form).getByLabelText(/^Description/) as HTMLTextAreaElement).value).toBe(
      "Belt squeaks at start-up",
    );
    expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(press);
    expect(screen.queryByTestId("wo-form-floor-hint")).toBeNull();
    expect(screen.getByTestId("wo-form-remark")).toBeTruthy();
    // Contracts §182.2, §182.8: no hand-made link; the shell's «‹ Remark» and crumbs lead up to it.
    expect(screen.queryByRole("link", { name: /Back to the remark/ })).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId("chain").textContent).toBe(
        `Requests /requests | Remark /requests/${id}`,
      ),
    );
  });

  it("a floor-only remark: the machine alone, «From a floor remark», the managers' hint, none of its words on the page", async () => {
    const rig = await createRig(1911, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press, {
      floor_only: true,
      title: "Guard is loose",
      description: "Guard is loose, careful with the left side",
    });
    renderAt(rig, `/work-orders/new?remark=${id}`);
    const form = await screen.findByRole("form", { name: "Work order" }, SLOW);
    expect((within(form).getByLabelText("Title") as HTMLInputElement).value).toBe(
      "From a floor remark",
    );
    expect((within(form).getByLabelText(/^Description/) as HTMLTextAreaElement).value).toBe("");
    expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(press);
    expect(screen.getByTestId("wo-form-floor-hint").textContent).toBe(
      "Managers read this work order: only what you write or say here goes into it.",
    );
    expect(document.body.textContent).not.toContain("Guard is loose");
  });

  it("an answered remark, a remark this device does not hold, and a role that may not: the form does not open", async () => {
    const rig = await createRig(1912, "technician");
    const press = await asset(rig);
    const done = await olgasRemark(rig, press);
    await pushAccepted(rig.authority, rig.stand.system, [
      await rig.stand.system.op("request", done, "update", {
        status: "rejected",
        reject_reason: "ok",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const first = renderAt(rig, `/work-orders/new?remark=${done}`);
    expect(
      await screen.findByText("You cannot make a work order from this remark", {}, SLOW),
    ).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Work order" })).toBeNull();
    expect(screen.getByRole("link", { name: "Open the remark" }).getAttribute("href")).toBe(
      `/requests/${done}`,
    );
    first.unmount();

    const second = renderAt(rig, "/work-orders/new?remark=01J9Z3M4Q8R2T6V0W5X7Y9ZZZZ");
    expect(await screen.findByText("Remark not found", {}, SLOW)).toBeTruthy();
    second.unmount();
  });

  it("Create work order: one batch — the work order naming its source, the remark accepted with it and the person's stamp, the request's stop linked — and the work order's page opens", async () => {
    const rig = await createRig(1913, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press);
    // a stop of the machine the writer started with the remark (it names the request)
    const stop = await seed(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: press,
      request_id: id,
      started_at: rig.clock.now() - 3_600_000,
      reported_by: null,
    });
    renderAt(rig, `/work-orders/new?remark=${id}`);
    const form = await screen.findByRole("form", { name: "Work order" }, SLOW);
    fireEvent.change(within(form).getByLabelText(/^Priority/), { target: { value: "high" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Belt squeaks" }, SLOW),
    ).toBeTruthy();
    // the whole batch reaches the authority (one push after another until the outbox is empty)
    await waitFor(async () => {
      await rig.loop.syncNow();
      expect(fields(rig, "request", id).status).toBe("accepted");
      expect(fields(rig, "downtime_event", stop).work_order_id ?? null).not.toBeNull();
    }, SLOW);
    const [wo] = workOrdersOf(rig);
    expect(workOrdersOf(rig)).toHaveLength(1);
    expect(wo?.fields).toMatchObject({
      title: "Belt squeaks",
      description: "Belt squeaks at start-up",
      asset_id: press,
      site_id: SITE_1,
      type: "corrective",
      status: "open",
      priority: "high",
      source_request_id: id,
    });
    expect(wo?.fields.quick_fix ?? false).toBe(false);
    expect(fields(rig, "request", id)).toMatchObject({
      status: "accepted",
      work_order_id: wo?.entity_id,
      triaged_by: rig.person.actor_id,
    });
    expect(fields(rig, "downtime_event", stop)).toMatchObject({ work_order_id: wo?.entity_id });
    // everything of the batch was accepted
    expect(rig.authority.log.every((e) => e.receipt.result.status === "accepted")).toBe(true);
  });

  it("a floor-only remark's work order holds the machine, the generic title and the person's own words — never the remark's", async () => {
    const rig = await createRig(1914, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press, {
      floor_only: true,
      title: "Guard is loose",
      description: "Guard is loose, careful with the left side",
    });
    renderAt(rig, `/work-orders/new?remark=${id}`);
    const form = await screen.findByRole("form", { name: "Work order" }, SLOW);
    fireEvent.change(within(form).getByLabelText("Title"), {
      target: { value: "Re-fit the guard" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    await waitFor(async () => {
      await rig.loop.syncNow();
      expect(fields(rig, "request", id).status).toBe("accepted");
    }, SLOW);
    const [wo] = workOrdersOf(rig);
    expect(wo?.fields).toMatchObject({
      title: "Re-fit the guard",
      source_request_id: id,
      asset_id: press,
    });
    expect(JSON.stringify(wo?.fields)).not.toContain("Guard is loose");
    expect(wo?.fields.description ?? null).toBeNull();
    expect(fields(rig, "request", id)).toMatchObject({
      status: "accepted",
      work_order_id: wo?.entity_id,
    });
  });
});
