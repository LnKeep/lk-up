// Checks by moment (contracts §171, part 8a): the manager's «When to ask» on the procedure — the moments,
// `since` written only when the set changes —, **Washdown done** on the scan landing by role and by what
// the machine's check asks (none without a check or without the moment), what it writes (kind, by,
// `by_name`, body) and its offline queue, and the line «Check due: …» on the operator's tile and among
// the machine's facts, cleared by a check. The in-process authority is the real matrix. The shift
// moments are pure (`packages/schema/test/check-due.test.ts`, `lib/check-due.test.ts`): a rendered test
// would depend on the hour it runs at. Part 8b adds the manager's «Count a check missed after N min» (5–480,
// empty = 60, `since` kept when only N changes).

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { ProcedureDetailPage, ProcedureNewPage } from "../pages/ProcedurePage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 30_000;
const MIN = 60_000;

const ITEMS = [
  { id: "guard", label: "Guard intact?", kind: "pass_fail" },
  { id: "bar", label: "Air pressure", kind: "number", unit: "bar", min: 5, max: 7 },
];

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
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

/** A check procedure of the site asking at `moments` (none = by hand only) since `since`. */
const procedure = (rig: Rig, moments: string[] | null, extra: Record<string, unknown> = {}) =>
  seed(rig, "procedure", {
    site_id: SITE_1,
    title: "Start-up check",
    checklist: { version: 3, items: ITEMS },
    active: true,
    operator_check: true,
    ...(moments ? { check_when: { moments, since: 0 } } : {}),
    ...extra,
  });

let machines = 0;
const press = (rig: Rig, procedureId: string | null, extra: Record<string, unknown> = {}) =>
  seed(rig, "asset", {
    site_id: SITE_1,
    name: `Press ${++machines}`,
    code: `P-${machines}`,
    ...(procedureId ? { check_procedure_id: procedureId } : {}),
    ...extra,
  });

/** A stop of the machine that ended `endedAgo` minutes ago and lasted `minutes`. */
const stop = (rig: Rig, assetId: string, minutes: number, endedAgo = 1) =>
  seed(rig, "downtime_event", {
    site_id: SITE_1,
    asset_id: assetId,
    started_at: Date.now() - (minutes + endedAgo) * MIN,
    ended_at: Date.now() - endedAgo * MIN,
    reason: "breakdown",
  });

/** A check by someone else (the system admin), made now. */
async function seedCheck(rig: Rig, assetId: string): Promise<string> {
  return seed(
    rig,
    "inspection",
    {
      site_id: SITE_1,
      asset_id: assetId,
      title: "Start-up check",
      version: 3,
      answers: [{ item_id: "guard", label: "Guard intact?", kind: "pass_fail", pass: true }],
      by_name: "Olga",
    },
    "append",
  );
}

const fieldsOf = (rig: Rig, entity: string, id: string): Record<string, unknown> =>
  (rig.authority.store.get(entity, id)?.fields as Record<string, unknown> | undefined) ?? {};
const washdownsOf = (rig: Rig) =>
  [...rig.authority.store.scan("comment")].flatMap((s) =>
    s.cls === "row" && s.fields.kind === "washdown" ? [s] : [],
  );

/**
 * A rig whose clock is the real one, two minutes behind: a stamp is "a moment ago" for the screens, which
 * read `Date.now()` (each seeded record moves the stand's clock on by a second, so it stays behind).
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

describe("the manager's «When to ask» (contracts §171.2)", { timeout: SLOW_MS }, () => {
  it("shows under Operator check only while it is on: four moments and the hint; ticking two writes check_when with since = now", async () => {
    const rig = await rigAt(2101, "manager");
    const proc = await procedure(rig, null, { operator_check: false });
    renderAt(rig, `/procedures/${proc}`);
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    expect(within(form).queryByTestId("procedure-check-when")).toBeNull();
    fireEvent.click(within(form).getByLabelText("Operator check"));
    const group = await within(form).findByTestId("procedure-check-when");
    expect(within(group).getByText("When to ask")).toBeTruthy();
    expect([...group.querySelectorAll("label")].map((l) => l.textContent)).toEqual([
      "At shift start",
      "At shift end (in its last 60 min)",
      "After washdown",
      "After a stop (15 min or longer)",
    ]);
    expect(
      within(group).getByText(
        "Shift moments use the shifts of each machine's site (Settings → Shifts). Nothing waits for the check; a missed one is only counted.",
      ),
    ).toBeTruthy();
    for (const kind of ["shift_start", "shift_end", "washdown_done", "after_stop"]) {
      expect((within(group).getByTestId(`check-moment-${kind}`) as HTMLInputElement).checked).toBe(
        false,
      );
    }
    const before = Date.now();
    // ticked in any order: stored in the editor's order
    fireEvent.click(within(group).getByTestId("check-moment-after_stop"));
    fireEvent.click(within(group).getByTestId("check-moment-washdown_done"));
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fieldsOf(rig, "procedure", proc).operator_check).toBe(true));
    await waitFor(() => expect(fieldsOf(rig, "procedure", proc).check_when).toBeTruthy());
    const stored = fieldsOf(rig, "procedure", proc).check_when as {
      moments: string[];
      since: number;
      missed_min?: number;
    };
    expect(stored.moments).toEqual(["washdown_done", "after_stop"]);
    expect(stored.since).toBeGreaterThanOrEqual(before);
    expect(stored.since).toBeLessThanOrEqual(Date.now());
    expect(stored).not.toHaveProperty("missed_min");
    // the items are untouched, so the version stays
    expect((fieldsOf(rig, "procedure", proc).checklist as { version: number }).version).toBe(3);
  });

  it("`since` is written only when the set changes: an edit of the description keeps it, a changed set moves it, an emptied set is null", async () => {
    const rig = await rigAt(2102, "manager");
    const proc = await procedure(rig, ["washdown_done"], {
      check_when: { moments: ["washdown_done"], since: 1_700_000_000_000, missed_min: 30 },
    });
    renderAt(rig, `/procedures/${proc}`);
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    const group = await within(form).findByTestId("procedure-check-when");
    // the stored set shows; N shows in the shift end's words
    expect(
      (within(group).getByTestId("check-moment-washdown_done") as HTMLInputElement).checked,
    ).toBe(true);
    expect(within(group).getByText("At shift end (in its last 30 min)")).toBeTruthy();
    // a description change alone
    fireEvent.change(within(form).getByLabelText(/^Description/), { target: { value: "Daily" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fieldsOf(rig, "procedure", proc).description).toBe("Daily"));
    expect(fieldsOf(rig, "procedure", proc).check_when).toEqual({
      moments: ["washdown_done"],
      since: 1_700_000_000_000,
      missed_min: 30,
    });
    // a changed set: since = now, N kept
    const before = Date.now();
    fireEvent.click(within(group).getByTestId("check-moment-shift_start"));
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(
        (fieldsOf(rig, "procedure", proc).check_when as { moments: string[] }).moments,
      ).toEqual(["shift_start", "washdown_done"]),
    );
    const moved = fieldsOf(rig, "procedure", proc).check_when as {
      since: number;
      missed_min: number;
    };
    expect(moved.since).toBeGreaterThanOrEqual(before);
    expect(moved.missed_min).toBe(30);
    // all unticked: asked by hand only
    fireEvent.click(within(group).getByTestId("check-moment-shift_start"));
    fireEvent.click(within(group).getByTestId("check-moment-washdown_done"));
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fieldsOf(rig, "procedure", proc).check_when).toBeNull());
  });

  it("a new procedure can ask at once; one that asks at no moment writes no check_when at all", async () => {
    const rig = await rigAt(2103, "manager");
    const view = renderAt(rig, "/procedures/new");
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Morning check" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(form).getByLabelText("Item 1"), { target: { value: "Guard intact?" } });
    fireEvent.click(within(form).getByLabelText("Operator check"));
    fireEvent.click(within(form).getByTestId("check-moment-after_stop"));
    fireEvent.click(within(form).getByRole("button", { name: "Create procedure" }));
    await screen.findByRole("heading", { level: 1, name: "Morning check" }, SLOW);
    await waitFor(() => {
      const [made] = [...rig.authority.store.scan("procedure")];
      expect((made?.fields.check_when as { moments: string[] } | undefined)?.moments).toEqual([
        "after_stop",
      ]);
    });
    view.unmount();

    const plain = renderAt(rig, "/procedures/new");
    const second = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    fireEvent.change(within(second).getByLabelText("Title"), { target: { value: "Plain check" } });
    fireEvent.click(within(second).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(second).getByLabelText("Item 1"), { target: { value: "Clean?" } });
    fireEvent.click(within(second).getByLabelText("Operator check"));
    fireEvent.click(within(second).getByRole("button", { name: "Create procedure" }));
    await screen.findByRole("heading", { level: 1, name: "Plain check" }, SLOW);
    await waitFor(() => {
      const row = [...rig.authority.store.scan("procedure")].find(
        (s) => s.fields.title === "Plain check",
      );
      expect(row).toBeDefined();
      expect(row?.fields.check_when ?? null).toBeNull();
    });
    plain.unmount();
  });
});

describe("the manager's «Count a check missed after N min» (contracts §171.2, 8b)", {
  timeout: SLOW_MS,
}, () => {
  const SINCE = 1_700_000_000_000;

  it("shows under the moments while one is ticked, empty = 60; typing N writes missed_min and keeps since, clearing it drops it", async () => {
    const rig = await rigAt(2111, "manager");
    const proc = await procedure(rig, null, { operator_check: true });
    renderAt(rig, `/procedures/${proc}`);
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    const group = await within(form).findByTestId("procedure-check-when");
    // no moment ticked: no minutes to count
    expect(within(group).queryByTestId("check-missed-min")).toBeNull();
    fireEvent.click(within(group).getByTestId("check-moment-washdown_done"));
    const box = (await within(group).findByTestId("check-missed-min")) as HTMLInputElement;
    expect(box.value).toBe("");
    expect(box.placeholder).toBe("60");
    expect(box.closest("label")?.textContent).toBe("Count a check missed after  min");
    expect(box.type).toBe("number");
    // the shift end's words follow the box
    fireEvent.change(box, { target: { value: "45" } });
    expect(within(group).getByText("At shift end (in its last 45 min)")).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fieldsOf(rig, "procedure", proc).check_when).toBeTruthy());
    const first = fieldsOf(rig, "procedure", proc).check_when as {
      moments: string[];
      since: number;
      missed_min: number;
    };
    expect(first.moments).toEqual(["washdown_done"]);
    expect(first.missed_min).toBe(45);
    const stamped = first.since;
    expect(stamped).toBeGreaterThan(0);
    // N alone changes: `since` stays what it was written as
    fireEvent.change(box, { target: { value: "20" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(
        (fieldsOf(rig, "procedure", proc).check_when as { missed_min?: number }).missed_min,
      ).toBe(20),
    );
    expect(fieldsOf(rig, "procedure", proc).check_when).toEqual({
      moments: ["washdown_done"],
      since: stamped,
      missed_min: 20,
    });
    // cleared: back to the default, the key is gone
    fireEvent.change(box, { target: { value: "" } });
    expect(within(group).getByText("At shift end (in its last 60 min)")).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(fieldsOf(rig, "procedure", proc).check_when).toEqual({
        moments: ["washdown_done"],
        since: stamped,
      }),
    );
  });

  it("an existing N shows in the box; changing the moments moves since and keeps N; only a whole number from 5 to 480 is saved", async () => {
    const rig = await rigAt(2112, "manager");
    const proc = await procedure(rig, ["washdown_done"], {
      check_when: { moments: ["washdown_done"], since: SINCE, missed_min: 30 },
    });
    renderAt(rig, `/procedures/${proc}`);
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    const group = await within(form).findByTestId("procedure-check-when");
    const box = within(group).getByTestId("check-missed-min") as HTMLInputElement;
    expect(box.value).toBe("30");
    for (const bad of ["3", "4", "481", "500", "7.5", "-10", "0"]) {
      fireEvent.change(box, { target: { value: bad } });
      fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
      const message = await within(group).findByTestId("check-missed-min-error");
      expect(message.textContent, bad).toBe("Minutes: a whole number from 5 to 480.");
      expect(fieldsOf(rig, "procedure", proc).check_when, bad).toEqual({
        moments: ["washdown_done"],
        since: SINCE,
        missed_min: 30,
      });
    }
    // typing clears the message; the edges are fine
    fireEvent.change(box, { target: { value: "5" } });
    expect(within(group).queryByTestId("check-missed-min-error")).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(
        (fieldsOf(rig, "procedure", proc).check_when as { missed_min: number }).missed_min,
      ).toBe(5),
    );
    expect((fieldsOf(rig, "procedure", proc).check_when as { since: number }).since).toBe(SINCE);
    fireEvent.change(box, { target: { value: "480" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(
        (fieldsOf(rig, "procedure", proc).check_when as { missed_min: number }).missed_min,
      ).toBe(480),
    );
    // a changed set moves since and keeps N
    const before = Date.now();
    fireEvent.click(within(group).getByTestId("check-moment-after_stop"));
    fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(
        (fieldsOf(rig, "procedure", proc).check_when as { moments: string[] }).moments,
      ).toEqual(["washdown_done", "after_stop"]),
    );
    const moved = fieldsOf(rig, "procedure", proc).check_when as {
      since: number;
      missed_min: number;
    };
    expect(moved.since).toBeGreaterThanOrEqual(before);
    expect(moved.missed_min).toBe(480);
  });

  it("a new procedure writes the minutes with its moments; a bad number is not asked while no moment is ticked", async () => {
    const rig = await rigAt(2113, "manager");
    renderAt(rig, "/procedures/new");
    const form = await screen.findByRole("form", { name: "Procedure" }, SLOW);
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Night check" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(form).getByLabelText("Item 1"), { target: { value: "Guard intact?" } });
    fireEvent.click(within(form).getByLabelText("Operator check"));
    fireEvent.click(within(form).getByTestId("check-moment-shift_start"));
    fireEvent.change(within(form).getByTestId("check-missed-min"), { target: { value: "15" } });
    // untick and tick again: the box stays what was typed (the form's state, not the moment's)
    fireEvent.click(within(form).getByTestId("check-moment-shift_start"));
    expect(within(form).queryByTestId("check-missed-min")).toBeNull();
    fireEvent.click(within(form).getByTestId("check-moment-shift_start"));
    expect((within(form).getByTestId("check-missed-min") as HTMLInputElement).value).toBe("15");
    fireEvent.click(within(form).getByRole("button", { name: "Create procedure" }));
    await screen.findByRole("heading", { level: 1, name: "Night check" }, SLOW);
    await waitFor(() => {
      const made = [...rig.authority.store.scan("procedure")].find(
        (x) => x.fields.title === "Night check",
      );
      const when = made?.fields.check_when as
        | { moments: string[]; since: number; missed_min: number }
        | undefined;
      expect(when?.moments).toEqual(["shift_start"]);
      expect(when?.missed_min).toBe(15);
      expect(when?.since).toBeGreaterThan(0);
    });
  });
});

describe("Washdown done on the scan landing (contracts §171.4)", { timeout: SLOW_MS }, () => {
  it("operator: a fourth tile after Check the machine where the machine's check asks after a washdown — and none without a check, an unflagged one, no moments or other moments", async () => {
    const rig = await rigAt(2111, "operator");
    const asks = await procedure(rig, ["shift_start", "washdown_done"]);
    const machine = await press(rig, asks);
    const view = renderAt(rig, `/assets/${machine}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    const actions = within(landing).getByTestId("landing-actions");
    expect(
      [...actions.querySelectorAll("[data-testid]")].map((e) => e.getAttribute("data-testid")),
    ).toEqual(["landing-report", "landing-remark", "landing-check", "landing-washdown"]);
    expect(actions.getAttribute("data-count")).toBe("4");
    expect(within(actions).getByTestId("landing-washdown").textContent).toBe("Washdown done");
    view.unmount();

    const cases: Array<[string, () => Promise<string>, string]> = [
      ["no check attached", () => press(rig, null), "2"],
      [
        "a procedure unmarked since",
        async () => {
          const p = await procedure(rig, ["washdown_done"]);
          const id = await press(rig, p);
          const { system } = rig.stand;
          await pushAccepted(rig.authority, system, [
            await system.op("procedure", p, "update", { operator_check: false }),
          ]);
          rig.clock.advance(1000);
          await rig.loop.syncNow();
          return id;
        },
        "2",
      ],
      ["a check asked by hand only", async () => press(rig, await procedure(rig, null)), "3"],
      [
        "a check asked at other moments",
        async () => press(rig, await procedure(rig, ["shift_start", "shift_end", "after_stop"])),
        "3",
      ],
    ];
    for (const [why, make, count] of cases) {
      const id = await make();
      const shown = renderAt(rig, `/assets/${id}?from=scan`);
      const section = await screen.findByTestId("scan-landing", {}, SLOW);
      expect(within(section).getByTestId("landing-actions").getAttribute("data-count"), why).toBe(
        count,
      );
      expect(within(section).queryByTestId("landing-washdown"), why).toBeNull();
      shown.unmount();
    }
  });

  it("a press writes one comment as the operator — kind washdown, the words «Washdown done», their name — and the page says «Washdown recorded» and «Check due: after washdown» at once", async () => {
    const rig = await rigAt(2112, "operator");
    const machine = await press(rig, await procedure(rig, ["washdown_done"]));
    renderAt(rig, `/assets/${machine}?from=scan`);
    const tile = await screen.findByTestId("landing-washdown", {}, SLOW);
    const checkTile = screen.getByTestId("landing-check");
    expect(checkTile.getAttribute("data-due")).toBe("false");
    expect(screen.queryByTestId("landing-check-due")).toBeNull();
    fireEvent.click(tile);
    expect((await screen.findByTestId("washdown-saved", {}, SLOW)).textContent).toBe(
      "Washdown recorded",
    );
    expect((await screen.findByTestId("landing-check-due", {}, SLOW)).textContent).toBe(
      "Check due: after washdown",
    );
    expect(screen.getByTestId("landing-check").getAttribute("data-due")).toBe("true");
    await waitFor(() => expect(washdownsOf(rig)).toHaveLength(1));
    const [made] = washdownsOf(rig);
    expect(made?.fields).toMatchObject({
      entity: "asset",
      entity_id: machine,
      body: "Washdown done",
      kind: "washdown",
      by: rig.person.actor_id,
    });
    expect(typeof made?.fields.at).toBe("number");
    // the operator's own name rides along when the device holds it (a colleague reads it from the row)
    const name = made?.fields.by_name;
    expect(name === undefined || (typeof name === "string" && name !== "")).toBe(true);
    // it is no remark, no request, no work order and no notification
    expect([...rig.authority.store.scan("request")]).toEqual([]);
    expect([...rig.authority.store.scan("work_order")]).toEqual([]);
    expect([...rig.authority.store.scan("notification")]).toEqual([]);
    // the story of the machine says it, for the operator too
    const feed = await screen.findByTestId("landing-feed", {}, SLOW);
    const row = await within(feed).findByTestId("feed-row", {}, SLOW);
    expect(row.getAttribute("data-kind")).toBe("washdown");
    expect(row.textContent).toContain("Washdown done");
  });

  it("the line is there with the press, not at the next tick of the clock: a washdown stamped after the page was opened is «now» at once", async () => {
    const rig = await rigAt(2118, "operator");
    const machine = await press(rig, await procedure(rig, ["washdown_done"]));
    const opened = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: opened });
    renderAt(rig, `/assets/${machine}?from=scan`);
    const tile = await screen.findByTestId("landing-washdown", {}, SLOW);
    // half a minute later by the wall clock, a minute by the page's — the page's `now` was read at the open
    vi.setSystemTime(opened + 60_000);
    rig.clock.set(opened + 30_000);
    fireEvent.click(tile);
    expect((await screen.findByTestId("landing-check-due", {}, SLOW)).textContent).toBe(
      "Check due: after washdown",
    );
  });

  it("offline it queues: one pending comment append, and the line is there already; a second tap before it settles is the same press", async () => {
    const rig = await rigAt(2113, "operator");
    const machine = await press(rig, await procedure(rig, ["washdown_done"]));
    renderAt(rig, `/assets/${machine}?from=scan`);
    const tile = await screen.findByTestId("landing-washdown", {}, SLOW);
    rig.flags.offline = true;
    fireEvent.click(tile);
    fireEvent.click(tile);
    await screen.findByTestId("washdown-saved", {}, SLOW);
    expect((await screen.findByTestId("landing-check-due", {}, SLOW)).textContent).toBe(
      "Check due: after washdown",
    );
    const pending = await rig.appPending();
    expect(pending.map((o) => [o.entity, o.kind])).toEqual([["comment", "append"]]);
    expect(pending[0]?.payload).toMatchObject({
      entity: "asset",
      entity_id: machine,
      body: "Washdown done",
      kind: "washdown",
    });
    expect(washdownsOf(rig)).toEqual([]);
  });

  it("technician: the tile among the landing's actions; manager: a nav of its own; viewer: none", async () => {
    const technician = await rigAt(2114, "technician");
    const proc = await procedure(technician, ["washdown_done"]);
    const machine = await press(technician, proc);
    const tech = renderAt(technician, `/assets/${machine}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    const actions = within(landing).getByTestId("landing-actions");
    expect(
      [...actions.querySelectorAll("[data-testid]")].map((e) => e.getAttribute("data-testid")),
    ).toContain("landing-washdown");
    expect(within(actions).queryByTestId("landing-check")).toBeNull();
    fireEvent.click(within(actions).getByTestId("landing-washdown"));
    expect((await screen.findByTestId("washdown-saved", {}, SLOW)).textContent).toBe(
      "Washdown recorded",
    );
    await waitFor(() => expect(washdownsOf(technician)).toHaveLength(1));
    tech.unmount();

    const manager = await rigAt(2115, "manager");
    const managerMachine = await press(manager, await procedure(manager, ["washdown_done"]));
    const man = renderAt(manager, `/assets/${managerMachine}?from=scan`);
    const managerLanding = await screen.findByTestId("scan-landing", {}, SLOW);
    const managerActions = await within(managerLanding).findByTestId("landing-actions", {}, SLOW);
    expect(managerActions.getAttribute("data-count")).toBe("1");
    expect(within(managerActions).getByTestId("landing-washdown")).toBeTruthy();
    man.unmount();

    const viewer = await rigAt(2116, "viewer");
    const viewerMachine = await press(viewer, await procedure(viewer, ["washdown_done"]));
    renderAt(viewer, `/assets/${viewerMachine}?from=scan`);
    const viewerLanding = await screen.findByTestId("scan-landing", {}, SLOW);
    await waitFor(() => expect(within(viewerLanding).getByTestId("landing-actions")).toBeTruthy());
    expect(within(viewerLanding).queryByTestId("landing-washdown")).toBeNull();
  });

  it("a manager without the moment, or a machine without a check, sees no actions nav at all", async () => {
    const rig = await rigAt(2117, "manager");
    const machine = await press(rig, await procedure(rig, ["after_stop"]));
    renderAt(rig, `/assets/${machine}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(within(landing).queryByTestId("landing-actions")).toBeNull();
    expect(within(landing).queryByTestId("landing-washdown")).toBeNull();
  });
});

describe("«Check due: …» on the tile and among the facts (contracts §171.4)", {
  timeout: SLOW_MS,
}, () => {
  it("operator: a stop of 20 minutes that ended marks the tile and says «Check due: after a stop»; a stop under 15 minutes asks nothing; a check made after the stop began answers it", async () => {
    const rig = await rigAt(2121, "operator");
    const asks = await procedure(rig, ["after_stop"]);
    const long = await press(rig, asks);
    await stop(rig, long, 20);
    const view = renderAt(rig, `/assets/${long}?from=scan`);
    const line = await screen.findByTestId("landing-check-due", {}, SLOW);
    expect(line.textContent).toBe("Check due: after a stop");
    const tile = screen.getByTestId("landing-check");
    expect(tile.getAttribute("data-due")).toBe("true");
    expect(tile.contains(line)).toBe(true);
    view.unmount();

    const short = await press(rig, asks);
    await stop(rig, short, 10);
    const second = renderAt(rig, `/assets/${short}?from=scan`);
    await screen.findByTestId("landing-check", {}, SLOW);
    expect(screen.queryByTestId("landing-check-due")).toBeNull();
    expect(screen.getByTestId("landing-check").getAttribute("data-due")).toBe("false");
    second.unmount();

    const answered = await press(rig, asks);
    await stop(rig, answered, 20);
    await seedCheck(rig, answered);
    renderAt(rig, `/assets/${answered}?from=scan`);
    await screen.findByTestId("landing-check", {}, SLOW);
    expect(screen.queryByTestId("landing-check-due")).toBeNull();
  });

  it("a check clears the line, a late one too; «Last» is there under it once there is a check", async () => {
    const rig = await rigAt(2122, "operator");
    const machine = await press(rig, await procedure(rig, ["after_stop"]));
    await stop(rig, machine, 30, 10);
    const first = renderAt(rig, `/assets/${machine}?from=scan`);
    const line = await screen.findByTestId("landing-check-due", {}, SLOW);
    expect(line.textContent).toBe("Check due: after a stop");
    expect(screen.queryByTestId("landing-check-last")).toBeNull();
    first.unmount();
    await seedCheck(rig, machine);
    renderAt(rig, `/assets/${machine}?from=scan`);
    const last = await screen.findByTestId("landing-check-last", {}, SLOW);
    expect(last.textContent).toMatch(/^Last: .+ · Olga · all Yes$/);
    expect(screen.queryByTestId("landing-check-due")).toBeNull();
    expect(screen.getByTestId("landing-check").getAttribute("data-due")).toBe("false");
  });

  it("after a washdown and after a stop together: both kinds, oldest first, on one line", async () => {
    const rig = await rigAt(2123, "operator");
    const machine = await press(rig, await procedure(rig, ["washdown_done", "after_stop"]));
    await stop(rig, machine, 30, 20);
    renderAt(rig, `/assets/${machine}?from=scan`);
    expect((await screen.findByTestId("landing-check-due", {}, SLOW)).textContent).toBe(
      "Check due: after a stop",
    );
    fireEvent.click(await screen.findByTestId("landing-washdown", {}, SLOW));
    await waitFor(() =>
      expect(screen.getByTestId("landing-check-due").textContent).toBe(
        "Check due: after a stop, after washdown",
      ),
    );
  });

  it("technician: the line among the machine's facts under Operator check, with «since …»; gone after a check; a machine whose check asks nothing has none", async () => {
    const rig = await rigAt(2124, "technician");
    const machine = await press(rig, await procedure(rig, ["after_stop", "washdown_done"]));
    await stop(rig, machine, 25, 3);
    const first = renderAt(rig, `/assets/${machine}`);
    const line = await screen.findByTestId("asset-check-due", {}, SLOW);
    expect(line.textContent).toMatch(/^Check due: after a stop · since .+$/);
    expect(screen.getByTestId("asset-check-procedure").contains(line)).toBe(true);
    first.unmount();
    await seedCheck(rig, machine);
    renderAt(rig, `/assets/${machine}`);
    expect((await screen.findByTestId("asset-check-last", {}, SLOW)).textContent).toMatch(
      /^Last: /,
    );
    expect(screen.queryByTestId("asset-check-due")).toBeNull();
  });

  it("a machine whose check asks at no moment has no line, whatever happened", async () => {
    const rig = await rigAt(2126, "technician");
    const machine = await press(rig, await procedure(rig, null));
    await stop(rig, machine, 25, 3);
    renderAt(rig, `/assets/${machine}`);
    await screen.findByTestId("asset-check-procedure", {}, SLOW);
    expect(screen.queryByTestId("asset-check-due")).toBeNull();
  });

  it("a retracted washdown asks nothing", async () => {
    const rig = await rigAt(2125, "technician");
    const machine = await press(rig, await procedure(rig, ["washdown_done"]));
    const first = renderAt(rig, `/assets/${machine}?from=scan`);
    fireEvent.click(await screen.findByTestId("landing-washdown", {}, SLOW));
    await waitFor(() => expect(washdownsOf(rig)).toHaveLength(1));
    const [made] = washdownsOf(rig);
    expect((await screen.findByTestId("asset-check-due", {}, SLOW)).textContent).toMatch(
      /^Check due: after washdown · since /,
    );
    first.unmount();
    // the writer takes it back (from the rig's own node, which has pulled it)
    await rig.loop.syncNow();
    await rig.node.localWrite({
      entity: "comment",
      kind: "retract",
      payload: { retracts: made?.entity_id },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    renderAt(rig, `/assets/${machine}`);
    await screen.findByTestId("asset-check-procedure", {}, SLOW);
    expect(screen.queryByTestId("asset-check-due")).toBeNull();
  });
});
