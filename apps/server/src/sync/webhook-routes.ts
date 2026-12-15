// The administrators' webhook routes (contracts §116.13): list, add, edit, delete, pause, resume,
// rotate the secret, «Send a test event», the delivery log and «Send again». Same gates as the other
// admin routes: `503 restoring`, the client version gate, a live session, the role `admin` (else
// `403 forbidden`); an unknown id is `404 not_found`. The secret is answered once, at create and at
// rotate, and never read back; a response body of a receiver is never kept (webhooks.ts). Every
// change is audited with the URL's **origin** only — a Slack URL's path is its secret.

import { WEBHOOK_EVENT_KINDS } from "@lkup/schema";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { DEFAULT_SELF, type SelfListener } from "./webhook-url.ts";
import type { Failure } from "./webhooks.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON object of the body; `null` for an absent, malformed or non-object body. */
async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

export interface WebhookRouteOptions {
  minClientVersion?: string;
  clientIp?: ClientIp;
  /** The server's own listener, refused as a target (`url_self`); the default listener without it. */
  self?: SelfListener;
}

export function registerWebhookRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: WebhookRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const session: MiddlewareHandler<SyncEnv>[] = [
    async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    },
    clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION),
    requireSession(runtime),
  ];
  const admin: MiddlewareHandler<SyncEnv> = async (c, next) => {
    if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
    await next();
  };
  r.use("/api/admin/webhooks", ...session, admin);
  r.use("/api/admin/webhooks/*", ...session, admin);
  const self = opts.self ?? DEFAULT_SELF;
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const svc = runtime.webhooks;

  const fail = (c: Context, f: Failure) =>
    c.json(
      f.detail === undefined ? { error: f.error } : { error: f.error, detail: f.detail },
      f.status,
    );

  /** One audit line with the administrator, their device and address. */
  const audit = (
    c: Context<SyncEnv>,
    what:
      | "webhook_created"
      | "webhook_updated"
      | "webhook_deleted"
      | "webhook_paused"
      | "webhook_resumed"
      | "webhook_secret_rotated"
      | "webhook_test_sent"
      | "webhook_redelivered",
    detail: Record<string, unknown>,
  ): void => {
    const s = c.get("session");
    runtime.audit({ who: s.person_id, what, node: s.node_id, ip: ipOf(c), detail });
  };

  r.get("/api/admin/webhooks", (c) =>
    c.json({
      webhooks: svc.list(),
      kinds: WEBHOOK_EVENT_KINDS,
      reader: runtime.followers.status("webhooks"),
    }),
  );

  r.post("/api/admin/webhooks", async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid", detail: "body" }, 400);
    const made = svc.create(body, c.get("session").person_id, self);
    if (!made.ok) return fail(c, made);
    audit(c, "webhook_created", {
      webhook_id: made.webhook.id,
      name: made.webhook.name,
      origin: made.origin,
      format: made.webhook.format,
      site_id: made.webhook.site_id,
      kinds: made.webhook.kinds,
    });
    return c.json({ webhook: made.webhook, secret: made.secret }, 201);
  });

  r.patch("/api/admin/webhooks/:id", async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid", detail: "body" }, 400);
    const id = c.req.param("id");
    const updated = svc.update(id, body, self);
    if (!updated.ok) return fail(c, updated);
    audit(c, "webhook_updated", { webhook_id: id, fields: updated.fields, origin: updated.origin });
    return c.json({ webhook: updated.webhook });
  });

  r.delete("/api/admin/webhooks/:id", (c) => {
    const id = c.req.param("id");
    const removed = svc.remove(id);
    if (!removed.ok) return fail(c, removed);
    audit(c, "webhook_deleted", { webhook_id: id, name: removed.name });
    return c.body(null, 204);
  });

  r.post("/api/admin/webhooks/:id/pause", (c) => {
    const id = c.req.param("id");
    const paused = svc.pause(id);
    if (!paused.ok) return fail(c, paused);
    audit(c, "webhook_paused", { webhook_id: id, reason: "admin" });
    return c.json({ webhook: paused.webhook });
  });

  r.post("/api/admin/webhooks/:id/resume", async (c) => {
    const id = c.req.param("id");
    // An empty body is the default choice (send); a body that is there must be right.
    const text = await c.req.text();
    let waiting: "send" | "skip" = "send";
    if (text.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return c.json({ error: "invalid", detail: "body" }, 400);
      }
      if (!isRecord(parsed)) return c.json({ error: "invalid", detail: "body" }, 400);
      const asked = parsed.waiting;
      if (asked !== undefined && asked !== "send" && asked !== "skip") {
        return c.json({ error: "invalid", detail: "waiting" }, 400);
      }
      if (asked !== undefined) waiting = asked;
    }
    const resumed = svc.resume(id, waiting);
    if (!resumed.ok) return fail(c, resumed);
    audit(c, "webhook_resumed", { webhook_id: id, waiting, n: resumed.n });
    return c.json({ webhook: resumed.webhook, waiting });
  });

  r.post("/api/admin/webhooks/:id/rotate-secret", (c) => {
    const id = c.req.param("id");
    const rotated = svc.rotateSecret(id);
    if (!rotated.ok) return fail(c, rotated);
    audit(c, "webhook_secret_rotated", { webhook_id: id });
    return c.json({ webhook: rotated.webhook, secret: rotated.secret });
  });

  // One attempt, awaited: the answer is the delivery, whatever came of it.
  r.post("/api/admin/webhooks/:id/test", async (c) => {
    const id = c.req.param("id");
    const sent = await svc.sendTest(id, c.get("session").person_id);
    if (!sent.ok) return fail(c, sent);
    audit(c, "webhook_test_sent", {
      webhook_id: id,
      status: sent.delivery.status,
      response_code: sent.delivery.response_code,
    });
    return c.json({ delivery: sent.delivery });
  });

  r.get("/api/admin/webhooks/:id/deliveries", (c) => {
    const limit = c.req.query("limit");
    if (limit !== undefined && !/^\d{1,4}$/.test(limit)) {
      return c.json({ error: "invalid", detail: "limit" }, 400);
    }
    const listed = svc.deliveries(c.req.param("id"), {
      status: c.req.query("status") ?? null,
      before: c.req.query("before") ?? null,
      limit: limit === undefined ? null : Number(limit),
    });
    if (!listed.ok) return fail(c, listed);
    return c.json({ deliveries: listed.deliveries, next: listed.next });
  });

  r.get("/api/admin/webhooks/:id/deliveries/:delivery", (c) => {
    const one = svc.delivery(c.req.param("id"), c.req.param("delivery"));
    if (!one.ok) return fail(c, one);
    return c.json({ delivery: one.delivery, body: one.body });
  });

  r.post("/api/admin/webhooks/:id/deliveries/:delivery/redeliver", (c) => {
    const id = c.req.param("id");
    const again = svc.redeliver(id, c.req.param("delivery"));
    if (!again.ok) return fail(c, again);
    audit(c, "webhook_redelivered", { webhook_id: id, delivery_id: again.delivery.id });
    return c.json({ delivery: again.delivery });
  });

  r.post("/api/admin/webhooks/:id/redeliver-failed", (c) => {
    const id = c.req.param("id");
    const again = svc.redeliverFailed(id);
    if (!again.ok) return fail(c, again);
    audit(c, "webhook_redelivered", { webhook_id: id, n: again.n });
    return c.json({ n: again.n });
  });

  app.route("/", r);
}
