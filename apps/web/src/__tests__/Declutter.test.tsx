// The phone layouts of contracts §138: the page header's essential description (§138.1), the
// compact filter bar below 900 px (§138.2, §186.2: Views and Sort inside the Filter sheet, the
// exports and the page's own rows inside the ⋯ sheet, the caption, no Clear chip, the × chips at
// the end of the chips row), the nearest day of the calendar (§138.4) and the work order list's
// empty state with a way out (§138.4).

import { PageHeader } from "@lkup/ui";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nearestDay } from "../components/calendar/nearest.ts";
import { COMPACT_BAR_MAX_WIDTH } from "../components/list/FilterBar.tsx";
import { activateLocale } from "../i18n.ts";
import { addDays } from "../lib/lists/dates.ts";
import { clearSessionToken } from "../lib/session.ts";
import { dateInZone, endOfDayMs } from "../lib/wo-form.ts";
import { CalendarPage } from "../pages/CalendarPage.tsx";
import { WorkOrdersPage } from "../pages/WorkOrdersPage.tsx";
import { createRig, type Rig, seedWorkOrder } from "./sync-rig.tsx";

const SLOW = { timeout: 10_000 };

/**
 * jsdom has no `matchMedia`: this one says «compact» for the filter bar's query (and, with
 * `every`, for any max-width query — the calendar's agenda breakpoint too) and nothing else.
 */
function phoneScreen(on: boolean, every = false): void {
  const g = globalThis as { matchMedia?: unknown };
  g.matchMedia = (query: string) => ({
    matches:
      on &&
      (every ? query.includes("max-width") : query === `(max-width: ${COMPACT_BAR_MAX_WIDTH}px)`),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
}

function page(rig: Rig, path: string) {
  return render(
    <rig.App path={path}>
      <WorkOrdersPage />
    </rig.App>,
  );
}

const rows = () =>
  within(screen.getByRole("table", { name: "Work orders" }))
    .getAllByRole("row")
    .slice(1);

describe("PageHeader on a phone (contracts §138.1)", () => {
  it("marks an essential description so the phone keeps it", () => {
    render(<PageHeader title="Trust" description="Install the certificate." essential />);
    expect(screen.getByText("Install the certificate.").className).toContain(
      "ui-page-header__desc--essential",
    );
  });

  it("an ordinary description carries no mark", () => {
    render(<PageHeader title="Parts" description="Spare parts with their stock." />);
    expect(screen.getByText("Spare parts with their stock.").className).not.toContain("essential");
  });
});

describe("nearestDay (contracts §138.4)", () => {
  const shown = new Set(["2026-10-19", "2026-10-20", "2026-10-21"]);

  it("the closest day outside the shown ones, by calendar distance", () => {
    const days = ["2026-10-20", "2026-10-25", "2026-10-15", null, "2026-11-30"];
    expect(nearestDay(days, "2026-10-19", shown)).toBe("2026-10-15");
    expect(nearestDay(days, "2026-10-21", shown)).toBe("2026-10-25");
  });

  it("the earlier one when two are as near; null when nothing qualifies", () => {
    expect(nearestDay(["2026-10-17", "2026-10-23"], "2026-10-20", shown)).toBe("2026-10-17");
    expect(nearestDay(["2026-10-20", null, "not a day"], "2026-10-20", shown)).toBeNull();
    expect(nearestDay([], "2026-10-20", shown)).toBeNull();
  });
});

describe("the filter bar and the empty state below 900 px (contracts §138.2, §138.4, §186.2)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    phoneScreen(false);
    (globalThis as { matchMedia?: unknown }).matchMedia = undefined;
    clearSessionToken();
  });

  it("one line, Views and Sort in the Filter sheet, the exports in the ⋯ sheet, no Clear chip", async () => {
    phoneScreen(true);
    const rig = await createRig(5801, "technician");
    await seedWorkOrder(rig, { title: "Mine", assignee_id: rig.person.actor_id });
    await seedWorkOrder(rig, { title: "Theirs", priority: "high" });
    page(rig, "/work-orders?priority=high");
    await waitFor(() => expect(rows()).toHaveLength(1), SLOW);
    const bar = screen.getByTestId("filter-bar");
    expect(bar.className).toContain("list-bar--compact");
    // the bar itself: no Views, no Sort, no exports
    expect(within(bar).queryByRole("button", { name: "Views" })).toBeNull();
    expect(within(bar).queryByLabelText("Sort")).toBeNull();
    expect(within(bar).queryByTestId("export-csv")).toBeNull();
    // the priority chip, without Clear, at the end of the chips row; the search is still a labelled box
    const chips = within(bar).getByRole("list", { name: "Active filters" });
    expect(
      within(chips)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Priority: High×"]);
    const row = within(bar).getByTestId("wo-scope");
    expect(row.lastElementChild).toBe(chips);
    expect(within(bar).queryByTestId("clear-filters")).toBeNull();
    // the count is a caption under the row (Mine is lit, so nothing matches): «0 work orders · …»
    const caption = within(bar).getByTestId("list-count");
    expect(caption.textContent).toBe("0 work orders · Status, then priority");
    expect(caption.getAttribute("aria-live")).toBe("polite");
    expect(within(caption).getByTestId("wo-count").textContent).toBe("0 work orders");
    expect(within(bar).getByRole("searchbox", { name: "Search" })).toBeTruthy();
    // Filter: Views and Sort on top of the fields
    fireEvent.click(within(bar).getByTestId("filter-button"));
    const sheet = screen.getByRole("dialog", { name: "Filters" });
    expect(within(sheet).getByRole("button", { name: "Views" })).toBeTruthy();
    expect(within(sheet).getByLabelText("Sort")).toBeTruthy();
    expect(within(sheet).getByRole("checkbox", { name: "High" })).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Done" }));
    // ⋯: the exports
    const dots = within(bar).getByTestId("list-more");
    expect(dots.getAttribute("aria-label")).toBe("More");
    fireEvent.click(dots);
    const more = screen.getByTestId("list-more-sheet");
    expect(within(more).getByTestId("export-csv")).toBeTruthy();
    expect(within(more).getByTestId("list-pdf")).toBeTruthy();
    // a technician has no Import CSV
    expect(within(more).queryByTestId("menu-import")).toBeNull();
  });

  it("the caption names a chosen sort in the words of the Sort select", async () => {
    phoneScreen(true);
    const rig = await createRig(5805, "technician");
    await seedWorkOrder(rig, { title: "One" });
    page(rig, "/work-orders?sort=-priority");
    await waitFor(() => expect(rows()).toHaveLength(1), SLOW);
    expect(screen.getByTestId("list-count").textContent).toBe(
      "1 work order · Priority, descending",
    );
  });

  it("a manager's Import CSV is a row of the ⋯ sheet; a choice closes the sheet first", async () => {
    phoneScreen(true);
    const rig = await createRig(5804, "manager");
    await seedWorkOrder(rig, { title: "One" });
    page(rig, "/work-orders");
    await waitFor(() => expect(rows()).toHaveLength(1), SLOW);
    fireEvent.click(screen.getByTestId("list-more"));
    const more = screen.getByTestId("list-more-sheet");
    // the exports first, the page's own row under a hairline
    expect(within(more).getByTestId("export-csv")).toBeTruthy();
    const item = within(more).getByTestId("menu-import");
    expect(item.textContent).toBe("Import CSV");
    fireEvent.click(item);
    expect(screen.queryByTestId("list-more-sheet")).toBeNull();
  });

  it("the empty state offers Reset filters when narrowed, Show all when Mine has nothing", async () => {
    const rig = await createRig(5802, "technician");
    await seedWorkOrder(rig, { title: "Theirs", priority: "low" });
    page(rig, "/work-orders?priority=high");
    const empty = await screen.findByTestId("list-empty", {}, SLOW);
    expect(empty.textContent).toContain("No work order matches these filters.");
    fireEvent.click(within(empty).getByTestId("empty-reset"));
    await waitFor(() => expect(rows()).toHaveLength(1), SLOW);
    // Mine with nothing assigned: Show all
    fireEvent.click(screen.getByRole("button", { name: "Mine" }));
    const mine = await screen.findByTestId("list-empty", {}, SLOW);
    expect(mine.textContent).toContain("Nothing assigned to you yet.");
    fireEvent.click(within(mine).getByTestId("empty-show-all"));
    await waitFor(() => expect(rows()).toHaveLength(1), SLOW);
    expect(screen.getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("the phone's agenda with nothing in its days (contracts §138.4)", () => {
  const ZONE = "UTC";
  /** Monday two weeks from now and the day `n` after it (nothing there is overdue). */
  const weekDay = (n: number) => {
    const t = dateInZone(Date.now(), ZONE);
    const weekday = (new Date(`${t}T12:00:00Z`).getUTCDay() + 6) % 7;
    return addDays(t, 14 + n - weekday);
  };
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    (globalThis as { matchMedia?: unknown }).matchMedia = undefined;
    clearSessionToken();
  });

  it("says so once and Go to the nearest work order jumps to its week", async () => {
    phoneScreen(true, true);
    const rig = await createRig(5803, "technician");
    const far = weekDay(21);
    await seedWorkOrder(rig, { title: "Far away", due_at: endOfDayMs(far, ZONE) as number });
    render(
      <rig.App path={`/calendar?day=${weekDay(0)}`}>
        <CalendarPage />
      </rig.App>,
    );
    const empty = await screen.findByText("Nothing planned in these days.", {}, SLOW);
    expect(empty).toBeTruthy();
    const jump = screen.getByTestId("cal-nearest");
    expect(jump.textContent).toBe("Go to the nearest work order");
    fireEvent.click(jump);
    await waitFor(() => expect(screen.queryByTestId("cal-nearest")).toBeNull(), SLOW);
    await waitFor(() => expect(screen.getByText("Far away")).toBeTruthy(), SLOW);
  });
});
