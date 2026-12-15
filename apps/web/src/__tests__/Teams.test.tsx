// Teams in the app (contracts §69.4), against the in-process authority on the real matrix:
// Settings → Teams (a manager adds, refuses a taken name, renames, deletes; a technician reads the
// list and changes nothing), the work order form's Team select (live teams of the organization
// and of the chosen site only), the card's Team select (one `team_id` update), the list's Team
// filter (`team=<id>`, `team=mine`), and Home's «My teams» (open, unassigned work of the
// person's teams, below their own).

import type { Op } from "@lkup/sync";
import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { DashboardPage } from "../pages/DashboardPage.tsx";
import { TeamsPage } from "../pages/settings/TeamsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { createRig, type Rig, SITE_1, SITE_2, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/settings/teams" element={<TeamsPage />} />
        <Route path="/work-orders" element={<WorkOrdersPage />} />
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

/** A team written by the stand's admin, synced into the rig's replica. */
async function seedTeam(
  rig: Rig,
  name: string,
  siteId: string | null,
  members: string[],
  deleted = false,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  const ops = [
    await system.op("team", id, "create", { name, site_id: siteId, member_ids: members }),
  ];
  if (deleted) ops.push(await system.op("team", id, "delete", { deleted_at: rig.clock.now() }));
  await pushAccepted(rig.authority, system, ops);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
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

function payloadKeys(op: Op | undefined): string[] {
  return Object.keys(op?.payload ?? {})
    .filter((k) => !k.startsWith("_") && k !== "updated_at")
    .sort();
}

function optionTexts(select: HTMLSelectElement): string[] {
  return [...select.options].map((o) => o.textContent ?? "");
}

function liveTeams(rig: Rig): Array<Record<string, unknown>> {
  return [...rig.authority.store.scan("team")]
    .filter((t) => t.fields.deleted_at == null)
    .map((t) => t.fields);
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("Settings → Teams (contracts §69.4)", { timeout: 60_000 }, () => {
  it("a manager adds a team with members and a lead, a taken name is refused, renames and deletes it", async () => {
    const rig = await createRig(6901, "manager");
    const pushed = pushedOps(rig);
    const me = rig.person.actor_id;
    const other = rig.stand.system.actor.actor_id;
    renderAt(rig, "/settings/teams");
    fireEvent.click(await screen.findByTestId("team-new", {}, SLOW));
    const form = await screen.findByTestId("team-form");
    fireEvent.change(within(form).getByTestId("team-name"), { target: { value: " Mechanics " } });
    const scope = within(form).getByTestId("team-scope") as HTMLSelectElement;
    expect(optionTexts(scope)[0]).toBe("Whole organization");
    fireEvent.change(scope, { target: { value: SITE_1 } });
    const boxes = within(within(form).getByTestId("team-members")).getAllByRole("checkbox");
    expect(boxes.length).toBeGreaterThanOrEqual(2); // the manager and the stand's admin
    for (const box of boxes) fireEvent.click(box);
    const lead = within(form).getByTestId("team-lead") as HTMLSelectElement;
    fireEvent.change(lead, { target: { value: me } });
    fireEvent.click(within(form).getByTestId("team-save"));
    await waitFor(() => expect(liveTeams(rig)).toHaveLength(1), SLOW);
    const [made] = liveTeams(rig);
    expect(made).toMatchObject({ name: "Mechanics", site_id: SITE_1, lead_id: me });
    expect([...((made?.member_ids ?? []) as string[])].sort()).toEqual([me, other].sort());

    // the same name in the same scope, any case: refused in the form, nothing written
    fireEvent.click(await screen.findByTestId("team-new"));
    const again = await screen.findByTestId("team-form");
    fireEvent.change(within(again).getByTestId("team-name"), { target: { value: "MECHANICS" } });
    fireEvent.change(within(again).getByTestId("team-scope"), { target: { value: SITE_1 } });
    fireEvent.click(within(again).getByTestId("team-save"));
    expect((await within(again).findByRole("alert")).textContent).toBe(
      "There is already a team with this name here.",
    );
    fireEvent.click(within(again).getByRole("button", { name: "Cancel" }));

    // rename: one update with the name only
    const table = within(screen.getByTestId("teams")).getByRole("table");
    await waitFor(() => expect(within(table).getByText("Mechanics")).toBeTruthy(), SLOW);
    fireEvent.click(within(table).getByRole("button", { name: "Edit" }));
    const edit = await screen.findByTestId("team-form");
    fireEvent.change(within(edit).getByTestId("team-name"), { target: { value: "Fitters" } });
    fireEvent.click(within(edit).getByTestId("team-save"));
    await waitFor(() => expect(liveTeams(rig)[0]?.name).toBe("Fitters"), SLOW);
    const update = pushed.find((o) => o.entity === "team" && o.kind === "update");
    expect(payloadKeys(update)).toEqual(["name"]);

    // delete: the dialog says the work orders keep the name
    fireEvent.click(within(table).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByTestId("team-delete");
    expect(dialog.textContent).toContain("Delete “Fitters”?");
    expect(dialog.textContent).toContain("No open work order has it.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(liveTeams(rig)).toEqual([]), SLOW);
    await waitFor(async () => expect(await rig.appPending()).toEqual([]), SLOW);
  });

  it("a technician reads the teams of their site and changes nothing", async () => {
    const rig = await createRig(6902, "technician");
    await seedTeam(rig, "Mechanics", SITE_1, [rig.person.actor_id]);
    await seedTeam(rig, "Electricians", null, []);
    renderAt(rig, "/settings/teams");
    const table = within(await screen.findByTestId("teams", {}, SLOW)).getByRole("table");
    await waitFor(() => expect(within(table).getByText("Mechanics")).toBeTruthy(), SLOW);
    expect(within(table).getByText("Electricians")).toBeTruthy();
    expect(within(table).getByText("Whole organization")).toBeTruthy();
    expect(screen.queryByTestId("team-new")).toBeNull();
    expect(within(table).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(table).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(await rig.db.outbox()).toEqual([]);
  });
});

describe("a work order's team (contracts §69.4)", { timeout: 60_000 }, () => {
  it("the form offers the live teams of the organization and of the chosen site only", async () => {
    const rig = await createRig(6911, {
      role: "technician",
      siteRoles: { [SITE_1]: "technician", [SITE_2]: "technician" },
    });
    const me = rig.person.actor_id;
    const mech = await seedTeam(rig, "Mechanics", SITE_1, [me]);
    await seedTeam(rig, "Press crew", SITE_2, [me]);
    await seedTeam(rig, "Electricians", null, []);
    await seedTeam(rig, "Old crew", SITE_1, [me], true);
    renderAt(rig, "/work-orders/new");
    const form = await screen.findByTestId("wo-form", {}, SLOW);
    const site = within(form).getByLabelText("Site") as HTMLSelectElement;
    fireEvent.change(site, { target: { value: SITE_1 } });
    const team = within(form).getByTestId("wo-form-team") as HTMLSelectElement;
    await waitFor(() =>
      expect(optionTexts(team)).toEqual(["No team", "Electricians", "Mechanics"]),
    );
    fireEvent.change(team, { target: { value: mech } });
    // another site: its own team, and the chosen one of site 1 is cleared
    fireEvent.change(site, { target: { value: SITE_2 } });
    expect(optionTexts(team)).toEqual(["No team", "Electricians", "Press crew"]);
    expect(team.value).toBe("");
    fireEvent.change(site, { target: { value: SITE_1 } });
    fireEvent.change(team, { target: { value: mech } });
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Belt slips" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    await waitFor(
      () =>
        expect(
          [...rig.authority.store.scan("work_order")].map((w) => [
            w.fields.title,
            w.fields.team_id,
          ]),
        ).toEqual([["Belt slips", mech]]),
      SLOW,
    );
  });

  it("the card's Team select writes team_id alone; the helpers stay", async () => {
    const rig = await createRig(6912, "technician");
    const pushed = pushedOps(rig);
    const helper = rig.stand.system.actor.actor_id;
    const mech = await seedTeam(rig, "Mechanics", SITE_1, [rig.person.actor_id]);
    const id = await seedWorkOrder(rig, { title: "Guard check", helper_ids: [helper] });
    renderAt(rig, `/work-orders/${id}`);
    const select = (await screen.findByTestId("wo-team-select", {}, SLOW)) as HTMLSelectElement;
    expect(optionTexts(select)).toEqual(["No team", "Mechanics"]);
    fireEvent.change(select, { target: { value: mech } });
    await waitFor(
      () => expect(rig.authority.store.get("work_order", id)?.fields.team_id).toBe(mech),
      SLOW,
    );
    const update = pushed.find((o) => o.entity === "work_order" && o.kind === "update");
    expect(payloadKeys(update)).toEqual(["team_id"]);
    expect(rig.authority.store.get("work_order", id)?.fields.helper_ids).toEqual([helper]);
  });

  it("a viewer sees the team as text, no select", async () => {
    const rig = await createRig(6913, "viewer");
    const mech = await seedTeam(rig, "Mechanics", SITE_1, []);
    const id = await seedWorkOrder(rig, { title: "Guard check", team_id: mech });
    renderAt(rig, `/work-orders/${id}`);
    expect((await screen.findByTestId("wo-team", {}, SLOW)).textContent).toBe("Mechanics");
    expect(screen.queryByTestId("wo-team-select")).toBeNull();
  });

  it("the list's Team column and filter: a team, no team, my teams", async () => {
    const rig = await createRig(6914, "manager");
    const me = rig.person.actor_id;
    const mech = await seedTeam(rig, "Mechanics", SITE_1, [me]);
    const elec = await seedTeam(rig, "Electricians", null, []);
    await seedWorkOrder(rig, { title: "Mech job", team_id: mech });
    await seedWorkOrder(rig, { title: "Elec job", team_id: elec });
    await seedWorkOrder(rig, { title: "Loose job" });
    const view = renderAt(rig, `/work-orders?team=${elec}`);
    await waitFor(
      () => expect(screen.getByTestId("wo-count").textContent).toBe("1 work order"),
      SLOW,
    );
    expect(screen.getByText("Elec job")).toBeTruthy();
    expect(screen.getAllByTestId("wo-list-team").map((c) => c.textContent)).toEqual([
      "Electricians",
    ]);
    view.unmount();
    renderAt(rig, "/work-orders?team=mine");
    await waitFor(
      () => expect(screen.getByTestId("wo-count").textContent).toBe("1 work order"),
      SLOW,
    );
    expect(screen.getByText("Mech job")).toBeTruthy();
  });
});

describe("Home: My teams (contracts §69.4)", { timeout: 60_000 }, () => {
  it("lists the open, unassigned work of the person's teams below their own", async () => {
    const rig = await createRig(6921, "technician");
    const me = rig.person.actor_id;
    const mech = await seedTeam(rig, "Mechanics", SITE_1, [me]);
    const other = await seedTeam(rig, "Electricians", SITE_1, []);
    await seedWorkOrder(rig, { title: "Waiting for the team", team_id: mech });
    await seedWorkOrder(rig, { title: "Mine already", team_id: mech, assignee_id: me });
    await seedWorkOrder(rig, { title: "Finished", team_id: mech, status: "done" });
    await seedWorkOrder(rig, { title: "Not my team", team_id: other });
    renderAt(rig, "/");
    const section = await screen.findByTestId("my-teams", {}, SLOW);
    expect(within(section).getByRole("heading", { name: "My teams" })).toBeTruthy();
    const items = within(section).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining("Waiting for the team"),
    ]);
    expect(items[0]?.textContent).toContain("Mechanics");
    // below the person's own list
    const mine = screen.getByTestId("assigned-to-me");
    expect(mine.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is not there for a person in no team", async () => {
    const rig = await createRig(6922, "technician");
    await seedTeam(rig, "Mechanics", SITE_1, []);
    renderAt(rig, "/");
    await screen.findByTestId("assigned-to-me", {}, SLOW);
    expect(screen.queryByTestId("my-teams")).toBeNull();
  });
});
