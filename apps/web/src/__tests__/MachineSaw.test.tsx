// Contracts §181.3 in the app: «What the machine saw» — the finding the machine's LineKeeper device
// had behind a stop — under the stop in the Downtime block, under the description of the work order
// made from the stop's request (or the finding's), and as the second line «Machine saw: …» of a
// stop's row in the machine feed. The context is the server's, read online by those who read like a
// technician at the machine's site (`?stops=` for the stops shown, `?work_order=` for an order);
// offline, on a refusal, from an older server and for an operator the page draws nothing and says
// nothing. A scripted `fetch` stands for the server's `GET /api/assets/:id/device`; the stops and
// the work order are in the replica.

import { testkit } from "@lkup/sync";
import { render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { TEST_HOOKS_KEY, TestHooks } from "../sync/test-hooks.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const MIN = 60_000;

type Json = Record<string, unknown>;
type Reply = { status: number; body?: unknown } | "throw";

const server = vi.hoisted(() => ({
  reply: null as unknown,
  calls: [] as string[],
}));
const setReply = (reply: Reply | ((url: URL) => Reply)) => {
  server.reply = reply;
};

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
}

beforeEach(async () => {
  await activateLocale("en");
  server.calls = [];
  setReply({ status: 200, body: { device: null, readiness: null, map: null, stops: {} } });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.10.0",
          schema_v: 1,
          instance_id: "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT",
          epoch: "e",
          fingerprint: "sha256:x",
          mode: "authority",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (/\/api\/assets\/[^/]+\/device(\?|$)/.test(url)) {
      server.calls.push(url);
      const asked = new URL(url, "http://localhost");
      const given = server.reply as Reply | ((u: URL) => Reply);
      const reply = typeof given === "function" ? given(asked) : given;
      if (reply === "throw") throw new TypeError("network down");
      return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(null, { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setOnLine(true);
  clearSessionToken();
});

const ROUTES = (
  <Routes>
    <Route path="/assets/:id" element={<AssetDetailPage />} />
    <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
  </Routes>
);

/** A record created by the stand's system admin (someone else), pulled into the rig. */
async function seed(rig: Rig, entity: string, payload: Json): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

const machineOf = (rig: Rig) =>
  seed(rig, "asset", { site_id: SITE_1, name: "Packer 4", code: "A-0004", kind: "machine" });

/** A stop the device recorded (only the server's own ops may name the source), `minutesAgo` ago. */
async function deviceStop(
  rig: Rig,
  assetId: string,
  minutesAgo: number,
  over: Json = {},
): Promise<{ id: string; startedAt: number }> {
  const startedAt = Date.now() - minutesAgo * MIN;
  const id = await seed(rig, "downtime_event", {
    site_id: SITE_1,
    asset_id: assetId,
    started_at: startedAt,
    reported_by: null,
    source: "device",
    ...over,
  });
  return { id, startedAt };
}

/** One stop's context as the server answers it. */
const context = (over: Json = {}): Json => ({
  kind: "finding_opened",
  at: Date.now() - 8 * MIN,
  code: "expected_transition_missing",
  message: "The clamp never closed after the cycle start.",
  upstream: "Cycle start",
  downstream: "Clamp closed",
  candidates: ["Limit switch", "Cable"],
  check_first: "The limit switch",
  summary: "between Cycle start → Clamp closed, 1.2 s late",
  device: "Packer panel",
  ...over,
});

const answer = (stops: Record<string, Json>): Reply => ({
  status: 200,
  body: { device: null, readiness: null, map: null, stops },
});

async function openAsset(rig: Rig, machine: string, query = "") {
  render(<rig.App path={`/assets/${machine}${query}`}>{ROUTES}</rig.App>);
  await screen.findByTestId("asset", {}, SLOW);
}

const sawIn = (el: HTMLElement) => within(el).queryByTestId("machine-saw");

describe("What the machine saw, under the stop in the Downtime block (contracts §181.3)", {
  timeout: 60_000,
}, () => {
  it("asks for the stops shown and draws the device's finding under each stop that has one: the device and how long after the stop began, the message, both ends, where to look, what to check first, the summary", async () => {
    const rig = await createRig(9101, { role: "technician", systemWrites: true });
    const machine = await machineOf(rig);
    const withContext = await deviceStop(rig, machine, 20, { ended_at: Date.now() - 12 * MIN });
    const without = await deviceStop(rig, machine, 60, { ended_at: Date.now() - 50 * MIN });
    setReply(
      answer({
        [withContext.id]: context({ at: withContext.startedAt + 2 * MIN }),
      }),
    );
    await openAsset(rig, machine);
    const lines = await screen.findAllByTestId("machine-saw", {}, SLOW);
    expect(lines).toHaveLength(1);
    const saw = lines[0] as HTMLElement;
    // it sits in the stop's own line of the Downtime list
    const item = saw.closest("li") as HTMLElement;
    expect(item.closest("[data-testid='downtime-last']")).not.toBeNull();
    expect(within(saw).getByText("What the machine saw")).toBeTruthy();
    expect(within(saw).getByTestId("machine-saw-from").textContent).toBe(
      "LineKeeper device Packer panel · 2 min after the stop began",
    );
    expect(within(saw).getByTestId("machine-saw-message").textContent).toBe(
      "The clamp never closed after the cycle start.",
    );
    expect(within(saw).getByTestId("machine-saw-between").textContent).toBe(
      "Between: Cycle start → Clamp closed",
    );
    expect(within(saw).getByTestId("machine-saw-look").textContent).toBe(
      "Look at: Limit switch; Cable",
    );
    expect(within(saw).getByTestId("machine-saw-check").textContent).toBe(
      "Check first: The limit switch",
    );
    expect(within(saw).getByTestId("machine-saw-summary").textContent).toBe(
      "between Cycle start → Clamp closed, 1.2 s late",
    );
    // the other stop has none
    const other = [...document.querySelectorAll(".downtime__item")].filter((li) => li !== item);
    expect(other.length).toBeGreaterThan(0);
    for (const li of other) expect(sawIn(li as HTMLElement)).toBeNull();
    // one ask, for exactly the stops shown
    const asked = new URL(server.calls[0] ?? "", "http://localhost");
    expect(asked.pathname).toBe(`/api/assets/${machine}/device`);
    expect((asked.searchParams.get("stops") ?? "").split(",").sort()).toEqual(
      [withContext.id, without.id].sort(),
    );
    expect(asked.searchParams.get("work_order")).toBeNull();
  });

  it("a context written by the stop's own event says «at the stop»; a finding a few seconds in too; a part missing is a line missing", async () => {
    const rig = await createRig(9102, { role: "manager", systemWrites: true });
    const machine = await machineOf(rig);
    const stop = await deviceStop(rig, machine, 5);
    setReply(
      answer({
        [stop.id]: context({
          kind: "run_state",
          at: stop.startedAt,
          upstream: undefined,
          check_first: undefined,
          summary: undefined,
          candidates: [],
        }),
      }),
    );
    await openAsset(rig, machine);
    const saw = await screen.findByTestId("machine-saw", {}, SLOW);
    expect(within(saw).getByTestId("machine-saw-from").textContent).toBe(
      "LineKeeper device Packer panel · at the stop",
    );
    // one end alone is no boundary; no candidates, no check first, no summary: no such line
    expect(within(saw).queryByTestId("machine-saw-between")).toBeNull();
    expect(within(saw).queryByTestId("machine-saw-look")).toBeNull();
    expect(within(saw).queryByTestId("machine-saw-check")).toBeNull();
    expect(within(saw).queryByTestId("machine-saw-summary")).toBeNull();
    expect(within(saw).getByTestId("machine-saw-message")).toBeTruthy();
  });

  it("a finding that opened less than a minute after the stop began says «at the stop» too", async () => {
    const rig = await createRig(9103, { role: "technician", systemWrites: true });
    const machine = await machineOf(rig);
    const stop = await deviceStop(rig, machine, 5);
    setReply(answer({ [stop.id]: context({ at: stop.startedAt + 20_000 }) }));
    await openAsset(rig, machine);
    const saw = await screen.findByTestId("machine-saw", {}, SLOW);
    expect(within(saw).getByTestId("machine-saw-from").textContent).toBe(
      "LineKeeper device Packer panel · at the stop",
    );
  });

  it("is read by a manager, a technician and a viewer; an operator asks nothing and sees nothing", async () => {
    for (const [seedNo, role] of [
      [9104, "viewer"],
      [9105, "manager"],
    ] as const) {
      const rig = await createRig(seedNo, { role, systemWrites: true });
      const machine = await machineOf(rig);
      const stop = await deviceStop(rig, machine, 5);
      setReply(answer({ [stop.id]: context({ at: stop.startedAt + MIN }) }));
      await openAsset(rig, machine);
      expect(await screen.findByTestId("machine-saw", {}, SLOW)).toBeTruthy();
      document.body.innerHTML = "";
      server.calls = [];
    }
    const rig = await createRig(9106, { role: "operator", systemWrites: true });
    const machine = await machineOf(rig);
    const stop = await deviceStop(rig, machine, 5);
    setReply(answer({ [stop.id]: context() }));
    await openAsset(rig, machine);
    await waitFor(() => expect(screen.queryByTestId("machine-saw")).toBeNull());
    expect(server.calls).toHaveLength(0);
  });

  async function none(seedNo: number) {
    const rig = await createRig(seedNo, { role: "technician", systemWrites: true });
    const machine = await machineOf(rig);
    await deviceStop(rig, machine, 5);
    return { rig, machine };
  }

  it("nothing offline (and no request), nothing on a refusal or a network error, nothing from an older server (no stops in the answer), no alert", async () => {
    setOnLine(false);
    const a = await none(9107);
    setReply(answer({}));
    await openAsset(a.rig, a.machine);
    await screen.findByTestId("downtime-last", {}, SLOW);
    expect(screen.queryByTestId("machine-saw")).toBeNull();
    expect(server.calls).toHaveLength(0);
    document.body.innerHTML = "";
    setOnLine(true);
    let seedNo = 9108;
    for (const reply of [
      { status: 403, body: { error: "forbidden" } },
      { status: 404, body: { error: "not_found" } },
      { status: 426, body: { error: "upgrade_required" } },
      { status: 500 },
      "throw",
      // an older server answers the plain route and knows no such key
      { status: 200, body: { device: null, readiness: null, map: null } },
      { status: 200, body: "not an answer" },
      { status: 200, body: { stops: { nope: { message: "x" } } } },
    ] as Reply[]) {
      server.calls = [];
      const b = await none(seedNo++);
      setReply(reply);
      await openAsset(b.rig, b.machine);
      await screen.findByTestId("downtime-last", {}, SLOW);
      await waitFor(() => expect(server.calls.length).toBeGreaterThan(0));
      expect(screen.queryByTestId("machine-saw")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      document.body.innerHTML = "";
    }
  });

  it("without a stop nothing is asked", async () => {
    const rig = await createRig(9120, { role: "technician", systemWrites: true });
    const machine = await machineOf(rig);
    setReply(answer({}));
    await openAsset(rig, machine);
    await screen.findByTestId("downtime", {}, SLOW);
    // the page's own read of the plain route may go out; what the machine saw is not asked
    expect(server.calls.filter((u) => u.includes("?"))).toEqual([]);
  });

  it("speaks the reader's language; the device's own words stay", async () => {
    await activateLocale("es");
    const rig = await createRig(9121, { role: "technician", systemWrites: true });
    const machine = await machineOf(rig);
    const stop = await deviceStop(rig, machine, 20);
    setReply(answer({ [stop.id]: context({ at: stop.startedAt + 2 * MIN }) }));
    await openAsset(rig, machine);
    const saw = await screen.findByTestId("machine-saw", {}, SLOW);
    expect(within(saw).getByText("Lo que vio la máquina")).toBeTruthy();
    expect(within(saw).getByTestId("machine-saw-from").textContent).toBe(
      "Dispositivo LineKeeper Packer panel · 2 min después de que empezó la parada",
    );
    expect(within(saw).getByTestId("machine-saw-between").textContent).toBe(
      "Entre: Cycle start → Clamp closed",
    );
    expect(within(saw).getByTestId("machine-saw-look").textContent).toBe(
      "Revise: Limit switch; Cable",
    );
    expect(within(saw).getByTestId("machine-saw-check").textContent).toBe(
      "Compruebe primero: The limit switch",
    );
    expect(within(saw).getByTestId("machine-saw-message").textContent).toBe(
      "The clamp never closed after the cycle start.",
    );
  });
});

describe("What the machine saw, on the work order made from the stop (contracts §181.3)", {
  timeout: 60_000,
}, () => {
  async function openOrder(rig: Rig, id: string) {
    render(<rig.App path={`/work-orders/${id}`}>{ROUTES}</rig.App>);
    await screen.findByTestId("work-order", {}, SLOW);
  }

  it("asks the server for the order's stops and draws them under the description, newest first, each dated against its stop", async () => {
    const rig = await createRig(9131, { role: "technician", systemWrites: true });
    const machine = await machineOf(rig);
    const older = await deviceStop(rig, machine, 90, { ended_at: Date.now() - 80 * MIN });
    const newer = await deviceStop(rig, machine, 30, { ended_at: Date.now() - 20 * MIN });
    const order = await seedWorkOrder(rig, {
      title: "Clamp",
      description: "Replace the limit switch.",
      asset_id: machine,
    });
    setReply(
      answer({
        [older.id]: context({ at: older.startedAt + 3 * MIN, message: "Older finding." }),
        [newer.id]: context({
          kind: "help_request",
          at: newer.startedAt + 5 * MIN,
          message: "Newer finding.",
        }),
      }),
    );
    await openOrder(rig, order);
    const list = await screen.findByTestId("wo-machine-saw", {}, SLOW);
    const sections = within(list).getAllByTestId("machine-saw");
    expect(sections.map((s) => within(s).getByTestId("machine-saw-message").textContent)).toEqual([
      "Newer finding.",
      "Older finding.",
    ]);
    expect(within(sections[0] as HTMLElement).getByTestId("machine-saw-from").textContent).toBe(
      "LineKeeper device Packer panel · 5 min after the stop began",
    );
    expect(within(sections[1] as HTMLElement).getByTestId("machine-saw-from").textContent).toBe(
      "LineKeeper device Packer panel · 3 min after the stop began",
    );
    // under the description, inside its section
    const description = screen.getByText("Replace the limit switch.");
    const section = description.closest("section") as HTMLElement;
    expect(section.contains(list)).toBe(true);
    expect(
      description.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // the ask names the order and the machine, and no stop
    const asked = new URL(server.calls[0] ?? "", "http://localhost");
    expect(asked.pathname).toBe(`/api/assets/${machine}/device`);
    expect(asked.searchParams.get("work_order")).toBe(order);
    expect(asked.searchParams.get("stops")).toBeNull();
  });

  it("a context whose stop is not in the replica still shows, with the device alone; an order with none draws nothing", async () => {
    const rig = await createRig(9132, { role: "manager", systemWrites: true });
    const machine = await machineOf(rig);
    const order = await seedWorkOrder(rig, { title: "Clamp", asset_id: machine });
    setReply(answer({ "01K0000000000000000000000A": context({ message: "From afar." }) }));
    await openOrder(rig, order);
    const saw = await screen.findByTestId("machine-saw", {}, SLOW);
    expect(within(saw).getByTestId("machine-saw-from").textContent).toBe(
      "LineKeeper device Packer panel",
    );
    expect(within(saw).getByTestId("machine-saw-message").textContent).toBe("From afar.");
    document.body.innerHTML = "";
    const rig2 = await createRig(9133, { role: "manager", systemWrites: true });
    const machine2 = await machineOf(rig2);
    const order2 = await seedWorkOrder(rig2, { title: "Clamp", asset_id: machine2 });
    server.calls = [];
    setReply(answer({}));
    await openOrder(rig2, order2);
    await waitFor(() => expect(server.calls.length).toBe(1));
    expect(screen.queryByTestId("wo-machine-saw")).toBeNull();
  });

  it("an order made a moment ago: while this phone still has changes to push the page asks again, and once more when the last is confirmed, so the block shows without a reload", async () => {
    localStorage.setItem(TEST_HOOKS_KEY, "1");
    try {
      const rig = await createRig(9138, { role: "manager", systemWrites: true });
      const machine = await machineOf(rig);
      const stop = await deviceStop(rig, machine, 30);
      const order = await seedWorkOrder(rig, { title: "Clamp", asset_id: machine });
      // the server finds the order's stops from its own copy: it knows this one after the push
      const pushed = () => rig.authority.store.get("work_order", order)?.fields.priority === "high";
      setReply(() =>
        pushed() ? answer({ [stop.id]: context({ message: "Pushed first." }) }) : answer({}),
      );
      rig.flags.offline = true;
      render(
        <rig.App path={`/work-orders/${order}`}>
          <TestHooks />
          {ROUTES}
        </rig.App>,
      );
      await screen.findByTestId("work-order", {}, SLOW);
      await waitFor(() => expect(window.__lkup?.ready).toBe(true));
      await window.__lkup?.write({
        entity: "work_order",
        entity_id: order,
        kind: "update",
        payload: { priority: "high" },
      });
      await waitFor(() => expect(window.__lkup?.node?.pendingOps()).toHaveLength(1));
      // nothing is drawn while the server does not have the change
      await waitFor(() => expect(server.calls.length).toBeGreaterThanOrEqual(2));
      expect(screen.queryByTestId("wo-machine-saw")).toBeNull();
      // the push lands: the page asks again by itself and draws what the machine saw
      rig.flags.offline = false;
      rig.clock.advance(1000);
      globalThis.dispatchEvent(new Event("online"));
      const list = await screen.findByTestId("wo-machine-saw", {}, SLOW);
      expect(within(list).getByTestId("machine-saw-message").textContent).toBe("Pushed first.");
    } finally {
      localStorage.removeItem(TEST_HOOKS_KEY);
      delete window.__lkup;
    }
  });

  it("nothing for an operator (no ask), offline, on a refusal; a work order without a machine asks nothing", async () => {
    const op = await createRig(9134, { role: "operator", systemWrites: true });
    const machine = await machineOf(op);
    const order = await seedWorkOrder(op, {
      title: "Clamp",
      asset_id: machine,
      assignee_id: op.person.actor_id,
    });
    setReply(answer({ "01K0000000000000000000000A": context() }));
    await openOrder(op, order);
    expect(screen.queryByTestId("wo-machine-saw")).toBeNull();
    expect(server.calls).toHaveLength(0);
    document.body.innerHTML = "";

    const rig = await createRig(9135, { role: "technician", systemWrites: true });
    const machine2 = await machineOf(rig);
    const order2 = await seedWorkOrder(rig, { title: "Clamp", asset_id: machine2 });
    setReply({ status: 403, body: { error: "forbidden" } });
    await openOrder(rig, order2);
    await waitFor(() => expect(server.calls.length).toBe(1));
    expect(screen.queryByTestId("wo-machine-saw")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    document.body.innerHTML = "";

    setOnLine(false);
    const rig3 = await createRig(9136, { role: "technician", systemWrites: true });
    const machine3 = await machineOf(rig3);
    const order3 = await seedWorkOrder(rig3, { title: "Clamp", asset_id: machine3 });
    server.calls = [];
    setReply(answer({ "01K0000000000000000000000A": context() }));
    await openOrder(rig3, order3);
    expect(screen.queryByTestId("wo-machine-saw")).toBeNull();
    expect(server.calls).toHaveLength(0);
    setOnLine(true);
    document.body.innerHTML = "";

    const rig4 = await createRig(9137, { role: "technician", systemWrites: true });
    const bare = await seedWorkOrder(rig4, { title: "No machine" });
    server.calls = [];
    await openOrder(rig4, bare);
    expect(server.calls).toHaveLength(0);
  });
});

describe("«Machine saw: …» in the machine feed (contracts §181.3)", { timeout: 60_000 }, () => {
  it("is a second line on the machine's own stop rows, cut to 120 characters; a stop without one, and a part's stop, have none", async () => {
    const rig = await createRig(9141, { role: "technician", systemWrites: true });
    const machine = await machineOf(rig);
    const gearbox = await seed(rig, "asset", {
      site_id: SITE_1,
      name: "Gearbox",
      kind: "sub_assembly",
      parent_id: machine,
    });
    const long = `${"The clamp never closed. ".repeat(8)}End.`;
    const withContext = await deviceStop(rig, machine, 30, { ended_at: Date.now() - 25 * MIN });
    const plain = await deviceStop(rig, machine, 60, { ended_at: Date.now() - 55 * MIN });
    const part = await deviceStop(rig, gearbox, 90, { ended_at: Date.now() - 85 * MIN });
    setReply(
      answer({
        [withContext.id]: context({ message: long }),
        // the server would not answer for a part's stop; a stray answer must not draw
        [part.id]: context({ message: "Stray." }),
      }),
    );
    await openAsset(rig, machine, "?from=scan");
    const feed = await screen.findByTestId("landing-feed", {}, SLOW);
    const rows = within(feed).getAllByTestId("feed-row");
    const rowOf = (id: string) => rows.find((r) => r.getAttribute("data-id") === id) as HTMLElement;
    const line = await within(rowOf(withContext.id)).findByTestId("feed-stop-saw", {}, SLOW);
    expect(line.textContent?.startsWith("Machine saw: The clamp never closed.")).toBe(true);
    // 120 characters of the message and an ellipsis
    const said = (line.textContent ?? "").slice("Machine saw: ".length);
    expect([...said]).toHaveLength(120);
    expect(said.endsWith("…")).toBe(true);
    expect(within(rowOf(plain.id)).queryByTestId("feed-stop-saw")).toBeNull();
    expect(within(rowOf(part.id)).queryByTestId("feed-stop-saw")).toBeNull();
    // the ask names the machine's own stop rows only
    const asked = server.calls
      .map((u) => new URL(u, "http://localhost").searchParams.get("stops") ?? "")
      .flatMap((s) => s.split(","));
    expect(asked).toContain(withContext.id);
    expect(asked).toContain(plain.id);
    expect(asked).not.toContain(part.id);
  });

  it("a short message is printed whole, in Spanish with the label", async () => {
    await activateLocale("es");
    const rig = await createRig(9142, { role: "manager", systemWrites: true });
    const machine = await machineOf(rig);
    const stop = await deviceStop(rig, machine, 30);
    setReply(answer({ [stop.id]: context({ message: "Nada se mueve." }) }));
    await openAsset(rig, machine, "?from=scan");
    const line = await screen.findByTestId("feed-stop-saw", {}, SLOW);
    expect(line.textContent).toBe("La máquina vio: Nada se mueve.");
  });

  it("the operator's landing has no stop rows and asks nothing", async () => {
    const rig = await createRig(9143, { role: "operator", systemWrites: true });
    const machine = await machineOf(rig);
    const stop = await deviceStop(rig, machine, 30);
    setReply(answer({ [stop.id]: context() }));
    await openAsset(rig, machine, "?from=scan");
    expect(screen.queryByTestId("feed-stop-saw")).toBeNull();
    expect(server.calls).toHaveLength(0);
  });
});
