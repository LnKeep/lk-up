// Settings → Export follows the server's rule for money (contracts §118.5, §122.7, review M1): the files
// whose every row is a cost — Labour, Other costs, Costs by GL code — carry only the sites where the
// person sees costs. «All my sites» says so; a site where the person is an operator turns their
// buttons off (the server would answer 403); every other file stays as it was.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { MONEY_DATASETS } from "../lib/export.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ExportPage } from "../pages/settings/ExportPage.tsx";
import { createRig, SITE_1, SITE_2 } from "./sync-rig.tsx";

const SLOW = { timeout: 10_000 };
const ROUTES = (
  <Routes>
    <Route path="/settings/export" element={<ExportPage />} />
  </Routes>
);

beforeEach(async () => {
  await activateLocale("en");
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearSessionToken();
});

const MONEY_TITLES = ["Labour", "Other costs", "Costs by GL code"];
const OTHER_TITLES = ["Assets", "Work orders", "Parts", "Stock movements", "Vendor prices"];
const isOff = (name: string) =>
  (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;

describe("Settings → Export, money files (review M1)", { timeout: 60_000 }, () => {
  it("the money files are the ones whose every row is a cost", () => {
    expect([...MONEY_DATASETS].sort()).toEqual(["costs", "costs-by-gl", "labor"]);
  });

  it("a manager at one site and an operator at another: All my sites says money is only where they see it, and the operator site turns the money buttons off", async () => {
    const rig = await createRig(12301, {
      role: "manager",
      siteRoles: { [SITE_1]: "manager", [SITE_2]: "operator" },
    });
    render(<rig.App path="/settings/export">{ROUTES}</rig.App>);
    const filters = await screen.findByTestId("export-filters", {}, SLOW);
    const site = within(filters).getByLabelText("Site") as HTMLSelectElement;
    await waitFor(() => expect(site.options.length).toBeGreaterThanOrEqual(3), SLOW);

    // All my sites: the money files are offered, with the words that only some sites are in them
    for (const title of MONEY_TITLES) expect(isOff(`${title} as CSV`), title).toBe(false);
    expect(screen.getAllByText(/Only the sites where you see costs\./)).toHaveLength(3);

    // the operator's site: the three money files are off and say why; every other file is not
    fireEvent.change(site, { target: { value: SITE_2 } });
    await waitFor(() => expect(isOff("Labour as CSV")).toBe(true));
    for (const title of MONEY_TITLES) {
      for (const how of ["CSV", "JSON", "Excel"]) {
        expect(isOff(`${title} as ${how}`), `${title} as ${how}`).toBe(true);
      }
    }
    expect(screen.getAllByText(/You do not see costs at this site\./)).toHaveLength(3);
    for (const title of OTHER_TITLES) expect(isOff(`${title} as CSV`), title).toBe(false);

    // the manager's own site: everything is on, no word about the other site
    fireEvent.change(site, { target: { value: SITE_1 } });
    await waitFor(() => expect(isOff("Labour as CSV")).toBe(false));
    for (const title of MONEY_TITLES) expect(isOff(`${title} as CSV`), title).toBe(false);
    expect(screen.queryByText(/You do not see costs at this site\./)).toBeNull();
    expect(screen.queryByText(/Only the sites where you see costs\./)).toBeNull();
  });

  it("a manager at every site of theirs sees no such words", async () => {
    const rig = await createRig(12302, {
      role: "manager",
      siteRoles: { [SITE_1]: "manager", [SITE_2]: "technician" },
    });
    render(<rig.App path="/settings/export">{ROUTES}</rig.App>);
    const filters = await screen.findByTestId("export-filters", {}, SLOW);
    const site = within(filters).getByLabelText("Site") as HTMLSelectElement;
    await waitFor(() => expect(site.options.length).toBeGreaterThanOrEqual(3), SLOW);
    expect(screen.queryByText(/Only the sites where you see costs\./)).toBeNull();
    fireEvent.change(site, { target: { value: SITE_2 } });
    for (const title of MONEY_TITLES) expect(isOff(`${title} as CSV`), title).toBe(false);
  });
});
