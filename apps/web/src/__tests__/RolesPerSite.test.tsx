// Contracts §68: the viewer role and per-site roles in the app. A viewer reads a work order and
// finds no Start, Edit or comment (and nothing reaches the outbox), sees «View only» in the top
// rail and the technician's screens without «Report a problem»; a person who is a manager on one
// site and an operator on another gets a work order form that lists the first site only, and the
// detail page of the second site's work order as an operator would.

import { testkit } from "@lkup/sync";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { RequestNewPage } from "../pages/RequestNewPage.tsx";
import { PeoplePage } from "../pages/settings/PeoplePage.tsx";
import { WorkOrderDetailPage } from "../pages/WorkOrderDetailPage.tsx";
import { WorkOrderNewPage } from "../pages/WorkOrderFormPage.tsx";
import { Shell } from "../shell/Shell.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, SITE_2, seedWorkOrder } from "./sync-rig.tsx";

const VIEWER_HINT = "Can see everything on their sites, cannot change anything.";

const { pushAccepted } = testkit;

function renderAt(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <Routes>
        <Route path="/work-orders/new" element={<WorkOrderNewPage />} />
        <Route path="/work-orders/:id" element={<WorkOrderDetailPage />} />
        <Route path="/requests/new" element={<RequestNewPage />} />
      </Routes>
    </rig.App>,
  );
}

/** An asset created by the stand's admin on `site`, synced into the rig's replica. */
async function seedAsset(rig: Rig, site: string, name: string): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [
    await system.op("asset", id, "create", { site_id: site, name }),
  ]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

describe("a viewer (contracts §68.1)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("reads a work order and finds no Start, Edit or comment; the PDF is a read", async () => {
    const rig = await createRig(6801, "viewer");
    const id = await seedWorkOrder(rig, {
      title: "Guard check",
      assignee_id: rig.person.actor_id,
    });
    renderAt(rig, `/work-orders/${id}`);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Guard check");
    expect(screen.queryByRole("group", { name: "Status actions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    expect(screen.queryByTestId("wo-composer")).toBeNull();
    // the PDF sits behind the page's ⋯ menu (contracts §184.1)
    fireEvent.click(screen.getByTestId("page-menu"));
    expect(
      within(await screen.findByTestId("page-menu-sheet")).getByRole("menuitem", { name: "PDF" }),
    ).toBeTruthy();
    expect(await rig.db.outbox()).toEqual([]);
  });

  it("gets «View only» in the rail and the sheet's head, and the technician's screens without Report a problem", async () => {
    const rig = await createRig(6802, "viewer");
    render(
      <rig.App path="/">
        <Routes>
          <Route path="/" element={<Shell />}>
            <Route index element={<h1>Home</h1>} />
          </Route>
        </Routes>
      </rig.App>,
    );
    // one element keeps the id (the rail's badge, from 600 px); the sheet's head says it as text
    expect((await screen.findByTestId("view-only")).textContent).toContain("View only");
    expect(screen.getAllByTestId("view-only")).toHaveLength(1);
    expect(document.querySelector(".sheet-me__text small")?.textContent).toContain(
      "Viewer · View only",
    );
    // the sidebar and the phone bar: Work orders, never Report a problem
    const navs = screen.getAllByRole("navigation", { name: "Main navigation" });
    for (const nav of navs) {
      expect(within(nav).queryByRole("link", { name: "Report a problem" })).toBeNull();
    }
    expect(within(navs[0] as HTMLElement).getByRole("link", { name: "Work orders" })).toBeTruthy();
  });

  it("the report form sends a viewer to the public page instead", async () => {
    const rig = await createRig(6803, "viewer");
    renderAt(rig, "/requests/new");
    expect(await screen.findByText("View only")).toBeTruthy();
    expect(screen.queryByTestId("request-form")).toBeNull();
    expect(screen.getByRole("link", { name: "Open the public page" }).getAttribute("href")).toBe(
      "/report",
    );
  });
});

describe("per-site roles: manager on site 1, operator on site 2 (contracts §68.2)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  const mixed = (seed: number) =>
    createRig(seed, { role: "manager", siteRoles: { [SITE_1]: "manager", [SITE_2]: "operator" } });

  it("the new work order form lists site 1 only, and its assets", async () => {
    const rig = await mixed(6811);
    await seedAsset(rig, SITE_1, "Filler A");
    await seedAsset(rig, SITE_2, "Press B");
    renderAt(rig, "/work-orders/new");
    const form = await screen.findByTestId("wo-form");
    // one site to create on: no site select at all
    expect(within(form).queryByLabelText("Site")).toBeNull();
    const asset = within(form).getByLabelText(/^Asset/) as HTMLSelectElement;
    const options = [...asset.options].map((o) => o.textContent ?? "");
    expect(options.some((o) => o.includes("Filler A"))).toBe(true);
    expect(options.some((o) => o.includes("Press B"))).toBe(false);
  });

  it("a technician on both sites gets both in the form", async () => {
    const rig = await createRig(6812, {
      role: "technician",
      siteRoles: { [SITE_1]: "technician", [SITE_2]: "technician" },
    });
    renderAt(rig, "/work-orders/new");
    const form = await screen.findByTestId("wo-form");
    const site = within(form).getByLabelText("Site") as HTMLSelectElement;
    expect([...site.options].map((o) => o.value).sort()).toEqual([SITE_1, SITE_2].sort());
  });

  it("site 1's work order: every action of a manager; site 2's own one: the operator's", async () => {
    const rig = await mixed(6813);
    const onA = await seedWorkOrder(rig, { title: "Site 1 job" });
    const onB = await seedWorkOrder(rig, {
      title: "Site 2 job",
      site_id: SITE_2,
      assignee_id: rig.person.actor_id,
    });
    const view = renderAt(rig, `/work-orders/${onA}`);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Site 1 job");
    expect(screen.getByRole("link", { name: "Edit" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("page-menu"));
    expect(
      within(await screen.findByTestId("page-menu-sheet")).getByRole("menuitem", { name: "PDF" }),
    ).toBeTruthy();
    view.unmount();

    renderAt(rig, `/work-orders/${onB}`);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Site 2 job");
    // the operator's own work order: Start, but no Edit and no PDF (an operator there)
    const bar = screen.getByRole("group", { name: "Status actions" });
    expect(within(bar).getByRole("button", { name: "Start" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    fireEvent.click(screen.getByTestId("page-menu"));
    const menu = await screen.findByTestId("page-menu-sheet");
    expect(within(menu).getByRole("menuitem", { name: "History" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "PDF" })).toBeNull();
    await waitFor(async () => expect(await rig.db.outbox()).toEqual([]));
  });
});

describe("Settings → People offers Viewer (contracts §68.1)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("the role picker lists Viewer first, with the hint when chosen", async () => {
    const rig = await createAdminRig(6821);
    render(
      <rig.App
        path="/settings/people"
        routes={<Route path="/settings/people" element={<PeoplePage />} />}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add person" }));
    const form = await screen.findByTestId("add-person");
    const role = within(form).getByLabelText(/^Role/) as HTMLSelectElement;
    expect([...role.options].map((o) => o.textContent)).toEqual([
      "Viewer",
      "Operator",
      "Technician",
      "Manager",
      "Admin",
    ]);
    expect(within(form).queryByText(VIEWER_HINT)).toBeNull();
    fireEvent.change(role, { target: { value: "viewer" } });
    expect(within(form).getByText(VIEWER_HINT)).toBeTruthy();
  });
});
