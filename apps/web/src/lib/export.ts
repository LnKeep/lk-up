// Export from Settings (contracts §30; plan 4.2, 7 "export everything, anytime"): the server's
// `GET /api/export/<dataset>.<format>` fetched with the session's bearer token into a Blob, which
// `saveBlob` (lib/download.ts) hands to the person — an `<a download>` in a browser, the share
// sheet in the phone app. Online only (plan 5.10): the export reads the server's state, not the
// replica.

import { instantOf, pmZone } from "@lkup/schema";
import { SyncError } from "../sync/transport.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

export const EXPORT_DATASETS = [
  "assets",
  "locations",
  "work-orders",
  "requests",
  "downtime",
  "components",
  "installations",
  "meters",
  "meter-readings",
  "parts",
  "movements",
  "labor",
  "costs",
  "failure-codes",
  // contracts §58.5
  "procedures",
  // contracts §80.4
  "bom",
  // contracts §84.1
  "vendors",
  // contracts §101.5
  "vendor-parts",
  // contracts §109.6
  "part-storeroom-limits",
  // contracts §114.4
  "part-reservations",
  "stock-counts",
  "stock-count-lines",
  // contracts §122.13
  "costs-by-gl",
] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];
// Contracts §70.3: `xlsx` — the CSV as an Excel sheet.
export type ExportFormat = "csv" | "json" | "xlsx";

/** The datasets a date range applies to (the others have no dates to filter by). */
export const DATED_DATASETS: ReadonlySet<ExportDataset> = new Set([
  "work-orders",
  "requests",
  "downtime",
  "installations",
  "meter-readings",
  "movements",
  "labor",
  "costs",
  // contracts §114.4: by the day a reservation was made, a count started, a line was counted
  "part-reservations",
  "stock-counts",
  "stock-count-lines",
  // contracts §122.13: by the day worked, recorded or received
  "costs-by-gl",
]);

/**
 * The files whose every row is a cost (review M1 of §122): the server gives them only the sites where
 * the person sees costs, so the page offers them there and nowhere else (the server's `MONEY_DATASETS`).
 */
export const MONEY_DATASETS: ReadonlySet<ExportDataset> = new Set<ExportDataset>([
  "labor",
  "costs",
  "costs-by-gl",
]);

export interface ExportQuery {
  /** One site, or `""` for every site of the person. */
  site: string;
  /** Unix ms, inclusive; null = open. */
  from: number | null;
  /** Unix ms, exclusive; null = open. */
  to: number | null;
  deleted: boolean;
}

/** `/api/export/work-orders.csv?site=…&from=…&to=…&deleted=1` (the range only where it applies). */
export function exportPath(
  dataset: ExportDataset | "everything",
  format: ExportFormat,
  query: ExportQuery | null = null,
): string {
  const params = new URLSearchParams();
  if (query && dataset !== "everything") {
    if (query.site) params.set("site", query.site);
    if (DATED_DATASETS.has(dataset)) {
      if (query.from !== null) params.set("from", String(query.from));
      if (query.to !== null) params.set("to", String(query.to));
    }
    if (query.deleted) params.set("deleted", "1");
  }
  const search = params.toString();
  return `/api/export/${dataset}.${format}${search ? `?${search}` : ""}`;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Midnight starting the day `YYYY-MM-DD` in the zone, `days` later; null for no or a bad date. */
function dayStart(date: string, timeZone: string, days = 0): number | null {
  const m = DATE.exec(date);
  if (!m) return null;
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  if (Number.isNaN(day.getTime())) return null;
  return instantOf(
    {
      y: day.getUTCFullYear(),
      mo: day.getUTCMonth() + 1,
      d: day.getUTCDate(),
      h: 0,
      mi: 0,
      s: 0,
      ms: 0,
    },
    pmZone(timeZone),
  );
}

/**
 * The date inputs as the server's range: from the start of the first day to the start of the day
 * after the last one, in the zone (the site's, or the device's for every site).
 */
export function rangeOf(
  fromDate: string,
  toDate: string,
  timeZone: string,
): { from: number | null; to: number | null } {
  return { from: dayStart(fromDate, timeZone), to: dayStart(toDate, timeZone, 1) };
}

/** The name in `Content-Disposition: attachment; filename="…"`, else the fallback. */
export function fileNameOf(disposition: string | null, fallback: string): string {
  const m = disposition ? /filename="([^"/\\]+)"/i.exec(disposition) : null;
  return m?.[1] ?? fallback;
}

export interface ExportFile {
  blob: Blob;
  name: string;
}

type FetchLike = typeof fetch;

/** Fetches one export; a refusal is a `SyncError` with the server's code. */
export async function fetchExport(
  path: string,
  fallbackName: string,
  fetchFn: FetchLike = (input, init) => fetch(input, init),
): Promise<ExportFile> {
  const res = await fetchFn(apiUrl(path), { headers: authHeaders(), cache: "no-store" });
  if (!res.ok) {
    let code = `http_${res.status}`;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === "string") code = body.error;
    } catch {
      // no JSON body
    }
    throw new SyncError(res.status, code);
  }
  const blob = await res.blob();
  return { blob, name: fileNameOf(res.headers.get("content-disposition"), fallbackName) };
}
