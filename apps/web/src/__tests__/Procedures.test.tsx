// The procedure library (contracts §53): a manager builds a procedure with a section, a pass/fail
// item, a photo shown only on Fail and a signature — one `procedure` create; the list and the
// technician's read-only page; Deactivate; Delete refused while an active schedule uses it; a new
// work order takes a procedure (its copy rides the create op); Attach on an existing work order
// until it is answered; the checklist renders sections, hides the conditional item until Fail, the
// Done sheet ignores a hidden required item, and the signature pad writes the drawing and the
// answer in one `writeMany`. The phone check of 0.13.0: the editor keeps an item's options in its
// body (the fail switch's label whole, the condition's text visible under its label), and the
// work order numbers only the items it shows (1, 2 with the photo hidden — never 1, 3).

import { PersistentClientNode } from "@lkup/db-client";
import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ProcedureDetailPage, ProcedureNewPage } from "../pages/ProcedurePage.tsx";
import { ProceduresPage } from "../pages/ProceduresPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

const GUARD_CHECK = {
  version: 3,
  items: [
    { id: "s", label: "Before you start", kind: "section" },
    { id: "g", label: "Guard intact?", kind: "pass_fail" },
    {
      id: "p",
      label: "Photo of the damage",
      kind: "photo",
      required: true,
      show_if: { item: "g", answer: "fail" },
    },
    { id: "sig", label: "Technician", kind: "signature", required: true },
  ],
};

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/procedures" element={<ProceduresPage />} />
        <Route path="/procedures/new" element={<ProcedureNewPage />} />
        <Route path="/procedures/:id" element={<ProcedureDetailPage />} />
        <Route path="/work-orders" element={<h1>Work orders page</h1>} />
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

async function seedProcedure(rig: Rig, extra: Record<string, unknown> = {}): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("procedure", id, "create", {
      site_id: null,
      title: "Guard check",
      checklist: GUARD_CHECK,
      ...extra,
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

function item(id: string): HTMLElement {
  const found = screen
    .getAllByTestId("wo-checklist-item")
    .find((li) => li.getAttribute("data-item") === id);
  if (!found) throw new Error(`item ${id} not shown`);
  return found;
}

/** The numbers the checklist shows, in order. */
function numbers(): string[] {
  return screen.getAllByTestId("wo-checklist-n").map((n) => n.textContent ?? "");
}

function shownItems(): string[] {
  return screen.getAllByTestId("wo-checklist-item").map((li) => li.getAttribute("data-item") ?? "");
}

/** A canvas that draws nothing and exports a tiny PNG (jsdom has no canvas). */
function stubCanvas() {
  const ctx = new Proxy(
    {},
    { get: (_t, key) => (key === "canvas" ? undefined : () => undefined) },
  ) as unknown as CanvasRenderingContext2D;
  const getContext = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(() => ctx as never);
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
    this: HTMLCanvasElement,
    done: BlobCallback,
  ) {
    done(new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9])], { type: "image/png" }));
  });
  return () => {
    getContext.mockRestore();
    toBlob.mockRestore();
  };
}

describe("the procedure library (contracts §53)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.restoreAllMocks();
  });

  it("a manager builds a procedure: a section, a pass/fail, a photo only on Fail, a signature — one create; the list shows it", async () => {
    const rig = await createRig(5301, "manager");
    renderAt(rig, "/procedures");
    expect(await screen.findByRole("heading", { level: 1, name: "Procedures" })).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "New procedure" }));
    const form = await screen.findByRole("form", { name: "Procedure" });
    // nothing to check yet: refused
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Guard check" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create procedure" }));
    expect(await within(form).findByText("Add at least one item to check.")).toBeTruthy();
    expect(await rig.db.outbox()).toEqual([]);
    // org-wide by default for a manager ("All sites")
    expect((within(form).getByLabelText("Site") as HTMLSelectElement).value).toBe("");

    const editor = within(form).getByTestId("pm-checklist-editor");
    fireEvent.click(within(editor).getByRole("button", { name: "Add section" }));
    fireEvent.change(within(editor).getByLabelText("Item 1"), {
      target: { value: "Before you start" },
    });
    // a section has no Required toggle and no condition
    expect(within(editor).queryByLabelText("Item 1 is required")).toBeNull();
    fireEvent.click(within(editor).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.change(within(editor).getByLabelText("Item 2"), {
      target: { value: "Guard intact?" },
    });
    // the first pass/fail item has nothing before it to wait for
    expect(within(editor).queryByLabelText("When item 2 shows")).toBeNull();
    fireEvent.click(within(editor).getByRole("button", { name: "Add photo item" }));
    fireEvent.change(within(editor).getByLabelText("Item 3"), {
      target: { value: "Photo of the damage" },
    });
    const when = within(editor).getByLabelText("When item 3 shows") as HTMLSelectElement;
    expect([...when.options].map((o) => o.textContent)).toEqual([
      "Always shown",
      "Show only when 2 is Fail · Guard intact?",
      "Show only when 2 is Pass · Guard intact?",
    ]);
    fireEvent.change(when, { target: { value: when.options[1]?.value } });
    // the phone check of 0.13.0: the chosen condition reads in the select, under a visible label
    expect(when.selectedOptions[0]?.textContent).toBe("Show only when 2 is Fail · Guard intact?");
    const whenLabel = within(editor).getByText("When item 3 shows");
    expect(whenLabel.tagName).toBe("LABEL");
    expect(whenLabel.getAttribute("for")).toBe(when.id);
    expect(when.closest("li")?.getAttribute("data-kind")).toBe("photo");
    fireEvent.click(within(editor).getByRole("button", { name: "Add signature" }));
    fireEvent.change(within(editor).getByLabelText("Item 4"), { target: { value: "Technician" } });
    expect((within(editor).getByLabelText("Item 4 is required") as HTMLInputElement).checked).toBe(
      true,
    );
    // moving the photo above its pass/fail item drops the condition it can no longer name
    fireEvent.click(within(editor).getByRole("button", { name: "Move item 3 up" }));
    expect((within(editor).getByLabelText("Answer for item 2") as HTMLSelectElement).value).toBe(
      "photo",
    );
    expect(within(editor).queryByLabelText("When item 2 shows")).toBeNull();
    fireEvent.click(within(editor).getByRole("button", { name: "Move item 2 down" }));
    const again = within(editor).getByLabelText("When item 3 shows") as HTMLSelectElement;
    expect(again.value).toBe("");
    fireEvent.change(again, { target: { value: again.options[1]?.value } });

    fireEvent.click(within(form).getByRole("button", { name: "Create procedure" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Guard check" })).toBeTruthy();
    await waitFor(() => expect([...rig.authority.store.scan("procedure")]).toHaveLength(1));
    const [proc] = [...rig.authority.store.scan("procedure")];
    expect(proc?.fields).toMatchObject({
      title: "Guard check",
      active: true,
      created_by: rig.person.actor_id,
    });
    expect(proc?.fields.site_id ?? null).toBeNull();
    const checklist = proc?.fields.checklist as { version: number; items: unknown[] };
    expect(checklist.version).toBe(1);
    expect(checklist.items.map((i) => ({ ...(i as object), id: undefined }))).toEqual([
      { id: undefined, label: "Before you start", kind: "section" },
      { id: undefined, label: "Guard intact?", kind: "pass_fail" },
      {
        id: undefined,
        label: "Photo of the damage",
        kind: "photo",
        required: true,
        show_if: { item: (checklist.items[1] as { id: string }).id, answer: "fail" },
      },
      { id: undefined, label: "Technician", kind: "signature", required: true },
    ]);
    expect(screen.getByTestId("procedure-version").textContent).toBe("v1");
    expect(screen.getByTestId("procedure-used").textContent).toBe("No PM schedule");
  });

  it("the editor keeps each item's options in its body: the box beside its whole label, the condition on its own line", async () => {
    const rig = await createRig(5308, "manager");
    renderAt(rig, "/procedures/new");
    const form = await screen.findByRole("form", { name: "Procedure" });
    const editor = within(form).getByTestId("pm-checklist-editor");
    fireEvent.click(within(editor).getByRole("button", { name: "Add pass/fail item" }));
    fireEvent.click(within(editor).getByRole("button", { name: "Add photo item" }));
    const [guard, photo] = within(editor).getAllByTestId("pm-item");
    // the number column holds the number only; everything else sits in the body column
    for (const row of [guard, photo] as HTMLElement[]) {
      expect([...row.children].map((c) => c.className)).toEqual([
        "pm-checklist__index ui-mono",
        "pm-checklist__body",
      ]);
    }
    // the fail switch: one label with the box and the whole sentence, on the options line
    const failWo = within(guard as HTMLElement).getByTestId("pm-item-fail-wo");
    expect(failWo.tagName).toBe("LABEL");
    expect(failWo.textContent).toBe("Create a work order when this item fails");
    expect(failWo.parentElement?.getAttribute("data-testid")).toBe("pm-item-options");
    expect(
      within(guard as HTMLElement)
        .getByLabelText("Item 1 is required")
        .closest("[data-testid]"),
    ).toBe(within(guard as HTMLElement).getByTestId("pm-item-options"));
    // the condition: a visible label and a select that shows the chosen text
    const showIf = within(photo as HTMLElement).getByTestId("pm-item-show-if");
    const when = within(showIf).getByLabelText("When item 2 shows") as HTMLSelectElement;
    expect(when.selectedOptions[0]?.textContent).toBe("Always shown");
    fireEvent.change(within(editor).getByLabelText("Item 1"), {
      target: { value: "Guard intact?" },
    });
    fireEvent.change(when, { target: { value: when.options[1]?.value } });
    expect(when.selectedOptions[0]?.textContent).toBe("Show only when 1 is Fail · Guard intact?");
    expect(within(showIf).getByText("When item 2 shows").tagName).toBe("LABEL");
  });

  it("technicians read the library and a procedure; operators get a note; Deactivate hides it from the pick; Delete waits for the active schedule", async () => {
    const rig = await createRig(5302, "manager");
    const proc = await seedProcedure(rig);
    const { system } = rig.stand;
    const schedule = system.newId();
    await pushAccepted(rig.authority, system, [
      await system.op("pm_schedule", schedule, "create", {
        site_id: SITE_1,
        title: "Monthly guards",
        interval_count: 1,
        interval_unit: "month",
        start_at: 1_795_000_000_000,
        procedure_id: proc,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, "/procedures");
    const row = await screen.findByRole("link", { name: "Guard check" });
    const tr = row.closest("tr") as HTMLElement;
    expect(tr.textContent).toContain("All sites");
    expect(tr.textContent).toContain("3 · v3");
    fireEvent.click(row);
    expect(await screen.findByRole("heading", { level: 1, name: "Guard check" })).toBeTruthy();
    expect(screen.getByTestId("procedure-used").textContent).toBe("1 PM schedule");
    // Delete names the schedule that keeps it
    fireEvent.click(screen.getByRole("button", { name: "Delete…" }));
    const dialog = await screen.findByTestId("delete-dialog");
    expect(within(dialog).getByTestId("delete-blockers").textContent).toBe(
      "Active PM schedules using it: 1",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    // Deactivate: the list's Active view drops it
    fireEvent.click(screen.getByRole("button", { name: "Deactivate" }));
    await waitFor(() =>
      expect(rig.authority.store.get("procedure", proc)?.fields.active).toBe(false),
    );
    expect(screen.getByTestId("procedure-active").textContent).toBe("Inactive");

    cleanup();
    const tech = await createRig(5303, "technician");
    await seedProcedure(tech, { site_id: SITE_1, title: "Belt change" });
    renderAt(tech, "/procedures");
    fireEvent.click(await screen.findByRole("link", { name: "Belt change" }));
    expect(await screen.findByTestId("checklist-preview")).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Procedure" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deactivate" })).toBeNull();
    expect(screen.getByText("Shown only when 2. Guard intact? is Fail")).toBeTruthy();

    cleanup();
    const op = await createRig(5304, "operator");
    renderAt(op, "/procedures");
    expect(await screen.findByText("Technicians and up use the procedure library")).toBeTruthy();
  });

  it("a new work order takes a procedure: its copy and procedure_id ride the create op", async () => {
    const rig = await createRig(5305, "manager");
    const proc = await seedProcedure(rig);
    await seedProcedure(rig, { title: "Retired", active: false });
    renderAt(rig, "/work-orders/new");
    const form = await screen.findByRole("form", { name: "Work order" });
    fireEvent.change(within(form).getByLabelText("Title"), { target: { value: "Guard damaged" } });
    const pick = within(form).getByLabelText(/^Procedure/) as HTMLSelectElement;
    expect([...pick.options].map((o) => o.textContent)).toEqual([
      "No procedure",
      "Guard check · all sites",
    ]);
    fireEvent.change(pick, { target: { value: proc } });
    fireEvent.click(within(form).getByRole("button", { name: "Create work order" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Guard damaged" })).toBeTruthy();
    await waitFor(() => {
      const wo = [...rig.authority.store.scan("work_order")].find(
        (w) => w.fields.title === "Guard damaged",
      );
      expect(wo?.fields.procedure_id).toBe(proc);
      expect(wo?.fields.checklist_snapshot).toEqual({
        ...GUARD_CHECK,
        procedure_id: proc,
        procedure_title: "Guard check",
      });
    });
    expect(screen.getByTestId("wo-checklist-procedure").textContent).toBe(
      "Procedure: Guard check v3",
    );
  });

  it("the checklist: sections, the photo hidden until Fail, a hidden required item never blocks Done, and the signature in one writeMany; Attach goes once answered", async () => {
    const restore = stubCanvas();
    const rig = await createRig(5306, "technician");
    const proc = await seedProcedure(rig);
    const wo = await seedWorkOrder(rig, {
      title: "Guard damaged",
      assignee_id: rig.person.actor_id,
    });
    renderAt(rig, `/work-orders/${wo}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Guard damaged" })).toBeTruthy();

    // Attach a procedure while the work order has no checklist
    fireEvent.click(screen.getByTestId("procedure-attach-open"));
    const attach = screen.getByTestId("procedure-attach");
    fireEvent.change(within(attach).getByLabelText("Attach a procedure"), {
      target: { value: proc },
    });
    fireEvent.click(within(attach).getByRole("button", { name: "Attach" }));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields.procedure_id).toBe(proc),
    );
    await screen.findByTestId("wo-checklist");
    expect(screen.getByTestId("wo-checklist-section").textContent).toBe("Before you start");
    expect(shownItems()).toEqual(["g", "sig"]);
    // the hidden photo takes no number: 1, 2 — never 1, 3 (the phone check of 0.13.0)
    expect(numbers()).toEqual(["1", "2"]);
    expect(screen.getByTestId("wo-checklist-progress").textContent).toBe("0 of 2 answered");
    // unanswered: it may still be replaced — by nothing else here, the only procedure is attached
    expect(screen.queryByTestId("procedure-attach")).toBeNull();

    // Fail shows the photo (required); Pass hides it again, its answer kept
    fireEvent.click(within(item("g")).getByRole("button", { name: "Fail" }));
    await waitFor(() => expect(shownItems()).toEqual(["g", "p", "sig"]));
    expect(numbers()).toEqual(["1", "2", "3"]);
    expect(within(item("p")).getByTestId("wo-checklist-cond").textContent).toBe(
      "Shown because 1. Guard intact? is Fail",
    );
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
      "Answer the required checklist items first: 2. Photo of the damage, 3. Technician",
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(item("g")).getByRole("button", { name: "Pass" }));
    await waitFor(() => expect(shownItems()).toEqual(["g", "sig"]));
    expect(numbers()).toEqual(["1", "2"]);
    // the Done sheet counts the same way
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(within(bar).getByTestId("wo-done-required").textContent).toBe(
      "Answer the required checklist items first: 2. Technician",
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel" }));

    // sign: one writeMany with the drawing and the answer
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(within(item("sig")).getByTestId("wo-checklist-sign"));
    const pad = within(item("sig")).getByTestId("signature-pad");
    const canvas = pad.querySelector("canvas") as HTMLCanvasElement;
    const sign = within(pad).getByRole("button", { name: "Sign" }) as HTMLButtonElement;
    expect(sign.disabled).toBe(true);
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 60, clientY: 30, pointerId: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    fireEvent.change(within(pad).getByLabelText("Name of the signer"), {
      target: { value: "Tom Tech" },
    });
    fireEvent.click(within(pad).getByRole("button", { name: "Sign" }));
    await waitFor(() => expect(item("sig").getAttribute("data-answer")).toBe("signature"));
    expect(many).toHaveBeenCalledTimes(1);
    const [inputs, opts] = many.mock.calls[0] ?? [];
    expect(inputs?.map((i) => i.entity)).toEqual(["attachment_link", "checklist_result"]);
    const sha = String(inputs?.[0]?.payload.blob_sha);
    expect(inputs?.[1]?.payload).toMatchObject({ item_id: "sig", blob_sha: sha, text: "Tom Tech" });
    expect(opts?.blobs?.map((b) => [b.sha, b.mime])).toEqual([[sha, "image/png"]]);
    expect(within(item("sig")).getByTestId("wo-checklist-signer").textContent).toBe("Tom Tech");
    expect(within(item("sig")).getByText(/^Signed by /)).toBeTruthy();
    await waitFor(() => {
      const answer = [...rig.authority.store.scan("checklist_result")].find(
        (r) => r.fields.item_id === "sig",
      );
      expect(answer?.fields).toMatchObject({ blob_sha: sha, text: "Tom Tech" });
    });

    // Done goes through with the photo hidden
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    expect(within(bar).queryByTestId("wo-done-required")).toBeNull();
    fireEvent.click(within(bar).getByRole("button", { name: "Confirm done" }));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("done"),
    );
    restore();
  });

  it("the work order page runs in working order: the checklist (Replace under its items) before parts, time & cost and the analysis", async () => {
    const rig = await createRig(5309, "technician");
    const proc = await seedProcedure(rig);
    await seedProcedure(rig, { title: "Belt change", site_id: SITE_1 });
    const wo = await seedWorkOrder(rig, {
      title: "Guard damaged",
      type: "corrective",
      assignee_id: rig.person.actor_id,
      procedure_id: proc,
      checklist_snapshot: { ...GUARD_CHECK, procedure_id: proc, procedure_title: "Guard check" },
    });
    renderAt(rig, `/work-orders/${wo}`);
    await screen.findByRole("heading", { level: 1, name: "Guard damaged" });
    const page = screen.getByTestId("work-order");
    const headings = within(page)
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent);
    // what to do, what was used, what it cost, then the analysis — the left column (jsdom has no
    // matchMedia, so the page is wide: contracts §184.3); the timeline, documents and links on the right
    expect(headings).toEqual([
      "Description",
      "Checklist",
      "Parts used",
      "Time & cost",
      "Root cause analysis",
      "Timeline",
      "Documents",
      // contracts §97.2: the work order's links
      "Links",
    ]);
    // Replace procedure closes the checklist section instead of standing above it
    const checklist = screen.getByTestId("wo-checklist");
    expect(within(checklist).getByTestId("procedure-attach")).toBeTruthy();
    expect(checklist.lastElementChild?.getAttribute("data-testid")).toBe("procedure-attach");
  });

  it("contracts §59.2: a procedure in use keeps its site — Site locked with the hint, Make a copy writes a new one; one used by nothing moves after Save asks", async () => {
    const rig = await createRig(5308, "manager");
    const proc = await seedProcedure(rig, { site_id: SITE_1 });
    const { system } = rig.stand;
    // a paused schedule still keeps it on its site
    await pushAccepted(rig.authority, system, [
      await system.op("pm_schedule", system.newId(), "create", {
        site_id: SITE_1,
        title: "Weekly guards",
        interval_count: 1,
        interval_unit: "week",
        start_at: 1_790_000_000_000,
        active: false,
        procedure_id: proc,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, `/procedures/${proc}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Guard check" })).toBeTruthy();
    const form = screen.getByRole("form", { name: "Procedure" });
    await waitFor(() =>
      expect((within(form).getByLabelText("Site") as HTMLSelectElement).disabled).toBe(true),
    );
    expect(within(form).getByTestId("procedure-site-locked").textContent).toContain(
      "Used by 1 PM schedule and 0 open work orders. Make a copy to use it on another site.",
    );
    const copy = within(form).getByTestId("procedure-copy");
    expect(copy.getAttribute("href")).toBe(`/procedures/new?copy=${proc}`);

    // Make a copy: the same checklist under "(copy)", one create through the normal form
    fireEvent.click(copy);
    const fresh = await screen.findByRole("form", { name: "Procedure" });
    await waitFor(() =>
      expect((within(fresh).getByLabelText("Title") as HTMLInputElement).value).toBe(
        "Guard check (copy)",
      ),
    );
    expect(within(fresh).queryByTestId("procedure-site-locked")).toBeNull();
    fireEvent.change(within(fresh).getByLabelText("Site"), { target: { value: "" } });
    fireEvent.click(within(fresh).getByRole("button", { name: "Create procedure" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Guard check (copy)" }),
    ).toBeTruthy();
    await waitFor(() => expect([...rig.authority.store.scan("procedure")]).toHaveLength(2));
    const made = [...rig.authority.store.scan("procedure")].find((p) => p.entity_id !== proc);
    expect(made?.fields.site_id ?? null).toBeNull();
    expect((made?.fields.checklist as { items?: unknown[] } | undefined)?.items).toEqual(
      GUARD_CHECK.items,
    );
    expect(rig.authority.store.get("procedure", proc)?.fields.site_id).toBe(SITE_1);

    // the copy is used by nothing: its site may change, but Save asks first
    const form2 = screen.getByRole("form", { name: "Procedure" });
    const queued = async () => (await rig.db.outbox()).map((r) => r.op_id);
    const copied = await queued();
    const site = within(form2).getByLabelText("Site") as HTMLSelectElement;
    expect(site.disabled).toBe(false);
    fireEvent.change(site, { target: { value: SITE_1 } });
    fireEvent.click(within(form2).getByRole("button", { name: "Save changes" }));
    const dialog = await screen.findByTestId("procedure-move-dialog");
    expect(within(dialog).getByRole("heading").textContent).toBe("Move the procedure to Site 1?");
    expect(within(dialog).getByTestId("procedure-move-losing").textContent).toMatch(
      /lose(s)? it from (their|its) pickers/,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("procedure-move-dialog")).toBeNull();
    expect(await queued()).toEqual(copied);
    fireEvent.click(within(form2).getByRole("button", { name: "Save changes" }));
    fireEvent.click(
      within(await screen.findByTestId("procedure-move-dialog")).getByRole("button", {
        name: "Move it",
      }),
    );
    await waitFor(() =>
      expect(rig.authority.store.get("procedure", made?.entity_id ?? "")?.fields.site_id).toBe(
        SITE_1,
      ),
    );
  });

  it("Replace procedure while unanswered; once answered the button is gone", async () => {
    const rig = await createRig(5307, "technician");
    const first = await seedProcedure(rig);
    const second = await seedProcedure(rig, { title: "Belt change", site_id: SITE_1 });
    const wo = await seedWorkOrder(rig, { title: "Line 1 guard" });
    renderAt(rig, `/work-orders/${wo}`);
    await screen.findByRole("heading", { level: 1, name: "Line 1 guard" });
    fireEvent.click(screen.getByTestId("procedure-attach-open"));
    fireEvent.change(screen.getByLabelText("Attach a procedure"), { target: { value: first } });
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
    await waitFor(() =>
      expect(screen.getByTestId("procedure-attach-open").textContent).toBe("Replace procedure"),
    );
    fireEvent.click(screen.getByTestId("procedure-attach-open"));
    fireEvent.change(screen.getByLabelText("Replace the checklist with a procedure"), {
      target: { value: second },
    });
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields.procedure_id).toBe(second),
    );
    await waitFor(() =>
      expect(screen.getByTestId("wo-checklist-procedure").textContent).toBe(
        "Procedure: Belt change v3",
      ),
    );
    fireEvent.click(within(item("g")).getByRole("button", { name: "Pass" }));
    await waitFor(() => expect(screen.queryByTestId("procedure-attach")).toBeNull());
  });
});
