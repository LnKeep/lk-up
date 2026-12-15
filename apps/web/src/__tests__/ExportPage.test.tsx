// Settings → Export (contracts §30): managers and up see the five datasets with CSV and JSON, a
// site select and a date range; a click fetches `/api/export/<dataset>.<format>` with the bearer
// token and saves the file (an `<a download>` in a browser, the share sheet in the phone app, or
// "Export from a desktop browser"); administrators also get Everything (JSON); a technician gets
// the managers-only empty state; an offline device is told the export needs the server.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { ExportPage } from "../pages/settings/ExportPage.tsx";
import { createAdminRig, SITE_1 } from "./admin-rig.tsx";

const SLOW = { timeout: 10_000 };

interface Seen {
  url: string;
  headers: Record<string, string>;
}

/** The server's export endpoint: a small file named by `Content-Disposition`. */
function serveExports(): Seen[] {
  const seen: Seen[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const file = /\/api\/export\/([a-z-]+\.(csv|json|xlsx))/.exec(url)?.[1] ?? "x.csv";
    const [dataset, ext] = file.split(".");
    return new Response(ext === "csv" ? "number,title\r\n" : "{}", {
      headers: {
        "content-type": ext === "csv" ? "text/csv; charset=utf-8" : "application/json",
        "content-disposition": `attachment; filename="lkup-${dataset}-2026-09-27.${ext}"`,
      },
    });
  });
  return seen;
}

/** What `<a download>` clicks saved: the file names. */
function captureDownloads(): string[] {
  const saved: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });
  URL.createObjectURL = vi.fn(() => "blob:export");
  URL.revokeObjectURL = vi.fn();
  return saved;
}

function renderExport(rig: Awaited<ReturnType<typeof createAdminRig>>) {
  return render(
    <rig.App path="/settings/export">
      <ExportPage />
    </rig.App>,
  );
}

beforeEach(async () => {
  await activateLocale("en");
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionToken();
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

describe("Settings → Export (contracts §30)", { timeout: 30_000 }, () => {
  it("a manager downloads work orders as CSV for a site and a date range", async () => {
    const rig = await createAdminRig(700, { role: "manager", sites: [SITE_1] });
    const seen = serveExports();
    const saved = captureDownloads();
    renderExport(rig);
    const csv = await screen.findByRole("button", { name: "Work orders as CSV" }, SLOW);
    for (const name of [
      "Assets",
      "Locations",
      "Work orders",
      "Requests",
      "Downtime",
      "Components",
      "Installations",
      "Meters",
      "Meter readings",
      "Parts",
      "Stock movements",
      "Labour",
      "Other costs",
      "Failure codes",
      // contracts §58.5
      "Procedures",
      // contracts §114.4
      "Part reservations",
      "Stock counts",
      "Stock count lines",
      // contracts §122.13
      "Costs by GL code",
    ]) {
      expect(screen.getByRole("button", { name: `${name} as CSV` })).toBeTruthy();
      expect(screen.getByRole("button", { name: `${name} as JSON` })).toBeTruthy();
      // contracts §70.3
      expect(screen.getByRole("button", { name: `${name} as Excel` })).toBeTruthy();
    }
    // A manager has no Everything.
    expect(screen.queryByTestId("export-everything")).toBeNull();

    const filters = screen.getByTestId("export-filters");
    const site = within(filters).getByLabelText("Site") as HTMLSelectElement;
    await waitFor(() => expect(site.options).toHaveLength(2));
    fireEvent.change(site, { target: { value: SITE_1 } });
    fireEvent.change(within(filters).getByLabelText("From"), {
      target: { value: "2026-09-01" },
    });
    fireEvent.change(within(filters).getByLabelText("To"), { target: { value: "2026-09-30" } });
    fireEvent.click(csv);

    await waitFor(() =>
      expect(screen.getByTestId("export-status").textContent).toBe(
        "Downloaded lkup-work-orders-2026-09-27.csv.",
      ),
    );
    expect(saved).toEqual(["lkup-work-orders-2026-09-27.csv"]);
    // The stand's sites are in UTC: the whole of September.
    const from = Date.UTC(2026, 8, 1);
    const to = Date.UTC(2026, 9, 1);
    expect(seen[0]?.url).toBe(`/api/export/work-orders.csv?site=${SITE_1}&from=${from}&to=${to}`);
    expect(seen[0]?.headers.Authorization).toMatch(/^Bearer /);

    // Assets have no dates: the range stays out of their request.
    fireEvent.click(screen.getByRole("button", { name: "Assets as JSON" }));
    await waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]?.url).toBe(`/api/export/assets.json?site=${SITE_1}`);

    // Contracts §70.3: the same dataset as an Excel sheet.
    fireEvent.click(screen.getByRole("button", { name: "Parts as Excel" }));
    await waitFor(() => expect(seen).toHaveLength(3));
    expect(seen[2]?.url).toBe(`/api/export/parts.xlsx?site=${SITE_1}`);
    await waitFor(() => expect(saved).toContain("lkup-parts-2026-09-27.xlsx"));

    // Contracts §114.4: the reservations and the counts are dated, the range goes with them.
    fireEvent.click(screen.getByRole("button", { name: "Stock count lines as CSV" }));
    await waitFor(() => expect(seen).toHaveLength(4));
    expect(seen[3]?.url).toBe(
      `/api/export/stock-count-lines.csv?site=${SITE_1}&from=${from}&to=${to}`,
    );
    fireEvent.click(screen.getByRole("button", { name: "Part reservations as JSON" }));
    await waitFor(() => expect(seen).toHaveLength(5));
    expect(seen[4]?.url).toBe(
      `/api/export/part-reservations.json?site=${SITE_1}&from=${from}&to=${to}`,
    );
  });

  it("an end before the start blocks the dated exports", async () => {
    const rig = await createAdminRig(701, { role: "manager", sites: [SITE_1] });
    serveExports();
    renderExport(rig);
    const filters = await screen.findByTestId("export-filters", {}, SLOW);
    fireEvent.change(within(filters).getByLabelText("From"), {
      target: { value: "2026-09-10" },
    });
    fireEvent.change(within(filters).getByLabelText(/^To/), { target: { value: "2026-09-01" } });
    expect(await screen.findByText("The end date is before the start date.")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Requests as CSV" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("an administrator also exports everything as one JSON file", async () => {
    const rig = await createAdminRig(702);
    const seen = serveExports();
    const saved = captureDownloads();
    renderExport(rig);
    fireEvent.click(await screen.findByTestId("export-everything", {}, SLOW));
    await waitFor(() => expect(saved).toEqual(["lkup-everything-2026-09-27.json"]));
    expect(seen[0]?.url).toBe("/api/export/everything.json");
  });

  it("offline or refused: the reason is on the page", async () => {
    const rig = await createAdminRig(703, { role: "manager", sites: [SITE_1] });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(Response.json({ error: "forbidden" }, { status: 403 }));
    renderExport(rig);
    fireEvent.click(await screen.findByRole("button", { name: "Downtime as CSV" }, SLOW));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Export needs a connection to the server. Try again when this device is online.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Downtime as JSON" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("You may not export this (forbidden)."),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("in the phone app: the share sheet, or 'Export from a desktop browser'", async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true };
    const shared: string[] = [];
    Object.assign(navigator, {
      canShare: (data?: { files?: File[] }) => (data?.files?.length ?? 0) > 0,
      share: async (data?: { files?: File[] }) => {
        shared.push(data?.files?.[0]?.name ?? "");
      },
    });
    try {
      const rig = await createAdminRig(704, { role: "manager", sites: [SITE_1] });
      serveExports();
      const view = renderExport(rig);
      fireEvent.click(await screen.findByRole("button", { name: "Requests as CSV" }, SLOW));
      await waitFor(() =>
        expect(screen.getByTestId("export-status").textContent).toBe(
          "Shared lkup-requests-2026-09-27.csv.",
        ),
      );
      expect(shared).toEqual(["lkup-requests-2026-09-27.csv"]);
      view.unmount();

      // A WebView that cannot share files (the Android one has no navigator.share at all) goes
      // through the Capacitor share plugins instead (contracts §3 As built 2026-10-09): the page
      // keeps its buttons; the plugin path itself is covered in download.test.ts and
      // apps/mobile/src/share.test.ts.
      Object.assign(navigator, { canShare: () => false });
      renderExport(rig);
      expect(
        (
          (await screen.findByRole(
            "button",
            { name: "Requests as CSV" },
            SLOW,
          )) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
      expect(screen.queryByTestId("export-unsupported")).toBeNull();
    } finally {
      const nav = navigator as { canShare?: unknown; share?: unknown };
      delete nav.canShare;
      delete nav.share;
    }
  });

  it("a technician gets the managers-only page", async () => {
    const rig = await createAdminRig(705, { role: "technician", sites: [SITE_1] });
    renderExport(rig);
    expect(await screen.findByText("Managers and admins only", {}, SLOW)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Assets as CSV" })).toBeNull();
  });
});
