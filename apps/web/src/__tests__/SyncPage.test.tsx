import { testkit } from "@lkup/sync";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { QUIET_RETRY_DELAYS_MS } from "../lib/quiet-retry.ts";
import { serverAddress } from "../lib/server.ts";
import { clearSessionToken } from "../lib/session.ts";
import { SyncPage } from "../pages/SyncPage.tsx";
import {
  createRejected,
  createRig,
  createWorkOrder,
  type Rig,
  SITE_1,
  seedWorkOrder,
} from "./sync-rig.tsx";

/**
 * A stale status (contracts §20): this device starts the work order first, then someone else
 * starts it too with a later stamp and syncs first — the server refuses this device's write with
 * `stale_write: status`.
 */
async function createStaleStatus(rig: Rig): Promise<string> {
  const wo = await seedWorkOrder(rig, { title: "Conveyor belt slipping" });
  await rig.node.localWrite({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { status: "in_progress" },
  });
  rig.clock.advance(1000);
  const { system } = rig.stand;
  await testkit.pushAccepted(rig.authority, system, [
    await system.op("work_order", wo, "update", { status: "in_progress" }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  return wo;
}

/**
 * Another id beside `id`: its last character changed. Client op ids end in random characters, so
 * a fixed "Z" was the same id one run in 32 — the second attention row then merged into the first.
 */
function beside(id: string): string {
  return `${id.slice(0, -1)}${id.endsWith("Z") ? "Y" : "Z"}`;
}

describe("SyncPage", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("shows the status board and Needs attention as cards with details, retry and discard", async () => {
    const rig = await createRig(10);
    const wo = await createWorkOrder(rig);
    await createRejected(rig, wo, "done"); // open -> done is not allowed
    await createRejected(rig, wo, "closed");
    expect(rig.node.attention()).toHaveLength(2);

    render(
      <rig.App path="/sync">
        <SyncPage />
      </rig.App>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Sync" })).toBeTruthy();
    const table = await screen.findByRole("region", { name: "Needs attention" });
    const rows = within(table).getAllByTestId("attention-card");
    expect(rows).toHaveLength(2);
    // the card in words: the work order's number and title, the change, the reason; no JSON
    const first = within(rows[0] as HTMLElement);
    expect(first.getByTestId("attention-record").textContent).toBe("WO-1 · pump");
    expect(first.getByTestId("attention-change").textContent).toBe("Done");
    expect(first.getByTestId("attention-reason").textContent).toBe(
      "Not saved: The work order is Open now, so it cannot move to Done.",
    );
    expect(within(rows[1] as HTMLElement).getByTestId("attention-change").textContent).toBe(
      "Close",
    );
    expect(rows[0]?.textContent).not.toContain('"status"');
    expect(rows[0]?.textContent).not.toContain("transition open -> done is not allowed");
    expect(first.getByRole("link", { name: "Open work order" }).getAttribute("href")).toBe(
      `/work-orders/${wo}`,
    );

    const status = screen.getByTestId("sync-status");
    expect(status.textContent).toContain("Not persistent");
    expect(status.textContent).toContain("memory");
    expect(status.textContent).toContain("Polling");

    // Details opens the raw op inside the card: the server's reason and the full payload
    fireEvent.click(within(rows[0] as HTMLElement).getByRole("button", { name: "Details" }));
    const detail = await within(rows[0] as HTMLElement).findByTestId("attention-detail");
    expect(detail.textContent).toContain("transition open -> done is not allowed");
    expect(detail.textContent).toContain('"status": "done"');
    expect(detail.textContent).toContain(`work_order / ${wo}`);
    fireEvent.click(within(detail).getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("attention-detail")).toBeNull();

    // Retry opens the form; "Edit as JSON" keeps the phase-1 editor: edit the JSON and send
    // again; the fixed op goes to the server
    fireEvent.click(within(rows[0] as HTMLElement).getByRole("button", { name: "Retry" }));
    const form = await screen.findByTestId("retry-form");
    fireEvent.click(within(form).getByRole("button", { name: "Edit as JSON" }));
    const editor = await screen.findByTestId("retry-editor");
    expect(within(editor).getByRole("button", { name: "Edit as a form" })).toBeTruthy();
    const textarea = within(editor).getByLabelText("Payload (JSON)") as HTMLTextAreaElement;
    expect(JSON.parse(textarea.value)).toEqual({ status: "done" });
    fireEvent.change(textarea, { target: { value: "not json" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Send again" }));
    expect(await within(editor).findByRole("alert")).toBeTruthy();
    fireEvent.change(textarea, { target: { value: JSON.stringify({ status: "in_progress" }) } });
    fireEvent.click(within(editor).getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(screen.queryByTestId("retry-editor")).toBeNull());
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("in_progress"),
    );
    await waitFor(() => expect(within(table).getAllByTestId("attention-card")).toHaveLength(1));

    // Discard asks once, then the item is gone
    const row = within(table).getAllByTestId("attention-card")[0] as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Discard" }));
    const confirm = await screen.findByRole("region", { name: "Discard change" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard change" }));
    expect(await within(table).findByText("Nothing needs attention.")).toBeTruthy();
    // the decision is on disk, not only in memory
    const rows2 = await rig.db.attention();
    expect(rows2.map((r) => r.item.status).sort()).toEqual(["discarded", "retried"]);
  });

  it("Retry with fields: a stale status, the reason in words, Now, the hold reason asked for", async () => {
    const rig = await createRig(12, "technician");
    const wo = await createStaleStatus(rig);
    expect(rig.node.attention().map((i) => i.reason)).toEqual(["stale_write: status"]);
    render(
      <rig.App path="/sync">
        <SyncPage />
      </rig.App>,
    );
    const table = await screen.findByRole("region", { name: "Needs attention" });
    fireEvent.click(await within(table).findByRole("button", { name: "Retry" }));
    const form = await screen.findByTestId("retry-form");
    expect(within(form).getByTestId("retry-reason").textContent).toContain(
      "Someone changed Status on the server after this change was made",
    );
    expect(form.textContent).toContain("stale_write: status");
    expect(form.textContent).toContain("Conveyor belt slipping");
    // the status field, highlighted, with the value the server holds now
    const field = form.querySelector('[data-field="status"]') as HTMLElement;
    expect(field.dataset.flagged).toBe("true");
    expect(within(field).getByText("The server refused this field")).toBeTruthy();
    expect(within(form).getByTestId("retry-now-status").textContent).toBe("Now: In progress");
    const status = within(field).getByLabelText("Status") as HTMLSelectElement;
    expect(status.value).toBe("in_progress");
    expect(status.getAttribute("aria-describedby")).toBe(
      within(form).getByTestId("retry-reason").id,
    );

    // the same status again: the status machine says no before anything is sent
    fireEvent.click(within(form).getByRole("button", { name: "Send again" }));
    expect(await within(field).findByText(/From In progress the status can move to/)).toBeTruthy();
    expect(await rig.db.outbox()).toEqual([]);

    // on hold without a reason: the schema adds the hold reason field and asks for it
    fireEvent.change(status, { target: { value: "on_hold" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send again" }));
    const hold = await waitFor(() => {
      const el = form.querySelector('[data-field="hold_reason"]');
      if (!el) throw new Error("no hold reason field yet");
      return el as HTMLElement;
    });
    expect(await within(hold).findByText("A hold needs a reason.")).toBeTruthy();
    expect(await rig.db.outbox()).toEqual([]);
    fireEvent.change(within(hold).getByLabelText("Hold reason"), {
      target: { value: "waiting_parts" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(screen.queryByTestId("retry-form")).toBeNull());
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields).toMatchObject({
        status: "on_hold",
        hold_reason: "waiting_parts",
      }),
    );
    expect(await within(table).findByText("Nothing needs attention.")).toBeTruthy();
  });

  it("Retry with fields on a create: a missing asset is picked away, Leave out on updates", async () => {
    const rig = await createRig(13, "technician");
    const missing = "01J000000000000000000000A9";
    await rig.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { title: "Needs an asset", status: "open", site_id: SITE_1, asset_id: missing },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    rig.clock.advance(1000);
    expect(rig.node.attention().map((i) => i.reason)).toEqual(["fk_missing: asset_id"]);
    render(
      <rig.App path="/sync">
        <SyncPage />
      </rig.App>,
    );
    const table = await screen.findByRole("region", { name: "Needs attention" });
    fireEvent.click(await within(table).findByRole("button", { name: "Retry" }));
    const form = await screen.findByTestId("retry-form");
    expect(within(form).getByTestId("retry-reason").textContent).toContain(
      "Asset points to a record the server does not have",
    );
    // a create has no value on the server yet: no "Now", no "Leave out"
    expect(within(form).queryByTestId("retry-now-asset_id")).toBeNull();
    expect(within(form).queryByRole("button", { name: "Leave out" })).toBeNull();
    const asset = form.querySelector('[data-field="asset_id"]') as HTMLElement;
    expect(asset.dataset.flagged).toBe("true");
    const pick = within(asset).getByLabelText("Asset") as HTMLSelectElement;
    expect(pick.value).toBe(missing);
    expect(pick.selectedOptions[0]?.textContent).toBe(`${missing} (not on this device)`);
    fireEvent.change(pick, { target: { value: "" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(screen.queryByTestId("retry-form")).toBeNull());
    await waitFor(() => {
      const created = [...rig.authority.store.scan("work_order")].find(
        (s) => s.fields.title === "Needs an asset",
      );
      expect(created?.fields).toMatchObject({ asset_id: null, status: "open", number: "WO-1" });
    });
  });

  it("Leave out drops a field from an update; an update needs one field at least", async () => {
    const rig = await createRig(14);
    const wo = await createWorkOrder(rig);
    // open -> done is refused; the priority change rides along
    await rig.node.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { status: "done", priority: "high" },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    rig.clock.advance(1000);
    render(
      <rig.App path="/sync">
        <SyncPage />
      </rig.App>,
    );
    const table = await screen.findByRole("region", { name: "Needs attention" });
    fireEvent.click(await within(table).findByRole("button", { name: "Retry" }));
    const form = await screen.findByTestId("retry-form");
    expect(within(form).getByTestId("retry-reason").textContent).toBe(
      "Refused The status cannot move from Open to Done. Choose a status that can follow the one it has now.",
    );
    const status = form.querySelector('[data-field="status"]') as HTMLElement;
    fireEvent.click(within(status).getByRole("button", { name: "Leave out" }));
    const priority = form.querySelector('[data-field="priority"]') as HTMLElement;
    expect(within(priority).getByTestId("retry-now-priority").textContent).toBe("Now: Medium");
    fireEvent.click(within(priority).getByRole("button", { name: "Leave out" }));
    fireEvent.click(within(form).getByRole("button", { name: "Send again" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "Keep at least one field to send, or discard the change.",
    );
    // put priority back through "Add a field"
    fireEvent.change(within(form).getByLabelText("Add a field"), { target: { value: "priority" } });
    const again = form.querySelector('[data-field="priority"]') as HTMLElement;
    fireEvent.change(within(again).getByLabelText("Priority"), { target: { value: "critical" } });
    fireEvent.click(within(form).getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(screen.queryByTestId("retry-form")).toBeNull());
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields).toMatchObject({
        status: "open",
        priority: "critical",
      }),
    );
  });

  it("Sync now runs a round and updates the last sync time", async () => {
    const rig = await createRig(11);
    render(
      <rig.App path="/sync">
        <SyncPage />
      </rig.App>,
    );
    const button = await screen.findByRole("button", { name: "Sync now" });
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByTestId("sync-status").textContent).toContain("Up to date"),
    );
  });

  it("Sync now right after the network returns connects quietly; offline reads Offline", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const online = (v: boolean) =>
      Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => v });
    try {
      const rig = await createRig(12);
      await rig.node.localWrite({
        entity: "work_order",
        kind: "create",
        payload: { title: "offline", status: "open", site_id: SITE_1 },
      });
      rig.flags.offline = true;
      render(
        <rig.App path="/sync">
          <SyncPage />
        </rig.App>,
      );
      const status = await screen.findByTestId("sync-status");
      fireEvent.click(await screen.findByRole("button", { name: "Sync now" }));
      // the first attempt fails at once: "Connecting…", not its error
      expect(await screen.findByRole("button", { name: "Connecting…" })).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(status.textContent).toContain("Connecting…");
      expect(status.textContent).not.toContain("Failed to fetch");
      // the route comes up: the next attempt goes through
      rig.flags.offline = false;
      await act(() => vi.advanceTimersByTimeAsync(QUIET_RETRY_DELAYS_MS[0] ?? 0));
      await waitFor(() => expect(status.textContent).toContain("Up to date"));
      expect(screen.getByRole("button", { name: "Sync now" })).toBeTruthy();

      // A device that says it is offline: after the back-off the cell says Offline, not the code.
      rig.flags.offline = true;
      online(false);
      await act(async () => {
        globalThis.dispatchEvent(new Event("offline"));
      });
      fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
      await screen.findByRole("button", { name: "Connecting…" });
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      await waitFor(() => expect(status.textContent).toContain("Offline"));
      expect(status.textContent).not.toContain("Failed to fetch");
    } finally {
      online(true);
      vi.useRealTimers();
    }
  });

  it("a refused Start on a work order someone finished: who and when, Open work order, no JSON", async () => {
    const rig = await createRig(16);
    const { system } = rig.stand;
    const ann = system.newId();
    await testkit.pushAccepted(rig.authority, system, [
      await system.op("person", ann, "create", { name: "Ann Admin" }),
      await system.op("membership", system.newId(), "create", {
        person_id: ann,
        site_id: SITE_1,
        role: "admin",
      }),
    ]);
    const wo = await seedWorkOrder(rig, { title: "Guard gap check on Sealer 1" });
    // Ann starts and finishes it on the web; this device has not heard of it yet
    const doneAt = rig.clock.now();
    await testkit.pushAccepted(rig.authority, system, [
      await system.op("work_order", wo, "update", { status: "in_progress" }),
      await system.op("wo_status_transition", system.newId(), "append", {
        work_order_id: wo,
        from_status: "open",
        to_status: "in_progress",
        by: ann,
        at: doneAt - 60_000,
      }),
      await system.op("work_order", wo, "update", { status: "done" }),
      await system.op("wo_status_transition", system.newId(), "append", {
        work_order_id: wo,
        from_status: "in_progress",
        to_status: "done",
        by: ann,
        at: doneAt,
      }),
    ]);
    rig.clock.advance(1000);
    // the phone, still seeing Open, presses Start (a later stamp: the status machine refuses it)
    await rig.node.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { status: "in_progress" },
    });
    await rig.node.localWrite({
      entity: "wo_status_transition",
      kind: "append",
      payload: { work_order_id: wo, from_status: "open", to_status: "in_progress", reason: null },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    rig.clock.advance(1000);
    expect(rig.node.attention().map((i) => i.reason)).toEqual([
      "transition done -> in_progress is not allowed",
    ]);

    render(
      <rig.App path="/sync">
        <SyncPage />
      </rig.App>,
    );
    const region = await screen.findByRole("region", { name: "Needs attention" });
    const [card] = within(region).getAllByTestId("attention-card");
    const c = within(card as HTMLElement);
    expect(c.getByTestId("attention-record").textContent).toMatch(
      /^WO-\d+ · Guard gap check on Sealer 1$/,
    );
    expect(c.getByTestId("attention-change").textContent).toBe("Start");
    const sameDay = new Date(doneAt).toDateString() === new Date().toDateString();
    const when = new Intl.DateTimeFormat(
      "en",
      sameDay ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" },
    ).format(doneAt);
    expect(c.getByTestId("attention-reason").textContent).toBe(
      `Not saved: Ann Admin already marked it Done at ${when}.`,
    );
    expect(card?.textContent).not.toMatch(/[{}"]/);
    expect(c.getByRole("link", { name: "Open work order" }).getAttribute("href")).toBe(
      `/work-orders/${wo}`,
    );
    // without the history row the card still says where the work order is
    expect(c.queryByTestId("attention-detail")).toBeNull();
  });

  it("a refused transition row and its refused status change are one card; Discard drops both", async () => {
    const rig = await createRig(17);
    const wo = await createWorkOrder(rig);
    await createRejected(rig, wo, "done"); // open -> done is not allowed
    const [status] = rig.node.attention();
    if (!status) throw new Error("no refused status change");
    // what the authority answers since contracts §60.2: the row written with it is refused too
    const row = {
      op: {
        ...status.op,
        op_id: beside(status.op.op_id),
        hlc: `${status.op.hlc}~`,
        entity: "wo_status_transition",
        entity_id: beside(wo),
        kind: "append" as const,
        payload: { work_order_id: wo, from_status: "in_progress", to_status: "done" },
      },
      receipt: null,
      reason: "transition_not_applied",
      status: "open" as const,
    };
    await rig.db.write([
      { t: "attention", row: { op_id: row.op.op_id, actor_id: row.op.actor_id, item: row } },
    ]);
    expect(await rig.db.attention()).toHaveLength(2);

    render(
      <rig.App path="/sync">
        <SyncPage />
      </rig.App>,
    );
    const region = await screen.findByRole("region", { name: "Needs attention" });
    const cards = within(region).getAllByTestId("attention-card");
    expect(cards).toHaveLength(1);
    const card = cards[0] as HTMLElement;
    expect(within(card).getByTestId("attention-change").textContent).toBe("Done");
    expect(card.dataset.opIds?.split(" ")).toHaveLength(2);
    // Details shows both raw ops
    fireEvent.click(within(card).getByRole("button", { name: "Details" }));
    const detail = await within(card).findByTestId("attention-detail");
    expect(detail.textContent).toContain("transition_not_applied");
    expect(detail.textContent).toContain("transition open -> done is not allowed");
    fireEvent.click(within(card).getByRole("button", { name: "Discard" }));
    const confirm = await screen.findByRole("region", { name: "Discard change" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard change" }));
    expect(await within(region).findByText("Nothing needs attention.")).toBeTruthy();
    const rows = await rig.db.attention();
    expect(rows.map((r) => r.item.status)).toEqual(["discarded", "discarded"]);
  });

  it("Sync now that gets no answer says why: the server's address, or that the device is offline", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const online = (v: boolean) =>
      Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => v });
    try {
      const rig = await createRig(18);
      render(
        <rig.App path="/sync">
          <SyncPage />
        </rig.App>,
      );
      const button = await screen.findByRole("button", { name: "Sync now" });
      await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
      // online, but nothing answers (a network-kind failure on every attempt)
      rig.flags.offline = true;
      fireEvent.click(button);
      await screen.findByRole("button", { name: "Connecting…" });
      expect(screen.queryByTestId("sync-why")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      const why = await screen.findByTestId("sync-why");
      expect(why.textContent).toBe(
        `No answer Can't reach the server at ${serverAddress()}. Is this device on the plant's network?`,
      );
      expect(screen.getByRole("button", { name: "Sync now" })).toBeTruthy();

      // the device says it is offline: the line says so
      online(false);
      await act(async () => {
        globalThis.dispatchEvent(new Event("offline"));
      });
      fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
      await screen.findByRole("button", { name: "Connecting…" });
      expect(screen.queryByTestId("sync-why")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect((await screen.findByTestId("sync-why")).textContent).toBe(
        "Offline This device is offline",
      );

      // back: the next press goes through and the line is gone
      online(true);
      rig.flags.offline = false;
      fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
      await waitFor(() =>
        expect(screen.getByTestId("sync-status").textContent).toContain("Up to date"),
      );
      expect(screen.queryByTestId("sync-why")).toBeNull();
    } finally {
      online(true);
      vi.useRealTimers();
    }
  });
});
