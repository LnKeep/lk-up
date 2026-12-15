// Time & cost on the work order page (contracts §40), against the in-process authority on the real
// matrix: a technician assignee logs their time (the rate copied from their person) and adds a
// cost, the totals follow, they name a helper (one update of `helper_ids`); a manager retracts a
// wrong entry (struck through, counted for nothing) and the total reads "incomplete" while an
// entry has no rate; an operator helper moves the work order but sees no costs at all.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

function renderPage(rig: Rig, id: string) {
  return render(
    <rig.App path={`/work-orders/${id}`}>
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

/** A record written by the stand's system admin (not this node), pulled into the rig. */
async function bySystem(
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

/** A second person with a membership on the site, named. */
async function colleague(
  rig: Rig,
  name: string,
  role: string,
  rate: number | null,
): Promise<string> {
  const id = await bySystem(rig, "person", { name, hourly_rate: rate });
  await bySystem(rig, "membership", { person_id: id, site_id: SITE_1, role });
  return id;
}

function laborRows(rig: Rig, woId: string) {
  return [...rig.authority.store.scan("labor_entry")].filter(
    (s) => s.cls === "row" && s.fields.work_order_id === woId,
  );
}

describe("Time & cost (contracts §40)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("the assignee logs time at their rate, adds a cost, names a helper; the totals follow", async () => {
    const rig = await createRig(240, "technician");
    await bySystem(rig, "person", { hourly_rate: 30 }, "update", rig.person.actor_id);
    const olga = await colleague(rig, "Olga Operator", "operator", null);
    const id = await seedWorkOrder(rig, {
      title: "Rotor bearing change",
      assignee_id: rig.person.actor_id,
    });
    renderPage(rig, id);
    const section = await screen.findByRole("region", { name: "Time & cost" });
    expect(within(section).getByText("No helpers.")).toBeTruthy();
    expect(within(section).getByText("No time logged yet.")).toBeTruthy();
    expect(within(section).getByTestId("wo-total").textContent).toBe("$0.00");

    // Log time: 1:30 at $30/h
    fireEvent.click(within(section).getByRole("button", { name: "Log time…" }));
    const form = within(section).getByRole("form", { name: "Log time" });
    // the only person offered is oneself (the assignee)
    const who = within(form).getByLabelText("Whose time") as HTMLSelectElement;
    expect([...who.options].map((o) => o.value)).toEqual([rig.person.actor_id]);
    fireEvent.click(within(form).getByRole("button", { name: "Save time" }));
    expect(
      await within(form).findByText("Enter the time worked: at least one minute."),
    ).toBeTruthy();
    // Two fields for the phone's number pad (it has no colon): hours and minutes.
    const duration = within(form).getByRole("group", { name: "Time worked" });
    fireEvent.change(within(duration).getByLabelText("hours"), { target: { value: "1" } });
    fireEvent.change(within(duration).getByLabelText("minutes"), { target: { value: "30" } });
    fireEvent.change(within(form).getByLabelText(/^Note/), { target: { value: "Bearing out" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save time" }));
    await waitFor(() => expect(laborRows(rig, id)).toHaveLength(1));
    expect(laborRows(rig, id)[0]?.fields).toMatchObject({
      site_id: SITE_1,
      person_id: rig.person.actor_id,
      minutes: 90,
      rate_at: 30,
      note: "Bearing out",
      by: rig.person.actor_id,
    });
    const entry = await within(section).findByTestId("wo-labor-entry");
    expect(entry.textContent).toContain("1:30");
    expect(entry.textContent).toContain("$30.00/h");
    expect(entry.textContent).toContain("$45.00");
    expect(entry.textContent).toContain("Bearing out");
    // a technician retracts nothing
    expect(within(section).queryByRole("button", { name: "Retract" })).toBeNull();
    await waitFor(() =>
      expect(within(section).getByTestId("wo-total-labor").textContent).toBe("1:30 · $45.00"),
    );
    expect(within(section).getByTestId("wo-total-parts").textContent).toBe("—");
    expect(within(section).getByTestId("wo-total").textContent).toBe("$45.00");
    expect(within(section).queryByTestId("wo-total-incomplete")).toBeNull();

    // Add cost
    fireEvent.click(within(section).getByRole("button", { name: "Add cost…" }));
    const costForm = within(section).getByRole("form", { name: "Add cost" });
    fireEvent.change(within(costForm).getByLabelText("What for"), {
      target: { value: "Crane hire" },
    });
    fireEvent.change(within(costForm).getByLabelText("Amount"), { target: { value: "250,50" } });
    fireEvent.click(within(costForm).getByRole("button", { name: "Save cost" }));
    await waitFor(() =>
      expect([...rig.authority.store.scan("additional_cost")].map((s) => s.fields.amount)).toEqual([
        250.5,
      ]),
    );
    expect((await within(section).findByTestId("wo-cost-entry")).textContent).toContain(
      "Crane hire · $250.50",
    );
    await waitFor(() =>
      expect(within(section).getByTestId("wo-total").textContent).toBe("$295.50"),
    );
    expect(within(section).getByTestId("wo-total-other").textContent).toBe("$250.50");

    // Helpers: the operator, saved as one update of helper_ids
    fireEvent.click(within(section).getByRole("button", { name: "Edit helpers…" }));
    const sheet = within(section).getByRole("form", { name: "Helpers" });
    // the assignee is never offered
    expect(within(sheet).queryByLabelText(/technician/)).toBeNull();
    fireEvent.click(within(sheet).getByLabelText("Olga Operator"));
    fireEvent.click(within(sheet).getByRole("button", { name: "Save helpers" }));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", id)?.fields.helper_ids).toEqual([olga]),
    );
    expect((await within(section).findByTestId("wo-helper")).textContent).toBe("Olga Operator");
    // the time form now offers the helper too
    fireEvent.click(within(section).getByRole("button", { name: "Log time…" }));
    const again = within(section).getByRole("form", { name: "Log time" });
    const people = within(again).getByLabelText("Whose time") as HTMLSelectElement;
    expect([...people.options].map((o) => o.textContent)).toEqual([
      expect.stringMatching(/technician/),
      "Olga Operator",
    ]);
  });

  it("time worked is two number-pad fields: empty is 0, minutes up to 59, stored as total minutes", async () => {
    const rig = await createRig(242, "technician");
    const id = await seedWorkOrder(rig, { title: "Belt guard", assignee_id: rig.person.actor_id });
    renderPage(rig, id);
    const section = await screen.findByRole("region", { name: "Time & cost" });
    fireEvent.click(within(section).getByRole("button", { name: "Log time…" }));
    const form = within(section).getByRole("form", { name: "Log time" });
    const duration = within(form).getByRole("group", { name: "Time worked" });
    const hours = within(duration).getByLabelText("hours") as HTMLInputElement;
    const minutes = within(duration).getByLabelText("minutes") as HTMLInputElement;
    for (const field of [hours, minutes]) {
      expect(field.inputMode).toBe("numeric");
      expect(field.getAttribute("pattern")).toBe("[0-9]*");
      expect(field.maxLength).toBe(2);
    }
    // no hint about a colon any more
    expect(within(form).queryByText(/1:30/)).toBeNull();
    // only digits land in a field, whatever a hardware keyboard types
    fireEvent.change(hours, { target: { value: "1:3" } });
    expect(hours.value).toBe("13");
    fireEvent.change(hours, { target: { value: "" } });
    // minutes 0–59
    fireEvent.change(minutes, { target: { value: "75" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save time" }));
    expect(await within(form).findByText("Minutes: a whole number from 0 to 59.")).toBeTruthy();
    expect(minutes.getAttribute("aria-invalid")).toBe("true");
    expect(duration.getAttribute("aria-describedby")).toBeTruthy();
    // empty hours are 0: 45 minutes
    fireEvent.change(minutes, { target: { value: "45" } });
    expect(within(form).queryByRole("alert")).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "Save time" }));
    await waitFor(() => expect(laborRows(rig, id)).toHaveLength(1));
    expect(laborRows(rig, id)[0]?.fields).toMatchObject({ minutes: 45 });
    expect((await within(section).findByTestId("wo-labor-entry")).textContent).toContain("0:45");
  });

  it("the Labour total reads like its lines: 1:30 and 0:45 make 2:15 (contracts §61.3)", async () => {
    const rig = await createRig(244, "manager");
    const tom = await colleague(rig, "Tom Tech", "technician", 40);
    const id = await seedWorkOrder(rig, { title: "Gearbox oil", assignee_id: tom });
    const day = rig.clock.now();
    for (const minutes of [90, 45]) {
      await bySystem(
        rig,
        "labor_entry",
        {
          site_id: SITE_1,
          work_order_id: id,
          person_id: tom,
          minutes,
          rate_at: 40,
          worked_on: day,
        },
        "append",
      );
    }
    renderPage(rig, id);
    const section = await screen.findByRole("region", { name: "Time & cost" });
    const entries = await within(section).findAllByTestId("wo-labor-entry");
    expect(entries.map((e) => e.textContent?.match(/\d+:\d\d/)?.[0]).sort()).toEqual([
      "0:45",
      "1:30",
    ]);
    expect(within(section).getByTestId("wo-total-labor").textContent).toBe("2:15 · $90.00");
  });

  it("a manager retracts a wrong entry, struck through and counted for nothing; no rate reads incomplete", async () => {
    const rig = await createRig(241, "manager");
    const tom = await colleague(rig, "Tom Tech", "technician", 40);
    const olga = await colleague(rig, "Olga Operator", "operator", null);
    const id = await seedWorkOrder(rig, { title: "Sealer plate", assignee_id: tom });
    const day = rig.clock.now();
    await bySystem(
      rig,
      "labor_entry",
      {
        site_id: SITE_1,
        work_order_id: id,
        person_id: tom,
        minutes: 60,
        rate_at: 40,
        worked_on: day,
      },
      "append",
    );
    await bySystem(
      rig,
      "labor_entry",
      {
        site_id: SITE_1,
        work_order_id: id,
        person_id: olga,
        minutes: 30,
        rate_at: null,
        worked_on: day,
      },
      "append",
    );
    renderPage(rig, id);
    const section = await screen.findByRole("region", { name: "Time & cost" });
    const entries = await within(section).findAllByTestId("wo-labor-entry");
    expect(entries).toHaveLength(2);
    expect(entries[1]?.textContent).toContain("no rate");
    expect(within(section).getByTestId("wo-total-labor").textContent).toContain("1:30 · $40.00");
    expect(within(section).getAllByTestId("wo-total-incomplete").length).toBeGreaterThan(0);
    expect(within(section).getByTestId("wo-total").textContent).toContain("$40.00");
    // the manager may log anyone's time
    fireEvent.click(within(section).getByRole("button", { name: "Log time…" }));
    const form = within(section).getByRole("form", { name: "Log time" });
    const who = within(form).getByLabelText("Whose time") as HTMLSelectElement;
    const offered = [...who.options].map((o) => o.textContent ?? "");
    // everyone with a membership on the site: the stand's admin, the manager, Olga and Tom
    expect(offered).toHaveLength(4);
    expect(offered).toEqual(expect.arrayContaining(["Olga Operator", "Tom Tech"]));
    expect(offered.some((name) => /manager/.test(name))).toBe(true);
    fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
    // retract the rate-less entry: struck, the total is whole again
    const buttons = within(section).getAllByRole("button", { name: "Retract" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1] as HTMLElement);
    await waitFor(() => {
      const struck = within(section)
        .getAllByTestId("wo-labor-entry")
        .filter((e) => e.getAttribute("data-retracted") === "true");
      expect(struck).toHaveLength(1);
      expect(struck[0]?.textContent).toContain("retracted");
    });
    await waitFor(() => expect(within(section).queryByTestId("wo-total-incomplete")).toBeNull());
    expect(within(section).getByTestId("wo-total-labor").textContent).toBe("1:00 · $40.00");
    expect(within(section).getAllByRole("button", { name: "Retract" })).toHaveLength(1);
    // the retract is the copy plus `retracts`, and the row is cancelled on the authority (the
    // struck line above came from the local view; the push lands a moment later)
    await waitFor(() => {
      const rows = laborRows(rig, id);
      const retract = rows.find((r) => r.fields.retracts);
      expect(retract?.fields).toMatchObject({ person_id: olga, minutes: 30, rate_at: null });
      const original = rows.find(
        (r) => r.cls === "row" && r.entity_id === retract?.fields.retracts,
      );
      expect(original?.cls === "row" && original.retracted_by).toBe(retract?.entity_id);
    });
  });

  it("an operator helper moves the work order like the assignee and sees no Time & cost", async () => {
    const operator = await createRig(242, "operator");
    const tom = await colleague(operator, "Tom Tech", "technician", 40);
    const id = await seedWorkOrder(operator, {
      title: "Helping hand",
      assignee_id: tom,
      helper_ids: [operator.person.actor_id],
    });
    renderPage(operator, id);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Helping hand");
    expect(screen.queryByRole("region", { name: "Time & cost" })).toBeNull();
    const bar = screen.getByRole("group", { name: "Status actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Start" }));
    await waitFor(() =>
      expect(operator.authority.store.get("work_order", id)?.fields.status).toBe("in_progress"),
    );
  });
});
