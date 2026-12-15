// The shared pieces of the REST API v1 (contracts §115.5, §115.10): the body limit, every error code
// with its fixed English sentence, the error answer and what the gate hands to the routes. They
// live apart from the router (`api-v1.ts`, which re-exports them) so the writer (`api-write.ts`)
// and the router need not import each other.

import type { ActorCtx } from "@lkup/sync";
import type { Context } from "hono";
import type { ApiTokenRow } from "./api-tokens.ts";

/** A body above this many bytes is `413 too_large` (declared in the gate, or read by the writer). */
export const API_BODY_MAX = 256 * 1024;
/** Every error code of the API and its fixed English sentence (contracts §115.10). */
export const API_ERRORS = {
  invalid: "The request body is not valid: see detail.",
  invalid_query: "A query parameter is unknown, repeated or has a bad value.",
  invalid_cursor: "The cursor is not valid for this request.",
  invalid_token: "The token is missing, unknown, revoked or expired, or its person is inactive.",
  read_only_token: "This token may read only.",
  forbidden: "The permission matrix does not allow this write.",
  not_found: "No such route or record.",
  rejected: "The server refused the write: see detail.",
  record_deleted: "The record is deleted.",
  transition_not_allowed: "The work order cannot move to that status from its current one.",
  sync_token_expired:
    "The sync token is from another epoch or older than the retained log: list everything again.",
  idempotency_in_progress: "A request with this Idempotency-Key is still running.",
  too_large: "The request body is larger than 256 KB.",
  unsupported_media_type: "The body must be application/json.",
  idempotency_key_reused: "This Idempotency-Key was used for a different request.",
  rate_limited: "Too many requests for this token: wait and retry.",
  too_many_attempts: "Too many refused tokens from this address: wait and retry.",
  restoring: "The server is restoring a backup: retry in a moment.",
  internal_error: "The server could not answer.",
} as const;

export type ApiErrorCode = keyof typeof API_ERRORS;

/** What `ApiGuard.verify` hands on (contracts §123.4): the token that verified, and the peer address. */
export interface ApiVerified {
  token: ApiTokenRow;
  ip: string | null;
}

/** What the gate hands to the routes: the token, and the person's actor to read and write with. */
export interface ApiAuth extends ApiVerified {
  actor: ActorCtx;
}

export type ApiEnv = { Variables: { api: ApiAuth } };

/** `{ error, message, detail? }` with the given status. */
export function apiError(
  c: Context,
  status: number,
  error: ApiErrorCode,
  detail?: Record<string, unknown>,
): Response {
  return c.json(
    detail ? { error, message: API_ERRORS[error], detail } : { error, message: API_ERRORS[error] },
    status as 400,
  );
}
