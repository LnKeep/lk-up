// Contracts §107: the requester's «did it help?» survey on the server. An anonymous `/report`
// request whose contact is an email gets one mail with a one-use link when its work order is done —
// once per (request, work order), however often it is done again, over a restart, and never
// without SMTP, a link address, an email or the survey switch. The link's page reads the request,
// answers once (a replay and a race give `409 already_answered`), expires, and an unknown token is
// the same 404; both rate limits; the audit. The answer is an op of the signer node for the survey
// link and passes the matrix — the signer never answers another request. «No», from the link or
// from the app, opens one follow-up request with the note and `source_work_order_id`. A restore
// replays the answers silently: no mail, no second follow-up.

import { ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { Mailer, OutgoingEmail } from "./email.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import { RateLimiter } from "./ratelimit.ts";
import { SURVEY_LINK_INACTIVE, surveyLinkId } from "./request-survey.ts";
import type { InstanceWrite } from "./runtime.ts";
import { registerSurveyRoutes, type SurveyView } from "./survey-routes.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const DAY = 86_400_000;
const SMTP = {
  host: "smtp.plant.example",
  port: 587,
  security: "starttls" as const,
  user: null,
  from_address: "cmms@plant.example",
  from_name: null,
};

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

interface World {
  s: TestServer;
  admin: TestClient;
  operator: TestClient;
  sent: OutgoingEmail[];
  site: string;
}

async function world(
  opts: { smtp?: boolean; publicUrl?: string | null; survey?: boolean } = {},
): Promise<World> {
  const sent: OutgoingEmail[] = [];
  const mailer = (): Mailer => ({
    async send(message) {
      sent.push(message);
    },
    close() {},
  });
  const s = await createTestServer({
    // Real time: the operator's phone pushes with its own clock (no drift).
    clock: new testkit.ManualClock(Date.now()),
    emailMailer: mailer,
    ...(opts.publicUrl === null
      ? {}
      : { publicUrl: opts.publicUrl ?? "https://cmms.plant.example" }),
  });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  if (opts.smtp !== false) s.runtime.email.saveSettings(SMTP);
  const o = await inviteFor(admin, "Olga Operator", "operator");
  const operator = await pairClient(s, o.code, "phone", "olga");
  if (opts.survey === false) {
    const org = [...s.runtime.authority.store.scan("org")][0];
    if (!org) throw new Error("no org");
    await seed(s, [
      {
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: { request_survey: false }, updated_at: s.clock.now() },
      },
    ]);
  }
  return { s, admin, operator, sent, site: mainSiteId(s) };
}

async function seed(s: TestServer, writes: InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
}

/** A request (anonymous with `contact`, or the person's), accepted into a work order. */
async function acceptedRequest(
  w: World,
  who: { reporter: string | null; contact?: string | null },
): Promise<{ req: string; wo: string }> {
  const now = w.s.clock.now();
  const req = ulid(now);
  const wo = ulid(now + 1);
  await seed(w.s, [
    {
      entity: "request",
      entity_id: req,
      kind: "create",
      payload: {
        site_id: w.site,
        title: "Belt squeals",
        description: "Line 2",
        priority: "high",
        reporter_id: who.reporter,
        reporter_name: who.reporter ? null : "Rita",
        reporter_contact: who.contact ?? null,
        created_at: now,
        updated_at: now,
      },
    },
  ]);
  await seed(w.s, [
    {
      entity: "work_order",
      entity_id: wo,
      kind: "create",
      payload: {
        site_id: w.site,
        title: "Belt squeals",
        type: "corrective",
        status: "open",
        source_request_id: req,
        created_at: now,
        updated_at: now,
      },
    },
    {
      entity: "request",
      entity_id: req,
      kind: "update",
      payload: { status: "accepted", work_order_id: wo, updated_at: now },
    },
  ]);
  return { req, wo };
}

/** The work order to `to` with its transition, as the system. */
async function move(w: World, wo: string, from: string, to: string): Promise<void> {
  const now = w.s.clock.now();
  await seed(w.s, [
    {
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: {
        status: to,
        ...(to === "done" ? { closed_at: now } : {}),
        ...(to === "open" ? { closed_at: null } : {}),
        updated_at: now,
      },
    },
    {
      entity: "wo_status_transition",
      entity_id: ulid(now),
      kind: "append",
      payload: {
        work_order_id: wo,
        from_status: from,
        to_status: to,
        by: SYSTEM_ACTOR_ID,
        at: now,
      },
    },
  ]);
}

async function finish(w: World, wo: string): Promise<void> {
  await move(w, wo, "open", "in_progress");
  await move(w, wo, "in_progress", "done");
  await settle(w);
}

async function settle(w: World): Promise<void> {
  await w.s.runtime.requestSurvey.idle();
  await w.s.runtime.notifier.idle();
  await w.s.runtime.email.idle();
}

function tokenOf(message: OutgoingEmail | undefined): string {
  const m = /\/s\/([A-Za-z0-9_-]{43})/.exec(message?.text ?? "");
  if (!m?.[1]) throw new Error("no link in the message");
  return m[1];
}

const get = (s: TestServer, token: string) => s.app.request(`/api/survey/${token}`);
const answer = (s: TestServer, token: string, body: unknown) =>
  s.app.request(`/api/survey/${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function auditOf(s: TestServer, what: string) {
  return s.runtime.listAudit(1000).filter((e) => e.what === what);
}

function requests(s: TestServer) {
  return [...s.runtime.authority.store.scan("request")].filter(
    (r) => r.cls === "editable" && !r.fields.deleted_at,
  );
}

function answersIn(s: TestServer) {
  return [...s.runtime.authority.store.scan("request_feedback")];
}

describe("the survey mail (contracts §107.3)", () => {
  it("goes once per request and work order — not again when it is done again or after a restart", async () => {
    const w = await world();
    const pair = await acceptedRequest(w, { reporter: null, contact: " rita@example.com " });
    await finish(w, pair.wo);
    expect(w.sent).toHaveLength(1);
    const mail = w.sent[0];
    expect(mail?.to).toBe("rita@example.com");
    expect(mail?.subject).toBe("Did the fix help? / ¿Sirvió la reparación?");
    expect(mail?.text).toContain("Your request REQ-1 «Belt squeals»: the work is done (WO-1).");
    expect(mail?.text).toContain("Su solicitud REQ-1 «Belt squeals»");
    expect(mail?.text).toContain("https://cmms.plant.example/s/");
    expect(mail?.text).toContain("The link works once, for 14 days.");
    // the token is in no table and no audit row
    const token = tokenOf(mail);
    expect(JSON.stringify(w.s.runtime.db.all("SELECT * FROM survey_link"))).not.toContain(token);
    expect(JSON.stringify(w.s.runtime.listAudit(1000))).not.toContain(token);
    expect(auditOf(w.s, "survey_link_created").map((e) => e.detail?.request_id)).toEqual([
      pair.req,
    ]);
    // reopened and done again: no second mail
    await move(w, pair.wo, "done", "open");
    await finish(w, pair.wo);
    expect(w.sent).toHaveLength(1);
    // a restart replays the log: no mail either
    const again = await w.s.reopen();
    servers.push(again);
    await again.runtime.requestSurvey.idle();
    await again.runtime.email.idle();
    expect(w.sent).toHaveLength(1);
  });

  it("never goes without SMTP, without a link address, to a phone number, to a person, or with the survey off", async () => {
    const cases: Array<[string, Parameters<typeof world>[0], string | null, boolean]> = [
      ["no smtp", { smtp: false }, "rita@example.com", false],
      ["no link address", { publicUrl: null }, "rita@example.com", false],
      ["a phone number", {}, "555-0100", false],
      ["the survey off", { survey: false }, "rita@example.com", false],
    ];
    for (const [, opts, contact] of cases) {
      const w = await world(opts);
      const pair = await acceptedRequest(w, { reporter: null, contact });
      await finish(w, pair.wo);
      expect(w.sent).toEqual([]);
      expect(w.s.runtime.db.all("SELECT * FROM survey_link")).toEqual([]);
    }
    // a person's request: the bell asks them, no mail (whatever contact the row holds)
    const w = await world();
    const pair = await acceptedRequest(w, {
      reporter: w.operator.person_id,
      contact: "olga@example.com",
    });
    await finish(w, pair.wo);
    expect(w.sent).toEqual([]);
    const told = [...w.s.runtime.authority.store.scan("notification")].filter(
      (n) => n.fields.person_id === w.operator.person_id && n.fields.kind === "wo_done",
    );
    expect(told.map((n) => n.fields.entity)).toEqual(["request"]);
  });
});

describe("the survey link (contracts §107.4)", () => {
  it("shows the request, answers once as the signer's op for the link, then only thanks", async () => {
    const w = await world();
    const pair = await acceptedRequest(w, { reporter: null, contact: "rita@example.com" });
    await finish(w, pair.wo);
    const token = tokenOf(w.sent[0]);
    const res = await get(w.s, token);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    const view = (await res.json()) as SurveyView;
    expect(view).toMatchObject({
      request: { number: "REQ-1", title: "Belt squeals" },
      work_order: { number: "WO-1" },
      answered: null,
    });
    expect(typeof view.work_order.done_at).toBe("number");
    expect(Object.keys(view).sort()).toEqual([
      "answered",
      "expires_at",
      "org_name",
      "request",
      "work_order",
    ]);
    // bad bodies
    expect((await answer(w.s, token, {})).status).toBe(400);
    expect((await answer(w.s, token, { helped: "yes" })).status).toBe(400);
    expect((await answer(w.s, token, { helped: true, note: "x".repeat(2001) })).status).toBe(400);
    // the answer
    const ok = await answer(w.s, token, { helped: true, note: "  Quiet now  " });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, follow_up: false });
    await settle(w);
    const rows = answersIn(w.s);
    expect(rows).toHaveLength(1);
    const linkId = surveyLinkId(
      pair.req,
      pair.wo,
      Number(w.s.runtime.authority.store.get("request", pair.req)?.fields.created_at),
    );
    expect(rows[0]?.fields).toMatchObject({
      request_id: pair.req,
      work_order_id: pair.wo,
      helped: true,
      note: "Quiet now",
      via: "email",
      by: linkId,
    });
    const op = w.s.runtime.db.get<{ node_id: string; actor_id: string }>(
      "SELECT node_id, actor_id FROM ops WHERE entity = 'request_feedback'",
    );
    expect(op).toEqual({ node_id: w.s.runtime.signerNodeId, actor_id: linkId });
    // a replay: 409, and the page reads the thanks
    const replay = await answer(w.s, token, { helped: false });
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ error: "already_answered" });
    const after = (await (await get(w.s, token)).json()) as SurveyView;
    expect(after.answered?.helped).toBe(true);
    expect(requests(w.s)).toHaveLength(1);
    expect(auditOf(w.s, "survey_link_answered").map((e) => e.detail?.helped)).toEqual([true]);
    expect(auditOf(w.s, "survey_link_refused").map((e) => e.detail?.reason)).toEqual(["answered"]);
  });

  it("two answers at once give one; an expired or unknown link is the same 404", async () => {
    const w = await world();
    const pair = await acceptedRequest(w, { reporter: null, contact: "rita@example.com" });
    await finish(w, pair.wo);
    const token = tokenOf(w.sent[0]);
    const both = await Promise.all([
      answer(w.s, token, { helped: true }),
      answer(w.s, token, { helped: false, note: "Still squeals" }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    await settle(w);
    expect(answersIn(w.s)).toHaveLength(1);
    // expiry: 14 days
    w.s.clock.advance(15 * DAY);
    const gone = await get(w.s, token);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "link_inactive" });
    const unknown = await get(w.s, "A".repeat(43));
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "link_inactive" });
    expect((await get(w.s, "short")).status).toBe(404);
    const reasons = auditOf(w.s, "survey_link_refused").map((e) => e.detail?.reason);
    expect(reasons).toContain("expired");
    expect(reasons).toContain("unknown");
  });

  it("a deleted work order ends its link; the signer never answers for another request or a stranger", async () => {
    const w = await world();
    const pair = await acceptedRequest(w, { reporter: null, contact: "rita@example.com" });
    const other = await acceptedRequest(w, { reporter: null, contact: "sam@example.com" });
    await finish(w, pair.wo);
    await finish(w, other.wo);
    const linkId = surveyLinkId(
      pair.req,
      pair.wo,
      Number(w.s.runtime.authority.store.get("request", pair.req)?.fields.created_at),
    );
    const now = w.s.clock.now();
    const forged = await w.s.runtime.signerOps(linkId, [
      {
        entity: "request_feedback",
        entity_id: ulid(now),
        kind: "append",
        payload: {
          request_id: other.req,
          work_order_id: other.wo,
          site_id: w.site,
          helped: false,
          via: "email",
        },
      },
    ]);
    expect(forged.rejected[0]?.reason).toBe("a survey link writes only its own answer");
    const stranger = await w.s.runtime.signerOps(ulid(now + 1), [
      {
        entity: "request_feedback",
        entity_id: ulid(now + 2),
        kind: "append",
        payload: {
          request_id: pair.req,
          work_order_id: pair.wo,
          site_id: w.site,
          helped: false,
          via: "email",
        },
      },
    ]);
    expect(stranger.rejected[0]?.reason).toBe("contractor_link_inactive");
    // the work order deleted: the link's page is gone and the signer's op refused
    await seed(w.s, [
      {
        entity: "work_order",
        entity_id: pair.wo,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    expect((await get(w.s, tokenOf(w.sent[0]))).status).toBe(404);
    const late = await w.s.runtime.signerOps(linkId, [
      {
        entity: "request_feedback",
        entity_id: ulid(now + 3),
        kind: "append",
        payload: {
          request_id: pair.req,
          work_order_id: pair.wo,
          site_id: w.site,
          helped: false,
          via: "email",
        },
      },
    ]);
    expect(late.rejected[0]?.reason).toBe(SURVEY_LINK_INACTIVE);
    expect(answersIn(w.s)).toHaveLength(0);
  });

  it("20 inactive tokens from an address block it; 10 answers a link in 10 minutes", async () => {
    const w = await world();
    const pair = await acceptedRequest(w, { reporter: null, contact: "rita@example.com" });
    await finish(w, pair.wo);
    const token = tokenOf(w.sent[0]);
    for (let i = 0; i < 20; i++) expect((await get(w.s, "B".repeat(43))).status).toBe(404);
    const blocked = await get(w.s, token);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBeTruthy();
    w.s.clock.advance(10 * 60 * 1000 + 1);
    expect((await get(w.s, token)).status).toBe(200);
    // the per-link limit, with a small limiter on a second app over the same runtime
    const app = new Hono();
    registerSurveyRoutes(app, w.s.runtime, {
      answers: new RateLimiter({ attempts: 2, windowMs: 60_000 }),
    });
    const hit = () =>
      app.request(`/api/survey/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
    expect((await hit()).status).toBe(400);
    expect((await hit()).status).toBe(400);
    expect((await hit()).status).toBe(429);
    const scopes = auditOf(w.s, "survey_link_rate_limited").map((e) => e.detail?.scope);
    expect(scopes).toEqual(expect.arrayContaining(["address", "link"]));
  });
});

describe("«No» opens a follow-up request (contracts §107.5)", () => {
  it("from the link: the note, the reporter, the place and the work order it comes from; once", async () => {
    const w = await world();
    const pair = await acceptedRequest(w, { reporter: null, contact: "rita@example.com" });
    await finish(w, pair.wo);
    const res = await answer(w.s, tokenOf(w.sent[0]), { helped: false, note: "Still squeals" });
    expect(await res.json()).toEqual({ ok: true, follow_up: true });
    await settle(w);
    const followUps = requests(w.s).filter((r) => r.fields.source_work_order_id === pair.wo);
    expect(followUps).toHaveLength(1);
    expect(followUps[0]?.fields).toMatchObject({
      title: "Belt squeals",
      description: "Still squeals",
      priority: "high",
      status: "new",
      reporter_id: null,
      reporter_name: "Rita",
      reporter_contact: "rita@example.com",
      site_id: w.site,
      number: "REQ-2",
    });
    // the sweep at start finds it there and writes nothing
    expect(await w.s.runtime.requestSurvey.runNow()).toBe(0);
  });

  it("from the app: the reporter answers in their replica; their follow-up is theirs", async () => {
    const w = await world();
    const pair = await acceptedRequest(w, { reporter: w.operator.person_id });
    await finish(w, pair.wo);
    await w.operator.sync();
    const mine = await w.operator.node.localWrite({
      entity: "request_feedback",
      kind: "append",
      payload: {
        request_id: pair.req,
        work_order_id: pair.wo,
        site_id: w.site,
        helped: false,
        note: "Squeals again at night",
        via: "app",
      },
    });
    const out = await w.operator.sync();
    expect(out.push?.rejected ?? []).toEqual([]);
    await settle(w);
    const followUp = requests(w.s).find((r) => r.fields.source_work_order_id === pair.wo);
    expect(followUp?.fields).toMatchObject({
      reporter_id: w.operator.person_id,
      description: "Squeals again at night",
    });
    // the operator reads it (their request) and their answer; the site's leads were told
    await w.operator.sync();
    expect(w.operator.node.get("request", followUp?.entity_id ?? "")).toBeTruthy();
    expect(w.operator.node.get("request_feedback", mine.entity_id)).toBeTruthy();
    expect(w.sent).toEqual([]);
  });
});

describe("recovery (contracts §107, plan 5.2)", () => {
  it("a restore replays the answer and its follow-up silently: no mail, no second follow-up", async () => {
    const w = await world();
    const pair = await acceptedRequest(w, { reporter: null, contact: "rita@example.com" });
    await finish(w, pair.wo);
    const token = tokenOf(w.sent[0]);
    const snapshot = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    expect((await answer(w.s, token, { helped: false, note: "Still squeals" })).status).toBe(200);
    await settle(w);
    const created = auditOf(w.s, "survey_link_created").length;
    w.s.runtime.journal.exportNow();
    const restored = await w.s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await settle(w);
    expect(w.sent).toHaveLength(1);
    expect(auditOf(w.s, "survey_link_created")).toHaveLength(created);
    expect(answersIn(w.s)).toHaveLength(1);
    expect(requests(w.s).filter((r) => r.fields.source_work_order_id === pair.wo)).toHaveLength(1);
    // the link (made before the snapshot) still answers: answered already
    expect((await answer(w.s, token, { helped: true })).status).toBe(409);
  });
});
