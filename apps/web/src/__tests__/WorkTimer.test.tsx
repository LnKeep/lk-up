// The work order timer's Start button (contracts §64.2): offered where one may log time, but not on
// a closed work order — nothing is worked there any more, and an imported closed one (§82) showed
// Start timer beside its history. A running timer is still shown with Stop, whatever the status.

import { testkit, timerId } from "@lkup/sync";
import { act, render, screen, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { type SyncContextValue, useSync } from "../sync/context.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

function SyncProbe({ probe }: { probe: { current: SyncContextValue | null } }) {
  probe.current = useSync();
  return null;
}

function renderAt(rig: Rig, id: string, probe?: { current: SyncContextValue | null }) {
  return render(
    <rig.App path={`/work-orders/${id}`}>
      <Routes>
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
      {probe ? <SyncProbe probe={probe} /> : null}
    </rig.App>,
  );
}

describe("Start timer by the work order's status (contracts §64.2)", { timeout: 60_000 }, () => {
  it("is on an open or finished-but-not-closed work order, gone from a closed one", async () => {
    for (const [i, status, offered] of [
      [0, "in_progress", true],
      [1, "done", true],
      [2, "closed", false],
    ] as const) {
      const rig = await createRig(8700 + i, "manager");
      const id = await seedWorkOrder(rig, { assignee_id: rig.person.actor_id, status });
      const view = renderAt(rig, id);
      await screen.findByTestId("work-order", {}, SLOW);
      await waitFor(
        () => expect(screen.getByTestId("wo-status").textContent).toBe(STATUS_WORDS[status]),
        SLOW,
      );
      expect(screen.queryByTestId("timer-start") !== null, status).toBe(offered);
      if (!offered) expect(screen.queryByTestId("wo-timer")).toBeNull();
      view.unmount();
    }
  });

  it("a timer left running when the work order is closed still shows Stop, and no Start beside it", async () => {
    const rig = await createRig(8710, { role: "manager", systemWrites: true });
    const me = rig.person.actor_id;
    const id = await seedWorkOrder(rig, { assignee_id: me, status: "closed" });
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("work_timer", await timerId(id, me), "create", {
        site_id: SITE_1,
        work_order_id: id,
        person_id: me,
        started_at: rig.clock.now() - 60_000,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, id);
    expect(await screen.findByTestId("timer-stop", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("timer-start")).toBeNull();
  });
});

type Step = "requested" | "approved" | "rejected";

/** One decision of the work order's approval trail, pushed by the stand's admin and synced. */
async function decide(rig: Rig, woId: string, decision: Step) {
  const { system } = rig.stand;
  await pushAccepted(rig.authority, system, [
    await system.op("approval", system.newId(), "append", {
      work_order_id: woId,
      site_id: SITE_1,
      decision,
      amount: 180,
      ...(decision === "rejected" ? { note: "Not this quarter" } : {}),
    }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

/** The work order's states around an approval and whether Start timer is offered in each. */
const APPROVAL_STATES: Array<{
  name: string;
  status: "open" | "on_hold";
  hold_reason?: string;
  trail: Step[];
  waits: boolean;
}> = [
  { name: "open, nothing asked", status: "open", trail: [], waits: false },
  {
    name: "held for parts",
    status: "on_hold",
    hold_reason: "waiting_parts",
    trail: [],
    waits: false,
  },
  {
    name: "held by hand for approval, no request",
    status: "on_hold",
    hold_reason: "waiting_approval",
    trail: [],
    waits: true,
  },
  {
    name: "asked",
    status: "on_hold",
    hold_reason: "waiting_approval",
    trail: ["requested"],
    waits: true,
  },
  {
    name: "rejected",
    status: "on_hold",
    hold_reason: "waiting_approval",
    trail: ["requested", "rejected"],
    waits: false,
  },
  {
    name: "asked again after the rejection",
    status: "on_hold",
    hold_reason: "waiting_approval",
    trail: ["requested", "rejected", "requested"],
    waits: true,
  },
  {
    name: "approved, the server has not put it back yet",
    status: "on_hold",
    hold_reason: "waiting_approval",
    trail: ["requested", "approved"],
    waits: false,
  },
];

describe("No Start timer while a work order waits for approval (contracts §113.1)", {
  timeout: 120_000,
}, () => {
  for (const [role, seed, runsTimers] of [
    ["manager", 8720, true],
    ["technician", 8740, true],
    ["operator", 8760, false],
    ["viewer", 8780, false],
  ] as const) {
    it(`a ${role} is offered Start in every state but the waiting ones, where a line says why`, async () => {
      for (const [i, state] of APPROVAL_STATES.entries()) {
        const rig = await createRig(seed + i, role);
        const id = await seedWorkOrder(rig, {
          assignee_id: rig.person.actor_id,
          status: state.status,
          ...(state.hold_reason ? { hold_reason: state.hold_reason } : {}),
        });
        for (const step of state.trail) await decide(rig, id, step);
        const view = renderAt(rig, id);
        await screen.findByTestId("work-order", {}, SLOW);
        await waitFor(
          () =>
            expect(screen.getByTestId("wo-status").textContent).toBe(
              state.status === "open" ? "Open" : "On hold",
            ),
          SLOW,
        );
        const label = `${role}: ${state.name}`;
        expect(screen.queryByTestId("timer-start") !== null, label).toBe(
          runsTimers && !state.waits,
        );
        const line = screen.queryByTestId("timer-waits");
        expect(line !== null, label).toBe(runsTimers && state.waits);
        if (line) expect(line.textContent).toBe("Waits for approval");
        view.unmount();
      }
    });
  }

  it("the button comes back when the manager decides, whichever way, and goes when it is asked again", async () => {
    const rig = await createRig(8800, "technician");
    const id = await seedWorkOrder(rig, {
      assignee_id: rig.person.actor_id,
      status: "on_hold",
      hold_reason: "waiting_approval",
    });
    await decide(rig, id, "requested");
    const probe: { current: SyncContextValue | null } = { current: null };
    renderAt(rig, id, probe);
    // what the manager decides on another device reaches this one with its next sync
    const decideThere = async (decision: Step) => {
      await decide(rig, id, decision);
      await act(async () => {
        await probe.current?.syncNow();
      });
    };
    expect((await screen.findByTestId("timer-waits", {}, SLOW)).textContent).toBe(
      "Waits for approval",
    );
    expect(screen.queryByTestId("timer-start")).toBeNull();
    await decideThere("rejected");
    expect(await screen.findByTestId("timer-start", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("timer-waits")).toBeNull();
    await decideThere("requested");
    await waitFor(() => expect(screen.queryByTestId("timer-start")).toBeNull(), SLOW);
    expect(screen.getByTestId("timer-waits")).toBeTruthy();
    await decideThere("approved");
    expect(await screen.findByTestId("timer-start", {}, SLOW)).toBeTruthy();
  });

  it("a timer already running is not stopped by the request: Stop stays, and no line beside it", async () => {
    const rig = await createRig(8810, { role: "technician", systemWrites: true });
    const me = rig.person.actor_id;
    const id = await seedWorkOrder(rig, {
      assignee_id: me,
      status: "on_hold",
      hold_reason: "waiting_approval",
    });
    await decide(rig, id, "requested");
    const { system } = rig.stand;
    await pushAccepted(rig.authority, system, [
      await system.op("work_timer", await timerId(id, me), "create", {
        site_id: SITE_1,
        work_order_id: id,
        person_id: me,
        started_at: rig.clock.now() - 60_000,
      }),
    ]);
    rig.clock.advance(1000);
    await rig.loop.syncNow();
    renderAt(rig, id);
    expect(await screen.findByTestId("timer-stop", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("timer-start")).toBeNull();
    expect(screen.queryByTestId("timer-waits")).toBeNull();
  });
});

const STATUS_WORDS: Record<string, string> = {
  in_progress: "In progress",
  done: "Done",
  closed: "Closed",
};
