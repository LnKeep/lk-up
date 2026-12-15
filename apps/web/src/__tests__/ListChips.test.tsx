// The chips of the lists (contracts §186.3): `filterChip`, the toggle behind a chip, and the row —
// a group of pressed buttons or a tablist, the count in the name, a test id per chip.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { filterChip } from "../components/list/chips.ts";
import { ListChips } from "../components/list/ListChips.tsx";
import { EMPTY_QUERY, filterValues, withFilter } from "../lib/list-query.ts";

describe("filterChip (contracts §186.3)", () => {
  it("is on when the field holds exactly the values, and a tap switches it off", () => {
    const off = filterChip(EMPTY_QUERY, "due", ["overdue"]);
    expect(off.active).toBe(false);
    expect(filterValues(off.next, "due")).toEqual(["overdue"]);
    const on = filterChip(off.next, "due", ["overdue"]);
    expect(on.active).toBe(true);
    expect(filterValues(on.next, "due")).toEqual([]);
    expect(on.next.filters).toEqual({});
  });

  it("another value of the field is a different chip: it replaces, it does not add", () => {
    const query = withFilter(EMPTY_QUERY, "due", ["today"]);
    const overdue = filterChip(query, "due", ["overdue"]);
    expect(overdue.active).toBe(false);
    expect(filterValues(overdue.next, "due")).toEqual(["overdue"]);
    // two values on is no chip's state
    const both = withFilter(EMPTY_QUERY, "status", ["open", "on_hold"]);
    expect(filterChip(both, "status", ["on_hold"]).active).toBe(false);
    expect(filterChip(both, "status", ["on_hold", "open"]).active).toBe(true);
  });

  it("with no values it is on while the field is unset, and a tap leaves it unset", () => {
    expect(filterChip(EMPTY_QUERY, "assignee", []).active).toBe(true);
    const mine = withFilter(EMPTY_QUERY, "assignee", ["me"]);
    const all = filterChip(mine, "assignee", []);
    expect(all.active).toBe(false);
    expect(filterValues(all.next, "assignee")).toEqual([]);
  });

  it("leaves the rest of the query alone", () => {
    const query = { ...withFilter(EMPTY_QUERY, "priority", ["high"]), q: "pump" };
    const next = filterChip(query, "due", ["overdue"]).next;
    expect(next.q).toBe("pump");
    expect(filterValues(next, "priority")).toEqual(["high"]);
  });
});

describe("ListChips (contracts §186.3)", () => {
  it("is a group of buttons that are pressed or not, with the count in the name", () => {
    const onMine = vi.fn();
    const onOverdue = vi.fn();
    render(
      <ListChips
        label="Which work orders"
        testId="wo-scope"
        items={[
          { key: "mine", label: "Mine", active: true, onSelect: onMine },
          { key: "overdue", label: "Overdue", count: 2, active: false, onSelect: onOverdue },
        ]}
      />,
    );
    const group = screen.getByRole("group", { name: "Which work orders" });
    expect(screen.getByTestId("wo-scope").contains(group)).toBe(true);
    const mine = within(group).getByRole("button", { name: "Mine" });
    expect(mine.getAttribute("aria-pressed")).toBe("true");
    expect(mine.getAttribute("data-testid")).toBe("list-chip-mine");
    const overdue = within(group).getByRole("button", { name: /^Overdue/ });
    expect(overdue.getAttribute("aria-pressed")).toBe("false");
    expect(overdue.textContent).toBe("Overdue2");
    fireEvent.click(overdue);
    expect(onOverdue).toHaveBeenCalledOnce();
    expect(onMine).not.toHaveBeenCalled();
  });

  it("several chips may be on", () => {
    render(
      <ListChips
        label="Filter"
        items={[
          { key: "a", label: "A", active: true, onSelect: () => undefined },
          { key: "b", label: "B", active: true, onSelect: () => undefined },
        ]}
      />,
    );
    expect(screen.getByTestId("list-chips")).toBeTruthy();
    expect(screen.getAllByRole("button", { pressed: true })).toHaveLength(2);
  });

  it("is a tablist of tabs for the Requests rows, with the ids and the panel they switch", () => {
    render(
      <ListChips
        role="tablist"
        label="Request status"
        controls="req-tabpanel"
        items={[
          {
            key: "new",
            id: "req-tab-new",
            label: "New",
            count: 3,
            active: true,
            onSelect: vi.fn(),
          },
          {
            key: "remark",
            id: "req-tab-remark",
            label: "Remarks",
            active: false,
            testId: "remarks-tab",
            onSelect: vi.fn(),
          },
        ]}
      />,
    );
    const tabs = screen.getByRole("tablist", { name: "Request status" });
    const news = within(tabs).getByRole("tab", { name: /^New/ });
    expect(news.getAttribute("aria-selected")).toBe("true");
    expect(news.getAttribute("aria-controls")).toBe("req-tabpanel");
    expect(news.id).toBe("req-tab-new");
    expect(news.textContent).toBe("New3");
    const remarks = within(tabs).getByRole("tab", { name: "Remarks" });
    expect(remarks.getAttribute("aria-selected")).toBe("false");
    expect(remarks.getAttribute("data-testid")).toBe("remarks-tab");
    expect(screen.queryByRole("button", { pressed: true })).toBeNull();
  });

  it("carries a tail at the end of the same row", () => {
    render(
      <ListChips
        label="Filter"
        items={[{ key: "a", label: "A", active: false, onSelect: () => undefined }]}
        tail={<ul aria-label="Active filters" />}
      />,
    );
    const row = screen.getByTestId("list-chips");
    expect(within(row).getByRole("list", { name: "Active filters" })).toBeTruthy();
  });
});
