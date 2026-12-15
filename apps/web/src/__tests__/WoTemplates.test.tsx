// Work order templates in the app (contracts §77), against the in-process authority on the real
// matrix: Settings → Templates (a manager adds and renames one, a technician reads the list and
// changes nothing), From template… on the new work order form (the untouched fields fill, a typed
// one stays, the procedure's copy rides the create, `template_id` is recorded), Save as template
// on a card (a manager; «All sites» closed while the card's team is the site's).

import type { Op } from "@lkup/sync";
import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { TemplatesPage } from "../pages/settings/TemplatesPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

const CHECK = {
  version: 2,
  items: [{ id: "g", label: "Guard intact?", kind: "pass_fail" }],
};

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/settings/templates" element={<TemplatesPage />} />
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

/** A record written by the stand's admin, synced into the rig's replica. */
async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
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

function liveTemplates(rig: Rig): Array<Record<string, unknown>> {
  return [...rig.authority.store.scan("work_order_template")]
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

describe("Settings → Templates (contracts §77.3)", { timeout: 60_000 }, () => {
  it("a manager adds a template with defaults, a taken name is refused, a rename sends the name alone", async () => {
    const rig = await createRig(7701, "manager");
    const pushed = pushedOps(rig);
    renderAt(rig, "/settings/templates");
    fireEvent.click(await screen.findByTestId("template-new", {}, SLOW));
    const form = await screen.findByTestId("template-form");
    fireEvent.change(within(form).getByTestId("template-name"), { target: { value: "Belt" } });
    fireEvent.change(within(form).getByTestId("template-scope"), { target: { value: SITE_1 } });
    fireEvent.change(within(form).getByTestId("template-title"), {
      target: { value: "Change the belt" },
    });
    fireEvent.change(within(form).getByTestId("template-priority"), {
      target: { value: "high" },
    });
    fireEvent.change(within(form).getByTestId("estimate-input"), { target: { value: "1:30" } });
    fireEvent.click(within(form).getByTestId("template-save"));
    await waitFor(() => expect(liveTemplates(rig)).toHaveLength(1), SLOW);
    expect(liveTemplates(rig)[0]).toMatchObject({
      name: "Belt",
      site_id: SITE_1,
      title: "Change the belt",
      priority: "high",
      estimate_min: 90,
    });
    const create = pushed.find((o) => o.entity === "work_order_template" && o.kind === "create");
    expect(create?.payload).not.toHaveProperty("team_id"); // empty defaults are left out

    fireEvent.click(await screen.findByTestId("template-new"));
    const again = await screen.findByTestId("template-form");
    fireEvent.change(within(again).getByTestId("template-name"), { target: { value: "BELT " } });
    fireEvent.change(within(again).getByTestId("template-scope"), { target: { value: SITE_1 } });
    fireEvent.click(within(again).getByTestId("template-save"));
    expect((await within(again).findByRole("alert")).textContent).toBe(
      "There is already a template with this name here.",
    );
    fireEvent.click(within(again).getByRole("button", { name: "Cancel" }));

    const table = within(screen.getByTestId("templates")).getByRole("table");
    await waitFor(() => expect(within(table).getByText("Belt")).toBeTruthy(), SLOW);
    fireEvent.click(within(table).getByRole("button", { name: "Edit" }));
    const edit = await screen.findByTestId("template-form");
    fireEvent.change(within(edit).getByTestId("template-name"), {
      target: { value: "Belt change" },
    });
    fireEvent.click(within(edit).getByTestId("template-save"));
    await waitFor(() => expect(liveTemplates(rig)[0]?.name).toBe("Belt change"), SLOW);
    const update = pushed.find((o) => o.entity === "work_order_template" && o.kind === "update");
    expect(
      Object.keys(update?.payload ?? {}).filter((k) => k !== "updated_at" && !k.startsWith("_")),
    ).toEqual(["name"]);
    await waitFor(async () => expect(await rig.appPending()).toEqual([]), SLOW);
  });

  it("a technician reads the templates of their site and the organization's and changes nothing", async () => {
    const rig = await createRig(7702, "technician");
    await seed(rig, "work_order_template", { name: "Belt change", site_id: SITE_1 });
    await seed(rig, "work_order_template", { name: "Safety walk", site_id: null });
    renderAt(rig, "/settings/templates");
    const table = within(await screen.findByTestId("templates", {}, SLOW)).getByRole("table");
    await waitFor(() => expect(within(table).getByText("Belt change")).toBeTruthy(), SLOW);
    expect(within(table).getByText("Safety walk")).toBeTruthy();
    expect(within(table).getByText("All sites")).toBeTruthy();
    expect(screen.queryByTestId("template-new")).toBeNull();
    expect(within(table).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(await rig.db.outbox()).toEqual([]);
  });
});

describe("From template… and Save as template (contracts §77.2, §77.3)", {
  timeout: 60_000,
}, () => {
  it("the new work order form fills the untouched fields, keeps a typed one, copies the procedure and records the template", async () => {
    const rig = await createRig(7711, "technician");
    const proc = await seed(rig, "procedure", {
      site_id: null,
      title: "Guard check",
      checklist: CHECK,
    });
    const tpl = await seed(rig, "work_order_template", {
      name: "Belt change",
      site_id: SITE_1,
      title: "Change the belt",
      description: "Lock out first.",
      priority: "critical",
      procedure_id: proc,
      estimate_min: 90,
    });
    renderAt(rig, "/work-orders/new");
    const form = await screen.findByTestId("wo-form", {}, SLOW);
    fireEvent.change(within(form).getByLabelText(/^Description/), {
      target: { value: "Squeals on start" },
    });
    fireEvent.click(await within(form).findByTestId("wo-template-open", {}, SLOW));
    fireEvent.change(within(form).getByTestId("wo-template-search"), { target: { value: "belt" } });
    fireEvent.click(within(form).getByTestId("wo-template-option"));
    expect(within(form).getByTestId("wo-template-chosen").textContent).toBe(
      "Template: Belt change",
    );
    expect((within(form).getByLabelText("Title") as HTMLInputElement).value).toBe(
      "Change the belt",
    );
    expect((within(form).getByLabelText(/^Description/) as HTMLTextAreaElement).value).toBe(
      "Squeals on start",
    );
    expect((within(form).getByTestId("procedure-picker") as HTMLSelectElement).value).toBe(proc);
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    await waitFor(() => expect([...rig.authority.store.scan("work_order")]).toHaveLength(1), SLOW);
    const [made] = [...rig.authority.store.scan("work_order")].map((w) => w.fields);
    expect(made).toMatchObject({
      title: "Change the belt",
      description: "Squeals on start",
      priority: "critical",
      estimate_min: 90,
      procedure_id: proc,
      template_id: tpl,
    });
    expect((made?.checklist_snapshot as { items: unknown[] } | undefined)?.items).toHaveLength(1);
  });

  it("a manager saves a card as a template; «All sites» stays closed while its team is the site's", async () => {
    const rig = await createRig(7712, "manager");
    const team = await seed(rig, "team", {
      name: "Mechanics",
      site_id: SITE_1,
      member_ids: [rig.person.actor_id],
    });
    const wo = await seedWorkOrder(rig, {
      title: "Belt slips",
      priority: "high",
      team_id: team,
      estimate_min: 45,
    });
    renderAt(rig, `/work-orders/${wo}`);
    fireEvent.click(await screen.findByTestId("page-menu", {}, SLOW));
    fireEvent.click(
      within(await screen.findByTestId("page-menu-sheet")).getByTestId("wo-save-template"),
    );
    const dialog = await screen.findByTestId("wo-save-template-dialog");
    const scope = within(dialog).getByTestId("wo-save-template-scope") as HTMLSelectElement;
    const all = [...scope.options].find((o) => o.value === "org");
    expect(all?.disabled).toBe(true);
    expect(dialog.textContent).toContain("Only for this site, kept here by the team.");
    fireEvent.change(within(dialog).getByTestId("wo-save-template-name"), {
      target: { value: "Belt slip" },
    });
    fireEvent.click(within(dialog).getByTestId("wo-save-template-save"));
    await waitFor(() => expect(liveTemplates(rig)).toHaveLength(1), SLOW);
    expect(liveTemplates(rig)[0]).toMatchObject({
      name: "Belt slip",
      site_id: SITE_1,
      title: "Belt slips",
      priority: "high",
      team_id: team,
      estimate_min: 45,
    });
    expect(liveTemplates(rig)[0]?.asset_id ?? null).toBeNull();
  });

  it("a technician sees no Save as template", async () => {
    const rig = await createRig(7713, "technician");
    const wo = await seedWorkOrder(rig, { title: "Belt slips" });
    renderAt(rig, `/work-orders/${wo}`);
    await screen.findByTestId("work-order", {}, SLOW);
    fireEvent.click(screen.getByTestId("page-menu"));
    const menu = await screen.findByTestId("page-menu-sheet");
    expect(within(menu).getByTestId("record-history")).toBeTruthy();
    expect(within(menu).queryByTestId("wo-save-template")).toBeNull();
  });
});
