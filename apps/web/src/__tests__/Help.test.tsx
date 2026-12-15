// Contracts §93 in the app: the «?» in a page header opens the help of that page in a side sheet,
// «All help» and the search open any other page's help, Escape closes it and gives the focus back,
// the sheet follows the app's language, and a page header outside the shell has no «?».

import { I18nProvider } from "@lingui/react";
import { PageHeader } from "@lkup/ui";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { HelpFrame } from "../shell/Help.tsx";

function app(path: string) {
  return (
    <I18nProvider i18n={i18n}>
      <MemoryRouter initialEntries={[path]}>
        <HelpFrame>
          <Routes>
            <Route path="/calendar" element={<PageHeader title="Calendar" />} />
            <Route path="/work-orders/:id" element={<PageHeader title="WO-1" />} />
          </Routes>
        </HelpFrame>
      </MemoryRouter>
    </I18nProvider>
  );
}

describe("help sheet (contracts §93)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("the «?» opens this page's help; Escape closes it and focuses the «?» again", () => {
    render(app("/calendar"));
    const button = screen.getByRole("button", { name: "Help for this page" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    const sheet = screen.getByRole("dialog");
    expect(within(sheet).getByRole("heading", { level: 2 }).textContent).toContain("Calendar");
    expect(within(sheet).getByTestId("help-page").getAttribute("data-help")).toBe("calendar");
    expect(within(sheet).getByText(/Drag a work order to another day/)).toBeTruthy();
    // the empty video slot shows nothing
    expect(within(sheet).queryByTestId("help-video")).toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("a record's page opens its family's help", () => {
    render(app("/work-orders/01JABC"));
    fireEvent.click(screen.getByTestId("help-button"));
    expect(screen.getByTestId("help-page").getAttribute("data-help")).toBe("work-order");
  });

  it("All help lists every page; picking one shows it, and This page's help comes back", () => {
    render(app("/calendar"));
    fireEvent.click(screen.getByTestId("help-button"));
    fireEvent.click(screen.getByRole("button", { name: "All help" }));
    const sheet = screen.getByRole("dialog");
    expect(within(sheet).getByRole("heading", { level: 2 }).textContent).toContain("All help");
    const index = within(sheet).getByTestId("help-index");
    expect(within(index).getAllByRole("button").length).toBeGreaterThan(40);
    fireEvent.click(within(index).getByRole("button", { name: "Work orders" }));
    expect(within(sheet).getByTestId("help-page").getAttribute("data-help")).toBe("work-orders");
    fireEvent.click(within(sheet).getByRole("button", { name: "This page's help" }));
    expect(within(sheet).getByTestId("help-page").getAttribute("data-help")).toBe("calendar");
  });

  it("the search finds pages by their words and says when nothing matches", () => {
    render(app("/calendar"));
    fireEvent.click(screen.getByTestId("help-button"));
    const search = screen.getByRole("searchbox", { name: "Search help" });
    fireEvent.change(search, { target: { value: "unscheduled" } });
    const results = screen.getByTestId("help-results");
    fireEvent.click(within(results).getAllByRole("button")[0] as HTMLElement);
    expect(screen.getByTestId("help-page").getAttribute("data-help")).toBe("calendar");
    expect((search as HTMLInputElement).value).toBe("");
    fireEvent.change(search, { target: { value: "zzqx" } });
    expect(screen.getByTestId("help-results").textContent).toContain(
      "Nothing in the help matches “zzqx”.",
    );
  });

  it("follows the app's language", async () => {
    await act(async () => {
      await activateLocale("es");
    });
    render(app("/calendar"));
    fireEvent.click(screen.getByTestId("help-button"));
    const page = screen.getByTestId("help-page");
    expect(page.getAttribute("lang")).toBe("es");
    expect(screen.getByRole("dialog").textContent).toContain("Calendario");
  });

  // Contracts §95.1: the help of a module turned off leaves All help and the search.
  it("leaves the hidden keys out of All help and the search", () => {
    render(
      <I18nProvider i18n={i18n}>
        <MemoryRouter initialEntries={["/calendar"]}>
          <HelpFrame hidden={new Set(["pm", "pm-schedule", "parts"])}>
            <Routes>
              <Route path="/calendar" element={<PageHeader title="Calendar" />} />
            </Routes>
          </HelpFrame>
        </MemoryRouter>
      </I18nProvider>,
    );
    fireEvent.click(screen.getByTestId("help-button"));
    fireEvent.click(screen.getByRole("button", { name: "All help" }));
    const index = screen.getByTestId("help-index");
    expect(within(index).queryByRole("button", { name: "Parts" })).toBeNull();
    expect(within(index).queryByRole("button", { name: "Preventive maintenance" })).toBeNull();
    expect(within(index).getByRole("button", { name: "Work orders" })).toBeTruthy();
    const search = screen.getByRole("searchbox", { name: "Search help" });
    fireEvent.change(search, { target: { value: "storeroom" } });
    const hits = within(screen.getByTestId("help-results")).queryAllByRole("button");
    expect(hits.map((b) => b.textContent)).not.toContainEqual(expect.stringMatching(/^Parts/));
  });

  it("a page header outside the shell has no «?»", () => {
    render(
      <I18nProvider i18n={i18n}>
        <PageHeader title="Alone" />
      </I18nProvider>,
    );
    expect(screen.queryByTestId("help-button")).toBeNull();
  });
});
