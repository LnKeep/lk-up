// Electronic records mode in the app (contracts §108.10), against the in-process authority on the
// real matrix: a reopen of a done work order opens «Reason for change» — Cancel writes nothing and
// says so, a reason rides with the update (`_reason`) and its transition (`reason`) and the server
// accepts both; with the mode off nothing is asked; a signature asks the password first and names
// the server's proof (the route stubbed: the proof written by the stand's system as the server
// would), shows «Reviewed by: …»; a wrong password stays in the dialog with its words; Settings →
// Electronic records switches the mode; the pure helpers and the attention words.

import { PersistentClientNode } from "@lkup/db-client";
import { type Op, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBulkRunner } from "../components/BulkDialog.tsx";
import { activateLocale } from "../i18n.ts";
import type { BulkPlan } from "../lib/bulk.ts";
import {
  periodAuditPath,
  periodOf,
  withElectronicRecords,
  workOrderAuditPath,
} from "../lib/electronic-records.ts";
import { parseReason } from "../lib/payload-form.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ElectronicRecordsPage } from "../pages/settings/ElectronicRecordsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { useSync } from "../sync/context.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted, ORG_ID } = testkit;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/settings/electronic-records" element={<ElectronicRecordsPage />} />
      </Routes>
    </rig.App>,
  );
}

async function system(
  rig: Rig,
  entity: string,
  id: string,
  kind: "create" | "update" | "append",
  payload: Record<string, unknown>,
) {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [await system.op(entity, id, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

async function modeOn(rig: Rig, on = true) {
  await system(rig, "org", ORG_ID, "update", { settings: { electronic_records: on } });
}

/** A canvas that draws nothing and exports a tiny PNG (jsdom has no canvas). */
function stubCanvas() {
  const ctx = new Proxy(
    {},
    { get: (_t, key) => (key === "canvas" ? undefined : () => undefined) },
  ) as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ctx as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
    this: HTMLCanvasElement,
    done: BlobCallback,
  ) {
    done(new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 7])], { type: "image/png" }));
  });
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the reason for a change of a finished record (contracts §108.10)", {
  timeout: 60_000,
}, () => {
  it("mode on: Reopen asks a reason; Cancel writes nothing; the reason rides with both ops", async () => {
    const rig = await createRig(1080, "manager");
    const wo = await seedWorkOrder(rig, { status: "done", assignee_id: rig.person.actor_id });
    await modeOn(rig);
    renderAt(rig, `/work-orders/${wo}`);
    const bar = await screen.findByRole("group", { name: "Status actions" });
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    fireEvent.click(within(bar).getByRole("button", { name: "Reopen" }));
    const dialog = await screen.findByTestId("change-reason-dialog");
    expect(dialog.textContent).toContain("Reason for change");
    fireEvent.click(within(dialog).getByTestId("change-reason-cancel"));
    await waitFor(() => expect(screen.queryByTestId("change-reason-dialog")).toBeNull());
    expect(await screen.findByText(/A reason for the change is needed\./)).toBeTruthy();
    expect(many).not.toHaveBeenCalled();
    expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("done");

    // again, with a reason (an empty one is refused in the dialog)
    fireEvent.click(within(bar).getByRole("button", { name: "Reopen" }));
    const again = await screen.findByTestId("change-reason-dialog");
    fireEvent.click(within(again).getByTestId("change-reason-save"));
    expect(within(again).getByText("Say why this record changes.")).toBeTruthy();
    fireEvent.change(within(again).getByTestId("change-reason-input"), {
      target: { value: "Wrong machine" },
    });
    fireEvent.click(within(again).getByTestId("change-reason-save"));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("open"),
    );
    const [inputs] = many.mock.calls[0] ?? [];
    const update = inputs?.find((i) => i.entity === "work_order");
    const transition = inputs?.find((i) => i.entity === "wo_status_transition");
    expect(update?.payload._reason).toBe("Wrong machine");
    expect(transition?.payload).toMatchObject({
      reason: "Wrong machine",
      _reason: "Wrong machine",
    });
    const row = [...rig.authority.store.scan("wo_status_transition")].find(
      (t) => t.fields.work_order_id === wo && t.fields.from_status === "done",
    );
    expect(row?.fields.reason).toBe("Wrong machine");
    // the timeline says why
    expect(await screen.findByTestId("wo-reopen-reason")).toBeTruthy();
  });

  it("mode off: a reopen asks nothing", async () => {
    const rig = await createRig(1081, "manager");
    const wo = await seedWorkOrder(rig, { status: "done", assignee_id: rig.person.actor_id });
    renderAt(rig, `/work-orders/${wo}`);
    const bar = await screen.findByRole("group", { name: "Status actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Reopen" }));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("open"),
    );
    expect(screen.queryByTestId("change-reason-dialog")).toBeNull();
  });
});

/** A page that runs a bulk plan (contracts §79) or retries a refused op through the context. */
function Probe({ plan, retryOf }: { plan?: BulkPlan; retryOf?: () => Op | undefined }) {
  const sync = useSync();
  const { run, apply } = useBulkRunner();
  return (
    <>
      {plan ? (
        <button type="button" onClick={() => void apply(plan)}>
          Apply
        </button>
      ) : null}
      {retryOf ? (
        <button
          type="button"
          onClick={() => {
            const op = retryOf();
            if (op) void sync.retry(op.op_id, op.payload).catch(() => undefined);
          }}
        >
          Retry
        </button>
      ) : null}
      <span data-testid="bulk-phase">{run.phase}</span>
    </>
  );
}

describe("bulk changes and Needs attention ask too (contracts §108.10)", {
  timeout: 60_000,
}, () => {
  it("a bulk run over done work orders asks one reason for the run", async () => {
    const rig = await createRig(1085, "manager");
    const a = await seedWorkOrder(rig, { status: "done", assignee_id: rig.person.actor_id });
    const b = await seedWorkOrder(rig, { status: "done", assignee_id: rig.person.actor_id });
    await modeOn(rig);
    const plan: BulkPlan = {
      changes: [a, b].map((id) => ({
        id,
        writes: [
          { entity: "work_order", entity_id: id, kind: "update", payload: { priority: "high" } },
        ],
      })),
      skips: [],
    };
    const many = vi.spyOn(PersistentClientNode.prototype, "localWriteMany");
    render(
      <rig.App path="/probe">
        <Routes>
          <Route path="/probe" element={<Probe plan={plan} />} />
        </Routes>
      </rig.App>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
    const dialog = await screen.findByTestId("change-reason-dialog");
    fireEvent.change(within(dialog).getByTestId("change-reason-input"), {
      target: { value: "Re-graded after audit" },
    });
    fireEvent.click(within(dialog).getByTestId("change-reason-save"));
    await waitFor(() => {
      for (const id of [a, b]) {
        expect(rig.authority.store.get("work_order", id)?.fields.priority).toBe("high");
      }
    });
    expect(screen.queryByTestId("change-reason-dialog")).toBeNull();
    const [inputs] = many.mock.calls[0] ?? [];
    expect(inputs?.map((i) => i.payload._reason)).toEqual([
      "Re-graded after audit",
      "Re-graded after audit",
    ]);
  });

  it("an old refusal for want of a reason is sent again with one", async () => {
    const rig = await createRig(1086, "manager");
    const wo = await seedWorkOrder(rig, { status: "done", assignee_id: rig.person.actor_id });
    await modeOn(rig);
    // as an old phone would: the update without a reason, refused
    await rig.node.localWrite({
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { title: "Pump (left)" },
    });
    await rig.loop.syncNow();
    await rig.loop.syncNow();
    const refused = rig.node.attention()[0];
    expect(refused?.reason).toMatch(/^reason_required: /);
    render(
      <rig.App path="/probe">
        <Routes>
          <Route path="/probe" element={<Probe retryOf={() => refused?.op} />} />
        </Routes>
      </rig.App>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    const dialog = await screen.findByTestId("change-reason-dialog");
    fireEvent.change(within(dialog).getByTestId("change-reason-input"), {
      target: { value: "Typo" },
    });
    fireEvent.click(within(dialog).getByTestId("change-reason-save"));
    await waitFor(() =>
      expect(rig.authority.store.get("work_order", wo)?.fields.title).toBe("Pump (left)"),
    );
  });
});

describe("signing with the password (contracts §108.4–108.5)", { timeout: 60_000 }, () => {
  it("the password first, then the signature names the proof; a wrong password stays in the dialog", async () => {
    stubCanvas();
    const rig = await createRig(1082, { role: "technician", systemWrites: true });
    const wo = await seedWorkOrder(rig, {
      status: "in_progress",
      assignee_id: rig.person.actor_id,
      checklist_snapshot: {
        version: 1,
        items: [{ id: "rev", label: "Supervisor", kind: "signature", meaning: "reviewed" }],
      },
    });
    await modeOn(rig);
    const proofId = rig.stand.system.newId();
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.includes("/api/esign/proof")) throw new Error(`unexpected ${url}`);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      if (body.password !== "right password") {
        return new Response(JSON.stringify({ error: "wrong_password" }), { status: 403 });
      }
      // the server writes the proof as an instance-signed op
      await pushAccepted(rig.authority, rig.stand.system, [
        await rig.stand.system.op("signature_proof", proofId, "append", {
          site_id: SITE_1,
          work_order_id: wo,
          person_id: rig.person.actor_id,
          item_id: "rev",
          meaning: "reviewed",
        }),
      ]);
      return new Response(
        JSON.stringify({ proof_id: proofId, meaning: "reviewed", expires_at: 0 }),
        { status: 200 },
      );
    });
    renderAt(rig, `/work-orders/${wo}`);
    const item = await screen.findByTestId("wo-checklist-item");
    fireEvent.click(within(item).getByTestId("wo-checklist-sign"));
    const pad = within(item).getByTestId("signature-pad");
    const canvas = pad.querySelector("canvas") as HTMLCanvasElement;
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 60, clientY: 30, pointerId: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    fireEvent.change(within(pad).getByLabelText("Name of the signer"), {
      target: { value: "Tom Tech" },
    });
    fireEvent.click(within(pad).getByRole("button", { name: "Sign" }));
    const dialog = await screen.findByTestId("sign-password-dialog");
    expect(within(dialog).getByTestId("sign-password-who").textContent).toMatch(/: Reviewed by$/);
    fireEvent.change(within(dialog).getByTestId("sign-password-input"), {
      target: { value: "nope" },
    });
    fireEvent.click(within(dialog).getByTestId("sign-password-confirm"));
    expect(await within(dialog).findByText("That password is not right. Try again.")).toBeTruthy();
    expect([...rig.authority.store.scan("checklist_result")]).toHaveLength(0);
    fireEvent.change(within(dialog).getByTestId("sign-password-input"), {
      target: { value: "right password" },
    });
    fireEvent.click(within(dialog).getByTestId("sign-password-confirm"));
    await waitFor(() => {
      const answer = [...rig.authority.store.scan("checklist_result")][0];
      expect(answer?.fields).toMatchObject({ item_id: "rev", proof_id: proofId, text: "Tom Tech" });
    });
    expect(calls.map((c) => c.item_id)).toEqual(["rev", "rev"]);
    expect(calls[1]).toMatchObject({ work_order_id: wo, asset_id: null });
    await waitFor(() => expect(screen.queryByTestId("sign-password-dialog")).toBeNull());
    expect(
      (await within(screen.getByTestId("wo-checklist-item")).findByTestId("wo-checklist-signed-by"))
        .textContent,
    ).toMatch(/^Reviewed by: /);
  });
});

describe("Settings → Electronic records (contracts §108.1)", { timeout: 60_000 }, () => {
  it("a manager reads the state and the «ready» words, and cannot switch", async () => {
    const rig = await createRig(1083, "manager");
    renderAt(rig, "/settings/electronic-records");
    expect((await screen.findByTestId("er-state")).textContent).toBe(
      "Electronic records mode is off.",
    );
    expect(screen.getByTestId("er-ready").textContent).toContain("21 CFR Part 11 ready");
    expect(screen.getByTestId("er-ready").textContent).not.toMatch(/compliant/i);
    expect((screen.getByTestId("er-switch") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByTestId("er-save")).toBeNull();
    expect(screen.queryByTestId("er-export")).toBeNull();
  });
});

describe("Settings → Electronic records for the administrator (contracts §108.1)", {
  timeout: 60_000,
}, () => {
  it("switches the mode on (the other settings ride along) and offers the period export", async () => {
    const rig = await createAdminRig(1084);
    render(
      <rig.App
        path="/settings/electronic-records"
        routes={<Route path="/settings/electronic-records" element={<ElectronicRecordsPage />} />}
      />,
    );
    const save = (await screen.findByTestId("er-save")) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("er-switch"));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => {
      const org = [...rig.authority.store.scan("org")][0];
      expect((org?.fields.settings as Record<string, unknown> | null)?.electronic_records).toBe(
        true,
      );
    });
    expect(screen.getByTestId("er-export")).toBeTruthy();
    expect(screen.getByTestId("er-export-csv")).toBeTruthy();
  });
});

describe("the helpers (contracts §108)", () => {
  it("switch, period, paths", () => {
    expect(withElectronicRecords({ approval_over: 5 }, true)).toEqual({
      approval_over: 5,
      electronic_records: true,
    });
    expect(withElectronicRecords({ electronic_records: true }, false)).toBeNull();
    const p = periodOf("2026-10-01", "2026-10-02");
    expect(p).not.toBeNull();
    if (p) {
      expect(new Date(p.from).getDate()).toBe(1);
      expect(new Date(p.from).getHours()).toBe(0);
      expect(new Date(p.to + 1).getDate()).toBe(3);
    }
    expect(periodOf("2026-10-02", "2026-10-01")).toBeNull();
    expect(periodOf("", "2026-10-01")).toBeNull();
    expect(workOrderAuditPath("01ABC", "csv", "es-MX")).toBe(
      "/api/admin/audit/work-orders/01ABC.csv?lang=es",
    );
    expect(periodAuditPath(1, 2, "pdf", "en")).toBe(
      "/api/admin/audit/export.pdf?from=1&to=2&lang=en",
    );
  });

  it("Needs attention reads the four refusals, words for old phones and all", () => {
    expect(
      parseReason(
        "reason_required: electronic records mode — a change of a done, closed or signed work order needs a reason; make it again from the updated app",
      ),
    ).toEqual({ kind: "electronic_records", code: "reason_required" });
    expect(parseReason("signature_password_required: words")).toEqual({
      kind: "electronic_records",
      code: "signature_password_required",
    });
    expect(parseReason("signature_proof_expired")).toEqual({
      kind: "electronic_records",
      code: "signature_proof_expired",
    });
    expect(parseReason("signature_proof_used")).toEqual({
      kind: "electronic_records",
      code: "signature_proof_used",
    });
  });
});
