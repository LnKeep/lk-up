// Contracts §57 item 1: what one checklist answer costs on a replica of the demo plant's size. The
// demo plan (seed 408) is pushed through the rig's authority and pulled into a technician's
// replica (2 113 records), and once more with the replica padded past 12 000 records; the work
// order page is rendered on a PM work order with a checklist; one Pass is clicked. Counted from
// the click until the answer is confirmed (the outbox empty after the round): the versions the
// provider renders, `view()` calls and the views actually built, whole-replica clones, the time
// spent in each, and the time until the answer is rendered. Printed as `[write-cost §57] …`.
// Before §57 every hook instance of the page (65 of them) cloned the whole replica on every
// version: 130 clones per answer, 6.5 s of the 6.7 s at 12 779 records. Pinned since: no clone,
// a handful of views built per answer, the answer on screen well within a second.

import { type AppendRow, ClientNode, type EntityState, EntityStore, testkit } from "@lkup/sync";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedDemoPlantInRig } from "../__tests__/demo-plant.ts";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "../__tests__/sync-rig.tsx";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { type SyncContextValue, useSync } from "./context.tsx";

const { pushAccepted } = testkit;

/** 10:00 in Los Angeles on 2026-09-27, as the golden reports seed the demo plant. */
const NOW = Date.UTC(2026, 8, 27, 17, 0, 0);

const CHECKLIST = {
  version: 1,
  items: [
    { id: "i1", label: "Sealing faces clean", kind: "pass_fail" },
    { id: "i2", label: "Cables undamaged", kind: "pass_fail" },
    { id: "i3", label: "Guard in place", kind: "pass_fail" },
    { id: "i4", label: "Peel test passed", kind: "pass_fail" },
    { id: "i5", label: "No heater alarm", kind: "pass_fail" },
  ],
};

interface Probe {
  sync: SyncContextValue | null;
  versions: number[];
}

/** Records the provider's value and every version it renders with. */
function VersionProbe({ probe }: { probe: Probe }) {
  const sync = useSync();
  probe.sync = sync;
  if (probe.versions[probe.versions.length - 1] !== sync.version) probe.versions.push(sync.version);
  return null;
}

interface Tally {
  calls: number;
  ms: number;
  max: number;
  /** Distinct objects returned: for `view()`, the views actually built. */
  results: Set<unknown>;
}

function tally(): Tally {
  return { calls: 0, ms: 0, max: 0, results: new Set() };
}

/** Wraps a prototype method so every call is counted and timed into `t`. */
function instrument<T extends object>(proto: T, name: keyof T & string, t: Tally) {
  const original = proto[name] as unknown as (...args: unknown[]) => unknown;
  return vi.spyOn(proto, name as never).mockImplementation(function (
    this: unknown,
    ...args: unknown[]
  ) {
    const t0 = performance.now();
    try {
      const result = original.apply(this, args);
      t.results.add(result);
      return result;
    } finally {
      const ms = performance.now() - t0;
      t.calls += 1;
      t.ms += ms;
      t.max = Math.max(t.max, ms);
    }
  } as never);
}

function fmt(t: Tally): string {
  return `${t.calls} calls (${t.results.size} distinct), ${t.ms.toFixed(0)} ms (max ${t.max.toFixed(1)} ms)`;
}

async function seedPmWorkOrder(rig: Rig): Promise<string> {
  const { system } = rig.stand;
  const pm = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("pm_schedule", pm, "create", {
      site_id: SITE_1,
      title: "Sealer heaters check",
      interval_count: 1,
      interval_unit: "week",
      start_at: NOW,
      checklist: CHECKLIST,
    }),
  ]);
  return seedWorkOrder(rig, {
    type: "preventive",
    title: "Sealer heaters check",
    assignee_id: rig.person.actor_id,
    source_pm_id: pm,
    checklist_snapshot: CHECKLIST,
    due_at: NOW,
  });
}

function item(id: string): HTMLElement {
  const found = screen
    .getAllByTestId("wo-checklist-item")
    .find((li) => li.getAttribute("data-item") === id);
  if (!found) throw new Error(`item ${id} not shown`);
  return found;
}

describe("the cost of a local write on the demo plant's replica (contracts §57)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearSessionToken();
  });

  it("one checklist answer: bumps, views, clones and the time until it shows", {
    timeout: 240_000,
  }, async () => {
    await measure(false);
  });

  it("the same on a replica padded to more than 12 000 states", { timeout: 240_000 }, async () => {
    await measure(true);
  });
});

/** Entities that grow with the plant's history: copied to pad the replica. */
const HISTORY = new Set([
  "work_order",
  "wo_status_transition",
  "checklist_result",
  "comment",
  "labor_entry",
  "additional_cost",
  "attachment_link",
  "downtime_event",
  "custom_field_value",
  "meter_reading",
  "inventory_movement",
]);
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Seven more copies of the demo's history, each with its own ids (the last two characters of the
 * ULID name the copy) and its references to copied records moved to the same copy: what a plant
 * with a few more years of history holds. Written into the device database only (the authority
 * never sees them), so the page loads them with the replica.
 */
function padding(states: EntityState[], copies: number): EntityState[] {
  const history = states.filter((s) => HISTORY.has(s.entity));
  const ids = new Set(history.map((s) => s.entity_id));
  const out: EntityState[] = [];
  for (let k = 1; k <= copies; k += 1) {
    const idOf = (id: string) => `${id.slice(0, 24)}${B32[k]}${B32[(k * 7) % 32]}`;
    const remap = (v: unknown): unknown => (typeof v === "string" && ids.has(v) ? idOf(v) : v);
    for (const s of history) {
      const copy = structuredClone(s);
      copy.entity_id = idOf(s.entity_id);
      for (const [f, v] of Object.entries(copy.fields)) copy.fields[f] = remap(v);
      if (copy.cls === "row" && copy.retracted_by) copy.retracted_by = idOf(copy.retracted_by);
      out.push(copy);
    }
  }
  return out;
}

async function measure(pad: boolean): Promise<void> {
  const rig = await createRig(5700, { role: "technician", systemWrites: true });
  await seedDemoPlantInRig(rig, { now: NOW });
  const wo = await seedPmWorkOrder(rig);
  if (pad) {
    const extra = padding(rig.node.view().states(), 7);
    await rig.db.write(extra.map((state) => ({ t: "state" as const, state })));
  }
  const states = (await rig.db.states()).length;

  const probe: Probe = { sync: null, versions: [] };
  render(
    <rig.App path={`/work-orders/${wo}`}>
      <VersionProbe probe={probe} />
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
  await screen.findByRole(
    "heading",
    { level: 1, name: "Sealer heaters check" },
    { timeout: 60_000 },
  );
  await waitFor(() => expect(item("i1")).toBeTruthy());
  // Let the provider's first round settle before counting.
  await act(async () => {
    await probe.sync?.syncNow();
  });

  const views = tally();
  const clones = tally();
  instrument(ClientNode.prototype, "view", views);
  instrument(EntityStore.prototype, "clone", clones);
  const bumpsBefore = probe.versions.length;

  const t0 = performance.now();
  fireEvent.click(within(item("i1")).getByRole("button", { name: "Pass" }));
  await waitFor(() => expect(item("i1").getAttribute("data-answer")).toBe("pass"), {
    timeout: 60_000,
    interval: 5,
  });
  const shownMs = performance.now() - t0;
  const shown = {
    views: { ...views, results: new Set(views.results) },
    clones: { ...clones, results: new Set(clones.results) },
  };
  await waitFor(
    () => {
      expect(probe.sync?.node?.pendingOps().length).toBe(0);
      const rows = [...rig.authority.store.scan("checklist_result")] as AppendRow[];
      expect(rows.some((r) => r.fields.work_order_id === wo)).toBe(true);
    },
    { timeout: 60_000, interval: 5 },
  );
  // The last bump of the round renders after the outbox empties.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  const doneMs = performance.now() - t0;
  const bumps = probe.versions.length - bumpsBefore;

  console.log(
    `[write-cost §57] replica ${states} states; answer shown in ${shownMs.toFixed(0)} ms ` +
      `(views ${fmt(shown.views)}; clones ${fmt(shown.clones)}); ` +
      `round done in ${doneMs.toFixed(0)} ms: ${bumps} rendered versions, views ${fmt(views)}, ` +
      `clones ${fmt(clones)}`,
  );
  expect(states).toBeGreaterThan(pad ? 12_000 : 2_000);
  expect(bumps).toBeGreaterThan(0);
  // §57: the view is never a clone, one is built per change (the write, the confirmation) and
  // shared by every hook; the bounds leave room for a loaded Mac (measured: 0 ms in views,
  // the answer shown in ~30 ms on 12 779 records).
  expect(clones.calls).toBe(0);
  expect(views.results.size).toBeLessThanOrEqual(6);
  expect(views.ms).toBeLessThan(100);
  expect(shownMs).toBeLessThan(2_000);
}
