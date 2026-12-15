// Downtime and the asset history in the app (contracts §29), against the in-process authority on
// the real matrix: "Machine stopped" and "Machine running again" on the asset page write one
// `downtime_event` create and one update; an operator ends any stop of the site (contracts §173), a
// viewer none; a request with
// the machine stopped records the stop (or joins the asset's ongoing one); Accept gives the new
// work order to it; the Done sheet's "Machine is running again" ends it; the History section
// merges everything with its chips and the parts of a machine.

import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { RequestNewPage } from "../pages/RequestNewPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const HOUR = 3_600_000;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/requests/new" element={<RequestNewPage />} />
        <Route path="/requests/:id" element={<RequestDetailPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

/** A record created by the stand's system admin, pulled into the rig. */
async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  const kind = entity === "comment" ? "append" : "create";
  await pushAccepted(rig.authority, system, [await system.op(entity, id, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function downtimeOf(rig: Rig, assetId: string) {
  return [...rig.authority.store.scan("downtime_event")].filter(
    (d) => d.fields.asset_id === assetId,
  );
}

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the Downtime block of the asset page (contracts §29)", { timeout: 30_000 }, () => {
  it("Machine stopped writes one create with the sheet's fields; running again ends it", async () => {
    const rig = await createRig(600, "technician");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Filler 3" });
    const request = await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: asset,
      title: "Filler jammed",
      status: "new",
      reporter_id: null,
    });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    expect(block.getAttribute("data-down")).toBe("false");
    fireEvent.click(within(block).getByTestId("downtime-stop"));
    const sheet = within(block).getByTestId("downtime-sheet");
    fireEvent.change(within(sheet).getByLabelText("Reason"), { target: { value: "no_material" } });
    fireEvent.change(within(sheet).getByLabelText(/^Note/), { target: { value: "No caps left" } });
    // set back an hour and a half, to a request of the asset
    const started = new Date(Date.now() - 1.5 * HOUR);
    started.setSeconds(0, 0);
    const pad = (n: number) => String(n).padStart(2, "0");
    const local = `${started.getFullYear()}-${pad(started.getMonth() + 1)}-${pad(started.getDate())}T${pad(started.getHours())}:${pad(started.getMinutes())}`;
    fireEvent.change(within(sheet).getByLabelText("Stopped at"), { target: { value: local } });
    fireEvent.change(within(sheet).getByLabelText(/^Link to/), {
      target: { value: `request:${request}` },
    });
    fireEvent.click(within(sheet).getByRole("button", { name: "Record the stop" }));

    await waitFor(() => expect(downtimeOf(rig, asset)).toHaveLength(1), SLOW);
    const [event] = downtimeOf(rig, asset);
    expect(event?.fields).toMatchObject({
      site_id: SITE_1,
      asset_id: asset,
      started_at: started.getTime(),
      reason: "no_material",
      note: "No caps left",
      request_id: request,
      reported_by: rig.person.actor_id,
    });
    await waitFor(() => expect(block.getAttribute("data-down")).toBe("true"));
    expect(within(block).getByTestId("downtime-lamp").textContent).toMatch(
      // `useNow` reads the clock at mount and every 30 s: on a busy machine the lamp may still
      // show the minute before the test set the start, so 1 h 29 min is as right as 1 h 30.
      /Down since .* · 1 h (29|3\d) min/,
    );
    // the asset's status is a separate record (plan 3.3 item 9)
    expect(rig.authority.store.get("asset", asset)?.fields.status).toBeUndefined();

    // the stop has a reason: running again asks nothing (contracts §144)
    expect(within(block).queryByTestId("downtime-end-reason")).toBeNull();
    fireEvent.click(within(block).getByTestId("downtime-running"));
    await waitFor(
      () => expect(typeof downtimeOf(rig, asset)[0]?.fields.ended_at).toBe("number"),
      SLOW,
    );
    expect(downtimeOf(rig, asset)[0]?.fields.reason).toBe("no_material");
    await waitFor(() => expect(block.getAttribute("data-down")).toBe("false"));
    const last = within(block).getByTestId("downtime-last");
    expect(within(last).getAllByRole("listitem")).toHaveLength(1);
    expect(last.textContent).toContain("No material");
    expect(last.textContent).toMatch(/1 h (29|3\d) min/);

    // the history has both ends of the stop, the running-again one with its duration
    const history = screen.getByTestId("asset-history");
    fireEvent.click(within(history).getByRole("button", { name: /^Downtime/ }));
    const items = within(within(history).getByTestId("history-items")).getAllByRole("listitem");
    expect(items.map((li) => li.getAttribute("data-kind"))).toEqual([
      "downtime_ended",
      "downtime_started",
    ]);
    expect(items[0]?.textContent).toMatch(/Machine running again.*1 h (29|3\d) min/);
    expect(items[1]?.textContent).toContain("No material");
  });

  it("the Machine stopped sheet starts at Not specified and lists every built-in reason in order (contracts §144)", async () => {
    const rig = await createRig(603, "technician");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Filler 4" });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    fireEvent.click(await within(block).findByTestId("downtime-stop"));
    const select = within(block).getByTestId("downtime-reason-select") as HTMLSelectElement;
    expect(select.value).toBe("unspecified");
    expect([...select.options].map((o) => o.textContent)).toEqual([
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
    fireEvent.click(within(block).getByRole("button", { name: "Record the stop" }));
    await waitFor(() => expect(downtimeOf(rig, asset)).toHaveLength(1), SLOW);
    expect(downtimeOf(rig, asset)[0]?.fields.reason).toBe("unspecified");
    await waitFor(() =>
      expect(within(block).getByTestId("downtime-last").textContent).toContain("Not specified"),
    );
  });

  it("Machine running again asks why a stop with no reason ended: Not specified is preselected and the choice goes with the end (contracts §144)", async () => {
    const rig = await createRig(604, "technician");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Filler 5" });
    // a stop recorded without the field reads as Not specified, one with it too
    const stop = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - HOUR,
    });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    await waitFor(() => expect(block.getAttribute("data-down")).toBe("true"));
    expect(within(block).getByTestId("downtime-last").textContent).toContain("Not specified");
    const select = (await within(block).findByTestId("downtime-end-reason")) as HTMLSelectElement;
    expect(select.value).toBe("unspecified");
    expect(within(block).getByLabelText("Reason")).toBe(select);
    expect([...select.options].map((o) => o.textContent)).toEqual([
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
    fireEvent.change(select, { target: { value: "bad_material" } });
    fireEvent.click(within(block).getByTestId("downtime-running"));
    await waitFor(
      () =>
        expect(typeof rig.authority.store.get("downtime_event", stop)?.fields.ended_at).toBe(
          "number",
        ),
      SLOW,
    );
    // the reason and the end are one update
    expect(rig.authority.store.get("downtime_event", stop)?.fields.reason).toBe("bad_material");
    const updates = rig.authority.log.filter(
      (e) => e.op.entity === "downtime_event" && e.op.kind === "update",
    );
    expect(updates).toHaveLength(1);
    await waitFor(() => expect(block.getAttribute("data-down")).toBe("false"));
    expect(within(block).getByTestId("downtime-last").textContent).toContain("Bad material");
    expect(within(block).queryByTestId("downtime-end-reason")).toBeNull();
  });

  it("leaving the Reason select alone ends the stop and keeps it Not specified", async () => {
    const rig = await createRig(605, "manager");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Filler 6" });
    const stop = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - HOUR,
      reason: "unspecified",
    });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    await within(block).findByTestId("downtime-end-reason");
    fireEvent.click(within(block).getByTestId("downtime-running"));
    await waitFor(
      () =>
        expect(typeof rig.authority.store.get("downtime_event", stop)?.fields.ended_at).toBe(
          "number",
        ),
      SLOW,
    );
    expect(rig.authority.store.get("downtime_event", stop)?.fields.reason).toBe("unspecified");
  });

  it("an operator ends a stop someone else recorded, or nobody did: the button shows, the end is ended_at alone, no reason is asked (contracts §173)", async () => {
    const rig = await createRig(601, "operator");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press 1" });
    const request = await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: asset,
      title: "Press jammed",
      status: "new",
      reporter_id: null,
    });
    // a mechanic's stop he forgot to end, and one /report made (no reporter): both are on the lamp
    const mechanic = await seedBySystem(rig, "person", { name: "Tom Tech" });
    const byMechanic = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - 2 * HOUR,
      reason: "breakdown",
      reported_by: mechanic,
      request_id: request,
    });
    const anonymous = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - HOUR,
      reported_by: null,
    });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    await waitFor(() => expect(block.getAttribute("data-down")).toBe("true"));
    // the operator does not record a second stop on a machine that is down, and is not asked why
    expect(within(block).queryByTestId("downtime-stop")).toBeNull();
    expect(within(block).queryByTestId("downtime-end-reason")).toBeNull();
    fireEvent.click(await within(block).findByTestId("downtime-running"));
    await waitFor(() => {
      for (const id of [byMechanic, anonymous]) {
        expect(typeof rig.authority.store.get("downtime_event", id)?.fields.ended_at).toBe(
          "number",
        );
      }
    }, SLOW);
    await waitFor(() => expect(block.getAttribute("data-down")).toBe("false"));
    // nothing but the end: the mechanic's reason, request and recorder stand, no work order, no reason set
    const kept = rig.authority.store.get("downtime_event", byMechanic)?.fields;
    expect(kept).toMatchObject({ reason: "breakdown", request_id: request });
    expect(kept?.work_order_id ?? null).toBeNull();
    expect(
      rig.authority.store.get("downtime_event", anonymous)?.fields.reason ?? "unspecified",
    ).toBe("unspecified");
    const updates = rig.authority.log.filter(
      (e) => e.op.entity === "downtime_event" && e.op.kind === "update",
    );
    expect(updates).toHaveLength(2);
    for (const e of updates) {
      expect(e.receipt.result.status).toBe("accepted");
      const written = Object.keys(e.op.payload).filter((k) => !k.startsWith("_"));
      expect(written.filter((k) => !["ended_at", "updated_at", "by", "at"].includes(k))).toEqual(
        [],
      );
    }
    // the button is gone with the stop
    expect(within(block).queryByTestId("downtime-running")).toBeNull();
  });

  it("a viewer sees the lamp of a stop and no button to end it or to record one", async () => {
    const rig = await createRig(603, "viewer");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press 3" });
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - HOUR,
      reason: "breakdown",
      reported_by: null,
    });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    await waitFor(() => expect(block.getAttribute("data-down")).toBe("true"));
    expect(within(block).getByTestId("downtime-lamp").textContent).toContain("Down since");
    expect(within(block).queryByTestId("downtime-running")).toBeNull();
    expect(within(block).queryByTestId("downtime-stop")).toBeNull();
  });

  it("the operator's own stop: created as them, ended by them", async () => {
    const rig = await createRig(602, "operator");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press 2" });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    fireEvent.click(await within(block).findByTestId("downtime-stop"));
    fireEvent.click(
      within(within(block).getByTestId("downtime-sheet")).getByRole("button", {
        name: "Record the stop",
      }),
    );
    await waitFor(() => expect(downtimeOf(rig, asset)).toHaveLength(1), SLOW);
    expect(downtimeOf(rig, asset)[0]?.fields.reported_by).toBe(rig.person.actor_id);
    expect(downtimeOf(rig, asset)[0]?.fields.reason).toBe("unspecified");
    await within(block).findByTestId("downtime-running");
    // an operator may not set the reason (contracts §144): the stop ends without asking
    expect(within(block).queryByTestId("downtime-end-reason")).toBeNull();
    fireEvent.click(within(block).getByTestId("downtime-running"));
    await waitFor(
      () => expect(typeof downtimeOf(rig, asset)[0]?.fields.ended_at).toBe("number"),
      SLOW,
    );
    const refused = rig.authority.log.filter(
      (e) => e.op.entity === "downtime_event" && e.receipt.result.status !== "accepted",
    );
    expect(refused).toEqual([]);
  });
});

describe("the mark of a stop the LK On device recorded (contracts §147)", {
  timeout: 30_000,
}, () => {
  /** An asset with a device's stop (open) and a person's older, ended one. */
  async function twoStops(seed: number, role: "technician" | "operator") {
    const rig = await createRig(seed, { role, systemWrites: true });
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: `Press ${seed}` });
    const fromDevice = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - HOUR,
      source: "device",
    });
    const byPerson = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - 4 * HOUR,
      ended_at: Date.now() - 3 * HOUR,
      reason: "breakdown",
    });
    return { rig, asset, fromDevice, byPerson };
  }

  it("a stop the device recorded reads «From the device»; a person's stop does not", async () => {
    const { rig, asset } = await twoStops(640, "technician");
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    const last = await within(block).findByTestId("downtime-last");
    await waitFor(() => expect(within(last).getAllByRole("listitem")).toHaveLength(2), SLOW);
    const [device, person] = within(last).getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(within(device).getByTestId("downtime-source").textContent).toBe("From the device");
    expect(device.getAttribute("data-ongoing")).toBe("true");
    expect(within(person).queryByTestId("downtime-source")).toBeNull();
    expect(person.textContent).toContain("Breakdown");
    // exactly one mark on the block: the lamp and the sheet say nothing of it
    expect(within(block).getAllByTestId("downtime-source")).toHaveLength(1);
  });

  it("the device's cause is a line of the stop's note, shown as it is, under what a person wrote (contracts §148)", async () => {
    const rig = await createRig(642, { role: "operator", systemWrites: true });
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press 642" });
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - HOUR,
      ended_at: Date.now() - HOUR / 2,
      source: "device",
      note: "Belt off\nAlarm F12: Motor overtemperature",
    });
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    const last = await within(block).findByTestId("downtime-last");
    const [stop] = (await within(last).findAllByRole("listitem")) as [HTMLElement];
    const note = stop.querySelector(".downtime__note");
    expect(note?.textContent).toBe("Belt off\nAlarm F12: Motor overtemperature");
    expect(within(stop).getByTestId("downtime-source").textContent).toBe("From the device");
  });

  it("a technician has History on each stop (its own testid, not the page's); an operator has none and still sees the mark", async () => {
    const tech = await twoStops(641, "technician");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    renderAt(tech.rig, `/assets/${tech.asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    await waitFor(
      () => expect(within(block).getAllByTestId("downtime-history")).toHaveLength(2),
      SLOW,
    );
    // the page's own History (the asset's, a row of the page's ⋯ since §183.3) is still the only
    // `record-history`
    fireEvent.click(screen.getByTestId("page-menu"));
    expect(
      within(screen.getByTestId("page-menu-sheet")).getAllByTestId("record-history"),
    ).toHaveLength(1);
    fireEvent.click(screen.getByTestId("page-menu"));
    // it asks the server for the stop's history, by the stop's id
    const first = within(block).getAllByTestId("downtime-history")[0] as HTMLElement;
    fireEvent.click(first);
    await screen.findByTestId("history-sheet");
    await waitFor(() =>
      expect(
        fetchSpy.mock.calls.some(([url]) =>
          String(url).includes(`/api/history/downtime_event/${tech.fromDevice}`),
        ),
      ).toBe(true),
    );
    fireEvent.click(screen.getByTestId("history-close"));
    cleanup();

    const op = await twoStops(642, "operator");
    renderAt(op.rig, `/assets/${op.asset}`);
    const opBlock = await screen.findByTestId("downtime", {}, SLOW);
    await waitFor(
      () =>
        expect(within(opBlock).getByTestId("downtime-source").textContent).toBe("From the device"),
      SLOW,
    );
    expect(within(opBlock).queryByTestId("downtime-history")).toBeNull();
  });

  it("in Spanish", async () => {
    await activateLocale("es");
    const { rig, asset } = await twoStops(643, "technician");
    renderAt(rig, `/assets/${asset}`);
    const block = await screen.findByTestId("downtime", {}, SLOW);
    await waitFor(
      () =>
        expect(within(block).getByTestId("downtime-source").textContent).toBe(
          "Desde el dispositivo",
        ),
      SLOW,
    );
    expect(within(block).getAllByTestId("downtime-history")[0]?.textContent).toBe("Historial");
  });
});

describe("a stopped machine from a request, Accept and Done (contracts §29)", {
  timeout: 30_000,
}, () => {
  it("/requests/new stopped with an asset records the stop with the request", async () => {
    const rig = await createRig(610, "operator");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Conveyor 2" });
    renderAt(rig, `/requests/new?asset=${asset}`);
    const form = await screen.findByRole("form", { name: "Report a problem" });
    await waitFor(() =>
      expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(asset),
    );
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Belt off" },
    });
    fireEvent.click(within(form).getByLabelText("Is the machine stopped?"));
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(() => expect(downtimeOf(rig, asset)).toHaveLength(1), SLOW);
    const request = [...rig.authority.store.scan("request")][0];
    expect(downtimeOf(rig, asset)[0]?.fields).toMatchObject({
      site_id: SITE_1,
      reason: "unspecified",
      request_id: request?.entity_id,
      reported_by: rig.person.actor_id,
    });
  });

  it("an asset already down: the request joins its ongoing stop; not stopped: nothing", async () => {
    const rig = await createRig(611, "technician");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Oven" });
    const ongoing = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - HOUR,
      reason: "breakdown",
    });
    const view = renderAt(rig, `/requests/new?asset=${asset}`);
    let form = await screen.findByRole("form", { name: "Report a problem" });
    await waitFor(() =>
      expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(asset),
    );
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Oven cold" },
    });
    fireEvent.click(within(form).getByLabelText("Is the machine stopped?"));
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(
      () =>
        expect(rig.authority.store.get("downtime_event", ongoing)?.fields.request_id).toBeTruthy(),
      SLOW,
    );
    expect(downtimeOf(rig, asset)).toHaveLength(1);
    view.unmount();

    renderAt(rig, `/requests/new?asset=${asset}`);
    form = await screen.findByRole("form", { name: "Report a problem" });
    await waitFor(() =>
      expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(asset),
    );
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Door squeaks" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(() => expect([...rig.authority.store.scan("request")]).toHaveLength(2), SLOW);
    expect(downtimeOf(rig, asset)).toHaveLength(1);
  });

  it("Accept gives the new work order to the stop; Done with running again ends it", async () => {
    const rig = await createRig(612, "manager");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Capper" });
    const request = await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: asset,
      title: "Capper stopped",
      status: "new",
      reporter_id: null,
      priority: "critical",
    });
    const stop = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - 2 * HOUR,
      reason: "breakdown",
      request_id: request,
    });
    renderAt(rig, `/requests/${request}`);
    const bar = await screen.findByTestId("req-actions", {}, SLOW);
    fireEvent.click(within(bar).getByRole("button", { name: "Accept" }));
    fireEvent.click(await within(bar).findByRole("button", { name: /Create work order/ }));
    await waitFor(
      () =>
        expect(rig.authority.store.get("downtime_event", stop)?.fields.work_order_id).toBeTruthy(),
      SLOW,
    );
    const woId = String(rig.authority.store.get("downtime_event", stop)?.fields.work_order_id);
    expect(rig.authority.store.get("request", request)?.fields.work_order_id).toBe(woId);

    // the work order's page: Start, then Done with the box checked
    const actions = await screen.findByTestId("wo-actions", {}, SLOW);
    fireEvent.click(within(actions).getByRole("button", { name: "Start" }));
    fireEvent.click(await within(actions).findByRole("button", { name: "Done" }, SLOW));
    const sheet = within(actions).getByTestId("wo-done");
    const running = within(sheet).getByLabelText("Machine is running again") as HTMLInputElement;
    expect(running.checked).toBe(true);
    fireEvent.click(within(sheet).getByRole("button", { name: "Confirm done" }));
    await waitFor(
      () =>
        expect(typeof rig.authority.store.get("downtime_event", stop)?.fields.ended_at).toBe(
          "number",
        ),
      SLOW,
    );
    expect(rig.authority.store.get("work_order", woId)?.fields.status).toBe("done");
  });

  it("the Done sheet asks why a stop with no reason ended, for a technician; the choice goes with the end (contracts §144)", async () => {
    const rig = await createRig(614, "technician");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Sealer" });
    const stop = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - HOUR,
      reason: "unspecified",
    });
    const wo = await seedWorkOrder(rig, { status: "in_progress", asset_id: asset });
    renderAt(rig, `/work-orders/${wo}`);
    const actions = await screen.findByTestId("wo-actions", {}, SLOW);
    fireEvent.click(within(actions).getByRole("button", { name: "Done" }));
    const sheet = within(actions).getByTestId("wo-done");
    const select = (await within(sheet).findByTestId("wo-done-reason")) as HTMLSelectElement;
    expect(select.value).toBe("unspecified");
    expect(within(sheet).getByLabelText("Reason")).toBe(select);
    expect([...select.options].map((o) => o.textContent)).toContain("Bad material");
    // clearing the box leaves the stop alone, so the select goes with it
    fireEvent.click(within(sheet).getByLabelText("Machine is running again"));
    expect(within(sheet).queryByTestId("wo-done-reason")).toBeNull();
    fireEvent.click(within(sheet).getByLabelText("Machine is running again"));
    fireEvent.change(within(sheet).getByTestId("wo-done-reason"), {
      target: { value: "breakdown" },
    });
    fireEvent.click(within(sheet).getByRole("button", { name: "Confirm done" }));
    await waitFor(
      () =>
        expect(typeof rig.authority.store.get("downtime_event", stop)?.fields.ended_at).toBe(
          "number",
        ),
      SLOW,
    );
    expect(rig.authority.store.get("downtime_event", stop)?.fields.reason).toBe("breakdown");
    expect(rig.authority.store.get("downtime_event", stop)?.fields.work_order_id).toBe(wo);
    expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("done");
  });

  it("the Done sheet leaves the stop alone when the box is cleared, and has no box on a running asset", async () => {
    const rig = await createRig(613, "technician");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Labeller" });
    const running = await seedWorkOrder(rig, { status: "in_progress" });
    const view = renderAt(rig, `/work-orders/${running}`);
    let actions = await screen.findByTestId("wo-actions", {}, SLOW);
    fireEvent.click(within(actions).getByRole("button", { name: "Done" }));
    expect(within(actions).queryByTestId("wo-done-running")).toBeNull();
    view.unmount();

    const stop = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: Date.now() - HOUR,
      reason: "breakdown",
    });
    const wo = await seedWorkOrder(rig, { status: "in_progress", asset_id: asset });
    renderAt(rig, `/work-orders/${wo}`);
    actions = await screen.findByTestId("wo-actions", {}, SLOW);
    fireEvent.click(within(actions).getByRole("button", { name: "Done" }));
    const sheet = within(actions).getByTestId("wo-done");
    // the stop has a reason (a breakdown): the Done sheet asks nothing (contracts §144)
    expect(within(sheet).queryByTestId("wo-done-reason")).toBeNull();
    fireEvent.click(within(sheet).getByLabelText("Machine is running again"));
    fireEvent.click(within(sheet).getByRole("button", { name: "Confirm done" }));
    await waitFor(
      () => expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("done"),
      SLOW,
    );
    expect(rig.authority.store.get("downtime_event", stop)?.fields.ended_at ?? null).toBeNull();
  });
});

describe("the History section of the asset page (contracts §29)", { timeout: 30_000 }, () => {
  it("merges work, requests, downtime and notes; chips filter; parts are included by default", async () => {
    const rig = await createRig(620, "manager");
    const machine = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Line 4" });
    const part = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Gearbox",
      code: "GB-1",
      kind: "sub_assembly",
      parent_id: machine,
    });
    await seedWorkOrder(rig, {
      asset_id: machine,
      title: "Align the rollers",
      status: "done",
      closed_at: Date.now(),
    });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: part,
      title: "Gearbox hot",
      status: "new",
      reporter_id: null,
    });
    await seedBySystem(rig, "comment", { entity: "asset", entity_id: machine, body: "Oiled" });
    renderAt(rig, `/assets/${machine}`);
    const history = await screen.findByTestId("asset-history", {}, SLOW);
    const kinds = () =>
      within(history)
        .queryAllByRole("listitem")
        .map((li) => li.getAttribute("data-kind"));
    await waitFor(() => expect(kinds()).toHaveLength(4));
    expect(new Set(kinds())).toEqual(
      new Set(["wo_created", "wo_done", "request_created", "comment"]),
    );
    // the part's request says which part
    const partItem = within(history)
      .getAllByRole("listitem")
      .find((li) => li.getAttribute("data-kind") === "request_created");
    expect(partItem?.textContent).toContain("GB-1 · Gearbox");
    fireEvent.click(within(history).getByRole("button", { name: /^Work/ }));
    expect(kinds()).toEqual(["wo_done", "wo_created"]);
    fireEvent.click(within(history).getByRole("button", { name: /^All/ }));
    fireEvent.click(within(history).getByLabelText("Include its parts"));
    await waitFor(() => expect(kinds()).toHaveLength(3));
    expect(kinds()).not.toContain("request_created");
  });

  it("shows the latest 20, then 50 more at a time", async () => {
    const rig = await createRig(621, "manager");
    const asset = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Busy press" });
    const { system } = rig.stand;
    const ops = [];
    for (let i = 0; i < 30; i++) {
      ops.push(
        await system.op("comment", system.newId(), "append", {
          entity: "asset",
          entity_id: asset,
          body: `Note ${i}`,
        }),
      );
    }
    await pushAccepted(rig.authority, system, ops);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, `/assets/${asset}`);
    const history = await screen.findByTestId("asset-history", {}, SLOW);
    await waitFor(() => expect(within(history).getAllByRole("listitem")).toHaveLength(20));
    fireEvent.click(within(history).getByRole("button", { name: "Show more" }));
    expect(within(history).getAllByRole("listitem")).toHaveLength(30);
    expect(within(history).queryByRole("button", { name: "Show more" })).toBeNull();
  });
});
