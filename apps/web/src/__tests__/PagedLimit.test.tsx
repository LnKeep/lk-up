// Contracts §182.1: a list keeps the window it had under its history entry, so Back finds the rows
// it had scrolled past; a new entry (a filter replaces the URL) opens at the first page.

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAGE_SIZE, usePaged } from "../components/list/hooks.ts";

const ROWS = Array.from({ length: 450 }, (_, i) => i);

function List({ resetKey = "q=" }: { resetKey?: string }) {
  const paged = usePaged(ROWS, resetKey);
  return (
    <>
      <p data-testid="shown">{paged.shown.length}</p>
      <button type="button" onClick={paged.more}>
        more
      </button>
    </>
  );
}

const at = (key: string, resetKey?: string) => (
  <MemoryRouter initialEntries={[{ pathname: "/work-orders", key }]}>
    <List resetKey={resetKey} />
  </MemoryRouter>
);

const shown = () => screen.getByTestId("shown").textContent;

afterEach(() => vi.restoreAllMocks());

describe("usePaged keeps its window under the history entry (contracts §182.1)", () => {
  it("opens at the first page, and Show more adds a hundred", () => {
    render(at("e1"));
    expect(shown()).toBe(String(PAGE_SIZE));
    fireEvent.click(screen.getByRole("button", { name: "more" }));
    expect(shown()).toBe(String(PAGE_SIZE * 2));
  });

  it("coming back to the same entry finds the rows it had", () => {
    const first = render(at("e1"));
    fireEvent.click(screen.getByRole("button", { name: "more" }));
    fireEvent.click(screen.getByRole("button", { name: "more" }));
    expect(shown()).toBe("300");
    first.unmount();
    render(at("e1"));
    expect(shown()).toBe("300");
    expect(sessionStorage.getItem("lkup.paged.e1")).not.toBeNull();
  });

  it("another entry, or the same entry under another query, starts at the first page", () => {
    const first = render(at("e1"));
    fireEvent.click(screen.getByRole("button", { name: "more" }));
    first.unmount();
    const other = render(at("e2"));
    expect(shown()).toBe(String(PAGE_SIZE));
    other.unmount();
    render(at("e1", "q=pump"));
    expect(shown()).toBe(String(PAGE_SIZE));
  });

  it("works with storage blocked: the first page, no crash", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    render(at("e1"));
    expect(shown()).toBe(String(PAGE_SIZE));
    fireEvent.click(screen.getByRole("button", { name: "more" }));
    expect(shown()).toBe(String(PAGE_SIZE * 2));
  });
});
