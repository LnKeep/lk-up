// Contracts §123.4: the token gate shared by REST and MCP. `api-v1.test.ts` and `api-tokens.test.ts`
// are the proof that REST behaves as before; this file proves what the move added — ONE guard is one
// budget (600 requests and 120 writes a minute, 20 refused tokens an address) whichever way the
// request came, and the audit rows of a request that came by MCP say `via: "mcp"` while REST's rows
// stay as they were.

import { NOTIFY_SCOPE } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import {
  API_ADDRESS_ATTEMPTS,
  API_TOKEN_REQUESTS,
  API_TOKEN_WRITES,
  ApiGuard,
} from "./api-guard.ts";
import { api, T0, tokenFor } from "./api-testkit.ts";
import { registerApiV1 } from "./api-v1.ts";
import { createTestServer, type TestServer } from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

/** A server whose `/api/v1` and a stand-in for the MCP route share one guard, as `createApp` makes them. */
async function shared() {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const site = [...s.runtime.authority.store.scan("site")][0]?.entity_id ?? "";
  const made = await s.runtime.createPerson({ name: "Mia", role: "manager", site_id: site });
  if ("ok" in made) throw new Error(made.error);
  const guard = new ApiGuard(s.runtime, { clientIp: () => "10.1.2.3" });
  const app = new Hono();
  registerApiV1(app, s.runtime, { guard });
  // what `mcp.ts` does for every authenticated POST: verify, then count one request
  app.post("/mcp-standin", (c) => {
    const verified = guard.verify(c, "mcp");
    if (verified instanceof Response) return verified;
    return guard.count(verified.token, c, "mcp", false) ?? c.json({ ok: true });
  });
  // what `notify-stream-routes.ts` does for a phone token: ask for scope `notify`; refused is 401, gone 410
  app.get("/notify-standin", (c) => {
    const secret = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    const verdict = guard.verifyNotify(c, secret);
    if (typeof verdict === "string") return c.json({ verdict }, verdict === "gone" ? 410 : 401);
    if (verdict instanceof Response) return verdict;
    return c.json({ verdict: "ok" });
  });
  const viaNotify = (secret: string | null) =>
    app.request("/notify-standin", {
      headers: secret ? { Authorization: `Bearer ${secret}` } : {},
    });
  const viaMcp = (secret: string | null) =>
    app.request("/mcp-standin", {
      method: "POST",
      headers: secret ? { Authorization: `Bearer ${secret}` } : {},
    });
  const viaRest = (secret: string | null) =>
    app.request("/api/v1/me", { headers: secret ? { Authorization: `Bearer ${secret}` } : {} });
  return { s, guard, app, personId: made.person_id, viaMcp, viaRest, viaNotify };
}

const auditRows = (s: TestServer, what: string): Array<Record<string, unknown>> =>
  s.runtime
    .listAudit(1000)
    .filter((e) => e.what === what)
    .map((e) => e.detail as Record<string, unknown>)
    .reverse();

describe("one guard, one budget (contracts §123.4)", () => {
  it("requests by REST and by MCP count against the same 600 a minute", async () => {
    const { s, personId, viaMcp, viaRest } = await shared();
    const token = await tokenFor(s, personId, "read", null);
    // 300 each way use the budget up together …
    for (let i = 0; i < API_TOKEN_REQUESTS / 2; i++) {
      expect((await viaRest(token.secret)).status).toBe(200);
      expect((await viaMcp(token.secret)).status).toBe(200);
    }
    // … the next one is refused on either route, with Retry-After
    for (const call of [viaRest, viaMcp]) {
      const r = await call(token.secret);
      expect(r.status).toBe(429);
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(((await r.json()) as { error: string }).error).toBe("rate_limited");
    }
    // a minute later the budget is back
    s.clock.advance(61_000);
    expect((await viaMcp(token.secret)).status).toBe(200);
    // another token has a budget of its own
    const other = await tokenFor(s, personId, "read", null);
    expect((await viaRest(other.secret)).status).toBe(200);
  });

  it("writes by REST use the write budget; an MCP request is never a write", async () => {
    const { s, personId, viaMcp } = await shared();
    const token = await tokenFor(s, personId, "write", null);
    for (let i = 0; i < API_TOKEN_WRITES; i++) {
      const r = await api(s, token.secret, "work-orders", { method: "POST", body: {} });
      // the gate lets a write through to the body check (400 invalid: site_id and title are missing)
      expect(r.status).toBe(400);
    }
    // the 121st write is refused by the gate; reads and MCP requests still pass
    expect((await api(s, token.secret, "work-orders", { method: "POST", body: {} })).status).toBe(
      429,
    );
    expect((await viaMcp(token.secret)).status).toBe(200);
    expect((await api(s, token.secret, "me")).status).toBe(200);
  });

  it("refused tokens count against one address limit whichever route they came by", async () => {
    const { viaMcp, viaRest } = await shared();
    for (let i = 0; i < API_ADDRESS_ATTEMPTS / 2; i++) {
      expect((await viaRest("lkup_nope")).status).toBe(401);
      expect((await viaMcp(null)).status).toBe(401);
      expect((await viaMcp("not-a-token")).status).toBe(401);
    }
    // the missing header is not counted; 10 + 10 refused tokens used the 20 up
    expect((await viaMcp("not-a-token")).status).toBe(429);
    expect((await viaRest("lkup_nope")).status).toBe(429);
  });

  it("the audit rows of an MCP request say via mcp; REST rows carry no via", async () => {
    const { s, personId, viaMcp, viaRest } = await shared();
    const token = await tokenFor(s, personId, "read", null);
    await viaRest("lkup_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    await viaMcp("lkup_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    const refused = auditRows(s, "api_token_refused");
    expect(refused).toEqual([{ reason: "unknown" }, { reason: "unknown", via: "mcp" }]);
    // a token over its limit: one row for the window, from whichever route hit it
    for (let i = 0; i < API_TOKEN_REQUESTS; i++) await viaRest(token.secret);
    await viaMcp(token.secret);
    await viaMcp(token.secret);
    const limited = auditRows(s, "api_rate_limited");
    expect(limited).toEqual([{ scope: "token", token_id: token.id, via: "mcp" }]);
  });
});

describe("the guard asks the scope the route wants (contracts §174.1 (d))", () => {
  /** A phone token whose device holds no session: wrong-scope refusals are decided before the state. */
  async function notifyToken(
    s: TestServer,
    personId: string,
  ): Promise<{ secret: string; id: string }> {
    const made = await s.runtime.apiTokens.create({
      name: "Phone notifications",
      personId,
      scope: NOTIFY_SCOPE,
      days: null,
      by: personId,
      deviceNodeId: "device-without-session",
      sessionId: "no-such-session",
    });
    if (!made.ok) throw new Error(made.error);
    return { secret: made.secret, id: made.row.node_id };
  }

  it("a notify token is refused on REST and on MCP as wrong_scope, whatever its state", async () => {
    const { s, personId, viaMcp, viaRest } = await shared();
    const token = await notifyToken(s, personId);
    expect((await viaRest(token.secret)).status).toBe(401);
    expect((await viaMcp(token.secret)).status).toBe(401);
    expect(auditRows(s, "api_token_refused")).toEqual([
      { reason: "wrong_scope", token_id: token.id },
      { reason: "wrong_scope", token_id: token.id, via: "mcp" },
    ]);
    // it was refused, not counted as a request of a good token: the address pays for each
    expect(auditRows(s, "api_rate_limited")).toEqual([]);
  });

  it("a read, write or calendar token is refused where a notify token is wanted — 401, never gone; every refusal counts against the address", async () => {
    const { s, personId, viaNotify } = await shared();
    const read = await tokenFor(s, personId, "read", null);
    const write = await tokenFor(s, personId, "write", null);
    const calendar = await tokenFor(s, personId, "calendar", null);
    for (const t of [read, write, calendar]) {
      const res = await viaNotify(t.secret);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ verdict: "refused" });
    }
    expect((await viaNotify("lkup_nope")).status).toBe(401);
    expect(auditRows(s, "api_token_refused").map((d) => d.reason)).toEqual([
      "wrong_scope",
      "wrong_scope",
      "wrong_scope",
      "unknown",
    ]);
    // a revoked REST token is still the wrong key, not a gone phone token
    s.runtime.apiTokens.revoke(read.id, personId);
    expect(await (await viaNotify(read.secret)).json()).toEqual({ verdict: "refused" });
  });

  it("a notify token that no longer works is gone (the reason in the audit row only); an unknown secret is refused; both count against the address", async () => {
    const { s, personId, viaNotify } = await shared();
    const token = await notifyToken(s, personId);
    const res = await viaNotify(token.secret);
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ verdict: "gone" });
    expect(auditRows(s, "api_token_refused")).toEqual([
      { reason: "device_gone", token_id: token.id },
    ]);
    s.runtime.apiTokens.revoke(token.id, personId);
    expect((await viaNotify(token.secret)).status).toBe(410);
    expect(auditRows(s, "api_token_refused").map((d) => d.reason)).toEqual([
      "device_gone",
      "revoked",
    ]);
    for (let i = 0; i < API_ADDRESS_ATTEMPTS - 2; i++)
      expect((await viaNotify("lkup_nope")).status).toBe(401);
    expect((await viaNotify(token.secret)).status).toBe(429);
  });

  it("verifyCalendar wants a calendar token: a notify, read or write secret is refused", async () => {
    const { s, guard, app, personId } = await shared();
    const calendar = await tokenFor(s, personId, "calendar", null);
    const notify = await notifyToken(s, personId);
    const read = await tokenFor(s, personId, "read", null);
    app.get("/feed-standin", (c) => {
      const verdict = guard.verifyCalendar(c, c.req.query("t") ?? "");
      return c.json({ verdict: typeof verdict === "string" ? verdict : "ok" });
    });
    const feed = async (secret: string) =>
      (await (await app.request(`/feed-standin?t=${secret}`)).json()) as { verdict: string };
    expect(await feed(calendar.secret)).toEqual({ verdict: "ok" });
    expect(await feed(notify.secret)).toEqual({ verdict: "refused" });
    expect(await feed(read.secret)).toEqual({ verdict: "refused" });
  });
});
