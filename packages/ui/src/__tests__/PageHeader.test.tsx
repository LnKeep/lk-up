import { fireEvent, render, screen, within } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  PageHeader,
  PageHeaderAside,
  PageHeaderCrumbs,
  PageMenuSink,
  type PageMenuSinkValue,
} from "../components/PageHeader.tsx";
import type { PageMenuItem } from "../components/PageMenu.tsx";

const CRUMBS = {
  label: "Breadcrumb",
  links: [
    { key: "a", node: <a href="/assets">Assets</a> },
    { key: "b", node: <a href="/locations/1">Hall A</a> },
  ],
};

function withSink(children: ReactNode, set: PageMenuSinkValue["set"]) {
  return (
    <PageMenuSink.Provider value={{ set, label: "More actions" }}>{children}</PageMenuSink.Provider>
  );
}

describe("PageHeader", () => {
  it("shows the title, label, description and actions as before", () => {
    render(
      <PageHeader
        title="Pumps"
        label="Plant"
        description="Every pump."
        actions={<button type="button">New</button>}
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Pumps" })).toBeTruthy();
    expect(screen.getByText("Plant")).toBeTruthy();
    expect(screen.getByText("Every pump.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "New" })).toBeTruthy();
    expect(screen.queryByTestId("page-menu")).toBeNull();
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  describe("the primary button and the wide slot (contracts §186.1)", () => {
    it("marks `actions` as the header's primary slot and keeps `wideActions` out of it", () => {
      render(
        <PageHeader
          title="Work orders"
          actions={<button type="button">New work order</button>}
          wideActions={<button type="button">Import CSV</button>}
        />,
      );
      const primary = screen.getByTestId("header-primary");
      expect(within(primary).getByRole("button", { name: "New work order" })).toBeTruthy();
      expect(within(primary).queryByRole("button", { name: "Import CSV" })).toBeNull();
      const wide = screen.getByRole("button", { name: "Import CSV" });
      expect(wide.closest(".ui-page-header__wide")).toBeTruthy();
      // the wide slot comes after the primary one
      expect(primary.compareDocumentPosition(wide) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("shows the wide slot alone, with no primary slot and no empty one", () => {
      render(<PageHeader title="Parts" wideActions={<a href="/parts/counts">Counts</a>} />);
      expect(screen.getByRole("link", { name: "Counts" })).toBeTruthy();
      expect(screen.queryByTestId("header-primary")).toBeNull();
    });

    it("renders no actions block without actions, wide actions or a menu", () => {
      const { container } = render(<PageHeader title="Pumps" />);
      expect(container.querySelector(".ui-page-header__actions")).toBeNull();
    });
  });

  it("puts the frame's aside beside the title", () => {
    render(
      <PageHeaderAside.Provider value={<button type="button">?</button>}>
        <PageHeader title="Pumps" />
      </PageHeaderAside.Provider>,
    );
    expect(screen.getByRole("button", { name: "?" })).toBeTruthy();
  });

  describe("crumbs (contracts §182.4)", () => {
    it("draws the ancestors as links and the page last, as plain text with aria-current", () => {
      render(
        <PageHeaderCrumbs.Provider value={CRUMBS}>
          <PageHeader title="Rotary cup filler-sealer" />
        </PageHeaderCrumbs.Provider>,
      );
      const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
      const items = within(nav).getAllByRole("listitem");
      expect(items.map((li) => li.textContent)).toEqual([
        "Assets",
        "Hall A",
        "Rotary cup filler-sealer",
      ]);
      expect(
        within(nav)
          .getAllByRole("link")
          .map((a) => a.getAttribute("href")),
      ).toEqual(["/assets", "/locations/1"]);
      const current = nav.querySelector("[aria-current=page]");
      expect(current?.textContent).toBe("Rotary cup filler-sealer");
      expect(current?.closest("a")).toBeNull();
    });

    it("`crumbTitle` is the last crumb in place of the title", () => {
      render(
        <PageHeaderCrumbs.Provider value={CRUMBS}>
          <PageHeader title="Replace the seal" crumbTitle="WO-122" />
        </PageHeaderCrumbs.Provider>,
      );
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Replace the seal");
      expect(screen.getByRole("navigation").querySelector("[aria-current=page]")?.textContent).toBe(
        "WO-122",
      );
    });

    it("no ancestors means no line", () => {
      render(
        <PageHeaderCrumbs.Provider value={{ label: "Breadcrumb", links: [] }}>
          <PageHeader title="Work orders" />
        </PageHeaderCrumbs.Provider>,
      );
      expect(screen.queryByRole("navigation")).toBeNull();
    });
  });

  describe("menu (contracts §182.7)", () => {
    const menu = (onSelect: () => void = () => undefined): PageMenuItem[] => [
      { key: "edit", label: "Edit", onSelect, narrowOnly: true },
      { key: "history", label: "History", onSelect, testId: "record-history" },
    ];

    it("shows `page-menu` after the actions, without the narrow-only items", () => {
      render(
        <PageHeader title="WO-122" actions={<button type="button">Start</button>} menu={menu()} />,
      );
      const actions = screen.getByTestId("header-primary").parentElement;
      expect(actions?.lastElementChild?.contains(screen.getByTestId("page-menu"))).toBe(true);
      fireEvent.click(screen.getByTestId("page-menu"));
      expect(screen.getAllByRole("menuitem").map((row) => row.textContent)).toEqual(["History"]);
      expect(screen.getByTestId("record-history")).toBeTruthy();
    });

    it("has no `page-menu` when every item is narrow-only", () => {
      render(
        <PageHeader
          title="WO-122"
          menu={[{ key: "edit", label: "Edit", onSelect: () => undefined, narrowOnly: true }]}
        />,
      );
      expect(screen.queryByTestId("page-menu")).toBeNull();
    });

    it("hands every item to the frame's sink and clears it on unmount", () => {
      const set = vi.fn();
      const { unmount } = render(withSink(<PageHeader title="WO-122" menu={menu()} />, set));
      expect(set).toHaveBeenCalledTimes(1);
      const given = set.mock.calls[0]?.[0] as PageMenuItem[];
      expect(given.map((item) => [item.key, item.label, item.narrowOnly, item.testId])).toEqual([
        ["edit", "Edit", true, undefined],
        ["history", "History", undefined, "record-history"],
      ]);
      unmount();
      expect(set).toHaveBeenLastCalledWith(null);
    });

    it("labels its own «⋯» with the frame's words", () => {
      render(
        <PageMenuSink.Provider value={{ set: () => undefined, label: "Más acciones" }}>
          <PageHeader title="WO-122" menu={menu()} />
        </PageMenuSink.Provider>,
      );
      expect(screen.getByTestId("page-menu").getAttribute("aria-label")).toBe("Más acciones");
    });

    it("a page that builds new items on every render does not hand them over again", () => {
      const set = vi.fn();
      function Page() {
        const [n, setN] = useState(0);
        return (
          <>
            <button type="button" onClick={() => setN(n + 1)}>
              render {n}
            </button>
            <PageHeader title="WO-122" menu={menu()} />
          </>
        );
      }
      render(withSink(<Page />, set));
      fireEvent.click(screen.getByRole("button", { name: "render 0" }));
      fireEvent.click(screen.getByRole("button", { name: "render 1" }));
      expect(set).toHaveBeenCalledTimes(1);
    });

    it("hands over again when a label or a flag changes, and a row calls the latest handler", () => {
      const set = vi.fn();
      const first = vi.fn();
      const second = vi.fn();
      function Page({ label, onSelect }: { label: string; onSelect: () => void }) {
        return (
          <PageHeader
            title="WO-122"
            menu={[{ key: "history", label, onSelect, disabled: label === "Busy" }]}
          />
        );
      }
      const { rerender } = render(withSink(<Page label="History" onSelect={first} />, set));
      rerender(withSink(<Page label="History" onSelect={second} />, set));
      expect(set).toHaveBeenCalledTimes(1);
      const given = set.mock.calls[0]?.[0] as PageMenuItem[];
      given[0]?.onSelect();
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);

      rerender(withSink(<Page label="Busy" onSelect={second} />, set));
      const latest = set.mock.calls.at(-1)?.[0] as PageMenuItem[];
      expect(latest[0]?.label).toBe("Busy");
      expect(latest[0]?.disabled).toBe(true);
    });
  });
});
