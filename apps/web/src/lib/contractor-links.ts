// Contractor links on the web (contracts §99): the manager's client of the server-only links of a
// work order (list, make, revoke — online only, nothing in the replica), the contractor page's
// client of `/api/contractor/:token…` (no session at all), and the replica's contractor people
// (`person.kind = contractor`), whom the timeline names «Acme Electric (contractor link)» and the
// people lists leave out.

import type { EntityState } from "@lkup/sync";
import { createContext, useContext, useMemo } from "react";
import { useReplica } from "../sync/replica.ts";
import { SyncError } from "../sync/transport.ts";
import { apiUrl, getServerBase } from "./server.ts";
import { authHeaders } from "./session.ts";

/** «Expires in» (contracts §99.4), in days; the default is 7. */
export const CONTRACTOR_LINK_DAYS = [1, 3, 7, 14, 30] as const;
export const CONTRACTOR_LINK_DEFAULT_DAYS = 7;
export const CONTRACTOR_NAME_MAX = 120;
export const CONTRACTOR_COMMENT_MAX = 5_000;
export const CONTRACTOR_PHOTOS_MAX = 3;

/** One link as `GET /api/work-orders/:id/contractor-links` lists it (never a token). */
export interface ContractorLinkSummary {
  id: string;
  name: string;
  vendor_id: string | null;
  created_by: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
  live: boolean;
}

/** The answer of making a link: the only time the token leaves the server. */
export interface MadeContractorLink {
  id: string;
  token: string;
  path: string;
  /** `<link base>/c/<token>` when the server knows its public address; null otherwise. */
  url: string | null;
  expires_at: number;
  person_id: string;
}

export interface NewContractorLink {
  vendor_id?: string;
  name?: string;
  expires_days: number;
}

/** A checklist item as the contractor's page shows it. */
export interface ContractorChecklistItem {
  id: string;
  label: string;
  kind: string;
  required: boolean;
  unit: string | null;
  min: number | null;
  max: number | null;
  visible: boolean;
  answer: { pass?: boolean; text?: string; value?: number; photo_sha?: string } | null;
}

/** `GET /api/contractor/:token`: the one work order (contracts §99.5). */
export interface ContractorView {
  org_name: string;
  link: { name: string; expires_at: number };
  work_order: {
    number: string | null;
    title: string;
    status: string;
    priority: string;
    due_at: number | null;
    description: string | null;
    asset: { name: string; code: string | null; location: string | null } | null;
    site_name: string;
    require_scan: boolean;
    round: boolean;
  };
  checklist: { items: ContractorChecklistItem[] } | null;
  photos: Array<{ sha: string; mime: string; at: number }>;
  documents: Array<{ id: string; title: string; file_name: string; mime: string; sha: string }>;
  comments: Array<{ body: string; at: number }>;
  can: { start: boolean; done: boolean; comment: boolean; photo: boolean; answer: boolean };
}

type FetchLike = typeof fetch;

async function readError(res: Response): Promise<SyncError> {
  let code = `http_${res.status}`;
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = (await res.json()) as Record<string, unknown>;
    if (typeof parsed.error === "string") code = parsed.error;
  } catch {
    // no JSON body
  }
  return new SyncError(res.status, code, undefined, parsed);
}

/** The manager's client (a session); failures are `SyncError { status, code }`. */
export class ContractorLinksApi {
  private readonly fetchFn: FetchLike;

  constructor(opts: { fetch?: FetchLike } = {}) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  private async call<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", ...authHeaders() };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchFn(apiUrl(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
    if (!res.ok) throw await readError(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async list(workOrderId: string): Promise<ContractorLinkSummary[]> {
    const res = await this.call<{ links: ContractorLinkSummary[] }>(
      "GET",
      `/api/work-orders/${encodeURIComponent(workOrderId)}/contractor-links`,
    );
    return res.links;
  }

  make(workOrderId: string, input: NewContractorLink): Promise<MadeContractorLink> {
    return this.call(
      "POST",
      `/api/work-orders/${encodeURIComponent(workOrderId)}/contractor-links`,
      input,
    );
  }

  revoke(linkId: string): Promise<void> {
    return this.call("DELETE", `/api/contractor-links/${encodeURIComponent(linkId)}`);
  }
}

export const ContractorLinksApiContext = createContext<ContractorLinksApi>(
  new ContractorLinksApi(),
);

export function useContractorLinksApi(): ContractorLinksApi {
  return useContext(ContractorLinksApiContext);
}

/**
 * The URL to hand the contractor: the server's (the org's link address or its automatic one),
 * else this app's server base, else the page's own origin.
 */
export function contractorLinkUrl(made: Pick<MadeContractorLink, "url" | "path">): string {
  if (made.url) return made.url;
  const base = getServerBase() || globalThis.location?.origin || "";
  return `${base}${made.path}`;
}

// ----- the contractor's page (no session) -----

function contractorPath(token: string, rest = ""): string {
  return `/api/contractor/${encodeURIComponent(token)}${rest}`;
}

/**
 * The contractor page's client: `code` is the server's `error` (`link_inactive`,
 * `too_many_attempts`, `refused`, `not_allowed`, `invalid`, `too_large`) or `network`.
 */
export class ContractorError extends Error {
  readonly status: number;
  readonly code: string;
  readonly reason: string | null;
  readonly retryAfterS: number | null;
  constructor(status: number, code: string, reason: string | null, retryAfterS: number | null) {
    super(`${code} (HTTP ${status})`);
    this.name = "ContractorError";
    this.status = status;
    this.code = code;
    this.reason = reason;
    this.retryAfterS = retryAfterS;
  }
}

async function contractorFailure(res: Response): Promise<ContractorError> {
  let code = `http_${res.status}`;
  let reason: string | null = null;
  let retry: number | null = null;
  try {
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.error === "string") code = body.error;
    if (typeof body.reason === "string") reason = body.reason;
    if (typeof body.retry_after_s === "number") retry = body.retry_after_s;
  } catch {
    // not JSON
  }
  return new ContractorError(res.status, code, reason, retry);
}

async function contractorFetch(
  path: string,
  init: RequestInit,
  fetchFn: FetchLike,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetchFn(apiUrl(path), { ...init, cache: "no-store", credentials: "omit" });
  } catch {
    throw new ContractorError(0, "network", null, null);
  }
  if (!res.ok) throw await contractorFailure(res);
  return res;
}

export async function fetchContractorView(
  token: string,
  fetchFn: FetchLike = (i, o) => fetch(i, o),
): Promise<ContractorView> {
  const res = await contractorFetch(contractorPath(token), { method: "GET" }, fetchFn);
  return (await res.json()) as ContractorView;
}

/** One write of the page: a JSON body, or a form with photos. */
export async function contractorWrite(
  token: string,
  action: "start" | "done" | "comments" | "photos" | "answers",
  body: Record<string, unknown> | FormData = {},
  fetchFn: FetchLike = (i, o) => fetch(i, o),
): Promise<void> {
  const init: RequestInit =
    body instanceof FormData
      ? { method: "POST", body }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        };
  await contractorFetch(contractorPath(token, `/${action}`), init, fetchFn);
}

/** The URL of a photo or a document file the page may show (the server checks the sha). */
export function contractorFileUrl(token: string, sha: string): string {
  return apiUrl(contractorPath(token, `/files/${encodeURIComponent(sha)}`));
}

// ----- contractor people in the replica -----

/** Whether a person state is a contractor (contracts §99.2). */
export function isContractor(state: EntityState | undefined): boolean {
  return state?.cls === "editable" && state.fields.kind === "contractor";
}

/** The ids of the contractor people the replica holds (the timeline's «(contractor link)»). */
export function useContractorIds(): ReadonlySet<string> {
  const people = useReplica("person");
  return useMemo(
    () => new Set(people.filter((p) => isContractor(p)).map((p) => p.entity_id)),
    [people],
  );
}
