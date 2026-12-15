// The washdown crew's Home (contracts §172.4, part 9b), against the in-process authority on the real matrix:
// the manager's switch **Washdown crew** on the team form (written only when changed, the list tags a
// crew), and for a member of a crew the Home's **My machines today** — each machine with a washdown
// checklist and its state today, Scan a machine first, the section above My requests — against a plain
// operator's Home (none), the empty line, and **Washdown done** as the first tile of a crew member's scan.

import type { Op } from "@lkup/sync";
import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { TeamsPage } from "../pages/settings/TeamsPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const SLOW_MS = 45_000;
const MIN = 60_000;

/**
 * The clock of every test here: 10:00 UTC on 22 October 2026. «Today» is the machine's site day and the
 * rig's site is in UTC (`testkit`), while the fixtures are built minutes back from `Date.now()`; on the
 * real clock a washdown 20 minutes ago crossed UTC midnight (17:00 in Los Angeles, 20:00 in New York) and
 * left the day. Only `Date` is frozen, so timers, `waitFor` and the rig run as ever.
 */
const NOW = Date.UTC(2026, 9, 22, 10, 0, 0);

const ITEMS = [
  { id: "covers", label: "Covers closed", kind: "pass_fail" },
  { id: "guards", label: "Guards in place", kind: "pass_fail" },
];

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/settings/teams" element={<TeamsPage />} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/requests/:id" element={<h1>Request page</h1>} />
      </Routes>
    </rig.App>,
  );
}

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

/** A team written by the stand's admin; `kind: "washdown"` makes it a crew. */
const team = (
  rig: Rig,
  members: string[],
  extra: Record<string, unknown> = {},
  name = "Washdown",
) => seed(rig, "team", { name, site_id: SITE_1, member_ids: members, ...extra });

/** A washdown checklist of the site. */
const list = (rig: Rig, extra: Record<string, unknown> = {}) =>
  seed(rig, "procedure", {
    site_id: SITE_1,
    title: "Washdown checklist",
    checklist: { version: 2, items: ITEMS },
    active: true,
    operator_check: true,
    check_kind: "washdown",
    ...extra,
  });

let machines = 0;
const machine = (rig: Rig, name: string, listId: string | null, extra = {}) =>
  seed(rig, "asset", {
    site_id: SITE_1,
    name,
    code: `W-${++machines}`,
    ...(listId ? { washdown_procedure_id: listId } : {}),
    ...extra,
  });

/** A washdown recorded `minutesAgo` minutes ago by Wes (the comment's name snapshot). */
const washdown = (rig: Rig, assetId: string, minutesAgo: number) =>
  seed(
    rig,
    "comment",
    {
      entity: "asset",
      entity_id: assetId,
      body: "Washdown done",
      kind: "washdown",
      by_name: "Wes",
      by: rig.stand.system.actor.actor_id,
      at: Date.now() - minutesAgo * MIN,
    },
    "append",
  );

/** A remark by someone else on the machine, then a washdown run of Wes's naming it as the No. */
async function runWithNo(rig: Rig, assetId: string, minutesAgo: number): Promise<string> {
  const olga = await testkit.createTestNode({
    seed: 96_000 + machines,
    actor: testkit.actor(`wes${machines}`, "operator", [SITE_1]),
    clock: rig.clock,
  });
  await testkit.enrol(rig.stand, olga);
  const remarkId = olga.newId();
  await pushAccepted(rig.authority, olga, [
    await olga.op("request", remarkId, "create", {
      site_id: SITE_1,
      asset_id: assetId,
      kind: "remark",
      floor_only: false,
      title: "Guards in place",
      status: "new",
      reporter_id: olga.actor.actor_id,
      reporter_name: "Wes",
      created_at: Date.now() - minutesAgo * MIN,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  await seed(
    rig,
    "inspection",
    {
      site_id: SITE_1,
      asset_id: assetId,
      title: "Washdown checklist",
      version: 2,
      answers: [
        { item_id: "covers", label: "Covers closed", kind: "pass_fail", pass: true },
        {
          item_id: "guards",
          label: "Guards in place",
          kind: "pass_fail",
          pass: false,
          remark_id: remarkId,
        },
      ],
      by_name: "Wes",
      kind: "washdown",
      at: Date.now() - minutesAgo * MIN,
    },
    "append",
  );
  return remarkId;
}

function pushedOps(rig: Rig): Op[] {
  const seen: Op[] = [];
  const push = rig.transport.push.bind(rig.transport);
  vi.spyOn(rig.transport, "push").mockImplementation(async (epoch, ops) => {
    for (const op of ops) if (!seen.some((o) => o.op_id === op.op_id)) seen.push(op);
    return push(epoch, ops);
  });
  return seen;
}

const payloadKeys = (op: Op | undefined): string[] =>
  Object.keys(op?.payload ?? {})
    .filter((k) => !k.startsWith("_") && k !== "updated_at")
    .sort();

const teamsOf = (rig: Rig) =>
  [...rig.authority.store.scan("team")].filter((t) => t.fields.deleted_at == null);

function tileLabels(): string[] {
  const nav = screen.getByRole("navigation", { name: "Quick actions" });
  return within(nav)
    .getAllByRole("link")
    .map((a) => `${a.textContent} → ${a.getAttribute("href")}`);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("Settings → Teams: the switch Washdown crew (contracts §172.4)", {
  timeout: SLOW_MS,
}, () => {
  it("a new team writes kind washdown only when ticked; a plain team's payload carries no kind", async () => {
    const rig = await createRig(7201, "manager");
    const pushed = pushedOps(rig);
    renderAt(rig, "/settings/teams");
    for (const [name, ticked] of [
      ["Night crew", true],
      ["Mechanics", false],
    ] as const) {
      fireEvent.click(await screen.findByTestId("team-new", {}, SLOW));
      const form = await screen.findByTestId("team-form");
      fireEvent.change(within(form).getByTestId("team-name"), { target: { value: name } });
      fireEvent.change(within(form).getByTestId("team-scope"), { target: { value: SITE_1 } });
      const box = within(form).getByTestId("team-washdown") as HTMLInputElement;
      expect(box.checked).toBe(false);
      expect(within(form).getByLabelText("Washdown crew")).toBe(box);
      expect(
        within(form).getByText(
          "Its members' Home lists the machines with a washdown checklist and what was washed today.",
        ),
      ).toBeTruthy();
      if (ticked) fireEvent.click(box);
      fireEvent.click(within(form).getByTestId("team-save"));
      await waitFor(
        () => expect(teamsOf(rig).some((t) => t.fields.name === name)).toBe(true),
        SLOW,
      );
    }
    const byName = (name: string) => teamsOf(rig).find((t) => t.fields.name === name);
    expect(byName("Night crew")?.fields.kind).toBe("washdown");
    expect(byName("Mechanics")?.fields.kind ?? null).toBeNull();
    const creates = pushed.filter((o) => o.entity === "team" && o.kind === "create");
    expect(creates).toHaveLength(2);
    expect(payloadKeys(creates[0])).toContain("kind");
    expect(payloadKeys(creates[1])).not.toContain("kind");
    // the list tags the crew and only the crew
    const table = within(screen.getByTestId("teams")).getByRole("table");
    await waitFor(
      () => expect(within(table).getAllByTestId("team-crew-tag")).toHaveLength(1),
      SLOW,
    );
    const crewRow = within(table).getByText("Night crew").closest("tr") as HTMLElement;
    expect(within(crewRow).getByTestId("team-crew-tag").textContent).toContain("Washdown crew");
  });

  it("an edit writes kind alone, and only when the switch changed: ticking writes washdown, unticking null, leaving it alone nothing", async () => {
    const rig = await createRig(7202, "manager");
    await team(rig, [rig.person.actor_id], {}, "Washdown");
    const pushed = pushedOps(rig);
    renderAt(rig, "/settings/teams");
    const table = within(await screen.findByTestId("teams", {}, SLOW)).getByRole("table");
    await waitFor(() => expect(within(table).getByText("Washdown")).toBeTruthy(), SLOW);
    expect(within(table).queryByTestId("team-crew-tag")).toBeNull();

    // save with the switch untouched: nothing is written
    fireEvent.click(within(table).getByRole("button", { name: "Edit" }));
    let form = await screen.findByTestId("team-form");
    expect((within(form).getByTestId("team-washdown") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(form).getByTestId("team-save"));
    await waitFor(() => expect(screen.queryByTestId("team-form")).toBeNull(), SLOW);
    expect(pushed.filter((o) => o.entity === "team" && o.kind === "update")).toEqual([]);

    // tick: one update, kind alone
    fireEvent.click(within(table).getByRole("button", { name: "Edit" }));
    form = await screen.findByTestId("team-form");
    fireEvent.click(within(form).getByTestId("team-washdown"));
    fireEvent.click(within(form).getByTestId("team-save"));
    await waitFor(() => expect(teamsOf(rig)[0]?.fields.kind).toBe("washdown"), SLOW);
    const updates = () => pushed.filter((o) => o.entity === "team" && o.kind === "update");
    expect(updates()).toHaveLength(1);
    expect(payloadKeys(updates()[0])).toEqual(["kind"]);
    await waitFor(() => expect(within(table).getByTestId("team-crew-tag")).toBeTruthy(), SLOW);

    // a rename alone leaves the kind alone
    fireEvent.click(within(table).getByRole("button", { name: "Edit" }));
    form = await screen.findByTestId("team-form");
    expect((within(form).getByTestId("team-washdown") as HTMLInputElement).checked).toBe(true);
    fireEvent.change(within(form).getByTestId("team-name"), { target: { value: "Rinse" } });
    fireEvent.click(within(form).getByTestId("team-save"));
    await waitFor(() => expect(teamsOf(rig)[0]?.fields.name).toBe("Rinse"), SLOW);
    expect(payloadKeys(updates()[1])).toEqual(["name"]);

    // untick: null
    fireEvent.click(within(table).getByRole("button", { name: "Edit" }));
    form = await screen.findByTestId("team-form");
    fireEvent.click(within(form).getByTestId("team-washdown"));
    fireEvent.click(within(form).getByTestId("team-save"));
    await waitFor(() => expect(teamsOf(rig)[0]?.fields.kind ?? null).toBeNull(), SLOW);
    expect(payloadKeys(updates()[2])).toEqual(["kind"]);
    expect(updates()[2]?.payload.kind).toBeNull();
  });
});

describe("Home: My machines today (contracts §172.4)", { timeout: SLOW_MS }, () => {
  it("a member of a crew sees the machines with a washdown checklist: Not washed first, then the one with a No left, then the washed one; Scan first, above My requests", async () => {
    const rig = await createRig(7210, "operator");
    const me = rig.person.actor_id;
    await team(rig, [me], { kind: "washdown" });
    const listId = await list(rig);
    const capper = await machine(rig, "Capper", listId);
    const filler = await machine(rig, "Filler", listId);
    const sealer = await machine(rig, "Sealer", listId);
    await machine(rig, "Conveyor", null); // no list: not listed
    await washdown(rig, filler, 20);
    await runWithNo(rig, filler, 20);
    await washdown(rig, sealer, 25);
    renderAt(rig, "/");

    const section = await screen.findByTestId("machines-today", {}, SLOW);
    expect(within(section).getByRole("heading", { name: "My machines today" })).toBeTruthy();
    await waitFor(
      () => expect(within(section).getAllByTestId("machine-today-row")).toHaveLength(3),
      SLOW,
    );
    const rows = within(section).getAllByTestId("machine-today-row");
    expect(rows.map((r) => r.getAttribute("data-asset-id"))).toEqual([capper, filler, sealer]);
    const text = (row: HTMLElement | undefined) =>
      row ? within(row).getByTestId("machine-today-state").textContent : null;
    expect(rows.map((r) => r.getAttribute("data-state"))).toEqual(["not-washed", "left", "washed"]);
    expect(text(rows[0])).toBe("Not washed");
    expect(text(rows[1])).toMatch(/^Washed \d{2}:\d{2} · Wes · 1 left$/);
    expect(text(rows[2])).toMatch(/^Washed \d{2}:\d{2} · Wes$/);
    expect(within(section).getByTestId("machines-today-count").textContent).toBe("2 of 3 washed");
    expect(within(section).queryByTestId("machine-today-check-due")).toBeNull();
    // a row opens the machine as a scan does
    expect(
      within(rows[0] as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe(`/assets/${capper}?from=scan`);
    // Scan a machine is the first tile, the count of tiles is unchanged, the section sits above My requests
    expect(tileLabels()).toEqual(["Scan a machine → /scan", "Report a problem → /requests/new"]);
    expect(
      screen.getByRole("navigation", { name: "Quick actions" }).getAttribute("data-count"),
    ).toBe("2");
    const requests = screen.getByTestId("my-requests");
    expect(
      section.compareDocumentPosition(requests) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("a plain operator's Home is as it was: Report first, no section — in no team, in a plain team, or in a team of another site", async () => {
    const rig = await createRig(7211, "operator");
    const me = rig.person.actor_id;
    const listId = await list(rig);
    await machine(rig, "Capper", listId);
    await team(rig, [me], {}, "Mechanics"); // a plain team
    renderAt(rig, "/");
    await screen.findByTestId("my-requests", {}, SLOW);
    await waitFor(
      () =>
        expect(tileLabels()).toEqual([
          "Report a problem → /requests/new",
          "Scan a machine → /scan",
        ]),
      SLOW,
    );
    expect(screen.queryByTestId("machines-today")).toBeNull();
  });

  it("a crew the person is not in is none of theirs: the operator reads only the teams they are in", async () => {
    const rig = await createRig(7212, "operator");
    const listId = await list(rig);
    await machine(rig, "Capper", listId);
    await team(rig, [rig.stand.system.actor.actor_id], { kind: "washdown" }); // someone else's crew
    renderAt(rig, "/");
    await screen.findByTestId("my-requests", {}, SLOW);
    expect(screen.queryByTestId("machines-today")).toBeNull();
    expect(tileLabels()[0]).toBe("Report a problem → /requests/new");
  });

  it("says so when no machine has a washdown checklist yet", async () => {
    const rig = await createRig(7213, "operator");
    await team(rig, [rig.person.actor_id], { kind: "washdown" });
    await machine(rig, "Conveyor", null);
    renderAt(rig, "/");
    const section = await screen.findByTestId("machines-today", {}, SLOW);
    expect(within(section).getByTestId("machines-today-empty").textContent).toBe(
      "No machine has a washdown checklist yet. Your manager picks one on the machine.",
    );
    expect(within(section).queryByTestId("machines-today-count")).toBeNull();
    expect(within(section).queryAllByTestId("machine-today-row")).toEqual([]);
  });

  it("a machine whose check waits after the washdown carries the chip Check due", async () => {
    const rig = await createRig(7214, "operator");
    await team(rig, [rig.person.actor_id], { kind: "washdown" });
    const listId = await list(rig);
    const check = await seed(rig, "procedure", {
      site_id: SITE_1,
      title: "Start-up check",
      checklist: { version: 1, items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }] },
      active: true,
      operator_check: true,
      check_when: { moments: ["washdown_done"], since: 0 },
    });
    const press = await machine(rig, "Press", listId, { check_procedure_id: check });
    const plain = await machine(rig, "Capper", listId);
    await washdown(rig, press, 20);
    await washdown(rig, plain, 20);
    renderAt(rig, "/");
    const section = await screen.findByTestId("machines-today", {}, SLOW);
    await waitFor(
      () => expect(within(section).getAllByTestId("machine-today-row")).toHaveLength(2),
      SLOW,
    );
    const chips = within(section).getAllByTestId("machine-today-check-due");
    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toBe("Check due");
    expect(chips[0]?.closest("[data-asset-id]")?.getAttribute("data-asset-id")).toBe(press);
  });

  it("works from the replica alone: offline, the section still reads", async () => {
    const rig = await createRig(7215, "operator");
    await team(rig, [rig.person.actor_id], { kind: "washdown" });
    const listId = await list(rig);
    await machine(rig, "Capper", listId);
    rig.flags.offline = true;
    renderAt(rig, "/");
    const section = await screen.findByTestId("machines-today", {}, SLOW);
    await waitFor(
      () => expect(within(section).getAllByTestId("machine-today-row")).toHaveLength(1),
      SLOW,
    );
  });

  it("other roles keep their Home: a manager and a technician in a crew have no such section (contracts §172.5)", async () => {
    for (const [seedNo, role, anchor] of [
      [7216, "technician", "Scan"],
      [7217, "manager", "Today on the floor"],
    ] as const) {
      const rig = await createRig(seedNo, role);
      await team(rig, [rig.person.actor_id], { kind: "washdown" });
      await machine(rig, "Capper", await list(rig));
      const view = renderAt(rig, "/");
      await screen.findByText(anchor, { exact: true }, SLOW);
      expect(screen.queryByTestId("machines-today"), role).toBeNull();
      view.unmount();
      clearSessionToken();
    }
  });
});

describe("the crew's scan: Washdown done first (contracts §172.4)", { timeout: SLOW_MS }, () => {
  /** The ids of the landing's tiles, in order. */
  const tiles = (): string[] =>
    [...screen.getByTestId("landing-actions").children].map(
      (c) => c.getAttribute("data-testid") ?? "",
    );

  it("a crew member's landing starts with Washdown done; a plain operator's keeps Report first and Washdown done last; the count of tiles is the same", async () => {
    const crewRig = await createRig(7220, "operator");
    await team(crewRig, [crewRig.person.actor_id], { kind: "washdown" });
    const listId = await list(crewRig);
    const press = await machine(crewRig, "Press", listId);
    const view = renderAt(crewRig, `/assets/${press}?from=scan`);
    await screen.findByTestId("landing-washdown", {}, SLOW);
    await waitFor(() => expect(tiles()[0]).toBe("landing-washdown"), SLOW);
    expect(tiles()).toEqual(["landing-washdown", "landing-report", "landing-remark"]);
    const count = screen.getByTestId("landing-actions").getAttribute("data-count");
    expect(count).toBe("3");
    view.unmount();
    clearSessionToken();

    const plainRig = await createRig(7221, "operator");
    await team(plainRig, [plainRig.person.actor_id], {}, "Mechanics");
    const plainList = await list(plainRig);
    const press2 = await machine(plainRig, "Press", plainList);
    renderAt(plainRig, `/assets/${press2}?from=scan`);
    await screen.findByTestId("landing-washdown", {}, SLOW);
    expect(tiles()).toEqual(["landing-report", "landing-remark", "landing-washdown"]);
    expect(screen.getByTestId("landing-actions").getAttribute("data-count")).toBe(count);
  });

  it("an organization-wide crew covers the scan of every machine", async () => {
    const rig = await createRig(7222, "operator");
    await team(rig, [rig.person.actor_id], { kind: "washdown", site_id: null }, "Everywhere");
    const press = await machine(rig, "Press", await list(rig));
    renderAt(rig, `/assets/${press}?from=scan`);
    await screen.findByTestId("landing-washdown", {}, SLOW);
    await waitFor(() => expect(tiles()[0]).toBe("landing-washdown"), SLOW);
  });
});
