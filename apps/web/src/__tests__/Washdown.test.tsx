// The washdown list and its run (contracts §172, part 9a): the manager's **Use it as** on the procedure and
// the **Washdown checklist** select on the machine's form; **Washdown done** on the scan landing — a link to
// the list where the machine has one, the one-press comment where it has none —, by role; the one-screen
// run (`/inspections/new?asset=…&kind=washdown`: one `writeMany` of the remarks, the run and the §171
// comment in that order, offline too); the run's page; and the line **Washdown left** on every role's scan —
// what clears it (Fixed, a work order, declined, deleted, a newer run saying Yes, a retracted run) and what
// does not (Seen). A run is no check: «Last» and the moments of §171 never see it. The in-process authority
// is the real matrix.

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
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 30_000;
const MIN = 60_000;

/** The crew's list: four Yes / No items. */
const LIST_ITEMS = [
  { id: "covers", label: "Covers closed", kind: "pass_fail" },
  { id: "guards", label: "Guards in place", kind: "pass_fail" },
  { id: "tags", label: "Tags removed", kind: "pass_fail" },
  { id: "water", label: "Water off", kind: "pass_fail" },
];
const CHECK_ITEMS = [{ id: "guard", label: "Guard intact?", kind: "pass_fail" }];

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
      </Routes>
    </rig.App>,
  );
}

/** A record created by the stand's system admin (someone else), pulled into the rig. */
async function seed(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
  kind: "create" | "append" = "create",
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** An update or delete by the system admin, pulled into the rig. */
async function change(
  rig: Rig,
  entity: string,
  id: string,
  payload: Record<string, unknown>,
  kind: "update" | "delete" = "update",
): Promise<void> {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [await system.op(entity, id, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** A retract row for the run `id`, written by the system admin (a full copy of the run plus `retracts`). */
async function retractRun(rig: Rig, id: string): Promise<void> {
  const { system } = rig.stand;
  const { id: _id, by: _by, at: _at, retracts: _r, ...copy } = fieldsOf(rig, "inspection", id);
  await pushAccepted(rig.authority, system, [
    await system.op("inspection", system.newId(), "retract", {
      ...copy,
      retracts: id,
      by: system.actor.actor_id,
      at: Date.now(),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** A washdown checklist (an Operator check procedure with `check_kind` washdown), of the site unless `site` says. */
const list = (rig: Rig, extra: Record<string, unknown> = {}, site: string | null = SITE_1) =>
  seed(rig, "procedure", {
    site_id: site,
    title: "Washdown checklist",
    checklist: { version: 2, items: LIST_ITEMS },
    active: true,
    operator_check: true,
    check_kind: "washdown",
    ...extra,
  });

/** The machine's own check, asking at `moments` (none = by hand only). */
const check = (rig: Rig, moments: string[] | null = null, extra: Record<string, unknown> = {}) =>
  seed(rig, "procedure", {
    site_id: SITE_1,
    title: "Start-up check",
    checklist: { version: 3, items: CHECK_ITEMS },
    active: true,
    operator_check: true,
    ...(moments ? { check_when: { moments, since: 0 } } : {}),
    ...extra,
  });

let machines = 0;
const filler = (rig: Rig, extra: Record<string, unknown> = {}) =>
  seed(rig, "asset", {
    site_id: SITE_1,
    name: `Filler ${++machines}`,
    code: `F-${machines}`,
    ...extra,
  });

const fieldsOf = (rig: Rig, entity: string, id: string): Record<string, unknown> =>
  (rig.authority.store.get(entity, id)?.fields as Record<string, unknown> | undefined) ?? {};
const rowsOf = (rig: Rig, entity: string) =>
  [...rig.authority.store.scan(entity)].flatMap((s) => (s.cls === "row" ? [s] : []));
const runsOf = (rig: Rig) => rowsOf(rig, "inspection").filter((s) => s.fields.kind === "washdown");
const washdownCommentsOf = (rig: Rig) =>
  rowsOf(rig, "comment").filter((s) => s.fields.kind === "washdown");
const remarksOf = (rig: Rig) =>
  [...rig.authority.store.scan("request")].filter((s) => s.fields.kind === "remark");

let writers = 0;
/** A remark written by another operator (Olga) — the system admin cannot write one as someone else. */
async function olgasRemark(rig: Rig, assetId: string, title: string): Promise<string> {
  const olga = await testkit.createTestNode({
    seed: 94_000 + writers++,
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

/**
 * A washdown run by someone else (the system admin) at `at`, one answer per item: the ids in `no` are No
 * answers, each naming the remark in `remarks`; the rest are Yes. Written without its comment, as an older
 * build or a retracted comment would leave it.
 */
async function seedRun(
  rig: Rig,
  assetId: string,
  at: number,
  no: Record<string, string> = {},
  extra: Record<string, unknown> = {},
): Promise<string> {
  return seed(
    rig,
    "inspection",
    {
      site_id: SITE_1,
      asset_id: assetId,
      title: "Washdown checklist",
      version: 2,
      answers: LIST_ITEMS.map((item) =>
        item.id in no
          ? {
              item_id: item.id,
              label: item.label,
              kind: "pass_fail",
              pass: false,
              remark_id: no[item.id],
            }
          : { item_id: item.id, label: item.label, kind: "pass_fail", pass: true },
      ),
      by_name: "Wes",
      kind: "washdown",
      at,
      ...extra,
    },
    "append",
  );
}

/** «Seen» by the stand's system admin ("Rosa") on a remark. */
async function seenByRosa(rig: Rig, remarkId: string): Promise<void> {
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
}

/**
 * A rig whose clock is the real one, two minutes behind: a stamp is «a moment ago» for the screens, which read
 * `Date.now()` (each seeded record moves the stand's clock on by a second, so it stays behind).
 */
async function rigAt(seedNo: number, role: "operator" | "technician" | "manager" | "viewer") {
  const rig = await createRig(seedNo, role);
  rig.clock.set(Date.now() - 2 * MIN);
  return rig;
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the manager's «Use it as» on the procedure (contracts §172.2)", {
  timeout: SLOW_MS,
}, () => {
  it("shows under Operator check only while it is on; a washdown checklist hides When to ask and the minutes, and writes check_kind", async () => {
    const rig = await rigAt(2601, "manager");
    const proc = await check(rig, ["washdown_done"], { operator_check: false });
    renderAt(rig, `/procedures/${proc}`);
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    expect(within(form).queryByTestId("procedure-check-kind")).toBeNull();
    fireEvent.click(within(form).getByLabelText("Operator check"));
    const group = await within(form).findByTestId("procedure-check-kind");
    expect(within(group).getByText("Use it as")).toBeTruthy();
    expect([...group.querySelectorAll("label")].map((l) => l.textContent)).toEqual([
      "The machine's check",
      "A washdown checklist",
    ]);
    expect(
      within(group).getByText(
        "The crew answers it at the machine on Washdown done. Every No goes to the mechanics as a remark.",
      ),
    ).toBeTruthy();
    // the machine's check by default, with its moments
    expect((within(group).getByTestId("check-kind-check") as HTMLInputElement).checked).toBe(true);
    expect((within(group).getByTestId("check-kind-washdown") as HTMLInputElement).checked).toBe(
      false,
    );
    expect(within(form).getByTestId("procedure-check-when")).toBeTruthy();
    // a list: the moments go away
    fireEvent.click(within(group).getByTestId("check-kind-washdown"));
    expect(within(form).queryByTestId("procedure-check-when")).toBeNull();
    expect(within(form).queryByTestId("check-missed-min")).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fieldsOf(rig, "procedure", proc).check_kind).toBe("washdown"));
    expect(fieldsOf(rig, "procedure", proc).operator_check).toBe(true);
    // the stored moments stay (a list asks nothing of them, and flipping back finds them)
    expect((fieldsOf(rig, "procedure", proc).check_when as { moments: string[] }).moments).toEqual([
      "washdown_done",
    ]);
    // flipping back writes null and the moments return
    fireEvent.click(within(group).getByTestId("check-kind-check"));
    expect(
      (
        within(await within(form).findByTestId("procedure-check-when")).getByTestId(
          "check-moment-washdown_done",
        ) as HTMLInputElement
      ).checked,
    ).toBe(true);
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fieldsOf(rig, "procedure", proc).check_kind).toBeNull());
  });

  it("a new procedure writes check_kind only for a list; a check writes none; an edit of the title alone does not touch it", async () => {
    const rig = await rigAt(2602, "manager");
    const view = renderAt(rig, "/procedures/new");
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Crew list" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(form).getByLabelText("Item 1"), { target: { value: "Covers closed" } });
    fireEvent.click(within(form).getByLabelText("Operator check"));
    fireEvent.click(within(form).getByTestId("check-kind-washdown"));
    fireEvent.click(within(form).getByRole("button", { name: "Create procedure" }));
    await screen.findByRole("heading", { level: 1, name: "Crew list" }, SLOW);
    const byTitle = (title: string) =>
      [...rig.authority.store.scan("procedure")].find((s) => s.fields.title === title);
    await waitFor(() => expect(byTitle("Crew list")?.fields.check_kind).toBe("washdown"));
    expect(byTitle("Crew list")?.fields.operator_check).toBe(true);
    view.unmount();

    const second = renderAt(rig, "/procedures/new");
    const plain = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    fireEvent.change(within(plain).getByLabelText("Title"), { target: { value: "Machine check" } });
    fireEvent.click(within(plain).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(plain).getByLabelText("Item 1"), { target: { value: "Clean?" } });
    fireEvent.click(within(plain).getByLabelText("Operator check"));
    fireEvent.click(within(plain).getByRole("button", { name: "Create procedure" }));
    await screen.findByRole("heading", { level: 1, name: "Machine check" }, SLOW);
    await waitFor(() => expect(byTitle("Machine check")).toBeDefined());
    expect(byTitle("Machine check")?.fields.check_kind).toBeUndefined();
    second.unmount();

    // an edit of the title keeps the kind
    const crew = byTitle("Crew list")?.entity_id as string;
    renderAt(rig, `/procedures/${crew}`);
    const edit = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    expect((within(edit).getByTestId("check-kind-washdown") as HTMLInputElement).checked).toBe(
      true,
    );
    fireEvent.change(within(edit).getByLabelText("Title"), { target: { value: "Crew list 2" } });
    fireEvent.click(within(edit).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fieldsOf(rig, "procedure", crew).title).toBe("Crew list 2"));
    expect(fieldsOf(rig, "procedure", crew).check_kind).toBe("washdown");
  });
});

describe("the two selects on the machine's form (contracts §172.2)", { timeout: SLOW_MS }, () => {
  it("Operator check offers the machine's checks only and Washdown checklist the lists only; picking writes the column", async () => {
    const rig = await rigAt(2611, "manager");
    const own = await check(rig);
    const crew = await list(rig);
    const orgWide = await list(rig, { title: "Washdown, every site" }, null);
    await list(rig, { title: "Not a list now", operator_check: false });
    const machine = await filler(rig);
    const view = renderAt(rig, `/assets/${machine}/edit`);
    const checkSelect = (await screen.findByTestId(
      "asset-check-procedure",
      {},
      SLOW,
    )) as HTMLSelectElement;
    const washSelect = screen.getByTestId("asset-washdown-procedure") as HTMLSelectElement;
    const titles = (select: HTMLSelectElement) => [...select.options].map((o) => o.textContent);
    expect(titles(checkSelect)).toEqual(["None", "Start-up check"]);
    expect(titles(washSelect)).toEqual(["None", "Washdown checklist", "Washdown, every site"]);
    expect(screen.getByText("The crew answers it on Washdown done.")).toBeTruthy();
    fireEvent.change(washSelect, { target: { value: crew } });
    fireEvent.change(checkSelect, { target: { value: own } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fieldsOf(rig, "asset", machine).washdown_procedure_id).toBe(crew));
    expect(fieldsOf(rig, "asset", machine).check_procedure_id).toBe(own);
    view.unmount();

    // the form shows both picked; the org-wide list replaces the site's
    renderAt(rig, `/assets/${machine}/edit`);
    const again = (await screen.findByTestId(
      "asset-washdown-procedure",
      {},
      SLOW,
    )) as HTMLSelectElement;
    await waitFor(() => expect(again.value).toBe(crew));
    fireEvent.change(again, { target: { value: orgWide } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(fieldsOf(rig, "asset", machine).washdown_procedure_id).toBe(orgWide),
    );
  });

  it("the current list stays listed after it was unmarked; None clears it; with no list at all the hint says where to make one", async () => {
    const rig = await rigAt(2612, "manager");
    const crew = await list(rig);
    const machine = await filler(rig, { washdown_procedure_id: crew });
    const view = renderAt(rig, `/assets/${machine}/edit`);
    const washSelect = (await screen.findByTestId(
      "asset-washdown-procedure",
      {},
      SLOW,
    )) as HTMLSelectElement;
    await waitFor(() => expect(washSelect.value).toBe(crew));
    // unmarked meanwhile: it is no longer offered, but the machine keeps it and the select still shows it
    view.unmount();
    await change(rig, "procedure", crew, { check_kind: null });
    const second = renderAt(rig, `/assets/${machine}/edit`);
    const kept = (await screen.findByTestId(
      "asset-washdown-procedure",
      {},
      SLOW,
    )) as HTMLSelectElement;
    await waitFor(() => expect(kept.value).toBe(crew));
    expect([...kept.options].map((o) => o.textContent)).toEqual(["None", "Washdown checklist"]);
    fireEvent.change(kept, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fieldsOf(rig, "asset", machine).washdown_procedure_id).toBeNull());
    second.unmount();

    const bare = await rigAt(2613, "manager");
    const other = await filler(bare);
    renderAt(bare, `/assets/${other}/edit`);
    await screen.findByTestId("asset-washdown-procedure", {}, SLOW);
    expect(
      screen.getByText(
        "Use a procedure as a washdown checklist first (Procedures, Operator check).",
      ),
    ).toBeTruthy();
  });
});

describe("a list removed since stays on the machine's form (contracts §172.2)", {
  timeout: SLOW_MS,
}, () => {
  it("the form still lists a deleted list as the machine's current one", async () => {
    const rig = await rigAt(2614, "manager");
    const crew = await list(rig);
    const machine = await filler(rig, { washdown_procedure_id: crew });
    await change(rig, "procedure", crew, { deleted_at: Date.now() }, "delete");
    renderAt(rig, `/assets/${machine}/edit`);
    const select = (await screen.findByTestId(
      "asset-washdown-procedure",
      {},
      SLOW,
    )) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe(crew));
    expect([...select.options].map((o) => o.textContent)).toEqual(["None", "Washdown checklist"]);
  });
});

describe("Washdown done on the scan landing (contracts §172.3)", { timeout: SLOW_MS }, () => {
  it("operator: where the machine has a list the tile is a link to it with the list's title, even when the check asks at no moment — after Check the machine, as the fourth tile", async () => {
    const rig = await rigAt(2621, "operator");
    const crew = await list(rig);
    const own = await check(rig);
    const machine = await filler(rig, { check_procedure_id: own, washdown_procedure_id: crew });
    renderAt(rig, `/assets/${machine}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    const actions = within(landing).getByTestId("landing-actions");
    expect(
      [...actions.querySelectorAll("[data-testid]")].map((e) => e.getAttribute("data-testid")),
    ).toEqual([
      "landing-report",
      "landing-remark",
      "landing-check",
      "landing-washdown",
      "landing-washdown-list",
    ]);
    expect(actions.getAttribute("data-count")).toBe("4");
    const tile = within(actions).getByTestId("landing-washdown");
    expect(tile.tagName).toBe("A");
    expect(tile.getAttribute("href")).toBe(`/inspections/new?asset=${machine}&kind=washdown`);
    expect(tile.textContent).toBe("Washdown doneWashdown checklist");
    expect(within(tile).getByTestId("landing-washdown-list").textContent).toBe(
      "Washdown checklist",
    );
    // nothing was written by looking
    expect(await rig.appPending()).toEqual([]);
  });

  it("a machine with no list: the tile is there only where the check asks after a washdown, and then one press writes the comment as before; an unmarked or inactive list is no list", async () => {
    const rig = await rigAt(2622, "operator");
    // no list, a check that asks after a washdown: the old one-press tile (a button)
    const asks = await check(rig, ["washdown_done"]);
    const plain = await filler(rig, { check_procedure_id: asks });
    const view = renderAt(rig, `/assets/${plain}?from=scan`);
    const tile = await screen.findByTestId("landing-washdown", {}, SLOW);
    expect(tile.tagName).toBe("BUTTON");
    expect(tile.textContent).toBe("Washdown done");
    fireEvent.click(tile);
    expect((await screen.findByTestId("washdown-saved", {}, SLOW)).textContent).toBe(
      "Washdown recorded",
    );
    await waitFor(() => expect(washdownCommentsOf(rig)).toHaveLength(1));
    expect(runsOf(rig)).toEqual([]);
    view.unmount();

    // no list and a check that asks at no washdown moment: no tile
    const none = await filler(rig, { check_procedure_id: await check(rig, ["shift_start"]) });
    const second = renderAt(rig, `/assets/${none}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(within(landing).queryByTestId("landing-washdown")).toBeNull();
    second.unmount();

    // a list that was unmarked, one that went inactive and one turned into a check are no list (the
    // authority took each when it was a list; the entry hides, nothing is refused later)
    for (const patch of [{ operator_check: false }, { active: false }, { check_kind: null }]) {
      const id = await list(rig);
      const machine = await filler(rig, { washdown_procedure_id: id });
      await change(rig, "procedure", id, patch);
      const shown = renderAt(rig, `/assets/${machine}?from=scan`);
      const section = await screen.findByTestId("scan-landing", {}, SLOW);
      expect(within(section).queryByTestId("landing-washdown"), JSON.stringify(patch)).toBeNull();
      shown.unmount();
    }
  });

  it("technician and manager get the tile (a link) among their actions; a viewer does not", async () => {
    for (const [seedNo, role, shown] of [
      [2623, "technician", true],
      [2624, "manager", true],
      [2625, "viewer", false],
    ] as const) {
      const rig = await rigAt(seedNo, role);
      const crew = await list(rig);
      const machine = await filler(rig, { washdown_procedure_id: crew });
      const view = renderAt(rig, `/assets/${machine}?from=scan`);
      const landing = await screen.findByTestId("scan-landing", {}, SLOW);
      expect(landing.getAttribute("data-role")).toBe(role);
      const tile = within(landing).queryByTestId("landing-washdown");
      expect(tile !== null, role).toBe(shown);
      if (tile) {
        expect(tile.getAttribute("href"), role).toBe(
          `/inspections/new?asset=${machine}&kind=washdown`,
        );
      }
      view.unmount();
    }
  });
});

describe("the run: one screen, one batch (contracts §172.1 d, §172.3)", {
  timeout: SLOW_MS,
}, () => {
  /** Answers every item Yes but the guards, which is a No with a few words. */
  async function answer(form: HTMLElement) {
    fireEvent.click(within(form).getByTestId("check-yes-covers"));
    fireEvent.click(within(form).getByTestId("check-no-guards"));
    fireEvent.click(within(form).getByTestId("check-yes-tags"));
    fireEvent.click(within(form).getByTestId("check-yes-water"));
  }

  it("the screen is headed Washdown: <title>; Done waits for every item; a No offers its words; Done writes the remark, the run and the comment, and the scan says «1 left»", async () => {
    const rig = await rigAt(2631, "operator");
    const crew = await list(rig);
    const asks = await check(rig, ["washdown_done"]);
    const machine = await filler(rig, { check_procedure_id: asks, washdown_procedure_id: crew });
    renderAt(rig, `/inspections/new?asset=${machine}&kind=washdown`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Washdown: Washdown checklist",
    );
    expect(form.getAttribute("aria-label")).toBe("Washdown done");
    for (const item of LIST_ITEMS) {
      expect(within(form).getByTestId(`check-item-${item.id}`).textContent).toContain(item.label);
    }
    // Done waits until every item has an answer
    expect((screen.getByTestId("check-done") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("check-hint").textContent).toBe("Answer every item");
    await answer(form);
    fireEvent.change(within(form).getByLabelText(/^What did you notice\?/), {
      target: { value: "Guard is off" },
    });
    expect((screen.getByTestId("check-done") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("check-done"));

    // back on the machine: «Washdown recorded · 1 left», and no «Check saved»
    expect((await screen.findByTestId("washdown-saved", {}, SLOW)).textContent).toBe(
      "Washdown recorded · 1 left",
    );
    expect(screen.queryByTestId("check-saved")).toBeNull();
    await waitFor(() => expect(runsOf(rig)).toHaveLength(1));
    await waitFor(() => expect(washdownCommentsOf(rig)).toHaveLength(1));
    await waitFor(() => expect(remarksOf(rig)).toHaveLength(1));
    const [run] = runsOf(rig);
    const [comment] = washdownCommentsOf(rig);
    const [remark] = remarksOf(rig);
    expect(run?.fields).toMatchObject({
      kind: "washdown",
      site_id: SITE_1,
      asset_id: machine,
      title: "Washdown checklist",
      version: 2,
      by: rig.person.actor_id,
    });
    expect((run?.fields.answers as unknown[] | undefined)?.length).toBe(4);
    // the comment is the §171 one, 1 ms after the run, by the same person
    expect(comment?.fields).toMatchObject({
      entity: "asset",
      entity_id: machine,
      kind: "washdown",
      body: "Washdown done",
      by: rig.person.actor_id,
    });
    expect(Number(comment?.fields.at)).toBe(Number(run?.fields.at) + 1);
    // the remark: the item's words, the runner's words, the washdown list's description otherwise
    expect(remark?.fields).toMatchObject({
      kind: "remark",
      floor_only: false,
      asset_id: machine,
      title: "Guards in place",
      description: "Guard is off",
      status: "new",
      reporter_id: rig.person.actor_id,
    });
    const answers = run?.fields.answers as Array<{ item_id: string; remark_id?: string }>;
    expect(answers.find((a) => a.item_id === "guards")?.remark_id).toBe(remark?.entity_id);
    // the due line comes at once (the comment answers §171's «after washdown» as it always did), and the
    // run is no check: «Last» stays unwritten
    expect((await screen.findByTestId("landing-check-due", {}, SLOW)).textContent).toBe(
      "Check due: after washdown",
    );
    expect(screen.queryByTestId("landing-check-last")).toBeNull();
    // and the line of what is left
    const left = await screen.findByTestId("washdown-left", {}, SLOW);
    expect(within(left).getByText("Washdown left")).toBeTruthy();
    expect(within(left).getByTestId("washdown-left-item").textContent).toBe("Guards in place");
    expect(within(left).getByTestId("washdown-left-item").getAttribute("href")).toBe(
      `/requests/${remark?.entity_id}`,
    );
    // one line in the machine's story, not two
    const feed = screen
      .getAllByTestId("feed-row")
      .filter((r) => r.getAttribute("data-kind") === "washdown");
    expect(feed).toHaveLength(1);
    expect(feed[0]?.textContent).toMatch(/Washdown done.*1 No/);
  });

  it("all Yes: the run and the comment, no remark; the scan says «all Yes» and has no line of what is left", async () => {
    const rig = await rigAt(2632, "technician");
    const crew = await list(rig);
    const machine = await filler(rig, { washdown_procedure_id: crew });
    renderAt(rig, `/inspections/new?asset=${machine}&kind=washdown`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    for (const item of LIST_ITEMS)
      fireEvent.click(within(form).getByTestId(`check-yes-${item.id}`));
    fireEvent.click(screen.getByTestId("check-done"));
    expect((await screen.findByTestId("washdown-saved", {}, SLOW)).textContent).toBe(
      "Washdown recorded · all Yes",
    );
    await waitFor(() => expect(runsOf(rig)).toHaveLength(1));
    await waitFor(() => expect(washdownCommentsOf(rig)).toHaveLength(1));
    expect(remarksOf(rig)).toEqual([]);
    expect(screen.queryByTestId("washdown-left")).toBeNull();
  });

  it("offline the remark, the run and the comment queue in this order and the comment sits 1 ms after the run", async () => {
    const rig = await rigAt(2633, "operator");
    const crew = await list(rig);
    const machine = await filler(rig, { washdown_procedure_id: crew });
    renderAt(rig, `/inspections/new?asset=${machine}&kind=washdown`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    rig.flags.offline = true;
    await answer(form);
    fireEvent.click(screen.getByTestId("check-done"));
    await screen.findByTestId("washdown-saved", {}, SLOW);
    const pending = await rig.appPending();
    expect(pending.map((o) => [o.entity, o.kind])).toEqual([
      ["request", "create"],
      ["inspection", "append"],
      ["comment", "append"],
    ]);
    expect(pending[0]?.payload).toMatchObject({
      kind: "remark",
      title: "Guards in place",
      description: "From the washdown checklist «Washdown checklist»",
    });
    expect(pending[1]?.payload).toMatchObject({ kind: "washdown", title: "Washdown checklist" });
    expect(pending[2]?.payload).toMatchObject({ kind: "washdown", entity: "asset" });
    expect(Number(pending[2]?.payload.at)).toBe(Number(pending[1]?.payload.at) + 1);
    // the line of what is left comes from the replica at once, offline
    expect((await screen.findByTestId("washdown-left-item", {}, SLOW)).textContent).toBe(
      "Guards in place",
    );
  });

  it("«Already reported» compares runs with runs: a check in between changes nothing, and the second run adds a comment to the open remark", async () => {
    const rig = await rigAt(2634, "operator");
    const crew = await list(rig);
    const machine = await filler(rig, { washdown_procedure_id: crew });
    const remarkId = await olgasRemark(rig, machine, "Guards in place");
    await seedRun(rig, machine, Date.now() - 3 * 60 * MIN, { guards: remarkId });
    // a later check with a Yes on the same words, which a washdown must not take for the last one
    await seed(
      rig,
      "inspection",
      {
        site_id: SITE_1,
        asset_id: machine,
        title: "Start-up check",
        version: 3,
        answers: [{ item_id: "guards", label: "Guards in place", kind: "pass_fail", pass: true }],
        at: Date.now() - 60 * MIN,
      },
      "append",
    );
    renderAt(rig, `/inspections/new?asset=${machine}&kind=washdown`);
    const form = await screen.findByTestId("check-form", {}, SLOW);
    await answer(form);
    await waitFor(() =>
      expect(within(form).getByTestId("check-still-guards").textContent).toBe(
        "Already reported — this adds to it.",
      ),
    );
    fireEvent.click(screen.getByTestId("check-done"));
    await screen.findByTestId("washdown-saved", {}, SLOW);
    await waitFor(() => expect(runsOf(rig)).toHaveLength(2));
    // no second remark: a plain «Still no» comment on the first
    expect(remarksOf(rig)).toHaveLength(1);
    const stillNo = rowsOf(rig, "comment").filter(
      (c) => c.fields.entity_id === remarkId && c.fields.kind == null,
    );
    expect(stillNo).toHaveLength(1);
    expect(String(stillNo[0]?.fields.body)).toMatch(/^Still no — /);
  });

  it("no list, no run: the screen says so; a viewer sees it but cannot record", async () => {
    const rig = await rigAt(2635, "operator");
    const bare = await filler(rig);
    const view = renderAt(rig, `/inspections/new?asset=${bare}&kind=washdown`);
    expect(
      await screen.findByText("This machine has no washdown checklist", {}, SLOW),
    ).toBeTruthy();
    expect(screen.queryByTestId("check-form")).toBeNull();
    view.unmount();

    const viewer = await rigAt(2636, "viewer");
    const crew = await list(viewer);
    const machine = await filler(viewer, { washdown_procedure_id: crew });
    renderAt(viewer, `/inspections/new?asset=${machine}&kind=washdown`);
    expect(await screen.findByText("View only", {}, SLOW)).toBeTruthy();
    expect(screen.getByText("You can see this machine but not record its washdown.")).toBeTruthy();
    expect(screen.queryByTestId("check-form")).toBeNull();
  });
});

describe("Washdown left on the scan (contracts §172.1 e, §172.3)", { timeout: SLOW_MS }, () => {
  /** A machine with a list whose newest run left a No on «Guards in place» (an open remark of Olga's). */
  async function left(rig: Rig) {
    const crew = await list(rig);
    const machine = await filler(rig, { washdown_procedure_id: crew });
    const remarkId = await olgasRemark(rig, machine, "Guards in place");
    const runId = await seedRun(rig, machine, Date.now() - 30 * MIN, { guards: remarkId });
    return { machine, remarkId, runId };
  }

  it("every role's landing has it while the newest run's No is a new remark: the item's words link to the remark", async () => {
    for (const [seedNo, role] of [
      [2641, "operator"],
      [2642, "technician"],
      [2643, "manager"],
      [2644, "viewer"],
    ] as const) {
      const rig = await rigAt(seedNo, role);
      const { machine, remarkId } = await left(rig);
      const view = renderAt(rig, `/assets/${machine}?from=scan`);
      const landing = await screen.findByTestId("scan-landing", {}, SLOW);
      const line = await within(landing).findByTestId("washdown-left", {}, SLOW);
      expect(within(line).getAllByTestId("washdown-left-row"), role).toHaveLength(1);
      const item = within(line).getByTestId("washdown-left-item");
      expect(item.textContent, role).toBe("Guards in place");
      expect(item.getAttribute("href"), role).toBe(`/requests/${remarkId}`);
      // above the role's own part of the landing
      expect(
        line.compareDocumentPosition(within(landing).getByTestId("landing-actions")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        role,
      ).not.toBe(0);
      view.unmount();
    }
  });

  it("Seen does not clear it: the row says «Seen by Rosa» and stays", async () => {
    const rig = await rigAt(2645, "operator");
    const { machine, remarkId } = await left(rig);
    await seenByRosa(rig, remarkId);
    renderAt(rig, `/assets/${machine}?from=scan`);
    const answer = await screen.findByTestId("washdown-left-answer", {}, SLOW);
    expect(answer.textContent).toMatch(/^Seen by Rosa · /);
    expect(screen.getByTestId("washdown-left-item").textContent).toBe("Guards in place");
  });

  it("it goes when the remark leaves new — Fixed (a work order), declined, deleted — and not before", async () => {
    const rig = await rigAt(2646, "operator");
    const { machine, remarkId } = await left(rig);
    const open = async () => {
      const view = renderAt(rig, `/assets/${machine}?from=scan`);
      await screen.findByTestId("scan-landing", {}, SLOW);
      return view;
    };
    // Seen is not enough
    await seenByRosa(rig, remarkId);
    let view = await open();
    expect(await screen.findByTestId("washdown-left", {}, SLOW)).toBeTruthy();
    view.unmount();
    // Fixed: the remark becomes a work order
    const wo = await seedWorkOrder(rig, { asset_id: machine, title: "Guards back on" });
    await change(rig, "request", remarkId, { status: "accepted", work_order_id: wo });
    view = await open();
    expect(screen.queryByTestId("washdown-left")).toBeNull();
    view.unmount();

    // declined
    const other = await rigAt(2647, "technician");
    const declined = await left(other);
    await change(other, "request", declined.remarkId, {
      status: "rejected",
      reject_reason: "Known",
    });
    const second = renderAt(other, `/assets/${declined.machine}?from=scan`);
    await screen.findByTestId("scan-landing", {}, SLOW);
    expect(screen.queryByTestId("washdown-left")).toBeNull();
    second.unmount();

    // deleted
    const gone = await rigAt(2648, "manager");
    const deleted = await left(gone);
    await change(gone, "request", deleted.remarkId, { deleted_at: Date.now() }, "delete");
    renderAt(gone, `/assets/${deleted.machine}?from=scan`);
    await screen.findByTestId("scan-landing", {}, SLOW);
    expect(screen.queryByTestId("washdown-left")).toBeNull();
  });

  it("a newer run that answers the item Yes ends it; one that says No again keeps it; a retracted newest run falls back to the one before", async () => {
    const rig = await rigAt(2649, "operator");
    const { machine } = await left(rig);
    const open = async () => {
      const view = renderAt(rig, `/assets/${machine}?from=scan`);
      await screen.findByTestId("scan-landing", {}, SLOW);
      return view;
    };
    let view = await open();
    expect((await screen.findByTestId("washdown-left-item", {}, SLOW)).textContent).toBe(
      "Guards in place",
    );
    view.unmount();
    // a newer run, all Yes: nothing is left
    const newer = await seedRun(rig, machine, Date.now() - 10 * MIN);
    view = await open();
    expect(screen.queryByTestId("washdown-left")).toBeNull();
    view.unmount();
    // someone takes the newer run back (a retract row naming it): the older run's open No is the newest again
    await retractRun(rig, newer);
    view = await open();
    expect((await screen.findByTestId("washdown-left-item", {}, SLOW)).textContent).toBe(
      "Guards in place",
    );
    view.unmount();

    // a newer run with the same No names the same remark and keeps the line
    const again = await rigAt(2650, "operator");
    const fixture = await left(again);
    await seedRun(again, fixture.machine, Date.now() - 5 * MIN, { guards: fixture.remarkId });
    renderAt(again, `/assets/${fixture.machine}?from=scan`);
    expect((await screen.findByTestId("washdown-left-item", {}, SLOW)).textContent).toBe(
      "Guards in place",
    );
    expect(screen.getAllByTestId("washdown-left-row")).toHaveLength(1);
  });

  it("a check's No is not «left»: only a washdown run makes the line, and a machine with no run has none", async () => {
    const rig = await rigAt(2651, "operator");
    const machine = await filler(rig, { check_procedure_id: await check(rig) });
    const remarkId = await olgasRemark(rig, machine, "Guard intact?");
    await seed(
      rig,
      "inspection",
      {
        site_id: SITE_1,
        asset_id: machine,
        title: "Start-up check",
        version: 3,
        answers: [
          {
            item_id: "guard",
            label: "Guard intact?",
            kind: "pass_fail",
            pass: false,
            remark_id: remarkId,
          },
        ],
        at: Date.now() - 20 * MIN,
      },
      "append",
    );
    renderAt(rig, `/assets/${machine}?from=scan`);
    await screen.findByTestId("scan-landing", {}, SLOW);
    // the check shows as «Last»; the washdown line is not drawn
    expect((await screen.findByTestId("landing-check-last", {}, SLOW)).textContent).toMatch(
      /1 No$/,
    );
    expect(screen.queryByTestId("washdown-left")).toBeNull();
  });
});

describe("a run is no check (contracts §172.1 c)", { timeout: SLOW_MS }, () => {
  it("«Last» skips a run, and a run answers no moment: the due line stays until a real check, which clears it", async () => {
    const rig = await rigAt(2661, "operator");
    const crew = await list(rig);
    const asks = await check(rig, ["washdown_done"]);
    const machine = await filler(rig, { check_procedure_id: asks, washdown_procedure_id: crew });
    // a washdown by a colleague 10 minutes ago, with its run just before it
    const at = Date.now() - 10 * MIN;
    await seedRun(rig, machine, at - 1);
    await seed(
      rig,
      "comment",
      {
        entity: "asset",
        entity_id: machine,
        body: "Washdown done",
        kind: "washdown",
        by_name: "Wes",
        by: rig.stand.system.actor.actor_id,
        at,
      },
      "append",
    );
    // …and a run after it, ten minutes ago still: the old reader would have called it the check after the washdown
    await seedRun(rig, machine, at + 5_000);
    const view = renderAt(rig, `/assets/${machine}?from=scan`);
    expect((await screen.findByTestId("landing-check-due", {}, SLOW)).textContent).toBe(
      "Check due: after washdown",
    );
    // the tile of the check has no «Last» (no check was ever made)
    expect(screen.queryByTestId("landing-check-last")).toBeNull();
    view.unmount();

    // a real check clears the line and is «Last»
    await seed(
      rig,
      "inspection",
      {
        site_id: SITE_1,
        asset_id: machine,
        title: "Start-up check",
        version: 3,
        answers: [{ item_id: "guard", label: "Guard intact?", kind: "pass_fail", pass: true }],
        by_name: "Olga",
        at: Date.now() - 2 * MIN,
      },
      "append",
    );
    renderAt(rig, `/assets/${machine}?from=scan`);
    await screen.findByTestId("landing-check-last", {}, SLOW);
    expect(screen.queryByTestId("landing-check-due")).toBeNull();
    expect(screen.getByTestId("landing-check-last").textContent).toMatch(/Olga · all Yes$/);
  });
});

describe("the run's page (contracts §172.3)", { timeout: SLOW_MS }, () => {
  it("reads «Washdown: <title>»; Remove, for a manager, retracts the run with its kind and keeps the comment and the remark", async () => {
    const rig = await rigAt(2671, "manager");
    const crew = await list(rig);
    const machine = await filler(rig, { washdown_procedure_id: crew });
    const remarkId = await olgasRemark(rig, machine, "Guards in place");
    const at = Date.now() - 5 * MIN;
    const runId = await seedRun(rig, machine, at, { guards: remarkId });
    await seed(
      rig,
      "comment",
      {
        entity: "asset",
        entity_id: machine,
        body: "Washdown done",
        kind: "washdown",
        by_name: "Wes",
        by: rig.stand.system.actor.actor_id,
        at: at + 1,
      },
      "append",
    );
    const view = renderAt(rig, `/inspections/${runId}`);
    expect((await screen.findByRole("heading", { level: 1 }, SLOW)).textContent).toBe(
      "Washdown: Washdown checklist",
    );
    expect(screen.getByTestId("check-result").textContent).toBe("1 No");
    expect(screen.getByTestId("check-remark-guards")).toBeTruthy();
    fireEvent.click(screen.getByTestId("check-remove"));
    expect(
      screen.getByText(
        "The checklist's answers are taken back. The washdown record and the remarks it made stay.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("check-remove-confirm"));
    await screen.findByTestId("asset-actions", {}, SLOW);
    await waitFor(() => {
      const retract = rowsOf(rig, "inspection").find((r) => r.fields.retracts === runId);
      expect(retract?.fields.kind).toBe("washdown");
    });
    // the comment and the remark stay; the line of what is left goes with the run
    expect(washdownCommentsOf(rig)).toHaveLength(1);
    expect(fieldsOf(rig, "request", remarkId).status).toBe("new");
    view.unmount();
    renderAt(rig, `/assets/${machine}?from=scan`);
    await screen.findByTestId("scan-landing", {}, SLOW);
    expect(screen.queryByTestId("washdown-left")).toBeNull();
  });
});
