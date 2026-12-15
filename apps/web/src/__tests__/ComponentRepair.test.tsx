// A component sent out for repair and brought back (contracts §164), against the in-process
// authority on the real matrix: the buttons by status and by role, the Send for repair… sheet (the
// note line, the single update, the empty «Sent to»), At repair is not offered by Install, Back in
// stock is the road home with the unit's own serial, an installed unit offers neither, offline
// works, and the History button of the unit page with a line in words.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { HistoryApi, HistoryApiContext, type HistoryLine } from "../lib/history.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { ComponentDetailPage } from "../pages/ComponentDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function renderAt(rig: Rig, path: string, history?: HistoryApi) {
  const routes = (
    <Routes>
      <Route path="/assets/:id" element={<AssetDetailPage />} />
      <Route path="/components/:id" element={<ComponentDetailPage />} />
    </Routes>
  );
  return render(
    <rig.App path={path}>
      {history ? (
        <HistoryApiContext.Provider value={history}>{routes}</HistoryApiContext.Provider>
      ) : (
        routes
      )}
    </rig.App>,
  );
}

async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
  kind: "create" | "update" | "append" = "create",
  id?: string,
): Promise<string> {
  const { system } = rig.stand;
  const entityId = id ?? system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, entityId, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return entityId;
}

/** A machine with one position and a unit in the given state. */
async function plant(rig: Rig, unit: Record<string, unknown> = {}) {
  const machine = await seedBySystem(rig, "asset", {
    site_id: SITE_1,
    name: "Filler 3",
    kind: "machine",
  });
  const position = await seedBySystem(rig, "asset", {
    site_id: SITE_1,
    name: "Main drive motor",
    kind: "position",
    parent_id: machine,
  });
  const id = await seedBySystem(rig, "component_instance", {
    site_id: SITE_1,
    serial: "M-100",
    name: "Motor 2.2 kW",
    status: "spare",
    ...unit,
  });
  return { machine, position, id };
}

const unitOf = (rig: Rig, id: string) => rig.authority.store.get("component_instance", id);
const updatesOf = (rig: Rig, id: string) =>
  rig.authority.log.filter(
    (e) => e.op.entity === "component_instance" && e.op.kind === "update" && e.op.entity_id === id,
  );
const refused = (rig: Rig) =>
  rig.authority.log.filter(
    (e) => e.op.entity === "component_instance" && e.receipt.result.status !== "accepted",
  );
const has = (id: string) => screen.queryByTestId(id) !== null;

/** The phone is back: the app's own loop sends what it kept. */
function comeOnline(rig: Rig): void {
  rig.flags.offline = false;
  rig.clock.advance(1000);
  globalThis.dispatchEvent(new Event("online"));
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the buttons by status and by role (contracts §164.2)", { timeout: 40_000 }, () => {
  it("a technician: Send for repair… on a spare, both on a removed unit, Back in stock at repair, none installed", async () => {
    const cases: Array<[string, boolean, boolean]> = [
      ["spare", true, false],
      ["removed", true, true],
      ["at_repair", false, true],
    ];
    for (const [status, send, back] of cases) {
      const rig = await createRig(800 + cases.findIndex((c) => c[0] === status), "technician");
      const { id } = await plant(rig, { status });
      const view = renderAt(rig, `/components/${id}`);
      await screen.findByTestId("component-serial", {}, SLOW);
      expect(has("cmp-send-repair"), `${status} send`).toBe(send);
      expect(has("cmp-back-in-stock"), `${status} back`).toBe(back);
      expect(has("cmp-repair-hint"), status).toBe(false);
      view.unmount();
    }
    const rig = await createRig(810, "technician");
    const { position, id } = await plant(rig);
    await seedBySystem(
      rig,
      "component_instance",
      { status: "installed", position_id: position, installed_at: rig.clock.now() },
      "update",
      id,
    );
    renderAt(rig, `/components/${id}`);
    await screen.findByTestId("component-serial", {}, SLOW);
    expect(has("cmp-send-repair")).toBe(false);
    expect(has("cmp-back-in-stock")).toBe(false);
    expect(screen.getByTestId("cmp-repair-hint").textContent).toBe(
      "Remove it from its position first to send it for repair.",
    );
  });

  it("a manager has them beside Edit; a viewer reads the page and has none; an operator does not even find the unit", async () => {
    const manager = await createRig(811, "manager");
    const m = await plant(manager);
    const mv = renderAt(manager, `/components/${m.id}`);
    await screen.findByTestId("component-serial", {}, SLOW);
    expect(has("cmp-send-repair")).toBe(true);
    expect(screen.getByRole("link", { name: "Edit" })).toBeTruthy();
    mv.unmount();

    const viewer = await createRig(812, "viewer");
    const v = await plant(viewer);
    const vv = renderAt(viewer, `/components/${v.id}`);
    await screen.findByTestId("component-serial", {}, SLOW);
    expect(has("cmp-send-repair")).toBe(false);
    expect(has("cmp-back-in-stock")).toBe(false);
    expect(has("cmp-repair-hint")).toBe(false);
    expect(has("record-history")).toBe(true);
    vv.unmount();

    const operator = await createRig(813, "operator");
    const o = await plant(operator);
    renderAt(operator, `/components/${o.id}`);
    expect(await screen.findByText("Component not found", {}, SLOW)).toBeTruthy();
    expect(has("cmp-send-repair")).toBe(false);
  });
});

describe("Send for repair… and Back in stock (contracts §164.3)", { timeout: 60_000 }, () => {
  it("sends a removed unit out with one update, hides it from Install, brings it back with its own serial", async () => {
    const rig = await createRig(820, "technician");
    const { position, id } = await plant(rig, { status: "removed", note: "Bearing noise" });
    const view = renderAt(rig, `/components/${id}`);
    await screen.findByTestId("component-serial", {}, SLOW);

    // «Sent to» is required: nothing is written without it
    fireEvent.click(screen.getByTestId("cmp-send-repair"));
    let sheet = screen.getByTestId("cmp-repair-sheet");
    fireEvent.click(within(sheet).getByTestId("cmp-repair-submit"));
    expect(await within(sheet).findByText("Enter where it was sent.")).toBeTruthy();
    expect(updatesOf(rig, id)).toHaveLength(0);

    fireEvent.change(within(sheet).getByLabelText(/^Sent to/), {
      target: { value: " Acme Drives " },
    });
    fireEvent.change(within(sheet).getByLabelText(/^RMA number/), { target: { value: "12345" } });
    fireEvent.change(within(sheet).getByLabelText(/^Expected back/), {
      target: { value: "2026-11-05" },
    });
    fireEvent.click(within(sheet).getByTestId("cmp-repair-submit"));
    await waitFor(() => expect(unitOf(rig, id)?.fields.status).toBe("at_repair"), SLOW);
    // one update, the status and the note, nothing about the place; nothing refused
    const sent = updatesOf(rig, id);
    expect(sent).toHaveLength(1);
    expect(
      Object.keys(sent[0]?.op.payload ?? {})
        .filter((k) => !k.startsWith("_"))
        .sort(),
    ).toEqual(["note", "status", "updated_at"]);
    expect(unitOf(rig, id)?.fields.note).toMatch(
      /^Sent for repair \d{4}-\d{2}-\d{2} · Acme Drives · RMA 12345 · back by 2026-11-05\nBearing noise$/,
    );
    expect(refused(rig)).toEqual([]);
    // the page: amber At repair, the note on two lines, only Back in stock
    await waitFor(() =>
      expect(screen.getByTestId("component-status").textContent).toBe("At repair"),
    );
    expect(screen.getByTestId("component-position").textContent).toBe("At repair, not installed");
    expect(screen.getByTestId("component-note").textContent).toContain("RMA 12345");
    expect(has("cmp-send-repair")).toBe(false);
    expect(has("cmp-repair-sheet")).toBe(false);
    view.unmount();

    // Install offers only «New component…»: the unit at repair is not a spare
    const pos = renderAt(rig, `/assets/${position}`);
    const block = await screen.findByTestId("position-component", {}, SLOW);
    fireEvent.click(within(block).getByTestId("cmp-install"));
    let source = within(within(block).getByTestId("cmp-sheet")).getByLabelText(
      "Which component",
    ) as HTMLSelectElement;
    expect([...source.options].map((o) => o.value)).toEqual(["new"]);
    pos.unmount();

    // Back in stock: one update, a spare again with the same serial
    rig.clock.advance(60_000);
    const again = renderAt(rig, `/components/${id}`);
    await screen.findByTestId("component-serial", {}, SLOW);
    fireEvent.click(screen.getByTestId("cmp-back-in-stock"));
    sheet = screen.getByTestId("cmp-back-sheet");
    fireEvent.change(within(sheet).getByLabelText(/^What was done/), {
      target: { value: "Rebuilt, new bearings" },
    });
    fireEvent.click(within(sheet).getByTestId("cmp-back-submit"));
    await waitFor(() => expect(unitOf(rig, id)?.fields.status).toBe("spare"), SLOW);
    expect(updatesOf(rig, id)).toHaveLength(2);
    expect(unitOf(rig, id)?.fields.serial).toBe("M-100");
    expect(unitOf(rig, id)?.fields.note).toMatch(
      /^Back in stock \d{4}-\d{2}-\d{2} · Rebuilt, new bearings\nSent for repair .* · Acme Drives/,
    );
    expect(refused(rig)).toEqual([]);
    await waitFor(() => expect(screen.getByTestId("component-status").textContent).toBe("Spare"));
    expect(screen.getByTestId("component-position").textContent).toBe("In stock, not installed");
    expect(has("cmp-back-in-stock")).toBe(false);
    expect(has("cmp-send-repair")).toBe(true);
    again.unmount();

    // and Install offers it again, by its own serial
    renderAt(rig, `/assets/${position}`);
    const block2 = await screen.findByTestId("position-component", {}, SLOW);
    fireEvent.click(within(block2).getByTestId("cmp-install"));
    source = within(within(block2).getByTestId("cmp-sheet")).getByLabelText(
      "Which component",
    ) as HTMLSelectElement;
    expect(source.value).toBe(id);
    expect([...source.options].map((o) => o.textContent)).toContain("M-100 · Motor 2.2 kW");
  });

  it("works offline: the unit shows At repair at once and the update goes through when the phone is back", async () => {
    const rig = await createRig(821, "technician");
    const { id } = await plant(rig);
    renderAt(rig, `/components/${id}`);
    await screen.findByTestId("component-serial", {}, SLOW);
    rig.flags.offline = true;
    fireEvent.click(screen.getByTestId("cmp-send-repair"));
    const sheet = screen.getByTestId("cmp-repair-sheet");
    fireEvent.change(within(sheet).getByLabelText(/^Sent to/), { target: { value: "Acme" } });
    fireEvent.click(within(sheet).getByTestId("cmp-repair-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("component-status").textContent).toBe("At repair"),
    );
    expect(unitOf(rig, id)?.fields.status).toBe("spare");
    expect(await rig.appPending()).toHaveLength(1);
    comeOnline(rig);
    await waitFor(() => expect(unitOf(rig, id)?.fields.status).toBe("at_repair"), SLOW);
    await waitFor(async () => expect(await rig.appPending()).toEqual([]), SLOW);
    expect(refused(rig)).toEqual([]);
  });

  it("two phones: a unit installed meanwhile makes the late Send for repair land in Needs attention, never a silent move", async () => {
    const rig = await createRig(822, "technician");
    const { position, id } = await plant(rig);
    renderAt(rig, `/components/${id}`);
    await screen.findByTestId("component-serial", {}, SLOW);
    // this phone goes offline with the unit still a spare on screen; another phone installs it
    rig.flags.offline = true;
    fireEvent.click(screen.getByTestId("cmp-send-repair"));
    const sheet = screen.getByTestId("cmp-repair-sheet");
    fireEvent.change(within(sheet).getByLabelText(/^Sent to/), { target: { value: "Acme" } });
    fireEvent.click(within(sheet).getByTestId("cmp-repair-submit"));
    rig.clock.advance(1000);
    await pushAccepted(rig.authority, rig.stand.system, [
      await rig.stand.system.op("component_instance", id, "update", {
        status: "installed",
        position_id: position,
        installed_at: rig.clock.now(),
      }),
    ]);
    comeOnline(rig);
    await waitFor(() => expect(refused(rig)).toHaveLength(1), SLOW);
    expect(JSON.stringify(refused(rig)[0]?.receipt.result)).toContain("position_invalid");
    expect(unitOf(rig, id)?.fields).toMatchObject({ status: "installed", position_id: position });
  });
});

describe("History on the unit page (contracts §164.4)", { timeout: 40_000 }, () => {
  it("has the History button; the sheet words a unit sent out and brought back", async () => {
    const rig = await createRig(830, "technician");
    const { id } = await plant(rig, { status: "at_repair" });
    const T = Date.UTC(2026, 9, 21, 15, 0, 0);
    const line = (n: number, fields: HistoryLine["fields"]): HistoryLine => ({
      id: 100 - n,
      at: T - n * 60_000,
      received_at: T - n * 60_000 + 1000,
      actor_id: "someone-unknown",
      node: "phone",
      entity: "component_instance",
      entity_id: id,
      kind: "update",
      fields,
      reason: null,
    });
    const answer = {
      entity: "component_instance",
      id,
      lines: [
        line(1, [
          { field: "note", before: "x".repeat(70), after: "y".repeat(90) },
          { field: "status", before: "at_repair", after: "spare" },
        ]),
        line(2, [
          { field: "note", before: null, after: "z".repeat(80) },
          { field: "status", before: "removed", after: "at_repair" },
        ]),
        line(3, [{ field: "name", before: "Motor", after: "Motor 2.2 kW" }]),
      ],
      next: null,
      complete: true,
      since: null,
    };
    const fetchFn = vi.fn(
      async (_input: RequestInfo | URL) => new Response(JSON.stringify(answer), { status: 200 }),
    );
    const api = new HistoryApi({ fetch: fetchFn as unknown as typeof fetch });
    renderAt(rig, `/components/${id}`, api);
    fireEvent.click(await screen.findByTestId("record-history", {}, SLOW));
    const sheet = await screen.findByTestId("history-sheet");
    const lines = await within(sheet).findAllByTestId("history-line");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain(`/api/history/component_instance/${id}`);
    const what = lines.map((l) => within(l).getByTestId("history-what").textContent ?? "");
    expect(what[0]).toContain("Back in stock");
    expect(what[0]).toContain("Status: At repair → Spare");
    expect(what[0]).toContain("Note changed");
    expect(what[1]).toContain("Sent for repair");
    expect(what[1]).toContain("Status: Removed → At repair");
    // an ordinary edit has no heading of its own
    expect(what[2]).not.toContain("Sent for repair");
    expect(what[2]).not.toContain("Back in stock");
    expect(what[2]).toContain("Name: Motor → Motor 2.2 kW");
  });
});
