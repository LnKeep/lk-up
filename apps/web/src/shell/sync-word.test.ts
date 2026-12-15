import { beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { syncWord } from "./sync-word.ts";

const AT = Date.UTC(2026, 9, 25, 10, 58, 0);
const clock = (locale: string) =>
  new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(AT);

describe("syncWord (contracts §182.6)", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });

  it("counts what waits, changes and photos together, before anything else", () => {
    expect(syncWord({ pending: 2, blobs: 1, lastSyncAt: AT }, "en")).toBe("3 waiting");
    expect(syncWord({ pending: 0, blobs: 4, lastSyncAt: null }, "en")).toBe("4 waiting");
    expect(syncWord({ pending: 1, blobs: 0, lastSyncAt: AT }, "en")).toBe("1 waiting");
  });

  it("says «up to date» with the time of the last good round once nothing waits", () => {
    expect(syncWord({ pending: 0, blobs: 0, lastSyncAt: AT }, "en")).toBe(
      `up to date · ${clock("en")}`,
    );
  });

  it("says «not synced yet» before the first good round", () => {
    expect(syncWord({ pending: 0, blobs: 0, lastSyncAt: null }, "en")).toBe("not synced yet");
  });

  it("speaks the active language and formats the clock for the locale", async () => {
    await activateLocale("es");
    expect(syncWord({ pending: 0, blobs: 0, lastSyncAt: AT }, "es")).toBe(
      `al día · ${clock("es")}`,
    );
    expect(syncWord({ pending: 2, blobs: 0, lastSyncAt: AT }, "es")).toBe("2 en espera");
    expect(syncWord({ pending: 0, blobs: 0, lastSyncAt: null }, "es")).toBe("sin sincronizar aún");
  });
});
