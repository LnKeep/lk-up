// The requester's survey page's client (contracts §107.4): `GET` and `POST /api/survey/:token`, no
// session at all (`credentials: "omit"`), nothing kept on the device.

import { apiUrl } from "./server.ts";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** `GET /api/survey/:token`. */
export interface SurveyView {
  org_name: string;
  request: { number: string | null; title: string };
  work_order: { number: string | null; done_at: number | null };
  answered: { helped: boolean; at: number } | null;
  expires_at: number;
}

/**
 * The page's error: `code` is the server's `error` (`link_inactive`, `already_answered`,
 * `too_many_attempts`, `refused`, `invalid`) or `network`.
 */
export class SurveyError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterS: number | null;
  constructor(status: number, code: string, retryAfterS: number | null) {
    super(`${code} (HTTP ${status})`);
    this.name = "SurveyError";
    this.status = status;
    this.code = code;
    this.retryAfterS = retryAfterS;
  }
}

function surveyPath(token: string): string {
  return `/api/survey/${encodeURIComponent(token)}`;
}

async function surveyFetch(path: string, init: RequestInit, fetchFn: FetchLike): Promise<Response> {
  let res: Response;
  try {
    res = await fetchFn(apiUrl(path), { ...init, cache: "no-store", credentials: "omit" });
  } catch {
    throw new SurveyError(0, "network", null);
  }
  if (res.ok) return res;
  let code = `http_${res.status}`;
  let retry: number | null = null;
  try {
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.error === "string") code = body.error;
    if (typeof body.retry_after_s === "number") retry = body.retry_after_s;
  } catch {
    // not JSON
  }
  throw new SurveyError(res.status, code, retry);
}

export async function fetchSurveyView(
  token: string,
  fetchFn: FetchLike = (i, o) => fetch(i, o),
): Promise<SurveyView> {
  const res = await surveyFetch(surveyPath(token), { method: "GET" }, fetchFn);
  return (await res.json()) as SurveyView;
}

/** The one answer: `{ follow_up }` says whether a «No» opened a follow-up request. */
export async function answerSurvey(
  token: string,
  helped: boolean,
  note: string,
  fetchFn: FetchLike = (i, o) => fetch(i, o),
): Promise<{ follow_up: boolean }> {
  const text = note.trim();
  const res = await surveyFetch(
    surveyPath(token),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(helped ? { helped } : { helped, note: text === "" ? null : text }),
    },
    fetchFn,
  );
  const body = (await res.json()) as { follow_up?: boolean };
  return { follow_up: body.follow_up === true };
}
