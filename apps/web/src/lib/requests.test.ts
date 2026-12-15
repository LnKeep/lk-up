import { describe, expect, it } from "vitest";
import { formatAge, zonedEndOfDay } from "./requests.tsx";

describe("zonedEndOfDay", () => {
  it("is the last millisecond of the day in the site's zone", () => {
    expect(zonedEndOfDay("2026-10-02", "UTC")).toBe(Date.UTC(2026, 9, 2, 23, 59, 59, 999));
    // Los Angeles is UTC-7 in October (PDT)
    expect(zonedEndOfDay("2026-10-02", "America/Los_Angeles")).toBe(
      Date.UTC(2026, 9, 3, 6, 59, 59, 999),
    );
    // Madrid is UTC+1 in January (CET)
    expect(zonedEndOfDay("2026-01-15", "Europe/Madrid")).toBe(
      Date.UTC(2026, 0, 15, 22, 59, 59, 999),
    );
    // the DST change day in the US (2026-11-01): the day ends in PST (UTC-8)
    expect(zonedEndOfDay("2026-11-01", "America/Los_Angeles")).toBe(
      Date.UTC(2026, 10, 2, 7, 59, 59, 999),
    );
  });

  it("refuses a malformed date and falls back to UTC for an unknown zone", () => {
    expect(zonedEndOfDay("02/10/2026", "UTC")).toBeNull();
    expect(zonedEndOfDay("2026-10-02", "Mars/Olympus")).toBe(Date.UTC(2026, 9, 2, 23, 59, 59, 999));
  });
});

describe("formatAge", () => {
  const now = Date.UTC(2026, 8, 26, 12, 0, 0);
  it("minutes, hours, days in the reader's language", () => {
    expect(formatAge(now - 30_000, now, "en")).toBe("this minute");
    expect(formatAge(now - 5 * 60_000, now, "en")).toBe("5 minutes ago");
    expect(formatAge(now - 3 * 3_600_000, now, "en")).toBe("3 hours ago");
    expect(formatAge(now - 2 * 86_400_000, now, "en")).toBe("2 days ago");
    expect(formatAge(now - 3 * 3_600_000, now, "es")).toBe("hace 3 horas");
    // a clock ahead of the report never shows the future
    expect(formatAge(now + 60_000, now, "en")).toBe("this minute");
  });
});
