import { describe, expect, it } from "vitest";
import { chosenLocale, preferredLocale } from "./i18n.ts";

// The window's language (contracts §197; the Mac's "Same as macOS / English / Español"): the saved
// choice when it is one the catalogs have, else the desktop's languages, else English.

describe("preferredLocale", () => {
  it("takes the first language the catalogs have, with or without a region", () => {
    expect(preferredLocale(["es-MX", "en-US"])).toBe("es");
    expect(preferredLocale(["de-DE", "en-GB"])).toBe("en");
    expect(preferredLocale(["ES"])).toBe("es");
    expect(preferredLocale(["fr", "pt-BR"])).toBe("en");
    expect(preferredLocale([])).toBe("en");
  });
});

describe("chosenLocale", () => {
  it("a saved language wins over the desktop's", () => {
    expect(chosenLocale("es", ["en-US"])).toBe("es");
    expect(chosenLocale("en", ["es-ES"])).toBe("en");
  });

  it("no saved language, or one the catalogs lack, is the desktop's", () => {
    expect(chosenLocale(null, ["es-ES"])).toBe("es");
    expect(chosenLocale(undefined, ["en-GB"])).toBe("en");
    expect(chosenLocale("fr", ["es-AR"])).toBe("es");
    expect(chosenLocale("", ["de"])).toBe("en");
  });
});

describe("the system-prompt refusal sentence", () => {
  it("reads in Spanish too, with the command kept as written", async () => {
    const { activateLocale } = await import("./i18n.ts");
    const { stopOutcomeText } = await import("./os-trust.ts");
    await activateLocale("es");
    const text = stopOutcomeText({
      outcome: "not_authorized",
      exit_code: null,
      service: "running",
    }).text;
    await activateLocale("en");
    expect(text).toContain("sudo systemctl stop lkup");
    expect(text).toContain("no pidió una contraseña");
  });
});
