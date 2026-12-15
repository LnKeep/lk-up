// An operator never sees a raw id (contracts §124.2, track BF): the replica of an operator holds
// no person row but their own (§68.2) and no work order they are not on (§40), so a page that
// printed the id when its name lookup missed showed a 26-letter ULID where the technician reads
// «Maria Lopez» (check run 0.17.0, BUG-2). The request page of an operator's own accepted request
// and the work order they help on name no one they cannot read, and show no id anywhere.

import { testkit } from "@lkup/sync";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { RequestsPage } from "../pages/RequestsPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createRig, type Rig, SITE_1 } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
/** The shape of a record id (a ULID): 26 letters and digits of Crockford's alphabet. */
const ULID = /[0-9A-HJKMNP-TV-Z]{26}/;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/requests" element={<RequestsPage />} />
        <Route path="/requests/:id" element={<RequestDetailPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>,
  );
}

async function pushBySystem(rig: Rig, ops: Array<ReturnType<Rig["stand"]["system"]["op"]>>) {
  await pushAccepted(rig.authority, rig.stand.system, await Promise.all(ops));
  rig.clock.advance(1000);
  await rig.loop.syncNow();
}

interface Plant {
  manager: string;
  requestId: string;
  workOrderId: string;
}

/** Maria Lopez (manager) and Tom Becker (technician): people with a membership at the site. */
async function people(rig: Rig): Promise<{ manager: string; technician: string }> {
  const { system } = rig.stand;
  const manager = system.newId();
  const technician = system.newId();
  await pushBySystem(rig, [
    system.op("person", manager, "create", { name: "Maria Lopez" }),
    system.op("person", technician, "create", { name: "Tom Becker" }),
  ]);
  await pushBySystem(rig, [
    system.op("membership", system.newId(), "create", {
      person_id: manager,
      site_id: SITE_1,
      role: "manager",
    }),
    system.op("membership", system.newId(), "create", {
      person_id: technician,
      site_id: SITE_1,
      role: "technician",
    }),
  ]);
  return { manager, technician };
}

/**
 * Maria Lopez, a request the rig's person reported, accepted by her into a work order assigned to
 * Tom Becker, and her comment on the request.
 */
async function plant(rig: Rig): Promise<Plant> {
  const { system } = rig.stand;
  const { manager, technician } = await people(rig);
  const created = await rig.node.localWrite({
    entity: "request",
    kind: "create",
    payload: {
      site_id: SITE_1,
      title: "Belt squeals",
      status: "new",
      reporter_id: rig.person.actor_id,
    },
  });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  const requestId = created.entity_id;
  const workOrderId = system.newId();
  const at = rig.clock.now();
  await pushBySystem(rig, [
    system.op("work_order", workOrderId, "create", {
      site_id: SITE_1,
      title: "Belt squeals",
      status: "open",
      assignee_id: technician,
      source_request_id: requestId,
    }),
  ]);
  await pushBySystem(rig, [
    system.op("request", requestId, "update", {
      status: "accepted",
      work_order_id: workOrderId,
      triaged_by: manager,
      triaged_at: at,
    }),
    system.op("comment", system.newId(), "append", {
      entity: "request",
      entity_id: requestId,
      body: "We will look at it tonight.",
      by: manager,
      at: at + 1,
    }),
  ]);
  return { manager, requestId, workOrderId };
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  cleanup();
  clearSessionToken();
});

describe("an operator never sees a raw id (contracts §124.2)", { timeout: 60_000 }, () => {
  it("the request page of the operator's own accepted request names no one it cannot read and shows no id", async () => {
    const rig = await createRig(12411, { role: "operator", systemWrites: true });
    const p = await plant(rig);
    renderAt(rig, `/requests/${p.requestId}`);
    await waitFor(
      () =>
        expect(screen.getByTestId("req-history").textContent).toContain("Accepted as a work order"),
      SLOW,
    );
    await waitFor(
      () =>
        expect(screen.getByTestId("req-history").textContent).toContain(
          "We will look at it tonight.",
        ),
      SLOW,
    );
    // the operator's replica holds neither the manager's row nor the work order
    const held = (await rig.db.states()).map((s) => s.entity_id);
    expect(held).not.toContain(p.manager);
    expect(held).not.toContain(p.workOrderId);
    const page = screen.getByTestId("request");
    expect(page.textContent).not.toMatch(ULID);
    expect(page.textContent).toContain("Triaged");
    expect(page.textContent).not.toContain("Maria Lopez");
    // the work order is named by what happened to the request, not by a number the operator cannot read
    expect(screen.getByTestId("req-work-order").textContent).toBe("Created");
  });

  it("control: a technician of the same site reads the same page with the manager's name and the number", async () => {
    const rig = await createRig(12412, { role: "technician", systemWrites: true });
    const p = await plant(rig);
    // the request was reported by the technician's own person here
    renderAt(rig, `/requests/${p.requestId}`);
    await waitFor(
      () =>
        expect(screen.getByTestId("req-history").textContent).toContain("Accepted as a work order"),
      SLOW,
    );
    expect(screen.getByTestId("request").textContent).toContain("Maria Lopez");
    expect(screen.getByTestId("request").textContent).not.toMatch(ULID);
  });

  it("the work order page of an operator who helps on it names no assignee, author or actor it cannot read", async () => {
    const rig = await createRig(12413, { role: "operator", systemWrites: true });
    const { system } = rig.stand;
    const { manager, technician } = await people(rig);
    const woId = system.newId();
    await pushBySystem(rig, [
      system.op("work_order", woId, "create", {
        site_id: SITE_1,
        title: "Replace the belt",
        status: "open",
        assignee_id: technician,
        helper_ids: [rig.person.actor_id],
      }),
    ]);
    const at = rig.clock.now();
    await pushBySystem(rig, [
      system.op("work_order", woId, "update", { status: "in_progress", updated_at: at }),
      system.op("wo_status_transition", system.newId(), "append", {
        work_order_id: woId,
        from_status: "open",
        to_status: "in_progress",
        by: manager,
        at,
      }),
      system.op("comment", system.newId(), "append", {
        entity: "work_order",
        entity_id: woId,
        body: "Belt ordered.",
        by: technician,
        at: at + 1,
      }),
    ]);
    renderAt(rig, `/work-orders/${woId}`);
    await waitFor(() => expect(document.body.textContent).toContain("Belt ordered."), SLOW);
    const held = (await rig.db.states()).map((s) => s.entity_id);
    expect(held).not.toContain(manager);
    expect(held).not.toContain(technician);
    expect(document.body.textContent).not.toMatch(ULID);
    expect(document.body.textContent).not.toContain("Maria Lopez");
    expect(document.body.textContent).not.toContain("Tom Becker");
    // the assignee fact says «Someone», the comment keeps its time
    expect(document.body.textContent).toContain("Someone");
  });
});
