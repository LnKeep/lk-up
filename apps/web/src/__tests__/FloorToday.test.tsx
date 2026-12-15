// What the manager observes (contracts §169): «Today on the floor» on the manager's Home with the
// day's remarks, quick fixes and free tasks as links and the floor-only remarks as a number (from the
// route, never with words), «Repeated remarks» (three in 14 days, the form link by what the person
// can read), the same suggestion as a note on the machine's page, and nothing of it on a technician's
// Home; and, since contracts §170.5, the **Checks** row (checks run today and their No answers, no
// link, a removed check not counted) and, since §171.5, the **Checks asked** row (the moments of today
// at the machines whose check asks, on time and missed; no link; hidden when none was asked; never on
// an operator's, a technician's or a viewer's Home). The in-process authority is the real matrix;
// `fetch` answers the route.

import { quickFixIds, quickFixWrites, testkit } from "@lkup/sync";
import { render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 30_000;

/**
 * The clock of every test here: 10:00 UTC on 22 October 2026. «Today» is the machine's site day and the
 * rig's site is in UTC (`testkit`), while the fixtures are built minutes back from `Date.now()`; on the
 * real clock a washdown 20 minutes ago crossed UTC midnight (17:00 in Los Angeles, 20:00 in New York) and
 * left the day. Only `Date` is frozen, so timers, `waitFor` and the rig run as ever.
 */
const NOW = Date.UTC(2026, 9, 22, 10, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

/** What the route answers; `null` = offline. */
let figures: { today: number; machines: Record<string, number> } | null = null;
const calls: string[] = [];

function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      calls.push(String(input));
      if (String(input).includes("/api/floor-remarks")) {
        if (figures === null) throw new TypeError("offline");
        return new Response(
          JSON.stringify({
            sites: [{ site_id: SITE_1, date: "2026-10-22", ...figures }],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    }),
  );
}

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
/** A remark written by another operator, `daysAgo` days ago. */
async function remark(
  rig: Rig,
  assetId: string,
  title: string,
  extra: Record<string, unknown> = {},
  daysAgo = 0,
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
      title,
      description: null,
      status: "new",
      reporter_id: olga.actor.actor_id,
      reporter_name: "Olga",
      created_at: Date.now() - daysAgo * 86_400_000 - 1000,
      ...extra,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

async function seen(rig: Rig, remarkId: string): Promise<void> {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [
    await system.op("comment", system.newId(), "append", {
      entity: "request",
      entity_id: remarkId,
      body: "Seen",
      kind: "seen",
      by_name: "Rosa",
      by: system.actor.actor_id,
      at: Date.now(),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** A fix by the stand's system admin on the remark (or a quick fix without one), 30 minutes. */
async function fix(rig: Rig, assetId: string, remarkId: string | null): Promise<void> {
  const { system } = rig.stand;
  const now = Date.now();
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
    remark: remarkId === null ? null : { id: remarkId, floorOnly: true },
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
    // the app's node fills `by` / `at` on an append and `created_at` on a create
    const payload =
      w.kind === "append"
        ? { by: system.actor.actor_id, at: now, ...w.payload }
        : w.kind === "create"
          ? { created_at: now, ...w.payload }
          : w.payload;
    ops.push(await system.op(w.entity, w.entity_id ?? system.newId(), w.kind, payload));
  }
  await pushAccepted(rig.authority, system, ops);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** An operator's check by the stand's system admin: `no` answers are a No, one is a Yes. */
async function check(
  rig: Rig,
  assetId: string,
  no: number,
  at: number = Date.now() - 1000,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  const answers = [
    ...Array.from({ length: no }, (_, i) => ({
      item_id: `n${i}`,
      label: `Item ${i}`,
      kind: "pass_fail",
      pass: false,
    })),
    { item_id: "ok", label: "Fine?", kind: "pass_fail", pass: true },
  ];
  await pushAccepted(rig.authority, system, [
    await system.op("inspection", id, "append", {
      site_id: SITE_1,
      asset_id: assetId,
      title: "Start-up check",
      version: 1,
      answers,
      at,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** A manager's retract of a check: its copy naming it (the repo's shape). */
async function retract(rig: Rig, checkId: string): Promise<void> {
  const { system } = rig.stand;
  const fields = (rig.authority.store.get("inspection", checkId)?.fields ?? {}) as Record<
    string,
    unknown
  >;
  const { id: _id, by: _by, at: _at, ...copy } = fields;
  await pushAccepted(rig.authority, system, [
    await system.op("inspection", system.newId(), "retract", { ...copy, retracts: checkId }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

const home = (rig: Rig) =>
  render(
    <rig.App path="/">
      <DashboardPage />
    </rig.App>,
  );

describe("Today on the floor (contracts §169.1)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    figures = null;
    calls.length = 0;
    stubFetch();
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
  });

  it(
    "a manager's Home counts the day's remarks, quick fixes and free tasks, each a link, and the floor-only number",
    async () => {
      const rig = await createRig(710, "manager");
      const press = await asset(rig);
      const a = await remark(rig, press, "Belt squeaks");
      await remark(rig, press, "Guard is loose");
      await remark(rig, press, "Oil on the floor");
      await remark(rig, press, "Last week's", {}, 3); // not today: sent no, but still a remark
      await seen(rig, a);
      await fix(rig, press, null);
      await seedWorkOrder(rig, { title: "Nobody has this" });
      figures = { today: 2, machines: {} };
      home(rig);

      const block = await screen.findByTestId("home-floor", {}, SLOW);
      expect(within(block).getByRole("heading", { name: "Today on the floor" })).toBeTruthy();
      await waitFor(
        () => expect(within(block).getByTestId("floor-remarks").textContent).toContain("3 sent"),
        SLOW,
      );
      const remarks = within(block).getByTestId("floor-remarks");
      expect(remarks.textContent).toBe("Remarks3 sent · 1 seen · 0 fixed");
      expect(remarks.getAttribute("href")).toBe("/requests?kind=remark");
      const quick = within(block).getByTestId("floor-quick-fixes");
      expect(quick.textContent).toBe("Quick fixes1 · 30 min");
      expect(quick.getAttribute("href")).toBe("/work-orders?fix=quick&sort=-updated");
      const free = within(block).getByTestId("floor-free");
      // four remarks and the work order nobody has taken (a quick fix is done, not free)
      expect(free.textContent).toBe("Free tasks5");
      expect(free.getAttribute("href")).toBe("/free");
      // the floor-only number, from the route, with no link and no words
      const line = await within(block).findByTestId("floor-only-line", {}, SLOW);
      expect(line.textContent).toBe("2 floor-only remarks · text not shown");
      expect(line.querySelector("a")).toBeNull();
      expect(calls.filter((c) => c.includes("/api/floor-remarks")).length).toBeGreaterThan(0);
    },
    SLOW_MS,
  );

  it(
    "a remark fixed today counts as fixed, and the line says «remark» for one",
    async () => {
      const rig = await createRig(711, "manager");
      const press = await asset(rig);
      const r = await remark(rig, press, "Belt squeaks");
      await fix(rig, press, r);
      figures = { today: 1, machines: {} };
      home(rig);
      const block = await screen.findByTestId("home-floor", {}, SLOW);
      await waitFor(
        () =>
          expect(within(block).getByTestId("floor-remarks").textContent).toBe(
            "Remarks1 sent · 0 seen · 1 fixed",
          ),
        SLOW,
      );
      expect((await within(block).findByTestId("floor-only-line")).textContent).toBe(
        "1 floor-only remark · text not shown",
      );
    },
    SLOW_MS,
  );

  it(
    "offline, or with no floor-only remark, there is no floor-only line; the block stays",
    async () => {
      const rig = await createRig(712, "manager");
      home(rig);
      const block = await screen.findByTestId("home-floor", {}, SLOW);
      expect(within(block).getByTestId("floor-remarks").textContent).toBe(
        "Remarks0 sent · 0 seen · 0 fixed",
      );
      expect(within(block).getByTestId("floor-checks").textContent).toBe("Checks0 done · 0 No");
      await waitFor(() => expect(calls.length).toBeGreaterThan(0), SLOW);
      expect(screen.queryByTestId("floor-only-line")).toBeNull();
      expect(screen.queryByTestId("home-remark-repeats")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "Checks counts the operators' checks run today and their No answers, with no link; a removed check is not counted",
    async () => {
      const rig = await createRig(714, "manager");
      const press = await asset(rig);
      await check(rig, press, 1);
      await check(rig, press, 2);
      await check(rig, press, 0);
      // yesterday's does not count
      await check(rig, press, 3, Date.now() - 2 * 86_400_000);
      // run by mistake and taken back: the app's node opens on the database the rig pulled into
      // (since contracts §3.1 the mark on the target is stored with the retract row) and leaves it out
      const mistaken = await check(rig, press, 4);
      await retract(rig, mistaken);
      home(rig);
      const block = await screen.findByTestId("home-floor", {}, SLOW);
      await waitFor(
        () =>
          expect(within(block).getByTestId("floor-checks").textContent).toBe("Checks3 done · 3 No"),
        SLOW,
      );
      // a plain row, not a link
      expect(within(block).getByTestId("floor-checks").querySelector("a")).toBeNull();
      expect(within(block).getByTestId("floor-checks-figures").textContent).toBe("3 done · 3 No");
    },
    SLOW_MS,
  );

  it(
    "a technician's Home has no such block and asks the server nothing",
    async () => {
      const rig = await createRig(713, "technician");
      home(rig);
      await screen.findByTestId("assigned-to-me", {}, SLOW);
      expect(screen.queryByTestId("home-floor")).toBeNull();
      expect(calls.filter((c) => c.includes("/api/floor-remarks"))).toEqual([]);
    },
    SLOW_MS,
  );
});

/** The comment table's append the app's node would write, by the stand's system admin. */
async function appendRow(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "append", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const MIN = 60_000;

/** A machine whose check asks after a washdown and counts it missed after 5 minutes (the smallest N). */
async function washdownMachine(rig: Rig, moments: string[] | null = ["washdown_done"]) {
  const procedure = await seed(rig, "procedure", {
    site_id: SITE_1,
    title: "Start-up check",
    checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
    active: true,
    operator_check: true,
    ...(moments ? { check_when: { moments, since: 0, missed_min: 5 } } : {}),
  });
  return seed(rig, "asset", {
    site_id: SITE_1,
    name: "Press 4",
    code: `P-${++assetNo}`,
    check_procedure_id: procedure,
  });
}

/** A washdown recorded `minutesAgo` minutes ago. */
const washdown = (rig: Rig, assetId: string, minutesAgo: number) =>
  appendRow(rig, "comment", {
    entity: "asset",
    entity_id: assetId,
    body: "Washdown done",
    kind: "washdown",
    by: rig.stand.system.actor.actor_id,
    at: Date.now() - minutesAgo * MIN,
  });

/** Three washdowns: 20 min ago (no check in its 5 minutes: missed), 9 min ago (a check at 8 min: on time), 1 min ago (pending). */
async function threeWashdowns(rig: Rig): Promise<void> {
  const press = await washdownMachine(rig);
  await washdown(rig, press, 20);
  await washdown(rig, press, 9);
  await washdown(rig, press, 1);
  await check(rig, press, 0, Date.now() - 8 * MIN);
}

describe("Checks asked (contracts §171.5)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    figures = null;
    calls.length = 0;
    stubFetch();
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
  });

  it(
    "the manager's row says the moments of today, the ones done in time and the missed ones, with no link, through the persistence path",
    async () => {
      const rig = await createRig(730, "manager");
      await threeWashdowns(rig);
      home(rig);
      const block = await screen.findByTestId("home-floor", {}, SLOW);
      await waitFor(
        () =>
          expect(within(block).getByTestId("floor-checks-asked").textContent).toBe(
            "Checks asked3 · 1 on time · 1 missed",
          ),
        SLOW,
      );
      const row = within(block).getByTestId("floor-checks-asked");
      expect(row.querySelector("a")).toBeNull();
      expect(within(block).getByTestId("floor-checks-asked-figures").textContent).toBe(
        "3 · 1 on time · 1 missed",
      );
      // the Checks row beside it still counts the checks run: one
      expect(within(block).getByTestId("floor-checks").textContent).toBe("Checks1 done · 0 No");
    },
    SLOW_MS,
  );

  it(
    "nothing is asked, no row: a check that asks at no moment, or no washdown yet",
    async () => {
      const rig = await createRig(732, "manager");
      const byHand = await washdownMachine(rig, null);
      await washdown(rig, byHand, 20); // a washdown on a machine whose check asks at no moment
      await washdownMachine(rig); // a machine that asks after a washdown, none done
      home(rig);
      const block = await screen.findByTestId("home-floor", {}, SLOW);
      await waitFor(() => expect(within(block).getByTestId("floor-checks")).toBeTruthy(), SLOW);
      expect(screen.queryByTestId("floor-checks-asked")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "an operator, a technician and a viewer never see it: their Home has no such block, though their phone holds the same rows",
    async () => {
      for (const [seedNo, role, anchor] of [
        [733, "operator", "Scan a machine"],
        [734, "technician", "Scan"],
        [735, "viewer", "Viewer"],
      ] as const) {
        const rig = await createRig(seedNo, role);
        await threeWashdowns(rig);
        const view = home(rig);
        await screen.findByText(anchor, { exact: true }, SLOW);
        await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(0), SLOW);
        expect(screen.queryByTestId("home-floor"), role).toBeNull();
        expect(screen.queryByTestId("floor-checks-asked"), role).toBeNull();
        expect(screen.queryByText(/missed/), role).toBeNull();
        view.unmount();
        clearSessionToken();
      }
    },
    SLOW_MS * 3,
  );
});

/** A washdown run by the stand's system admin: `no` answers are a No (the first naming `remarkId`), one is a Yes. */
async function run(
  rig: Rig,
  assetId: string,
  no: number,
  remarkId: string | null = null,
  at: number = Date.now() - 1000,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  const answers = [
    ...Array.from({ length: no }, (_, i) => ({
      item_id: `n${i}`,
      label: `Item ${i}`,
      kind: "pass_fail",
      pass: false,
      ...(i === 0 && remarkId ? { remark_id: remarkId } : {}),
    })),
    { item_id: "ok", label: "Fine?", kind: "pass_fail", pass: true },
  ];
  await pushAccepted(rig.authority, system, [
    await system.op("inspection", id, "append", {
      site_id: SITE_1,
      asset_id: assetId,
      title: "Washdown checklist",
      version: 1,
      answers,
      kind: "washdown",
      at,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

describe("Washdowns (contracts §172.4)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    figures = null;
    calls.length = 0;
    stubFetch();
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
  });

  it(
    "the manager's row counts the washdowns of today and the runs with a No, with a list or without, no link; the No is a remark and counts once, in Remarks",
    async () => {
      const rig = await createRig(740, "manager");
      const withList = await asset(rig, "Filler 1");
      const without = await asset(rig, "Filler 2");
      // two washdowns today (one per machine) and one yesterday
      await washdown(rig, withList, 25);
      await washdown(rig, without, 30);
      await washdown(rig, without, 30 * 60);
      // the run of the first machine had a No: a remark by Olga, named in the run
      const r = await remark(rig, withList, "Guards in place");
      await run(rig, withList, 1, r, Date.now() - 25 * MIN);
      await run(rig, without, 0); // a run with all Yes is no «with a No»
      home(rig);
      const block = await screen.findByTestId("home-floor", {}, SLOW);
      await waitFor(
        () =>
          expect(within(block).getByTestId("floor-washdowns").textContent).toBe(
            "Washdowns2 washed · 1 with a No",
          ),
        SLOW,
      );
      expect(within(block).getByTestId("floor-washdowns-figures").textContent).toBe(
        "2 washed · 1 with a No",
      );
      expect(within(block).getByTestId("floor-washdowns").querySelector("a")).toBeNull();
      // the remark the No made is counted once, in Remarks; Checks no longer sees the runs
      expect(within(block).getByTestId("floor-remarks").textContent).toBe(
        "Remarks1 sent · 0 seen · 0 fixed",
      );
      expect(within(block).getByTestId("floor-checks").textContent).toBe("Checks0 done · 0 No");
      expect(screen.queryByTestId("floor-checks-asked")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "no washdown today, no row; yesterday's does not make one",
    async () => {
      const rig = await createRig(741, "manager");
      const press = await asset(rig);
      await washdown(rig, press, 30 * 60); // yesterday
      home(rig);
      const block = await screen.findByTestId("home-floor", {}, SLOW);
      await waitFor(() => expect(within(block).getByTestId("floor-checks")).toBeTruthy(), SLOW);
      expect(screen.queryByTestId("floor-washdowns")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "an operator, a technician and a viewer never see it, though their phone holds the same rows",
    async () => {
      for (const [seedNo, role, anchor] of [
        [742, "operator", "Scan a machine"],
        [743, "technician", "Scan"],
        [744, "viewer", "Viewer"],
      ] as const) {
        const rig = await createRig(seedNo, role);
        const press = await asset(rig);
        await washdown(rig, press, 30);
        await run(rig, press, 1);
        const view = home(rig);
        await screen.findByText(anchor, { exact: true }, SLOW);
        await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(0), SLOW);
        expect(screen.queryByTestId("home-floor"), role).toBeNull();
        expect(screen.queryByTestId("floor-washdowns"), role).toBeNull();
        view.unmount();
        clearSessionToken();
      }
    },
    SLOW_MS * 3,
  );
});

describe("Repeated remarks (contracts §169.4)", () => {
  beforeEach(async () => {
    await activateLocale("en");
    figures = null;
    calls.length = 0;
    stubFetch();
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
  });

  it(
    "three remarks on one machine in 14 days make a row that opens the form filled from the newest",
    async () => {
      const rig = await createRig(720, "manager");
      const press = await asset(rig);
      await remark(rig, press, "first", {}, 9);
      await remark(rig, press, "second", {}, 4);
      const newest = await remark(rig, press, "third", {}, 1);
      const other = await asset(rig, "Filler 3");
      await remark(rig, other, "only one", {}, 1);
      home(rig);
      const section = await screen.findByTestId("home-remark-repeats", {}, SLOW);
      const rows = within(section).getAllByTestId("remark-repeat-row");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.textContent).toContain("Press 4");
      expect(rows[0]?.textContent).toContain("3 remarks in 14 days");
      expect(
        within(rows[0] as HTMLElement)
          .getByRole("link")
          .getAttribute("href"),
      ).toBe(`/work-orders/new?remark=${newest}`);
    },
    SLOW_MS,
  );

  it(
    "the server's floor-only number completes the count, and the form is then the plain one on the machine",
    async () => {
      const rig = await createRig(721, "manager");
      const press = await asset(rig);
      await remark(rig, press, "first", {}, 4);
      await remark(rig, press, "second", {}, 1);
      figures = { today: 0, machines: { [press]: 1 } };
      home(rig);
      const section = await screen.findByTestId("home-remark-repeats", {}, SLOW);
      const row = within(section).getByTestId("remark-repeat-row");
      expect(row.textContent).toContain("3 remarks in 14 days");
      expect(within(row).getByRole("link").getAttribute("href")).toBe(
        `/work-orders/new?asset=${press}`,
      );
    },
    SLOW_MS,
  );

  it(
    "a work order made since the remarks answers them: no row",
    async () => {
      const rig = await createRig(722, "manager");
      const press = await asset(rig);
      await remark(rig, press, "first", {}, 4);
      await remark(rig, press, "second", {}, 3);
      await remark(rig, press, "third", {}, 2);
      await seedWorkOrder(rig, {
        title: "Fix the belt",
        asset_id: press,
        type: "corrective",
        created_at: Date.now() - 1000,
      });
      home(rig);
      await screen.findByTestId("home-floor", {}, SLOW);
      await waitFor(() => expect(calls.length).toBeGreaterThan(0), SLOW);
      expect(screen.queryByTestId("home-remark-repeats")).toBeNull();
    },
    SLOW_MS,
  );

  it(
    "the machine's page says it too, for a technician and a manager; the same link",
    async () => {
      for (const [seedNo, role] of [
        [723, "manager"],
        [724, "technician"],
      ] as const) {
        const rig = await createRig(seedNo, role);
        const press = await asset(rig);
        await remark(rig, press, "first", {}, 6);
        await remark(rig, press, "second", {}, 3);
        const newest = await remark(rig, press, "third", {}, 1);
        const view = render(
          <rig.App path={`/assets/${press}`}>
            <Routes>
              <Route path="/assets/:id" element={<AssetDetailPage />} />
            </Routes>
          </rig.App>,
        );
        const note = await screen.findByTestId("asset-remark-repeat", {}, SLOW);
        expect(note.textContent).toBe("3 remarks in 14 days — make a work order");
        expect(note.querySelector("a")?.getAttribute("href")).toBe(
          `/work-orders/new?remark=${newest}`,
        );
        view.unmount();
        clearSessionToken();
      }
    },
    SLOW_MS * 2,
  );

  it(
    "an operator's machine page has no note: they cannot make a work order",
    async () => {
      const rig = await createRig(725, "operator");
      const press = await asset(rig);
      for (const [n, days] of [
        ["a", 6],
        ["b", 3],
        ["c", 1],
      ] as const) {
        await remark(rig, press, n, {}, days);
      }
      render(
        <rig.App path={`/assets/${press}`}>
          <Routes>
            <Route path="/assets/:id" element={<AssetDetailPage />} />
          </Routes>
        </rig.App>,
      );
      await screen.findByTestId("asset", {}, SLOW);
      expect(screen.queryByTestId("asset-remark-repeat")).toBeNull();
    },
    SLOW_MS,
  );
});
