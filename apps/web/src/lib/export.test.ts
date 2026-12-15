import { afterEach, describe, expect, it } from "vitest";
import { SyncError } from "../sync/transport.ts";
import { exportPath, fetchExport, fileNameOf, rangeOf } from "./export.ts";
import { clearSessionToken, setSessionToken } from "./session.ts";

afterEach(() => {
  clearSessionToken();
});

describe("export requests (contracts §30)", () => {
  it("the path carries the site, the range only where it applies, and deleted=1", () => {
    const query = { site: "S1", from: 100, to: 200, deleted: true };
    expect(exportPath("work-orders", "csv", query)).toBe(
      "/api/export/work-orders.csv?site=S1&from=100&to=200&deleted=1",
    );
    expect(exportPath("assets", "json", query)).toBe("/api/export/assets.json?site=S1&deleted=1");
    expect(exportPath("downtime", "csv", { site: "", from: null, to: 5, deleted: false })).toBe(
      "/api/export/downtime.csv?to=5",
    );
    expect(exportPath("requests", "json")).toBe("/api/export/requests.json");
    expect(exportPath("everything", "json", query)).toBe("/api/export/everything.json");
  });

  it("the dates are whole days in the zone: from midnight to the midnight after the last day", () => {
    expect(rangeOf("2026-09-01", "2026-09-30", "America/Los_Angeles")).toEqual({
      from: Date.UTC(2026, 8, 1, 7),
      to: Date.UTC(2026, 9, 1, 7),
    });
    // The day after the last one crosses into the next month and year.
    expect(rangeOf("", "2026-12-31", "UTC")).toEqual({
      from: null,
      to: Date.UTC(2027, 0, 1),
    });
    // DST ends on 1 November in Los Angeles: that day is 25 hours long.
    const nov = rangeOf("2026-11-01", "2026-11-01", "America/Los_Angeles");
    expect((nov.to ?? 0) - (nov.from ?? 0)).toBe(25 * 3_600_000);
    expect(rangeOf("soon", "", "UTC")).toEqual({ from: null, to: null });
  });

  it("the file name comes from Content-Disposition, else the fallback", () => {
    expect(fileNameOf('attachment; filename="lkup-assets-2026-09-27.csv"', "fallback.csv")).toBe(
      "lkup-assets-2026-09-27.csv",
    );
    expect(fileNameOf(null, "fallback.csv")).toBe("fallback.csv");
    expect(fileNameOf('attachment; filename="../x"', "fallback.csv")).toBe("fallback.csv");
  });

  it("fetches with the bearer token and the client version; a refusal is a SyncError", async () => {
    setSessionToken("tok-1");
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const ok = await fetchExport("/api/export/assets.csv", "fallback.csv", async (input, init) => {
      seen.push({ url: String(input), headers: init?.headers as Record<string, string> });
      return new Response("code,name\r\n", {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="lkup-assets-2026-09-27.csv"',
        },
      });
    });
    expect(ok.name).toBe("lkup-assets-2026-09-27.csv");
    expect(await ok.blob.text()).toBe("code,name\r\n");
    expect(seen[0]?.url).toBe("/api/export/assets.csv");
    expect(seen[0]?.headers.Authorization).toBe("Bearer tok-1");
    expect(seen[0]?.headers["X-Lkup-Client"]).toMatch(/^\d+\.\d+\.\d+/);

    const refused = fetchExport("/api/export/assets.csv", "x.csv", async () =>
      Response.json({ error: "forbidden" }, { status: 403 }),
    );
    await expect(refused).rejects.toBeInstanceOf(SyncError);
    await expect(refused).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});
