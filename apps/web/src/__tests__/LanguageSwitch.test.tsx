import { I18nProvider } from "@lingui/react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";
import { activateLocale, i18n } from "../i18n.ts";
import { NotFoundPage } from "../pages/NotFoundPage.tsx";
import { LanguageSwitch } from "../shell/LanguageSwitch.tsx";

// A page without a replica behind it (the work-order, asset and parts screens read the sync
// provider); the router context is enough for the 404 page.
function App() {
  return (
    <I18nProvider i18n={i18n}>
      <MemoryRouter initialEntries={["/nowhere"]}>
        <LanguageSwitch />
        <NotFoundPage />
      </MemoryRouter>
    </I18nProvider>
  );
}

describe("LanguageSwitch", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("switches the page to Spanish and back, and persists the choice", async () => {
    render(<App />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Page not found");
    expect(screen.getByRole("button", { name: "English" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    // The catalog is loaded with a dynamic import, so the heading changes asynchronously.
    fireEvent.click(screen.getByRole("button", { name: "Español" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Página no encontrada" }),
    ).toBeTruthy();
    expect(localStorage.getItem("lkup.locale")).toBe("es");
    expect(document.documentElement.lang).toBe("es");
    expect(screen.getByRole("button", { name: "Español" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "English" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeTruthy();
    expect(localStorage.getItem("lkup.locale")).toBe("en");
  });
});
