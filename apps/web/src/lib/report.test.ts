import { describe, expect, it } from "vitest";
import {
  fetchReportContext,
  photoProblem,
  REPORT_PHOTO_MAX_BYTES,
  ReportError,
  reportForm,
  sendReport,
} from "./report.ts";

describe("reportForm", () => {
  it("trims, leaves blank optional fields out and appends every photo", () => {
    const photo = new File([new Uint8Array(3)], "a.jpg", { type: "image/jpeg" });
    const form = reportForm({
      title: "  Leak ",
      description: "   ",
      priority: "critical",
      name: " Rosa ",
      contact: "",
      photos: [photo, photo],
    });
    expect(form.get("title")).toBe("Leak");
    expect(form.get("priority")).toBe("critical");
    expect(form.get("name")).toBe("Rosa");
    expect(form.has("description")).toBe(false);
    expect(form.has("contact")).toBe(false);
    expect(form.has("site_id")).toBe(false);
    expect(form.has("stopped")).toBe(false);
    expect(form.getAll("photo")).toHaveLength(2);
  });

  it("says the machine is stopped only when it is (contracts §29)", () => {
    const base = { title: "Stopped", priority: "critical" as const, photos: [] };
    expect(reportForm({ ...base, stopped: true }).get("stopped")).toBe("true");
    expect(reportForm({ ...base, stopped: false }).has("stopped")).toBe(false);
  });
});

describe("photoProblem", () => {
  it("takes raster photos up to 10 MB, never SVG", () => {
    const file = (type: string, size = 10) => new File([new Uint8Array(size)], "f", { type });
    expect(photoProblem(file("image/jpeg"))).toBeNull();
    expect(photoProblem(file("image/HEIC"))).toBeNull();
    expect(photoProblem(file("image/svg+xml"))).toBe("type");
    expect(photoProblem(file("application/pdf"))).toBe("type");
    expect(photoProblem(file("image/png", REPORT_PHOTO_MAX_BYTES + 1))).toBe("size");
  });
});

describe("errors", () => {
  it("carries the server's code and retry_after_s; a network failure is `network`", async () => {
    const refuse: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "too_many_reports", retry_after_s: 120 }), {
        status: 429,
      });
    const err = await sendReport({ title: "x", priority: "low", photos: [] }, refuse).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ReportError);
    expect(err).toMatchObject({ status: 429, code: "too_many_reports", retryAfterS: 120 });
    const down: typeof fetch = async () => {
      throw new TypeError("offline");
    };
    await expect(fetchReportContext(null, down)).rejects.toMatchObject({ code: "network" });
    const html: typeof fetch = async () => new Response("<html>", { status: 502 });
    await expect(fetchReportContext("x", html)).rejects.toMatchObject({ code: "http_502" });
  });
});
