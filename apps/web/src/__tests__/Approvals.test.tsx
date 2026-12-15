// Approvals and hold reasons in the app (contracts §78), against the in-process authority on the
// real matrix: the card of a work order over the threshold offers Ask for approval instead of Start
// (one batch: the request, the hold, its transition) and then says it waits; a manager approves
// with the expected cost or rejects with a note; the Hold sheet lists the site's and the org-wide
// configurable reasons and writes `other` + the def; Settings → Hold reasons adds and refuses a
// taken label; Settings → Organization sets the threshold.

import { SYSTEM_ACTOR_ID } from "@lkup/schema";
import type { Op } from "@lkup/sync";
import { testkit } from "@lkup/sync";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { parseApprovalOver, withApprovalOver } from "../pages/settings/ApprovalSetting.tsx";
import { HoldReasonsPage } from "../pages/settings/HoldReasonsPage.tsx";
import { OrganizationPage } from "../pages/settings/OrganizationPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted, ORG_ID, SITE_2 } = testkit;
const SLOW = { timeout: 10_000 };

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/settings/hold-reasons" element={<HoldReasonsPage />} />
        <Route path="/settings/organization" element={<OrganizationPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

/** Writes by the stand's admin, synced into the rig's replica. */
async function admin(
  rig: Rig,
  entity: string,
  id: string,
  kind: "create" | "update" | "delete",
  payload: Record<string, unknown>,
) {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [await system.op(entity, id, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** Approvals over 100, the rig person at 60 an hour. */
async function approvalsOn(rig: Rig): Promise<void> {
  await admin(rig, "org", ORG_ID, "update", { settings: { approval_over: 100 } });
  await admin(rig, "person", rig.person.actor_id, "update", { hourly_rate: 60 });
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

function approvals(rig: Rig) {
  return [...rig.authority.store.scan("approval")].map((r) => r.fields);
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the card of a work order over the threshold (contracts §78.4)", {
  timeout: 60_000,
}, () => {
  it("a technician asks instead of starting: the request, the hold and its transition in one batch", async () => {
    const rig = await createRig(7801, "technician");
    const woId = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id, estimate_min: 180 });
    await approvalsOn(rig);
    const pushed = pushedOps(rig);
    renderAt(rig, `/work-orders/${woId}`);
    const state = await screen.findByTestId("wo-approval-state", {}, SLOW);
    expect(state.textContent).toBe("Needs approval: expected $180.00 over $100.00");
    const bar = screen.getByTestId("wo-actions");
    expect(bar.querySelector('[data-action="in_progress"]')).toBeNull();
    // a technician does not decide
    expect(screen.queryByTestId("wo-approve")).toBeNull();
    fireEvent.click(within(bar).getByTestId("wo-ask-approval"));
    await waitFor(
      () => expect(rig.authority.store.get("work_order", woId)?.fields.status).toBe("on_hold"),
      SLOW,
    );
    expect(rig.authority.store.get("work_order", woId)?.fields.hold_reason).toBe(
      "waiting_approval",
    );
    expect(approvals(rig)).toEqual([
      expect.objectContaining({ decision: "requested", amount: 180, work_order_id: woId }),
    ]);
    expect(pushed.map((o) => o.entity)).toEqual(["approval", "work_order", "wo_status_transition"]);
    await waitFor(
      () =>
        expect(screen.getByTestId("wo-approval-state").textContent).toBe(
          "Waiting for approval: expected $180.00",
        ),
      SLOW,
    );
    // nothing replaces Start while it waits
    expect(screen.queryByTestId("wo-ask-approval")).toBeNull();
    expect(
      screen.getByTestId("wo-actions").querySelector('[data-action="in_progress"]'),
    ).toBeNull();
  });

  it("a manager rejects only with a note, then approves with the expected cost", async () => {
    const rig = await createRig(7802, "manager");
    const woId = await seedWorkOrder(rig, {
      assignee_id: rig.person.actor_id,
      estimate_min: 180,
      status: "on_hold",
      hold_reason: "waiting_approval",
    });
    await approvalsOn(rig);
    renderAt(rig, `/work-orders/${woId}`);
    const state = await screen.findByTestId("wo-approval-state", {}, SLOW);
    expect(state.textContent).toBe("Waiting for approval: expected $180.00");
    fireEvent.click(screen.getByTestId("wo-reject"));
    fireEvent.click(await screen.findByTestId("wo-reject-confirm"));
    expect((await screen.findByText("Say why it is rejected.")).textContent).toBeTruthy();
    expect(approvals(rig)).toEqual([]);
    fireEvent.change(screen.getByTestId("wo-reject-note"), {
      target: { value: "Not this quarter" },
    });
    fireEvent.click(screen.getByTestId("wo-reject-confirm"));
    await waitFor(() => expect(approvals(rig)).toHaveLength(1), SLOW);
    expect(approvals(rig)[0]).toMatchObject({ decision: "rejected", note: "Not this quarter" });
    await waitFor(
      () =>
        expect(screen.getByTestId("wo-approval-state").textContent).toBe(
          "Rejected: Not this quarter",
        ),
      SLOW,
    );
    fireEvent.click(screen.getByTestId("wo-approve"));
    await waitFor(() => expect(approvals(rig)).toHaveLength(2), SLOW);
    expect(approvals(rig)[1]).toMatchObject({ decision: "approved", amount: 180 });
    await waitFor(
      () =>
        expect(screen.getByTestId("wo-approval-state").textContent).toBe("Approved up to $180.00"),
      SLOW,
    );
  });
});

/** One decision of the work order's approval trail, pushed by the stand's admin and synced. */
async function decide(
  rig: Rig,
  woId: string,
  decision: "requested" | "approved" | "rejected",
  extra: { amount?: number; note?: string } = {},
) {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [
    await system.op("approval", system.newId(), "append", {
      work_order_id: woId,
      site_id: SITE_1,
      decision,
      amount: extra.amount ?? 180,
      ...(extra.note === undefined ? {} : { note: extra.note }),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

type Step = "requested" | "approved" | "rejected";
const STATES: Array<{
  name: string;
  held: boolean;
  trail: Step[];
  money: string;
  plain: string;
}> = [
  {
    name: "no decision yet",
    held: false,
    trail: [],
    money: "Needs approval: expected $180.00 over $100.00",
    plain: "Needs approval",
  },
  {
    name: "asked",
    held: true,
    trail: ["requested"],
    money: "Waiting for approval: expected $180.00",
    plain: "Waiting for approval",
  },
  {
    name: "rejected with a note",
    held: false,
    trail: ["requested", "rejected"],
    money: "Rejected: Not this quarter",
    plain: "Rejected: Not this quarter",
  },
  {
    name: "asked again after the rejection",
    held: true,
    trail: ["requested", "rejected", "requested"],
    money: "Waiting for approval: expected $180.00",
    plain: "Waiting for approval",
  },
  {
    name: "approved for the expected cost",
    held: false,
    trail: ["requested", "approved"],
    money: "Approved up to $180.00",
    plain: "Approved",
  },
];

describe("the Approval section's states (contracts §78.4)", { timeout: 60_000 }, () => {
  for (const [role, seed] of [
    ["manager", 7810],
    ["operator", 7820],
  ] as const) {
    it(`a ${role} reads each state of the trail: needs, waiting, rejected with the note, asked again, approved`, async () => {
      for (const [i, state] of STATES.entries()) {
        const rig = await createRig(seed + i, role);
        const woId = await seedWorkOrder(rig, {
          assignee_id: rig.person.actor_id,
          estimate_min: 180,
          ...(state.held ? { status: "on_hold", hold_reason: "waiting_approval" } : {}),
        });
        await approvalsOn(rig);
        for (const step of state.trail) {
          await decide(rig, woId, step, step === "rejected" ? { note: "Not this quarter" } : {});
        }
        const view = renderAt(rig, `/work-orders/${woId}`);
        await waitFor(
          () =>
            expect(screen.getByTestId("wo-approval-state").textContent).toBe(
              role === "operator" ? state.plain : state.money,
            ),
          SLOW,
        );
        // a manager decides while it needs approval or waits; never after an approval
        const decides = role === "manager" && state.trail.at(-1) !== "approved";
        expect(screen.queryByTestId("wo-approve") !== null, state.name).toBe(decides);
        expect(screen.queryByTestId("wo-reject") !== null, state.name).toBe(decides);
        view.unmount();
      }
    });
  }

  it("a technician is asked to ask again after a rejection: the note, then Ask for approval, then Waiting", async () => {
    const rig = await createRig(7830, "technician");
    const woId = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id, estimate_min: 180 });
    await approvalsOn(rig);
    await decide(rig, woId, "requested");
    await decide(rig, woId, "rejected", { note: "Not this quarter" });
    renderAt(rig, `/work-orders/${woId}`);
    await waitFor(
      () =>
        expect(screen.getByTestId("wo-approval-state").textContent).toBe(
          "Rejected: Not this quarter",
        ),
      SLOW,
    );
    fireEvent.click(within(screen.getByTestId("wo-actions")).getByTestId("wo-ask-approval"));
    await waitFor(
      () =>
        expect(screen.getByTestId("wo-approval-state").textContent).toBe(
          "Waiting for approval: expected $180.00",
        ),
      SLOW,
    );
  });
});

describe("what the server wrote in the Timeline", { timeout: 60_000 }, () => {
  for (const [locale, server] of [
    ["en", "Server"],
    ["es", "Servidor"],
  ] as const) {
    it(`names the server (${locale}), not its raw actor id: the return from a hold after an approval and the out-of-limits comment`, async () => {
      await activateLocale(locale);
      const rig = await createRig(7840, { role: "manager", systemWrites: true });
      const woId = await seedWorkOrder(rig, { status: "on_hold", hold_reason: "waiting_approval" });
      const { system } = rig.stand;
      const at = rig.clock.now();
      await pushAccepted(rig.authority, system, [
        // what the server does after an approval: the work order back to Open, then the step
        await system.op("work_order", woId, "update", {
          status: "open",
          hold_reason: null,
          updated_at: at,
        }),
        await system.op("wo_status_transition", system.newId(), "append", {
          work_order_id: woId,
          from_status: "on_hold",
          to_status: "open",
          reason: "approved",
          by: SYSTEM_ACTOR_ID,
          at,
        }),
        await system.op("comment", system.newId(), "append", {
          entity: "work_order",
          entity_id: woId,
          body: "Out of limits → Corrective",
          by: SYSTEM_ACTOR_ID,
          at: at + 1,
        }),
      ]);
      rig.clock.advance(1000);
      await rig.loop.syncNow();
      renderAt(rig, `/work-orders/${woId}`);
      const comment = await screen.findByText("Out of limits → Corrective", {}, SLOW);
      const items = [...document.querySelectorAll(".wo__event")].filter((li) =>
        (li.textContent ?? "").includes(server),
      );
      expect(items.length).toBeGreaterThanOrEqual(2);
      expect(comment.closest("li")?.textContent).toContain(`${server} ·`);
      expect(document.body.textContent).not.toContain(SYSTEM_ACTOR_ID);
    });
  }
});

describe("configurable hold reasons (contracts §78.5)", { timeout: 60_000 }, () => {
  it("the Hold sheet offers the site's and the org-wide reasons and writes other + the def", async () => {
    const rig = await createRig(7803, "technician");
    const { system } = rig.stand;
    const crane = system.newId();
    const qa = system.newId();
    const tank = system.newId();
    await admin(rig, "hold_reason_def", crane, "create", { site_id: SITE_1, label: "Crane" });
    await admin(rig, "hold_reason_def", qa, "create", { site_id: null, label: "QA hold" });
    await admin(rig, "hold_reason_def", tank, "create", { site_id: SITE_2, label: "Tank" });
    const woId = await seedWorkOrder(rig, {
      assignee_id: rig.person.actor_id,
      status: "in_progress",
    });
    const pushed = pushedOps(rig);
    renderAt(rig, `/work-orders/${woId}`);
    const bar = await screen.findByTestId("wo-actions", {}, SLOW);
    fireEvent.click(within(bar).getByRole("button", { name: "Hold" }));
    const select = (await screen.findByTestId("wo-hold-reason-select")) as HTMLSelectElement;
    const options = [...select.options].map((o) => o.textContent);
    expect(options).toContain("Crane");
    expect(options).toContain("QA hold");
    expect(options).not.toContain("Tank");
    fireEvent.change(select, { target: { value: `def:${crane}` } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm hold" }));
    await waitFor(
      () =>
        expect(rig.authority.store.get("work_order", woId)?.fields).toMatchObject({
          status: "on_hold",
          hold_reason: "other",
          hold_reason_def_id: crane,
        }),
      SLOW,
    );
    expect((await screen.findByTestId("wo-hold-reason")).textContent).toBe("Crane");
    // leaving the hold clears the def in the same update
    fireEvent.click(
      within(screen.getByTestId("wo-actions")).getByRole("button", { name: "Start" }),
    );
    await waitFor(
      () => expect(rig.authority.store.get("work_order", woId)?.fields.status).toBe("in_progress"),
      SLOW,
    );
    const resume = pushed.filter((o) => o.entity === "work_order").at(-1);
    expect(resume?.payload).toMatchObject({ status: "in_progress", hold_reason_def_id: null });
  });

  it("the Timeline keeps naming the own reason after Resume, and says so when the reason is removed (contracts §112.4)", async () => {
    const rig = await createRig(7806, "technician");
    const { system } = rig.stand;
    const crane = system.newId();
    await admin(rig, "hold_reason_def", crane, "create", { site_id: SITE_1, label: "Crane" });
    const woId = await seedWorkOrder(rig, {
      assignee_id: rig.person.actor_id,
      status: "in_progress",
    });
    const pushed = pushedOps(rig);
    renderAt(rig, `/work-orders/${woId}`);
    const bar = await screen.findByTestId("wo-actions", {}, SLOW);
    fireEvent.click(within(bar).getByRole("button", { name: "Hold" }));
    fireEvent.change(await screen.findByTestId("wo-hold-reason-select"), {
      target: { value: `def:${crane}` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm hold" }));
    await waitFor(
      () => expect(rig.authority.store.get("work_order", woId)?.fields.status).toBe("on_hold"),
      SLOW,
    );
    // while it is held: the Timeline names it
    await waitFor(
      () =>
        expect(screen.getByTestId("wo-timeline").textContent).toContain(
          "In progress → On hold · Crane",
        ),
      SLOW,
    );
    // Resume: the work order forgets its reason, the history does not
    fireEvent.click(
      within(screen.getByTestId("wo-actions")).getByRole("button", { name: "Start" }),
    );
    await waitFor(
      () => expect(rig.authority.store.get("work_order", woId)?.fields.status).toBe("in_progress"),
      SLOW,
    );
    expect(rig.authority.store.get("work_order", woId)?.fields.hold_reason_def_id).toBeNull();
    const timeline = screen.getByTestId("wo-timeline");
    expect(timeline.textContent).toContain("In progress → On hold · Crane");
    expect(timeline.textContent).not.toContain("On hold · Other");
    // the transition went out with the def, and the authority accepted it
    const hold = pushed.find((o) => o.entity === "wo_status_transition");
    expect(hold?.payload).toMatchObject({
      to_status: "on_hold",
      reason: "other",
      reason_def_id: crane,
    });
    expect(
      [...rig.authority.store.scan("wo_status_transition")].find(
        (t) => t.fields.to_status === "on_hold",
      )?.fields.reason_def_id,
    ).toBe(crane);
    // the manager removes the reason: the history keeps its name, marked as removed (the page is
    // opened again, as the app does on its next visit, to read the replica the pull filled)
    await admin(rig, "hold_reason_def", crane, "delete", { deleted_at: Date.now() });
    cleanup();
    renderAt(rig, `/work-orders/${woId}`);
    await waitFor(
      () =>
        expect(screen.getByTestId("wo-timeline").textContent).toContain(
          "In progress → On hold · Crane (removed)",
        ),
      SLOW,
    );
  });

  it("a hold from before the migration keeps saying Other (contracts §112.6)", async () => {
    const rig = await createRig(7807, "technician");
    const woId = await seedWorkOrder(rig, {
      assignee_id: rig.person.actor_id,
      status: "in_progress",
    });
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("work_order", woId, "update", { status: "on_hold", hold_reason: "other" }),
      await system.op("wo_status_transition", system.newId(), "append", {
        work_order_id: woId,
        from_status: "in_progress",
        to_status: "on_hold",
        reason: "other",
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, `/work-orders/${woId}`);
    await waitFor(
      () =>
        expect(screen.getByTestId("wo-timeline").textContent).toContain(
          "In progress → On hold · Other",
        ),
      SLOW,
    );
  });

  it("Settings → Hold reasons: a manager adds one; a taken label is refused", async () => {
    const rig = await createRig(7804, "manager");
    renderAt(rig, "/settings/hold-reasons");
    const builtin = await screen.findByTestId("hold-reasons-builtin", {}, SLOW);
    expect(within(builtin).getByText("Waiting for approval")).toBeTruthy();
    fireEvent.change(screen.getByTestId("hold-reason-label"), { target: { value: "Crane" } });
    fireEvent.change(screen.getByTestId("hold-reason-scope"), { target: { value: SITE_1 } });
    fireEvent.click(screen.getByTestId("hold-reason-add"));
    await waitFor(
      () =>
        expect([...rig.authority.store.scan("hold_reason_def")].map((d) => d.fields.label)).toEqual(
          ["Crane"],
        ),
      SLOW,
    );
    fireEvent.change(screen.getByTestId("hold-reason-label"), { target: { value: " crane " } });
    fireEvent.change(screen.getByTestId("hold-reason-scope"), { target: { value: SITE_1 } });
    fireEvent.click(screen.getByTestId("hold-reason-add"));
    expect(
      (await screen.findByText("There is already a reason with this name here.")).textContent,
    ).toBeTruthy();
  });
});

describe("Settings → Organization → Approvals (contracts §78.1)", { timeout: 60_000 }, () => {
  it("parses an amount to the cent or empty, and keeps the other settings", () => {
    expect(parseApprovalOver("")).toBeNull();
    expect(parseApprovalOver(" 1500 ")).toBe(1500);
    expect(parseApprovalOver("1500,5")).toBe(1500.5);
    expect(parseApprovalOver("12.345")).toBeUndefined();
    expect(parseApprovalOver("-1")).toBeUndefined();
    expect(withApprovalOver({ max_file_mb: 10 }, 200)).toEqual({
      max_file_mb: 10,
      approval_over: 200,
    });
    expect(withApprovalOver({ approval_over: 5 }, null)).toBeNull();
  });

  it("an administrator's rig is not needed to read it: a manager sees the threshold", async () => {
    const rig = await createRig(7805, "manager");
    await admin(rig, "org", ORG_ID, "update", { settings: { approval_over: 250 } });
    renderAt(rig, "/settings/organization");
    const input = (await screen.findByTestId("approval-over-input", {}, SLOW)) as HTMLInputElement;
    expect(input.value).toBe("250");
    expect(input.disabled).toBe(true);
  });
});
