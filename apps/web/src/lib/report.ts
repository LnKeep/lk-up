// Client of the public report endpoints (contracts §22): `GET /api/report/context` and
// `POST /api/report`. No session: the `/report` page is reached from an asset QR code (or the
// poster's, contracts §66.4: a site and a location) by anyone on the plant network. Errors come
// back as `ReportError` with the server's code.

import type { CustomValue, Priority } from "@lkup/schema";
import { apiUrl } from "./server.ts";

/** A request field shown on the page (contracts §65.2). */
export interface ReportField {
  key: string;
  label: string;
  kind: string;
  options: string[];
  required: boolean;
}

/** What `GET /api/report/context` answers: the least the page needs. */
export interface ReportContext {
  org_name: string;
  sites: Array<{ id: string; name: string }>;
  asset?: { id: string; code: string | null; name: string; site_id: string };
  /** Contracts §66.4: the poster's location (`?l=`), named by its path. */
  location?: { id: string; name: string; site_id: string };
  /** Contracts §65.2: the request fields shown here (absent from a server before 0.14). */
  fields?: ReportField[];
  /** Contracts §65.3: «What kind of problem?» — the work-order categories. */
  categories?: Array<{ id: string; name: string }>;
  /** Contracts §66.6: `/api/report/logo?v=…` while the org has a logo; absent otherwise. */
  logo?: string;
}

/** At most three photos per report, 10 MB each (the server refuses more). */
export const REPORT_PHOTOS_MAX = 3;
export const REPORT_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const REPORT_DESCRIPTION_MAX = 5_000;
export const REPORT_FIELD_MAX = 200;

/** Raster photos the server takes (never SVG). */
export const REPORT_PHOTO_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/avif",
] as const;

export interface ReportInput {
  title: string;
  description?: string;
  site_id?: string;
  asset_id?: string;
  /** Contracts §66.4: the poster's location. */
  location_id?: string;
  priority: Priority;
  name?: string;
  contact?: string;
  /** The machine is stopped: with an asset the server also records the stop (contracts §29). */
  stopped?: boolean;
  photos: readonly File[];
  /** Contracts §65.3: the kind of problem (a work-order category). */
  category_id?: string;
  /** Contracts §65.2: values by field key; empty ones are left out. */
  custom?: Record<string, CustomValue>;
}

export interface ReportSent {
  request_id: string;
  /** `REQ-12`; null only if the authority had not numbered it (never for an instance op). */
  number: string | null;
}

/**
 * `code` is the server's `error` (`reports_disabled`, `too_many_reports`, `too_large`, `invalid`),
 * or `network` when the server could not be reached.
 */
export class ReportError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterS: number | null;
  /** `field_required` (contracts §65.2): the key of the field left empty. */
  readonly field: string | null;
  constructor(
    status: number,
    code: string,
    retryAfterS: number | null = null,
    field: string | null = null,
  ) {
    super(`${code} (HTTP ${status})`);
    this.name = "ReportError";
    this.status = status;
    this.code = code;
    this.retryAfterS = retryAfterS;
    this.field = field;
  }
}

async function failure(res: Response): Promise<ReportError> {
  let code = `http_${res.status}`;
  let retry: number | null = null;
  let field: string | null = null;
  try {
    const body = (await res.json()) as {
      error?: unknown;
      retry_after_s?: unknown;
      field?: unknown;
    };
    if (typeof body.error === "string") code = body.error;
    if (typeof body.retry_after_s === "number") retry = body.retry_after_s;
    if (typeof body.field === "string") field = body.field;
  } catch {
    // Not JSON: keep the status code.
  }
  return new ReportError(res.status, code, retry, field);
}

type FetchLike = typeof fetch;

export async function fetchReportContext(
  assetId: string | null,
  fetchFn: FetchLike = fetch,
  locationId: string | null = null,
): Promise<ReportContext> {
  const params = new URLSearchParams();
  if (assetId) params.set("a", assetId);
  if (locationId) params.set("l", locationId);
  const search = params.toString();
  const query = search ? `?${search}` : "";
  let res: Response;
  try {
    res = await fetchFn(apiUrl(`/api/report/context${query}`), {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
  } catch {
    throw new ReportError(0, "network");
  }
  if (!res.ok) throw await failure(res);
  return (await res.json()) as ReportContext;
}

/** The multipart body `POST /api/report` takes; empty optional fields are left out. */
export function reportForm(input: ReportInput): FormData {
  const form = new FormData();
  form.append("title", input.title.trim());
  form.append("priority", input.priority);
  if (input.stopped) form.append("stopped", "true");
  const optional: Array<[string, string | undefined]> = [
    ["description", input.description],
    ["site_id", input.site_id],
    ["asset_id", input.asset_id],
    ["location_id", input.location_id],
    ["name", input.name],
    ["contact", input.contact],
    ["category_id", input.category_id],
  ];
  for (const [key, value] of optional) {
    const trimmed = value?.trim();
    if (trimmed) form.append(key, trimmed);
  }
  // Contracts §65.2: the values keep their types as one JSON field.
  const custom = Object.entries(input.custom ?? {}).filter(
    ([, v]) => v !== null && v !== "" && v !== false,
  );
  if (custom.length > 0) form.append("custom", JSON.stringify(Object.fromEntries(custom)));
  for (const photo of input.photos) form.append("photo", photo, photo.name || "photo.jpg");
  return form;
}

export async function sendReport(
  input: ReportInput,
  fetchFn: FetchLike = fetch,
): Promise<ReportSent> {
  let res: Response;
  try {
    res = await fetchFn(apiUrl("/api/report"), { method: "POST", body: reportForm(input) });
  } catch {
    throw new ReportError(0, "network");
  }
  if (!res.ok) throw await failure(res);
  return (await res.json()) as ReportSent;
}

/** Why a chosen file cannot go with the report, or null when it can. */
export function photoProblem(file: File): "type" | "size" | null {
  if (!(REPORT_PHOTO_TYPES as readonly string[]).includes(file.type.toLowerCase())) return "type";
  if (file.size > REPORT_PHOTO_MAX_BYTES) return "size";
  return null;
}
