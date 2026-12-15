// The operator's check of a machine (contracts §170, parts 7a and 7b): the third tile of the operator's scan
// landing and the machine page's button — by role and by what the machine has attached (none, a
// procedure not switched to Operator check, an inactive one, one with nothing a check can ask) —;
// the muted «Last: …» line; the one-screen answer (big Yes / No, a number with its limits and «counts as
// No», `show_if`, the Done gate, one `inspection` row, the offline queue); the manager's switch on the
// procedure and the select on the machine's form; and, since 7b, what a No carries (a photo, a few words)
// and makes (a remark to the mechanics, or a «Still no» comment on the one still open), the check's
// page by role, and the check in the machine's History and in the feed of the scan landing. The
// in-process authority is the real matrix.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { AssetFormPage } from "../pages/AssetFormPage.tsx";
import { InspectionNewPage } from "../pages/InspectionNewPage.tsx";
import { InspectionPage } from "../pages/InspectionPage.tsx";
import { ProcedureDetailPage, ProcedureNewPage } from "../pages/ProcedurePage.tsx";
import { createRig, type Rig, SITE_1, SITE_2 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 30_000;

/** A start-up check: a heading, a Yes / No, one that waits for a No, a number with limits, a text. */
const ITEMS = [
  { id: "head", label: "Before you start", kind: "section" },
  { id: "guard", label: "Guard intact?", kind: "pass_fail" },
  {
    id: "fixed",
    label: "Guard fixed again?",
    kind: "pass_fail",
    show_if: { item: "guard", answer: "fail" },
  },
  { id: "bar", label: "Air pressure", kind: "number", unit: "bar", min: 5, max: 7 },
  { id: "note", label: "Anything else?", kind: "text" },
];

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/assets/:id/edit" element={<AssetFormPage />} />
        <Route path="/inspections/new" element={<InspectionNewPage />} />
        <Route path="/inspections/:id" element={<InspectionPage />} />
        <Route path="/requests/:id" element={<h1>Request page</h1>} />
        <Route path="/procedures/new" element={<ProcedureNewPage />} />
        <Route path="/procedures/:id" element={<ProcedureDetailPage />} />
        <Route path="/scan" element={<h1>Scan page</h1>} />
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

/** An update by the system admin, pulled into the rig. */
async function change(
  rig: Rig,
  entity: string,
  id: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "update", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

let writers = 0;
/** A remark written by another operator (Olga) — the system admin cannot write one as someone else. */
async function olgasRemark(rig: Rig, assetId: string, title: string): Promise<string> {
  const olga = await testkit.createTestNode({
    seed: 93_000 + writers++,
    actor: testkit.actor(`olga${writers}`, "operator", [SITE_1]),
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
      title,
      status: "new",
      reporter_id: olga.actor.actor_id,
      reporter_name: "Olga",
      created_at: rig.clock.now(),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** A procedure of the site (or org-wide, `site` null), switched to Operator check unless `extra` says not. */
const procedure = (
  rig: Rig,
  extra: Record<string, unknown> = {},
  site: string | null = SITE_1,
  items: unknown[] = ITEMS,
) =>
  seed(rig, "procedure", {
    site_id: site,
    title: "Start-up check",
    checklist: { version: 3, items },
    active: true,
    operator_check: true,
    ...extra,
  });

let machines = 0;
const press = (rig: Rig, procedureId: string | null = null, name = "Press 4") =>
  seed(rig, "asset", {
    site_id: SITE_1,
    name,
    code: `P-${++machines}`,
    ...(procedureId ? { check_procedure_id: procedureId } : {}),
  });

/** A check by someone else (the system admin) — whose name the operator's device reads from the check. */
async function seedCheck(
  rig: Rig,
  assetId: string,
  no: number,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  const answers = Array.from({ length: Math.max(no, 1) }, (_, i) => ({
    item_id: `i${i}`,
    label: `Item ${i}`,
    kind: "pass_fail",
    pass: no === 0,
  }));
  await pushAccepted(rig.authority, system, [
    await system.op("inspection", id, "append", {
      site_id: SITE_1,
      asset_id: assetId,
      title: "Start-up check",
      version: 3,
      answers,
      by_name: "Olga",
      ...extra,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const fieldsOf = (rig: Rig, entity: string, id: string): Record<string, unknown> =>
  (rig.authority.store.get(entity, id)?.fields as Record<string, unknown> | undefined) ?? {};
const inspectionsOf = (rig: Rig) =>
  [...rig.authority.store.scan("inspection")].flatMap((s) => (s.cls === "row" ? [s] : []));
const remarksOf = (rig: Rig) =>
  [...rig.authority.store.scan("request")].filter((s) => s.fields.kind === "remark");

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the tile on the operator's scan landing and the button on the machine page", {
  timeout: SLOW_MS,
}, () => {
  it("operator: the third tile appears when the machine has a check — and not for none, an unmarked, an inactive or an unanswerable one", async () => {
    const rig = await createRig(2001, "operator");
    const proc = await procedure(rig);
    const withCheck = await press(rig, proc, "Press A");
    const view = renderAt(rig, `/assets/${withCheck}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    const actions = within(landing).getByTestId("landing-actions");
    const tiles = [...actions.querySelectorAll("[data-testid]")].map((e) =>
      e.getAttribute("data-testid"),
    );
    // Report a problem, Tell the mechanic, then Check the machine
    expect(tiles).toEqual(["landing-report", "landing-remark", "landing-check"]);
    expect(actions.getAttribute("data-count")).toBe("3");
    const tile = within(actions).getByTestId("landing-check");
    expect(tile.textContent).toBe("Check the machine");
    expect(tile.getAttribute("href")).toBe(`/inspections/new?asset=${withCheck}`);
    // no check done yet: no «Last» line
    expect(within(tile).queryByTestId("landing-check-last")).toBeNull();
    view.unmount();

    const cases: Array<[string, () => Promise<string>]> = [
      ["no check attached", () => press(rig, null, "Press B")],
      [
        "a procedure unmarked since",
        async () => {
          const p = await procedure(rig);
          const id = await press(rig, p, "Press CC");
          await change(rig, "procedure", p, { operator_check: false });
          return id;
        },
      ],
      [
        "an inactive procedure",
        async () => {
          const p = await procedure(rig);
          const id = await press(rig, p, "Press DDD");
          await change(rig, "procedure", p, { active: false });
          return id;
        },
      ],
      [
        "a procedure with nothing a check can ask",
        async () => {
          const p = await procedure(rig, {}, SITE_1, [
            { id: "t", label: "Note", kind: "text" },
            { id: "s", label: "Operator", kind: "signature" },
          ]);
          return press(rig, p, "Press EEEE");
        },
      ],
    ];
    for (const [why, make] of cases) {
      const id = await make();
      const shown = renderAt(rig, `/assets/${id}?from=scan`);
      const section = await screen.findByTestId("scan-landing", {}, SLOW);
      expect(within(section).getByTestId("landing-actions").getAttribute("data-count"), why).toBe(
        "2",
      );
      expect(within(section).queryByTestId("landing-check"), why).toBeNull();
      shown.unmount();
    }
  });

  it("an org-wide check procedure is offered on a machine of the site too", async () => {
    const rig = await createRig(2002, "operator");
    const org = await procedure(rig, { title: "Washdown check" }, null);
    const machine = await press(rig, org);
    renderAt(rig, `/assets/${machine}?from=scan`);
    expect((await screen.findByTestId("landing-check", {}, SLOW)).textContent).toBe(
      "Check the machine",
    );
  });

  it("technician, manager and viewer: no tile on the landing; the button on the machine page for technician and manager, not for the viewer", async () => {
    for (const [seedNo, role, button] of [
      [2003, "technician", true],
      [2004, "manager", true],
      [2005, "viewer", false],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const proc = await procedure(rig);
      const machine = await press(rig, proc);
      const view = renderAt(rig, `/assets/${machine}?from=scan`);
      const landing = await screen.findByTestId("scan-landing", {}, SLOW);
      expect(landing.getAttribute("data-role")).toBe(role);
      expect(within(landing).queryByTestId("landing-check"), role).toBeNull();
      // Contracts §183.4: Check the machine is the fifth button — in the bar's ⋯; a viewer has no bar
      if (button) {
        const bar = await screen.findByTestId("asset-actions");
        fireEvent.click(within(bar).getByTestId("asset-more"));
        expect(
          within(screen.getByTestId("asset-more-sheet")).getByTestId("asset-check").textContent,
        ).toBe("Check the machine");
      } else {
        await screen.findByTestId("asset-check-procedure");
        expect(screen.queryByTestId("asset-actions"), role).toBeNull();
      }
      // everyone but an operator reads the machine's check among the facts
      expect(screen.getByTestId("asset-check-procedure").textContent).toBe("Start-up check");
      view.unmount();
    }
  });

  it("the operator's machine page has no button and no row (the tile is theirs); a machine without a check has neither for anyone", async () => {
    const rig = await createRig(2006, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    const view = renderAt(rig, `/assets/${machine}`);
    const bar = await screen.findByTestId("asset-actions", {}, SLOW);
    expect(within(bar).queryByTestId("asset-check")).toBeNull();
    expect(screen.queryByTestId("asset-check-procedure")).toBeNull();
    view.unmount();

    const tech = await createRig(2007, "technician");
    const bare = await press(tech);
    renderAt(tech, `/assets/${bare}`);
    const techBar = await screen.findByTestId("asset-actions", {}, SLOW);
    expect(within(techBar).queryByTestId("asset-check")).toBeNull();
    expect(screen.queryByTestId("asset-check-procedure")).toBeNull();
  });
});

describe("the «Last: …» line (contracts §170.4)", { timeout: SLOW_MS }, () => {
  it("names the newest live check: the time, the runner's name and the count of No — or all Yes; none, no line", async () => {
    const rig = await createRig(2010, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    const view = renderAt(rig, `/assets/${machine}?from=scan`);
    const tile = await screen.findByTestId("landing-check", {}, SLOW);
    expect(within(tile).queryByTestId("landing-check-last")).toBeNull();
    view.unmount();

    // an older check with two No and a newer one with one: the newest counts
    const older = rig.clock.now() - 3_600_000;
    await seedCheck(rig, machine, 2, { at: older });
    await seedCheck(rig, machine, 1, { at: older + 1_000 });
    renderAt(rig, `/assets/${machine}?from=scan`);
    const line = await screen.findByTestId("landing-check-last", {}, SLOW);
    expect(line.textContent).toMatch(/^Last: .+ · Olga · 1 No$/);
  });

  it("all Yes reads «all Yes»; of two checks the newer one is the last", async () => {
    const rig = await createRig(2011, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    await seedCheck(rig, machine, 3, { at: rig.clock.now() - 7_200_000 });
    await seedCheck(rig, machine, 0, { at: rig.clock.now() - 3_600_000 });
    renderAt(rig, `/assets/${machine}?from=scan`);
    const line = await screen.findByTestId("landing-check-last", {}, SLOW);
    expect(line.textContent).toMatch(/^Last: .+ · Olga · all Yes$/);
  });

  it("a technician reads the same line among the machine's facts", async () => {
    const rig = await createRig(2012, "technician");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    await seedCheck(rig, machine, 1);
    renderAt(rig, `/assets/${machine}`);
    const last = await screen.findByTestId("asset-check-last", {}, SLOW);
    // a technician reads the colleague's person row, so the name is the row's
    expect(last.textContent).toMatch(/^Last: .+ · admin .+ · 1 No$/);
  });
});

describe("the one-screen answer", { timeout: SLOW_MS }, () => {
  it("shows the items in order: a heading, big Yes / No, a number with its unit and limits; nothing a check skips; Done waits", async () => {
    const rig = await createRig(2020, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    renderAt(rig, `/inspections/new?asset=${machine}`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    expect(screen.getByRole("heading", { level: 1, name: "Check: Start-up check" })).toBeTruthy();
    expect(screen.getByTestId("check-target").textContent).toMatch(/^On P-\d+ · Press 4$/);
    expect(within(form).getByTestId("check-section-head").textContent).toBe("Before you start");
    const guard = within(form).getByTestId("check-item-guard");
    expect(within(guard).getByText("Guard intact?")).toBeTruthy();
    const yes = within(guard).getByTestId("check-yes-guard");
    const no = within(guard).getByTestId("check-no-guard");
    expect([yes.textContent, no.textContent]).toEqual(["Yes", "No"]);
    expect([yes.getAttribute("aria-pressed"), no.getAttribute("aria-pressed")]).toEqual([
      "false",
      "false",
    ]);
    // a number: its words, a decimal input, the unit, and «5–7»
    const bar = within(form).getByTestId("check-item-bar");
    const input = within(bar).getByTestId("check-value-bar") as HTMLInputElement;
    expect(input.getAttribute("inputmode")).toBe("decimal");
    expect(within(bar).getByLabelText("Air pressure")).toBe(input);
    expect(within(bar).getByText("bar")).toBeTruthy();
    expect(within(bar).getByTestId("check-limits-bar").textContent).toBe("5–7");
    // the conditional item and the text item are not asked
    expect(within(form).queryByTestId("check-item-fixed")).toBeNull();
    expect(within(form).queryByTestId("check-item-note")).toBeNull();
    expect(screen.queryByText("Anything else?")).toBeNull();
    // Done waits, and says why
    expect((screen.getByTestId("check-done") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("check-hint").textContent).toBe("Answer every item");
  });

  it("the picked button fills; a No shows the item that waits for it, and flipping back drops its answer", async () => {
    const rig = await createRig(2021, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    renderAt(rig, `/inspections/new?asset=${machine}`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    fireEvent.click(within(form).getByTestId("check-no-guard"));
    expect(within(form).getByTestId("check-no-guard").getAttribute("aria-pressed")).toBe("true");
    expect(within(form).getByTestId("check-yes-guard").getAttribute("aria-pressed")).toBe("false");
    // the conditional item appears in its place, right after the item it waits for
    const fixedItem = within(form).getByTestId("check-item-fixed");
    expect(within(fixedItem).getByText("Guard fixed again?")).toBeTruthy();
    fireEvent.click(within(fixedItem).getByTestId("check-yes-fixed"));
    expect(within(fixedItem).getByTestId("check-yes-fixed").getAttribute("aria-pressed")).toBe(
      "true",
    );
    // …back to Yes: it hides, and its answer is gone when a No brings it back
    fireEvent.click(within(form).getByTestId("check-yes-guard"));
    expect(within(form).queryByTestId("check-item-fixed")).toBeNull();
    fireEvent.click(within(form).getByTestId("check-no-guard"));
    const again = within(form).getByTestId("check-item-fixed");
    expect(within(again).getByTestId("check-yes-fixed").getAttribute("aria-pressed")).toBe("false");
    expect(within(again).getByTestId("check-no-fixed").getAttribute("aria-pressed")).toBe("false");
  });

  it("a number out of its limits says «counts as No»; within them, nothing; text that is no number asks for one", async () => {
    const rig = await createRig(2022, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    renderAt(rig, `/inspections/new?asset=${machine}`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    const input = within(form).getByTestId("check-value-bar");
    fireEvent.change(input, { target: { value: "7.2" } });
    expect(within(form).getByTestId("check-out-bar").textContent).toBe(
      "Out of limits — counts as No",
    );
    fireEvent.change(input, { target: { value: "6,5" } });
    expect(within(form).queryByTestId("check-out-bar")).toBeNull();
    fireEvent.change(input, { target: { value: "7" } });
    expect(within(form).queryByTestId("check-out-bar")).toBeNull();
    fireEvent.change(input, { target: { value: "4.9" } });
    expect(within(form).getByTestId("check-out-bar")).toBeTruthy();
    fireEvent.change(input, { target: { value: "abc" } });
    expect(within(form).getByText("Type a number.")).toBeTruthy();
    // a number that does not read is not an answer
    fireEvent.click(within(form).getByTestId("check-yes-guard"));
    expect((screen.getByTestId("check-done") as HTMLButtonElement).disabled).toBe(true);
  });

  it("Done writes exactly one inspection row, as the operator, born complete — and returns to the machine: «Check saved · 2 No», «Last: … · 2 No»", async () => {
    const rig = await createRig(2023, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    renderAt(rig, `/assets/${machine}?from=scan`);
    fireEvent.click(await screen.findByTestId("landing-check", {}, SLOW));
    const form = await screen.findByTestId("check-form", {}, SLOW);
    fireEvent.click(within(form).getByTestId("check-no-guard"));
    fireEvent.click(within(form).getByTestId("check-yes-fixed"));
    fireEvent.change(within(form).getByTestId("check-value-bar"), { target: { value: "7.2" } });
    const done = screen.getByTestId("check-done") as HTMLButtonElement;
    expect(done.disabled).toBe(false);
    expect(screen.queryByTestId("check-hint")).toBeNull();
    fireEvent.click(done);

    // back on the machine's landing, with the saved line and the tile's «Last» line
    expect((await screen.findByTestId("check-saved", {}, SLOW)).textContent).toBe(
      "Check saved · 2 No",
    );
    await waitFor(() => expect(inspectionsOf(rig)).toHaveLength(1));
    const [row] = inspectionsOf(rig);
    const me = rig.authority.store.get("person", rig.person.actor_id)?.fields.name;
    expect(row?.fields).toMatchObject({
      site_id: SITE_1,
      asset_id: machine,
      procedure_id: proc,
      title: "Start-up check",
      version: 3,
      by: rig.person.actor_id,
      by_name: me,
    });
    // each No names the remark it made (part 7b); the Yes names none
    expect(row?.fields.answers).toEqual([
      {
        item_id: "guard",
        label: "Guard intact?",
        kind: "pass_fail",
        pass: false,
        remark_id: expect.any(String),
      },
      { item_id: "fixed", label: "Guard fixed again?", kind: "pass_fail", pass: true },
      {
        item_id: "bar",
        label: "Air pressure",
        kind: "number",
        pass: false,
        value: 7.2,
        unit: "bar",
        min: 5,
        max: 7,
        remark_id: expect.any(String),
      },
    ]);
    const last = await screen.findByTestId("landing-check-last", {}, SLOW);
    expect(last.textContent).toMatch(new RegExp(`^Last: .+ · ${me} · 2 No$`));
    // the two No are two remarks to the mechanics; no work order, no plain request
    await waitFor(() => expect(remarksOf(rig)).toHaveLength(2));
    expect(remarksOf(rig).map((r) => r.fields.kind)).toEqual(["remark", "remark"]);
    expect([...rig.authority.store.scan("work_order")]).toEqual([]);
  });

  it("an all-Yes check says «Check saved · all Yes»; a second one makes a second row", async () => {
    const rig = await createRig(2024, "technician");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    for (const round of [1, 2]) {
      const view = renderAt(rig, `/inspections/new?asset=${machine}`);
      const form = await screen.findByTestId("check-form", {}, SLOW);
      fireEvent.click(within(form).getByTestId("check-yes-guard"));
      fireEvent.change(within(form).getByTestId("check-value-bar"), { target: { value: "6" } });
      fireEvent.click(screen.getByTestId("check-done"));
      expect((await screen.findByTestId("check-saved", {}, SLOW)).textContent).toBe(
        "Check saved · all Yes",
      );
      await waitFor(() => expect(inspectionsOf(rig)).toHaveLength(round));
      view.unmount();
    }
    const [a, b] = inspectionsOf(rig);
    expect(a?.entity_id).not.toBe(b?.entity_id);
  });

  it("offline it queues: one pending inspection append, and the tile already reads «Last»", async () => {
    const rig = await createRig(2025, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    renderAt(rig, `/inspections/new?asset=${machine}`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    rig.flags.offline = true;
    fireEvent.click(within(form).getByTestId("check-yes-guard"));
    fireEvent.change(within(form).getByTestId("check-value-bar"), { target: { value: "5" } });
    fireEvent.click(screen.getByTestId("check-done"));
    await screen.findByTestId("check-saved", {}, SLOW);
    const pending = await rig.appPending();
    expect(pending.map((o) => [o.entity, o.kind])).toEqual([["inspection", "append"]]);
    expect(pending[0]?.payload).toMatchObject({
      asset_id: machine,
      title: "Start-up check",
      version: 3,
    });
    expect(inspectionsOf(rig)).toEqual([]);
    expect((await screen.findByTestId("landing-check-last", {}, SLOW)).textContent).toMatch(
      /^Last: .+ · .+ · all Yes$/,
    );
  });

  it("a viewer is told they can only look; a machine without a check says so; no machine asks for a scan", async () => {
    const viewer = await createRig(2026, "viewer");
    const proc = await procedure(viewer);
    const machine = await press(viewer, proc);
    const view = renderAt(viewer, `/inspections/new?asset=${machine}`);
    expect(await screen.findByText("View only", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("check-form")).toBeNull();
    view.unmount();

    const rig = await createRig(2027, "operator");
    const bare = await press(rig);
    const bareView = renderAt(rig, `/inspections/new?asset=${bare}`);
    expect(await screen.findByText("This machine has no check", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("check-form")).toBeNull();
    bareView.unmount();

    renderAt(rig, "/inspections/new");
    expect(await screen.findByText("Scan the machine first", {}, SLOW)).toBeTruthy();
  });
});

describe("a No becomes a remark (contracts §170.5)", { timeout: SLOW_MS }, () => {
  const photoOf = (name = "guard.jpg") =>
    new File([new Uint8Array(64).fill(7)], name, { type: "image/jpeg" });

  it("a No offers a photo and a few words; a Yes does not, nor a number within its limits; flipping back drops them", async () => {
    const rig = await createRig(2040, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    renderAt(rig, `/inspections/new?asset=${machine}`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    expect(within(form).queryByTestId("check-extra-guard")).toBeNull();
    fireEvent.click(within(form).getByTestId("check-yes-guard"));
    expect(within(form).queryByTestId("check-extra-guard")).toBeNull();
    fireEvent.click(within(form).getByTestId("check-no-guard"));
    const extra = within(form).getByTestId("check-extra-guard");
    expect(within(extra).getByText("Add photo")).toBeTruthy();
    const photo = within(extra).getByTestId("check-photo-guard") as HTMLInputElement;
    expect(photo.accept).toBe("image/*");
    expect(photo.getAttribute("capture")).toBe("environment");
    fireEvent.change(photo, { target: { files: [photoOf()] } });
    expect(within(extra).getByTestId("check-photo-name-guard").textContent).toBe("guard.jpg");
    fireEvent.change(within(extra).getByLabelText(/^What did you notice\?/), {
      target: { value: "Bent at the hinge" },
    });
    // the photo can be taken off again; one photo only
    fireEvent.click(within(extra).getByTestId("check-photo-remove-guard"));
    expect(within(extra).queryByTestId("check-photo-name-guard")).toBeNull();
    fireEvent.change(within(extra).getByTestId("check-photo-guard"), {
      target: { files: [photoOf("again.jpg")] },
    });
    expect(within(extra).getByTestId("check-photo-name-guard").textContent).toBe("again.jpg");
    // a number: only out of its limits
    const value = within(form).getByTestId("check-value-bar");
    fireEvent.change(value, { target: { value: "6" } });
    expect(within(form).queryByTestId("check-extra-bar")).toBeNull();
    fireEvent.change(value, { target: { value: "8" } });
    expect(within(form).getByTestId("check-extra-bar")).toBeTruthy();
    fireEvent.change(value, { target: { value: "6" } });
    expect(within(form).queryByTestId("check-extra-bar")).toBeNull();
    // a slip of the thumb to Yes hides them, and a No again finds them as they were
    fireEvent.click(within(form).getByTestId("check-yes-guard"));
    expect(within(form).queryByTestId("check-extra-guard")).toBeNull();
    fireEvent.click(within(form).getByTestId("check-no-guard"));
    const back = within(form).getByTestId("check-extra-guard");
    expect(within(back).getByTestId("check-photo-name-guard").textContent).toBe("again.jpg");
    expect(
      (within(back).getByLabelText(/^What did you notice\?/) as HTMLTextAreaElement).value,
    ).toBe("Bent at the hinge");
  });

  it("Done with a No, a photo and a few words: a remark with the item's words, the photo on it, the check naming it", async () => {
    const rig = await createRig(2041, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    renderAt(rig, `/inspections/new?asset=${machine}`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    fireEvent.click(within(form).getByTestId("check-no-guard"));
    fireEvent.click(within(form).getByTestId("check-yes-fixed"));
    fireEvent.change(within(form).getByTestId("check-photo-guard"), {
      target: { files: [photoOf()] },
    });
    fireEvent.change(within(form).getByLabelText(/^What did you notice\?/), {
      target: { value: "Bent at the hinge" },
    });
    fireEvent.change(within(form).getByTestId("check-value-bar"), { target: { value: "6" } });
    fireEvent.click(screen.getByTestId("check-done"));
    expect((await screen.findByTestId("check-saved", {}, SLOW)).textContent).toBe(
      "Check saved · 1 No",
    );
    await waitFor(() => expect(remarksOf(rig)).toHaveLength(1));
    const [remark] = remarksOf(rig);
    const me = fieldsOf(rig, "person", rig.person.actor_id).name;
    expect(remark?.fields).toMatchObject({
      kind: "remark",
      floor_only: false,
      site_id: SITE_1,
      asset_id: machine,
      title: "Guard intact?",
      description: "Bent at the hinge",
      status: "new",
      reporter_id: rig.person.actor_id,
      reporter_name: me,
    });
    // the photo is a photo link on the remark, and the check names the remark
    await waitFor(() =>
      expect(
        [...rig.authority.store.scan("attachment_link")].filter(
          (l) => l.fields.entity === "request" && l.fields.entity_id === remark?.entity_id,
        ),
      ).toHaveLength(1),
    );
    await waitFor(() => expect(inspectionsOf(rig)).toHaveLength(1));
    const answers = inspectionsOf(rig)[0]?.fields.answers as Array<{
      item_id: string;
      remark_id?: string;
    }>;
    expect(answers.find((a) => a.item_id === "guard")?.remark_id).toBe(remark?.entity_id);
    expect(answers.find((a) => a.item_id === "fixed")?.remark_id).toBeUndefined();
    expect(answers.find((a) => a.item_id === "bar")?.remark_id).toBeUndefined();
  });

  it("without words the description is «From the check …», a number's title carries the reading and its limits; a Yes writes no remark", async () => {
    const rig = await createRig(2042, "technician");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    const view = renderAt(rig, `/inspections/new?asset=${machine}`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    fireEvent.click(within(form).getByTestId("check-yes-guard"));
    fireEvent.change(within(form).getByTestId("check-value-bar"), { target: { value: "6" } });
    fireEvent.click(screen.getByTestId("check-done"));
    await screen.findByTestId("check-saved", {}, SLOW);
    await waitFor(() => expect(inspectionsOf(rig)).toHaveLength(1));
    expect(remarksOf(rig)).toEqual([]);
    view.unmount();

    renderAt(rig, `/inspections/new?asset=${machine}`);
    const second = await screen.findByTestId("check-form", {}, SLOW);
    fireEvent.click(within(second).getByTestId("check-no-guard"));
    fireEvent.click(within(second).getByTestId("check-yes-fixed"));
    fireEvent.change(within(second).getByTestId("check-value-bar"), { target: { value: "7.5" } });
    fireEvent.click(screen.getByTestId("check-done"));
    await waitFor(() => expect(remarksOf(rig)).toHaveLength(2));
    const byTitle = (title: string) => remarksOf(rig).find((r) => r.fields.title === title);
    expect(byTitle("Guard intact?")?.fields.description).toBe("From the check «Start-up check»");
    expect(byTitle("Air pressure: 7.5 bar (5–7)")?.fields.description).toBe(
      "From the check «Start-up check»",
    );
  });

  it("a photo and words given to an item that ended up a Yes are not sent: no remark, no photo link", async () => {
    const rig = await createRig(2045, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    renderAt(rig, `/inspections/new?asset=${machine}`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    fireEvent.click(within(form).getByTestId("check-no-guard"));
    fireEvent.change(within(form).getByTestId("check-photo-guard"), {
      target: { files: [photoOf()] },
    });
    fireEvent.change(within(form).getByLabelText(/^What did you notice\?/), {
      target: { value: "Bent" },
    });
    fireEvent.click(within(form).getByTestId("check-yes-guard"));
    fireEvent.change(within(form).getByTestId("check-value-bar"), { target: { value: "6" } });
    fireEvent.click(screen.getByTestId("check-done"));
    expect((await screen.findByTestId("check-saved", {}, SLOW)).textContent).toBe(
      "Check saved · all Yes",
    );
    await waitFor(() => expect(inspectionsOf(rig)).toHaveLength(1));
    expect(remarksOf(rig)).toEqual([]);
    expect([...rig.authority.store.scan("attachment_link")]).toEqual([]);
    expect(await rig.db.pendingBlobs()).toHaveLength(0);
  });

  it("offline the remark, its photo link and the check queue in this order, with the photo's bytes once", async () => {
    const rig = await createRig(2043, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    renderAt(rig, `/inspections/new?asset=${machine}`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    rig.flags.offline = true;
    fireEvent.click(within(form).getByTestId("check-no-guard"));
    fireEvent.click(within(form).getByTestId("check-yes-fixed"));
    fireEvent.change(within(form).getByTestId("check-photo-guard"), {
      target: { files: [photoOf()] },
    });
    fireEvent.change(within(form).getByTestId("check-value-bar"), { target: { value: "6" } });
    fireEvent.click(screen.getByTestId("check-done"));
    await screen.findByTestId("check-saved", {}, SLOW);
    const pending = await rig.appPending();
    expect(pending.map((o) => [o.entity, o.kind])).toEqual([
      ["request", "create"],
      ["attachment_link", "append"],
      ["inspection", "append"],
    ]);
    expect(pending[0]?.payload).toMatchObject({ kind: "remark", title: "Guard intact?" });
    expect(pending[1]?.payload).toMatchObject({ entity: "request", kind: "photo" });
    expect(pending[1]?.payload.entity_id).toBe(pending[0]?.entity_id);
    const queued = (pending[2]?.payload.answers ?? []) as Array<{ remark_id?: string }>;
    expect(queued.find((a) => a.remark_id)?.remark_id).toBe(pending[0]?.entity_id);
    expect(await rig.db.pendingBlobs()).toHaveLength(1);
  });

  it("Still no: the next check's No on the same item adds a comment and the photo to the open remark — no second remark; once it is no longer new, a new one", async () => {
    const rig = await createRig(2044, "operator");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    // an earlier check (a colleague's) whose No made a remark that nobody has answered yet
    const remarkId = await olgasRemark(rig, machine, "Guard intact?");
    await seedCheck(rig, machine, 1, {
      at: rig.clock.now() - 3_600_000,
      answers: [
        {
          item_id: "guard",
          label: "Guard intact?",
          kind: "pass_fail",
          pass: false,
          remark_id: remarkId,
        },
      ],
    });
    const run = async (withPhoto: boolean) => {
      const view = renderAt(rig, `/inspections/new?asset=${machine}`);
      const form = await screen.findByTestId("check-form", {}, SLOW);
      fireEvent.click(within(form).getByTestId("check-no-guard"));
      fireEvent.click(within(form).getByTestId("check-yes-fixed"));
      fireEvent.change(within(form).getByTestId("check-value-bar"), { target: { value: "6" } });
      if (withPhoto) {
        fireEvent.change(within(form).getByTestId("check-photo-guard"), {
          target: { files: [photoOf()] },
        });
      }
      return { view, form };
    };

    const second = await run(true);
    await waitFor(() =>
      expect(within(second.form).getByTestId("check-still-guard").textContent).toBe(
        "Already reported — this adds to it.",
      ),
    );
    fireEvent.change(within(second.form).getByLabelText(/^What did you notice\?/), {
      target: { value: "Still bent" },
    });
    fireEvent.click(screen.getByTestId("check-done"));
    await screen.findByTestId("check-saved", {}, SLOW);
    await waitFor(() => expect(inspectionsOf(rig)).toHaveLength(2));
    // no second remark; a plain comment on the first, and the photo on it
    expect(remarksOf(rig)).toHaveLength(1);
    const comments = [...rig.authority.store.scan("comment")].filter(
      (c) => c.fields.entity_id === remarkId,
    );
    expect(comments).toHaveLength(1);
    expect(String(comments[0]?.fields.body)).toMatch(/^Still no — .+\nStill bent$/);
    expect(comments[0]?.fields.kind ?? null).toBeNull();
    expect(comments[0]?.fields.by).toBe(rig.person.actor_id);
    await waitFor(() =>
      expect(
        [...rig.authority.store.scan("attachment_link")].filter(
          (l) => l.fields.entity_id === remarkId,
        ),
      ).toHaveLength(1),
    );
    // the new check's answer names the same remark
    const newest = inspectionsOf(rig).find((r) => r.fields.by === rig.person.actor_id);
    const given = (newest?.fields.answers ?? []) as Array<{ item_id: string; remark_id?: string }>;
    expect(given.find((a) => a.item_id === "guard")?.remark_id).toBe(remarkId);
    second.view.unmount();

    // the mechanics answer the remark: it is not reused, the next No makes a new one
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("request", remarkId, "update", {
        status: "rejected",
        reject_reason: "Known",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    const third = await run(false);
    expect(within(third.form).queryByTestId("check-still-guard")).toBeNull();
    fireEvent.click(screen.getByTestId("check-done"));
    await screen.findByTestId("check-saved", {}, SLOW);
    await waitFor(() => expect(remarksOf(rig)).toHaveLength(2));
  });
});

describe("the manager's switch and select (contracts §170.4)", { timeout: SLOW_MS }, () => {
  it("the procedure's switch Operator check is off by default; ticking it and saving writes operator_check, unticking clears it", async () => {
    const rig = await createRig(2030, "manager");
    const proc = await seed(rig, "procedure", {
      site_id: SITE_1,
      title: "Start-up check",
      checklist: { version: 1, items: ITEMS },
    });
    renderAt(rig, `/procedures/${proc}`);
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    const box = within(form).getByLabelText("Operator check") as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(
      within(form).getByText(
        "Operators of the site see it and answer it from the scan. Only Yes / No and number items are asked.",
      ),
    ).toBeTruthy();
    fireEvent.click(box);
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fieldsOf(rig, "procedure", proc).operator_check).toBe(true));
    // the items are untouched, so the version stays
    expect((fieldsOf(rig, "procedure", proc).checklist as { version: number }).version).toBe(1);
    fireEvent.click(within(form).getByLabelText("Operator check"));
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fieldsOf(rig, "procedure", proc).operator_check).toBe(false));
  });

  it("a new procedure can be made a check at once; one that is not writes no operator_check at all", async () => {
    const rig = await createRig(2031, "manager");
    const view = renderAt(rig, "/procedures/new");
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Morning check" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(form).getByLabelText("Item 1"), { target: { value: "Guard intact?" } });
    fireEvent.click(within(form).getByLabelText("Operator check"));
    fireEvent.click(within(form).getByRole("button", { name: "Create procedure" }));
    await screen.findByRole("heading", { level: 1, name: "Morning check" }, SLOW);
    // the heading shows from the device's own view: wait for the authority to hold the row
    await waitFor(() => {
      const [made] = [...rig.authority.store.scan("procedure")];
      expect(made?.fields.operator_check).toBe(true);
    });
    view.unmount();

    const plain = renderAt(rig, "/procedures/new");
    const second = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    fireEvent.change(within(second).getByLabelText("Title"), { target: { value: "Plain list" } });
    fireEvent.click(within(second).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(second).getByLabelText("Item 1"), { target: { value: "Clean?" } });
    fireEvent.click(within(second).getByRole("button", { name: "Create procedure" }));
    await screen.findByRole("heading", { level: 1, name: "Plain list" }, SLOW);
    await waitFor(() => {
      const plainRow = [...rig.authority.store.scan("procedure")].find(
        (s) => s.fields.title === "Plain list",
      );
      expect(plainRow).toBeDefined();
      expect(plainRow?.fields.operator_check ?? false).toBe(false);
    });
    plain.unmount();
  });

  it("the machine form's select lists the site's and org-wide check procedures — live, active, switched on — and None", async () => {
    const rig = await createRig(2032, "manager");
    const own = await procedure(rig, { title: "Own check" });
    const org = await procedure(rig, { title: "Org check" }, null);
    await procedure(rig, { title: "Unmarked", operator_check: false });
    await procedure(rig, { title: "Retired", active: false });
    await seed(rig, "procedure", {
      site_id: SITE_2,
      title: "Other site",
      checklist: { version: 1, items: ITEMS },
      operator_check: true,
    });
    const machine = await press(rig);
    const view = renderAt(rig, `/assets/${machine}/edit`);
    const select = (await screen.findByTestId(
      "asset-check-procedure",
      {},
      SLOW,
    )) as HTMLSelectElement;
    expect(screen.getByLabelText(/^Operator check/)).toBe(select);
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "None",
      "Org check",
      "Own check",
    ]);
    expect(select.value).toBe("");
    // pick one and save: the machine names it
    fireEvent.change(select, { target: { value: own } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fieldsOf(rig, "asset", machine).check_procedure_id).toBe(own));
    view.unmount();

    // …and the form shows it picked; the org-wide one replaces it; None clears it
    renderAt(rig, `/assets/${machine}/edit`);
    const again = (await screen.findByTestId(
      "asset-check-procedure",
      {},
      SLOW,
    )) as HTMLSelectElement;
    await waitFor(() => expect(again.value).toBe(own));
    fireEvent.change(again, { target: { value: org } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fieldsOf(rig, "asset", machine).check_procedure_id).toBe(org));
  });

  it("None clears the machine's check; a check unmarked since stays listed as the current one", async () => {
    const rig = await createRig(2033, "manager");
    const proc = await procedure(rig, { title: "Own check" });
    const machine = await press(rig, proc);
    await change(rig, "procedure", proc, { operator_check: false });
    renderAt(rig, `/assets/${machine}/edit`);
    const select = (await screen.findByTestId(
      "asset-check-procedure",
      {},
      SLOW,
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe(proc));
    expect([...select.options].map((o) => o.textContent)).toEqual(["None", "Own check"]);
    fireEvent.change(select, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fieldsOf(rig, "asset", machine).check_procedure_id).toBeNull());
  });
});

describe("the check's page, History and feed (contracts §170.5)", { timeout: SLOW_MS }, () => {
  /** A remark by someone else, and a check whose No on `guard` made it, a reading out of limits on `bar`. */
  async function checkWithRemark(rig: Rig, machine: string) {
    const remarkId = await olgasRemark(rig, machine, "Guard intact?");
    const checkId = await seedCheck(rig, machine, 1, {
      at: rig.clock.now() - 600_000,
      answers: [
        {
          item_id: "guard",
          label: "Guard intact?",
          kind: "pass_fail",
          pass: false,
          remark_id: remarkId,
        },
        { item_id: "head", label: "Pump running?", kind: "pass_fail", pass: true },
        {
          item_id: "bar",
          label: "Air pressure",
          kind: "number",
          pass: true,
          value: 6,
          unit: "bar",
          min: 5,
          max: 7,
        },
      ],
    });
    return { remarkId, checkId };
  }

  it("every role of the site reads it: who, when, the machine, each answer and the remark a No made; the operator reads the name the check carries", async () => {
    for (const [seedNo, role] of [
      [2050, "operator"],
      [2051, "technician"],
      [2052, "viewer"],
      [2053, "manager"],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const proc = await procedure(rig);
      const machine = await press(rig, proc);
      const { remarkId, checkId } = await checkWithRemark(rig, machine);
      const view = renderAt(rig, `/inspections/${checkId}`);
      expect(
        await screen.findByRole("heading", { level: 1, name: "Check: Start-up check" }, SLOW),
        role,
      ).toBeTruthy();
      expect(screen.getByTestId("check-machine").textContent, role).toMatch(/^P-\d+ · Press 4$/);
      expect(screen.getByTestId("check-machine").querySelector("a")?.getAttribute("href")).toBe(
        `/assets/${machine}`,
      );
      // an operator holds no row of the runner's: the name the check carries; the others the row's
      const by = screen.getByTestId("check-by").textContent;
      if (role === "operator") expect(by).toBe("Olga");
      else expect(by).toBe(fieldsOf(rig, "person", rig.stand.system.actor.actor_id).name);
      expect(screen.getByTestId("check-result").textContent).toBe("1 No");
      expect(screen.getByTestId("check-at").textContent).not.toBe("—");
      const guard = screen.getByTestId("check-answer-guard");
      expect(guard.getAttribute("data-pass")).toBe("no");
      expect(guard.textContent).toContain("Guard intact?");
      expect(within(guard).getByText("No")).toBeTruthy();
      expect(screen.getByTestId("check-answer-head").getAttribute("data-pass")).toBe("yes");
      expect(within(screen.getByTestId("check-answer-head")).getByText("Yes")).toBeTruthy();
      const bar = screen.getByTestId("check-answer-bar");
      expect(bar.textContent).toContain("6 bar");
      expect(bar.textContent).toContain("5–7 bar");
      // the remark the No made: its number, linked, and where it stands
      const remark = screen.getByTestId("check-remark-guard");
      expect(remark.textContent, role).toMatch(/^REQ-\d+ · New$/);
      expect(remark.querySelector("a")?.getAttribute("href")).toBe(`/requests/${remarkId}`);
      expect(screen.queryByTestId("check-remark-bar")).toBeNull();
      expect(screen.queryByTestId("check-removed")).toBeNull();
      // only a manager or an administrator removes a check
      expect(screen.queryByTestId("check-remove") !== null, role).toBe(role === "manager");
      view.unmount();
    }
  });

  it("the remark's answer shows beside it: «Seen by …»", async () => {
    const rig = await createRig(2054, "technician");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    const { remarkId, checkId } = await checkWithRemark(rig, machine);
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("comment", system.newId(), "append", {
        entity: "request",
        entity_id: remarkId,
        body: "Seen",
        kind: "seen",
        by_name: "Rosa",
        by: system.actor.actor_id,
        at: rig.clock.now(),
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, `/inspections/${checkId}`);
    const note = await screen.findByTestId("check-remark-guard", {}, SLOW);
    // a technician reads the mechanic's person row; an operator's device would read «Rosa»
    const name = fieldsOf(rig, "person", rig.stand.system.actor.actor_id).name;
    await waitFor(() => expect(note.textContent).toContain(`Seen by ${name} · `), SLOW);
  });

  it("Remove this check asks first, retracts the row, goes back to the machine and takes the check out of «Last»; the page then says it was removed", async () => {
    const rig = await createRig(2055, "manager");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    const { checkId } = await checkWithRemark(rig, machine);
    const view = renderAt(rig, `/inspections/${checkId}`);
    fireEvent.click(await screen.findByTestId("check-remove", {}, SLOW));
    // asked first: nothing is written until the second tap
    expect(
      screen.getByText(
        "The check leaves the machine's story and the counts. The remarks it made stay with the mechanics.",
      ),
    ).toBeTruthy();
    expect(await rig.appPending()).toEqual([]);
    fireEvent.click(screen.getByTestId("check-remove-confirm"));
    // back on the machine's page
    await screen.findByTestId("asset-actions", {}, SLOW);
    await waitFor(() => {
      const rows = [...rig.authority.store.scan("inspection")];
      expect(rows.filter((r) => r.cls === "row" && r.fields.retracts === checkId)).toHaveLength(1);
      expect(rows.find((r) => r.entity_id === checkId)).toMatchObject({
        retracted_by: expect.any(String),
      });
    });
    expect(screen.queryByTestId("asset-check-last")).toBeNull();
    view.unmount();

    // the remark it made stays
    expect(remarksOf(rig)).toHaveLength(1);
    renderAt(rig, `/inspections/${checkId}`);
    expect((await screen.findByTestId("check-removed", {}, SLOW)).textContent).toBe(
      "This check was removed.",
    );
    expect(screen.queryByTestId("check-remove")).toBeNull();
  });

  it("a check that is not on the device says so", async () => {
    const rig = await createRig(2056, "technician");
    renderAt(rig, "/inspections/NOT-A-CHECK");
    expect(await screen.findByText("This check is not here", {}, SLOW)).toBeTruthy();
  });

  it("History lists the check as one line, Check, in the Work chip, linking to its page; the scan landing's story says Check · 1 No for every role of the site", async () => {
    for (const [seedNo, role] of [
      [2057, "technician"],
      [2058, "manager"],
      [2059, "operator"],
      [2060, "viewer"],
    ] as const) {
      const rig = await createRig(seedNo, role);
      const proc = await procedure(rig);
      const machine = await press(rig, proc);
      const { checkId } = await checkWithRemark(rig, machine);
      const landing = renderAt(rig, `/assets/${machine}?from=scan`);
      const story = await screen.findByTestId("landing-feed", {}, SLOW);
      const rows = within(story).getAllByTestId("feed-row");
      const row = rows.find((r) => r.getAttribute("data-kind") === "check");
      expect(row, role).toBeTruthy();
      const link = within(row as HTMLElement).getByTestId("feed-row-link");
      expect(link.textContent, role).toBe("Check · 1 No");
      expect(link.getAttribute("href")).toBe(`/inspections/${checkId}`);
      // who and the procedure's title
      expect((row as HTMLElement).textContent, role).toContain("Start-up check");
      landing.unmount();

      if (role === "operator") continue; // an operator's machine page is the landing alone
      const page = renderAt(rig, `/assets/${machine}`);
      const history = await screen.findByTestId("asset-history", {}, SLOW);
      const lines = within(history)
        .getAllByRole("listitem")
        .filter((li) => li.getAttribute("data-kind") === "check");
      expect(lines, role).toHaveLength(1);
      expect(lines[0]?.getAttribute("data-group")).toBe("work");
      expect(lines[0]?.textContent).toContain("Check");
      expect(lines[0]?.textContent).toContain("1 No");
      expect(
        within(lines[0] as HTMLElement)
          .getByRole("link")
          .getAttribute("href"),
      ).toBe(`/inspections/${checkId}`);
      page.unmount();
    }
  });

  it("a removed check leaves the story and the History, though the node reads it as live (the retract row says so)", async () => {
    const rig = await createRig(2061, "technician");
    const proc = await procedure(rig);
    const machine = await press(rig, proc);
    const { checkId } = await checkWithRemark(rig, machine);
    const { system } = rig.stand;
    const fields = fieldsOf(rig, "inspection", checkId);
    const { id: _id, by: _by, at: _at, ...copy } = fields;
    await pushAccepted(rig.authority, system, [
      await system.op("inspection", system.newId(), "retract", { ...copy, retracts: checkId }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, `/assets/${machine}`);
    const history = await screen.findByTestId("asset-history", {}, SLOW);
    await waitFor(() => expect(screen.queryByTestId("asset-check-procedure")).not.toBeNull(), SLOW);
    expect(
      within(history)
        .queryAllByRole("listitem")
        .filter((li) => li.getAttribute("data-kind") === "check"),
    ).toEqual([]);
    expect(screen.queryByTestId("asset-check-last")).toBeNull();
  });
});
