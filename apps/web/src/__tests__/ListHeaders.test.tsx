// The list pages' headers below 900 px (contracts §186.1, §186.2, §186.4): one main button beside
// the title with its full name as `aria-label` (the visible word is short on a phone), the other
// buttons as rows of the bar's ⋯, and — where the page shows no bar — handed to the page header's
// menu, each `narrowOnly`, for the shell's rail. jsdom has no `matchMedia`: every max-width
// query says «yes» here, so the phone's short labels and the compact bar are both on.

import { testkit } from "@lkup/sync";
import { type PageMenuItem, PageMenuSink } from "@lkup/ui";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { Route } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { AssetsPage } from "../pages/AssetsPage.tsx";
import { DocumentsPage } from "../pages/DocumentsPage.tsx";
import { PartsPage } from "../pages/PartsPage.tsx";
import { PmPage } from "../pages/PmPage.tsx";
import { ProceduresPage } from "../pages/ProceduresPage.tsx";
import { PurchaseOrdersPage } from "../pages/PurchaseOrdersPage.tsx";
import { RequestsPage } from "../pages/RequestsPage.tsx";
import { PeoplePage } from "../pages/settings/PeoplePage.tsx";
import { ToolsPage } from "../pages/ToolsPage.tsx";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { createAdminRig } from "./admin-rig.tsx";
import { createRig, type Rig, SITE_1, seedWorkOrder } from "./sync-rig.tsx";

const { pushAccepted } = testkit;
const SLOW = { timeout: 10_000 };

function narrowScreen(): void {
  (globalThis as { matchMedia?: unknown }).matchMedia = (query: string) => ({
    matches: query.includes("max-width"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
}

/** A record created by the stand's system admin, pulled into the rig. */
async function seed(rig: Rig, entity: string, payload: Record<string, unknown>): Promise<string> {
  const { system } = rig.stand;
  const id = system.newId();
  await pushAccepted(rig.authority, system, [await system.op(entity, id, "create", payload)]);
  rig.clock.advance(1000);
  await rig.loop.syncNow();
  return id;
}

/** The page inside a frame that takes the page menu, as the shell does below 900 px. */
function open(rig: Rig, path: string, page: ReactElement) {
  const sink = { set: vi.fn(), label: "More actions" };
  render(
    <rig.App path={path}>
      <PageMenuSink.Provider value={sink}>{page}</PageMenuSink.Provider>
    </rig.App>,
  );
  return {
    /** What the header last handed to the rail (none: the bar carries the rows). */
    handedOver(): PageMenuItem[] {
      const given = sink.set.mock.calls.map((c) => c[0] as PageMenuItem[] | null);
      return given.filter((items): items is PageMenuItem[] => items !== null).at(-1) ?? [];
    },
  };
}

/** The header holds one control; it is named in full and reads short. */
function expectOnePrimary(label: string, short: string, testId?: string): HTMLElement {
  const primary = screen.getByTestId("header-primary");
  const controls = primary.querySelectorAll("a, button");
  expect(controls).toHaveLength(1);
  const control = controls[0] as HTMLElement;
  expect(control.getAttribute("aria-label")).toBe(label);
  expect(control.textContent).toBe(short);
  if (testId) expect(control.getAttribute("data-testid")).toBe(testId);
  const role = control.tagName === "A" ? "link" : "button";
  expect(within(primary).getByRole(role, { name: label })).toBe(control);
  return control;
}

/** The rows of the bar's ⋯ sheet, by test id. */
function sheetRows(): string[] {
  fireEvent.click(screen.getByTestId("list-more"));
  const sheet = screen.getByTestId("list-more-sheet");
  const rows = [...sheet.querySelectorAll(".list-more__item")].map((r) =>
    r.getAttribute("data-testid"),
  );
  return rows as string[];
}

beforeEach(async () => {
  await activateLocale("en");
  narrowScreen();
});

afterEach(() => {
  (globalThis as { matchMedia?: unknown }).matchMedia = undefined;
  clearSessionToken();
});

describe("the list headers below 900 px (contracts §186.1)", { timeout: 60_000 }, () => {
  it("Work orders: New work order alone; Import CSV is a row of the bar's ⋯", async () => {
    const rig = await createRig(5901, "manager");
    await seedWorkOrder(rig, { title: "One" });
    const frame = open(rig, "/work-orders", <WorkOrdersPage />);
    await screen.findByRole("table", { name: "Work orders" }, SLOW);
    const link = expectOnePrimary("New work order", "New");
    expect(link.getAttribute("href")).toBe("/work-orders/new");
    // Import CSV is in the wide slot (CSS hides it below 900), never in the primary one
    const wide = document.querySelector(".ui-page-header__wide") as HTMLElement;
    expect(within(wide).getByRole("link", { name: "Import CSV" })).toBeTruthy();
    expect(sheetRows()).toEqual(["menu-import"]);
    expect(
      within(screen.getByTestId("list-more-sheet")).getByRole("button", { name: "Import CSV" }),
    ).toBeTruthy();
    // one ⋯ per list: the bar's; the header hands nothing to the rail
    expect(frame.handedOver()).toEqual([]);
  });

  it("Work orders: an empty list hands Import CSV to the page menu, narrow only", async () => {
    const rig = await createRig(5902, "manager");
    const frame = open(rig, "/work-orders", <WorkOrdersPage />);
    await screen.findByText("No work orders yet", {}, SLOW);
    expectOnePrimary("New work order", "New");
    await waitFor(() =>
      expect(frame.handedOver().map((i) => [i.key, i.label, i.narrowOnly])).toEqual([
        ["import", "Import CSV", true],
      ]),
    );
    expect(screen.queryByTestId("filter-bar")).toBeNull();
  });

  it("Assets: Add asset alone, no Scan row, the rest in the ⋯", async () => {
    const rig = await createRig(5903, "manager");
    await seed(rig, "asset", { site_id: SITE_1, name: "Press", code: "P-1" });
    open(rig, "/assets", <AssetsPage />);
    await screen.findByTestId("asset-view", {}, SLOW);
    const link = expectOnePrimary("Add asset", "Add");
    expect(link.getAttribute("href")).toBe("/assets/new");
    expect(screen.queryByTestId("asset-scan")).toBeNull();
    expect(sheetRows()).toEqual(["menu-add-location", "menu-import", "menu-labels"]);
  });

  it("Assets: the Components view has no bar, so the page menu carries the rows", async () => {
    const rig = await createRig(5904, "manager");
    await seed(rig, "asset", { site_id: SITE_1, name: "Press", code: "P-1" });
    const frame = open(rig, "/assets", <AssetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Components" }, SLOW));
    await waitFor(() => expect(frame.handedOver().length).toBeGreaterThan(0));
    expect(frame.handedOver().map((i) => [i.key, i.narrowOnly])).toEqual([
      ["add-location", true],
      ["import", true],
      ["labels", true],
    ]);
    expect(screen.queryByTestId("filter-bar")).toBeNull();
    // the chips still stand where the bar would be
    expect(screen.getByTestId("asset-view")).toBeTruthy();
  });

  it("Parts: Add part alone for a manager, the rest in the ⋯; a technician has none", async () => {
    const rig = await createRig(5905, "manager");
    await seed(rig, "part", { site_id: SITE_1, name: "Bearing", code: "P-1", unit: "pc" });
    open(rig, "/parts", <PartsPage />);
    await screen.findByTestId("parts-filter", {}, SLOW);
    const link = expectOnePrimary("Add part", "Add");
    expect(link.getAttribute("href")).toBe("/parts/new");
    // Reorder everything below min… (§186.4) closes the list of rows
    expect(sheetRows()).toEqual([
      "menu-import",
      "menu-labels",
      "parts-pos",
      "parts-counts",
      "parts-reorder-all",
    ]);
  });

  it("Parts: a technician has no main button; Purchase orders and Counts are behind the ⋯", async () => {
    const rig = await createRig(5906, "technician");
    await seed(rig, "part", { site_id: SITE_1, name: "Bearing", code: "P-1", unit: "pc" });
    open(rig, "/parts", <PartsPage />);
    await screen.findByTestId("parts-filter", {}, SLOW);
    expect(screen.queryByTestId("header-primary")).toBeNull();
    expect(sheetRows()).toEqual(["parts-pos", "parts-counts", "parts-reorder-all"]);
  });

  it("Parts: with no part the page menu carries the rows", async () => {
    const rig = await createRig(5907, "manager");
    const frame = open(rig, "/parts", <PartsPage />);
    await screen.findByText("No parts yet", {}, SLOW);
    expectOnePrimary("Add part", "Add");
    await waitFor(() =>
      expect(frame.handedOver().map((i) => [i.key, i.narrowOnly])).toEqual([
        ["import", true],
        ["pos", true],
        ["counts", true],
      ]),
    );
  });

  it("Requests: Report a problem alone, short on a phone", async () => {
    const rig = await createRig(5908, "technician");
    open(rig, "/requests", <RequestsPage />);
    await screen.findByTestId("report-problem", {}, SLOW);
    const link = expectOnePrimary("Report a problem", "Report", "report-problem");
    expect(link.getAttribute("href")).toBe("/requests/new");
    // the Requests | Remarks switch stays a tablist where the page shows no bar
    expect(screen.getByRole("tablist", { name: "Requests or remarks" })).toBeTruthy();
  });

  it("PM: New schedule alone; an empty list hands Import CSV to the page menu", async () => {
    const rig = await createRig(5909, "manager");
    const frame = open(rig, "/pm", <PmPage />);
    await screen.findByText("No schedules yet", {}, SLOW);
    expectOnePrimary("New schedule", "New");
    await waitFor(() =>
      expect(frame.handedOver().map((i) => [i.key, i.narrowOnly])).toEqual([["import", true]]),
    );
  });

  it("Documents, Procedures, Tools and Purchase orders: one main button each", async () => {
    const rig = await createRig(5910, "manager");
    const docs = open(rig, "/documents", <DocumentsPage />);
    await screen.findByText("No documents yet", {}, SLOW);
    expectOnePrimary("Add document", "Add");
    expect(docs.handedOver()).toEqual([]);
    cleanup();

    open(rig, "/procedures", <ProceduresPage />);
    await screen.findByTestId("filter-bar", {}, SLOW);
    expectOnePrimary("New procedure", "New");
    cleanup();

    open(rig, "/tools", <ToolsPage />);
    await screen.findByTestId("tool-add", {}, SLOW);
    expectOnePrimary("Add tool", "Add", "tool-add");
    cleanup();

    open(rig, "/purchase-orders", <PurchaseOrdersPage />);
    await screen.findByTestId("po-new", {}, SLOW);
    expectOnePrimary("New purchase order", "New", "po-new");
  });

  it("People: Add person alone; Import CSV goes to the page menu (the page has no bar)", async () => {
    const rig = await createAdminRig(5911);
    const sink = { set: vi.fn(), label: "More actions" };
    render(
      <rig.App
        path="/settings/people"
        routes={
          <Route
            path="/settings/people"
            element={
              <PageMenuSink.Provider value={sink}>
                <PeoplePage />
              </PageMenuSink.Provider>
            }
          />
        }
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "People" }, SLOW);
    expectOnePrimary("Add person", "Add");
    await waitFor(() => expect(sink.set).toHaveBeenCalled());
    const items = sink.set.mock.calls.map((c) => c[0] as PageMenuItem[] | null).filter(Boolean);
    expect((items.at(-1) as PageMenuItem[]).map((i) => [i.key, i.narrowOnly])).toEqual([
      ["import", true],
    ]);
  });
});
