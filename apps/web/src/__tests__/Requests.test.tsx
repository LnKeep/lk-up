// Contracts §22 in the app: `/requests` per role (operator: My requests; technician: the site's;
// manager: triage tabs), `/requests/new` (one request create with the person as reporter, the
// stopped box → critical, `?asset=` preselects), and `/requests/:id` (Accept creates a work order
// carrying `source_request_id` and marks the request accepted; Reject needs a reason; Reopen;
// Merge; the reporter's edit; comments). The in-process authority is the real matrix.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { zonedEndOfDay } from "../lib/requests.tsx";
import { clearSessionToken } from "../lib/session.ts";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { RequestNewPage } from "../pages/RequestNewPage.tsx";
import { RequestsPage } from "../pages/RequestsPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/requests" element={<RequestsPage />} />
        <Route path="/requests/new" element={<RequestNewPage />} />
        <Route path="/requests/:id" element={<RequestDetailPage />} />
        <Route path="/work-orders/:id" element={<h1>Work order page</h1>} />
      </Routes>
    </rig.App>,
  );
}

/** A request written by the stand's system admin (an anonymous report unless `extra` says). */
async function seedRequest(rig: Rig, extra: Record<string, unknown> = {}): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  const { status, ...fields } = extra;
  const ops = [
    await system.op("request", id, "create", {
      site_id: SITE_1,
      title: "Belt noise",
      status: "new",
      reporter_id: null,
      ...fields,
    }),
  ];
  if (status === "rejected") {
    ops.push(
      await system.op("request", id, "update", { status: "rejected", reject_reason: "Dup" }),
    );
  }
  await pushAccepted(rig.authority, system, ops);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

async function seedAsset(rig: Rig, name = "Press 4"): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("asset", id, "create", { site_id: SITE_1, name }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** A request this rig's person reported through the node, confirmed by the server. */
async function reportAsMe(rig: Rig, title: string): Promise<string> {
  const op = await rig.node.localWrite({
    entity: "request",
    kind: "create",
    payload: { site_id: SITE_1, title, status: "new", reporter_id: rig.person.actor_id },
  });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  return op.entity_id;
}

const requestFields = (rig: Rig, id: string) => rig.authority.store.get("request", id)?.fields;

describe("/requests (contracts §22)", { timeout: 20_000 }, () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("an operator sees My requests — their own only — and Report a problem", async () => {
    const rig = await createRig(220, "operator");
    await reportAsMe(rig, "Guard loose");
    await seedRequest(rig, { title: "Someone else's report" });
    renderAt(rig, "/requests");
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("My requests"),
    );
    const table = await screen.findByRole("table", { name: "My requests" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("Guard loose");
    expect(rows[0]?.textContent).toContain("REQ-1");
    expect(rows[0]?.textContent).toContain("New");
    expect(screen.queryByText("Someone else's report")).toBeNull();
    expect(screen.getByRole("link", { name: "Report a problem" }).getAttribute("href")).toBe(
      "/requests/new",
    );
    // no status tabs; the My requests | Remarks switch only (contracts §165.7, I.1c)
    expect(screen.queryByRole("tablist", { name: "Request status" })).toBeNull();
    expect(
      within(screen.getByRole("tablist", { name: "Requests or remarks" }))
        .getAllByRole("tab")
        .map((t) => t.textContent),
    ).toEqual(["My requests", "Remarks"]);
  });

  it("a technician sees every request of the site; a manager gets the triage tabs", async () => {
    const tech = await createRig(221, "technician");
    await seedRequest(tech, { title: "Anonymous leak", reporter_name: "Rosa" });
    await reportAsMe(tech, "Motor hot");
    const first = renderAt(tech, "/requests");
    const table = await screen.findByRole("table", { name: "Requests" });
    expect(within(table).getAllByRole("row").slice(1)).toHaveLength(2);
    // no status tabs (those are triage); the Requests | Remarks switch only (contracts §165, I.1b)
    expect(screen.queryByRole("tablist", { name: "Request status" })).toBeNull();
    expect(screen.getByRole("tablist", { name: "Requests or remarks" })).toBeTruthy();
    first.unmount();

    const manager = await createRig(222, "manager");
    const asset = await seedAsset(manager);
    await seedRequest(manager, {
      title: "Line stopped",
      priority: "critical",
      asset_id: asset,
      reporter_name: "Rosa",
    });
    await seedRequest(manager, { title: "Squeak" });
    await seedRequest(manager, { title: "Old noise", status: "rejected" });
    renderAt(manager, "/requests");
    const tabs = await screen.findByRole("tablist", { name: "Request status" });
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((t) => t.textContent),
    ).toEqual(["New2", "Accepted0", "Merged0", "Rejected1", "Remarks"]);
    expect(within(tabs).getByRole("tab", { name: /^New/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    const panel = screen.getByRole("tabpanel");
    const rows = within(panel).getAllByRole("row").slice(1);
    // critical first
    expect(rows.map((r) => within(r).getAllByRole("cell")[1]?.textContent)).toEqual([
      "Line stopped",
      "Squeak",
    ]);
    expect(rows[0]?.textContent).toContain("A-0001 · Press 4");
    expect(rows[0]?.textContent).toContain("Rosa");
    expect(rows[0]?.textContent).toContain("Critical");
    expect(rows[1]?.textContent).toContain("Anonymous");
    fireEvent.click(within(tabs).getByRole("tab", { name: /^Rejected/ }));
    const rejected = within(screen.getByRole("tabpanel")).getAllByRole("row").slice(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.textContent).toContain("Old noise");
  });
});

describe("/requests/new (contracts §22)", { timeout: 20_000 }, () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    vi.unstubAllGlobals();
  });

  it("writes one request create with me as the reporter; stopped → critical; ?asset= preselects", async () => {
    const rig = await createRig(223, "operator");
    const asset = await seedAsset(rig, "Conveyor 2");
    renderAt(rig, `/requests/new?asset=${asset}`);
    const form = await screen.findByRole("form", { name: "Report a problem" });
    await waitFor(() =>
      expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe(asset),
    );
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    expect((await within(form).findByRole("alert")).textContent).toBe("Say what is wrong.");
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "  Belt off the pulley " },
    });
    fireEvent.change(within(form).getByLabelText(/^Details/), {
      target: { value: "Stopped at 10:40." },
    });
    fireEvent.click(within(form).getByLabelText("Is the machine stopped?"));
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    // lands on the request's page; the server numbers it
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Belt off the pulley"),
    );
    await waitFor(async () => expect(await rig.appPending()).toEqual([]));
    const created = [...rig.authority.store.scan("request")];
    expect(created).toHaveLength(1);
    expect(created[0]?.fields).toMatchObject({
      site_id: SITE_1,
      title: "Belt off the pulley",
      description: "Stopped at 10:40.",
      priority: "critical",
      status: "new",
      reporter_id: rig.person.actor_id,
      asset_id: asset,
      number: "REQ-1",
    });
    await waitFor(() => expect(screen.getByText("REQ-1")).toBeTruthy());
    expect(screen.getByTestId("req-status").textContent).toBe("New");
  });

  it("offline, the request and its photo both wait on the device and leave together (contracts §23)", async () => {
    const rig = await createRig(224, "technician");
    renderAt(rig, "/requests/new");
    const form = await screen.findByRole("form", { name: "Report a problem" });
    rig.flags.offline = true;
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Oil on the floor" },
    });
    const file = new File([new Uint8Array(64)], "leak.jpg", { type: "image/jpeg" });
    // Chromium's FileList is live: the form resets the input right after the pick and the list
    // empties; the page must have copied the file by then (gate 4d12531f: the photo was dropped).
    const input = within(form).getByLabelText(/^Photo/) as HTMLInputElement;
    const live = [file];
    Object.defineProperty(input, "files", { configurable: true, get: () => live });
    Object.defineProperty(input, "value", {
      configurable: true,
      get: () => "",
      set: () => {
        live.length = 0;
      },
    });
    fireEvent.change(input);
    await waitFor(() =>
      expect(screen.getByTestId("request-photos").textContent).toContain("leak.jpg"),
    );
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Oil on the floor"),
    );
    // Nothing failed: the photo is queued with the request, no error is shown
    await waitFor(async () => expect(await rig.db.pendingBlobs()).toHaveLength(1));
    expect(screen.queryByRole("alert")).toBeNull();
    expect([...rig.authority.store.scan("request")]).toHaveLength(0);
    // Back online: the page's own sync loop (the provider's, not rig.loop) sends the op, then the photo
    rig.flags.offline = false;
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect([...rig.authority.store.scan("request")]).toHaveLength(1));
    await waitFor(() => expect(rig.transport.blobs.size).toBe(1));
    await waitFor(async () => expect(await rig.db.pendingBlobs()).toEqual([]));
  });
});

describe("/requests/:id (contracts §22)", { timeout: 20_000 }, () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("Accept: a work order with source_request_id, then the request accepted; then its page", async () => {
    const rig = await createRig(225, "manager");
    const asset = await seedAsset(rig);
    const id = await seedRequest(rig, {
      title: "Conveyor stopped",
      description: "Belt off.",
      asset_id: asset,
      priority: "high",
      reporter_name: "Rosa",
      reporter_contact: "555-0100",
    });
    renderAt(rig, `/requests/${id}`);
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Conveyor stopped"),
    );
    expect(screen.getByTestId("req-reporter").textContent).toContain("Rosa");
    expect(screen.getByTestId("req-reporter").textContent).toContain("555-0100");
    const bar = screen.getByRole("group", { name: "Request actions" });
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Accept", "Merge", "Reject", "Edit"]);
    fireEvent.click(within(bar).getByRole("button", { name: "Accept" }));
    const sheet = screen.getByTestId("req-accept");
    fireEvent.change(within(sheet).getByLabelText(/^Assignee/), {
      target: { value: rig.person.actor_id },
    });
    expect((within(sheet).getByLabelText("Priority") as HTMLSelectElement).value).toBe("high");
    fireEvent.change(within(sheet).getByLabelText("Priority"), { target: { value: "critical" } });
    fireEvent.change(within(sheet).getByLabelText(/^Due/), { target: { value: "2026-10-02" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Create work order" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Work order page"),
    );
    await waitFor(() => expect(requestFields(rig, id)?.status).toBe("accepted"));
    const woId = String(requestFields(rig, id)?.work_order_id);
    expect(rig.authority.store.get("work_order", woId)?.fields).toMatchObject({
      site_id: SITE_1,
      title: "Conveyor stopped",
      description: "Belt off.",
      asset_id: asset,
      priority: "critical",
      status: "open",
      assignee_id: rig.person.actor_id,
      source_request_id: id,
      due_at: zonedEndOfDay("2026-10-02", "UTC"),
      number: "WO-1",
    });
    expect(requestFields(rig, id)).toMatchObject({
      triaged_by: rig.person.actor_id,
      work_order_id: woId,
    });
    expect(typeof requestFields(rig, id)?.triaged_at).toBe("number");
  });

  it("Reject needs a reason; Reopen brings it back to New", async () => {
    const rig = await createRig(226, "manager");
    const id = await seedRequest(rig, { title: "Noise" });
    renderAt(rig, `/requests/${id}`);
    const bar = await screen.findByRole("group", { name: "Request actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Reject" }));
    const sheet = screen.getByTestId("req-reject");
    fireEvent.click(within(sheet).getByRole("button", { name: "Reject request" }));
    expect((await within(sheet).findByRole("alert")).textContent).toBe(
      "Give a reason for rejecting.",
    );
    expect(requestFields(rig, id)?.status).toBe("new");
    fireEvent.change(within(sheet).getByLabelText("Why is it rejected?"), {
      target: { value: "Normal for this machine" },
    });
    fireEvent.click(within(sheet).getByRole("button", { name: "Reject request" }));
    await waitFor(() => expect(screen.getByTestId("req-status").textContent).toBe("Rejected"));
    await waitFor(() =>
      expect(requestFields(rig, id)).toMatchObject({
        status: "rejected",
        reject_reason: "Normal for this machine",
      }),
    );
    expect(screen.getByTestId("req-reject-reason").textContent).toBe("Normal for this machine");
    rig.clock.advance(1000);
    fireEvent.click(within(bar).getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(screen.getByTestId("req-status").textContent).toBe("New"));
    await waitFor(() =>
      expect(requestFields(rig, id)).toMatchObject({ status: "new", reject_reason: null }),
    );
  });

  it("Merge picks another new request of the site", async () => {
    const rig = await createRig(227, "manager");
    const keep = await seedRequest(rig, { title: "Belt noise" });
    const dup = await seedRequest(rig, { title: "Belt squeal" });
    renderAt(rig, `/requests/${dup}`);
    const bar = await screen.findByRole("group", { name: "Request actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Merge" }));
    const sheet = screen.getByTestId("req-merge");
    const select = within(sheet).getByLabelText("Merge into") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Choose a request",
      "REQ-1 · Belt noise",
    ]);
    fireEvent.change(select, { target: { value: keep } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Merge" }));
    await waitFor(() =>
      expect(requestFields(rig, dup)).toMatchObject({ status: "merged", merged_into_id: keep }),
    );
    expect(await screen.findByRole("link", { name: "REQ-1 · Belt noise" })).toBeTruthy();
  });

  it("the reporter edits while new, comments, and sees no triage", async () => {
    const rig = await createRig(228, "operator");
    const id = await reportAsMe(rig, "Guard loose");
    renderAt(rig, `/requests/${id}`);
    const bar = await screen.findByRole("group", { name: "Request actions" });
    expect(
      within(bar)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Edit"]);
    fireEvent.click(within(bar).getByRole("button", { name: "Edit" }));
    const form = screen.getByRole("form", { name: "Edit request" });
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Guard loose on press 3" },
    });
    fireEvent.click(within(form).getByLabelText("Is the machine stopped?"));
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(requestFields(rig, id)).toMatchObject({
        title: "Guard loose on press 3",
        priority: "critical",
      }),
    );
    const update = rig.authority.log
      .map((e) => e.op)
      .filter((op) => op.entity === "request" && op.kind === "update");
    expect(update).toHaveLength(1);
    expect(
      Object.keys(update[0]?.payload ?? {})
        .filter((k) => !k.startsWith("_"))
        .sort(),
    ).toEqual(["priority", "title", "updated_at"]);

    const comment = screen.getByRole("form", { name: "Add a comment" });
    fireEvent.change(within(comment).getByLabelText("Comment"), {
      target: { value: "It is getting worse" },
    });
    fireEvent.click(within(comment).getByRole("button", { name: "Add comment" }));
    await waitFor(() =>
      expect(screen.getByTestId("req-history").textContent).toContain("It is getting worse"),
    );
    await waitFor(() =>
      expect(
        [...rig.authority.store.scan("comment")].map((c) => [c.fields.entity, c.fields.body]),
      ).toEqual([["request", "It is getting worse"]]),
    );
  });

  it("someone else's request is not found for an operator", async () => {
    const rig = await createRig(229, "operator");
    const other = await seedRequest(rig, { title: "Not yours" });
    renderAt(rig, `/requests/${other}`);
    expect(await screen.findByText("Request not found")).toBeTruthy();
  });
});
