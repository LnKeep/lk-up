// Open reports on a machine (contracts §39). Technicians and up read them from the replica (the
// matrix gives them every request of their sites); an operator gets no other person's request
// through any endpoint (plan 4.3 item 11), so the landing asks two dedicated routes that carry
// no request content: `GET /api/assets/:id/open-reports` → `{ count, newest_at }` and
// `POST …/ack { note? }` → `{ request_number }` ("I see it too", a system comment on the newest
// open request written by the server). Pure functions plus two fetches; no React here.

import { isRemark } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { reportedAt, requestStatusOf } from "./requests.tsx";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

/** What `GET /api/assets/:id/open-reports` answers — the whole of it. */
export interface OpenReports {
  count: number;
  newest_at: number | null;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * A request counts as open on the machine while it waits or is being worked on. Contracts §165.7:
 * never a remark — the counters and «Already reported» are about requests only (a machine's
 * remarks have their own list, `MachineRemarks`).
 */
export function isOpenRequest(req: EditableState): boolean {
  if (isRemark(req.fields)) return false;
  const status = requestStatusOf(req);
  return status === "new" || status === "accepted";
}

/** The machine's open requests from the replica, newest first (technician and up see them). */
export function openRequestsOf(
  requests: readonly EditableState[],
  assetId: string,
): EditableState[] {
  return requests
    .filter((r) => r.fields.asset_id === assetId && isOpenRequest(r))
    .sort((a, b) => reportedAt(b) - reportedAt(a));
}

/**
 * The open requests of a place: reported on the location itself, or on one of the machines that
 * stand there (`assetIds`), newest first.
 */
export function openRequestsAt(
  requests: readonly EditableState[],
  locationId: string,
  assetIds: ReadonlySet<string>,
): EditableState[] {
  return requests
    .filter(
      (r) =>
        isOpenRequest(r) &&
        (r.fields.location_id === locationId ||
          (typeof r.fields.asset_id === "string" && assetIds.has(r.fields.asset_id))),
    )
    .sort((a, b) => reportedAt(b) - reportedAt(a));
}

/** The body of a technician's "I see it too" comment: the phrase, the note after a colon. */
export function seenTooBody(phrase: string, note: string): string {
  const trimmed = note.trim();
  return trimmed === "" ? phrase : `${phrase}: ${trimmed}`;
}

/** A refusal of one of the two routes: the HTTP status and the server's `error` code. */
export class OpenReportsError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`${status} ${code}`);
    this.name = "OpenReportsError";
    this.status = status;
    this.code = code;
  }
}

async function refusal(res: Response): Promise<OpenReportsError> {
  let code = `http_${res.status}`;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") code = body.error;
  } catch {
    // no JSON body
  }
  return new OpenReportsError(res.status, code);
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

/** The count line for an operator: how many open reports the machine has and when the newest came. */
export async function fetchOpenReports(
  assetId: string,
  fetchFn: FetchLike = defaultFetch,
): Promise<OpenReports> {
  const res = await fetchFn(apiUrl(`/api/assets/${encodeURIComponent(assetId)}/open-reports`), {
    headers: { accept: "application/json", ...authHeaders() },
    cache: "no-store",
  });
  if (!res.ok) throw await refusal(res);
  const body = (await res.json()) as Partial<OpenReports>;
  const count = typeof body.count === "number" ? body.count : 0;
  const newest = typeof body.newest_at === "number" ? body.newest_at : null;
  return { count, newest_at: newest };
}

/** "I see it too" for an operator: the server comments on the newest open request in their name. */
export async function ackOpenReports(
  assetId: string,
  note: string,
  fetchFn: FetchLike = defaultFetch,
): Promise<{ request_number: string | null }> {
  const trimmed = note.trim();
  const res = await fetchFn(apiUrl(`/api/assets/${encodeURIComponent(assetId)}/open-reports/ack`), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", ...authHeaders() },
    body: JSON.stringify(trimmed === "" ? {} : { note: trimmed }),
    cache: "no-store",
  });
  if (!res.ok) throw await refusal(res);
  const body = (await res.json()) as { request_number?: unknown };
  return { request_number: typeof body.request_number === "string" ? body.request_number : null };
}
