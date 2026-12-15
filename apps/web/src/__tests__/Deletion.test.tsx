// Contracts §46 in the app: Delete… on the five record pages (manager and up), the confirm
// dialog that names the record and what would block it, the `delete` op reaching the server, the
// list and the toast; a deleted record opened by URL shows who and when, never the editor; a
// refusal that still reaches the server lands in Needs attention with its reason in words; and a
// notification about a deleted record leaves the list and the bell. The in-process authority is
// the real matrix with the real invariants.

import { I18nProvider } from "@lingui/react";
import { schemaRegistry, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { LocationDetailPage } from "../pages/LocationDetailPage.tsx";
import { NotificationsPage } from "../pages/NotificationsPage.tsx";
import { PmSchedulePage } from "../pages/PmSchedulePage.tsx";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { SyncPage } from "../pages/SyncPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { Shell } from "../shell/Shell.tsx";
import { SyncProvider } from "../sync/context.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW_MS = 60_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/work-orders" element={<h1>Work orders list</h1>} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/requests" element={<h1>Requests list</h1>} />
        <Route path="/requests/:id" element={<RequestDetailPage />} />
        <Route path="/assets" element={<h1>Assets list</h1>} />
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/locations/:id" element={<LocationDetailPage />} />
        <Route path="/pm" element={<h1>PM list</h1>} />
        <Route path="/pm/:id" element={<PmSchedulePage />} />
        <Route path="/sync" element={<SyncPage />} />
      </Routes>
    </rig.App>,
  );
}

/** The whole shell (the bell on More and on the Notifications entry) around the page. */
function ShellApp({ rig, path }: { rig: Rig; path: string }) {
  return (
    <I18nProvider i18n={i18n}>
      <SyncProvider
        runtime={{
          db: rig.db,
          transport: rig.transport,
          policies: schemaRegistry(),
          live: null,
          timerMs: 0,
          clock: rig.clock,
        }}
      >
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/" element={<Shell />}>
              <Route index element={<h1>Home</h1>} />
              <Route path="notifications" element={<NotificationsPage />} />
              <Route path="work-orders/:id" element={<WorkOrderDetailPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </SyncProvider>
    </I18nProvider>
  );
}

/** Records written by the stand's system admin, accepted, and pulled into the rig. */
async function seed(
  rig: Rig,
  rows: Array<[entity: string, id: string, payload: Record<string, unknown>]>,
): Promise<void> {
  const { system } = rig.stand;
  const ops = [];
  for (const [entity, id, payload] of rows)
    ops.push(await system.op(entity, id, "create", payload));
  await pushAccepted(rig.authority, system, ops);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** The system deletes a record; the rig pulls it. */
async function systemDeletes(rig: Rig, entity: string, id: string): Promise<void> {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "delete", {})]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** The page's own node pushes on its own loop: wake it and wait for the server's copy. */
async function serverHas(check: () => boolean): Promise<void> {
  await waitFor(() => {
    window.dispatchEvent(new Event("online"));
    expect(check()).toBe(true);
  });
}

function deletedOnServer(rig: Rig, entity: string, id: string): boolean {
  const s = rig.authority.store.get(entity, id);
  return s?.cls === "editable" && s.fields.deleted_at != null;
}

async function openDialog(): Promise<HTMLElement> {
  const action = await screen.findByTestId("delete-action");
  fireEvent.click(within(action).getByRole("button", { name: "Delete…" }));
  return screen.findByTestId("delete-dialog");
}

describe("deleting records from the UI (contracts §46)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    for (const toast of document.querySelectorAll(".ui-toast")) toast.remove();
  });

  it(
    "a manager deletes a work order: the dialog names it, the server gets the delete, the list opens with a toast",
    async () => {
      const rig = await createRig(4610, "manager");
      const wo = await seedWorkOrder(rig, { title: "Grease the chain" });
      renderAt(rig, `/work-orders/${wo}`);
      await screen.findByRole("heading", { level: 1, name: "Grease the chain" });
      const dialog = await openDialog();
      expect(dialog.textContent).toContain("Delete WO-1?");
      expect(dialog.textContent).toContain("stays in the history");
      expect(within(dialog).queryByTestId("delete-blockers")).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
      await waitFor(() => expect(screen.queryByTestId("delete-dialog")).toBeNull());
      const again = await openDialog();
      fireEvent.click(within(again).getByRole("button", { name: "Delete" }));
      await screen.findByRole("heading", { level: 1, name: "Work orders list" });
      expect(screen.getByTestId("toast").textContent).toBe("WO-1 deleted");
      await serverHas(() => deletedOnServer(rig, "work_order", wo));
    },
    SLOW_MS,
  );

  it(
    "a technician gets no Delete…; a deleted work order opened by URL says who and when, never the editor",
    async () => {
      const rig = await createRig(4611, "technician");
      const wo = await seedWorkOrder(rig, {
        title: "Belt tension",
        assignee_id: rig.person.actor_id,
      });
      const view = renderAt(rig, `/work-orders/${wo}`);
      await screen.findByRole("heading", { level: 1, name: "Belt tension" });
      expect(screen.queryByTestId("delete-action")).toBeNull();
      expect(screen.getByTestId("wo-actions")).toBeTruthy();
      view.unmount();
      await systemDeletes(rig, "work_order", wo);
      renderAt(rig, `/work-orders/${wo}`);
      const gone = await screen.findByTestId("deleted-record");
      expect(gone.textContent).toContain("This record was deleted");
      expect(gone.textContent).toContain("Deleted by");
      expect(gone.textContent).toContain("WO-1");
      expect(screen.queryByTestId("wo-actions")).toBeNull();
      expect(screen.queryByTestId("delete-action")).toBeNull();
      expect(screen.getByRole("link", { name: "Back to work orders" }).getAttribute("href")).toBe(
        "/work-orders",
      );
    },
    SLOW_MS,
  );

  it(
    "a request, an asset and a PM schedule go the same way; opened again, each says it was deleted",
    async () => {
      const rig = await createRig(4612, "manager");
      const { system } = rig.stand;
      const req = system.newId();
      const asset = system.newId();
      const pm = system.newId();
      await seed(rig, [
        ["request", req, { site_id: SITE_1, title: "Leak at the pump", reporter_id: null }],
        ["asset", asset, { site_id: SITE_1, name: "Pump 4" }],
        [
          "pm_schedule",
          pm,
          {
            site_id: SITE_1,
            title: "Monthly lubrication",
            interval_count: 1,
            interval_unit: "month",
            start_at: rig.clock.now(),
          },
        ],
      ]);
      const cases: Array<[string, string, string, string, string]> = [
        ["request", req, `/requests/${req}`, "REQ-1", "Requests list"],
        ["asset", asset, `/assets/${asset}`, "A-0001 · Pump 4", "Assets list"],
        ["pm_schedule", pm, `/pm/${pm}`, "Monthly lubrication", "PM list"],
      ];
      for (const [entity, id, path, label, list] of cases) {
        const view = renderAt(rig, path);
        const dialog = await openDialog();
        expect(dialog.textContent, entity).toContain(`Delete ${label}?`);
        fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
        await screen.findByRole("heading", { level: 1, name: list });
        expect(screen.getByTestId("toast").textContent).toBe(`${label} deleted`);
        await serverHas(() => deletedOnServer(rig, entity, id));
        view.unmount();
        const again = renderAt(rig, path);
        const gone = await screen.findByTestId("deleted-record");
        expect(gone.getAttribute("data-entity")).toBe(entity);
        expect(gone.textContent).toContain("This record was deleted");
        again.unmount();
      }
    },
    SLOW_MS,
  );

  it(
    "a location with an asset inside: the dialog says what blocks it and offers no Delete; empty, it goes",
    async () => {
      const rig = await createRig(4613, "manager");
      const { system } = rig.stand;
      const hall = system.newId();
      const press = system.newId();
      await seed(rig, [
        ["location", hall, { site_id: SITE_1, name: "Hall 2" }],
        ["asset", press, { site_id: SITE_1, name: "Press 7", location_id: hall }],
      ]);
      const view = renderAt(rig, `/locations/${hall}`);
      await screen.findByRole("heading", { level: 1, name: "Hall 2" });
      const dialog = await openDialog();
      expect(dialog.textContent).toContain("Delete Hall 2?");
      expect(dialog.textContent).toContain("It cannot be deleted yet");
      expect(within(dialog).getByTestId("delete-blockers").textContent).toBe(
        "Assets placed here: 1",
      );
      expect(within(dialog).queryByRole("button", { name: "Delete" })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByTestId("delete-dialog")).toBeNull());
      view.unmount();
      await systemDeletes(rig, "asset", press);
      renderAt(rig, `/locations/${hall}`);
      const free = await openDialog();
      expect(within(free).queryByTestId("delete-blockers")).toBeNull();
      fireEvent.click(within(free).getByRole("button", { name: "Delete" }));
      await screen.findByRole("heading", { level: 1, name: "Assets list" });
      expect(screen.getByTestId("toast").textContent).toBe("Hall 2 deleted");
      await serverHas(() => deletedOnServer(rig, "location", hall));
    },
    SLOW_MS,
  );

  it(
    "the server's refusal (an offline race) lands in Needs attention with its reason in words",
    async () => {
      const rig = await createRig(4614, "manager");
      const { system } = rig.stand;
      const hall = system.newId();
      const press = system.newId();
      const pump = system.newId();
      await seed(rig, [
        ["location", hall, { site_id: SITE_1, name: "Hall 3" }],
        ["asset", press, { site_id: SITE_1, name: "Press 8", location_id: hall }],
        ["asset", pump, { site_id: SITE_1, name: "Pump 9" }],
      ]);
      // the delete written past the page's check, as an offline phone would
      await rig.node.localWrite({
        entity: "location",
        entity_id: hall,
        kind: "delete",
        payload: {},
      });
      await rig.loop.syncNow();
      await rig.loop.syncNow();
      rig.clock.advance(1000);
      // the pump goes on the server; a work order on it written before that knowledge arrived
      await pushAccepted(rig.authority, system, [await system.op("asset", pump, "delete", {})]);
      await rig.node.localWrite({
        entity: "work_order",
        kind: "create",
        payload: { title: "Seal the pump", status: "open", site_id: SITE_1, asset_id: pump },
      });
      await rig.loop.syncNow();
      await rig.loop.syncNow();
      rig.clock.advance(1000);
      expect(rig.node.attention().map((i) => i.reason)).toEqual([
        "delete_has_children: asset",
        "parent_deleted: asset",
      ]);
      renderAt(rig, "/sync");
      const table = await screen.findByRole("region", { name: "Needs attention" });
      const rows = within(table).getAllByTestId("attention-card");
      // the card says it in words; the server's code stays behind Details
      expect(rows[0]?.textContent).toContain("It cannot be deleted while assets still name it.");
      expect(within(rows[0] as HTMLElement).getByTestId("attention-record").textContent).toBe(
        "Hall 3",
      );
      expect(within(rows[0] as HTMLElement).getByTestId("attention-change").textContent).toBe(
        "Delete",
      );
      expect(within(rows[1] as HTMLElement).getByTestId("attention-record").textContent).toBe(
        "Seal the pump",
      );
      fireEvent.click(within(rows[0] as HTMLElement).getByRole("button", { name: "Retry" }));
      let form = await screen.findByTestId("retry-form");
      expect(within(form).getByTestId("retry-reason").textContent).toContain(
        "It cannot be deleted while assets still name it. Delete or move them first, then send again",
      );
      fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
      fireEvent.click(within(rows[1] as HTMLElement).getByRole("button", { name: "Retry" }));
      form = await screen.findByTestId("retry-form");
      expect(within(form).getByTestId("retry-reason").textContent).toContain(
        "The asset this record names was deleted meanwhile. Pick another one, or discard this change.",
      );
    },
    SLOW_MS,
  );

  it(
    "a notification about a deleted record leaves the list and the bell",
    async () => {
      const rig = await createRig(4615, { role: "technician", systemWrites: true });
      const { system } = rig.stand;
      const wo = await seedWorkOrder(rig, {
        title: "Pump leaking",
        assignee_id: rig.person.actor_id,
      });
      const other = await seedWorkOrder(rig, {
        title: "Fan noise",
        assignee_id: rig.person.actor_id,
      });
      for (const [id, number, title] of [
        [wo, "WO-1", "Pump leaking"],
        [other, "WO-2", "Fan noise"],
      ] as const) {
        await pushAccepted(rig.authority, system, [
          await system.op("notification", system.newId(), "create", {
            person_id: rig.person.actor_id,
            kind: "wo_assigned",
            entity: "work_order",
            entity_id: id,
            params: { number, title },
            read_at: null,
          }),
        ]);
      }
      rig.clock.advance(1000);
      await rig.loop.syncNow();
      render(<ShellApp rig={rig} path="/notifications" />);
      const entry = await screen.findByTestId("rail-bell");
      await waitFor(() => expect(within(entry).getByTestId("count-badge").textContent).toBe("2"));
      const list = await screen.findByTestId("notification-list");
      expect(within(list).getAllByRole("link")).toHaveLength(2);
      // the manager deletes the pump's work order: its notification is a phantom now (the shell
      // runs the provider's own loop over the rig's database: wake it to pull)
      await systemDeletes(rig, "work_order", wo);
      await waitFor(() => {
        window.dispatchEvent(new Event("online"));
        expect(within(entry).getByTestId("count-badge").textContent).toBe("1");
      });
      const left = within(screen.getByTestId("notification-list")).getAllByRole("link");
      expect(left.map((a) => a.textContent)).toEqual([
        expect.stringContaining("WO-2 assigned to you: Fan noise"),
      ]);
      expect(entry.getAttribute("aria-label")).toBe("Notifications, 1 unread");
    },
    SLOW_MS,
  );
});
