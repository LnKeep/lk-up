import { I18nProvider } from "@lingui/react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { AppearancePage } from "../pages/settings/AppearancePage.tsx";

const root = document.documentElement;

// The page reads and writes only this device's storage, so no replica is needed.
function App() {
  return (
    <I18nProvider i18n={i18n}>
      <MemoryRouter initialEntries={["/settings/appearance"]}>
        <AppearancePage />
      </MemoryRouter>
    </I18nProvider>
  );
}

describe("Settings → Appearance", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  afterEach(() => {
    localStorage.removeItem("lkup.theme");
    localStorage.removeItem("lkup.lamps");
    delete root.dataset.theme;
    delete root.dataset.lamps;
  });

  it("starts on Light with Reset disabled", () => {
    render(<App />);
    expect((screen.getByRole("radio", { name: /^Light/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("appearance-reset") as HTMLButtonElement).disabled).toBe(true);
    expect(root.dataset.theme).toBeUndefined();
  });

  it("applies a theme and the color-blind lamps at once, and Reset returns to the default", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("radio", { name: /^Dark/ }));
    expect(root.dataset.theme).toBe("dark");
    expect(localStorage.getItem("lkup.theme")).toBe("dark");

    fireEvent.click(screen.getByTestId("lamps-cvd"));
    expect(root.dataset.lamps).toBe("cvd");

    const reset = screen.getByTestId("appearance-reset") as HTMLButtonElement;
    expect(reset.disabled).toBe(false);
    fireEvent.click(reset);
    expect(root.dataset.theme).toBeUndefined();
    expect(root.dataset.lamps).toBeUndefined();
    expect(localStorage.getItem("lkup.theme")).toBeNull();
    expect((screen.getByRole("radio", { name: /^Light/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("lamps-cvd") as HTMLInputElement).checked).toBe(false);
  });

  it("shows what was chosen before", () => {
    localStorage.setItem("lkup.theme", "contrast");
    render(<App />);
    expect(
      (screen.getByRole("radio", { name: /^High contrast/ }) as HTMLInputElement).checked,
    ).toBe(true);
  });
});
