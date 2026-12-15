// The checklist on a PM work order (contracts §24): the items of `checklist_snapshot` with Pass /
// Fail or text, each answer one `checklist_result` append confirmed by the authority, the newest
// answer winning; Done warns about unanswered items and still finishes; the page links the
// schedule for those who can read it. Contracts §48: a Fail on an item with `fail_creates_wo`
// (and a reading out of limits, §38) says a corrective work order will be created, then links it.

import { correctiveWorkOrderId, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

const CHECKLIST = {
  version: 2,
  items: [
    { id: "i1", label: "Grease the bearings", kind: "pass_fail" },
    { id: "i2", label: "Oil level", kind: "text" },
  ],
};

function renderPage(rig: Rig, id: string) {
  return render(
    <rig.App path={`/work-orders/${id}`}>
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/pm/:id" element={<h1>Schedule page</h1>} />
      </Routes>
    </rig.App>,
  );
}

/** A schedule and the work order the generator made of it, assigned to `assignee`. */
async function seedPmWorkOrder(
  rig: Rig,
  assignee: string | null,
): Promise<{ pm: string; wo: string }> {
  const { system } = rig.stand;
  const pm = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("pm_schedule", pm, "create", {
      site_id: SITE_1,
      title: "Weekly lubrication",
      interval_count: 1,
      interval_unit: "week",
      start_at: 1_790_000_000_000,
      checklist: CHECKLIST,
    }),
  ]);
  const wo = await seedWorkOrder(rig, {
    type: "preventive",
    title: "Weekly lubrication",
    assignee_id: assignee,
    source_pm_id: pm,
    checklist_snapshot: CHECKLIST,
    due_at: 1_790_000_000_000,
  });
  return { pm, wo };
}

function answersOf(rig: Rig, wo: string) {
  return [...rig.authority.store.scan("checklist_result")]
    .filter((s) => s.cls === "row" && s.fields.work_order_id === wo)
    .map((s) => [s.fields.item_id, s.fields.pass ?? null, s.fields.text ?? null, s.fields.by]);
}

function item(id: string): HTMLElement {
  const found = screen
    .getAllByTestId("wo-checklist-item")
    .find((li) => li.getAttribute("data-item") === id);
  if (!found) throw new Error(`item ${id} not shown`);
  return found;
}

describe("the checklist on a work order (contracts §24)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("the assigned operator answers Pass / Fail and text; the newest answer wins; Done warns but finishes", async () => {
    const rig = await createRig(220, "operator");
    const { wo } = await seedPmWorkOrder(rig, rig.person.actor_id);
    renderPage(rig, wo);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Weekly lubrication" }),
    ).toBeTruthy();
    const section = screen.getByTestId("wo-checklist");
    expect(within(section).getByTestId("wo-checklist-progress").textContent).toBe(
      "0 of 2 answered",
    );
    // an operator cannot read schedules: the fact names PM without a link
    expect(screen.getByTestId("wo-schedule").textContent).toBe("Preventive maintenance");

    fireEvent.click(within(item("i1")).getByRole("button", { name: "Pass" }));
    await waitFor(() => expect(item("i1").getAttribute("data-answer")).toBe("pass"));
    await waitFor(() =>
      expect(answersOf(rig, wo)).toEqual([["i1", true, null, rig.person.actor_id]]),
    );
    expect(within(section).getByTestId("wo-checklist-progress").textContent).toBe(
      "1 of 2 answered",
    );
    expect(
      within(item("i1")).getByRole("button", { name: "Pass" }).getAttribute("aria-pressed"),
    ).toBe("true");

    // a correction is a new row; the newest wins
    fireEvent.click(within(item("i1")).getByRole("button", { name: "Fail" }));
    await waitFor(() => expect(item("i1").getAttribute("data-answer")).toBe("fail"));
    await waitFor(() => expect(answersOf(rig, wo)).toHaveLength(2));

    // Done with one item unanswered: a warning, not a block
    const bar = screen.getByRole("group", { name: "Status actions" });
    // the first answer has started it: no Start to press (contracts §60.1)
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("In progress"));
    // The bar stays busy until the Start write has finished; a click before that is ignored.
    await waitFor(() =>
      expect(within(bar).getByRole("button", { name: "Done" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(within(bar).getByTestId("wo-done-unanswered").textContent).toBe(
      "1 checklist item has no answer. You can still finish the work order.",
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel" }));

    // the text answer
    fireEvent.change(within(item("i2")).getByLabelText("Answer to Oil level"), {
      target: { value: "  At the mark " },
    });
    fireEvent.click(within(item("i2")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(item("i2").getAttribute("data-answer")).toBe("text"));
    await waitFor(() =>
      expect(answersOf(rig, wo).at(-1)).toEqual(["i2", null, "At the mark", rig.person.actor_id]),
    );
    expect(within(section).getByTestId("wo-checklist-progress").textContent).toBe(
      "2 of 2 answered",
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(within(bar).queryByTestId("wo-done-unanswered")).toBeNull();
    fireEvent.click(within(bar).getByRole("button", { name: "Confirm done" }));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("done"),
    );
  });

  it("a manager sees the schedule linked and the answers others gave", async () => {
    const rig = await createRig(221, "manager");
    const { pm, wo } = await seedPmWorkOrder(rig, null);
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("checklist_result", system.newId(), "append", {
        work_order_id: wo,
        item_id: "i2",
        text: "Low, topped up",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderPage(rig, wo);
    const link = within(await screen.findByTestId("wo-schedule")).getByRole("link");
    expect(link.textContent).toBe("Weekly lubrication");
    expect(link.getAttribute("href")).toBe(`/pm/${pm}`);
    expect(
      (within(item("i2")).getByLabelText("Answer to Oil level") as HTMLInputElement).value,
    ).toBe("Low, topped up");
    expect(screen.getByTestId("wo-checklist-progress").textContent).toBe("1 of 2 answered");
  });

  it("typed items (contracts §38): a reading out of limits is written and marked, a photo rides the blob queue with its answer, Done waits for the required items", async () => {
    const rig = await createRig(223, "technician");
    const typed = {
      version: 1,
      items: [
        { id: "t", label: "Heater temperature", kind: "number", unit: "°C", min: 150, max: 180 },
        { id: "p", label: "Photo of the sealing plate", kind: "photo", required: true },
        { id: "g", label: "Guards closed", kind: "pass_fail" },
      ],
    };
    const wo = await seedWorkOrder(rig, {
      type: "preventive",
      title: "Sealer heaters check",
      checklist_snapshot: typed,
    });
    renderPage(rig, wo);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Sealer heaters check" }),
    ).toBeTruthy();
    expect(screen.getByTestId("wo-checklist-progress").textContent).toBe("0 of 3 answered");
    // the photo item says it is required; the number item shows its limits
    expect(within(item("p")).getByTestId("wo-checklist-required")).toBeTruthy();
    expect(item("t").textContent).toContain("limits 150–180 °C");

    // a reading outside the limits: marked red, still written
    const reading = within(item("t")).getByLabelText("Reading for Heater temperature");
    // the field opens once the page knows who may answer (a busy machine renders that later)
    await waitFor(() => expect((reading as HTMLInputElement).disabled).toBe(false));
    fireEvent.change(reading, { target: { value: "190" } });
    expect((await within(item("t")).findByTestId("wo-checklist-out")).textContent).toBe(
      "Out of limits",
    );
    fireEvent.click(within(item("t")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(item("t").getAttribute("data-answer")).toBe("number"));
    expect(item("t").getAttribute("data-out")).toBe("true");
    await waitFor(() =>
      expect(answersOf(rig, wo).map(([id, , , by]) => [id, by])).toEqual([
        ["t", rig.person.actor_id],
      ]),
    );
    const row = [...rig.authority.store.scan("checklist_result")].find(
      (r) => r.fields.item_id === "t",
    );
    expect(row?.fields.value).toBe(190);

    // Done is blocked while the required photo is missing; the sheet names it
    const bar = screen.getByRole("group", { name: "Status actions" });
    // the first answer has started it: no Start to press (contracts §60.1)
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("In progress"));
    await waitFor(() =>
      expect(within(bar).getByRole("button", { name: "Done" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(within(bar).getByTestId("wo-done-required").textContent).toBe(
      "Answer the required checklist items first: 2. Photo of the sealing plate",
    );
    expect(
      (within(bar).getByRole("button", { name: "Confirm done" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel" }));

    // the photo: the attachment and the answer naming the same hash, queued together
    const file = new File([new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])], "plate.png", {
      type: "image/png",
    });
    fireEvent.change(within(item("p")).getByTestId("wo-checklist-photo-input"), {
      target: { files: [file] },
    });
    await waitFor(() => expect(item("p").getAttribute("data-answer")).toBe("photo"));
    await waitFor(() => {
      const links = [...rig.authority.store.scan("attachment_link")].filter(
        (l) => l.fields.entity_id === wo,
      );
      const photo = [...rig.authority.store.scan("checklist_result")].find(
        (r) => r.fields.item_id === "p",
      );
      expect(links).toHaveLength(1);
      expect(photo?.fields.blob_sha).toBe(links[0]?.fields.blob_sha);
    });
    expect(screen.getByTestId("wo-checklist-progress").textContent).toBe("2 of 3 answered");

    // now Done goes through (the unanswered pass/fail only warns)
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(within(bar).queryByTestId("wo-done-required")).toBeNull();
    expect(within(bar).getByTestId("wo-done-unanswered").textContent).toBe(
      "1 checklist item has no answer. You can still finish the work order.",
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Confirm done" }));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("done"),
    );
  });

  it("a Fail on an item with the flag (contracts §48): the note, then the link once the corrective arrives; a Pass or an item without the flag say nothing", async () => {
    const rig = await createRig(224, "technician");
    const typed = {
      version: 1,
      items: [
        { id: "g", label: "Guards closed", kind: "pass_fail", fail_creates_wo: true },
        { id: "c", label: "Cables undamaged", kind: "pass_fail" },
        { id: "t", label: "Heater temperature", kind: "number", unit: "°C", min: 150, max: 180 },
      ],
    };
    const wo = await seedWorkOrder(rig, {
      type: "preventive",
      title: "Sealer heaters check",
      checklist_snapshot: typed,
    });
    renderPage(rig, wo);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Sealer heaters check" }),
    ).toBeTruthy();
    const note = (id: string) => within(item(id)).queryByTestId("wo-checklist-corrective");
    expect(note("g")).toBeNull();

    // a Fail on the item without the flag: nothing; a Pass on the flagged one: nothing
    fireEvent.click(within(item("c")).getByRole("button", { name: "Fail" }));
    await waitFor(() => expect(item("c").getAttribute("data-answer")).toBe("fail"));
    expect(note("c")).toBeNull();
    fireEvent.click(within(item("g")).getByRole("button", { name: "Pass" }));
    await waitFor(() => expect(item("g").getAttribute("data-answer")).toBe("pass"));
    expect(note("g")).toBeNull();

    // the Fail: the note at once, the link when the server's corrective reaches the replica
    fireEvent.click(within(item("g")).getByRole("button", { name: "Fail" }));
    await waitFor(() => expect(item("g").getAttribute("data-answer")).toBe("fail"));
    await waitFor(() => expect(note("g")?.getAttribute("data-state")).toBe("pending"));
    expect(note("g")?.textContent).toBe("A corrective work order will be created");
    await waitFor(() => expect(answersOf(rig, wo)).toHaveLength(3));
    const row = [...rig.authority.store.scan("checklist_result")]
      .filter((r) => r.cls === "row" && r.fields.item_id === "g")
      .sort((a, b) => Number(a.fields.at) - Number(b.fields.at))
      .at(-1);
    if (row?.cls !== "row") throw new Error("no Fail row");
    // what the server's rule commits (its id derived from the answer), done by the stand here
    const id = await correctiveWorkOrderId(wo, "g", row.op_id, Number(row.fields.at));
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("work_order", id, "create", {
        type: "corrective",
        status: "open",
        site_id: SITE_1,
        title: "Failed: Guards closed",
        priority: "high",
        source_work_order_id: wo,
      }),
    ]);
    rig.clock.advance(1000);
    // the page's provider runs its own loop over the rig's database: wake it (STATUS → Gotchas)
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(note("g")?.getAttribute("data-state")).toBe("created"));
    const number = rig.authority.store.get("work_order", id)?.fields.number;
    expect(note("g")?.textContent).toBe(`Corrective work order ${number}`);
    expect(note("g")?.getAttribute("href")).toBe(`/work-orders/${id}`);

    // a reading out of limits gets the same note (contracts §38)
    fireEvent.change(within(item("t")).getByLabelText("Reading for Heater temperature"), {
      target: { value: "190" },
    });
    fireEvent.click(within(item("t")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(item("t").getAttribute("data-out")).toBe("true"));
    await waitFor(() => expect(note("t")?.getAttribute("data-state")).toBe("pending"));

    // a Pass afterwards: the note goes (the corrective stays a work order of its own)
    fireEvent.click(within(item("g")).getByRole("button", { name: "Pass" }));
    await waitFor(() => expect(item("g").getAttribute("data-answer")).toBe("pass"));
    expect(note("g")).toBeNull();
  });

  it("contracts §59.1: a follow-up answered offline and hidden by a newer Pass shows again empty on Fail — no note, it blocks Done; answered again, the note", async () => {
    const rig = await createRig(225, "technician");
    const guard = {
      version: 1,
      items: [
        { id: "g", label: "Guard intact?", kind: "pass_fail" },
        {
          id: "t",
          label: "Gap after the fix",
          kind: "number",
          unit: "mm",
          max: 2,
          required: true,
          show_if: { item: "g", answer: "fail" },
        },
      ],
    };
    const wo = await seedWorkOrder(rig, {
      type: "preventive",
      title: "Door guard check",
      assignee_id: rig.person.actor_id,
      checklist_snapshot: guard,
    });
    // another technician's phone offline: Fail, the gap out of limits; the web's Pass is newer
    const { system } = rig.stand;
    const at = rig.clock.now();
    const answer = async (fields: Record<string, unknown>) =>
      system.op("checklist_result", system.newId(), "append", { work_order_id: wo, ...fields });
    await pushAccepted(rig.authority, system, [
      await answer({ item_id: "g", pass: false, at: at - 3_000 }),
      await answer({ item_id: "t", value: 5, at: at - 2_000 }),
      await answer({ item_id: "g", pass: true, at: at - 1_000 }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderPage(rig, wo);
    expect(await screen.findByRole("heading", { level: 1, name: "Door guard check" })).toBeTruthy();
    const shown = () =>
      screen.getAllByTestId("wo-checklist-item").map((li) => li.getAttribute("data-item"));
    expect(shown()).toEqual(["g"]);

    // Fail again: the follow-up shows EMPTY — its answer was spent by the Pass
    fireEvent.click(within(item("g")).getByRole("button", { name: "Fail" }));
    await waitFor(() => expect(shown()).toEqual(["g", "t"]));
    expect(item("t").getAttribute("data-answer")).toBe("");
    expect(item("t").getAttribute("data-out")).toBeNull();
    const input = within(item("t")).getByLabelText(
      "Reading for Gap after the fix",
    ) as HTMLInputElement;
    expect(input.value).toBe("");
    expect(within(item("t")).queryByTestId("wo-checklist-corrective")).toBeNull();
    expect(screen.getByTestId("wo-checklist-progress").textContent).toBe("1 of 2 answered");
    const bar = screen.getByRole("group", { name: "Status actions" });
    // the first answer has started it: no Start to press (contracts §60.1)
    await waitFor(() => expect(screen.getByTestId("wo-status").textContent).toBe("In progress"));
    await waitFor(() =>
      expect(within(bar).getByRole("button", { name: "Done" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(within(bar).getByTestId("wo-done-required").textContent).toContain("Gap after the fix");
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel" }));

    // answered again out of limits: the note (the server acts on this one)
    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.click(within(item("t")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(item("t").getAttribute("data-out")).toBe("true"));
    await waitFor(() =>
      expect(
        within(item("t")).getByTestId("wo-checklist-corrective").getAttribute("data-state"),
      ).toBe("pending"),
    );
    expect(screen.getByTestId("wo-checklist-progress").textContent).toBe("2 of 2 answered");
  });

  it("a work order without a checklist shows no checklist", async () => {
    const rig = await createRig(222, "technician");
    const wo = await seedWorkOrder(rig, { title: "Pump" });
    renderPage(rig, wo);
    expect(await screen.findByRole("heading", { level: 1, name: "Pump" })).toBeTruthy();
    expect(screen.queryByTestId("wo-checklist")).toBeNull();
    expect(screen.queryByTestId("wo-schedule")).toBeNull();
  });
});
