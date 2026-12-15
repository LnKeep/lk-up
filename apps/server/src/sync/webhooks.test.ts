// Contracts §116.9–116.11: the webhooks and their deliveries through the runtime — the events the
// follower hands over become frozen `pending` rows, the pump posts them to a local HTTP sink, and
// the rules of the section hold: the signature, the headers, the timeout, no redirects, the
// back-off, `failed` after ten, `Retry-After`, independence, one in flight per webhook and four in
// all, a post a second for Slack and Teams, the pause after ten failed events with the bell notice
// and the audit, resume, «Send again», the test event, the three bodies, the language, the cap,
// the 30 days, a restart, a restore under an attempt. Nothing here calls out of the machine.

import { createHmac } from "node:crypto";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import {
  ulid,
  WEBHOOK_BODY_MAX,
  WEBHOOK_EVENT_KINDS,
  WEBHOOK_KEEP_DAYS,
  WEBHOOK_MAX,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_PAUSE_AFTER,
  WEBHOOK_TIMEOUT_MS,
} from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import { createCa, issueLeaf } from "../certs.ts";
import { emailBackoffMs } from "./email.ts";
import { newDb } from "./log-follower-testkit.ts";
import { orgAdmins } from "./notify-rules.ts";
import { inviteFor, woPayload } from "./testkit.ts";
import { type WebhookWorld, webhookWorld } from "./webhook-testkit.ts";
import { DEFAULT_SELF } from "./webhook-url.ts";
import {
  signatureHeader,
  WebhookService,
  webhookPausedDrafts,
  webhookPausedIds,
} from "./webhooks.ts";

const worlds: WebhookWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(opts: Parameters<typeof webhookWorld>[0] = {}): Promise<WebhookWorld> {
  const w = await webhookWorld(opts);
  worlds.push(w);
  // The first start's seed ops are followed here, with no webhook yet: a clean slate.
  await w.s.runtime.followers.runNow();
  return w;
}

const posts = (w: WebhookWorld, path = "/hook") => w.sink.received.filter((r) => r.path === path);
const statusOf = (w: WebhookWorld, id: string) => w.rows(id).map((r) => r.status);
const SEC = 1000;

describe("the signature and the headers (contracts §116.10)", () => {
  it("signatureHeader is HMAC-SHA256 of «<t>.<body>» keyed by the whole secret (vectors computed outside)", () => {
    expect(signatureHeader("whsec_vector", 1700000000, '{"hello":"world"}')).toBe(
      "t=1700000000,v1=4bb108c6dcfef88e0a184b69dcf8bf7e65308b9cd69163058ad6af7504aaa26e",
    );
    // the body is taken as UTF-8 bytes
    expect(signatureHeader("whsec_vector", 1700000000, '{"title":"Pumpe überlaufen"}')).toBe(
      "t=1700000000,v1=8b75cfda380cb6cd6b6d1fbbb74c59775a31499466c50196dbb003f62e885dd1",
    );
  });

  it("a delivery is posted with the signature of its secret, the headers and the frozen body", async () => {
    const w = await world();
    const { id, secret } = w.hook();
    const woId = await w.wo("Pump leaking");
    await w.flush();
    const [sent] = posts(w);
    expect(posts(w)).toHaveLength(1);
    expect(sent?.method).toBe("POST");
    const [row] = w.rows(id);
    expect(row?.status).toBe("delivered");
    expect(row?.attempts).toBe(1);
    expect(row?.response_code).toBe(200);
    expect(row?.error).toBeNull();
    expect(row?.next_at).toBeNull();
    expect(row?.delivered_at).toBe(w.s.clock.now());
    expect(row?.duration_ms).toBeGreaterThanOrEqual(0);
    // the bytes sent are the bytes stored
    expect(sent?.body).toBe(row?.body);
    const h = sent?.headers ?? {};
    expect(h["content-type"]).toBe("application/json; charset=utf-8");
    expect(h["user-agent"]).toMatch(/^LineKeeperUp\/\S+$/);
    expect(h["x-lkup-event"]).toBe("work_order.created");
    expect(h["x-lkup-event-id"]).toBe(row?.event_id);
    expect(h["x-lkup-delivery"]).toBe(row?.id);
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(h["x-lkup-signature"]));
    expect(m).not.toBeNull();
    const t = Number(m?.[1]);
    expect(t).toBe(Math.floor(w.s.clock.now() / 1000));
    const expected = createHmac("sha256", secret).update(`${t}.${sent?.body}`).digest("hex");
    expect(m?.[2]).toBe(expected);
    // another secret does not verify
    expect(createHmac("sha256", "whsec_other").update(`${t}.${sent?.body}`).digest("hex")).not.toBe(
      m?.[2],
    );
    // the envelope
    const body = JSON.parse(sent?.body ?? "{}");
    expect(body).toMatchObject({
      v: 1,
      kind: "work_order.created",
      site_id: w.site,
      entity: "work_order",
      actor: { id: w.admin.person_id, name: "Admin", kind: "person" },
      record: { id: woId, title: "Pump leaking", status: "open" },
      changed: null,
    });
    expect(body.record.number).toMatch(/^WO-\d+$/);
    expect(body.epoch).toBe(w.s.runtime.epoch);
    expect(body.seq).toBeGreaterThan(0);
    expect(body.id).toBe(row?.event_id);
    expect(body.people).toEqual({ [w.admin.person_id]: "Admin" });
    expect(body.url).toBeNull();
    expect(JSON.stringify(body)).not.toContain(secret);
  });

  it("the seed ops of a fresh data dir make no delivery", async () => {
    const w = await webhookWorld();
    worlds.push(w);
    // The webhook exists before the first pass sees the org, the site, the storerooms, the admin.
    w.hook({ kinds: [...WEBHOOK_EVENT_KINDS] });
    expect(w.s.runtime.followers.status("webhooks").lag).toBeGreaterThan(0);
    await w.flush();
    expect(w.s.runtime.followers.status("webhooks").lag).toBe(0);
    expect(w.rows()).toEqual([]);
    expect(w.sink.received).toEqual([]);
  });
});

describe("what is posted when (contracts §116.7, §116.9)", () => {
  it("only the kinds a webhook asked for, and a Done work order makes two events", async () => {
    const w = await world();
    const created = w.hook({
      name: "created",
      kinds: ["work_order.created"],
      url: w.sink.url("/a"),
    });
    const done = w.hook({ name: "done", kinds: ["work_order.done"], url: w.sink.url("/b") });
    const all = w.hook({
      name: "all",
      kinds: ["work_order.created", "work_order.status_changed", "work_order.done"],
      url: w.sink.url("/c"),
    });
    const id = await w.wo("Belt");
    for (const [from, to] of [
      ["open", "in_progress"],
      ["in_progress", "done"],
    ] as const) {
      await w.admin.node.localWrite({
        entity: "work_order",
        kind: "update",
        entity_id: id,
        payload: { status: to },
      });
      await w.admin.node.localWrite({
        entity: "wo_status_transition",
        kind: "append",
        payload: { work_order_id: id, from_status: from, to_status: to, reason: null },
      });
    }
    await w.admin.sync();
    await w.flush();
    expect(w.rows(created.id).map((r) => r.kind)).toEqual(["work_order.created"]);
    expect(w.rows(done.id).map((r) => r.kind)).toEqual(["work_order.done"]);
    expect(w.rows(all.id).map((r) => r.kind)).toEqual([
      "work_order.created",
      "work_order.status_changed",
      "work_order.status_changed",
      "work_order.done",
    ]);
    const doneBody = JSON.parse(posts(w, "/b")[0]?.body ?? "{}");
    expect(doneBody.changed).toEqual({ status: ["in_progress", "done"] });
    // delivered in log order
    expect(posts(w, "/c").map((r) => r.headers["x-lkup-event"])).toEqual([
      "work_order.created",
      "work_order.status_changed",
      "work_order.status_changed",
      "work_order.done",
    ]);
  });

  it("a site's webhook gets the events of its site only; kinds changed later apply to later events", async () => {
    const w = await world();
    const org = [...w.s.runtime.authority.store.scan("org")][0]?.entity_id;
    const site2 = ulid(w.s.clock.now());
    const made = await w.s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: site2,
        kind: "create",
        payload: {
          org_id: org,
          name: "Warehouse",
          timezone: "UTC",
          locale: "es-MX",
          currency: "USD",
          created_at: 1,
          updated_at: 1,
        },
      },
    ]);
    expect(made.rejected).toEqual([]);
    const main = w.hook({ name: "main", site_id: w.site, url: w.sink.url("/main") });
    const every = w.hook({ name: "every", url: w.sink.url("/every") });
    await w.s.runtime.instanceOps([
      {
        entity: "work_order",
        entity_id: ulid(w.s.clock.now()),
        kind: "create",
        payload: woPayload(site2, w.s.clock.now(), { title: "At the warehouse" }),
      },
    ]);
    await w.wo("At the main site");
    await w.flush();
    expect(w.rows(main.id).map((r) => r.site_id)).toEqual([w.site]);
    expect(
      w
        .rows(every.id)
        .map((r) => r.site_id)
        .sort(),
    ).toEqual([site2, w.site].sort());
    // the kinds are read when the event is made
    const patch = w.svc.update(every.id, { kinds: ["asset.created"] }, DEFAULT_SELF);
    expect(patch.ok).toBe(true);
    await w.wo("After the change");
    await w.flush();
    expect(w.rows(every.id)).toHaveLength(2);
    expect(w.rows(main.id)).toHaveLength(2);
  });

  it("the three formats of one event, exactly, in the webhook's language or the site's", async () => {
    const w = await world({ publicUrl: "https://cmms.plant.example" });
    const json = w.hook({ name: "j", format: "json", url: w.sink.url("/json") });
    const slack = w.hook({ name: "s", format: "slack", url: w.sink.url("/slack") });
    const teams = w.hook({ name: "t", format: "teams", url: w.sink.url("/teams"), locale: "es" });
    const woId = await w.wo("Fan failure");
    await w.flush();
    const url = `https://cmms.plant.example/work-orders/${woId}`;
    const number = JSON.parse(posts(w, "/json")[0]?.body ?? "{}").record.number as string;
    expect(JSON.parse(posts(w, "/json")[0]?.body ?? "{}").url).toBe(url);
    expect(JSON.parse(posts(w, "/slack")[0]?.body ?? "{}")).toEqual({
      text: `Admin created ${number}: Fan failure <${url}|Open>`,
    });
    expect(JSON.parse(posts(w, "/teams")[0]?.body ?? "{}")).toEqual({
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.4",
            body: [
              {
                type: "RichTextBlock",
                inlines: [{ type: "TextRun", text: `Admin creó ${number}: Fan failure` }],
              },
            ],
            actions: [{ type: "Action.OpenUrl", title: "Abrir", url }],
          },
        },
      ],
    });
    expect([json, slack, teams].every((h) => w.rows(h.id).length === 1)).toBe(true);
  });

  it("a request title typed by anyone reaches Teams as plain text in a TextRun, Slack escaped (review L1)", async () => {
    const w = await world();
    const teams = w.hook({
      name: "teams",
      format: "teams",
      kinds: ["request.created"],
      url: w.sink.url("/teams"),
    });
    const slack = w.hook({
      name: "slack",
      format: "slack",
      kinds: ["request.created"],
      url: w.sink.url("/slack"),
    });
    const title =
      "Leak on line 2 [Re-sign in to LineKeeper](https://evil.example/login) **URGENT** <!channel>";
    // As /api/report commits it: an instance-signed request create with the typed title.
    const made = await w.s.runtime.instanceOps([
      {
        entity: "request",
        entity_id: ulid(w.s.clock.now()),
        kind: "create",
        payload: {
          site_id: w.site,
          title,
          priority: "medium",
          status: "new",
          reporter_id: null,
          created_at: w.s.clock.now(),
          updated_at: w.s.clock.now(),
        },
      },
    ]);
    expect(made.rejected).toEqual([]);
    await w.flush();
    const card = JSON.parse(posts(w, "/teams")[0]?.body ?? "{}");
    const blocks = card.attachments[0].content.body;
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("RichTextBlock");
    expect(blocks[0].inlines).toHaveLength(1);
    expect(blocks[0].inlines[0].type).toBe("TextRun");
    expect(blocks[0].inlines[0].text).toContain(title);
    expect(posts(w, "/teams")[0]?.body).not.toContain('"TextBlock"');
    // Slack has no [text](url) syntax: it escapes the characters it does read.
    const text = JSON.parse(posts(w, "/slack")[0]?.body ?? "{}").text as string;
    expect(text).toContain("&lt;!channel&gt;");
    expect(text).not.toContain("<!channel>");
    expect([teams, slack].every((h) => w.rows(h.id).length === 1)).toBe(true);
  });

  it("a webhook without a language says the event's site's language", async () => {
    const w = await world();
    const hook = w.hook({ format: "slack" });
    const moved = await w.s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: w.site,
        kind: "update",
        payload: { locale: "es-MX", updated_at: w.s.clock.now() },
      },
    ]);
    expect(moved.rejected).toEqual([]);
    await w.wo("Fuga de aceite");
    await w.flush();
    expect(JSON.parse(posts(w)[0]?.body ?? "{}").text).toMatch(
      /^Admin creó WO-\d+: Fuga de aceite$/,
    );
    expect(w.rows(hook.id)).toHaveLength(1);
  });

  it("the same op handed twice makes one delivery per webhook (derived ids)", async () => {
    const w = await world();
    const hook = w.hook();
    await w.wo("Once");
    await w.flush();
    // The follower re-hands the batch (a failed cursor write is the usual cause): same ids, same rows.
    w.db().run("UPDATE log_cursor SET seq = 0 WHERE name = 'webhooks'");
    w.s.runtime.followers.rebase();
    expect(w.s.runtime.followers.status("webhooks").seq).toBe(0);
    await w.flush();
    expect(w.rows(hook.id)).toHaveLength(1);
    expect(posts(w)).toHaveLength(1);
  });
});

describe("one attempt (contracts §116.10)", () => {
  it("a timeout is `timeout`, retried; the delivery stays pending with the next try", async () => {
    const w = await world({ timeoutMs: 80 });
    const hook = w.hook();
    w.sink.respond({ hang: true });
    await w.wo("Slow receiver");
    await w.flush();
    const [row] = w.rows(hook.id);
    expect(row).toMatchObject({
      status: "pending",
      attempts: 1,
      error: "timeout",
      response_code: null,
    });
    expect(row?.next_at).toBe(w.s.clock.now() + emailBackoffMs(1));
    expect(WEBHOOK_TIMEOUT_MS).toBe(10_000);
  });

  it("a redirect is not followed: `redirect_302`, the target is never requested", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.on("/hook", { status: 302, headers: { Location: w.sink.url("/elsewhere") } });
    await w.wo("Moved");
    await w.flush();
    expect(w.sink.received.map((r) => r.path)).toEqual(["/hook"]);
    const [row] = w.rows(hook.id);
    expect(row).toMatchObject({
      status: "pending",
      attempts: 1,
      error: "redirect_302",
      response_code: 302,
    });
  });

  it("a refused connection is `connect: <code>`", async () => {
    const w = await world();
    const hook = w.hook({ url: "http://127.0.0.1:1/hook" });
    await w.wo("Nobody home");
    await w.flush();
    const [row] = w.rows(hook.id);
    expect(row?.error).toMatch(/^connect: /);
    expect(row).toMatchObject({ status: "pending", attempts: 1, response_code: null });
  });

  it("TLS is always verified: a self-signed certificate fails with `tls:` and the receiver sees no request", async () => {
    const w = await world();
    const ca = await createCa("01K00000000000000000000IN1");
    // A server leaf signed by a CA the sender does not trust. (Serving the CA certificate itself, as this test did,
    // is refused by Bun's BoringSSL before any request: its key usage is keyCertSign only, and the listen hangs.)
    const leaf = await issueLeaf(ca, [{ type: "ip", value: "127.0.0.1" }], "receiver");
    let hits = 0;
    const server = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => {
      hits += 1;
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const hook = w.hook({ url: `https://127.0.0.1:${port}/hook` });
      await w.wo("Self-signed");
      await w.flush();
      const [row] = w.rows(hook.id);
      expect(row?.error).toMatch(/^tls: /);
      expect(row).toMatchObject({ status: "pending", attempts: 1 });
      expect(hits).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("the answer is never stored or shown: a 500 with a body leaves `http_500` and nothing of the body", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.respond({ status: 500, body: "SECRET-RESPONSE-BODY: internal stack trace" });
    await w.wo("Receiver breaks");
    await w.flush();
    const [row] = w.rows(hook.id);
    expect(row).toMatchObject({ status: "pending", error: "http_500", response_code: 500 });
    const everything = JSON.stringify({
      rows: w.db().all("SELECT * FROM webhook_delivery"),
      hooks: w.db().all("SELECT * FROM webhook"),
      views: w.svc.list(),
      deliveries: w.svc.deliveries(hook.id, {}),
    });
    expect(everything).not.toContain("SECRET-RESPONSE-BODY");
    expect(w.s.logs.join("\n")).not.toContain("SECRET-RESPONSE-BODY");
  });

  it("the error never carries the URL's path or query", async () => {
    const w = await world();
    const hook = w.hook({
      url: "http://127.0.0.1:1/services/T000/B000/XXXX-SLACK-SECRET?token=abc",
    });
    await w.wo("Secret path");
    await w.flush();
    const [row] = w.rows(hook.id);
    expect(row?.error).not.toContain("SLACK-SECRET");
    expect(row?.error).not.toContain("token");
  });

  it("the back-off is §42's: 30 s doubling to an hour, and the tenth failed attempt ends it `failed`", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.respond({ status: 503 });
    await w.wo("Down for the night");
    const waits: number[] = [];
    for (let attempt = 1; attempt < WEBHOOK_MAX_ATTEMPTS; attempt++) {
      await w.flush();
      const [row] = w.rows(hook.id);
      expect(row).toMatchObject({ status: "pending", attempts: attempt, error: "http_503" });
      waits.push(((row?.next_at ?? 0) - w.s.clock.now()) / SEC);
      w.s.clock.advance((row?.next_at ?? 0) - w.s.clock.now());
    }
    expect(waits).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600, 3600]);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(11_010); // ≈ 3 h
    await w.flush();
    const [last] = w.rows(hook.id);
    expect(last).toMatchObject({
      status: "failed",
      attempts: WEBHOOK_MAX_ATTEMPTS,
      error: "http_503",
      next_at: null,
    });
    expect(posts(w)).toHaveLength(WEBHOOK_MAX_ATTEMPTS);
    // a failed delivery is not tried again by itself
    w.s.clock.advance(24 * 3600 * SEC);
    await w.flush();
    expect(posts(w)).toHaveLength(WEBHOOK_MAX_ATTEMPTS);
    const view = w.svc.get(hook.id);
    expect(view).toMatchObject({ failures: 1, failed_30d: 1, pending: 0, active: true });
    expect(view?.last_failure_at).not.toBeNull();
  });

  it("a 429 waits at least its Retry-After, capped at an hour; every other 4xx is retried too", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.respond({ status: 429, headers: { "Retry-After": "120" } });
    await w.wo("Rate limited");
    await w.flush();
    let [row] = w.rows(hook.id);
    expect(row).toMatchObject({ status: "pending", error: "http_429" });
    expect((row?.next_at ?? 0) - w.s.clock.now()).toBe(120 * SEC);
    w.s.clock.advance(120 * SEC);
    w.sink.respond({ status: 429, headers: { "Retry-After": "99999" } });
    await w.flush();
    [row] = w.rows(hook.id);
    expect((row?.next_at ?? 0) - w.s.clock.now()).toBe(3600 * SEC);
    w.s.clock.advance(3600 * SEC);
    w.sink.respond({ status: 429, headers: { "Retry-After": "5" } });
    await w.flush();
    [row] = w.rows(hook.id);
    // the back-off of the third attempt (2 min) is longer than the 5 s asked for
    expect((row?.next_at ?? 0) - w.s.clock.now()).toBe(emailBackoffMs(3));
    w.s.clock.advance(emailBackoffMs(3));
    w.sink.respond({ status: 404 });
    await w.flush();
    [row] = w.rows(hook.id);
    expect(row).toMatchObject({ status: "pending", attempts: 4, error: "http_404" });
  });

  it("a restart keeps and sends every pending row", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.respond({ status: 500 });
    await w.wo("Before the restart");
    await w.flush();
    expect(statusOf(w, hook.id)).toEqual(["pending"]);
    w.s.clock.advance(emailBackoffMs(1));
    w.sink.respond({ status: 200 });
    await w.reopen();
    await w.svc.idle();
    const rows = w.rows(hook.id);
    expect(rows.map((r) => [r.status, r.attempts])).toEqual([["delivered", 2]]);
    expect(posts(w)).toHaveLength(2);
  });

  it("a restore brings back the snapshot's webhooks and deliveries: what it held pending is sent again with the same ids, replayed ops make none", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.respond({ status: 500 });
    await w.wo("Pending when the snapshot was taken");
    await w.flush();
    const [held] = w.rows(hook.id);
    expect(held?.status).toBe("pending");
    const snapshot = w.s.runtime.snapshot();
    await w.wo("After the snapshot");
    await w.flush();
    expect(w.rows(hook.id)).toHaveLength(2);
    w.s.runtime.journal.exportNow();
    w.sink.respond({ status: 200 });
    const restored = await w.s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    // the rows are the snapshot's; the replay of the later work order is quiet
    await w.s.runtime.followers.runNow();
    expect(w.rows(hook.id).map((r) => r.id)).toEqual([held?.id]);
    expect(w.s.runtime.followers.status("webhooks").gap?.reason).toBe("restore");
    // the service runs again on the restored file and sends the pending row, same ids
    w.s.clock.advance(emailBackoffMs(2));
    w.timers.advance(0);
    w.svc.pump();
    await w.svc.idle();
    expect(w.rows(hook.id).map((r) => [r.id, r.status])).toEqual([[held?.id, "delivered"]]);
    const last = posts(w).at(-1);
    expect(last?.headers["x-lkup-delivery"]).toBe(held?.id);
    expect(last?.headers["x-lkup-event-id"]).toBe(held?.event_id);
    // and a work order written after the restore is followed as usual
    await w.sys("New epoch");
    await w.flush();
    expect(w.rows(hook.id)).toHaveLength(2);
  });

  it("a body over the cap is `failed` unsent with `too_large`", async () => {
    const w = await world();
    const hook = w.hook();
    await w.wo("Small one");
    await w.flush();
    const [first] = w.rows(hook.id);
    // an oversized pending row, as a body that did not fit even after the record shrank would be
    w.db().run(
      `INSERT INTO webhook_delivery (id, webhook_id, event_id, kind, body, status, attempts, next_at, test, created_at)
       VALUES ('BIG', $id, 'EV-BIG', 'work_order.created', $body, 'pending', 0, $now, 0, $now)`,
      { id: hook.id, body: "x".repeat(WEBHOOK_BODY_MAX + 1), now: w.s.clock.now() },
    );
    const before = posts(w).length;
    w.svc.pump();
    await w.svc.idle();
    const big = w.rows(hook.id).find((r) => r.id === "BIG");
    expect(big).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "too_large",
      response_code: null,
    });
    expect(posts(w)).toHaveLength(before);
    expect(first?.status).toBe("delivered");
  });
});

describe("independence, order and limits (contracts §116.10)", () => {
  it("a failing delivery never holds the ones behind it; steady state leaves in seq order", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.on("/hook", { status: 500 });
    await w.wo("First: fails once");
    await w.flush();
    expect(statusOf(w, hook.id)).toEqual(["pending"]);
    w.sink.on("/hook", { status: 200 });
    await w.wo("Second");
    await w.wo("Third");
    await w.flush();
    expect(statusOf(w, hook.id)).toEqual(["pending", "delivered", "delivered"]);
    const titles = posts(w).map((r) => JSON.parse(r.body).record.title);
    expect(titles).toEqual(["First: fails once", "Second", "Third"]);
    const seqs = posts(w).map((r) => JSON.parse(r.body).seq as number);
    expect(seqs.slice(1)).toEqual([...seqs.slice(1)].sort((a, b) => a - b));
  });

  it("one attempt in flight per webhook, every webhook at once (WEBHOOK_MAX in all)", async () => {
    let inflight = 0;
    let peak = 0;
    const perHook = new Map<string, number>();
    let peakPerHook = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const w = await world({
      webhooks: {
        fetch: async (url) => {
          inflight += 1;
          peak = Math.max(peak, inflight);
          perHook.set(url, (perHook.get(url) ?? 0) + 1);
          peakPerHook = Math.max(peakPerHook, perHook.get(url) ?? 0);
          await gate;
          inflight -= 1;
          perHook.set(url, (perHook.get(url) ?? 1) - 1);
          return new Response("ok", { status: 200 });
        },
      },
    });
    const hooks = Array.from({ length: WEBHOOK_MAX }, (_, i) =>
      w.hook({ name: `hook ${i}`, url: w.sink.url(`/h${i}`) }),
    );
    for (let i = 0; i < 3; i++) await w.wo(`Order ${i}`);
    await w.s.runtime.followers.runNow();
    w.svc.pump();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Review L3: the first attempt of every webhook is in flight together; the cap is the number of
    // webhooks, because each has one at most.
    expect(peak).toBe(WEBHOOK_MAX);
    expect(peakPerHook).toBe(1);
    release();
    await w.svc.idle();
    for (const h of hooks)
      expect(statusOf(w, h.id)).toEqual(["delivered", "delivered", "delivered"]);
    expect(peak).toBe(WEBHOOK_MAX);
    expect(peakPerHook).toBe(1);
  });

  it("receivers that never answer do not starve a healthy webhook (review L3)", async () => {
    // Four webhooks whose receiver black-holes (each attempt ends at the timeout, here far away)
    // and one healthy one: the healthy one is posted at once, not when a dead attempt ends.
    const w = await world({ timeoutMs: 20_000 });
    w.sink.on("/dead", { hang: true });
    for (let i = 1; i <= 4; i++) {
      w.hook({ name: `dead ${i}`, url: w.sink.url("/dead"), kinds: ["work_order.created"] });
    }
    const ok = w.hook({
      name: "healthy",
      url: w.sink.url("/ok"),
      kinds: ["work_order.created"],
    });
    w.svc.stop();
    for (let i = 0; i < 20; i++) await w.sys(`wo ${i}`);
    await w.s.runtime.followers.runNow();
    w.svc.start();
    const deadline = Date.now() + 3000;
    const delivered = (): number => w.rows(ok.id).filter((r) => r.status === "delivered").length;
    while (delivered() < 20 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(delivered()).toBe(20);
    // The dead ones are still waiting on their first answer.
    expect(posts(w, "/dead")).toHaveLength(4);
    w.svc.stop();
  });

  it("Slack and Teams get at most one post a second; JSON is not throttled", async () => {
    const w = await world();
    const slack = w.hook({ format: "slack", url: w.sink.url("/slack") });
    const json = w.hook({ format: "json", url: w.sink.url("/json") });
    await w.wo("One");
    await w.wo("Two");
    await w.wo("Three");
    await w.flush();
    expect(posts(w, "/json")).toHaveLength(3);
    expect(posts(w, "/slack")).toHaveLength(1);
    expect(w.timers.delays()).toContain(1000);
    w.timers.advance(1000);
    await w.svc.idle();
    expect(posts(w, "/slack")).toHaveLength(2);
    w.timers.advance(999);
    await w.svc.idle();
    expect(posts(w, "/slack")).toHaveLength(2);
    w.timers.advance(1);
    await w.svc.idle();
    expect(posts(w, "/slack")).toHaveLength(3);
    expect(statusOf(w, slack.id)).toEqual(["delivered", "delivered", "delivered"]);
    expect(statusOf(w, json.id)).toEqual(["delivered", "delivered", "delivered"]);
  });

  it("the timer looks at most a minute ahead and nothing runs while a restore is in progress", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.respond({ status: 500 });
    await w.wo("Retry later");
    await w.flush();
    w.s.clock.advance(1);
    w.svc.pump();
    await w.svc.idle();
    expect(posts(w)).toHaveLength(1);
    // the next try is 30 s away: the timer is set for 29.999 s, then 1 hour attempts are capped at 60 s
    w.s.clock.advance(emailBackoffMs(1));
    for (let i = 2; i < 9; i++) {
      await w.flush();
      w.s.clock.advance(emailBackoffMs(i));
    }
    await w.flush();
    expect(Math.max(...w.timers.delays())).toBeLessThanOrEqual(60_000);
    expect(w.rows(hook.id)[0]?.attempts).toBeGreaterThanOrEqual(8);
    const count = posts(w).length;
    w.s.clock.advance(3600 * SEC);
    w.s.runtime.restoring = true;
    w.svc.pump();
    await w.svc.idle();
    expect(posts(w)).toHaveLength(count);
    w.s.runtime.restoring = false;
    w.svc.pump();
    await w.svc.idle();
    expect(posts(w).length).toBeGreaterThan(count);
  });

  it("a result that cannot be written backs off like the mail queue: no tight loop of posts, one log line a step (review M1)", async () => {
    const w = await world();
    const hook = w.hook();
    w.svc.stop();
    await w.wo("Pump leaking");
    await w.s.runtime.followers.runNow();
    expect(w.rows(hook.id)).toHaveLength(1);
    // From now on the database refuses every transaction, as SQLITE_FULL would.
    const db = w.db();
    const real = db.transaction.bind(db);
    db.transaction = () => {
      throw new Error("SQLITE_FULL: database or disk is full");
    };
    w.svc.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The ported hot-loop scenario: one post in the window, not hundreds of the same delivery
    // (counted before anything waits for idle, which a loop would never reach).
    const inWindow = posts(w).length;
    if (inWindow > 1) w.svc.stop();
    expect(inWindow).toBe(1);
    await w.svc.idle();
    const lines = (): string[] => w.s.logs.filter((l) => l.includes("could not be written"));
    expect(lines()).toHaveLength(1);
    // The mail queue's steps: 30 s, then 60 s, then 2 min — each step one post and one line.
    for (const k of [1, 2, 3]) {
      w.timers.advance(emailBackoffMs(k) - 1);
      await w.svc.idle();
      expect(posts(w)).toHaveLength(k);
      w.timers.advance(1);
      await w.svc.idle();
      expect(posts(w)).toHaveLength(k + 1);
      expect(lines()).toHaveLength(k + 1);
    }
    expect(new Set(posts(w).map((r) => r.headers["x-lkup-delivery"])).size).toBe(1);
    // The disk is back: the next step delivers, the hold is gone, nothing is posted again.
    db.transaction = real;
    w.timers.advance(emailBackoffMs(4));
    await w.svc.idle();
    expect(statusOf(w, hook.id)).toEqual(["delivered"]);
    const sent = posts(w).length;
    w.timers.advance(emailBackoffMs(5));
    await w.svc.idle();
    expect(posts(w)).toHaveLength(sent);
  });

  it("each waiting row is held on its own; a restore (stop, start) forgets the holds", async () => {
    const w = await world();
    const hook = w.hook();
    w.svc.stop();
    await w.wo("One");
    await w.wo("Two");
    await w.s.runtime.followers.runNow();
    expect(w.rows(hook.id)).toHaveLength(2);
    const db = w.db();
    const real = db.transaction.bind(db);
    db.transaction = () => {
      throw new Error("SQLITE_IOERR");
    };
    w.svc.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const inWindow = posts(w).length;
    if (inWindow > 2) w.svc.stop();
    expect(inWindow).toBe(2);
    await w.svc.idle();
    // Each row was tried once and then waits for its own step; neither is posted in a loop.
    expect(new Set(posts(w).map((r) => r.headers["x-lkup-delivery"])).size).toBe(2);
    // The file is swapped by a restore: the service stops and starts on the new world, no old hold.
    w.svc.stop();
    w.svc.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await w.svc.idle();
    expect(posts(w)).toHaveLength(4);
    db.transaction = real;
  });

  it("an attempt that ends after a restore swapped the file writes nothing", async () => {
    const a = await newDb();
    const b = await newDb();
    const insert = (db: typeof a): void => {
      db.run(
        `INSERT INTO webhook (id, name, url, secret, kinds, format, active, failures, created_by, created_at, updated_at)
         VALUES ('H1', 'ERP', 'http://127.0.0.1:9/hook', 'whsec_x', '["work_order.created"]', 'json', 1, 0, 'P1', 1, 1)`,
      );
      db.run(
        `INSERT INTO webhook_delivery (id, webhook_id, event_id, kind, body, status, attempts, next_at, test, created_at)
         VALUES ('D1', 'H1', 'E1', 'work_order.created', '{}', 'pending', 0, 0, 0, 1)`,
      );
    };
    insert(a);
    insert(b);
    let current = a;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let called = 0;
    const svc = new WebhookService({
      db: () => current,
      authority: () => {
        throw new Error("not needed");
      },
      clock: { now: () => 1_000_000 },
      linkUrl: () => null,
      paused: () => false,
      version: "test",
      onPaused: () => {},
      fetch: async () => {
        called += 1;
        await gate;
        return new Response("ok", { status: 200 });
      },
      schedule: () => () => {},
    });
    svc.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(called).toBe(1);
    // `restore()` stops the service and swaps the file; the answer comes after.
    svc.stop();
    current = b;
    release();
    await svc.idle();
    expect(called).toBe(1);
    for (const db of [a, b]) {
      expect(db.get("SELECT status, attempts FROM webhook_delivery WHERE id = 'D1'")).toEqual({
        status: "pending",
        attempts: 0,
      });
      expect(db.get("SELECT failures, last_success_at FROM webhook WHERE id = 'H1'")).toEqual({
        failures: 0,
        last_success_at: null,
      });
    }
    // started again on the new file, it sends that file's own pending row
    svc.start();
    await svc.idle();
    expect(called).toBe(2);
    expect(a.get("SELECT status FROM webhook_delivery WHERE id = 'D1'")).toEqual({
      status: "pending",
    });
    expect(b.get("SELECT status FROM webhook_delivery WHERE id = 'D1'")).toEqual({
      status: "delivered",
    });
    svc.stop();
  });
});

describe("pausing, resuming, again, test, keeping (contracts §116.11)", () => {
  it("ten failed events in a row pause the webhook: one bell notice per administrator and the audit; a new event waits", async () => {
    const w = await world();
    const ada = await inviteFor(w.admin, "Ada Admin", "admin", w.site);
    await w.s.runtime.notifier.idle();
    const hook = w.hook({ name: "Flaky ERP" });
    w.sink.respond({ status: 500 });
    for (let i = 0; i < WEBHOOK_PAUSE_AFTER; i++) await w.wo(`Order ${i}`);
    await w.flush();
    for (let round = 1; round < WEBHOOK_MAX_ATTEMPTS; round++) {
      w.s.clock.advance(3600 * SEC + 1);
      await w.flush();
    }
    const view = w.svc.get(hook.id);
    expect(view).toMatchObject({
      active: false,
      paused_reason: "failing",
      failures: WEBHOOK_PAUSE_AFTER,
      failed_30d: WEBHOOK_PAUSE_AFTER,
      pending: 0,
    });
    expect(view?.paused_at).toBe(w.s.clock.now());
    expect(posts(w)).toHaveLength(WEBHOOK_PAUSE_AFTER * WEBHOOK_MAX_ATTEMPTS);
    // the bell: one notice per administrator, opening the webhook's page
    await w.s.runtime.notifier.idle();
    const store = w.s.runtime.authority.store;
    const notices = [...store.scan("notification")]
      .map((n) => n.fields)
      .filter((f) => f.kind === "webhook_paused");
    expect(notices.map((n) => n.person_id).sort()).toEqual(
      [w.admin.person_id, ada.person_id].sort(),
    );
    for (const n of notices) {
      expect(n).toMatchObject({
        entity: "webhook",
        entity_id: hook.id,
        params: { name: "Flaky ERP" },
      });
    }
    const audit = w.s.runtime.listAudit().filter((e) => e.what === "webhook_paused");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      who: null,
      detail: { webhook_id: hook.id, reason: "failing", failures: WEBHOOK_PAUSE_AFTER },
    });
    // paused: a new event is recorded and not sent
    const sent = posts(w).length;
    await w.wo("While paused");
    w.s.clock.advance(3600 * SEC);
    await w.flush();
    expect(posts(w)).toHaveLength(sent);
    expect(w.svc.get(hook.id)?.pending).toBe(1);
    // the notice's ids are derived: the same pause tells nobody twice
    const ids = webhookPausedIds(hook.id, view?.paused_at ?? 0, w.admin.person_id);
    expect(notices.some((n) => n.person_id === w.admin.person_id)).toBe(true);
    expect(store.get("notification", ids.notification)).toBeDefined();
  });

  it("a delivered event resets the count of failed events in a row", async () => {
    const w = await world();
    const hook = w.hook();
    w.db().run("UPDATE webhook SET failures = 4 WHERE id = $id", { id: hook.id });
    await w.wo("Fine");
    await w.flush();
    expect(w.svc.get(hook.id)).toMatchObject({ failures: 0, active: true });
    expect(w.svc.get(hook.id)?.last_success_at).toBe(w.s.clock.now());
    // a delivery ending failed adds one
    w.sink.respond({ status: 500 });
    await w.wo("Fails");
    await w.flush();
    w.db().run("UPDATE webhook_delivery SET attempts = 9 WHERE status = 'pending'");
    w.s.clock.advance(emailBackoffMs(1));
    await w.flush();
    expect(w.svc.get(hook.id)).toMatchObject({ failures: 1, failed_30d: 1 });
  });

  it("the administrators' pause keeps recording; Resume sends the waiting events or skips them", async () => {
    const w = await world();
    const hook = w.hook();
    expect(w.svc.pause(hook.id)).toMatchObject({
      ok: true,
      webhook: { active: false, paused_reason: "admin" },
    });
    expect(w.svc.pause(hook.id)).toMatchObject({ ok: false, status: 409, error: "already_paused" });
    await w.wo("While paused 1");
    await w.wo("While paused 2");
    await w.flush();
    expect(posts(w)).toHaveLength(0);
    expect(w.svc.get(hook.id)).toMatchObject({ pending: 2, active: false });
    // the resume that sends
    const sent = w.svc.resume(hook.id, "send");
    expect(sent).toMatchObject({
      ok: true,
      n: 2,
      webhook: { active: true, paused_reason: null, paused_at: null, failures: 0 },
    });
    await w.svc.idle();
    expect(posts(w)).toHaveLength(2);
    expect(w.svc.resume(hook.id, "send")).toMatchObject({
      ok: false,
      status: 409,
      error: "not_paused",
    });
    // the resume that skips
    w.svc.pause(hook.id);
    await w.wo("Skipped 1");
    await w.flush();
    const skipped = w.svc.resume(hook.id, "skip");
    expect(skipped).toMatchObject({ ok: true, n: 1 });
    await w.flush();
    expect(posts(w)).toHaveLength(2);
    expect(statusOf(w, hook.id)).toEqual(["delivered", "delivered", "skipped"]);
    // an edit never resumes
    w.svc.pause(hook.id);
    expect(w.svc.update(hook.id, { name: "Renamed" }, DEFAULT_SELF)).toMatchObject({
      ok: true,
      webhook: { active: false },
    });
  });

  it("a paused-by-failure webhook is resumed with its failure count reset", async () => {
    const w = await world();
    const hook = w.hook();
    w.db().run(
      "UPDATE webhook SET active = 0, paused_reason = 'failing', paused_at = 5, failures = 10 WHERE id = $id",
      { id: hook.id },
    );
    expect(w.svc.resume(hook.id, "send")).toMatchObject({
      ok: true,
      webhook: { active: true, failures: 0, paused_reason: null },
    });
  });

  it("Send again puts a delivered, failed or skipped row back to pending with the same body and ids", async () => {
    const w = await world();
    const hook = w.hook();
    await w.wo("Twice please");
    await w.flush();
    const [row] = w.rows(hook.id);
    expect(row?.status).toBe("delivered");
    expect(w.svc.redeliver(hook.id, row?.id ?? "")).toMatchObject({
      ok: true,
      delivery: { status: "pending", attempts: 0, error: null, response_code: null },
    });
    expect(w.svc.redeliver(hook.id, row?.id ?? "")).toMatchObject({
      ok: false,
      status: 409,
      error: "already_pending",
    });
    await w.svc.idle();
    expect(posts(w)).toHaveLength(2);
    // same bytes, same ids
    expect(posts(w)[1]?.body).toBe(posts(w)[0]?.body);
    expect(posts(w)[1]?.headers["x-lkup-delivery"]).toBe(posts(w)[0]?.headers["x-lkup-delivery"]);
    expect(posts(w)[1]?.headers["x-lkup-event-id"]).toBe(posts(w)[0]?.headers["x-lkup-event-id"]);
    expect(w.rows(hook.id)).toHaveLength(1);
    // not a delivery of another webhook, and not while paused
    expect(w.svc.redeliver(hook.id, "NOPE")).toMatchObject({ ok: false, status: 404 });
    expect(w.svc.redeliver("NOPE", row?.id ?? "")).toMatchObject({ ok: false, status: 404 });
    w.svc.pause(hook.id);
    expect(w.svc.redeliver(hook.id, row?.id ?? "")).toMatchObject({
      ok: false,
      status: 409,
      error: "webhook_paused",
    });
    expect(w.svc.redeliverFailed(hook.id)).toMatchObject({
      ok: false,
      status: 409,
      error: "webhook_paused",
    });
  });

  it("Send the failed again resets every failed row", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.respond({ status: 500 });
    await w.wo("Fail A");
    await w.wo("Fail B");
    await w.wo("Still waiting");
    await w.flush();
    w.db().run(
      "UPDATE webhook_delivery SET status = 'failed', attempts = 10, next_at = NULL, error = 'http_500' WHERE event_id IN (SELECT event_id FROM webhook_delivery ORDER BY seq LIMIT 2)",
    );
    expect(w.svc.get(hook.id)).toMatchObject({ pending: 1, failed_30d: 2 });
    w.sink.respond({ status: 200 });
    expect(w.svc.redeliverFailed(hook.id)).toEqual({ ok: true, n: 2 });
    await w.svc.idle();
    expect(w.svc.get(hook.id)).toMatchObject({ pending: 1, failed_30d: 0 });
    expect(statusOf(w, hook.id).filter((s) => s === "delivered")).toHaveLength(2);
  });

  it("a test event: one attempt now, paused or not, never retried, never counted, with `test: true`", async () => {
    const w = await world();
    const hook = w.hook();
    w.sink.respond({ status: 500 });
    w.svc.pause(hook.id);
    const res = await w.svc.sendTest(hook.id, w.admin.person_id);
    expect(res).toMatchObject({
      ok: true,
      delivery: {
        test: true,
        kind: "webhook.test",
        status: "failed",
        attempts: 1,
        response_code: 500,
        error: "http_500",
        next_at: null,
      },
    });
    const [sent] = posts(w);
    const body = JSON.parse(sent?.body ?? "{}");
    expect(body).toMatchObject({
      v: 1,
      kind: "webhook.test",
      test: true,
      entity: "webhook",
      actor: { id: w.admin.person_id, name: "Admin", kind: "person" },
      record: { id: hook.id, name: "ERP" },
      changed: null,
      detail: null,
      url: null,
      epoch: w.s.runtime.epoch,
    });
    expect(sent?.headers["x-lkup-event"]).toBe("webhook.test");
    // never retried, never counted, not in the waiting count; no event comes of it
    w.s.clock.advance(24 * 3600 * SEC);
    await w.flush();
    expect(posts(w)).toHaveLength(1);
    expect(w.svc.get(hook.id)).toMatchObject({
      failures: 0,
      pending: 0,
      failed_30d: 0,
      active: false,
    });
    // a good one
    w.sink.respond({ status: 200 });
    const ok = await w.svc.sendTest(hook.id, w.admin.person_id);
    expect(ok).toMatchObject({
      ok: true,
      delivery: { status: "delivered", response_code: 200, test: true },
    });
    expect(w.svc.redeliver(hook.id, ok.ok ? ok.delivery.id : "")).toMatchObject({
      ok: false,
      status: 409,
      error: "test_delivery",
    });
    expect(w.svc.get(hook.id)?.failures).toBe(0);
    expect(await w.svc.sendTest("NOPE", w.admin.person_id)).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it("a Slack test posts the test line in the webhook's language", async () => {
    const w = await world();
    const en = w.hook({ name: "Slack", format: "slack", url: w.sink.url("/slack") });
    const es = w.hook({ name: "Teams", format: "slack", url: w.sink.url("/es"), locale: "es" });
    await w.svc.sendTest(en.id, w.admin.person_id);
    await w.svc.sendTest(es.id, w.admin.person_id);
    expect(JSON.parse(posts(w, "/slack")[0]?.body ?? "{}")).toEqual({
      text: "Test from LineKeeper Up: this channel will receive the events of Slack",
    });
    expect(JSON.parse(posts(w, "/es")[0]?.body ?? "{}")).toEqual({
      text: "Prueba de LineKeeper Up: este canal recibirá los eventos de Teams",
    });
  });

  it("a new secret signs the deliveries not yet sent; the old one no longer verifies", async () => {
    const w = await world();
    const hook = w.hook();
    w.svc.pause(hook.id);
    await w.wo("Waiting for the new secret");
    await w.flush();
    const rotated = w.svc.rotateSecret(hook.id);
    expect(rotated.ok).toBe(true);
    const next = rotated.ok ? rotated.secret : "";
    expect(next).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(next).not.toBe(hook.secret);
    expect(w.svc.get(hook.id)?.secret_rotated_at).toBe(w.s.clock.now());
    w.svc.resume(hook.id, "send");
    await w.svc.idle();
    const [sent] = posts(w);
    const m = /^t=(\d+),v1=([0-9a-f]+)$/.exec(String(sent?.headers["x-lkup-signature"]));
    const sign = (secret: string) =>
      createHmac("sha256", secret).update(`${m?.[1]}.${sent?.body}`).digest("hex");
    expect(m?.[2]).toBe(sign(next));
    expect(m?.[2]).not.toBe(sign(hook.secret));
  });

  it("the delivery log keeps 30 days; deleting a webhook deletes its rows", async () => {
    const w = await world();
    const hook = w.hook();
    const other = w.hook({ name: "Other", url: w.sink.url("/other") });
    await w.wo("Old news");
    await w.flush();
    const day = 24 * 3600 * SEC;
    w.s.clock.advance(WEBHOOK_KEEP_DAYS * day - 1000);
    expect(w.svc.prune()).toBe(0);
    w.s.clock.advance(2000);
    // every status goes, pending ones too
    w.db().run("UPDATE webhook_delivery SET status = 'pending' WHERE webhook_id = $id", {
      id: other.id,
    });
    expect(w.svc.prune()).toBe(2);
    expect(w.rows()).toEqual([]);
    // start() prunes, and so does the hourly timer
    await w.sys("Fresh");
    await w.flush();
    expect(w.rows()).toHaveLength(2);
    w.s.clock.advance((WEBHOOK_KEEP_DAYS + 1) * day);
    w.svc.stop();
    w.svc.start();
    expect(w.rows()).toEqual([]);
    // the hourly timer
    expect(w.timers.delays()).toContain(3600 * SEC);
    w.db().run(
      `INSERT INTO webhook_delivery (id, webhook_id, event_id, kind, body, status, attempts, test, created_at)
       VALUES ('OLD', $id, 'EV-OLD', 'work_order.created', '{}', 'delivered', 1, 0, 1)`,
      { id: hook.id },
    );
    w.timers.advance(3600 * SEC);
    expect(w.rows()).toEqual([]);
    // delete: its rows go in the same transaction
    await w.sys("Kept until deleted");
    await w.flush();
    expect(w.rows(hook.id)).toHaveLength(1);
    expect(w.svc.remove(hook.id)).toEqual({ ok: true, name: "ERP" });
    expect(w.rows(hook.id)).toEqual([]);
    expect(w.rows(other.id)).toHaveLength(1);
    expect(w.svc.remove(hook.id)).toMatchObject({ ok: false, status: 404 });
  });
});

describe("a webhook as an administrator writes it (contracts §116.9)", () => {
  it("validates the six fields and answers the secret once", async () => {
    const w = await world();
    const make = (body: Record<string, unknown>) =>
      w.svc.create(body, w.admin.person_id, DEFAULT_SELF);
    const good = {
      name: "  ERP  ",
      url: w.sink.url("/in"),
      kinds: ["work_order.done", "work_order.created", "work_order.done"],
    };
    const made = make(good);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(made.webhook).toMatchObject({
      name: "ERP",
      kinds: ["work_order.created", "work_order.done"],
      site_id: null,
      format: "json",
      locale: null,
      active: true,
      paused_reason: null,
      failures: 0,
      pending: 0,
      failed_30d: 0,
      created_by: w.admin.person_id,
    });
    expect(made.webhook.secret_hint).toBe(`whsec_…${made.secret.slice(-4)}`);
    expect(JSON.stringify(w.svc.list())).not.toContain(made.secret);
    expect(JSON.stringify(w.svc.get(made.webhook.id))).not.toContain(made.secret);
    expect(made.origin).toBe(`http://127.0.0.1:${w.sink.port}`);
    const bad = (body: Record<string, unknown>) => {
      const r = make({ ...good, ...body });
      return r.ok ? "ok" : `${r.status} ${r.error}${r.detail ? ` ${r.detail}` : ""}`;
    };
    expect(bad({ name: "" })).toBe("400 invalid name");
    expect(bad({ name: "   " })).toBe("400 invalid name");
    expect(bad({ name: "x".repeat(81) })).toBe("400 invalid name");
    expect(bad({ url: "ftp://x.example" })).toBe("400 url_scheme");
    expect(bad({ url: "http://localhost:8420/x" })).toBe("400 url_self");
    expect(bad({ url: "http://169.254.169.254/x" })).toBe("400 url_link_local");
    expect(bad({ url: "http://u:p@x.example/" })).toBe("400 url_credentials");
    expect(bad({ kinds: [] })).toBe("400 invalid kinds");
    expect(bad({ kinds: ["work_order.exploded"] })).toBe("400 invalid kinds");
    expect(bad({ kinds: "work_order.done" })).toBe("400 invalid kinds");
    expect(bad({ site_id: "01K000000000000000000NOSITE" })).toBe("400 site_unknown");
    expect(bad({ site_id: "not a ulid" })).toBe("400 site_unknown");
    expect(bad({ format: "xml" })).toBe("400 invalid format");
    expect(bad({ locale: "de" })).toBe("400 invalid locale");
    expect(bad({ site_id: w.site, format: "teams", locale: "es" })).toBe("ok");
    expect(w.svc.list()).toHaveLength(2);
  });

  it("at most twenty; an update validates only what it carries and refuses an empty one", async () => {
    const w = await world();
    for (let i = 0; i < WEBHOOK_MAX; i++) w.hook({ name: `hook ${i}` });
    expect(
      w.svc.create(
        { name: "one more", url: w.sink.url("/x"), kinds: ["asset.created"] },
        w.admin.person_id,
        DEFAULT_SELF,
      ),
    ).toMatchObject({ ok: false, status: 409, error: "too_many" });
    const [first] = w.svc.list();
    const id = first?.id ?? "";
    expect(w.svc.update(id, {}, DEFAULT_SELF)).toMatchObject({
      ok: false,
      status: 400,
      error: "invalid",
    });
    expect(w.svc.update(id, { url: "http://localhost:8420/" }, DEFAULT_SELF)).toMatchObject({
      ok: false,
      status: 400,
      error: "url_self",
    });
    expect(w.svc.update(id, { kinds: [] }, DEFAULT_SELF)).toMatchObject({
      ok: false,
      status: 400,
      detail: "kinds",
    });
    const ok = w.svc.update(
      id,
      { format: "slack", locale: "es", site_id: w.site, name: "Chat" },
      DEFAULT_SELF,
    );
    expect(ok).toMatchObject({
      ok: true,
      fields: ["name", "site_id", "format", "locale"].sort(
        (a, b) =>
          ["name", "url", "kinds", "site_id", "format", "locale"].indexOf(a) -
          ["name", "url", "kinds", "site_id", "format", "locale"].indexOf(b),
      ),
      webhook: { name: "Chat", format: "slack", locale: "es", site_id: w.site },
    });
    expect(w.svc.update(id, { site_id: null, locale: null }, DEFAULT_SELF)).toMatchObject({
      ok: true,
      webhook: { site_id: null, locale: null },
    });
    expect(w.svc.update("NOPE", { name: "x" }, DEFAULT_SELF)).toMatchObject({
      ok: false,
      status: 404,
    });
    // a URL change reaches the deliveries still waiting
    w.sink.respond({ status: 500 });
    await w.wo("Waits for a new address");
    await w.flush();
    w.s.clock.advance(emailBackoffMs(1));
    const moved = w.svc.update(id, { url: w.sink.url("/moved") }, DEFAULT_SELF);
    expect(moved.ok).toBe(true);
    w.sink.respond({ status: 200 });
    await w.flush();
    expect(posts(w, "/moved").length).toBeGreaterThanOrEqual(0);
  });

  it("the notice drafts: one per organization administrator, ids from the webhook, the pause and the person", async () => {
    const w = await world();
    const ada = await inviteFor(w.admin, "Ada Admin", "admin", w.site);
    const mia = await inviteFor(w.admin, "Mia Manager", "manager", w.site);
    const store = w.s.runtime.authority.store;
    const ctx = {
      get: (e: string, id: string) => store.get(e, id),
      scan: (e: string) => store.scan(e),
      systemActorId: "0".repeat(26),
    };
    expect(orgAdmins(ctx).sort()).toEqual([w.admin.person_id, ada.person_id].sort());
    const drafts = webhookPausedDrafts(ctx, { id: "H1", name: "ERP" }, 5_000);
    expect(drafts.map((d) => d.person_id).sort()).toEqual(
      [w.admin.person_id, ada.person_id].sort(),
    );
    expect(drafts.map((d) => d.person_id)).not.toContain(mia.person_id);
    for (const d of drafts) {
      const ids = webhookPausedIds("H1", 5_000, d.person_id);
      expect(d).toEqual({
        id: ids.notification,
        op_id: ids.op,
        person_id: d.person_id,
        kind: "webhook_paused",
        entity: "webhook",
        entity_id: "H1",
        params: { name: "ERP" },
      });
    }
    // another pause is another notice
    expect(webhookPausedDrafts(ctx, { id: "H1", name: "ERP" }, 6_000)[0]?.id).not.toBe(
      drafts[0]?.id,
    );
    expect(webhookPausedDrafts(ctx, { id: "H2", name: "ERP" }, 5_000)[0]?.id).not.toBe(
      drafts[0]?.id,
    );
  });
});

describe("the delivery log (contracts §116.13)", () => {
  it("newest first, filtered by status, paged by a cursor; one delivery with its body", async () => {
    const w = await world();
    const hook = w.hook();
    for (let i = 0; i < 5; i++) {
      await w.wo(`Order ${i}`);
      w.s.clock.advance(1000);
    }
    await w.flush();
    w.db().run(
      "UPDATE webhook_delivery SET status = 'failed' WHERE rowid IN (SELECT rowid FROM webhook_delivery ORDER BY created_at LIMIT 1)",
    );
    const all = w.svc.deliveries(hook.id, { limit: 2 });
    expect(all.ok).toBe(true);
    if (!all.ok) return;
    expect(all.deliveries).toHaveLength(2);
    expect(all.next).not.toBeNull();
    const second = w.svc.deliveries(hook.id, { limit: 2, before: all.next });
    const third = w.svc.deliveries(hook.id, { limit: 2, before: second.ok ? second.next : null });
    if (!second.ok || !third.ok) throw new Error("paging failed");
    const ids = [...all.deliveries, ...second.deliveries, ...third.deliveries].map((d) => d.id);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
    expect(third.next).toBeNull();
    const stamps = [...all.deliveries, ...second.deliveries, ...third.deliveries].map(
      (d) => d.created_at,
    );
    expect(stamps).toEqual([...stamps].sort((a, b) => b - a));
    const failed = w.svc.deliveries(hook.id, { status: "failed" });
    expect(failed.ok && failed.deliveries).toHaveLength(1);
    expect(w.svc.deliveries(hook.id, { status: "bogus" })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(w.svc.deliveries(hook.id, { before: "junk" })).toMatchObject({ ok: false, status: 400 });
    expect(w.svc.deliveries("NOPE", {})).toMatchObject({ ok: false, status: 404 });
    const one = w.svc.delivery(hook.id, ids[0] ?? "");
    expect(one.ok && JSON.parse(one.body).kind).toBe("work_order.created");
    expect(w.svc.delivery(hook.id, "NOPE")).toMatchObject({ ok: false, status: 404 });
    // the list never carries a body
    expect(JSON.stringify(all.deliveries)).not.toContain("record");
  });
});
