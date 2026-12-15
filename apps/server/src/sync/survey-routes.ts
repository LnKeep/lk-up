// The requester's survey link (contracts §107.4): two public routes, no session, no client version
// gate — `GET /api/survey/:token` (what the page shows) and `POST /api/survey/:token { helped,
// note? }` (the one answer). The answer is claimed on the link first (`answered_at`, so two at once
// give one), then signed by the server's signer node for the survey actor of the link and judged
// by the authority like any push; a refusal gives the claim back. An unknown or ended token answers
// both routes the same `404 link_inactive`; an answered one still reads (the page's thanks) until
// it expires, and a second answer is `409 already_answered`. Rate limits are in memory, like the
// contractor links: 20 inactive tokens per 10 minutes per address, then 429 for that address on
// every survey route; 10 answers per 10 minutes per link.

import { SURVEY_NOTE_MAX, ulid } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { ClientIp } from "./account.ts";
import { readBodyCapped } from "./blobs.ts";
import { isLinkToken, linkTokenHash } from "./contractor-links.ts";
import { RateLimiter } from "./ratelimit.ts";
import {
  claimSurveyLink,
  releaseSurveyLink,
  type SurveyLinkRow,
  surveyLinkByTokenHash,
} from "./request-survey.ts";
import type { SyncRuntime } from "./runtime.ts";

/** Inactive tokens per address in the window, then 429 for that address (contracts §107.4). */
export const SURVEY_REFUSALS = 20;
export const SURVEY_REFUSAL_WINDOW_MS = 10 * 60 * 1000;
/** Answer attempts per link in the window, then 429. */
export const SURVEY_ANSWERS = 10;
export const SURVEY_ANSWER_WINDOW_MS = 10 * 60 * 1000;
const JSON_BODY_MAX = 16 * 1024;

export interface SurveyRouteOptions {
  clientIp?: ClientIp;
  /** Injected in tests. */
  refusals?: RateLimiter;
  answers?: RateLimiter;
}

/** `GET /api/survey/:token`: only what the page shows (contracts §107.4). */
export interface SurveyView {
  org_name: string;
  request: { number: string | null; title: string };
  work_order: { number: string | null; done_at: number | null };
  answered: { helped: boolean; at: number } | null;
  expires_at: number;
}

type SurveyEnv = {
  Variables: { link: SurveyLinkRow; ip: string; answered: boolean };
};

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

function orgName(runtime: SyncRuntime): string {
  for (const s of runtime.authority.store.scan("org")) {
    if (s.cls === "editable" && !s.fields.deleted_at) return str(s.fields.name) ?? "";
  }
  return "";
}

/** When the work order was finished: its `closed_at` (Done's field), null when unknown. */
function doneAt(wo: EditableState): number | null {
  return num(wo.fields.closed_at);
}

export function registerSurveyRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: SurveyRouteOptions = {},
): void {
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const refusals =
    opts.refusals ??
    new RateLimiter({ attempts: SURVEY_REFUSALS, windowMs: SURVEY_REFUSAL_WINDOW_MS });
  const answers =
    opts.answers ??
    new RateLimiter({ attempts: SURVEY_ANSWERS, windowMs: SURVEY_ANSWER_WINDOW_MS });
  const survey = runtime.requestSurvey;

  const p = new Hono<SurveyEnv>();
  const PATH = "/api/survey/:token";
  /** The link of the token, not ended; every refusal is the same 404. */
  const resolve: MiddlewareHandler<SurveyEnv> = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const ip = ipOf(c) ?? "unknown";
    const now = runtime.now();
    const verdict = refusals.check(`ip:${ip}`, now);
    if (!verdict.allowed) {
      runtime.audit({ what: "survey_link_rate_limited", ip, detail: { scope: "address" } });
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
    }
    const token = c.req.param("token") ?? "";
    const link = isLinkToken(token)
      ? surveyLinkByTokenHash(runtime.db, linkTokenHash(token))
      : undefined;
    const state = link ? survey.state(link) : null;
    if (!link || state === "expired" || state === null) {
      refusals.fail(`ip:${ip}`, now);
      runtime.audit({
        what: "survey_link_refused",
        ip,
        detail: link ? { reason: "expired", link_id: link.id } : { reason: "unknown" },
      });
      return c.json({ error: "link_inactive" }, 404);
    }
    c.set("link", link);
    c.set("ip", ip);
    c.set("answered", state === "answered");
    await next();
  };
  p.use(PATH, resolve);

  p.get(PATH, (c) => {
    const link = c.get("link");
    const view = survey.view(link);
    if (!view) return c.json({ error: "link_inactive" }, 404);
    const body: SurveyView = {
      org_name: orgName(runtime),
      request: {
        number: str(view.request.fields.number),
        title: str(view.request.fields.title) ?? "",
      },
      work_order: { number: str(view.wo.fields.number), done_at: doneAt(view.wo) },
      answered: view.answer ? { helped: view.answer.helped, at: view.answer.at } : null,
      expires_at: link.expires_at,
    };
    return c.json(body);
  });

  p.post(PATH, async (c) => {
    const link = c.get("link");
    const ip = c.get("ip");
    const now = runtime.now();
    const verdict = answers.check(`link:${link.id}`, now);
    if (!verdict.allowed) {
      runtime.audit({
        what: "survey_link_rate_limited",
        ip,
        detail: { scope: "link", link_id: link.id },
      });
      c.header("Retry-After", String(verdict.retryAfterS));
      return c.json({ error: "too_many_attempts", retry_after_s: verdict.retryAfterS }, 429);
    }
    answers.fail(`link:${link.id}`, now);
    const refusedAnswered = () => {
      runtime.audit({
        what: "survey_link_refused",
        ip,
        detail: { reason: "answered", link_id: link.id },
      });
      return c.json({ error: "already_answered" }, 409);
    };
    if (c.get("answered")) return refusedAnswered();
    const body = await readJson(c);
    if (!body || typeof body.helped !== "boolean") return c.json({ error: "invalid" }, 400);
    const raw = body.note;
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      return c.json({ error: "invalid" }, 400);
    }
    const note = typeof raw === "string" ? raw.trim() : "";
    if (note.length > SURVEY_NOTE_MAX) return c.json({ error: "invalid" }, 400);
    // One answer per link: a second request at the same moment loses the claim.
    if (!claimSurveyLink(runtime.db, link.id, now)) return refusedAnswered();
    const res = await runtime.signerOps(link.id, [
      {
        entity: "request_feedback",
        entity_id: ulid(now),
        kind: "append",
        payload: {
          request_id: link.request_id,
          work_order_id: link.work_order_id,
          site_id: link.site_id,
          helped: body.helped,
          note: note === "" ? null : note,
          via: "email",
        },
      },
    ]);
    const refused = res.rejected[0];
    if (refused) {
      releaseSurveyLink(runtime.db, link.id);
      runtime.audit({
        what: "survey_link_refused",
        ip,
        node: runtime.signerNodeId,
        detail: { reason: refused.reason, link_id: link.id },
      });
      return c.json({ error: "refused", reason: refused.reason }, 409);
    }
    runtime.audit({
      what: "survey_link_answered",
      ip,
      node: runtime.signerNodeId,
      detail: {
        link_id: link.id,
        request_id: link.request_id,
        work_order_id: link.work_order_id,
        helped: body.helped,
      },
    });
    return c.json({ ok: true, follow_up: body.helped === false });
  });

  app.route("/", p);
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  const raw = await readBodyCapped(c.req.raw.body, JSON_BODY_MAX);
  if (raw === null || raw.byteLength === 0) return null;
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(raw));
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
