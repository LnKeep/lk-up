// Configurable downtime reasons in the app (contracts §86), against the in-process authority on the
// real matrix: the "Machine stopped" sheet lists the built-in reasons then the site's and the
// org-wide ones and writes `other` + the def; the last stops and the history show its label; a
// request with the machine stopped carries the reason picked; Settings → Downtime reasons adds one
// (planned), refuses a taken label and re-marks one; Reports groups the downtime by reason and the
// CSV follows; the pure helpers (the choice's fields, the words, the planned defs, the block by
// reason, the reliability figures with a planned def).

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import type { DowntimeEvent } from "../lib/downtime.ts";
import {
  downtimeReasonDefsOf,
  downtimeReasonsInScope,
  downtimeReasonText,
  plannedDefIds,
  reasonChoiceFields,
} from "../lib/downtime-reasons.ts";
import { stopsOf } from "../lib/reliability.ts";
import { downtimeReasonBlock } from "../lib/reports.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { ReportsPage } from "../pages/ReportsPage.tsx";
import { RequestNewPage } from "../pages/RequestNewPage.tsx";
import { DowntimeReasonsPage } from "../pages/settings/DowntimeReasonsPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted, SITE_2 } = testkit;
const SLOW = { timeout: 10_000 };
const HOUR = 3_600_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/requests/new" element={<RequestNewPage />} />
        <Route path="/requests/:id" element={<div>request page</div>} />
        <Route path="/settings/downtime-reasons" element={<DowntimeReasonsPage />} />
        <Route path="/reports" element={<ReportsPage />} />
      </Routes>
    </rig.App>,
  );
}

/** A record created by the stand's system admin, pulled into the rig. */
async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** The site's own reason (planned), an org-wide one and another site's. */
async function seedDefs(rig: Rig) {
  return {
    mould: await seed(rig, "downtime_reason_def", {
      site_id: SITE_1,
      label: "Mould change",
      planned: true,
    }),
    qa: await seed(rig, "downtime_reason_def", {
      site_id: null,
      label: "Waiting for QA",
      planned: false,
    }),
    tank: await seed(rig, "downtime_reason_def", {
      site_id: SITE_2,
      label: "Tank cleaning",
      planned: false,
    }),
  };
}

function stopsOn(rig: Rig, assetId: string) {
  return [...rig.authority.store.scan("downtime_event")].filter(
    (d) => d.fields.asset_id === assetId,
  );
}

/** What `<a download>` clicks saved: the file names and their bytes (as `Reports.test.tsx`). */
function captureDownloads(): Array<{ name: string; blob: Blob }> {
  const saved: Array<{ name: string; blob: Blob }> = [];
  const blobs = new Map<string, Blob>();
  URL.createObjectURL = vi.fn((blob: Blob) => {
    const href = `blob:report-${blobs.size}`;
    blobs.set(href, blob);
    return href;
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    const blob = blobs.get(this.href);
    if (blob) saved.push({ name: this.download, blob });
  });
  return saved;
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the stop dialog's own reasons (contracts §86.2)", { timeout: 60_000 }, () => {
  it("Machine stopped lists the built-in then the site's and org-wide reasons; a def writes other + the def; its label shows", async () => {
    const rig = await createRig(8601, "technician");
    const defs = await seedDefs(rig);
    const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Moulder 2" });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    fireEvent.click(within(block).getByTestId("downtime-stop"));
    const select = within(block).getByTestId("downtime-reason-select") as HTMLSelectElement;
    const options = [...select.options].map((o) => o.textContent);
    expect(options.slice(0, 9)).toEqual([
      "Not specified",
      "Breakdown",
      "Planned stop",
      "Changeover",
      "No operator",
      "No material",
      "Operator error",
      "Bad material",
      "Other",
    ]);
    // the site's first, then the org-wide; another site's never
    expect(options.slice(9)).toEqual(["Mould change", "Waiting for QA"]);
    expect(select.value).toBe("unspecified");
    fireEvent.change(select, { target: { value: `def:${defs.mould}` } });
    fireEvent.click(within(block).getByRole("button", { name: "Record the stop" }));
    await waitFor(() => expect(stopsOn(rig, asset)).toHaveLength(1), SLOW);
    expect(stopsOn(rig, asset)[0]?.fields).toMatchObject({
      reason: "other",
      reason_def_id: defs.mould,
    });
    await waitFor(() =>
      expect(within(block).getByTestId("downtime-reason").textContent).toBe("Mould change"),
    );
    // the history says the same
    const history = screen.getByTestId("asset-history");
    await waitFor(() =>
      expect(within(history).getByTestId("history-items").textContent).toContain("Mould change"),
    );
  });

  it("a request with the machine stopped carries the reason picked (Not specified unless changed)", async () => {
    const rig = await createRig(8602, "operator");
    const defs = await seedDefs(rig);
    const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Press 4" });
    renderAt(rig, `/requests/new?asset=${asset}`);
    const form = await screen.findByRole("form", { name: "Report a problem" }, SLOW);
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Waiting for the QA release" },
    });
    expect(within(form).queryByTestId("request-stop-reason")).toBeNull();
    fireEvent.click(within(form).getByLabelText("Is the machine stopped?"));
    const select = within(form).getByTestId("request-stop-reason") as HTMLSelectElement;
    expect(select.value).toBe("unspecified");
    expect([...select.options].map((o) => o.textContent)).toContain("Waiting for QA");
    fireEvent.change(select, { target: { value: `def:${defs.qa}` } });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(() => expect(stopsOn(rig, asset)).toHaveLength(1), SLOW);
    expect(stopsOn(rig, asset)[0]?.fields).toMatchObject({
      reason: "other",
      reason_def_id: defs.qa,
      reported_by: rig.person.actor_id,
    });
  });
});

describe("Settings → Downtime reasons (contracts §86.1)", { timeout: 60_000 }, () => {
  it("a manager adds a planned one, a taken label is refused, the mark can be changed", async () => {
    const rig = await createRig(8603, "manager");
    renderAt(rig, "/settings/downtime-reasons");
    const builtin = await screen.findByTestId("downtime-reasons-builtin", {}, SLOW);
    expect(within(builtin).getAllByRole("listitem")).toHaveLength(9);
    fireEvent.change(screen.getByTestId("downtime-reason-label"), {
      target: { value: "Mould change" },
    });
    fireEvent.change(screen.getByTestId("downtime-reason-scope"), { target: { value: SITE_1 } });
    fireEvent.click(screen.getByTestId("downtime-reason-planned"));
    fireEvent.click(screen.getByTestId("downtime-reason-add"));
    await waitFor(
      () =>
        expect([...rig.authority.store.scan("downtime_reason_def")].map((d) => d.fields)).toEqual([
          expect.objectContaining({ label: "Mould change", site_id: SITE_1, planned: true }),
        ]),
      SLOW,
    );
    fireEvent.change(screen.getByTestId("downtime-reason-label"), {
      target: { value: " mould CHANGE " },
    });
    fireEvent.change(screen.getByTestId("downtime-reason-scope"), { target: { value: SITE_1 } });
    fireEvent.click(screen.getByTestId("downtime-reason-add"));
    expect(
      (await screen.findByText("There is already a reason with this name here.")).textContent,
    ).toBeTruthy();
    // unmark it
    const box = (await screen.findByTestId("downtime-reason-row-planned")) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(
      () =>
        expect([...rig.authority.store.scan("downtime_reason_def")][0]?.fields.planned).toBe(false),
      SLOW,
    );
  });

  it("a technician cannot open it", async () => {
    const rig = await createRig(8604, "technician");
    renderAt(rig, "/settings/downtime-reasons");
    await waitFor(() => expect(screen.queryByTestId("downtime-reason-add")).toBeNull());
    expect(screen.queryByTestId("downtime-reasons-builtin")).toBeNull();
  });
});

describe("Reports: downtime by reason (contracts §86.2)", { timeout: 60_000 }, () => {
  it("groups by the def's label when asked; the CSV follows", async () => {
    const rig = await createRig(8605, "manager");
    const defs = await seedDefs(rig);
    const asset = await seed(rig, "asset", { site_id: SITE_1, name: "Moulder 1" });
    const now = Date.now();
    await seed(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: now - 2 * HOUR,
      ended_at: now - HOUR,
      reason: "other",
      reason_def_id: defs.mould,
    });
    await seed(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: now - 4 * HOUR,
      ended_at: now - 3.5 * HOUR,
      reason: "breakdown",
    });
    const saved = captureDownloads();
    renderAt(rig, "/reports");
    const down = await screen.findByTestId("report-downtime", {}, SLOW);
    await waitFor(() =>
      expect(within(down).getByTestId("report-note").textContent).toBe("Based on 2 stops."),
    );
    // by asset, as before
    expect(within(down).getAllByRole("row")[1]?.textContent).toBe("A-0001 · Moulder 11.502");
    fireEvent.change(within(down).getByTestId("report-downtime-group"), {
      target: { value: "reason" },
    });
    const rows = within(down)
      .getAllByRole("row")
      .map((r) => r.textContent);
    expect(rows.slice(1)).toEqual(["Mould change11", "Breakdown0.501"]);
    expect(within(down).getByRole("heading", { level: 2 }).textContent).toBe("Downtime by reason");
    fireEvent.click(within(down).getByRole("button", { name: "Export as CSV" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]?.name).toMatch(/^lkup-report-downtime-by-reason-/);
    const bytes = new Uint8Array(await (saved[0] as { blob: Blob }).blob.arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(3)).split("\r\n")).toEqual([
      "Reason,Downtime (h),Stops",
      "Mould change,1,1",
      "Breakdown,0.50,1",
      "",
    ]);
  });
});

// ----- the pure helpers -----

function event(extra: Partial<DowntimeEvent> = {}): DowntimeEvent {
  return {
    id: "E1",
    site_id: "S",
    asset_id: "A",
    started_at: 0,
    ended_at: HOUR,
    reason: "breakdown",
    reason_def_id: null,
    note: null,
    request_id: null,
    work_order_id: null,
    reported_by: null,
    source: null,
    deleted: false,
    ...extra,
  };
}

const BUILT_IN = {
  unspecified: "Not specified",
  breakdown: "Breakdown",
  planned: "Planned stop",
  changeover: "Changeover",
  no_operator: "No operator",
  no_material: "No material",
  operator_error: "Operator error",
  bad_material: "Bad material",
  other: "Other",
} as const;

function defState(id: string, fields: Record<string, unknown>) {
  return {
    cls: "editable" as const,
    entity: "downtime_reason_def",
    entity_id: id,
    fields,
    _clocks: {},
  };
}

describe("the helpers (contracts §86)", () => {
  const defs = downtimeReasonDefsOf([
    defState("D1", { site_id: "S", label: "Mould change", planned: true }),
    defState("D2", { site_id: null, label: "Waiting for QA", planned: false }),
    defState("D3", { site_id: "S", label: "Old way", planned: true, deleted_at: 5 }),
    defState("D4", { site_id: "T", label: "Tank", planned: false }),
  ]);

  it("a choice's fields: a built-in code clears the def, a def is other + its id", () => {
    expect(reasonChoiceFields("changeover")).toEqual({ reason: "changeover", reason_def_id: null });
    expect(reasonChoiceFields("def:D1")).toEqual({ reason: "other", reason_def_id: "D1" });
    // an unknown value reads as unspecified (contracts §144)
    expect(reasonChoiceFields("def:")).toEqual({ reason: "unspecified", reason_def_id: null });
    expect(reasonChoiceFields("coffee")).toEqual({ reason: "unspecified", reason_def_id: null });
    expect(reasonChoiceFields("bad_material")).toEqual({
      reason: "bad_material",
      reason_def_id: null,
    });
  });

  it("the words: the label with other, removed marked, else the built-in words", () => {
    const removed = (l: string) => `${l} (removed)`;
    expect(
      downtimeReasonText(event({ reason: "other", reason_def_id: "D1" }), defs, BUILT_IN, removed),
    ).toBe("Mould change");
    expect(
      downtimeReasonText(event({ reason: "other", reason_def_id: "D3" }), defs, BUILT_IN, removed),
    ).toBe("Old way (removed)");
    expect(
      downtimeReasonText(
        event({ reason: "planned", reason_def_id: "D1" }),
        defs,
        BUILT_IN,
        removed,
      ),
    ).toBe("Planned stop");
    expect(
      downtimeReasonText(event({ reason: "other", reason_def_id: "D9" }), defs, BUILT_IN, removed),
    ).toBe("Other");
  });

  it("in scope: the site's live ones then the org-wide; planned ids include deleted ones", () => {
    expect(downtimeReasonsInScope(defs.all, "S").map((d) => d.id)).toEqual(["D1", "D2"]);
    expect(downtimeReasonsInScope(defs.all, "T").map((d) => d.id)).toEqual(["D4", "D2"]);
    expect([...plannedDefIds(defs)].sort()).toEqual(["D1", "D3"]);
  });

  it("the figures read a planned def as the built-in planned; the block by reason sums like by asset", () => {
    const stops = stopsOf(
      [
        event({ id: "E1", reason: "other", reason_def_id: "D1" }),
        event({ id: "E2", reason: "other", reason_def_id: "D2" }),
        event({ id: "E3" }),
      ],
      plannedDefIds(defs),
    );
    expect(stops.map((s) => s.reason)).toEqual(["planned", "other", "breakdown"]);
    const events = [
      event({ id: "E1", reason: "other", reason_def_id: "D1" }),
      event({ id: "E2", reason: "other", reason_def_id: "D1", ended_at: 2 * HOUR }),
      event({ id: "E3" }),
      event({ id: "E4", deleted: true }),
    ];
    const block = downtimeReasonBlock(
      events,
      (e) => {
        const label = downtimeReasonText(e, defs, BUILT_IN, (l) => l);
        return { key: e.reason_def_id ? `def:${label}` : e.reason, label };
      },
      { from: 0, to: 10 * HOUR },
      10 * HOUR,
    );
    expect(block.rows).toEqual([
      { key: "def:Mould change", label: "Mould change", hours: 3, stops: 2 },
      { key: "breakdown", label: "Breakdown", hours: 1, stops: 1 },
    ]);
    expect(block.total_hours).toBe(4);
    expect(block.completeness.based_on).toBe(3);
  });
});
