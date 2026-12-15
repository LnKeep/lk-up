// The landing after a scan (contracts §39) against the in-process authority on the real matrix:
// `/assets/:id?from=scan` starts with the role's section — the operator's Report a problem and the
// count line from the two dedicated routes (a fake fetch), with "I see it too" posting once and the
// neutral line when the count cannot be fetched; the technician's own work first with Start, other
// work, New work order, Machine running again, and the open requests with "I see it too" (a comment,
// no new request); the manager's lamp, counters and newest three. Without `from=scan`, nothing.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetDetailPage } from "../pages/AssetDetailPage.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/assets/:id" element={<AssetDetailPage />} />
        <Route path="/work-orders/:id" element={<h1>Work order page</h1>} />
        <Route path="/requests/:id" element={<h1>Request page</h1>} />
      </Routes>
    </rig.App>,
  );
}

/** A record created by the stand's system admin (someone else), pulled into the rig. */
async function seedBySystem(
  rig: Rig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

interface FakeCall {
  method: string;
  path: string;
  body: unknown;
}

/** `/api/health` with the instance id, the two open-reports routes as scripted; every call kept. */
function fakeServer(script: {
  reports?: { count: number; newest_at: number | null } | Error;
  ack?: { request_number: string | null } | { status: number; error: string };
}): FakeCall[] {
  const calls: FakeCall[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const method = init?.method ?? "GET";
    calls.push({
      method,
      path,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (path.endsWith("/api/health")) {
      return json({
        version: "0.9.0",
        schema_v: 1,
        instance_id: INSTANCE,
        epoch: "e",
        fingerprint: "sha256:x",
        mode: "authority",
      });
    }
    if (/\/api\/assets\/[^/]+\/open-reports$/.test(path) && method === "GET") {
      if (script.reports instanceof Error) throw script.reports;
      return json(script.reports ?? { count: 0, newest_at: null });
    }
    if (/\/api\/assets\/[^/]+\/open-reports\/ack$/.test(path) && method === "POST") {
      const ack = script.ack ?? { request_number: "REQ-1" };
      return "status" in ack ? json({ error: ack.error }, ack.status) : json(ack);
    }
    return new Response(null, { status: 404 });
  });
  return calls;
}

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("the operator's landing (contracts §39, decision 4)", { timeout: 30_000 }, () => {
  it("Report a problem first, the count line from the server, I see it too posts once", async () => {
    const rig = await createRig(700, "operator");
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press 1",
      code: "P-1",
    });
    const calls = fakeServer({
      reports: { count: 2, newest_at: Date.now() - 40 * MINUTE },
      ack: { request_number: "REQ-12" },
    });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(landing.getAttribute("data-role")).toBe("operator");
    const actions = within(landing).getByTestId("landing-actions");
    expect(
      within(actions)
        .getAllByRole("link")
        .map((a) => [a.textContent, a.getAttribute("href")]),
    ).toEqual([
      ["Report a problem", `/requests/new?asset=${press}`],
      // Contracts §165.6: the second tile
      ["Tell the mechanic", `/remarks/new?asset=${press}`],
    ]);
    // the landing comes before the rest of the page
    const page = screen.getByTestId("asset");
    expect(page.querySelector(".scan-landing + .asset__cols")).not.toBeNull();
    // Contracts §183.4: the landing's two tiles are the actions; the bar would say them twice.
    expect(screen.queryByTestId("asset-actions")).toBeNull();

    const line = await within(landing).findByTestId("open-reports-line");
    await waitFor(() =>
      expect(line.textContent).toBe("2 open reports on this machine · newest 40 minutes ago"),
    );
    expect(calls.filter((c) => c.path.endsWith("/open-reports"))).toHaveLength(1);
    // no request content anywhere on the operator's screen
    expect(screen.queryByTestId("already-reported")).toBeNull();

    fireEvent.click(within(landing).getByTestId("see-it-too"));
    const form = within(landing).getByTestId("see-it-too-form");
    fireEvent.change(within(form).getByLabelText(/^Note/), {
      target: { value: " Sparks from the motor " },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Add me to this report" }));
    expect((await within(landing).findByTestId("see-it-too-done")).textContent).toBe(
      "Added to REQ-12",
    );
    const acks = calls.filter((c) => c.path.endsWith("/open-reports/ack"));
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({
      method: "POST",
      path: `/api/assets/${press}/open-reports/ack`,
      body: { note: "Sparks from the motor" },
    });
    // once: the button is gone and nothing else was written through sync
    expect(within(landing).queryByTestId("see-it-too")).toBeNull();
    expect([...rig.authority.store.scan("comment")]).toEqual([]);
    expect([...rig.authority.store.scan("request")]).toEqual([]);
  });

  it("offline, or when the count cannot be fetched: the neutral line and Report a problem only", async () => {
    const rig = await createRig(701, "operator");
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press 2" });
    fakeServer({ reports: new TypeError("fetch failed") });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    const line = await within(landing).findByTestId("open-reports-line");
    await waitFor(() => expect(line.textContent).toBe("Could not check for open reports."));
    expect(within(landing).getByTestId("open-reports").getAttribute("data-state")).toBe(
      "unavailable",
    );
    expect(within(landing).queryByTestId("see-it-too")).toBeNull();
    expect(within(landing).getByRole("link", { name: "Report a problem" })).toBeTruthy();
  });

  it("a report closed meanwhile: the ack's 404 is told and the count is checked again", async () => {
    const rig = await createRig(702, "operator");
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press 3" });
    const calls = fakeServer({
      reports: { count: 1, newest_at: Date.now() - HOUR },
      ack: { status: 404, error: "no_open_report" },
    });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    fireEvent.click(await within(landing).findByTestId("see-it-too"));
    fireEvent.click(within(landing).getByRole("button", { name: "Add me to this report" }));
    expect((await within(landing).findByRole("alert")).textContent).toBe(
      "That report was closed meanwhile.",
    );
    await waitFor(() =>
      expect(calls.filter((c) => c.path.endsWith("/open-reports"))).toHaveLength(2),
    );
  });

  it("without from=scan the page has no landing", async () => {
    const rig = await createRig(703, "operator");
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press 4" });
    fakeServer({});
    renderAt(rig, `/assets/${press}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Press 4" }, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("scan-landing")).toBeNull();
  });
});

describe("the technician's landing (contracts §39)", { timeout: 30_000 }, () => {
  it("own work first with Start, others' work, New work order, running again, I see it too", async () => {
    const rig = await createRig(710, "technician");
    fakeServer({});
    const me = rig.person.actor_id;
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Filler",
      code: "F-1",
    });
    const mineOpen = await seedWorkOrder(rig, {
      title: "Change the seal",
      asset_id: press,
      assignee_id: me,
    });
    const mineBusy = await seedWorkOrder(rig, {
      title: "Adjust the guide",
      asset_id: press,
      assignee_id: me,
      status: "in_progress",
    });
    await seedWorkOrder(rig, { title: "Someone else's", asset_id: press });
    await seedWorkOrder(rig, {
      title: "Finished",
      asset_id: press,
      assignee_id: me,
      status: "done",
    });
    await seedWorkOrder(rig, { title: "Other machine", assignee_id: me });
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: press,
      started_at: Date.now() - HOUR,
      reason: "breakdown",
    });
    const report = await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Caps jam at station 3",
      status: "new",
      reporter_id: null,
      reporter_name: "Rosa",
    });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(landing.getAttribute("data-role")).toBe("technician");

    const mine = within(landing).getByTestId("landing-mine");
    await waitFor(() => expect(within(mine).getAllByTestId("landing-wo")).toHaveLength(2));
    const [first, second] = within(mine).getAllByTestId("landing-wo");
    expect(first?.getAttribute("data-wo")).toBe(mineOpen);
    expect(within(first as HTMLElement).getByTestId("landing-start")).toBeTruthy();
    expect(second?.getAttribute("data-wo")).toBe(mineBusy);
    expect(
      within(second as HTMLElement)
        .getByRole("link", { name: "Open" })
        .getAttribute("href"),
    ).toBe(`/work-orders/${mineBusy}`);
    const others = within(landing).getByTestId("landing-others");
    expect(within(others).getAllByTestId("landing-wo")).toHaveLength(1);
    expect(others.textContent).toContain("Someone else's");
    expect(others.textContent).toContain("Unassigned");
    expect(landing.textContent).not.toContain("Finished");
    expect(landing.textContent).not.toContain("Other machine");

    const actions = within(landing).getByTestId("landing-actions");
    expect(within(actions).getByRole("link", { name: "New work order" }).getAttribute("href")).toBe(
      `/work-orders/new?asset=${press}`,
    );
    expect(within(actions).getByTestId("landing-running")).toBeTruthy();

    // I see it too: a comment on the report, no new request
    const reported = within(landing).getByTestId("already-reported");
    expect(within(reported).getAllByTestId("already-reported-row")).toHaveLength(1);
    expect(reported.textContent).toContain("Caps jam at station 3");
    expect(reported.textContent).toContain("Rosa");
    fireEvent.click(within(reported).getByTestId("see-it-too"));
    fireEvent.click(within(reported).getByRole("button", { name: "Add me to this report" }));
    expect((await within(reported).findByTestId("see-it-too-done", {}, SLOW)).textContent).toBe(
      "Added to REQ-1",
    );
    await waitFor(
      () =>
        expect(
          [...rig.authority.store.scan("comment")].map((c) => [
            c.fields.entity,
            c.fields.entity_id,
            c.fields.body,
            c.fields.by,
          ]),
        ).toEqual([["request", report, "I see it too", me]]),
      SLOW,
    );
    expect([...rig.authority.store.scan("request")]).toHaveLength(1);

    // Start: the same two ops as the action bar
    fireEvent.click(within(first as HTMLElement).getByTestId("landing-start"));
    await waitFor(
      () =>
        expect(rig.authority.store.get("work_order", mineOpen)?.fields.status).toBe("in_progress"),
      SLOW,
    );
    // The transition is the second op of the click: it may land a push round after the update.
    await waitFor(() => {
      const transitions = [...rig.authority.store.scan("wo_status_transition")].filter(
        (t) => t.fields.work_order_id === mineOpen,
      );
      expect(transitions.map((t) => [t.fields.from_status, t.fields.to_status])).toEqual([
        ["open", "in_progress"],
      ]);
    }, SLOW);
    await waitFor(() => expect(within(mine).queryByTestId("landing-start")).toBeNull());

    // Machine running again ends the stop; the tile goes away
    fireEvent.click(within(actions).getByTestId("landing-running"));
    await waitFor(
      () =>
        expect(
          [...rig.authority.store.scan("downtime_event")].every(
            (e) => typeof e.fields.ended_at === "number",
          ),
        ).toBe(true),
      SLOW,
    );
    await waitFor(() => expect(within(landing).queryByTestId("landing-running")).toBeNull());
  });

  it("Machine running again on a stop with no reason stays one tap: no Reason select on the landing (contracts §144)", async () => {
    const rig = await createRig(712, "technician");
    fakeServer({});
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Capper",
      code: "C-1",
    });
    const stop = await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: press,
      started_at: Date.now() - HOUR,
      reason: "unspecified",
    });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    const tile = await within(landing).findByTestId("landing-running");
    // the landing asks nothing; the asset page's own block below does
    expect(within(landing).queryByTestId("downtime-end-reason")).toBeNull();
    expect(within(landing).queryByLabelText("Reason")).toBeNull();
    fireEvent.click(tile);
    await waitFor(
      () =>
        expect(typeof rig.authority.store.get("downtime_event", stop)?.fields.ended_at).toBe(
          "number",
        ),
      SLOW,
    );
    // ended as it was: still Not specified
    expect(rig.authority.store.get("downtime_event", stop)?.fields.reason).toBe("unspecified");
  });

  it("with nothing of theirs open the section says so and the rest still shows", async () => {
    const rig = await createRig(711, "technician");
    fakeServer({});
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Oven" });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(within(landing).getByTestId("landing-mine").textContent).toContain(
      "Nothing of yours is open on this machine.",
    );
    expect(within(landing).queryByTestId("landing-others")).toBeNull();
    expect(within(landing).queryByTestId("landing-running")).toBeNull();
    expect(within(landing).queryByTestId("already-reported")).toBeNull();
    expect(within(landing).getByRole("link", { name: "New work order" })).toBeTruthy();
  });
});

describe("the manager's landing (contracts §39)", { timeout: 30_000 }, () => {
  it("the lamp, the counters with links, the newest three of each, History", async () => {
    const rig = await createRig(720, "manager");
    fakeServer({});
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Line 2",
      code: "L-2",
    });
    for (const title of ["Belt", "Motor", "Guard", "Sensor"]) {
      await seedWorkOrder(rig, { title, asset_id: press });
    }
    await seedWorkOrder(rig, { title: "Old one", asset_id: press, status: "done" });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Noise",
      status: "new",
      reporter_id: null,
    });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Smell",
      status: "new",
      reporter_id: null,
    });
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: press,
      started_at: Date.now() - 2 * HOUR,
      reason: "breakdown",
    });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(landing.getAttribute("data-role")).toBe("manager");
    const lamp = within(landing).getByTestId("landing-lamp");
    await waitFor(() => expect(lamp.getAttribute("data-down")).toBe("true"));
    expect(lamp.textContent).toMatch(/Down since .* · 2 h 0\d min/);

    const counters = within(landing).getByTestId("landing-counters");
    await waitFor(() =>
      expect(
        within(counters)
          .getAllByRole("link")
          .map((a) => [a.textContent, a.getAttribute("href")]),
      ).toEqual([
        ["4", `/work-orders?asset=${press}`],
        ["2", `/requests?asset=${press}`],
        ["0", `/pm?asset=${press}`],
      ]),
    );
    expect(counters.textContent).toContain("Open work orders");
    expect(counters.textContent).toContain("Open requests");
    expect(counters.textContent).toContain("PM due");

    const open = within(landing).getByTestId("landing-open-wo");
    expect(within(open).getAllByTestId("landing-wo")).toHaveLength(3);
    expect(within(open).getByRole("link", { name: "All" }).getAttribute("href")).toBe(
      `/work-orders?asset=${press}`,
    );
    expect(open.textContent).not.toContain("Old one");
    const requests = within(landing).getByTestId("landing-open-requests");
    expect(within(requests).getAllByTestId("landing-open-requests-row")).toHaveLength(2);
    expect(within(requests).getAllByTestId("see-it-too")).toHaveLength(2);
    expect(within(landing).queryByTestId("landing-pm")).toBeNull();
    expect(within(landing).getByTestId("landing-history").getAttribute("href")).toBe(
      "#asset-history-title",
    );
    // no tiles for the manager; the action bar below still has everything
    expect(within(landing).queryByTestId("landing-actions")).toBeNull();
    // Contracts §183.4: a manager's bar stays (the first three buttons from 900 px, ⋯ for the rest)
    expect(
      within(screen.getByTestId("asset-actions"))
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["New work order", "Report a problem"]);
    expect(within(screen.getByTestId("asset-actions")).getByTestId("asset-more")).toBeTruthy();
  });

  it("running: the green lamp and empty lists", async () => {
    const rig = await createRig(721, "manager");
    fakeServer({});
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Idle press" });
    renderAt(rig, `/assets/${press}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(landing.getAttribute("data-role")).toBe("manager");
    expect(within(landing).getByTestId("landing-lamp").textContent).toBe("Running");
    expect(within(landing).getByTestId("landing-open-wo").textContent).toContain(
      "No open work order on this machine.",
    );
    expect(within(landing).queryByTestId("landing-open-requests")).toBeNull();
  });
});
