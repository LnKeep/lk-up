// Failure codes and reliability in the app (contracts §55), against the in-process authority on
// the real matrix: Settings → Failure codes (the starter set in one batch, a second load offline
// converges, add, a taken code refused, deactivate), the Done sheet with the three codes in the
// Done update and a required code, the RCA section, the asset card's Reliability with the check's
// states (equal, different with its reasons, offline) and the managers' Time differences.

import {
  STARTER_CODE_TIME,
  STARTER_FAILURE_CODES,
  starterCodeKey,
  WO_CODE_FIELDS,
} from "@lkup/schema";
import { derivedUlid, testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { starterWrites } from "../lib/failure-codes.tsx";
import {
  ReliabilityApi,
  ReliabilityApiContext,
  type ServerReliability,
} from "../lib/reliability.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { FailureCodesPage } from "../pages/settings/FailureCodesPage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { createAdminRig, type FakeCall, type FakeReply, fakeFetch } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const H = 3_600_000;

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
  Object.defineProperty(globalThis.navigator, "onLine", { value: true, configurable: true });
});

async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
  kind: "create" | "update" = "create",
  id?: string,
): Promise<string> {
  const { system } = rig.stand;
  const entityId = id ?? system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, entityId, kind, payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return entityId;
}

async function starterId(kind: "problem" | "cause" | "action", code: string): Promise<string> {
  return derivedUlid(STARTER_CODE_TIME, starterCodeKey(kind, code));
}

/** The three codes the Done sheet test picks, created by the stand's admin with starter ids. */
async function seedCodes(rig: Rig): Promise<{ brd: string; wea: string; rep: string }> {
  const out = {
    brd: await starterId("problem", "BRD"),
    wea: await starterId("cause", "WEA"),
    rep: await starterId("action", "REP"),
  };
  for (const [id, kind, code, name] of [
    [out.brd, "problem", "BRD", "Breakdown"],
    [out.wea, "cause", "WEA", "Wear"],
    [out.rep, "action", "REP", "Replace"],
  ] as const) {
    await seedBySystem(rig, "failure_code", { kind, code, name, active: true }, "create", id);
  }
  return out;
}

function renderAt(rig: Rig, path: string, api?: ReliabilityApi) {
  const routes = (
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
      </Routes>
    </rig.App>
  );
  return render(
    api ? (
      <ReliabilityApiContext.Provider value={api}>{routes}</ReliabilityApiContext.Provider>
    ) : (
      routes
    ),
  );
}

describe("Settings → Failure codes (contracts §55)", { timeout: 60_000 }, () => {
  it("loads the starter set in one batch; a second load converges; add, a taken code, deactivate", async () => {
    const rig = await createAdminRig(5500, { role: "manager", sites: [SITE_1] });
    render(
      <rig.App
        path="/settings/failure-codes"
        routes={<Route path="/settings/failure-codes" element={<FailureCodesPage />} />}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Load the starter set" }, SLOW));
    await waitFor(
      () => expect([...rig.authority.store.scan("failure_code")]).toHaveLength(31),
      SLOW,
    );
    // The derived ids: the same on every device.
    const brd = await starterId("problem", "BRD");
    expect(rig.authority.store.get("failure_code", brd)?.fields).toMatchObject({
      kind: "problem",
      code: "BRD",
      name: "Breakdown",
    });
    await waitFor(
      () => expect(screen.queryByRole("button", { name: "Load the starter set" })).toBeNull(),
      SLOW,
    );
    // Another manager's device loaded it offline too: its creates are refused, nothing doubles.
    for (const w of await starterWrites()) await rig.node.localWrite(w);
    await rig.loop.syncNow();
    expect([...rig.authority.store.scan("failure_code")]).toHaveLength(31);
    expect(rig.node.attention().map((a) => a.reason)).toEqual(
      STARTER_FAILURE_CODES.map(() => "already_exists"),
    );

    // The problem tab lists eleven, translated; a new code; a taken one (any case) is refused.
    const panel = screen.getByTestId("failure-codes-problem");
    expect(within(panel).getByText("Abnormal noise")).toBeTruthy();
    const form = within(panel).getByRole("form", { name: "New code" });
    fireEvent.change(within(form).getByLabelText("Code"), { target: { value: "brd" } });
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Broken" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "There is already a code like this.",
    );
    fireEvent.change(within(form).getByLabelText("Code"), { target: { value: "brg" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add" }));
    await waitFor(
      () => expect([...rig.authority.store.scan("failure_code")]).toHaveLength(32),
      SLOW,
    );
    const added = [...rig.authority.store.scan("failure_code")].find(
      (c) => c.fields.code === "BRG",
    );
    expect(added?.fields).toMatchObject({ kind: "problem", name: "Broken", active: true });

    // Deactivate: still listed, marked, no longer offered.
    const row = (await within(panel).findByText("Broken", {}, SLOW)).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Deactivate" }));
    await waitFor(
      () =>
        expect(rig.authority.store.get("failure_code", added?.entity_id ?? "")?.fields.active).toBe(
          false,
        ),
      SLOW,
    );
    expect(await within(row).findByText("inactive", {}, SLOW)).toBeTruthy();
  });

  it("a plant that loaded the thirty gets No fault found with one press of Add the missing starter codes (contracts §144)", async () => {
    const rig = await createAdminRig(5502, { role: "manager", sites: [SITE_1] });
    // the set of before §144: every starter code but NFF
    const older = STARTER_FAILURE_CODES.filter((c) => c.code !== "NFF");
    expect(older).toHaveLength(30);
    for (const w of await starterWrites(older)) await rig.node.localWrite(w);
    await rig.loop.syncNow();
    expect([...rig.authority.store.scan("failure_code")]).toHaveLength(30);
    render(
      <rig.App
        path="/settings/failure-codes"
        routes={<Route path="/settings/failure-codes" element={<FailureCodesPage />} />}
      />,
    );
    const add = await screen.findByRole("button", { name: "Add the missing starter code" }, SLOW);
    expect(screen.queryByRole("button", { name: "Load the starter set" })).toBeNull();
    fireEvent.click(add);
    await waitFor(
      () => expect([...rig.authority.store.scan("failure_code")]).toHaveLength(31),
      SLOW,
    );
    const nff = await starterId("problem", "NFF");
    expect(rig.authority.store.get("failure_code", nff)?.fields).toMatchObject({
      kind: "problem",
      code: "NFF",
      name: "No fault found",
      active: true,
    });
    await waitFor(
      () => expect(screen.queryByRole("button", { name: /starter code/ })).toBeNull(),
      SLOW,
    );
    expect(rig.node.attention()).toEqual([]);
  });

  it("only the missing starter codes are written; a removed one counts as present (contracts §144)", async () => {
    const rig = await createAdminRig(5503, { role: "manager", sites: [SITE_1] });
    // the plant's own code, one starter code of its own and a removed one: 29 are missing
    const own = starterWrites(STARTER_FAILURE_CODES.filter((c) => c.code === "BRD"));
    for (const w of await own) await rig.node.localWrite(w);
    const removedId = await starterId("problem", "NOI");
    await rig.node.localWrite({
      entity: "failure_code",
      entity_id: removedId,
      kind: "create",
      payload: { kind: "problem", code: "NOI", name: "Abnormal noise", active: true },
    });
    await rig.node.localWrite({
      entity: "failure_code",
      entity_id: removedId,
      kind: "delete",
      payload: {},
    });
    await rig.loop.syncNow();
    render(
      <rig.App
        path="/settings/failure-codes"
        routes={<Route path="/settings/failure-codes" element={<FailureCodesPage />} />}
      />,
    );
    const add = await screen.findByRole(
      "button",
      { name: "Add the 29 missing starter codes" },
      SLOW,
    );
    fireEvent.click(add);
    await waitFor(
      () => expect([...rig.authority.store.scan("failure_code")]).toHaveLength(31),
      SLOW,
    );
    expect(rig.node.attention()).toEqual([]);
  });

  it("technicians are turned away", async () => {
    const rig = await createAdminRig(5501, { role: "technician", sites: [SITE_1] });
    render(
      <rig.App
        path="/settings/failure-codes"
        routes={<Route path="/settings/failure-codes" element={<FailureCodesPage />} />}
      />,
    );
    expect(await screen.findByText("Managers and admins only", {}, SLOW)).toBeTruthy();
  });
});

describe("codes on the work order (contracts §55)", { timeout: 60_000 }, () => {
  it("the Done sheet waits for a required problem code; the codes ride in the Done update", async () => {
    const rig = await createRig(5510, "technician");
    const codes = await seedCodes(rig);
    const orgId = [...rig.authority.store.scan("org")][0]?.entity_id ?? "";
    await seedBySystem(
      rig,
      "org",
      { settings: { required_close_fields: ["problem_code_id"] } },
      "update",
      orgId,
    );
    const wo = await seedWorkOrder(rig, { title: "Pump", status: "in_progress" });
    renderAt(rig, `/work-orders/${wo}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Pump" }, SLOW)).toBeTruthy();
    const bar = screen.getByRole("group", { name: "Status actions" });
    fireEvent.click(within(bar).getByRole("button", { name: "Done" }));
    const sheet = within(bar).getByTestId("wo-done");
    expect(within(sheet).getByTestId("wo-done-missing").textContent).toBe(
      "Required to finish: Problem code",
    );
    const confirm = within(sheet).getByRole("button", {
      name: "Confirm done",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    const problem = within(sheet).getByLabelText("Problem code") as HTMLSelectElement;
    expect(problem.getAttribute("aria-required")).toBe("true");
    expect([...problem.options].map((o) => o.textContent)).toEqual(["No code", "BRD · Breakdown"]);
    fireEvent.change(problem, { target: { value: codes.brd } });
    fireEvent.change(within(sheet).getByLabelText(/^Cause code/), { target: { value: codes.wea } });
    fireEvent.change(within(sheet).getByLabelText(/^Action code/), {
      target: { value: codes.rep },
    });
    expect(within(sheet).queryByTestId("wo-done-missing")).toBeNull();
    fireEvent.click(confirm);
    await waitFor(
      () => expect(rig.authority.store.get("work_order", wo)?.fields.status).toBe("done"),
      SLOW,
    );
    expect(rig.authority.store.get("work_order", wo)?.fields).toMatchObject({
      problem_code_id: codes.brd,
      cause_code_id: codes.wea,
      action_code_id: codes.rep,
    });
    // One update carries the status and the codes.
    const update = rig.authority.log
      .map((e) => e.op)
      .filter((o) => o.entity === "work_order" && o.kind === "update" && o.entity_id === wo)
      .at(-1);
    expect(update?.payload).toMatchObject({
      status: "done",
      ...{ [WO_CODE_FIELDS.problem]: codes.brd },
    });
    // The page shows them.
    expect((await screen.findByTestId("wo-problem_code_id", {}, SLOW)).textContent).toBe(
      "BRD · Breakdown",
    );
    expect(screen.getByTestId("wo-cause_code_id").textContent).toBe("WEA · Wear");
  });

  it("the RCA section on a corrective work order: five whys and the root cause in one update", async () => {
    const rig = await createRig(5511, "technician");
    const wo = await seedWorkOrder(rig, {
      title: "Belt",
      type: "corrective",
      status: "in_progress",
    });
    renderAt(rig, `/work-orders/${wo}`);
    const section = await screen.findByTestId("wo-rca", {}, SLOW);
    fireEvent.click(within(section).getByRole("button", { name: "Ask why" }));
    fireEvent.change(within(section).getByLabelText("Why? 1"), {
      target: { value: "The belt slipped" },
    });
    fireEvent.click(within(section).getByRole("button", { name: "Ask why again" }));
    fireEvent.change(within(section).getByLabelText("Why? 2"), {
      target: { value: "The tension was low" },
    });
    fireEvent.change(within(section).getByLabelText("Root cause"), {
      target: { value: "No tension check in the PM" },
    });
    fireEvent.click(within(section).getByRole("button", { name: "Save" }));
    await waitFor(
      () =>
        expect(rig.authority.store.get("work_order", wo)?.fields.rca).toEqual({
          whys: ["The belt slipped", "The tension was low"],
          root_cause: "No tension check in the PM",
        }),
      SLOW,
    );
    expect((await within(section).findByTestId("rca-root", {}, SLOW)).textContent).toContain(
      "No tension check in the PM",
    );
  });

  it("operators get no RCA section", async () => {
    const rig = await createRig(5512, "operator");
    const wo = await seedWorkOrder(rig, {
      title: "Belt",
      type: "corrective",
      assignee_id: rig.person.actor_id,
    });
    renderAt(rig, `/work-orders/${wo}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Belt" }, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("wo-rca")).toBeNull();
  });
});

describe("the asset card's Reliability and the check (contracts §55)", { timeout: 60_000 }, () => {
  async function plant(rig: Rig): Promise<{ asset: string; ended: string; open: string }> {
    const asset = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Filler",
      code: "A-0001",
    });
    const now = Date.now();
    const ended = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: now - 5 * H,
      ended_at: now - 3 * H,
      reason: "breakdown",
    });
    const open = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: asset,
      started_at: now - H,
      reason: "breakdown",
    });
    return { asset, ended, open };
  }

  function server(fields: Partial<ServerReliability> = {}): ServerReliability {
    return {
      computed_at: Date.now(),
      figures: {
        failures: 2,
        ended: 1,
        downtime_ms: 3 * H,
        mttr_ms: 2 * H,
        mtbf_ms: 1000 * H,
        availability: 0.99,
      },
      assets: [],
      asset_count: 1,
      top_problem_codes: [],
      unspecified: { stops: 0, downtime_ms: 0 },
      time_conflicts: [],
      open_stops: [],
      ...fields,
    };
  }

  function api(handler: (call: FakeCall) => FakeReply): { api: ReliabilityApi; calls: FakeCall[] } {
    const fake = fakeFetch(handler);
    return { api: new ReliabilityApi({ fetch: fake.fetch }), calls: fake.calls };
  }

  it("shows the device's figures and “Checked with the server” when the server agrees", async () => {
    const rig = await createRig(5520, "technician");
    const { asset } = await plant(rig);
    const fake = api((c) =>
      c.path.startsWith("/api/reliability?") ? { status: 200, body: server() } : undefined,
    );
    renderAt(rig, `/assets/${asset}`, fake.api);
    const block = await screen.findByTestId("asset-reliability", {}, SLOW);
    expect(within(block).getByTestId("reliability-failures").textContent).toBe("2");
    expect(within(block).getByTestId("reliability-mttr").textContent).toBe("2 h");
    const check = await within(block).findByTestId("reliability-check", {}, SLOW);
    await waitFor(() => expect(check.getAttribute("data-state")).toBe("equal"), SLOW);
    expect(check.textContent).toMatch(/^Checked with the server · /);
    expect(fake.calls[0]?.path).toContain(`asset_id=${asset}`);
    expect(within(block).queryByTestId("time-differences")).toBeNull();
  });

  it("names the stops without a reason under the figures and counts them as no failure (contracts §144)", async () => {
    const rig = await createRig(5522, "technician");
    const { asset } = await plant(rig);
    const now = Date.now();
    for (const [from, to] of [
      [now - 9 * H, now - 8 * H],
      [now - 7 * H, now - 6 * H + 30 * 60_000],
    ] as const) {
      await seedBySystem(rig, "downtime_event", {
        site_id: SITE_1,
        asset_id: asset,
        started_at: from,
        ended_at: to,
        reason: "unspecified",
      });
    }
    const fake = api((c) =>
      c.path.startsWith("/api/reliability?")
        ? { status: 200, body: server({ unspecified: { stops: 2, downtime_ms: 2.5 * H } }) }
        : undefined,
    );
    renderAt(rig, `/assets/${asset}`, fake.api);
    const block = await screen.findByTestId("asset-reliability", {}, SLOW);
    // the two breakdowns are the only failures
    expect(within(block).getByTestId("reliability-failures").textContent).toBe("2");
    expect(
      (await within(block).findByTestId("reliability-unspecified", {}, SLOW)).textContent,
    ).toBe("2 stops without a reason (2.5 h) are not counted");
    // the server names them too, so the check still agrees
    const check = within(block).getByTestId("reliability-check");
    await waitFor(() => expect(check.getAttribute("data-state")).toBe("equal"), SLOW);
  });

  it("has no line about reasons when every stop has one", async () => {
    const rig = await createRig(5523, "technician");
    const { asset } = await plant(rig);
    renderAt(rig, `/assets/${asset}`, api(() => undefined).api);
    const block = await screen.findByTestId("asset-reliability", {}, SLOW);
    expect(within(block).getByTestId("reliability-failures").textContent).toBe("2");
    expect(within(block).queryByTestId("reliability-unspecified")).toBeNull();
  });

  it("says the server counts differently, with its reasons; managers choose a stop's time", async () => {
    const rig = await createRig(5521, "manager");
    const { asset, ended, open } = await plant(rig);
    const conflict = {
      event_id: ended,
      asset_id: asset,
      field: "ended_at" as const,
      device_at: Date.now() - 3 * H,
      server_at: Date.now() - 2 * H,
    };
    let resolved = false;
    const fake = api((c) => {
      if (c.method === "POST") {
        resolved = true;
        return { status: 200, body: { ok: true } };
      }
      return {
        status: 200,
        body: resolved
          ? server()
          : server({
              figures: { ...server().figures, ended: 0, downtime_ms: 6 * H },
              open_stops: [{ event_id: ended, asset_id: asset, started_at: 0 }],
              time_conflicts: [conflict],
            }),
      };
    });
    renderAt(rig, `/assets/${asset}`, fake.api);
    const block = await screen.findByTestId("asset-reliability", {}, SLOW);
    await waitFor(
      () =>
        expect(within(block).getByTestId("reliability-check").getAttribute("data-state")).toBe(
          "different",
        ),
      SLOW,
    );
    expect(within(block).getByText("The server counts differently")).toBeTruthy();
    const reasons = within(block).getByTestId("reliability-reasons");
    expect(reasons.querySelector('[data-reason="open"]')?.textContent).toMatch(
      /^The server counted an open stop to /,
    );
    expect(reasons.querySelector('[data-reason="times"]')?.textContent).toBe(
      "1 stop has different times",
    );
    expect(within(block).getByTestId("reliability-compare").textContent).toContain("Server");
    const diff = within(block).getByTestId("time-difference");
    expect(diff.textContent).toContain("A-0001 · Filler · Running again at");
    fireEvent.click(within(diff).getByRole("button", { name: "Use server time" }));
    await waitFor(
      () =>
        expect(fake.calls.find((c) => c.method === "POST")).toMatchObject({
          path: `/api/reliability/stops/${ended}/resolve`,
          body: { field: "ended_at", use: "server" },
        }),
      SLOW,
    );
    await waitFor(
      () =>
        expect(within(block).getByTestId("reliability-check").getAttribute("data-state")).toBe(
          "equal",
        ),
      SLOW,
    );
    expect(open).toBeTruthy();
  });

  it("says “Not checked with the server (offline)” offline, and asks nothing", async () => {
    const rig = await createRig(5522, "technician");
    const { asset } = await plant(rig);
    Object.defineProperty(globalThis.navigator, "onLine", { value: false, configurable: true });
    const fake = api(() => ({ status: 200, body: server() }));
    renderAt(rig, `/assets/${asset}`, fake.api);
    const block = await screen.findByTestId("asset-reliability", {}, SLOW);
    expect(within(block).getByTestId("reliability-check").textContent).toBe(
      "Not checked with the server (offline)",
    );
    expect(fake.calls).toEqual([]);
  });

  it("operators see no Reliability and never ask the server", async () => {
    const rig = await createRig(5523, "operator");
    const { asset } = await plant(rig);
    const fake = api(() => ({ status: 200, body: server() }));
    renderAt(rig, `/assets/${asset}`, fake.api);
    expect(await screen.findByRole("heading", { level: 1, name: /Filler/ }, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("asset-reliability")).toBeNull();
    expect(fake.calls).toEqual([]);
  });
});
