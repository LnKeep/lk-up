import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { SettingsRow } from "../pages/settings/SettingsRow.tsx";

function renderRow(row: ReactNode) {
  return render(<MemoryRouter>{row}</MemoryRouter>);
}

describe("SettingsRow (contracts §185.1)", () => {
  it("is a link with the title, the description under it, the value and a hidden chevron", () => {
    renderRow(
      <SettingsRow
        to="/settings/appearance"
        title="Appearance"
        description="Theme and lamps."
        value="Auto"
        testId="row"
      />,
    );
    const link = screen.getByRole("link", { name: /^Appearance/ });
    expect(link.getAttribute("href")).toBe("/settings/appearance");
    expect(link.getAttribute("data-testid")).toBe("row");
    expect(within(link).getByText("Appearance").className).toContain("settings-row__title");
    expect(within(link).getByText("Theme and lamps.").className).toContain("settings-row__desc");
    expect(within(link).getByText("Auto").className).toContain("settings-row__value");
    // the chevron decorates; it is not part of the link's name
    expect(link.querySelector(".settings-row__chev")?.getAttribute("aria-hidden")).toBe("true");
    expect(link.getAttribute("aria-label")).toBeNull();
  });

  it("has no value element and no description element when it has none", () => {
    renderRow(<SettingsRow to="/sync" title="Sync" />);
    const link = screen.getByRole("link", { name: /^Sync/ });
    expect(link.querySelector(".settings-row__value")).toBeNull();
    expect(link.querySelector(".settings-row__desc")).toBeNull();
  });

  it("holds a control in place of the link when it has children", () => {
    renderRow(
      <SettingsRow title="Language" description="English or Spanish." testId="settings-language">
        <button type="button">English</button>
      </SettingsRow>,
    );
    const row = screen.getByTestId("settings-language");
    expect(row.tagName).toBe("DIV");
    expect(screen.queryByRole("link")).toBeNull();
    expect(within(row).getByRole("button", { name: "English" })).toBeTruthy();
    expect(within(row).getByText("Language")).toBeTruthy();
    expect(row.querySelector(".settings-row__chev")).toBeNull();
  });

  it("without a target and without children it is a plain line with its value", () => {
    renderRow(<SettingsRow title="Version" value="0.20.0" />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("0.20.0").className).toContain("settings-row__value");
  });
});
