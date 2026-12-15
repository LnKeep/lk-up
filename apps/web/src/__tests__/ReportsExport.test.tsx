// Contracts §95.2: every Reports block has **PDF** and **Excel** beside its CSV. A click sends the
// block's table to §70's `POST /api/print/table.*` — the shown table for the PDF, the CSV's for
// Excel (a number alone, its unit in a column of its own, numeric columns marked), the period and
// the site as the filters line — and saves the file under the block's CSV name with the new
// extension; a failure is one line in the page's status.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { reportTableBody } from "../lib/list-export.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ReportsPage } from "../pages/ReportsPage.tsx";
import { createRig, seedWorkOrder } from "./sync-rig.tsx";

const SLOW = { timeout: 10_000 };

interface Seen {
  url: string;
  body: {
    list: string;
    title: string;
    filters: string;
    columns: Array<{ label: string; align?: string; numeric?: boolean }>;
    rows: string[][];
  };
}

function serveTables(status = 200): Seen[] {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.includes("/api/print/")) return new Response(null, { status: 404 });
    seen.push({ url, body: JSON.parse(String(init?.body)) });
    if (status !== 200) return new Response(JSON.stringify({ error: "nope" }), { status });
    return new Response(url.includes(".xlsx") ? "PK" : "%PDF-1.7", {
      headers: { "content-disposition": 'attachment; filename="lkup-report-x-2026-10-02.pdf"' },
    });
  });
  return seen;
}

function captureDownloads(): string[] {
  const saved: string[] = [];
  URL.createObjectURL = vi.fn(() => "blob:report");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });
  return saved;
}

beforeEach(async () => {
  await activateLocale("en");
});
afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
});

describe("report table body (contracts §95.2)", () => {
  const table = {
    columns: ["Part", "Quantity", "Cost"],
    rows: [["Seal kit", "2 pc", "30.00"]],
    csv: {
      columns: ["Part", "Quantity", "Unit", "Cost"],
      rows: [["Seal kit", "2", "pc", "30.00"]],
    },
  };

  it("the PDF takes the shown table, Excel the CSV's; numbers from the given column", () => {
    const pdf = reportTableBody("pdf", "report_parts", "Parts", "Oct 1 – Oct 31", table, 1);
    expect(pdf.columns.map((c) => c.label)).toEqual(["Part", "Quantity", "Cost"]);
    expect(pdf.rows).toEqual([["Seal kit", "2 pc", "30.00"]]);
    expect(pdf.columns.map((c) => c.numeric ?? false)).toEqual([false, true, true]);
    const xlsx = reportTableBody("xlsx", "report_parts", "Parts", "Oct 1 – Oct 31", table, 1);
    expect(xlsx.columns.map((c) => c.label)).toEqual(["Part", "Quantity", "Unit", "Cost"]);
    expect(xlsx.rows).toEqual([["Seal kit", "2", "pc", "30.00"]]);
    expect(xlsx.list).toBe("report_parts");
    expect(xlsx.filters).toBe("Oct 1 – Oct 31");
  });

  it("keeps to the server's limits: 16 columns, 500 characters a cell, rows padded", () => {
    const wide = {
      columns: Array.from({ length: 20 }, (_, i) => `C${i}`),
      rows: [["x".repeat(600)]],
    };
    const body = reportTableBody("pdf", "report_x", "t".repeat(300), "", wide, 1);
    expect(body.columns).toHaveLength(16);
    expect(body.rows[0]).toHaveLength(16);
    expect(body.rows[0]?.[0]).toHaveLength(500);
    expect(body.title).toHaveLength(200);
  });
});

describe("Reports blocks as PDF and Excel (contracts §95.2)", { timeout: 40_000 }, () => {
  it("each block sends its table and saves the file under the CSV's name", async () => {
    const rig = await createRig(9510, "manager");
    await seedWorkOrder(rig, { type: "corrective" });
    const seen = serveTables();
    const saved = captureDownloads();
    render(<rig.App path="/reports">{<ReportsPage />}</rig.App>);
    const wo = await screen.findByTestId("report-work-orders", {}, SLOW);
    // every block has the three buttons
    const blocks = screen.getAllByRole("region").filter((r) => r.classList.contains("report"));
    expect(blocks.length).toBeGreaterThanOrEqual(9);
    for (const block of blocks) {
      expect(within(block).getByRole("button", { name: "Export as CSV" })).toBeTruthy();
      expect(within(block).getByRole("button", { name: "Export as PDF" })).toBeTruthy();
      expect(within(block).getByRole("button", { name: "Export as Excel" })).toBeTruthy();
    }

    fireEvent.click(within(wo).getByTestId("report-work-orders-pdf"));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatch(/^lkup-report-work-orders-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.pdf$/);
    expect(seen[0]?.url).toBe("/api/print/table.pdf?lang=en");
    expect(seen[0]?.body.list).toBe("report_work_orders");
    expect(seen[0]?.body.title).toBe("Work orders by type");
    expect(seen[0]?.body.columns.map((c) => c.label)).toEqual([
      "Type",
      "Created",
      "Done",
      "Closed",
      "Open now",
    ]);
    expect(seen[0]?.body.rows.at(-1)?.[0]).toBe("Total");
    expect(seen[0]?.body.filters).toContain(" – ");

    // Excel of the parts block: the CSV's columns, the unit its own
    fireEvent.click(within(screen.getByTestId("report-parts")).getByTestId("report-parts-xlsx"));
    await waitFor(() => expect(saved).toHaveLength(2));
    expect(saved[1]).toMatch(/^lkup-report-parts-.*\.xlsx$/);
    expect(seen[1]?.url).toBe("/api/print/table.xlsx");
    expect(seen[1]?.body.columns.map((c) => c.label)).toEqual(["Part", "Quantity", "Unit", "Cost"]);
    expect(screen.getByTestId("reports-status").textContent).toMatch(
      /^Downloaded lkup-report-parts-.*\.xlsx\.$/,
    );
  });

  it("a server that cannot make the file is one line", async () => {
    const rig = await createRig(9511, "manager");
    serveTables(503);
    captureDownloads();
    render(<rig.App path="/reports">{<ReportsPage />}</rig.App>);
    const pm = await screen.findByTestId("report-pm", {}, SLOW);
    fireEvent.click(within(pm).getByTestId("report-pm-pdf"));
    expect(
      (await within(screen.getByTestId("reports-status")).findByRole("alert")).textContent,
    ).toBe("The file could not be made. Check the connection to the server and try again.");
  });
});
