import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AppShell } from "../components/AppShell.tsx";
import { NavIcon } from "../components/NavIcon.tsx";

function renderShell(extra: { sheetHead?: ReactNode; search?: ReactNode } = {}) {
  return render(
    <AppShell
      {...extra}
      brand={<a href="/">Brand</a>}
      navLabel="Main navigation"
      secondaryNavLabel="More options"
      moreLabel="More"
      closeLabel="Close"
      nav={
        <>
          <a href="/" aria-current="page">
            <NavIcon name="home" />
            <span>Home</span>
          </a>
          <a href="/work-orders">
            <NavIcon name="work-orders" />
            <span>Work orders</span>
          </a>
        </>
      }
      secondaryNav={
        <a href="/pm">
          <NavIcon name="pm" />
          <span>PM</span>
        </a>
      }
    >
      <h1>Content</h1>
    </AppShell>,
  );
}

describe("AppShell", () => {
  it("the More tab carries no count: the bell in the rail does (contracts §182.5)", () => {
    renderShell();
    expect(screen.queryByTestId("count-badge")).toBeNull();
    expect(screen.getByRole("button", { name: "More" }).textContent).toBe("More");
  });

  it("the sheet's head is the title «More» with Close, or `sheetHead` in its place (contracts §182.6)", () => {
    const { unmount } = renderShell();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(document.querySelector(".ui-shell__sheet-title")?.textContent).toBe("More");
    unmount();
    renderShell({ sheetHead: <span data-testid="me">Tom Becker · Manager</span> });
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const sheet = screen.getByRole("dialog", { name: "More" });
    expect(sheet.querySelector(".ui-shell__sheet-title")).toBeNull();
    const head = sheet.querySelector(".ui-shell__sheet-head");
    expect(head?.querySelector("[data-testid=me]")?.textContent).toBe("Tom Becker · Manager");
    expect(head?.querySelector(".ui-shell__sheet-close")?.textContent).toBe("Close");
  });

  it("`search` stands in the rail between the brand and the actions (contracts §182.5)", () => {
    render(
      <AppShell
        brand={<a href="/">Brand</a>}
        search={<input aria-label="Find anything" />}
        actions={<button type="button">Bell</button>}
      >
        <h1>Content</h1>
      </AppShell>,
    );
    const rail = document.querySelector(".ui-shell__rail");
    expect([...(rail?.children ?? [])].map((el) => el.className)).toEqual([
      "ui-shell__brand",
      "ui-shell__search",
      "ui-shell__actions",
    ]);
    expect(rail?.querySelector(".ui-shell__search input")).not.toBeNull();
  });

  it("renders the primary links in both the sidebar and the tab bar", () => {
    renderShell();
    const navs = screen.getAllByRole("navigation", { name: "Main navigation" });
    expect(navs).toHaveLength(2);
    for (const nav of navs) {
      expect(nav.querySelectorAll("a")).toHaveLength(2);
    }
  });

  it("opens the More sheet with the secondary links and closes it on Escape", () => {
    renderShell();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const dialog = screen.getByRole("dialog", { name: "More" });
    expect(dialog.querySelector('a[href="/pm"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: "More" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes the sheet when a link inside it is clicked", () => {
    renderShell();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const link = screen.getByRole("dialog").querySelector("a");
    if (!link) throw new Error("no link in the sheet");
    fireEvent.click(link);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("puts `tabs` in the phone bar and `moreNav` in the sheet, the sidebar keeps `nav`", () => {
    render(
      <AppShell
        brand={<a href="/">Brand</a>}
        navLabel="Main navigation"
        secondaryNavLabel="More options"
        nav={
          <>
            <a href="/">Home</a>
            <a href="/assets">Assets</a>
            <a href="/pm">PM</a>
          </>
        }
        secondaryNav={<a href="/sync">Sync</a>}
        tabs={
          <>
            <a href="/">Home</a>
            <a href="/scan" className="ui-shell__tab-scan">
              Scan
            </a>
          </>
        }
        moreNav={
          <>
            <a href="/pm">PM</a>
            <a href="/sync">Sync</a>
          </>
        }
      >
        <h1>Content</h1>
      </AppShell>,
    );
    const [sidebar, bar] = screen.getAllByRole("navigation", { name: "Main navigation" });
    expect([...(sidebar?.querySelectorAll("a") ?? [])].map((a) => a.textContent)).toEqual([
      "Home",
      "Assets",
      "PM",
    ]);
    expect([...(bar?.querySelectorAll("a") ?? [])].map((a) => a.textContent)).toEqual([
      "Home",
      "Scan",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const sheet = screen.getByRole("dialog", { name: "More" });
    expect([...sheet.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["PM", "Sync"]);
  });
  it("`back` takes the brand's place in the rail on a phone; the brand stays in the markup for a desktop", () => {
    render(
      <AppShell brand={<a href="/">Brand</a>} back={<button type="button">Work orders</button>}>
        <h1>Content</h1>
      </AppShell>,
    );
    const rail = document.querySelector(".ui-shell__rail");
    expect(rail?.querySelector(".ui-shell__back")?.textContent).toBe("Work orders");
    expect(rail?.querySelector(".ui-shell__brand--behind-back")?.textContent).toBe("Brand");
  });

  it("without `back` the brand is alone", () => {
    renderShell();
    expect(document.querySelector(".ui-shell__back")).toBeNull();
    expect(document.querySelector(".ui-shell__brand--behind-back")).toBeNull();
  });

  it('`width="narrow"` marks <main> for a record or a form; without it <main> is unmarked (contracts §188.5)', () => {
    const { unmount } = render(
      <AppShell brand={<a href="/">Brand</a>} width="narrow">
        <h1>Record</h1>
      </AppShell>,
    );
    expect(document.querySelector("main")?.getAttribute("data-width")).toBe("narrow");
    unmount();
    render(
      <AppShell brand={<a href="/">Brand</a>}>
        <h1>List</h1>
      </AppShell>,
    );
    expect(document.querySelector("main")?.hasAttribute("data-width")).toBe(false);
  });

  describe("a controlled More sheet (contracts §182.3)", () => {
    const shell = (moreOpen: boolean, onMoreOpenChange: (open: boolean) => void) => (
      <AppShell
        brand={<a href="/">Brand</a>}
        navLabel="Main navigation"
        moreLabel="More"
        closeLabel="Close"
        nav={<a href="/">Home</a>}
        secondaryNav={<a href="/pm">PM</a>}
        moreOpen={moreOpen}
        onMoreOpenChange={onMoreOpenChange}
      >
        <h1>Content</h1>
      </AppShell>
    );

    it("is open when `moreOpen` says so and asks the owner to close it", () => {
      const onChange = vi.fn();
      render(shell(true, onChange));
      expect(screen.getByRole("dialog", { name: "More" })).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onChange).toHaveBeenCalledWith(false);
      // still open: the owner decides
      expect(screen.getByRole("dialog", { name: "More" })).toBeTruthy();
    });

    it("the More tab asks to open it and does not open it by itself", () => {
      const onChange = vi.fn();
      render(shell(false, onChange));
      fireEvent.click(screen.getByRole("button", { name: "More" }));
      expect(onChange).toHaveBeenCalledWith(true);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("follows the owner when it opens and closes", () => {
      const { rerender } = render(shell(false, () => undefined));
      expect(screen.queryByRole("dialog")).toBeNull();
      rerender(shell(true, () => undefined));
      expect(screen.getByRole("dialog", { name: "More" })).toBeTruthy();
      rerender(shell(false, () => undefined));
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });
});
