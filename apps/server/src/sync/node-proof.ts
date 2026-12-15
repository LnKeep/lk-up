// The refusal of a sign-in that would re-bind a device without proof of its key (contracts §128.3).
// `runtime.openSession` judges the proof; the five routes that open a session (`/api/sign-in`,
// `/api/pair`, `/api/sign-in/factor`, `/api/sign-in/enroll/confirm`, `/api/sso/finish`) turn its
// failure into the answer through the one function here.

import type { Context } from "hono";
import { clientVersionOf } from "../client-version.ts";
import type { Failure } from "./runtime.ts";
import { SECOND_FACTOR_CLIENT } from "./second-factor.ts";

/**
 * `426 { error: "client_too_old", min_client_version, client_version }` body of contracts §121.15:
 * an app that cannot take the step (a second factor, or a node proof) is told to update.
 */
export function clientTooOldBody(c: Context): {
  error: "client_too_old";
  min_client_version: string;
  client_version: string;
} {
  return {
    error: "client_too_old",
    min_client_version: SECOND_FACTOR_CLIENT,
    client_version: clientVersionOf(c) ?? "unknown",
  };
}

/** The answer to a refused `openSession`: the §121.15 body for `client_too_old`, else `{ error }`. */
export function sessionFailure(c: Context, res: Failure): Response {
  if (res.error === "client_too_old") return c.json(clientTooOldBody(c), 426);
  return c.json({ error: res.error }, res.status as 400);
}

/** The refusals of a missing or wrong node proof (the audit's `reason` of them). */
export function isNodeProofRefusal(res: Failure): boolean {
  return res.reason === "node_proof_missing" || res.reason === "node_proof_invalid";
}
