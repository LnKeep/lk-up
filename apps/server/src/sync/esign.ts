// Signatures re-ask the password (contracts §108.4–108.5; plan 6.1 П3, 21 CFR Part 11 ready):
// `POST /api/esign/proof` `{ work_order_id, item_id, asset_id?, password }` with a session. With
// electronic records mode on, the signed-in person types their password at the moment of signing;
// the server checks it and writes a `signature_proof` row as an instance-signed op (the person,
// the work order, the item, the asset of a round, the meaning the work order's checklist gives the
// item, the server's time) and answers its id. The signature answer the device writes next names
// it (`checklist_result.proof_id`), and the authority accepts it only with a fresh, unused proof of
// the same person, item and meaning (`signatureProofInvariant`). The password never enters an op,
// a log line or the audit; a wrong one counts against 5 failures per 5 minutes per person.

import {
  canRead,
  canWrite,
  isUlid,
  SIGNATURE_PROOF_TTL_MS,
  SYSTEM_ACTOR_ID,
  ulid,
} from "@lkup/schema";
import { signatureItemsOf } from "@lkup/sync";
import { type Context, Hono } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { RateLimiter } from "./ratelimit.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";

export interface EsignRouteOptions {
  minClientVersion?: string;
  clientIp?: ClientIp;
  /** Injected in tests; default 5 failures per 5 minutes per person. */
  limiter?: RateLimiter;
}

/** What `POST /api/esign/proof` answers on success. */
export interface EsignProofResponse {
  proof_id: string;
  meaning: string;
  /** Unix ms: the signature must be made before this (the answer's clock, §108.4). */
  expires_at: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function registerEsignRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: EsignRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const limiter = opts.limiter ?? new RateLimiter();
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  r.use("/api/esign/*", async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  });
  r.use("/api/esign/*", clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION));
  r.use("/api/esign/*", requireSession(runtime));

  r.post("/api/esign/proof", async (c) => {
    const s = c.get("session");
    const actor = sessionActor(s);
    if (!actor) return c.json({ error: "forbidden" }, 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = null;
    }
    if (!isRecord(body)) return c.json({ error: "invalid" }, 400);
    const { work_order_id: woId, item_id: itemId, password } = body;
    const assetId = body.asset_id ?? null;
    if (
      typeof woId !== "string" ||
      !isUlid(woId) ||
      typeof itemId !== "string" ||
      itemId === "" ||
      typeof password !== "string" ||
      (assetId !== null && (typeof assetId !== "string" || !isUlid(assetId)))
    ) {
      return c.json({ error: "invalid" }, 400);
    }
    if (!runtime.electronicRecordsOn()) return c.json({ error: "mode_off" }, 409);
    const store = runtime.authority.store;
    const wo = store.get("work_order", woId);
    if (wo?.cls !== "editable" || wo.fields.deleted_at) return c.json({ error: "not_found" }, 404);
    const row = { id: woId, ...wo.fields };
    if (!canRead(actor, "work_order", row)) return c.json({ error: "not_found" }, 404);
    // Contracts §24: whoever may update the work order answers its checklist.
    if (!canWrite(actor, "work_order", "update", row, {}).ok) {
      return c.json({ error: "forbidden" }, 403);
    }
    const meaning = signatureItemsOf(wo.fields.checklist_snapshot).get(itemId);
    if (!meaning) return c.json({ error: "not_signature" }, 400);
    const now = runtime.now();
    const key = `esign:${s.person_id}`;
    const verdict = limiter.check(key, now);
    if (!verdict.allowed) {
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
    }
    if (!runtime.hasPassword(s.person_id)) return c.json({ error: "no_password" }, 403);
    const detail = { work_order_id: woId, item_id: itemId, meaning };
    if (!(await runtime.verifyPersonPassword(s.person_id, password))) {
      limiter.fail(key, now);
      runtime.audit({
        who: s.person_id,
        what: "esign_failed",
        node: s.node_id,
        ip: ipOf(c),
        detail: { ...detail, reason: "wrong_password" },
      });
      return c.json({ error: "wrong_password" }, 403);
    }
    limiter.clear(key);
    const proofId = ulid(now);
    const res = await runtime.instanceOps([
      {
        entity: "signature_proof",
        entity_id: proofId,
        kind: "append",
        payload: {
          site_id: wo.fields.site_id,
          work_order_id: woId,
          person_id: s.person_id,
          item_id: itemId,
          asset_id: assetId,
          meaning,
          by: SYSTEM_ACTOR_ID,
          at: now,
        },
      },
    ]);
    if (res.rejected.length > 0) {
      const reason = res.rejected[0]?.reason;
      return c.json(reason ? { error: "rejected", reason } : { error: "rejected" }, 409);
    }
    runtime.audit({
      who: s.person_id,
      what: "esign_confirmed",
      node: s.node_id,
      ip: ipOf(c),
      detail: { ...detail, proof_id: proofId },
    });
    const out: EsignProofResponse = {
      proof_id: proofId,
      meaning,
      expires_at: now + SIGNATURE_PROOF_TTL_MS,
    };
    return c.json(out);
  });

  app.route("/", r);
}
