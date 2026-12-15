// The mechanic's **Fixed** on a remark in the app (contracts §166.3, §166.5, §166.6): the button by
// role beside Seen, the sheet (minutes 5 / 15 / 30 / 60 and Other, the optional line and voice note,
// «Machine is running again» only with an ongoing stop, the floor-only hint), the batch it writes in
// the order the authority needs — online and queued offline with the take on both records — the
// writer's «Fixed by Tom · 14:40 — belt tightened», the landing row that leaves with «Fixed — work
// order saved», the Remarks list, and the work order page: the Quick fix tag, «From remark REQ-12»
// for who reads the remark, «From a floor remark» (no link, no words) for a manager or a viewer. The
// in-process authority is the real matrix; the recorder and the microphone are faked as in
// `Remarks.test.tsx`.

import {
  type AppendRow,
  type EditableState,
  type EntityState,
  quickFixIds,
  quickFixWrites,
  testkit,
} from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { fixedRowOf, liveFixedRows, mayFix, remarkAnswer } from "../lib/remarks.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { RequestsPage } from "../pages/RequestsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 30_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/requests" element={<RequestsPage />} />
        <Route path="/requests/:id" element={<RequestDetailPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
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
    seed: 91_000 + writerNo++,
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

/** An ongoing stop of the machine, started by the server. */
const seedStop = (rig: Rig, assetId: string) =>
  seed(rig, "downtime_event", {
    site_id: SITE_1,
    asset_id: assetId,
    started_at: rig.clock.now() - 3_600_000,
    reported_by: null,
  });

const fields = (rig: Rig, entity: string, id: string): Record<string, unknown> => {
  const s = rig.authority.store.get(entity, id);
  return (s?.fields as Record<string, unknown> | undefined) ?? {};
};
const rowsOf = (rig: Rig, entity: string) =>
  [...rig.authority.store.scan(entity)].flatMap((s) => (s.cls === "row" ? [s] : []));
const workOrdersOf = (rig: Rig) =>
  [...rig.authority.store.scan("work_order")].flatMap((s) => (s.cls === "editable" ? [s] : []));
const myName = (rig: Rig): string => String(fields(rig, "person", rig.person.actor_id).name);

/** A quick fix made by the stand's system admin on `remark` (the batch the sheet writes), synced. */
async function quickFixBy(
  rig: Rig,
  assetId: string,
  remark: { id: string; floorOnly: boolean; title?: string; description?: string | null },
): Promise<string> {
  const { system } = rig.stand;
  const now = rig.clock.now();
  const writes = quickFixWrites({
    ids: await quickFixIds(system.newId(), now),
    siteId: SITE_1,
    assetId,
    personId: system.actor.actor_id,
    byName: "Rosa",
    now,
    workedOn: now - (now % 86_400_000),
    rateAt: null,
    minutes: 30,
    text: "belt tightened",
    takeSha: null,
    remark: remark.floorOnly
      ? { id: remark.id, floorOnly: true }
      : {
          id: remark.id,
          floorOnly: false,
          title: remark.title ?? "",
          description: remark.description ?? null,
        },
    words: {
      quickFix: "Quick fix",
      quickFixOn: "Quick fix on Press 4",
      voiceNote: "Voice note",
      fixed: "Fixed",
    },
    stops: [],
  });
  const ops = [];
  for (const w of writes) {
    ops.push(await system.op(w.entity, w.entity_id ?? system.newId(), w.kind, w.payload));
  }
  await pushAccepted(rig.authority, system, ops);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return writes[0]?.entity_id as string;
}

class FakeRecorder {
  static isTypeSupported(mime: string): boolean {
    return mime === "audio/mp4";
  }
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(_stream: unknown, options?: { mimeType?: string }) {
    this.mimeType = options?.mimeType ? `${options.mimeType};codecs=mp4a.40.2` : "audio/webm";
  }
  start(): void {
    this.state = "recording";
  }
  stop(): void {
    this.state = "inactive";
    this.ondataavailable?.({
      data: new Blob([new Uint8Array(2000).fill(7)], { type: this.mimeType }),
    });
    this.onstop?.();
  }
}

function stubRecorder(): void {
  const track = { stop: vi.fn(), addEventListener: vi.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia: vi.fn(async () => stream) },
    configurable: true,
  });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  let n = 0;
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => `blob:fake/${++n}`),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearSessionToken();
  Reflect.deleteProperty(navigator, "mediaDevices");
  Reflect.deleteProperty(URL, "createObjectURL");
  Reflect.deleteProperty(URL, "revokeObjectURL");
});

// ----- reading the answer (contracts §166.6) -----

/** A comment row as the replica holds it. */
function row(id: string, by: string, at: number, extra: Record<string, unknown> = {}): AppendRow {
  return {
    cls: "row",
    entity: "comment",
    entity_id: id,
    op_id: `op-${id}`,
    hlc: String(at),
    actor_id: by,
    fields: {
      entity: "request",
      entity_id: "REMARK",
      body: "belt tightened",
      kind: "fixed",
      by,
      at,
      ...extra,
    },
    retracted_by: null,
  };
}

describe("reading the answer: «Fixed by Tom · 14:40 — belt tightened» (contracts §166.6)", () => {
  const names = new Map([["tom", "Tom"]]);

  it("an accepted remark with a fixed row reads the mechanic's line and points at the work order", () => {
    const rows: EntityState[] = [row("c1", "tom", 5000)];
    expect(remarkAnswer("REMARK", "accepted", rows, names, { workOrderId: "WO1" })).toEqual({
      kind: "fixed",
      name: "Tom",
      at: 5000,
      text: "belt tightened",
      workOrderId: "WO1",
    });
    // the name falls back to the row's snapshot
    const stranger: EntityState[] = [row("c2", "zed", 6000, { by_name: "Zed" })];
    expect(remarkAnswer("REMARK", "accepted", stranger, names)?.name).toBe("Zed");
  });

  it("two mechanics fixing one remark: the line names the one the remark points at, else the earliest", () => {
    const rows: EntityState[] = [
      row("c2", "mia", 7000, { by_name: "Mia" }),
      row("c1", "tom", 5000),
    ];
    expect(liveFixedRows(rows, "REMARK").map((r) => r.entity_id)).toEqual(["c1", "c2"]);
    expect(fixedRowOf(rows, "REMARK", "mia")?.entity_id).toBe("c2");
    expect(fixedRowOf(rows, "REMARK", null)?.entity_id).toBe("c1");
    expect(remarkAnswer("REMARK", "accepted", rows, names, { triagedBy: "mia" })?.name).toBe("Mia");
  });

  it("nothing for an accepted remark without one (an older build's Accept), another remark, a retracted row or a new remark", () => {
    expect(remarkAnswer("REMARK", "accepted", [], names)).toBeNull();
    expect(remarkAnswer("OTHER", "accepted", [row("c1", "tom", 1)], names)).toBeNull();
    const retracted = { ...row("c1", "tom", 1), retracted_by: "c9" } as EntityState;
    expect(remarkAnswer("REMARK", "accepted", [retracted], names)).toBeNull();
    // a fixed row on a remark that is still new (the second mechanic's refused update) reads as Seen or nothing
    expect(remarkAnswer("REMARK", "new", [row("c1", "tom", 1)], names)).toBeNull();
    expect(remarkAnswer("REMARK", "rejected", [row("c1", "tom", 1)], names)).toBeNull();
  });
});

describe("mayFix: who may answer with Fixed (contracts §166.1)", () => {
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
      reporter_id: "olga",
      ...extra,
    },
    _clocks: {},
  });
  const person = (
    role: "operator" | "technician" | "manager" | "admin" | "viewer",
    id: string = role,
  ) => ({
    person_id: id,
    role,
    site_ids: [SITE_1],
  });

  it("a technician, a manager and an administrator of the site; never an operator, a viewer, the writer", () => {
    for (const [role, ok] of [
      ["operator", false],
      ["viewer", false],
      ["technician", true],
      ["manager", true],
      ["admin", true],
    ] as const) {
      expect(mayFix(person(role), role, remark(), true), role).toBe(ok);
    }
    expect(mayFix(person("technician", "olga"), "olga", remark(), true)).toBe(false);
  });

  it("not on a remark that is answered, a machine that is gone or a missing machine; a manager not on a floor-only one", () => {
    const tech = person("technician");
    expect(mayFix(tech, "technician", remark({ status: "accepted" }), true)).toBe(false);
    expect(mayFix(tech, "technician", remark(), false)).toBe(false);
    expect(mayFix(tech, "technician", remark({ asset_id: null }), true)).toBe(false);
    expect(mayFix(null, "technician", remark(), true)).toBe(false);
    expect(mayFix(tech, null, remark(), true)).toBe(false);
    expect(mayFix(tech, "technician", remark({ floor_only: true }), true)).toBe(true);
    expect(mayFix(person("manager"), "manager", remark({ floor_only: true }), true)).toBe(false);
    expect(mayFix(person("admin"), "admin", remark({ floor_only: true }), true)).toBe(true);
    // a request in the old sense is no remark
    expect(mayFix(tech, "technician", remark({ kind: "request" }), true)).toBe(false);
  });

  it("a custom role without «Create work orders» or without triage may not", () => {
    const base = { ...person("technician"), site_switches: {} as Record<string, string[]> };
    const noCreate = { ...base, site_switches: { [SITE_1]: ["create_work_orders"] } };
    const noTriage = { ...base, site_switches: { [SITE_1]: ["triage_requests"] } };
    expect(mayFix(base as never, "technician", remark(), true)).toBe(true);
    expect(mayFix(noCreate as never, "technician", remark(), true)).toBe(false);
    expect(mayFix(noTriage as never, "technician", remark(), true)).toBe(false);
  });
});

// ----- the button by role, the sheet, the batch -----

describe("Fixed… on the remark's page", { timeout: SLOW_MS }, () => {
  it("the buttons by role: a mechanic and a manager have Seen and Fixed…; a viewer and an operator have neither", async () => {
    for (const [seedNo, role, has] of [
      [1800, "technician", true],
      [1801, "manager", true],
      [1802, "viewer", false],
      [1803, "operator", false],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const press = await asset(rig);
      const id = await olgasRemark(rig, press);
      const view = renderAt(rig, `/requests/${id}`);
      const page = await screen.findByTestId("request", {}, SLOW);
      if (has) {
        const buttons = within(within(page).getByTestId("req-actions")).getAllByRole("button");
        // a manager also has Edit; the order is Seen, then Fixed…
        expect(
          buttons.slice(0, 2).map((b) => b.textContent),
          role,
        ).toEqual(["Seen", "Fixed…"]);
      } else {
        expect(within(page).queryByRole("button", { name: "Fixed…" }), role).toBeNull();
      }
      view.unmount();
    }
  });

  it("not on the writer's own remark, not once it is answered", async () => {
    const rig = await createRig(1804, "technician");
    const press = await asset(rig);
    const { entity_id: own } = await rig.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: SITE_1,
        asset_id: press,
        kind: "remark",
        floor_only: false,
        title: "Mine",
        status: "new",
        reporter_id: rig.person.actor_id,
      },
    });
    await rig.loop.syncNow();
    const done = await olgasRemark(rig, press);
    await pushAccepted(rig.authority, rig.stand.system, [
      await rig.stand.system.op("request", done, "update", {
        status: "rejected",
        reject_reason: "ok",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    for (const id of [own, done]) {
      const view = renderAt(rig, `/requests/${id}`);
      const page = await screen.findByTestId("request", {}, SLOW);
      expect(within(page).queryByRole("button", { name: "Fixed…" }), id).toBeNull();
      view.unmount();
    }
  });

  it("technician: Confirm needs a time; 15 min and a line write the work order, the labour, the remark's fate and the writer's line; the page reads it", async () => {
    const rig = await createRig(1805, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press);
    renderAt(rig, `/requests/${id}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    fireEvent.click(within(page).getByRole("button", { name: "Fixed…" }));
    const sheet = await screen.findByTestId("remark-fixed-sheet");
    // no stop, no switch; the remark is not floor-only, no hint
    expect(within(sheet).queryByTestId("remark-fixed-running")).toBeNull();
    expect(within(sheet).queryByTestId("remark-fixed-hint")).toBeNull();
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    expect((await within(sheet).findByRole("alert")).textContent).toMatch(/how long it took/);
    expect(workOrdersOf(rig)).toHaveLength(0);
    fireEvent.click(within(sheet).getByTestId("remark-fixed-min-15"));
    expect(within(sheet).getByTestId("remark-fixed-min-15").getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.change(within(sheet).getByTestId("remark-fixed-text"), {
      target: { value: "belt tightened" },
    });
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    await waitFor(() => expect(workOrdersOf(rig)).toHaveLength(1), SLOW);
    const wo = workOrdersOf(rig)[0];
    const woId = wo?.entity_id as string;
    await waitFor(() => expect(fields(rig, "request", id).status).toBe("accepted"), SLOW);
    expect(wo?.fields).toMatchObject({
      status: "done",
      quick_fix: true,
      type: "corrective",
      title: "Quick fix: Belt squeaks",
      description: "Belt squeaks at start-up",
      action: "belt tightened",
      assignee_id: rig.person.actor_id,
      closed_by: rig.person.actor_id,
      source_request_id: id,
    });
    expect(String(wo?.fields.number)).toMatch(/^WO-/);
    // one labour entry of 15 minutes, the transition open → done
    const labour = rowsOf(rig, "labor_entry");
    expect(labour).toHaveLength(1);
    expect(labour[0]?.fields).toMatchObject({
      work_order_id: woId,
      person_id: rig.person.actor_id,
      minutes: 15,
    });
    expect(rowsOf(rig, "wo_status_transition")[0]?.fields).toMatchObject({
      work_order_id: woId,
      from_status: "open",
      to_status: "done",
    });
    expect(fields(rig, "request", id)).toMatchObject({
      status: "accepted",
      work_order_id: woId,
      triaged_by: rig.person.actor_id,
    });
    const fixed = rowsOf(rig, "comment").filter((c) => c.fields.kind === "fixed");
    expect(fixed).toHaveLength(1);
    expect(fixed[0]?.fields).toMatchObject({
      entity_id: id,
      body: "belt tightened",
      by_name: myName(rig),
    });
    // the page now reads the answer with a link to the work order, and the bar is gone
    const line = await screen.findByTestId("remark-answer-line", {}, SLOW);
    await waitFor(() => {
      expect(line.textContent).toMatch(
        new RegExp(`^Fixed by ${myName(rig)} · .+ — belt tightened · WO-\\d+$`),
      );
    }, SLOW);
    expect(within(line).getByRole("link").getAttribute("href")).toBe(`/work-orders/${woId}`);
    expect(screen.queryByTestId("req-actions")).toBeNull();
    expect(screen.getByTestId("req-history").textContent).toContain("Fixed: belt tightened");
  });

  it("«Other» takes any number of minutes from 1 to a day", async () => {
    const rig = await createRig(1806, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press);
    renderAt(rig, `/requests/${id}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    fireEvent.click(within(page).getByRole("button", { name: "Fixed…" }));
    const sheet = await screen.findByTestId("remark-fixed-sheet");
    fireEvent.click(within(sheet).getByTestId("remark-fixed-min-other"));
    const other = within(sheet).getByTestId("remark-fixed-other");
    for (const bad of ["", "0", "1441", "abc", "2.5"]) {
      fireEvent.change(other, { target: { value: bad } });
      fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
      expect(await within(sheet).findByRole("alert"), bad).toBeTruthy();
    }
    expect(workOrdersOf(rig)).toHaveLength(0);
    fireEvent.change(other, { target: { value: "45" } });
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    await waitFor(() => expect(rowsOf(rig, "labor_entry")).toHaveLength(1), SLOW);
    expect(rowsOf(rig, "labor_entry")[0]?.fields.minutes).toBe(45);
    // no line, no voice: the comment says «Fixed» and the work order has no action
    const fixed = rowsOf(rig, "comment").filter((c) => c.fields.kind === "fixed");
    expect(fixed[0]?.fields.body).toBe("Fixed");
    expect(workOrdersOf(rig)[0]?.fields.action ?? null).toBeNull();
    // the bare word adds nothing after the name
    const line = await screen.findByTestId("remark-answer-line", {}, SLOW);
    await waitFor(() => expect(line.textContent).toMatch(/^Fixed by .+ · [^—]+$/), SLOW);
  });

  it("«Machine is running again» shows only with an ongoing stop, on by default: it ends the stop and names the work order; off leaves it", async () => {
    const rig = await createRig(1807, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press);
    const stop = await seedStop(rig, press);
    const second = await olgasRemark(rig, press);
    const view = renderAt(rig, `/requests/${id}`);
    let page = await screen.findByTestId("request", {}, SLOW);
    fireEvent.click(within(page).getByRole("button", { name: "Fixed…" }));
    let sheet = await screen.findByTestId("remark-fixed-sheet");
    const box = within(within(sheet).getByTestId("remark-fixed-running")).getByRole(
      "checkbox",
    ) as HTMLInputElement;
    expect(box.checked).toBe(true);
    // off: the stop stays
    fireEvent.click(box);
    fireEvent.click(within(sheet).getByTestId("remark-fixed-min-5"));
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    await waitFor(() => expect(fields(rig, "request", id).status).toBe("accepted"), SLOW);
    expect(fields(rig, "downtime_event", stop).ended_at ?? null).toBeNull();
    view.unmount();
    // on (the default): the stop ends and names the new work order
    renderAt(rig, `/requests/${second}`);
    page = await screen.findByTestId("request", {}, SLOW);
    fireEvent.click(within(page).getByRole("button", { name: "Fixed…" }));
    sheet = await screen.findByTestId("remark-fixed-sheet");
    fireEvent.click(within(sheet).getByTestId("remark-fixed-min-5"));
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    await waitFor(() => expect(fields(rig, "request", second).status).toBe("accepted"), SLOW);
    const woId = fields(rig, "request", second).work_order_id;
    expect(fields(rig, "downtime_event", stop).ended_at).toBeTypeOf("number");
    expect(fields(rig, "downtime_event", stop).work_order_id).toBe(woId);
  });

  it("offline with a voice note: the batch queues in the order the authority needs, the take is one blob on the work order and on the remark, and it all lands on reconnect", async () => {
    stubRecorder();
    const rig = await createRig(1808, "technician");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press);
    const view = renderAt(rig, `/requests/${id}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    rig.flags.offline = true;
    fireEvent.click(within(page).getByRole("button", { name: "Fixed…" }));
    const sheet = await screen.findByTestId("remark-fixed-sheet");
    fireEvent.click(await within(sheet).findByTestId("voice-record"));
    await within(sheet).findByTestId("voice-live");
    fireEvent.click(within(sheet).getByTestId("voice-stop"));
    fireEvent.click(await within(sheet).findByRole("button", { name: "Save voice note" }));
    expect(await within(sheet).findByTestId("remark-fixed-take")).toBeTruthy();
    // the take is held in the sheet: nothing is queued until Confirm
    expect(await rig.appPending()).toEqual([]);
    fireEvent.click(within(sheet).getByTestId("remark-fixed-min-30"));
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    await waitFor(async () => expect((await rig.appPending()).length).toBe(7), SLOW);
    const pending = await rig.appPending();
    expect(pending.map((o) => `${o.entity}.${o.kind}`)).toEqual([
      "work_order.create",
      "wo_status_transition.append",
      "labor_entry.append",
      "attachment_link.append",
      "request.update",
      "comment.append",
      "attachment_link.append",
    ]);
    // the take on the remark comes after the answer it belongs to (review of I.2b)
    const [create, , , onWo, , comment, onRemark] = pending;
    expect(create?.payload).toMatchObject({ status: "done", quick_fix: true });
    expect(onWo?.payload).toMatchObject({ entity: "work_order", kind: "audio" });
    expect(onRemark?.payload).toMatchObject({ entity: "request", entity_id: id, kind: "audio" });
    expect(onWo?.payload.blob_sha).toBe(onRemark?.payload.blob_sha);
    expect(comment?.payload).toMatchObject({ kind: "fixed", body: "Voice note" });
    expect(await rig.db.pendingBlobs()).toHaveLength(1);
    // offline the number reads «Number pending» and the remark already reads fixed (the replica)
    const line = await screen.findByTestId("remark-answer-line", {}, SLOW);
    expect(line.textContent).toMatch(/Voice note · Number pending$/);
    // the phone is back: the app's own loop sends what it kept
    rig.flags.offline = false;
    rig.clock.advance(1000);
    globalThis.dispatchEvent(new Event("online"));
    await waitFor(() => expect(fields(rig, "request", id).status).toBe("accepted"), SLOW);
    view.unmount();
    expect(workOrdersOf(rig)).toHaveLength(1);
    expect(rowsOf(rig, "attachment_link").filter((a) => a.fields.kind === "audio")).toHaveLength(2);
  });

  it("a floor-only remark: the hint says only your words go in; the work order is «Quick fix on <machine>» with none of the remark", async () => {
    const rig = await createRig(1809, "technician");
    const press = await asset(rig, "Press 4");
    const id = await olgasRemark(rig, press, {
      floor_only: true,
      title: "Guard is loose",
      description: "Guard is loose near the filler",
    });
    renderAt(rig, `/requests/${id}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    fireEvent.click(within(page).getByRole("button", { name: "Fixed…" }));
    const sheet = await screen.findByTestId("remark-fixed-sheet");
    expect(within(sheet).getByTestId("remark-fixed-hint").textContent).toBe(
      "Managers read this work order: only what you write or say here goes into it.",
    );
    fireEvent.click(within(sheet).getByTestId("remark-fixed-min-60"));
    fireEvent.change(within(sheet).getByTestId("remark-fixed-text"), {
      target: { value: "tightened the bolts" },
    });
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    await waitFor(() => expect(workOrdersOf(rig)).toHaveLength(1), SLOW);
    const wo = workOrdersOf(rig)[0];
    expect(wo?.fields.title).toBe("Quick fix on Press 4");
    expect(wo?.fields.description ?? null).toBeNull();
    expect(wo?.fields.action).toBe("tightened the bolts");
    expect(JSON.stringify(wo?.fields)).not.toMatch(/Guard|filler/);
    expect(wo?.fields.source_request_id).toBe(id);
  });
});

describe("Fixed… on the scan landing and in the Remarks list", { timeout: SLOW_MS }, () => {
  it("technician: the row has Fixed…; after Confirm the row leaves and «Fixed — work order saved» links the work order", async () => {
    const rig = await createRig(1810, "technician");
    const press = await asset(rig);
    await olgasRemark(rig, press, { title: "Belt squeaks" });
    const keep = await olgasRemark(rig, press, { title: "Chain noise" });
    renderAt(rig, `/assets/${press}?from=scan`);
    const list = await screen.findByTestId("landing-remarks", {}, SLOW);
    const rows = within(list).getAllByTestId("landing-remark-row");
    expect(rows).toHaveLength(2);
    const belt = rows.find((r) => r.textContent?.includes("Belt squeaks")) as HTMLElement;
    fireEvent.click(within(belt).getByTestId("landing-remark-fixed"));
    const sheet = await screen.findByTestId("remark-fixed-sheet");
    fireEvent.click(within(sheet).getByTestId("remark-fixed-min-15"));
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    const saved = await screen.findByTestId("landing-remark-fixed-saved", {}, SLOW);
    expect(saved.textContent).toBe("Fixed — work order saved");
    await waitFor(() => expect(workOrdersOf(rig)).toHaveLength(1), SLOW);
    const woId = workOrdersOf(rig)[0]?.entity_id;
    expect(within(saved).getByRole("link").getAttribute("href")).toBe(`/work-orders/${woId}`);
    // the fixed row left the list; the other one is still there with its buttons
    await waitFor(() => {
      expect(screen.getAllByTestId("landing-remark-row")).toHaveLength(1);
    }, SLOW);
    expect(screen.getByTestId("landing-remarks").textContent).toContain("Chain noise");
    expect(screen.getByTestId("landing-remarks").textContent).not.toContain("Belt squeaks");
    expect(fields(rig, "request", keep).status).toBe("new");
    expect(screen.queryByTestId("remark-fixed-sheet")).toBeNull();
  });

  it("operator: a colleague's remark has no Fixed…; manager: the Remarks list reads «Fixed by …» beside the status", async () => {
    const operator = await createRig(1811, "operator");
    const press = await asset(operator);
    await olgasRemark(operator, press);
    const view = renderAt(operator, `/assets/${press}?from=scan`);
    const list = await screen.findByTestId("landing-remarks", {}, SLOW);
    expect(within(list).queryByTestId("landing-remark-fixed")).toBeNull();
    view.unmount();

    const rig = await createRig(1812, "manager");
    const machine = await asset(rig);
    const id = await olgasRemark(rig, machine, { title: "Belt squeaks" });
    await quickFixBy(rig, machine, { id, floorOnly: false, title: "Belt squeaks" });
    await olgasRemark(rig, machine, { title: "Not yet" });
    renderAt(rig, "/requests?kind=remark");
    const table = await screen.findByRole("table", { name: "Remarks" }, SLOW);
    const notes = within(table).getAllByTestId("remark-row-answer");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.textContent).toMatch(/^Fixed by .+ · .+ — belt tightened$/);
    expect(notes[0]?.closest("tr")?.textContent).toContain("Belt squeaks");
  });
});

describe("the writer reads the answer", { timeout: SLOW_MS }, () => {
  it("operator: «Fixed by Rosa · … — belt tightened» on their own remark, no link and no work order row", async () => {
    const rig = await createRig(1813, "operator");
    const press = await asset(rig);
    const { entity_id: own } = await rig.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: SITE_1,
        asset_id: press,
        kind: "remark",
        floor_only: false,
        title: "Belt squeaks",
        status: "new",
        reporter_id: rig.person.actor_id,
      },
    });
    await rig.loop.syncNow();
    const woId = await quickFixBy(rig, press, { id: own, floorOnly: false, title: "Belt squeaks" });
    renderAt(rig, `/requests/${own}`);
    const page = await screen.findByTestId("request", {}, SLOW);
    const line = await screen.findByTestId("remark-answer-line", {}, SLOW);
    await waitFor(
      () => expect(line.textContent).toMatch(/^Fixed by Rosa · .+ — belt tightened$/),
      SLOW,
    );
    expect(within(line).queryByRole("link")).toBeNull();
    // the work order is not on the operator's device (§68.2): no row, no «Created»
    expect(rig.node.node.get("work_order", woId)).toBeUndefined();
    expect(within(page).queryByTestId("req-work-order")).toBeNull();
    expect(within(page).queryByRole("button", { name: "Fixed…" })).toBeNull();
    expect(screen.getByTestId("req-history").textContent).toContain("Fixed: belt tightened");
  });
});

// ----- the work order (contracts §166.5) -----

describe("the quick fix on the work order page", { timeout: SLOW_MS }, () => {
  it("manager, a floor-only remark: the Quick fix tag, «From a floor remark» with no link, none of the remark's words", async () => {
    const rig = await createRig(1814, "manager");
    const press = await asset(rig);
    const floor = await olgasRemark(rig, press, {
      floor_only: true,
      title: "Guard is loose",
      description: "Guard is loose near the filler",
    });
    const woId = await quickFixBy(rig, press, { id: floor, floorOnly: true });
    expect(rig.node.node.get("request", floor)).toBeUndefined();
    renderAt(rig, `/work-orders/${woId}`);
    const page = await screen.findByTestId("work-order", {}, SLOW);
    expect(within(page).getByTestId("wo-quick-fix").textContent).toBe("Quick fix");
    expect(page.textContent).toContain("Quick fix on Press 4");
    const from = within(page).getByTestId("wo-source-request");
    expect(from.textContent).toBe("From a floor remark");
    expect(within(from).queryByRole("link")).toBeNull();
    expect(page.textContent).not.toMatch(/Guard|filler/);
    expect(page.innerHTML).not.toContain(`/requests/${floor}`);
    // the mechanic's own line stays
    expect(page.textContent).toContain("belt tightened");
  });

  it("technician, a floor-only remark: «From remark REQ-…» links the remark they read", async () => {
    const rig = await createRig(1815, "technician");
    const press = await asset(rig);
    const floor = await olgasRemark(rig, press, { floor_only: true, title: "Guard is loose" });
    const woId = await quickFixBy(rig, press, { id: floor, floorOnly: true });
    renderAt(rig, `/work-orders/${woId}`);
    const page = await screen.findByTestId("work-order", {}, SLOW);
    const from = within(page).getByTestId("wo-source-request");
    expect(from.textContent).toMatch(/^From remark REQ-\d+$/);
    expect(within(from).getByRole("link").getAttribute("href")).toBe(`/requests/${floor}`);
    expect(within(page).getByTestId("wo-quick-fix")).toBeTruthy();
  });

  it("manager, a remark everyone reads: «From remark REQ-…» is a link and the title carries the remark's", async () => {
    const rig = await createRig(1816, "manager");
    const press = await asset(rig);
    const id = await olgasRemark(rig, press, { title: "Belt squeaks" });
    const woId = await quickFixBy(rig, press, {
      id,
      floorOnly: false,
      title: "Belt squeaks",
      description: "Belt squeaks at start-up",
    });
    renderAt(rig, `/work-orders/${woId}`);
    const page = await screen.findByTestId("work-order", {}, SLOW);
    expect(page.textContent).toContain("Quick fix: Belt squeaks");
    const from = within(page).getByTestId("wo-source-request");
    expect(from.textContent).toMatch(/^From remark REQ-\d+$/);
    expect(within(from).getByRole("link").getAttribute("href")).toBe(`/requests/${id}`);
  });

  it("viewer: «From a floor remark» for a remark that is not on the device; a plain work order has no tag and no row", async () => {
    const rig = await createRig(1817, "viewer");
    const press = await asset(rig);
    const floor = await olgasRemark(rig, press, { floor_only: true });
    const woId = await quickFixBy(rig, press, { id: floor, floorOnly: true });
    const view = renderAt(rig, `/work-orders/${woId}`);
    const page = await screen.findByTestId("work-order", {}, SLOW);
    expect(within(page).getByTestId("wo-source-request").textContent).toBe("From a floor remark");
    view.unmount();
    const plain = await seed(rig, "work_order", { site_id: SITE_1, title: "Pump", status: "open" });
    renderAt(rig, `/work-orders/${plain}`);
    const other = await screen.findByTestId("work-order", {}, SLOW);
    expect(within(other).queryByTestId("wo-quick-fix")).toBeNull();
    expect(within(other).queryByTestId("wo-source-request")).toBeNull();
  });
});
