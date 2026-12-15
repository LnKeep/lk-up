import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { PageMenu, type PageMenuItem } from "../components/PageMenu.tsx";

function items(onSelect: () => void = () => undefined): PageMenuItem[] {
  return [
    { key: "edit", label: "Edit", onSelect },
    { key: "pdf", label: "PDF", onSelect, testId: "wo-pdf" },
    { key: "delete", label: "Delete…", onSelect, destructive: true },
    { key: "locked", label: "Locked", onSelect, disabled: true },
  ];
}

describe("PageMenu", () => {
  it("is a closed «⋯» button until it is pressed", () => {
    render(<PageMenu items={items()} label="More actions" />);
    const button = screen.getByTestId("page-menu");
    expect(button.getAttribute("aria-label")).toBe("More actions");
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens a menu of rows named by `testId` (`menu-<key>` unless the item says otherwise)", () => {
    render(<PageMenu items={items()} label="More actions" testId="rail-menu" />);
    fireEvent.click(screen.getByTestId("rail-menu"));
    const menu = screen.getByRole("menu", { name: "More actions" });
    expect(menu.getAttribute("data-testid")).toBe("rail-menu-sheet");
    expect(screen.getByTestId("rail-menu").getAttribute("aria-expanded")).toBe("true");
    const rows = within(menu).getAllByRole("menuitem");
    expect(rows.map((row) => row.textContent)).toEqual(["Edit", "PDF", "Delete…", "Locked"]);
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
      "menu-edit",
      "wo-pdf",
      "menu-delete",
      "menu-locked",
    ]);
    expect(rows[2]?.className).toContain("ui-page-menu__item--destructive");
    expect((rows[3] as HTMLButtonElement).disabled).toBe(true);
  });

  it("a choice closes the menu and then calls onSelect once; a disabled row does nothing", () => {
    const onSelect = vi.fn();
    render(<PageMenu items={items(onSelect)} label="More actions" />);
    fireEvent.click(screen.getByTestId("page-menu"));
    fireEvent.click(screen.getByTestId("menu-locked"));
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("wo-pdf"));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("a dialog the item opens is not under the menu: the menu is gone when it shows", () => {
    function Page() {
      const [dialog, setDialog] = useState(false);
      return (
        <>
          <PageMenu
            label="More actions"
            items={[{ key: "history", label: "History", onSelect: () => setDialog(true) }]}
          />
          {dialog ? <div role="dialog">History</div> : null}
        </>
      );
    }
    render(<Page />);
    fireEvent.click(screen.getByTestId("page-menu"));
    fireEvent.click(screen.getByTestId("menu-history"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("Escape and the backdrop close it without choosing, and focus returns to the button", () => {
    const onSelect = vi.fn();
    const { container } = render(<PageMenu items={items(onSelect)} label="More actions" />);
    const button = screen.getByTestId("page-menu");
    fireEvent.click(button);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    fireEvent.click(button);
    const backdrop = container.querySelector(".ui-page-menu__backdrop");
    if (!backdrop) throw new Error("no backdrop");
    fireEvent.click(backdrop);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("the first row takes the focus and the arrow keys walk the rows that can be chosen", () => {
    render(<PageMenu items={items()} label="More actions" />);
    fireEvent.click(screen.getByTestId("page-menu"));
    const menu = screen.getByRole("menu");
    expect(document.activeElement).toBe(screen.getByTestId("menu-edit"));
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId("wo-pdf"));
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId("menu-delete"));
    fireEvent.keyDown(menu, { key: "ArrowDown" }); // the disabled row is skipped
    expect(document.activeElement).toBe(screen.getByTestId("menu-edit"));
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByTestId("menu-delete"));
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(screen.getByTestId("menu-edit"));
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(screen.getByTestId("menu-delete"));
  });

  it("Tab leaves the menu closed behind it", () => {
    render(<PageMenu items={items()} label="More actions" />);
    fireEvent.click(screen.getByTestId("page-menu"));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
