// Contracts §119.23: the webhook action. A rule of an administrator's posts through §116's delivery —
// one `pending` row of kind `automation.fired` per run and action (derived ids: a run executed again
// adds none), the envelope of 116.6 with the triggering op's epoch and seq (null for a wait), the
// system as the actor, `changed: null` and the rule in `detail`; the webhook's `kinds` do not filter
// it and its site does; a paused webhook keeps the row waiting; Slack and Teams say the rule's notice
// line in the webhook's language. The pump's signature and headers are §116's, seen here once.

import { createHmac } from "node:crypto";
import { ulid } from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import { type AutoWorld, autoWorld, MINUTE, resultOf } from "./automation-world.ts";
import type { WebhookEvent } from "./webhook-events.ts";

interface Posted {
  url: string;
  headers: Record<string, string>;
  body: string;
}

const worlds: AutoWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

async function world(): Promise<{ w: AutoWorld; posted: Posted[] }> {
  const posted: Posted[] = [];
  const w = await autoWorld({
    publicUrl: "https://plant.example.test:8434",
    webhooks: {
      fetch: async (url, init) => {
        posted.push({
          url,
          headers: init?.headers as Record<string, string>,
          body: String(init?.body),
        });
        return new Response(null, { status: 200 });
      },
      schedule: () => () => {},
    },
  });
  worlds.push(w);
  return { w, posted };
}

type Json = Record<string, unknown>;

async function makeHook(w: AutoWorld, over: Json = {}): Promise<string> {
  const res = await w.admin.fetch("/api/admin/webhooks", {
    method: "POST",
    body: JSON.stringify({
      name: "ERP",
      url: "https://hooks.example.test/in",
      kinds: ["part.below_min"],
      ...over,
    }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { webhook: { id: string } }).webhook.id;
}

const deliveries = (w: AutoWorld) =>
  w.runtime().db.all<{
    id: string;
    webhook_id: string;
    event_id: string;
    kind: string;
    epoch: string | null;
    seq: number | null;
    site_id: string | null;
    body: string;
    status: string;
  }>("SELECT * FROM webhook_delivery ORDER BY created_at, id");

const workOrder = (w: AutoWorld, over: Json = {}) =>
  w.write("work_order", "create", {
    site_id: w.site,
    title: "Pump leaking",
    status: "open",
    type: "corrective",
    priority: "high",
    asset_id: w.ids.child,
    ...over,
  });

/** Lets the pump post what is due (the microtask after the insert, then the attempt). */
async function drain(w: AutoWorld): Promise<void> {
  w.runtime().webhooks.pump();
  await w.runtime().webhooks.idle();
}

describe("the delivery of a rule's webhook action (119.23)", () => {
  it("one automation.fired delivery per run: the envelope, the system as the actor, the rule in the detail, posted signed with the kind in its header", async () => {
    const { w, posted } = await world();
    const hook = await makeHook(w);
    const rule = w.rule({
      name: "Escalate",
      event: "work_order.created",
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: hook }],
    });
    const wo = await workOrder(w);
    await w.settle();
    await drain(w);

    const [run] = w.runs(rule);
    expect(run).toMatchObject({ status: "done", entity: "work_order", entity_id: wo });
    expect(resultOf(run as never)).toEqual([["post_webhook", "done", null]]);
    const [delivery] = deliveries(w);
    expect(deliveries(w)).toHaveLength(1);
    expect(delivery).toMatchObject({
      webhook_id: hook,
      kind: "automation.fired",
      epoch: run?.epoch,
      seq: run?.seq,
      site_id: w.site,
      status: "delivered",
    });
    expect(run?.seq).toBeGreaterThan(0);
    const body = JSON.parse(delivery?.body ?? "{}") as WebhookEvent & { detail: Json };
    expect(Object.keys(body)).toEqual([
      "v",
      "id",
      "kind",
      "at",
      "epoch",
      "seq",
      "site_id",
      "entity",
      "actor",
      "record",
      "changed",
      "detail",
      "people",
      "url",
    ]);
    expect(body).toMatchObject({
      v: 1,
      kind: "automation.fired",
      at: new Date(run?.created_at ?? 0).toISOString(),
      epoch: run?.epoch,
      seq: run?.seq,
      site_id: w.site,
      entity: "work_order",
      actor: { id: "00000000000000000000000000", name: null, kind: "system" },
      changed: null,
      url: `https://plant.example.test:8434/work-orders/${wo}`,
    });
    expect(body.id).toBe(delivery?.event_id);
    expect(body.record).toMatchObject({ id: wo, title: "Pump leaking", status: "open" });
    // 116.8: nothing that never leaves, and no private column
    expect(Object.keys(body.record).some((k) => k.startsWith("_"))).toBe(false);
    expect(body.record).not.toHaveProperty("checklist_snapshot");
    expect(body.detail).toEqual({
      rule: { id: rule, name: "Escalate" },
      trigger: "work_order.created",
      minutes: null,
      event_id: run?.source,
    });

    // §116's pump posted it, signed, with the kind and the event id in the headers
    expect(posted).toHaveLength(1);
    const [post] = posted;
    expect(post?.url).toBe("https://hooks.example.test/in");
    expect(post?.body).toBe(delivery?.body);
    expect(post?.headers["X-LKUP-Event"]).toBe("automation.fired");
    expect(post?.headers["X-LKUP-Event-Id"]).toBe(body.id);
    const secret =
      w.runtime().db.get<{ secret: string }>("SELECT secret FROM webhook")?.secret ?? "";
    const signature = post?.headers["X-LKUP-Signature"] ?? "";
    const t = /t=(\d+)/.exec(signature)?.[1] ?? "";
    expect(signature).toContain(
      `v1=${createHmac("sha256", secret).update(`${t}.${post?.body}`).digest("hex")}`,
    );
  });

  it("the id derives from the run: the same run executed again makes no second delivery", async () => {
    const { w } = await world();
    const hook = await makeHook(w);
    const rule = w.rule({
      event: "work_order.created",
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: hook }],
    });
    await workOrder(w);
    await w.settle();
    await drain(w);
    const [run] = w.runs(rule);
    expect(deliveries(w)).toHaveLength(1);
    // a crash after the enqueue and before the results: the run is pending again
    w.runtime().db.run(
      "UPDATE automation_run SET status = 'pending', results = NULL, finished_at = NULL, next_at = $now WHERE id = $id",
      { id: run?.id ?? "", now: w.s.clock.now() },
    );
    await w.settle();
    await drain(w);
    expect(w.runs(rule)[0]).toMatchObject({ status: "done" });
    expect(deliveries(w)).toHaveLength(1);
    // and the service itself answers "exists" to the same event
    const again = w.runtime().webhooks.enqueue({
      webhook_id: hook,
      event: JSON.parse(deliveries(w)[0]?.body ?? "{}"),
      line: {},
    });
    expect(again).toBe("exists");
    expect(deliveries(w)).toHaveLength(1);
  });

  it("the webhook's kinds do not filter it; a paused webhook keeps the row waiting; a webhook of another site gets none", async () => {
    const { w, posted } = await world();
    const open = await makeHook(w, { name: "Open", kinds: ["asset.created"] });
    const paused = await makeHook(w, { name: "Paused", kinds: ["asset.created"] });
    const other = await makeHook(w, { name: "Other site", site_id: await otherSite(w) });
    expect(
      (await w.admin.fetch(`/api/admin/webhooks/${paused}/pause`, { method: "POST" })).status,
    ).toBe(200);
    const mk = (name: string, hook: string) =>
      w.rule({
        name,
        event: "work_order.created",
        owner_id: w.admin.person_id,
        actions: [{ type: "post_webhook", webhook_id: hook }],
      });
    const a = mk("A", open);
    const b = mk("B", paused);
    const c = mk("C", other);
    await workOrder(w);
    await w.settle();
    await drain(w);
    expect(resultOf(w.runs(a)[0] as never)).toEqual([["post_webhook", "done", null]]);
    expect(resultOf(w.runs(b)[0] as never)).toEqual([["post_webhook", "done", null]]);
    expect(resultOf(w.runs(c)[0] as never)).toEqual([
      ["post_webhook", "skipped", "webhook_out_of_site"],
    ]);
    const byHook = Object.fromEntries(deliveries(w).map((d) => [d.webhook_id, d.status]));
    expect(byHook).toEqual({ [open]: "delivered", [paused]: "pending" });
    expect(posted).toHaveLength(1);
    // resuming sends the waiting event (§116.11)
    expect(
      (
        await w.admin.fetch(`/api/admin/webhooks/${paused}/resume`, {
          method: "POST",
          body: JSON.stringify({ send: true }),
        })
      ).status,
    ).toBe(200);
    await drain(w);
    expect(deliveries(w).find((d) => d.webhook_id === paused)?.status).toBe("delivered");
  });

  it("a wait's delivery has no epoch or seq and says the minutes; the event_id is null", async () => {
    const { w } = await world();
    const hook = await makeHook(w);
    const rule = w.rule({
      wait: "request.new",
      after_min: 5,
      active_since: 1,
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: hook }],
    });
    w.s.clock.advance(1000);
    const filed = await w.operator.node.localWrite({
      entity: "request",
      kind: "create",
      payload: {
        site_id: w.site,
        title: "Sparks",
        asset_id: w.ids.child,
        reporter_id: w.operator.person_id,
      },
    });
    await w.operator.sync();
    await w.settle();
    expect(deliveries(w)).toEqual([]);
    w.s.clock.advance(6 * MINUTE);
    await w.settle();
    await drain(w);
    expect(w.runs(rule)[0]).toMatchObject({ status: "done", minutes: 6 });
    const [delivery] = deliveries(w);
    expect(delivery).toMatchObject({ kind: "automation.fired", epoch: null, seq: null });
    const body = JSON.parse(delivery?.body ?? "{}") as WebhookEvent & { detail: Json };
    expect(body).toMatchObject({ epoch: null, seq: null, entity: "request" });
    expect(body.record).toMatchObject({ id: filed.entity_id, title: "Sparks" });
    expect(body.detail).toEqual({
      rule: { id: rule, name: "Rule" },
      trigger: "request.new",
      minutes: 6,
      event_id: null,
    });
    expect(body.url).toBe(`https://plant.example.test:8434/requests/${filed.entity_id}`);
  });

  it("Slack and Teams say the rule's notice line, in the webhook's language, with an Open link", async () => {
    const { w } = await world();
    const slack = await makeHook(w, { name: "Slack", format: "slack", locale: "es" });
    const teams = await makeHook(w, { name: "Teams", format: "teams", locale: "en" });
    const rule = w.rule({
      name: "Escalate",
      event: "work_order.created",
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: slack }],
    });
    const second = w.rule({
      name: "Escalate teams",
      event: "work_order.created",
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: teams }],
    });
    const wo = await workOrder(w);
    await w.settle();
    await drain(w);
    expect(w.runs(rule)[0]?.status).toBe("done");
    expect(w.runs(second)[0]?.status).toBe("done");
    const number = (w.state("work_order", wo)?.fields.number as string) ?? "";
    const bySlack = JSON.parse(deliveries(w).find((d) => d.webhook_id === slack)?.body ?? "{}") as {
      text: string;
    };
    expect(bySlack.text).toBe(
      `Escalate: nueva orden de trabajo ${number}: Pump leaking <https://plant.example.test:8434/work-orders/${wo}|Abrir>`,
    );
    const byTeams = JSON.parse(deliveries(w).find((d) => d.webhook_id === teams)?.body ?? "{}") as {
      attachments: Array<{
        content: {
          body: Array<{ inlines: Array<{ text: string }> }>;
          actions: Array<{ url: string }>;
        };
      }>;
    };
    const card = byTeams.attachments[0]?.content;
    expect(card?.body[0]?.inlines[0]?.text).toBe(
      `Escalate teams: new work order ${number}: Pump leaking`,
    );
    expect(card?.actions[0]?.url).toBe(`https://plant.example.test:8434/work-orders/${wo}`);
  });

  it("a stop's event links its asset; a part has no stop, no asset: the link is the part's page or none", async () => {
    const { w } = await world();
    const hook = await makeHook(w);
    const rule = w.rule({
      event: "downtime.started",
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: hook }],
    });
    const stop = await w.write("downtime_event", "create", {
      site_id: w.site,
      asset_id: w.ids.child,
      started_at: w.s.clock.now(),
      reason: "breakdown",
    });
    await w.settle();
    await drain(w);
    expect(w.runs(rule)[0]?.status).toBe("done");
    const body = JSON.parse(deliveries(w)[0]?.body ?? "{}") as WebhookEvent;
    expect(body).toMatchObject({
      entity: "downtime_event",
      url: `https://plant.example.test:8434/assets/${w.ids.child}`,
    });
    expect(body.record).toMatchObject({ id: stop, asset_id: w.ids.child, reason: "breakdown" });
  });

  it("the owner must still be an administrator when it runs, and read the record", async () => {
    const { w } = await world();
    const hook = await makeHook(w);
    const rule = w.rule({
      event: "work_order.created",
      owner_id: w.admin.person_id,
      actions: [{ type: "post_webhook", webhook_id: hook }],
    });
    // the administrator is demoted before the event is handled
    for (const m of [...w.runtime().authority.store.scan("membership")]) {
      if (m.cls === "editable" && m.fields.person_id === w.admin.person_id) {
        await w.write("membership", "update", { role: "manager" }, m.entity_id);
      }
    }
    await workOrder(w);
    await w.settle();
    expect(resultOf(w.runs(rule)[0] as never)).toEqual([
      ["post_webhook", "failed", "owner_not_allowed: webhook_admin_only"],
    ]);
    expect(deliveries(w)).toEqual([]);
  });
});

async function otherSite(w: AutoWorld): Promise<string> {
  const org = [...w.runtime().authority.store.scan("org")][0]?.entity_id ?? "";
  const id = ulid(w.s.clock.now());
  const res = await w.runtime().instanceOps([
    {
      entity: "site",
      entity_id: id,
      kind: "create",
      payload: {
        org_id: org,
        name: "Plant B",
        timezone: "UTC",
        locale: "en-US",
        currency: "USD",
        created_at: w.s.clock.now(),
        updated_at: w.s.clock.now(),
      },
    },
  ]);
  expect(res.rejected).toEqual([]);
  return id;
}
