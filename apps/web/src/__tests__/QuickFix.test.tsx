// The Quick fix without a remark (contracts §166.8): the tile on a technician's scan landing and the
// button on the machine page (technician and up; never an operator or a viewer), the sheet of
// **Fixed…** with no remark — 15 minutes already picked, nothing else required, the text and the voice
// note optional, «Machine is running again» only with an ongoing stop — and the batch it writes: a
// finished work order marked Quick fix titled «Quick fix on <machine>» (+ «: <line>»), its
// transition, one labour entry, the take on the work order, the stop ended; no request, no comment, no
// remark link. The in-process authority is the real matrix; the recorder is faked as in
// `RemarkFixed.test.tsx`.

import type { Actor } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { mayQuickFix } from "../lib/remarks.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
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

const press = (rig: Rig, name = "Press 4") =>
  seed(rig, "asset", { site_id: SITE_1, name, code: `P-${name.length}` });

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

describe("mayQuickFix: who may record a quick fix with no remark (contracts §166.8)", () => {
  const person = (role: "operator" | "technician" | "manager" | "admin" | "viewer"): Actor => ({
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
      expect(mayQuickFix(person(role), SITE_1, "ASSET"), role).toBe(ok);
    }
  });

  it("not without a person, a site, or a role at that site", () => {
    expect(mayQuickFix(null, SITE_1, "ASSET")).toBe(false);
    expect(mayQuickFix(person("technician"), null, "ASSET")).toBe(false);
    expect(mayQuickFix(person("technician"), "ANOTHER-SITE", "ASSET")).toBe(false);
  });
});

describe("the Quick fix tile on the scan landing", { timeout: SLOW_MS }, () => {
  it("technician: the tile sits beside New work order; operator and viewer have none; the manager's landing has no tiles", async () => {
    const tech = await createRig(1901, "technician");
    const machine = await press(tech);
    const view = renderAt(tech, `/assets/${machine}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    const actions = within(landing).getByTestId("landing-actions");
    const tiles = [...actions.querySelectorAll("[data-testid]")].map((e) =>
      e.getAttribute("data-testid"),
    );
    expect(tiles).toEqual(["landing-new-wo", "landing-quick-fix"]);
    expect(actions.getAttribute("data-count")).toBe("2");
    expect(within(actions).getByTestId("landing-quick-fix").textContent).toBe("Quick fix");
    view.unmount();

    for (const [seedNo, role] of [
      [1902, "operator"],
      [1903, "viewer"],
      [1904, "manager"],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const other = await press(rig);
      const shown = renderAt(rig, `/assets/${other}?from=scan`);
      const section = await screen.findByTestId("scan-landing", {}, SLOW);
      expect(section.getAttribute("data-role"), role).toBe(role);
      expect(within(section).queryByTestId("landing-quick-fix"), role).toBeNull();
      shown.unmount();
    }
  });

  it("the tile opens the sheet with the machine chosen and 15 minutes picked; Confirm at once records a done Quick fix, nothing else asked", async () => {
    const rig = await createRig(1905, "technician");
    const machine = await press(rig, "Press 4");
    renderAt(rig, `/assets/${machine}?from=scan`);
    fireEvent.click(await screen.findByTestId("landing-quick-fix", {}, SLOW));
    const sheet = await screen.findByTestId("remark-fixed-sheet");
    expect(sheet.getAttribute("data-mode")).toBe("quick-fix");
    expect(within(sheet).getByText("Quick fix")).toBeTruthy();
    // 15 is picked, the others are not; no stop: no switch; no remark: no floor-only hint
    expect(within(sheet).getByTestId("remark-fixed-min-15").getAttribute("aria-pressed")).toBe(
      "true",
    );
    for (const other of ["5", "30", "60", "other"]) {
      expect(
        within(sheet).getByTestId(`remark-fixed-min-${other}`).getAttribute("aria-pressed"),
        other,
      ).toBe("false");
    }
    expect(within(sheet).queryByTestId("remark-fixed-running")).toBeNull();
    expect(within(sheet).queryByTestId("remark-fixed-hint")).toBeNull();
    expect(workOrdersOf(rig)).toHaveLength(0);

    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    const saved = await screen.findByTestId("landing-quick-fix-saved", {}, SLOW);
    expect(saved.textContent).toBe("Quick fix — work order saved");
    await waitFor(() => expect(workOrdersOf(rig)).toHaveLength(1), SLOW);
    const wo = workOrdersOf(rig)[0];
    const me = rig.person.actor_id;
    expect(wo?.fields).toMatchObject({
      status: "done",
      type: "corrective",
      quick_fix: true,
      title: "Quick fix on Press 4",
      asset_id: machine,
      assignee_id: me,
      closed_by: me,
    });
    expect(wo?.fields.action ?? null).toBeNull();
    expect(wo?.fields.source_request_id ?? null).toBeNull();
    expect(String(wo?.fields.number)).toMatch(/^WO-/);
    expect(within(saved).getByRole("link").getAttribute("href")).toBe(
      `/work-orders/${wo?.entity_id}`,
    );
    // one labour entry of 15 minutes, the transition open → done; no remark, no comment, no request
    await waitFor(() => expect(rowsOf(rig, "labor_entry")).toHaveLength(1), SLOW);
    expect(rowsOf(rig, "labor_entry")[0]?.fields).toMatchObject({
      work_order_id: wo?.entity_id,
      person_id: me,
      minutes: 15,
    });
    expect(rowsOf(rig, "wo_status_transition")[0]?.fields).toMatchObject({
      from_status: "open",
      to_status: "done",
    });
    expect(rowsOf(rig, "comment")).toHaveLength(0);
    expect([...rig.authority.store.scan("request")]).toHaveLength(0);
    // the sheet is gone, the tile stays for the next one
    expect(screen.queryByTestId("remark-fixed-sheet")).toBeNull();
    expect(screen.getByTestId("landing-quick-fix")).toBeTruthy();
  });

  it("Other minutes and a line: the line follows the machine in the title and is the work order's action; a bad number is refused", async () => {
    const rig = await createRig(1906, "technician");
    const machine = await press(rig, "Press 4");
    renderAt(rig, `/assets/${machine}?from=scan`);
    fireEvent.click(await screen.findByTestId("landing-quick-fix", {}, SLOW));
    const sheet = await screen.findByTestId("remark-fixed-sheet");
    fireEvent.click(within(sheet).getByTestId("remark-fixed-min-other"));
    const other = within(sheet).getByTestId("remark-fixed-other");
    for (const bad of ["", "0", "1441", "abc"]) {
      fireEvent.change(other, { target: { value: bad } });
      fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
      expect(await within(sheet).findByRole("alert"), bad).toBeTruthy();
    }
    expect(workOrdersOf(rig)).toHaveLength(0);
    fireEvent.change(other, { target: { value: "45" } });
    fireEvent.change(within(sheet).getByTestId("remark-fixed-text"), {
      target: { value: "belt tightened" },
    });
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    await waitFor(() => expect(workOrdersOf(rig)).toHaveLength(1), SLOW);
    expect(workOrdersOf(rig)[0]?.fields).toMatchObject({
      title: "Quick fix on Press 4: belt tightened",
      action: "belt tightened",
    });
    await waitFor(() => expect(rowsOf(rig, "labor_entry")).toHaveLength(1), SLOW);
    expect(rowsOf(rig, "labor_entry")[0]?.fields.minutes).toBe(45);
  });

  it("«Machine is running again» shows only with an ongoing stop, on by default: off leaves the stop, on ends it and names the work order", async () => {
    const rig = await createRig(1907, "technician");
    const machine = await press(rig);
    const stop = await seedStop(rig, machine);
    renderAt(rig, `/assets/${machine}?from=scan`);
    // off: the stop stays
    fireEvent.click(await screen.findByTestId("landing-quick-fix", {}, SLOW));
    let sheet = await screen.findByTestId("remark-fixed-sheet");
    const box = within(within(sheet).getByTestId("remark-fixed-running")).getByRole(
      "checkbox",
    ) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    await screen.findByTestId("landing-quick-fix-saved", {}, SLOW);
    await waitFor(() => expect(workOrdersOf(rig)).toHaveLength(1), SLOW);
    expect(fields(rig, "downtime_event", stop).ended_at ?? null).toBeNull();
    const firstId = workOrdersOf(rig)[0]?.entity_id;
    // on (the default): the second one ends it and the stop names its work order
    fireEvent.click(screen.getByTestId("landing-quick-fix"));
    sheet = await screen.findByTestId("remark-fixed-sheet");
    fireEvent.click(within(sheet).getByTestId("remark-fixed-min-5"));
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    await waitFor(() => expect(workOrdersOf(rig)).toHaveLength(2), SLOW);
    await waitFor(
      () => expect(fields(rig, "downtime_event", stop).ended_at).toBeTypeOf("number"),
      SLOW,
    );
    const secondId = workOrdersOf(rig).find((w) => w.entity_id !== firstId)?.entity_id;
    expect(secondId).toBeTruthy();
    expect(fields(rig, "downtime_event", stop).work_order_id).toBe(secondId);
  });

  it("Cancel closes the sheet and writes nothing", async () => {
    const rig = await createRig(1908, "technician");
    const machine = await press(rig);
    renderAt(rig, `/assets/${machine}?from=scan`);
    fireEvent.click(await screen.findByTestId("landing-quick-fix", {}, SLOW));
    const sheet = await screen.findByTestId("remark-fixed-sheet");
    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("remark-fixed-sheet")).toBeNull();
    expect(screen.queryByTestId("landing-quick-fix-saved")).toBeNull();
    expect(workOrdersOf(rig)).toHaveLength(0);
    expect(await rig.appPending()).toEqual([]);
  });

  it("offline with a voice note: the batch queues in the order the authority needs, the take rides on the work order alone, and it all lands on reconnect", async () => {
    stubRecorder();
    const rig = await createRig(1909, "technician");
    const machine = await press(rig);
    renderAt(rig, `/assets/${machine}?from=scan`);
    const tile = await screen.findByTestId("landing-quick-fix", {}, SLOW);
    rig.flags.offline = true;
    fireEvent.click(tile);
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
    await waitFor(async () => expect((await rig.appPending()).length).toBe(4), SLOW);
    const pending = await rig.appPending();
    expect(pending.map((o) => `${o.entity}.${o.kind}`)).toEqual([
      "work_order.create",
      "wo_status_transition.append",
      "labor_entry.append",
      "attachment_link.append",
    ]);
    const [create, , , link] = pending;
    expect(create?.payload).toMatchObject({ status: "done", quick_fix: true });
    expect(create?.payload).not.toHaveProperty("source_request_id");
    expect(link?.payload).toMatchObject({
      entity: "work_order",
      entity_id: create?.entity_id,
      kind: "audio",
    });
    expect(await rig.db.pendingBlobs()).toHaveLength(1);
    // the phone is back: the app's own loop sends what it kept
    rig.flags.offline = false;
    rig.clock.advance(1000);
    globalThis.dispatchEvent(new Event("online"));
    await waitFor(() => expect(workOrdersOf(rig)).toHaveLength(1), SLOW);
    await waitFor(
      () =>
        expect(
          rowsOf(rig, "attachment_link").filter((a) => a.fields.kind === "audio"),
        ).toHaveLength(1),
      SLOW,
    );
    expect(rowsOf(rig, "comment")).toHaveLength(0);
  });
});

describe("the Quick fix button on the machine page", { timeout: SLOW_MS }, () => {
  it("technician and manager have it beside New work order; operator and viewer do not", async () => {
    for (const [seedNo, role, ok] of [
      [1910, "technician", true],
      [1911, "manager", true],
      [1912, "operator", false],
      [1913, "viewer", false],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const machine = await press(rig);
      const view = renderAt(rig, `/assets/${machine}`);
      await screen.findByTestId("asset", {}, SLOW);
      // Contracts §183.4: a viewer has no bar at all; an operator's has no Quick fix.
      const bar = screen.queryByTestId("asset-actions");
      if (ok) {
        const names = [...(bar?.querySelectorAll("a, button") ?? [])].map((e) => e.textContent);
        expect(names.indexOf("Quick fix"), role).toBe(names.indexOf("New work order") + 1);
        expect(within(bar as HTMLElement).getByTestId("asset-quick-fix").textContent).toBe(
          "Quick fix",
        );
      } else if (bar) {
        expect(within(bar).queryByTestId("asset-quick-fix"), role).toBeNull();
      }
      // a page that is not a scan has no landing, hence no tile
      expect(screen.queryByTestId("landing-quick-fix"), role).toBeNull();
      view.unmount();
    }
  });

  it("the sheet takes the buttons' place in the bar, Cancel gives them back, Confirm records the work order and links it", async () => {
    const rig = await createRig(1914, "manager");
    const machine = await press(rig, "Press 4");
    renderAt(rig, `/assets/${machine}`);
    const bar = await screen.findByTestId("asset-actions", {}, SLOW);
    fireEvent.click(within(bar).getByTestId("asset-quick-fix"));
    const sheet = await within(bar).findByTestId("remark-fixed-sheet");
    expect(within(bar).queryByRole("link", { name: "New work order" })).toBeNull();
    expect(within(bar).queryByTestId("asset-quick-fix")).toBeNull();
    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
    expect(within(bar).getByRole("link", { name: "New work order" })).toBeTruthy();
    expect(workOrdersOf(rig)).toHaveLength(0);

    fireEvent.click(within(bar).getByTestId("asset-quick-fix"));
    const again = await within(bar).findByTestId("remark-fixed-sheet");
    fireEvent.click(within(again).getByTestId("remark-fixed-min-60"));
    fireEvent.change(within(again).getByTestId("remark-fixed-text"), {
      target: { value: "replaced the seal" },
    });
    fireEvent.click(within(again).getByTestId("remark-fixed-confirm"));
    const saved = await within(bar).findByTestId("asset-quick-fix-saved", {}, SLOW);
    expect(saved.textContent).toBe("Quick fix — work order saved");
    // the buttons are back beside the note
    expect(within(bar).getByRole("link", { name: "New work order" })).toBeTruthy();
    await waitFor(() => expect(workOrdersOf(rig)).toHaveLength(1), SLOW);
    const wo = workOrdersOf(rig)[0];
    expect(wo?.fields).toMatchObject({
      title: "Quick fix on Press 4: replaced the seal",
      quick_fix: true,
      status: "done",
      assignee_id: rig.person.actor_id,
    });
    expect(within(saved).getByRole("link").getAttribute("href")).toBe(
      `/work-orders/${wo?.entity_id}`,
    );
    await waitFor(() => expect(rowsOf(rig, "labor_entry")).toHaveLength(1), SLOW);
    expect(rowsOf(rig, "labor_entry")[0]?.fields.minutes).toBe(60);
  });
});

describe("the work order of a quick fix with no remark", { timeout: SLOW_MS }, () => {
  it("reads as a done Quick fix with no Source row", async () => {
    const rig = await createRig(1915, "technician");
    const machine = await press(rig, "Press 4");
    renderAt(rig, `/assets/${machine}?from=scan`);
    fireEvent.click(await screen.findByTestId("landing-quick-fix", {}, SLOW));
    const sheet = await screen.findByTestId("remark-fixed-sheet");
    fireEvent.click(within(sheet).getByTestId("remark-fixed-confirm"));
    const saved = await screen.findByTestId("landing-quick-fix-saved", {}, SLOW);
    fireEvent.click(within(saved).getByRole("link"));
    const page = await screen.findByTestId("work-order", {}, SLOW);
    expect(within(page).getByTestId("wo-quick-fix").textContent).toBe("Quick fix");
    expect(within(page).getByTestId("wo-status").textContent).toBe("Done");
    expect(page.textContent).toContain("Quick fix on Press 4");
    expect(within(page).queryByTestId("wo-source-request")).toBeNull();
  });
});
