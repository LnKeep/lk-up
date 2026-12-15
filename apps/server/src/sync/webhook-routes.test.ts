// Contracts §116.13: the administrators' webhook routes — admin only (a manager is refused on every
// one), the secret once and never in a read, each 400 and 409, the audit kinds with origin-only
// details, `503 restoring`, the version gate, the delivery log and «Send again» over HTTP.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WEBHOOK_EVENT_KINDS, WEBHOOK_MAX } from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import { inviteFor, pairClient, type TestClient } from "./testkit.ts";
import { type WebhookWorld, webhookWorld } from "./webhook-testkit.ts";

const worlds: WebhookWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(opts: Parameters<typeof webhookWorld>[0] = {}): Promise<WebhookWorld> {
  const w = await webhookWorld(opts);
  worlds.push(w);
  await w.s.runtime.followers.runNow();
  return w;
}

const call = (
  c: TestClient,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) =>
  c.fetch(path, {
    method,
    body: method === "GET" || body === undefined ? undefined : JSON.stringify(body),
    headers,
  });

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const X = "01K00000000000000000000000";
const ROUTES: Array<[string, string]> = [
  ["GET", "/api/admin/webhooks"],
  ["POST", "/api/admin/webhooks"],
  ["PATCH", `/api/admin/webhooks/${X}`],
  ["DELETE", `/api/admin/webhooks/${X}`],
  ["POST", `/api/admin/webhooks/${X}/pause`],
  ["POST", `/api/admin/webhooks/${X}/resume`],
  ["POST", `/api/admin/webhooks/${X}/rotate-secret`],
  ["POST", `/api/admin/webhooks/${X}/test`],
  ["GET", `/api/admin/webhooks/${X}/deliveries`],
  ["GET", `/api/admin/webhooks/${X}/deliveries/${X}`],
  ["POST", `/api/admin/webhooks/${X}/deliveries/${X}/redeliver`],
  ["POST", `/api/admin/webhooks/${X}/redeliver-failed`],
];

const body = (w: WebhookWorld, over: Record<string, unknown> = {}) => ({
  name: "ERP",
  url: w.sink.url("/hook/SECRET-PATH?token=SECRET-QUERY"),
  kinds: ["work_order.created", "work_order.done"],
  ...over,
});

describe("who may (contracts §116.13)", () => {
  it("only administrators: a manager, a technician and a signed-out caller are refused on every route", async () => {
    const w = await world();
    const mia = await inviteFor(w.admin, "Mia Manager", "manager", w.site);
    const tom = await inviteFor(w.admin, "Tom Tech", "technician", w.site);
    const manager = await pairClient(w.s, mia.code);
    const tech = await pairClient(w.s, tom.code);
    for (const [method, path] of ROUTES) {
      for (const [who, client] of [
        ["manager", manager],
        ["technician", tech],
      ] as const) {
        const res = await call(client, method, path, {});
        expect(res.status, `${method} ${path} as ${who}`).toBe(403);
        expect(await json(res)).toEqual({ error: "forbidden" });
      }
      const anon = await w.s.app.request(path, {
        method,
        body: method === "GET" ? undefined : "{}",
      });
      expect(anon.status, `${method} ${path} without a session`).toBe(401);
    }
    // nothing was made or changed by the refused calls
    expect(w.svc.list()).toEqual([]);
  });

  it("503 while a restore is in progress; the version gate refuses an old client", async () => {
    const w = await world();
    w.s.runtime.restoring = true;
    expect((await call(w.admin, "GET", "/api/admin/webhooks")).status).toBe(503);
    expect((await call(w.admin, "POST", "/api/admin/webhooks", body(w))).status).toBe(503);
    w.s.runtime.restoring = false;
    expect((await call(w.admin, "GET", "/api/admin/webhooks")).status).toBe(200);
    const old = await call(w.admin, "GET", "/api/admin/webhooks", undefined, {
      "X-Lkup-Client": "0.1.0",
    });
    expect(old.status).toBe(426);
  });

  it("every route is in p8's ADMIN_ENDPOINTS", () => {
    const p8 = readFileSync(
      join(import.meta.dirname, "../../../../e2e/tests/pilot/p8-operator-isolation.spec.ts"),
      "utf8",
    );
    for (const [method, path] of ROUTES) {
      // p8 writes the made-up id as ${X} inside a template literal
      const target = path.includes(X)
        ? `\`${path.split(X).join(`${String.fromCharCode(36)}{X}`)}\``
        : `"${path}"`;
      const line = `["${method}", ${target}]`;
      expect(p8, line).toContain(line);
    }
  });
});

describe("make, read, change, delete", () => {
  it("creates with 201 and the secret once; reads never carry it; the list names the kinds and the reader", async () => {
    const w = await world();
    const res = await call(w.admin, "POST", "/api/admin/webhooks", body(w));
    expect(res.status).toBe(201);
    const made = await json<{ webhook: { id: string; secret_hint: string }; secret: string }>(res);
    expect(made.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(made.webhook.secret_hint).toBe(`whsec_…${made.secret.slice(-4)}`);
    expect(JSON.stringify(made.webhook)).not.toContain(made.secret);
    const list = await json<{
      webhooks: unknown[];
      kinds: string[];
      reader: Record<string, unknown>;
    }>(await call(w.admin, "GET", "/api/admin/webhooks"));
    expect(list.webhooks).toHaveLength(1);
    expect(list.kinds).toEqual([...WEBHOOK_EVENT_KINDS]);
    expect(list.reader).toMatchObject({ lag: 0, last_error: null, gap: null });
    expect(JSON.stringify(list)).not.toContain(made.secret);
    expect(JSON.stringify(list)).not.toContain('"secret"');
    // a patch, a rotation and a pause never answer the old secret either
    const patched = await call(w.admin, "PATCH", `/api/admin/webhooks/${made.webhook.id}`, {
      name: "Renamed",
    });
    expect(patched.status).toBe(200);
    expect(JSON.stringify(await json(patched))).not.toContain(made.secret);
  });

  it("answers each 400 and 409 with its code", async () => {
    const w = await world();
    const post = async (over: Record<string, unknown>) => {
      const res = await call(w.admin, "POST", "/api/admin/webhooks", body(w, over));
      return [res.status, await json(res)] as const;
    };
    expect(await post({ name: "" })).toEqual([400, { error: "invalid", detail: "name" }]);
    expect(await post({ kinds: [] })).toEqual([400, { error: "invalid", detail: "kinds" }]);
    expect(await post({ format: "xml" })).toEqual([400, { error: "invalid", detail: "format" }]);
    expect(await post({ locale: "fr" })).toEqual([400, { error: "invalid", detail: "locale" }]);
    expect(await post({ url: "ftp://x.example/" })).toEqual([400, { error: "url_scheme" }]);
    expect(await post({ url: "https://u:p@x.example/" })).toEqual([
      400,
      { error: "url_credentials" },
    ]);
    expect(await post({ url: "http://localhost:8420/api/health" })).toEqual([
      400,
      { error: "url_self" },
    ]);
    expect(await post({ url: "http://169.254.169.254/latest" })).toEqual([
      400,
      { error: "url_link_local" },
    ]);
    expect(await post({ url: "nonsense" })).toEqual([400, { error: "url_invalid" }]);
    expect(await post({ site_id: "01K000000000000000000NOSITE" })).toEqual([
      400,
      { error: "site_unknown" },
    ]);
    const bad = await w.s.app.request("/api/admin/webhooks", {
      method: "POST",
      headers: w.admin.headers(),
      body: "not json",
    });
    expect(bad.status).toBe(400);
    expect(await json(bad)).toEqual({ error: "invalid", detail: "body" });
    for (let i = 0; i < WEBHOOK_MAX; i++) w.hook({ name: `hook ${i}` });
    expect(await post({})).toEqual([409, { error: "too_many" }]);
    // patch
    const [first] = w.svc.list();
    const id = first?.id ?? "";
    const patch = async (over: Record<string, unknown>) => {
      const res = await call(w.admin, "PATCH", `/api/admin/webhooks/${id}`, over);
      return [res.status, await json(res)] as const;
    };
    expect(await patch({})).toEqual([400, { error: "invalid", detail: "empty" }]);
    expect(await patch({ url: "http://127.0.0.1:8420/x" })).toEqual([400, { error: "url_self" }]);
    expect(await patch({ kinds: ["nope"] })).toEqual([400, { error: "invalid", detail: "kinds" }]);
    // unknown ids
    for (const [method, path] of ROUTES.slice(2)) {
      const res = await call(w.admin, method, path, {});
      if (method === "PATCH") continue;
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await json(res)).toEqual({ error: "not_found" });
    }
    expect((await call(w.admin, "PATCH", `/api/admin/webhooks/${X}`, { name: "x" })).status).toBe(
      404,
    );
  });

  it("pause, resume, rotate: 200 with the webhook; 409 already_paused and not_paused; the choice must be send or skip", async () => {
    const w = await world();
    const { id } = w.hook();
    const at = (suffix: string) => `/api/admin/webhooks/${id}${suffix}`;
    expect(await json(await call(w.admin, "POST", at("/pause")))).toMatchObject({
      webhook: { active: false, paused_reason: "admin" },
    });
    const again = await call(w.admin, "POST", at("/pause"));
    expect([again.status, await json(again)]).toEqual([409, { error: "already_paused" }]);
    const wrong = await call(w.admin, "POST", at("/resume"), { waiting: "later" });
    expect([wrong.status, await json(wrong)]).toEqual([
      400,
      { error: "invalid", detail: "waiting" },
    ]);
    const resumed = await call(w.admin, "POST", at("/resume"), { waiting: "skip" });
    expect(resumed.status).toBe(200);
    expect(await json(resumed)).toMatchObject({ waiting: "skip", webhook: { active: true } });
    const notPaused = await call(w.admin, "POST", at("/resume"));
    expect([notPaused.status, await json(notPaused)]).toEqual([409, { error: "not_paused" }]);
    // no body at all means «send»
    await call(w.admin, "POST", at("/pause"));
    const plain = await call(w.admin, "POST", at("/resume"));
    expect(await json(plain)).toMatchObject({ waiting: "send" });
    const rotated = await json<{ secret: string; webhook: { secret_rotated_at: number } }>(
      await call(w.admin, "POST", at("/rotate-secret")),
    );
    expect(rotated.secret).toMatch(/^whsec_/);
    expect(rotated.webhook.secret_rotated_at).toBe(w.s.clock.now());
    // delete
    const gone = await call(w.admin, "DELETE", at(""));
    expect(gone.status).toBe(204);
    expect((await call(w.admin, "DELETE", at(""))).status).toBe(404);
  });
});

describe("the test event and the delivery log over HTTP", () => {
  it("a test is awaited and answers the delivery whatever came of it; Send again and the log follow", async () => {
    const w = await world();
    const { id } = w.hook();
    const at = (suffix: string) => `/api/admin/webhooks/${id}${suffix}`;
    w.sink.respond({ status: 500, body: "SECRET-RESPONSE" });
    const failed = await call(w.admin, "POST", at("/test"));
    expect(failed.status).toBe(200);
    const failedBody = await json<{
      delivery: { id: string; status: string; error: string; test: boolean };
    }>(failed);
    expect(failedBody.delivery).toMatchObject({ status: "failed", error: "http_500", test: true });
    expect(JSON.stringify(failedBody)).not.toContain("SECRET-RESPONSE");
    w.sink.respond({ status: 200 });
    const ok = await json<{ delivery: { status: string; response_code: number } }>(
      await call(w.admin, "POST", at("/test")),
    );
    expect(ok.delivery).toMatchObject({ status: "delivered", response_code: 200 });
    // a test is not sent again
    const again = await call(
      w.admin,
      "POST",
      at(`/deliveries/${failedBody.delivery.id}/redeliver`),
    );
    expect([again.status, await json(again)]).toEqual([409, { error: "test_delivery" }]);
    // a real delivery: the log, its body, Send again
    await w.wo("Press stuck");
    await w.flush();
    const log = await json<{
      deliveries: Array<{ id: string; kind: string; test: boolean }>;
      next: string | null;
    }>(await call(w.admin, "GET", at("/deliveries")));
    expect(log.deliveries.map((d) => d.kind).sort()).toEqual([
      "webhook.test",
      "webhook.test",
      "work_order.created",
    ]);
    expect(log.next).toBeNull();
    expect(JSON.stringify(log)).not.toContain('"body"');
    const real = log.deliveries.find((d) => !d.test);
    const one = await json<{ delivery: { id: string }; body: string }>(
      await call(w.admin, "GET", at(`/deliveries/${real?.id}`)),
    );
    expect(JSON.parse(one.body)).toMatchObject({
      kind: "work_order.created",
      record: { title: "Press stuck" },
    });
    // the pump stands still, so the row stays pending between the two calls
    w.svc.stop();
    const sentAgain = await call(w.admin, "POST", at(`/deliveries/${real?.id}/redeliver`));
    expect(sentAgain.status).toBe(200);
    expect(await json(sentAgain)).toMatchObject({
      delivery: { id: real?.id, status: "pending", attempts: 0 },
    });
    const twice = await call(w.admin, "POST", at(`/deliveries/${real?.id}/redeliver`));
    expect([twice.status, await json(twice)]).toEqual([409, { error: "already_pending" }]);
    w.svc.start();
    await w.svc.idle();
    // the filter and the paging
    const delivered = await json<{ deliveries: unknown[] }>(
      await call(w.admin, "GET", at("/deliveries?status=delivered&limit=1")),
    );
    expect(delivered.deliveries).toHaveLength(1);
    expect((await call(w.admin, "GET", at("/deliveries?status=bogus"))).status).toBe(400);
    expect((await call(w.admin, "GET", at("/deliveries?limit=abc"))).status).toBe(400);
    expect((await call(w.admin, "GET", at("/deliveries/NOPE"))).status).toBe(404);
    // Send the failed again: none are failed (the failed one is a test)
    expect(await json(await call(w.admin, "POST", at("/redeliver-failed")))).toEqual({ n: 0 });
    // while paused: 409 on both
    await call(w.admin, "POST", at("/pause"));
    const pausedAgain = await call(w.admin, "POST", at(`/deliveries/${real?.id}/redeliver`));
    expect([pausedAgain.status, await json(pausedAgain)]).toEqual([
      409,
      { error: "webhook_paused" },
    ]);
    const pausedAll = await call(w.admin, "POST", at("/redeliver-failed"));
    expect([pausedAll.status, await json(pausedAll)]).toEqual([409, { error: "webhook_paused" }]);
    // but a test goes out paused
    expect((await call(w.admin, "POST", at("/test"))).status).toBe(200);
  });
});

describe("the audit (contracts §116.13)", () => {
  it("every change is audited with the administrator and the URL's origin only — never a path, a query or a secret", async () => {
    const w = await world();
    const made = await json<{ webhook: { id: string }; secret: string }>(
      await call(
        w.admin,
        "POST",
        "/api/admin/webhooks",
        body(w, { site_id: w.site, format: "slack" }),
      ),
    );
    const id = made.webhook.id;
    const at = (suffix: string) => `/api/admin/webhooks/${id}${suffix}`;
    await call(w.admin, "PATCH", at(""), {
      name: "Chat",
      url: w.sink.url("/other/SECRET-PATH-2?token=SECRET-QUERY-2"),
    });
    await call(w.admin, "POST", at("/pause"));
    await call(w.admin, "POST", at("/resume"), { waiting: "skip" });
    const rotated = await json<{ secret: string }>(
      await call(w.admin, "POST", at("/rotate-secret")),
    );
    w.sink.respond({ status: 200 });
    await call(w.admin, "POST", at("/test"));
    await w.wo("x");
    await w.flush();
    const [delivery] = w.rows(id).filter((r) => r.test === 0);
    await call(w.admin, "POST", at(`/deliveries/${delivery?.id}/redeliver`));
    await call(w.admin, "POST", at("/redeliver-failed"));
    await call(w.admin, "DELETE", at(""));
    const events = w.s.runtime
      .listAudit(200)
      .filter((e) => e.what.startsWith("webhook_"))
      .reverse();
    expect(events.map((e) => e.what)).toEqual([
      "webhook_created",
      "webhook_updated",
      "webhook_paused",
      "webhook_resumed",
      "webhook_secret_rotated",
      "webhook_test_sent",
      "webhook_redelivered",
      "webhook_redelivered",
      "webhook_deleted",
    ]);
    const origin = `http://127.0.0.1:${w.sink.port}`;
    expect(events.map((e) => e.who)).toEqual(events.map(() => w.admin.person_id));
    expect(events[0]?.detail).toEqual({
      webhook_id: id,
      name: "ERP",
      origin,
      format: "slack",
      site_id: w.site,
      kinds: ["work_order.created", "work_order.done"],
    });
    expect(events[1]?.detail).toEqual({ webhook_id: id, fields: ["name", "url"], origin });
    expect(events[2]?.detail).toEqual({ webhook_id: id, reason: "admin" });
    expect(events[3]?.detail).toEqual({ webhook_id: id, waiting: "skip", n: 0 });
    expect(events[4]?.detail).toEqual({ webhook_id: id });
    expect(events[5]?.detail).toEqual({ webhook_id: id, status: "delivered", response_code: 200 });
    expect(events[6]?.detail).toEqual({ webhook_id: id, delivery_id: delivery?.id });
    expect(events[7]?.detail).toEqual({ webhook_id: id, n: 0 });
    expect(events[8]?.detail).toEqual({ webhook_id: id, name: "Chat" });
    const all = JSON.stringify(w.s.runtime.listAudit(200));
    for (const secret of ["SECRET-PATH", "SECRET-QUERY", made.secret, rotated.secret]) {
      expect(all, secret).not.toContain(secret);
    }
    // the node and address of the call are on the line
    expect(events[0]?.node).not.toBeNull();
  });
});
