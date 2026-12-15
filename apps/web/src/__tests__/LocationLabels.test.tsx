// Line and area labels (contracts §39): the Locations view of /assets gains a selection and Print
// labels for managers; `/locations/labels?ids=` prints the QR `/l/<id>?s=<instance>`, the code
// large (or the name), the path and site small; `/locations/:id?from=scan` starts with the landing
// (the machines here with their lamps, Report a problem here, the technician's open work and
// requests); `/requests/new?location=` files a request on the place with no asset, and the lists
// say "Location: …" for it. In-process authority on the real matrix, as the other page tests.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { formatLocationQr } from "../lib/label-qr.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetsPage } from "../pages/AssetsPage.tsx";
import { LocationDetailPage } from "../pages/LocationDetailPage.tsx";
import { LocationLabelsPage } from "../pages/LocationLabelsPage.tsx";
import { RequestDetailPage } from "../pages/RequestDetailPage.tsx";
import { RequestNewPage } from "../pages/RequestNewPage.tsx";
import { RequestsPage } from "../pages/RequestsPage.tsx";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { type AdminRig, createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };
const HOUR = 3_600_000;
const INSTANCE = "01J9Z3M4Q8R2T6V0W5X7Y9ZHNT";

const ROUTES = (
  <>
    <Route path="/assets" element={<AssetsPage />} />
    <Route path="/locations/labels" element={<LocationLabelsPage />} />
    <Route path="/locations/:id" element={<LocationDetailPage />} />
    <Route path="/requests" element={<RequestsPage />} />
    <Route path="/requests/new" element={<RequestNewPage />} />
    <Route path="/requests/:id" element={<RequestDetailPage />} />
    <Route path="/work-orders" element={<WorkOrdersPage />} />
    <Route path="/work-orders/:id" element={<h1>Work order page</h1>} />
  </>
);

function renderRig(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>{ROUTES}</Routes>
    </rig.App>,
  );
}

/** A record written by the admin rig's own node and confirmed by the authority. */
async function seed(
  rig: AdminRig,
  entity: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const op = await rig.node.localWrite({ entity, kind: "create", payload });
  await rig.loop.syncNow();
  await rig.loop.syncNow();
  rig.clock.advance(1000);
  return op.entity_id;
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

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          version: "0.9.0",
          schema_v: 1,
          instance_id: INSTANCE,
          epoch: "e",
          fingerprint: "sha256:x",
          mode: "authority",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(null, { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("/locations/labels (contracts §39)", { timeout: 60_000 }, () => {
  it("prints the /l/ QR, the code large or the name, the path and the site", async () => {
    const rig = await createAdminRig(730, { role: "manager", sites: [SITE_1] });
    const hall = await seed(rig, "location", { site_id: SITE_1, name: "Hall 1", code: "H1" });
    const line = await seed(rig, "location", { site_id: SITE_1, name: "Line 2", parent_id: hall });
    await seed(rig, "location", { site_id: SITE_1, name: "Not chosen", code: "NC" });
    render(<rig.App path={`/locations/labels?ids=${hall},${line}`} routes={ROUTES} />);
    await waitFor(() => expect(screen.getAllByTestId("label")).toHaveLength(2), SLOW);
    const [first, second] = screen.getAllByTestId("label") as HTMLElement[];
    expect(first?.getAttribute("data-location")).toBe(hall);
    expect(first?.querySelector(".lbl__code")?.textContent).toBe("H1");
    expect(first?.querySelector(".lbl__name")?.textContent).toBe("Hall 1");
    expect(first?.querySelector(".lbl__where")?.textContent).toBe("Site 1");
    expect(first?.querySelector("[data-qr]")?.getAttribute("data-qr")).toBe(
      formatLocationQr(hall, INSTANCE),
    );
    expect(first?.querySelector("[data-qr] svg")).not.toBeNull();
    // no code: the name is the headline, nothing repeated below; the path names the hall
    const headline = second?.querySelector(".lbl__code");
    expect(headline?.textContent).toBe("Line 2");
    expect(headline?.classList.contains("lbl__code--name")).toBe(true);
    expect(second?.querySelector(".lbl__name")).toBeNull();
    expect(second?.querySelector(".lbl__where")?.textContent).toBe("Site 1 · Hall 1");
    expect(screen.getByTestId("label-summary").textContent).toContain("2 labels · 1 Letter sheet");
    expect(screen.getByRole("button", { name: "Print / Save as PDF" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "50 × 25 mm (thermal)" }));
    expect(screen.getAllByTestId("label-sheet")).toHaveLength(2);
    expect(screen.queryByText("Not chosen")).toBeNull();
  });

  it("is for managers and up", async () => {
    const rig = await createRig(731, "technician");
    await seedBySystem(rig, "location", { site_id: SITE_1, name: "Hall 1", code: "H1" });
    renderRig(rig, "/locations/labels");
    expect(await screen.findByText("Managers and admins only", {}, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("label")).toBeNull();
  });
});

describe("the Locations view: a selection and Print labels (contracts §39)", {
  timeout: 60_000,
}, () => {
  it("a manager ticks locations and prints their labels; Clear empties the pick", async () => {
    const rig = await createAdminRig(732, { role: "manager", sites: [SITE_1] });
    const hall = await seed(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    const line = await seed(rig, "location", { site_id: SITE_1, name: "Line 2", parent_id: hall });
    render(<rig.App path="/assets" routes={ROUTES} />);
    const tree = await screen.findByTestId("asset-tree-locations", {}, SLOW);
    await waitFor(
      () => expect(within(tree).getByRole("link", { name: "Line 2" })).toBeTruthy(),
      SLOW,
    );
    expect(screen.queryByTestId("location-selection")).toBeNull();
    fireEvent.click(within(tree).getByRole("checkbox", { name: "Select Hall 1 for a label" }));
    const bar = screen.getByTestId("location-selection");
    expect(bar.textContent).toContain("1 location selected");
    expect(within(bar).getByTestId("location-labels-link").getAttribute("href")).toBe(
      `/locations/labels?ids=${hall}`,
    );
    fireEvent.click(within(tree).getByRole("checkbox", { name: "Select Line 2 for a label" }));
    expect(bar.textContent).toContain("2 locations selected");
    expect(within(bar).getByTestId("location-labels-link").getAttribute("href")).toBe(
      `/locations/labels?ids=${hall},${line}`,
    );
    fireEvent.click(within(bar).getByRole("button", { name: "Clear" }));
    expect(screen.queryByTestId("location-selection")).toBeNull();
    expect(
      (
        within(tree).getByRole("checkbox", {
          name: "Select Hall 1 for a label",
        }) as HTMLInputElement
      ).checked,
    ).toBe(false);
  });

  it("a technician has no boxes to tick; the code field opens a location by its code", async () => {
    const rig = await createRig(733, "technician");
    const hall = await seedBySystem(rig, "location", {
      site_id: SITE_1,
      name: "Hall 1",
      code: "H1",
    });
    renderRig(rig, "/assets");
    expect(await screen.findByRole("link", { name: "Hall 1" }, SLOW)).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.change(screen.getByLabelText("Asset code"), { target: { value: "h1" } });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Hall 1" }, SLOW)).toBeTruthy();
    // opened as a scan opens it: with the landing
    expect(await screen.findByTestId("scan-landing", {}, SLOW)).toBeTruthy();
    expect(screen.getByTestId("landing-report-here").getAttribute("href")).toBe(
      `/requests/new?location=${hall}`,
    );
  });
});

describe("/locations/:id?from=scan — the landing (contracts §39)", { timeout: 60_000 }, () => {
  it("an operator: Report a problem here first, the machines with their lamps, nothing else", async () => {
    const rig = await createRig(740, "operator");
    const hall = await seedBySystem(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      code: "P-1",
      location_id: hall,
    });
    const oven = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Oven",
      code: "O-1",
      location_id: hall,
      status: "degraded",
    });
    await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Elsewhere" });
    await seedBySystem(rig, "downtime_event", {
      site_id: SITE_1,
      asset_id: press,
      started_at: Date.now() - HOUR,
      reason: "breakdown",
    });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      location_id: hall,
      title: "Someone else's report",
      status: "new",
      reporter_id: null,
    });
    renderRig(rig, `/locations/${hall}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    expect(within(landing).getByTestId("landing-report-here").getAttribute("href")).toBe(
      `/requests/new?location=${hall}`,
    );
    const machines = within(landing).getByTestId("landing-machines");
    await waitFor(() => expect(within(machines).getAllByTestId("landing-machine")).toHaveLength(2));
    const rows = within(machines).getAllByTestId("landing-machine");
    const pressRow = rows.find((r) => r.textContent?.includes("Press")) as HTMLElement;
    const ovenRow = rows.find((r) => r.textContent?.includes("Oven")) as HTMLElement;
    expect(pressRow.getAttribute("data-down")).toBe("true");
    expect(pressRow.textContent).toContain("Stopped");
    expect(within(pressRow).getByRole("link").getAttribute("href")).toBe(
      `/assets/${press}?from=scan`,
    );
    expect(ovenRow.getAttribute("data-down")).toBe("false");
    expect(ovenRow.textContent).toContain("Degraded");
    expect(within(ovenRow).getByRole("link").getAttribute("href")).toBe(
      `/assets/${oven}?from=scan`,
    );
    expect(landing.textContent).not.toContain("Elsewhere");
    // an operator sees no request they did not report, and no work orders
    expect(within(landing).queryByTestId("landing-open-wo")).toBeNull();
    expect(within(landing).queryByTestId("landing-open-requests")).toBeNull();
    expect(screen.queryByText("Someone else's report")).toBeNull();
    // the page's own action bar also offers a report on the place
    expect(
      within(screen.getByTestId("location-actions"))
        .getByRole("link", { name: "Report a problem here" })
        .getAttribute("href"),
    ).toBe(`/requests/new?location=${hall}`);
  });

  it("a technician also gets the place's open work orders and requests, with I see it too", async () => {
    const rig = await createRig(741, "technician");
    const hall = await seedBySystem(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    const press = await seedBySystem(rig, "asset", {
      site_id: SITE_1,
      name: "Press",
      location_id: hall,
    });
    await seedWorkOrder(rig, { title: "Fix the press", asset_id: press });
    await seedWorkOrder(rig, { title: "Done already", asset_id: press, status: "done" });
    await seedWorkOrder(rig, { title: "Another hall" });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      location_id: hall,
      title: "Puddle by the door",
      status: "new",
      reporter_id: null,
    });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Press squeaks",
      status: "new",
      reporter_id: null,
    });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      title: "Nowhere in particular",
      status: "new",
      reporter_id: null,
    });
    renderRig(rig, `/locations/${hall}?from=scan`);
    const landing = await screen.findByTestId("scan-landing", {}, SLOW);
    const work = await within(landing).findByTestId("landing-open-wo");
    expect(within(work).getAllByTestId("landing-wo")).toHaveLength(1);
    expect(work.textContent).toContain("Fix the press");
    const requests = within(landing).getByTestId("landing-open-requests");
    const rows = within(requests).getAllByTestId("landing-open-requests-row");
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Press squeaks"),
      expect.stringContaining("Puddle by the door"),
    ]);
    expect(landing.textContent).not.toContain("Nowhere in particular");
    expect(within(requests).getAllByTestId("see-it-too")).toHaveLength(2);
  });

  it("without from=scan the location page has no landing", async () => {
    const rig = await createRig(742, "operator");
    const hall = await seedBySystem(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    renderRig(rig, `/locations/${hall}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Hall 1" }, SLOW)).toBeTruthy();
    expect(screen.queryByTestId("scan-landing")).toBeNull();
  });
});

describe("a report on a place (contracts §39)", { timeout: 60_000 }, () => {
  it("?location= preselects the place, the request carries location_id and no asset", async () => {
    const rig = await createRig(750, "operator");
    const hall = await seedBySystem(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    const line = await seedBySystem(rig, "location", {
      site_id: SITE_1,
      name: "Line 2",
      parent_id: hall,
    });
    renderRig(rig, `/requests/new?location=${line}`);
    const form = await screen.findByRole("form", { name: "Report a problem" });
    await waitFor(() =>
      expect((within(form).getByLabelText(/^Where/) as HTMLSelectElement).value).toBe(line),
    );
    expect((within(form).getByLabelText(/^Asset/) as HTMLSelectElement).value).toBe("");
    expect(screen.getByTestId("request-target").textContent).toBe("At Hall 1 / Line 2");
    fireEvent.change(within(form).getByLabelText("What is wrong?"), {
      target: { value: "Oil on the floor" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Send report" }));
    await waitFor(
      () => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Oil on the floor"),
      SLOW,
    );
    await waitFor(() => expect([...rig.authority.store.scan("request")]).toHaveLength(1), SLOW);
    const created = [...rig.authority.store.scan("request")][0];
    expect(created?.fields).toMatchObject({
      site_id: SITE_1,
      title: "Oil on the floor",
      location_id: line,
      reporter_id: rig.person.actor_id,
      status: "new",
    });
    expect(created?.fields.asset_id).toBeUndefined();
    // the request's page names the place and links to it
    expect(screen.getByTestId("req-location").textContent).toBe("Line 2");
    expect(within(screen.getByTestId("req-location")).getByRole("link").getAttribute("href")).toBe(
      `/locations/${line}`,
    );
  });

  it("the triage list says Location: … for a request without a machine", async () => {
    const rig = await createRig(751, "manager");
    const hall = await seedBySystem(rig, "location", { site_id: SITE_1, name: "Hall 1" });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      location_id: hall,
      title: "Puddle by the door",
      status: "new",
      reporter_id: null,
    });
    renderRig(rig, "/requests");
    const panel = await screen.findByRole("tabpanel", {}, SLOW);
    await waitFor(() => expect(within(panel).getAllByRole("row").slice(1)).toHaveLength(1));
    expect(within(panel).getAllByRole("row")[1]?.textContent).toContain("Location: Hall 1");
  });

  it("?asset= above the form: Already reported with I see it too for a technician", async () => {
    const rig = await createRig(752, "technician");
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press", code: "P-1" });
    const open = await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Press squeaks",
      status: "new",
      reporter_id: null,
    });
    renderRig(rig, `/requests/new?asset=${press}`);
    const form = await screen.findByRole("form", { name: "Report a problem" });
    expect(screen.getByTestId("request-target").textContent).toBe("On P-1 · Press");
    const reported = await screen.findByTestId("already-reported");
    expect(within(reported).getAllByTestId("already-reported-row")).toHaveLength(1);
    // the section sits above the form
    expect(reported.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(reported).getByTestId("see-it-too"));
    fireEvent.change(within(reported).getByLabelText(/^Note/), {
      target: { value: "Louder today" },
    });
    fireEvent.click(within(reported).getByRole("button", { name: "Add me to this report" }));
    await waitFor(
      () =>
        expect(
          [...rig.authority.store.scan("comment")].map((c) => [c.fields.entity_id, c.fields.body]),
        ).toEqual([[open, "I see it too: Louder today"]]),
      SLOW,
    );
    expect([...rig.authority.store.scan("request")]).toHaveLength(1);
  });

  it("an operator gets no Already reported on the form", async () => {
    const rig = await createRig(753, "operator");
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press" });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Hidden from operators",
      status: "new",
      reporter_id: null,
    });
    renderRig(rig, `/requests/new?asset=${press}`);
    await screen.findByRole("form", { name: "Report a problem" });
    expect(screen.queryByTestId("already-reported")).toBeNull();
    expect(screen.queryByText("Hidden from operators")).toBeNull();
  });
});

describe("?asset= narrows the lists (contracts §39)", { timeout: 60_000 }, () => {
  it("work orders and requests of one machine, with the way back", async () => {
    const rig = await createRig(760, "manager");
    const press = await seedBySystem(rig, "asset", { site_id: SITE_1, name: "Press", code: "P-1" });
    await seedWorkOrder(rig, { title: "On the press", asset_id: press });
    await seedWorkOrder(rig, { title: "Elsewhere" });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      asset_id: press,
      title: "Press request",
      status: "new",
      reporter_id: null,
    });
    await seedBySystem(rig, "request", {
      site_id: SITE_1,
      title: "Other request",
      status: "new",
      reporter_id: null,
    });
    const first = renderRig(rig, `/work-orders?asset=${press}`);
    const filter = await screen.findByTestId("asset-filter", {}, SLOW);
    expect(filter.textContent).toBe("On P-1 · Press · Show all");
    expect(within(filter).getByRole("link", { name: "Show all" }).getAttribute("href")).toBe(
      "/work-orders",
    );
    const table = screen.getByRole("table", { name: "Work orders" });
    await waitFor(() => expect(within(table).getAllByRole("row").slice(1)).toHaveLength(1));
    expect(table.textContent).toContain("On the press");
    expect(table.textContent).not.toContain("Elsewhere");
    first.unmount();

    renderRig(rig, `/requests?asset=${press}`);
    expect((await screen.findByTestId("asset-filter", {}, SLOW)).textContent).toBe(
      "On P-1 · Press · Show all",
    );
    const panel = screen.getByRole("tabpanel");
    await waitFor(() => expect(within(panel).getAllByRole("row").slice(1)).toHaveLength(1));
    expect(panel.textContent).toContain("Press request");
    expect(panel.textContent).not.toContain("Other request");
  });
});
