// «While it is stopped» (contracts §163) against the in-process authority on the real matrix: an open
// stop on the asset page lists the machine's planned maintenance that falls due in the next 14 days
// for a technician and a manager, never for an operator or a viewer, never without an open stop (a
// stop from the device counts), and nothing at all when nothing is due. **Do it now** writes one work
// order under the generator's id — pressed twice, offline, still one — dated today, with the
// schedule's checklist; the row goes, the made line stays; a schedule that asks for a label scan has
// no button for a technician (the matrix) and one for a manager; a round has none.

import { endOfDayMs } from "@lkup/schema/report-data";
import { testkit, ulidTime } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { pmWindowOrderId } from "../lib/pm-window.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const DAY = 86_400_000;
const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";
const CHECKLIST = {
  version: 1,
  items: [{ id: "i1", label: "Grease the bearings", kind: "pass_fail" }],
};

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/pm/:id" element={<h1>PM schedule page</h1>} />
        <Route path="/work-orders/:id" element={<h1>Work order page</h1>} />
      </Routes>
    </rig.App>,
  );
}

/** Only what the asset page asks of the server: the health probe. */
function fakeServer(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.9.0",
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
}

/** The end of the site day `n` days from today (the rig's site has no zone: UTC). */
function endOfDay(n: number): number {
  return endOfDayMs(new Date(Date.now() + n * DAY).toISOString().slice(0, 10), "UTC") as number;
}

interface Seeded {
  machine: string;
  /** The schedule due in five days. */
  near: string;
  /** The schedule due in forty. */
  far: string;
  stop: string;
}

/**
 * A machine with a stop in progress, a schedule due in five days (its lead time has not begun, so
 * no order exists) and one due in forty, all written by the stand's admin and pulled into the rig.
 */
async function seed(
  rig: Rig,
  opts: {
    near?: Record<string, unknown>;
    stop?: Record<string, unknown> | false;
    extra?: Array<Record<string, unknown>>;
  } = {},
): Promise<Seeded> {
  const { system } = rig.stand;
  const machine = system.newId();
  const near = system.newId();
  const far = system.newId();
  const stop = system.newId();
  const ops = [
    await system.op("asset", machine, "create", {
      site_id: SITE_1,
      name: "Filler",
      code: "F-1",
      kind: "machine",
    }),
    await system.op("pm_schedule", near, "create", {
      site_id: SITE_1,
      asset_id: machine,
      title: "Gearbox oil",
      priority: "high",
      interval_count: 1,
      interval_unit: "month",
      start_at: endOfDay(5),
      lead_days: 3,
      estimate_min: 90,
      checklist: CHECKLIST,
      ...opts.near,
    }),
    await system.op("pm_schedule", far, "create", {
      site_id: SITE_1,
      asset_id: machine,
      title: "Annual overhaul",
      interval_count: 1,
      interval_unit: "year",
      start_at: endOfDay(40),
      lead_days: 3,
    }),
  ];
  for (const extra of opts.extra ?? []) {
    ops.push(
      await system.op("pm_schedule", system.newId(), "create", {
        site_id: SITE_1,
        asset_id: machine,
        interval_count: 1,
        interval_unit: "month",
        start_at: endOfDay(6),
        lead_days: 3,
        ...extra,
      }),
    );
  }
  if (opts.stop !== false) {
    ops.push(
      await system.op("downtime_event", stop, "create", {
        site_id: SITE_1,
        asset_id: machine,
        started_at: Date.now() - 3_600_000,
        reason: "breakdown",
        ...opts.stop,
      }),
    );
  }
  await pushAccepted(rig.authority, system, ops);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return { machine, near, far, stop };
}

/** Back online: the page's own sync loop pushes what it queued. */
function comeOnline(rig: Rig): void {
  rig.flags.offline = false;
  rig.clock.advance(1000);
  globalThis.dispatchEvent(new Event("online"));
}

const orders = (rig: Rig) =>
  [...rig.authority.store.scan("work_order")].filter(
    (s) => s.cls === "editable" && s.fields.deleted_at == null,
  );

const pendingCreates = async (rig: Rig) =>
  (await rig.appPending()).filter((op) => op.entity === "work_order" && op.kind === "create");

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the card per role (contracts §163.1)", { timeout: 30_000 }, () => {
  it.each(["technician", "manager"] as const)(
    "a %s sees what falls due in 14 days under the open stop, soonest first, with Do it now",
    async (role) => {
      const rig = await createRig(role === "technician" ? 1631 : 1632, role);
      fakeServer();
      const { machine, near } = await seed(rig);
      renderAt(rig, `/assets/${machine}`);
      const card = await screen.findByTestId("pm-window", {}, SLOW);
      // inside the Downtime block, under «Down since»
      const block = screen.getByTestId("downtime");
      expect(block.contains(card)).toBe(true);
      expect(
        screen.getByTestId("downtime-lamp").compareDocumentPosition(card) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(within(card).getByRole("heading", { name: "While it is stopped" })).toBeTruthy();
      const items = within(card).getAllByTestId("pm-window-item");
      expect(items).toHaveLength(1);
      expect(items[0]?.getAttribute("data-schedule")).toBe(near);
      expect(items[0]?.getAttribute("data-days")).toBe("5");
      expect(within(items[0] as HTMLElement).getByText("Gearbox oil")).toBeTruthy();
      expect(within(items[0] as HTMLElement).getByTestId("pm-window-when").textContent).toMatch(
        /^Due .* · in 5 days$/,
      );
      expect(within(items[0] as HTMLElement).getByText("About 1:30 h")).toBeTruthy();
      expect(within(items[0] as HTMLElement).getByTestId("pm-window-do").textContent).toBe(
        "Do it now",
      );
      // the one due in forty days is not offered
      expect(within(card).queryByText("Annual overhaul")).toBeNull();
      expect(within(card).queryByTestId("pm-window-more")).toBeNull();
    },
  );

  it.each(["operator", "viewer"] as const)(
    "an %s sees no card on a machine that is down",
    async (role) => {
      const rig = await createRig(role === "operator" ? 1633 : 1634, role);
      fakeServer();
      const { machine } = await seed(rig);
      renderAt(rig, `/assets/${machine}`);
      await screen.findByTestId("downtime", {}, SLOW);
      await waitFor(() =>
        expect(screen.getByTestId("downtime").getAttribute("data-down")).toBe("true"),
      );
      expect(screen.queryByTestId("pm-window")).toBeNull();
    },
  );

  it("no open stop, no card; an ended stop is not open", async () => {
    const rig = await createRig(1635, "technician");
    fakeServer();
    const { machine } = await seed(rig, { stop: { ended_at: Date.now() - 60_000 } });
    renderAt(rig, `/assets/${machine}`);
    await screen.findByTestId("downtime", {}, SLOW);
    expect(screen.getByTestId("downtime").getAttribute("data-down")).toBe("false");
    expect(screen.queryByTestId("pm-window")).toBeNull();
  });

  it("a stop the device recorded counts like a hand-entered one", async () => {
    const rig = await createRig(1636, { role: "technician", systemWrites: true });
    fakeServer();
    const { machine } = await seed(rig, { stop: { source: "device" } });
    renderAt(rig, `/assets/${machine}`);
    expect(await screen.findByTestId("pm-window", {}, SLOW)).toBeTruthy();
    expect(await screen.findByTestId("downtime-source")).toBeTruthy();
  });

  it("nothing due in 14 days: nothing is shown, not even a heading", async () => {
    const rig = await createRig(1637, "technician");
    fakeServer();
    const { machine } = await seed(rig, { near: { start_at: endOfDay(30) } });
    renderAt(rig, `/assets/${machine}`);
    await waitFor(() =>
      expect(screen.getByTestId("downtime").getAttribute("data-down")).toBe("true"),
    );
    expect(screen.queryByTestId("pm-window")).toBeNull();
    expect(screen.queryByText("While it is stopped")).toBeNull();
  });

  it("more than five: the first five, then «+N more» to the machine's PM list", async () => {
    const rig = await createRig(1638, "technician");
    fakeServer();
    const extra = Array.from({ length: 6 }, (_, i) => ({ title: `Extra ${i + 1}` }));
    const { machine } = await seed(rig, { extra });
    renderAt(rig, `/assets/${machine}`);
    const card = await screen.findByTestId("pm-window", {}, SLOW);
    await waitFor(() => expect(within(card).getAllByTestId("pm-window-item")).toHaveLength(5));
    const more = within(card).getByTestId("pm-window-more");
    expect(more.textContent).toBe("+2 more");
    expect(within(more).getByRole("link").getAttribute("href")).toBe(`/pm?asset=${machine}`);
  });
});

describe("Do it now (contracts §163.3, §163.4)", { timeout: 30_000 }, () => {
  it("writes one work order under the generator's id, dated today, with the checklist; pressed twice, offline: still one", async () => {
    const rig = await createRig(1641, "technician");
    fakeServer();
    const { machine, near } = await seed(rig);
    renderAt(rig, `/assets/${machine}`);
    const card = await screen.findByTestId("pm-window", {}, SLOW);
    rig.flags.offline = true;
    const button = within(card).getByTestId("pm-window-do");
    fireEvent.click(button);
    fireEvent.click(button);
    // the row goes, the made line stays with a link; nothing else was written
    await waitFor(() => expect(within(card).queryByTestId("pm-window-do")).toBeNull(), SLOW);
    await waitFor(() => expect(within(card).getByTestId("pm-window-made")).toBeTruthy());
    expect(within(card).getByTestId("pm-window-made").textContent).toContain(
      "Work order made for Gearbox oil.",
    );
    const queued = await pendingCreates(rig);
    expect(queued).toHaveLength(1);
    const due = endOfDay(5);
    const orderId = await pmWindowOrderId(near, due);
    expect(queued[0]?.entity_id).toBe(orderId);
    expect(ulidTime(orderId)).toBe(due);
    expect(within(card).getByTestId("pm-window-made-link").getAttribute("href")).toBe(
      `/work-orders/${orderId}`,
    );
    // back online: the authority holds exactly one order, as the generator would have made it
    comeOnline(rig);
    await waitFor(() => expect(orders(rig)).toHaveLength(1), SLOW);
    const made = orders(rig);
    const fields = made[0]?.cls === "editable" ? made[0].fields : {};
    expect(made[0]?.entity_id).toBe(orderId);
    expect(fields).toMatchObject({
      type: "preventive",
      status: "open",
      site_id: SITE_1,
      asset_id: machine,
      title: "Gearbox oil",
      priority: "high",
      source_pm_id: near,
      estimate_min: 90,
      checklist_snapshot: CHECKLIST,
    });
    // dated today (the end of the day), not at the planned date
    expect(fields.due_at).toBe(endOfDay(0));
    // the schedule itself is untouched (the server's rules move it when the lead time begins)
    const schedule = rig.authority.store.get("pm_schedule", near);
    expect(schedule?.cls === "editable" && schedule.fields.last_work_order_id).toBeFalsy();
  });

  it("a second phone that made the same order first: the press leaves one order and no complaint", async () => {
    const rig = await createRig(1642, "technician");
    fakeServer();
    const { machine, near } = await seed(rig);
    renderAt(rig, `/assets/${machine}`);
    const card = await screen.findByTestId("pm-window", {}, SLOW);
    // offline here; meanwhile the server's generator made this very order
    rig.flags.offline = true;
    fireEvent.click(within(card).getByTestId("pm-window-do"));
    await waitFor(() => expect(within(card).getByTestId("pm-window-made")).toBeTruthy(), SLOW);
    const { system } = rig.stand;
    const orderId = await pmWindowOrderId(near, endOfDay(5));
    await pushAccepted(rig.authority, system, [
      await system.op("work_order", orderId, "create", {
        type: "preventive",
        status: "open",
        site_id: SITE_1,
        title: "Gearbox oil",
        due_at: endOfDay(5),
        source_pm_id: near,
      }),
    ]);
    comeOnline(rig);
    await waitFor(async () => expect(await rig.appPending()).toEqual([]), SLOW);
    // one order, the generator's (dated at the planned date, not today); the press was refused
    // quietly: kept as evidence, born discarded, nothing for Needs attention
    expect(orders(rig)).toHaveLength(1);
    const kept = orders(rig)[0];
    expect(kept?.cls === "editable" && kept.fields.due_at).toBe(endOfDay(5));
    await waitFor(async () =>
      expect(
        (await rig.db.attention()).map((r) => [r.item.op.entity, r.item.reason, r.item.status]),
      ).toEqual([["work_order", "already_exists", "discarded"]]),
    );
  });

  it("a schedule that asks for a label scan: no button for a technician, one for a manager", async () => {
    const asTech = await createRig(1643, "technician");
    fakeServer();
    const a = await seed(asTech, { near: { require_scan: "both" } });
    const first = renderAt(asTech, `/assets/${a.machine}`);
    const card = await screen.findByTestId("pm-window", {}, SLOW);
    const row = within(card).getAllByTestId("pm-window-item")[0] as HTMLElement;
    expect(within(row).queryByTestId("pm-window-do")).toBeNull();
    const open = within(row).getByTestId("pm-window-open");
    expect(open.textContent).toBe("Open schedule");
    expect(open.getAttribute("href")).toBe(`/pm/${a.near}`);
    first.unmount();
    clearSessionToken();

    const asManager = await createRig(1644, "manager");
    const b = await seed(asManager, { near: { require_scan: "both" } });
    renderAt(asManager, `/assets/${b.machine}`);
    const managerCard = await screen.findByTestId("pm-window", {}, SLOW);
    fireEvent.click(within(managerCard).getByTestId("pm-window-do"));
    await waitFor(() => expect(orders(asManager)).toHaveLength(1), SLOW);
    const made = orders(asManager)[0];
    expect(made?.cls === "editable" && made.fields.require_scan).toBe("both");
  });

  it("a round (extra assets) is listed with Open schedule only", async () => {
    const rig = await createRig(1645, "technician");
    fakeServer();
    const { system } = rig.stand;
    const other = system.newId();
    await pushAccepted(rig.authority, system, [
      await system.op("asset", other, "create", {
        site_id: SITE_1,
        name: "Capper",
        kind: "machine",
      }),
    ]);
    const { machine } = await seed(rig, { near: { asset_ids: [other] } });
    renderAt(rig, `/assets/${machine}`);
    const card = await screen.findByTestId("pm-window", {}, SLOW);
    const row = within(card).getAllByTestId("pm-window-item")[0] as HTMLElement;
    expect(within(row).queryByTestId("pm-window-do")).toBeNull();
    expect(within(row).getByTestId("pm-window-open")).toBeTruthy();
  });

  it("a schedule on a sub-assembly shows where it is; the work order lands on that part", async () => {
    const rig = await createRig(1646, "technician");
    fakeServer();
    const { system } = rig.stand;
    const gearbox = system.newId();
    const { machine } = await seed(rig, { near: { start_at: endOfDay(30) } });
    await pushAccepted(rig.authority, system, [
      await system.op("asset", gearbox, "create", {
        site_id: SITE_1,
        name: "Gearbox",
        code: "F-1-G",
        kind: "sub_assembly",
        parent_id: machine,
      }),
      await system.op("pm_schedule", system.newId(), "create", {
        site_id: SITE_1,
        asset_id: gearbox,
        title: "Gear oil",
        interval_count: 1,
        interval_unit: "month",
        start_at: endOfDay(3),
        lead_days: 1,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, `/assets/${machine}`);
    const card = await screen.findByTestId("pm-window", {}, SLOW);
    const row = within(card).getAllByTestId("pm-window-item")[0] as HTMLElement;
    expect(within(row).getByText("Gear oil")).toBeTruthy();
    expect(within(row).getByText("On F-1-G · Gearbox")).toBeTruthy();
    fireEvent.click(within(row).getByTestId("pm-window-do"));
    await waitFor(() => expect(orders(rig)).toHaveLength(1), SLOW);
    const made = orders(rig)[0];
    expect(made?.cls === "editable" && made.fields.asset_id).toBe(gearbox);
  });
});
