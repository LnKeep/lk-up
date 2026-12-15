// The server's PDFs (contracts §66): a work order's sheet (`GET /api/work-orders/:id/pdf`), several
// sheets in one zip (`POST /api/work-orders/pdf.zip`) and the «Report a problem» poster
// (`GET /api/report/poster.pdf`). Fetched with the session header (never `?token=`) into a Blob,
// which `saveBlob` (lib/download.ts) hands to the person — a download in a browser, the share sheet
// in the phone app. Online only: the server makes the file from its own state.

import { WO_PDF_DEFAULTS, type WoPdfOptions, woPdfOptionsOf, woPdfQuery } from "@lkup/schema";
import { SyncError } from "../sync/transport.ts";
import { type ExportFile, fileNameOf } from "./export.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/** Contracts §66.3: at most this many work orders in one zip (the server refuses more). */
export const PDF_ZIP_MAX = 100;

/** The sheet's language: Spanish for an `es…` interface, English otherwise. */
export function pdfLang(locale: string): "en" | "es" {
  return /^es\b/i.test(locale) ? "es" : "en";
}

/** Contracts §135.6: what differs from the defaults rides on the query. */
function withOptions(path: string, options?: Partial<WoPdfOptions>): string {
  const q = options ? woPdfQuery(options) : "";
  return q === "" ? path : `${path}&${q}`;
}

export function workOrderPdfPath(
  id: string,
  locale: string,
  options?: Partial<WoPdfOptions>,
): string {
  return withOptions(
    `/api/work-orders/${encodeURIComponent(id)}/pdf?lang=${pdfLang(locale)}`,
    options,
  );
}

export function workOrderZipPath(locale: string, options?: Partial<WoPdfOptions>): string {
  return withOptions(`/api/work-orders/pdf.zip?lang=${pdfLang(locale)}`, options);
}

/** Where this device keeps its PDF options (contracts §135.6); absent = the defaults. */
export const WO_PDF_OPTIONS_KEY = "lkup.woPdfOptions";

export function loadWoPdfOptions(): WoPdfOptions {
  try {
    const raw = globalThis.localStorage?.getItem(WO_PDF_OPTIONS_KEY);
    return woPdfOptionsOf(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...WO_PDF_DEFAULTS };
  }
}

export function saveWoPdfOptions(options: WoPdfOptions): void {
  try {
    if (woPdfQuery(options) === "") globalThis.localStorage?.removeItem(WO_PDF_OPTIONS_KEY);
    else globalThis.localStorage?.setItem(WO_PDF_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    // no storage: the options live for this page only
  }
}

/** `/api/report/poster.pdf?site=…&location=…` (the location only when one is chosen). */
export function posterPath(siteId: string, locationId: string | null): string {
  const query = new URLSearchParams({ site: siteId });
  if (locationId) query.set("location", locationId);
  return `/api/report/poster.pdf?${query.toString()}`;
}

type FetchLike = typeof fetch;

/** Fetches a file the server makes; a refusal is a `SyncError` with the server's code. */
export async function fetchServerFile(
  path: string,
  fallbackName: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
  fetchFn: FetchLike = (input, options) => fetch(input, options),
): Promise<ExportFile> {
  const headers: Record<string, string> = authHeaders();
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetchFn(apiUrl(path), {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
  });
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

/** The sheets of `ids` (the first `PDF_ZIP_MAX`) in one zip. */
export function fetchWorkOrderZip(
  ids: readonly string[],
  locale: string,
  fetchFn?: FetchLike,
  options?: Partial<WoPdfOptions>,
): Promise<ExportFile> {
  return fetchServerFile(
    workOrderZipPath(locale, options),
    "work-orders.zip",
    { method: "POST", body: { ids: ids.slice(0, PDF_ZIP_MAX) } },
    fetchFn,
  );
}
