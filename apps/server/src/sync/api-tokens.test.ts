// Contracts §115.1–115.3: the API token node, its states and the authority's hook. A token is a
// node of kind `api_token` bound to itself, with one staff person it acts for. The pure helpers
// (secret format, hash, hint, expiry choices, `tokenState`); a token's ops signed with its key go
// through the matrix as the person's ordinary actor (never the system, never another person); a
// read token, a revoked, an expired token and one whose person is gone are refused; pull and
// bootstrap refuse the node; the three admin node routes and pairing refuse it; a restore keeps
// a revoke made after the snapshot. The admin routes and the secret scan follow in the same file.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SYSTEM_ACTOR_ID, ulid } from "@lkup/schema";
import {
  AuthorityError,
  type EntityState,
  generateKeyPair,
  type Op,
  signOp,
  testkit,
} from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ApiAnswer, api, rec, seed } from "./api-testkit.ts";
import {
  API_TOKEN_DAYS,
  API_TOKEN_INACTIVE,
  API_TOKEN_NO_SYNC,
  API_TOKENS_MAX,
  type ApiTokenRow,
  apiTokenHash,
  apiTokenHint,
  expiresAtOf,
  expiresDaysOf,
  isApiTokenFormat,
  newApiToken,
  READ_ONLY_TOKEN,
  tokenState,
} from "./api-tokens.ts";
import type { InstanceWrite } from "./runtime.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const T0 = Date.UTC(2026, 9, 4, 15, 0, 0);
const DAY = 86_400_000;

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

describe("the secret and its helpers (contracts §115.2)", () => {
  it("a secret is lkup_ + 43 url-safe characters; only its hash and a 4-character hint are kept", () => {
    const a = newApiToken();
    const b = newApiToken();
    expect(a.secret).toMatch(/^lkup_[A-Za-z0-9_-]{43}$/);
    expect(isApiTokenFormat(a.secret)).toBe(true);
    expect(a.secret).not.toBe(b.secret);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(apiTokenHash(a.secret));
    expect(a.hint).toBe(a.secret.slice(5, 9));
    expect(apiTokenHint(a.secret)).toBe(a.hint);
    expect(a.hint).toHaveLength(4);
    // another hash domain than a session's or an invite's
    expect(apiTokenHash("lkup_x")).not.toBe(apiTokenHash("session:lkup_x"));
  });

  it("the format check looks at length and alphabet only", () => {
    const ok = `lkup_${"a".repeat(43)}`;
    expect(isApiTokenFormat(ok)).toBe(true);
    expect(isApiTokenFormat(`lkup_${"a".repeat(42)}`)).toBe(false);
    expect(isApiTokenFormat(`lkup_${"a".repeat(44)}`)).toBe(false);
    expect(isApiTokenFormat(`LKUP_${"a".repeat(43)}`)).toBe(false);
    expect(isApiTokenFormat(`lkup_${"a".repeat(42)}+`)).toBe(false);
    expect(isApiTokenFormat(`lkup_${"a".repeat(42)} `)).toBe(false);
    expect(isApiTokenFormat(`${"a".repeat(48)}`)).toBe(false);
    expect(isApiTokenFormat("")).toBe(false);
    expect(isApiTokenFormat(`lkup_${"a".repeat(42)}\n`)).toBe(false);
  });

  it("expires_days: absent is a year, null never, 30 / 90 / 365 as asked, anything else invalid", () => {
    expect(expiresDaysOf(undefined)).toEqual({ days: 365 });
    expect(expiresDaysOf(null)).toEqual({ days: null });
    for (const d of API_TOKEN_DAYS) expect(expiresDaysOf(d)).toEqual({ days: d });
    for (const bad of [0, 1, 31, 366, -30, 30.5, "30", "never", true, {}, []]) {
      expect(expiresDaysOf(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(expiresAtOf(T0, 30)).toBe(T0 + 30 * DAY);
    expect(expiresAtOf(T0, null)).toBeNull();
  });

  it("tokenState: revoked, expired, person_inactive, active — in this order", () => {
    const person = { live: true, staff: true, has_role: true };
    const row = { revoked_at: null, expires_at: T0 + DAY };
    expect(tokenState(row, person, T0)).toBe("active");
    expect(tokenState({ ...row, expires_at: null }, person, T0 + 1000 * DAY)).toBe("active");
    // expires_at <= now is expired, the second before it is not
    expect(tokenState(row, person, T0 + DAY - 1)).toBe("active");
    expect(tokenState(row, person, T0 + DAY)).toBe("expired");
    expect(tokenState({ revoked_at: T0, expires_at: null }, person, T0 + 1)).toBe("revoked");
    // revoked beats expired beats person_inactive
    expect(tokenState({ revoked_at: T0, expires_at: T0 }, undefined, T0 + 1)).toBe("revoked");
    expect(tokenState({ revoked_at: null, expires_at: T0 }, undefined, T0 + 1)).toBe("expired");
    expect(tokenState(row, undefined, T0)).toBe("person_inactive");
    expect(tokenState(row, { ...person, live: false }, T0)).toBe("person_inactive");
    expect(tokenState(row, { ...person, staff: false }, T0)).toBe("person_inactive");
    expect(tokenState(row, { ...person, has_role: false }, T0)).toBe("person_inactive");
  });
});

interface World {
  s: TestServer;
  site: string;
  manager: string;
  tech: string;
  operator: string;
}

async function world(): Promise<World> {
  const s = await createTestServer({ clock: new testkit.ManualClock(T0) });
  servers.push(s);
  const site = s.runtime.defaultSiteId() ?? "";
  const person = async (name: string, role: "manager" | "technician" | "operator") => {
    const res = await s.runtime.createPerson({ name, role, site_id: site });
    if ("ok" in res) throw new Error(`createPerson: ${res.error}`);
    return res.person_id;
  };
  const manager = await person("Mia Manager", "manager");
  const tech = await person("Tom Tech", "technician");
  const operator = await person("Olga Operator", "operator");
  s.clock.advance(1000);
  return { s, site, manager, tech, operator };
}

async function makeToken(
  w: World,
  personId: string,
  scope: "read" | "write" = "write",
  days: number | null = 365,
): Promise<{ row: ApiTokenRow; secret: string }> {
  const res = await w.s.runtime.apiTokens.create({
    name: "ERP",
    personId,
    scope,
    days,
    by: personId,
  });
  if (!res.ok) throw new Error(`create: ${res.error}`);
  return res;
}

function location(w: World, name = "Hall", site = w.site): InstanceWrite {
  return {
    entity: "location",
    entity_id: ulid(w.s.clock.now()),
    kind: "create",
    payload: { site_id: site, name },
  };
}

describe("the token node and tokenOps (contracts §115.1, §115.3)", () => {
  it("makes a node of kind api_token bound to itself, with the person it acts for", async () => {
    const w = await world();
    const { row, secret } = await makeToken(w, w.manager);
    const node = w.s.runtime.db.get<{ kind: string; person_id: string; label: string }>(
      "SELECT kind, person_id, label FROM node WHERE id = $id",
      { id: row.node_id },
    );
    expect(node).toEqual({ kind: "api_token", person_id: w.manager, label: "ERP" });
    // the authority knows it, bound to its own id (never the person: the default rule cannot fire)
    expect(w.s.runtime.authority.getNode(row.node_id)).toMatchObject({
      actor_id: row.node_id,
      revoked: false,
    });
    // only the hash is stored
    expect(row.token_hash).toBe(apiTokenHash(secret));
    expect(row.hint).toBe(secret.slice(5, 9));
    expect(JSON.stringify(w.s.runtime.db.all("SELECT * FROM api_token"))).not.toContain(secret);
    expect(JSON.stringify(w.s.runtime.db.all("SELECT * FROM node"))).not.toContain(secret);
    expect(row.expires_at).toBe(w.s.clock.now() + 365 * DAY);
    // it survives a restart (the node is registered again from the rows)
    const again = await w.s.reopen();
    servers.push(again);
    expect(again.runtime.apiTokens.isToken(row.node_id)).toBe(true);
    expect(again.runtime.authority.getNode(row.node_id)?.actor_id).toBe(row.node_id);
  });

  it("signs as the person: the ops carry the token's node and go through the ordinary chain", async () => {
    const w = await world();
    const { row } = await makeToken(w, w.manager);
    const loc = location(w);
    const res = await w.s.runtime.tokenOps(row.node_id, [loc]);
    expect(res.rejected).toEqual([]);
    expect(res.accepted).toHaveLength(1);
    const entry = w.s.runtime.authority.log.at(-1);
    expect(entry?.op).toMatchObject({
      entity: "location",
      entity_id: loc.entity_id,
      node_id: row.node_id,
      actor_id: w.manager,
    });
    // the fills of a device's write: created_at / updated_at; `by` / `at` on appends
    expect(w.s.runtime.authority.store.get("location", loc.entity_id)?.cls).toBe("editable");
    const comment = await w.s.runtime.tokenOps(row.node_id, [
      {
        entity: "comment",
        entity_id: ulid(w.s.clock.now()),
        kind: "append",
        payload: { entity: "work_order", entity_id: ulid(1), body: "x" },
      },
    ]);
    // refused by the engine (no such work order), not by the hook: the actor was accepted
    expect(comment.rejected[0]?.reason).not.toBe("actor_mismatch");
    expect(comment.rejected[0]?.reason).not.toBe(API_TOKEN_INACTIVE);
  });

  it("is judged by the matrix as the person: a technician's token cannot do what a technician cannot", async () => {
    const w = await world();
    const mgr = await makeToken(w, w.manager);
    const tech = await makeToken(w, w.tech);
    const site = (name: string): InstanceWrite => ({
      entity: "site",
      entity_id: ulid(w.s.clock.now()),
      kind: "create",
      payload: { org_id: ulid(1), name, timezone: "UTC", locale: "en-US", currency: "USD" },
    });
    // nobody below admin creates a site; the system actor's bypass is not the token's
    const asMgr = await w.s.runtime.tokenOps(mgr.row.node_id, [site("A")]);
    expect(asMgr.rejected).toHaveLength(1);
    const asTech = await w.s.runtime.tokenOps(tech.row.node_id, [site("B")]);
    expect(asTech.rejected).toHaveLength(1);
    // and the same write by an admin's phone would be judged the same: the reason is the matrix's
    expect(asMgr.rejected[0]?.reason).not.toMatch(/actor_mismatch|api_token/);
    expect(w.s.runtime.authority.log.at(-1)?.op.result.status).toBe("rejected");
    // an operator person has no token write beyond an operator's: a location is a manager's
    const op = await makeToken(w, w.operator);
    const asOp = await w.s.runtime.tokenOps(op.row.node_id, [location(w)]);
    expect(asOp.rejected).toHaveLength(1);
    expect(asOp.rejected[0]?.reason).not.toBe(API_TOKEN_INACTIVE);
    const ok = await w.s.runtime.tokenOps(mgr.row.node_id, [location(w, "Yard")]);
    expect(ok.rejected).toEqual([]);
  });

  it("acts for its own person only: another person or the system actor is refused", async () => {
    const w = await world();
    const { row } = await makeToken(w, w.manager);
    const keys = await w.s.runtime.apiTokens.keysOf(row.node_id);
    const forged = async (actorId: string) => {
      const op = await signOp(
        {
          op_id: ulid(w.s.clock.now()),
          hlc: `${String(w.s.clock.now()).padStart(15, "0")}-0000-forger`,
          node_id: row.node_id,
          actor_id: actorId,
          entity: "location",
          entity_id: ulid(w.s.clock.now()),
          kind: "create",
          payload: { site_id: w.site, name: "Forged", created_at: 1, updated_at: 1 },
          schema_v: w.s.runtime.authority.policies.schema_v,
        },
        keys.privateKey,
      );
      return w.s.runtime.authority.push([op], { node_id: row.node_id });
    };
    expect((await forged(w.tech)).rejected.map((r) => r.reason)).toEqual(["actor_mismatch"]);
    expect((await forged(SYSTEM_ACTOR_ID)).rejected.map((r) => r.reason)).toEqual([
      "actor_mismatch",
    ]);
    expect((await forged(row.node_id)).rejected.map((r) => r.reason)).toEqual([API_TOKEN_NO_SYNC]);
    // nothing of it reached state
    const forgedRows = [...w.s.runtime.authority.store.scan("location")].filter(
      (l) => l.fields.name === "Forged",
    );
    expect(forgedRows).toEqual([]);
  });

  it("a read token's ops are refused read_only_token", async () => {
    const w = await world();
    const { row } = await makeToken(w, w.manager, "read");
    const res = await w.s.runtime.tokenOps(row.node_id, [location(w)]);
    expect(res.rejected.map((r) => r.reason)).toEqual([READ_ONLY_TOKEN]);
  });

  it("pull and bootstrap with the token's node throw api_token_no_sync", async () => {
    const w = await world();
    const { row } = await makeToken(w, w.manager);
    for (const call of [
      () => w.s.runtime.authority.bootstrap({ node_id: row.node_id }),
      () => w.s.runtime.authority.pull(0, { node_id: row.node_id }),
    ]) {
      const err = await call().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AuthorityError);
      expect((err as AuthorityError).code).toBe(API_TOKEN_NO_SYNC);
    }
  });

  it("a revoke is immediate: the next op is node_revoked", async () => {
    const w = await world();
    const { row } = await makeToken(w, w.manager);
    expect((await w.s.runtime.tokenOps(row.node_id, [location(w)])).rejected).toEqual([]);
    expect(w.s.runtime.apiTokens.revoke(row.node_id, w.manager)).toBe(true);
    expect(w.s.runtime.apiTokens.revoke(row.node_id, w.manager)).toBe(false);
    const after = await w.s.runtime.tokenOps(row.node_id, [location(w, "Late")]);
    expect(after.rejected.map((r) => r.reason)).toEqual(["node_revoked"]);
    const stored = w.s.runtime.db.get<{ revoked_at: number; revoked_by: string }>(
      "SELECT revoked_at, revoked_by FROM api_token WHERE node_id = $id",
      { id: row.node_id },
    );
    expect(stored).toEqual({ revoked_at: w.s.clock.now(), revoked_by: w.manager });
    expect(
      w.s.runtime.db.get<{ revoked_at: number }>("SELECT revoked_at FROM node WHERE id = $id", {
        id: row.node_id,
      })?.revoked_at,
    ).toBe(w.s.clock.now());
    expect(
      w.s.runtime.apiTokens.state(w.s.runtime.apiTokens.rowOf(row.node_id) as ApiTokenRow),
    ).toBe("revoked");
    // it stays revoked after a restart
    const again = await w.s.reopen();
    servers.push(again);
    const res = await again.runtime.tokenOps(row.node_id, [location(w, "Later")]);
    expect(res.rejected.map((r) => r.reason)).toEqual(["node_revoked"]);
  });

  it("expiry follows the clock: the second before is fine, the expiry itself is refused", async () => {
    const w = await world();
    const { row } = await makeToken(w, w.manager, "write", 30);
    w.s.clock.advance(30 * DAY - 1);
    expect((await w.s.runtime.tokenOps(row.node_id, [location(w)])).rejected).toEqual([]);
    w.s.clock.advance(1);
    const res = await w.s.runtime.tokenOps(row.node_id, [location(w, "Late")]);
    expect(res.rejected.map((r) => r.reason)).toEqual([API_TOKEN_INACTIVE]);
    expect(
      w.s.runtime.apiTokens.state(w.s.runtime.apiTokens.rowOf(row.node_id) as ApiTokenRow),
    ).toBe("expired");
    // "never" does not expire
    const never = await makeToken(w, w.manager, "write", null);
    expect(never.row.expires_at).toBeNull();
    w.s.clock.advance(5000 * DAY);
    expect((await w.s.runtime.tokenOps(never.row.node_id, [location(w, "Old")])).rejected).toEqual(
      [],
    );
  });

  it("stops while its person has no role and works again with one; a removed person's token is revoked for good (contracts §127 decision 6)", async () => {
    const w = await world();
    const { row } = await makeToken(w, w.tech);
    const store = w.s.runtime.authority.store;
    const membership = [...store.scan("membership")].find((m) => m.fields.person_id === w.tech);
    expect(membership).toBeDefined();
    let target = w.site;
    const inactive = async () =>
      (await w.s.runtime.tokenOps(row.node_id, [location(w, "Hall", target)])).rejected.map(
        (r) => r.reason,
      );
    // the last membership goes
    await w.s.runtime.instanceOps([
      {
        entity: "membership",
        entity_id: membership?.entity_id ?? "",
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    w.s.clock.advance(10);
    expect(await inactive()).toEqual([API_TOKEN_INACTIVE]);
    expect(w.s.runtime.apiTokens.state(row)).toBe("person_inactive");
    // a membership back, at another site (nothing was written to the token): it works again
    const org = [...store.scan("org")][0]?.entity_id ?? "";
    const siteB = ulid(w.s.clock.now());
    const back = await w.s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: siteB,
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
      {
        entity: "membership",
        entity_id: ulid(w.s.clock.now() + 1),
        kind: "create",
        payload: {
          person_id: w.tech,
          site_id: siteB,
          role: "manager",
          created_at: w.s.clock.now(),
          updated_at: w.s.clock.now(),
        },
      },
    ]);
    expect(back.rejected).toEqual([]);
    target = siteB;
    w.s.clock.advance(10);
    expect(w.s.runtime.apiTokens.state(row)).toBe("active");
    expect(await inactive()).toEqual([]);
    // the person removed (a delete op of the instance): the token is revoked for good, by that op's
    // actor, with one `person_removed` audit row — it does not come back with a role
    await w.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: w.tech,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    w.s.clock.advance(10);
    expect(await inactive()).toEqual(["node_revoked"]);
    // (the row as it stands now: `row` is the one the token was made with)
    const stored = w.s.runtime.apiTokens.rowOf(row.node_id);
    expect(stored && w.s.runtime.apiTokens.state(stored)).toBe("revoked");
    expect(stored?.revoked_by).toBe(SYSTEM_ACTOR_ID);
    const removedRows = w.s.runtime.listAudit(1000).filter((e) => e.what === "person_removed");
    expect(removedRows).toHaveLength(1);
    expect(removedRows[0]?.detail).toMatchObject({ person_id: w.tech, tokens_revoked: 1 });
  });

  it("is never made for a contractor, a person without a membership or an unknown person", async () => {
    const w = await world();
    const contractor = ulid(w.s.clock.now());
    const bare = ulid(w.s.clock.now() + 1);
    const res = await w.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: contractor,
        kind: "create",
        payload: {
          name: "Acme",
          kind: "contractor",
          contractor_site_id: w.site,
          created_at: w.s.clock.now(),
          updated_at: w.s.clock.now(),
        },
      },
      {
        entity: "person",
        entity_id: bare,
        kind: "create",
        payload: { name: "Bare", created_at: w.s.clock.now(), updated_at: w.s.clock.now() },
      },
    ]);
    expect(res.rejected).toEqual([]);
    const make = (personId: string) =>
      w.s.runtime.apiTokens.create({
        name: "X",
        personId,
        scope: "read",
        days: 30,
        by: w.manager,
      });
    expect(await make(contractor)).toMatchObject({ ok: false, status: 409 });
    expect(await make(bare)).toMatchObject({
      ok: false,
      status: 409,
      error: "person_not_eligible",
    });
    expect(await make(ulid(5))).toMatchObject({
      ok: false,
      status: 404,
      error: "person_not_found",
    });
    expect(w.s.runtime.db.all("SELECT node_id FROM api_token")).toEqual([]);
    expect(w.s.runtime.db.all("SELECT id FROM node WHERE kind = 'api_token'")).toEqual([]);
  });

  it("at most 50 tokens are active; a revoked or expired one frees its place", async () => {
    const w = await world();
    const rows: ApiTokenRow[] = [];
    for (let i = 0; i < API_TOKENS_MAX; i++)
      rows.push((await makeToken(w, w.manager, "read", 30)).row);
    const over = await w.s.runtime.apiTokens.create({
      name: "51",
      personId: w.manager,
      scope: "read",
      days: 30,
      by: w.manager,
    });
    expect(over).toMatchObject({ ok: false, status: 409, error: "too_many_tokens" });
    expect(w.s.runtime.apiTokens.activeCount()).toBe(API_TOKENS_MAX);
    w.s.runtime.apiTokens.revoke(rows[0]?.node_id ?? "", w.manager);
    expect(w.s.runtime.apiTokens.activeCount()).toBe(API_TOKENS_MAX - 1);
    await makeToken(w, w.manager, "read", 30);
    // after thirty days all are expired: places are free again
    w.s.clock.advance(31 * DAY);
    expect(w.s.runtime.apiTokens.activeCount()).toBe(0);
    await makeToken(w, w.manager, "read", 30);
  }, 30_000);

  it("last use: last_used_at and the node's last_seen_at, at most once a minute", async () => {
    const w = await world();
    const { row } = await makeToken(w, w.manager);
    const lastUsed = () =>
      w.s.runtime.db.get<{ last_used_at: number | null }>(
        "SELECT last_used_at FROM api_token WHERE node_id = $id",
        { id: row.node_id },
      )?.last_used_at;
    const lastSeen = () =>
      w.s.runtime.db.get<{ last_seen_at: number | null }>(
        "SELECT last_seen_at FROM node WHERE id = $id",
        { id: row.node_id },
      )?.last_seen_at;
    expect(lastUsed()).toBeNull();
    const first = w.s.clock.now();
    w.s.runtime.apiTokens.touch(row.node_id);
    expect(lastUsed()).toBe(first);
    expect(lastSeen()).toBe(first);
    w.s.clock.advance(59_000);
    w.s.runtime.apiTokens.touch(row.node_id);
    expect(lastUsed()).toBe(first);
    w.s.clock.advance(1000);
    w.s.runtime.apiTokens.touch(row.node_id);
    expect(lastUsed()).toBe(first + 60_000);
    expect(lastSeen()).toBe(first + 60_000);
  });
});

describe("the token node among the other nodes (contracts §115.1)", () => {
  it("pairing with its id and public key is node_reserved; revoke, forget and station are node_not_found", async () => {
    const w = await world();
    const admin = await pairClient(w.s, FIRST_INVITE);
    const { row } = await makeToken(w, w.manager);
    const pk = w.s.runtime.db.get<{ public_key: string }>(
      "SELECT public_key FROM node WHERE id = $id",
      { id: row.node_id },
    )?.public_key;
    const invite = await w.s.runtime.createInvite(w.tech, 60_000);
    const pair = await w.s.app.request("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: invite.code,
        node: { node_id: row.node_id, public_key: pk, kind: "phone", label: "x" },
      }),
    });
    expect(pair.status).toBe(403);
    expect(((await pair.json()) as { error: string }).error).toBe("node_reserved");
    for (const path of ["revoke", "forget"]) {
      const res = await admin.fetch(`/api/admin/nodes/${row.node_id}/${path}`, { method: "POST" });
      expect(res.status, path).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe("node_not_found");
    }
    const station = await admin.fetch(`/api/admin/nodes/${row.node_id}/station`, {
      method: "POST",
      body: JSON.stringify({ site_id: w.site }),
    });
    expect(station.status).toBe(404);
    expect(((await station.json()) as { error: string }).error).toBe("node_not_found");
    // none of it touched the token
    expect(w.s.runtime.apiTokens.state(row)).toBe("active");
    expect(w.s.runtime.authority.getNode(row.node_id)?.revoked).toBe(false);
    expect(w.s.runtime.revokeNode(row.node_id)).toBe(false);
  });

  it("listNodes and listPeople carry the node with kind api_token, under its person", async () => {
    const w = await world();
    const { row } = await makeToken(w, w.manager);
    const node = w.s.runtime.listNodes().find((n) => n.node_id === row.node_id);
    expect(node).toMatchObject({
      kind: "api_token",
      person_id: w.manager,
      label: "ERP",
      revoked_at: null,
    });
    const person = w.s.runtime.listPeople().find((p) => p.person_id === w.manager);
    expect(person?.nodes.map((n) => n.kind)).toContain("api_token");
    // no key material anywhere in either
    const text = JSON.stringify([w.s.runtime.listNodes(), w.s.runtime.listPeople()]);
    expect(text).not.toContain(row.private_key);
    expect(text).not.toContain(row.token_hash);
  });
});

describe("a restore keeps the revocations made after the snapshot (contracts §115.1)", () => {
  it("a revoke after the snapshot survives restoring it; a token made after it is gone", async () => {
    const w = await world();
    const kept = await makeToken(w, w.manager);
    const also = await makeToken(w, w.tech, "read");
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    const late = await makeToken(w, w.manager);
    // after the snapshot: one is revoked, one more is made
    expect(w.s.runtime.apiTokens.revoke(kept.row.node_id, w.manager)).toBe(true);
    w.s.clock.advance(1000);
    const res = await w.s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in res).toBe(false);
    const rt = w.s.runtime;
    // the revoked token is revoked in the restored rows, the node and the authority
    expect(
      rt.db.get<{ revoked_at: number | null }>(
        "SELECT revoked_at FROM api_token WHERE node_id = $id",
        { id: kept.row.node_id },
      )?.revoked_at,
    ).not.toBeNull();
    expect(
      rt.db.get<{ revoked_at: number | null }>("SELECT revoked_at FROM node WHERE id = $id", {
        id: kept.row.node_id,
      })?.revoked_at,
    ).not.toBeNull();
    expect(rt.authority.getNode(kept.row.node_id)?.revoked).toBe(true);
    const after = await rt.tokenOps(kept.row.node_id, [location(w, "Undone")]);
    expect(after.rejected.map((r) => r.reason)).toEqual(["node_revoked"]);
    // the untouched token is as the snapshot had it
    expect(rt.apiTokens.state(also.row)).toBe("active");
    expect(rt.authority.getNode(also.row.node_id)?.revoked).toBe(false);
    // the token made after the snapshot is not in the restored database
    expect(rt.apiTokens.isToken(late.row.node_id)).toBe(false);
    expect(
      rt.db.all("SELECT node_id FROM api_token WHERE node_id = $id", { id: late.row.node_id }),
    ).toEqual([]);
    expect(rt.authority.getNode(late.row.node_id)).toBeUndefined();
  });
});

describe("a revoke that lands during a restore is not lost (contracts §115.12 (7), review of §115 finding 4)", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("a DELETE that passed its restoring guard and finishes while restore() awaits the PM run is still a revoke afterwards", async () => {
    const w = await routesWorld();
    const made = await post(w.admin, { name: "erp", person_id: w.manager, scope: "write" });
    const { id, token } = made.body as unknown as Made;
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);

    // Load: the admin's session check is slow, and a PM run is finishing when the restore starts.
    const rt = w.s.runtime as unknown as {
      authenticate: (...a: unknown[]) => Promise<unknown>;
      pmTask: { settled: () => Promise<void> };
    };
    const realAuth = rt.authenticate.bind(w.s.runtime);
    const realSettled = rt.pmTask.settled.bind(rt.pmTask);
    let calls = 0;
    let startAt = -1;
    let restored: Promise<unknown> | null = null;
    rt.authenticate = async (...a: unknown[]) => {
      calls += 1;
      const r = await realAuth(...a);
      // the DELETE is in its last session check (after the last `restoring` guard): a restore starts
      if (calls === startAt) restored = w.s.runtime.restore({ file: snap.file, journal: false });
      await sleep(20);
      return r;
    };
    rt.pmTask.settled = async () => {
      await sleep(60);
    };
    try {
      // how many session checks one admin DELETE goes through
      const probe = await w.admin.fetch(`/api/admin/api-tokens/${"01M43PVMC0QJBHA7VM3PGP2KXY"}`, {
        method: "DELETE",
      });
      expect(probe.status).toBe(404);
      startAt = calls;
      calls = 0;
      const del = await w.admin.fetch(`/api/admin/api-tokens/${id}`, { method: "DELETE" });
      expect(del.status).toBe(204);
      const res = (await restored) as { epoch?: string } | null;
      expect(res?.epoch).toBeTypeOf("string");
    } finally {
      rt.authenticate = realAuth;
      rt.pmTask.settled = realSettled;
    }
    // the revoke was answered 204 and audited; the swap must not have undone it
    const row = w.s.runtime.db.get<{ revoked_at: number | null }>(
      "SELECT revoked_at FROM api_token WHERE node_id = $id",
      { id },
    );
    expect(row?.revoked_at).not.toBeNull();
    expect((await api(w.s, token, "me")).status).toBe(401);
    expect(w.s.runtime.authority.getNode(id)?.revoked).toBe(true);
  });
});

describe("the authority's own checks for the API (contracts §115.3)", () => {
  it("writeCheckFor is the matrix's answer for an unsigned op and canReadState is bootstrap's predicate", async () => {
    const w = await world();
    const op = (actorId: string, entity: string, payload: Record<string, unknown>): Op => ({
      op_id: ulid(w.s.clock.now()),
      hlc: "",
      node_id: ulid(w.s.clock.now()),
      actor_id: actorId,
      entity,
      entity_id: ulid(w.s.clock.now()),
      kind: "create",
      payload,
      schema_v: 1,
      sig: "",
    });
    const rt = w.s.runtime;
    const actorOf = (id: string) =>
      rt.authority.getActor(id) as NonNullable<ReturnType<typeof rt.authority.getActor>>;
    const loc = { site_id: w.site, name: "Hall", created_at: 1, updated_at: 1 };
    // a manager may make a location, an operator may not: the matrix's own words
    expect(rt.writeCheckFor(actorOf(w.manager), op(w.manager, "location", loc))).toBeNull();
    const refused = rt.writeCheckFor(actorOf(w.operator), op(w.operator, "location", loc));
    expect(refused).toBeTypeOf("string");
    expect(refused).not.toBe("");
    // the system actor's bypass is the server's own, and a token never acts as it
    expect(
      rt.writeCheckFor(
        { actor_id: SYSTEM_ACTOR_ID, role: "admin", site_ids: [w.site] },
        op(SYSTEM_ACTOR_ID, "location", loc),
      ),
    ).toBeNull();
    // reads: the same predicate bootstrap applies
    const here = ulid(w.s.clock.now());
    const theirs = ulid(w.s.clock.now() + 1);
    await rt.instanceOps([
      {
        entity: "request",
        entity_id: here,
        kind: "create",
        payload: {
          site_id: w.site,
          title: "Mine",
          reporter_id: w.operator,
          created_at: 1,
          updated_at: 1,
        },
      },
      {
        entity: "request",
        entity_id: theirs,
        kind: "create",
        payload: {
          site_id: w.site,
          title: "Tom's",
          reporter_id: w.tech,
          created_at: 1,
          updated_at: 1,
        },
      },
    ]);
    const state = (id: string) => rt.authority.store.get("request", id) as EntityState;
    expect(rt.canReadState(actorOf(w.operator), state(here))).toBe(true);
    expect(rt.canReadState(actorOf(w.operator), state(theirs))).toBe(false);
    expect(rt.canReadState(actorOf(w.manager), state(theirs))).toBe(true);
    // and it agrees with a bootstrap of a phone of that person
    const invite = await rt.createInvite(w.operator, 60_000);
    const phone = await pairClient(w.s, invite.code);
    const boot = (await (await phone.fetch("/sync/bootstrap")).json()) as { states: EntityState[] };
    const seen = boot.states.filter((x) => x.entity === "request").map((x) => x.entity_id);
    expect(seen).toEqual([here]);
  });
});

describe("a restore with the journal (contracts §115.1)", () => {
  it("replays the ops of a token made after the snapshot, by their receipts, and the token itself is gone", async () => {
    const w = await world();
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    const late = await makeToken(w, w.manager);
    const loc = location(w, "Made through the API");
    expect((await w.s.runtime.tokenOps(late.row.node_id, [loc])).rejected).toEqual([]);
    w.s.runtime.journal.exportNow();
    const res = await w.s.runtime.restore({ file: snap.file, journal: true });
    expect("ok" in res).toBe(false);
    const rt = w.s.runtime;
    // the record the token made is back, as accepted; the token is not
    expect(rt.authority.store.get("location", loc.entity_id)?.fields.name).toBe(
      "Made through the API",
    );
    expect(rt.apiTokens.isToken(late.row.node_id)).toBe(false);
    expect(rt.authority.getNode(late.row.node_id)).toBeUndefined();
    expect(rt.db.all("SELECT node_id FROM api_token")).toEqual([]);
    // and the server still serves: the entry is the person's, from the token's node
    const entry = rt.authority.log.find((e) => e.op.entity_id === loc.entity_id);
    expect(entry?.op).toMatchObject({ actor_id: w.manager, node_id: late.row.node_id });
    expect(entry?.op.result.status).toBe("accepted");
  });
});

// ----- the admin routes (contracts §115.4) -----------------------------------------------------

interface RoutesWorld extends World {
  admin: TestClient;
  managerC: TestClient;
  techC: TestClient;
  operatorC: TestClient;
}

async function routesWorld(startAt: number = T0): Promise<RoutesWorld> {
  const s = await createTestServer({ clock: new testkit.ManualClock(startAt) });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const m = await inviteFor(admin, "Mia Manager", "manager", site);
  const t = await inviteFor(admin, "Tom Tech", "technician", site);
  const o = await inviteFor(admin, "Olga Operator", "operator", site);
  const managerC = await pairClient(s, m.code, "browser", "mia");
  const techC = await pairClient(s, t.code, "phone", "tom");
  const operatorC = await pairClient(s, o.code, "phone", "olga");
  s.clock.advance(1000);
  return {
    s,
    site,
    manager: m.person_id,
    tech: t.person_id,
    operator: o.person_id,
    admin,
    managerC,
    techC,
    operatorC,
  };
}

interface Made {
  id: string;
  token: string;
  hint: string;
  name: string;
  person_id: string;
  scope: string;
  expires_at: number | null;
}

async function post(
  c: TestClient,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown>; res: Response }> {
  const res = await c.fetch("/api/admin/api-tokens", {
    method: "POST",
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    res,
  };
}

const audits = (w: RoutesWorld, what: string) =>
  w.s.runtime.listAudit(1000).filter((e) => e.what === what);

describe("making, listing and revoking tokens (contracts §115.4)", () => {
  it("an admin makes a token for a staff person; the secret is answered once and never stored", async () => {
    const w = await routesWorld();
    const r = await post(w.admin, {
      name: "  ERP sync  ",
      person_id: w.tech,
      scope: "write",
      expires_days: 90,
    });
    expect(r.status).toBe(201);
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    const made = r.body as unknown as Made;
    expect(made.token).toMatch(/^lkup_[A-Za-z0-9_-]{43}$/);
    expect(made).toMatchObject({
      name: "ERP sync",
      person_id: w.tech,
      scope: "write",
      hint: made.token.slice(5, 9),
      expires_at: w.s.clock.now() + 90 * DAY,
    });
    expect(Object.keys(made).sort()).toEqual(
      [
        "assistant_writes",
        "expires_at",
        "hint",
        "id",
        "name",
        "person_id",
        "scope",
        "token",
      ].sort(),
    );
    // the row: only the hash
    const row = w.s.runtime.db.get<{ token_hash: string; created_by: string }>(
      "SELECT token_hash, created_by FROM api_token WHERE node_id = $id",
      { id: made.id },
    );
    expect(row?.token_hash).toBe(apiTokenHash(made.token));
    expect(row?.created_by).toBe(w.admin.person_id);
    // the audit row names the token, not the secret
    const rows = audits(w, "api_token_created");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      who: w.admin.person_id,
      node: w.admin.node.node_id,
      detail: {
        token_id: made.id,
        person_id: w.tech,
        scope: "write",
        assistant_writes: false,
        expires_at: made.expires_at,
        hint: made.hint,
      },
    });
    expect(JSON.stringify(rows)).not.toContain(made.token);
  });

  it("assistant_writes (§123.12 (4)): off unless asked, only for «Read and write», in the answer, the list and the audit row", async () => {
    const w = await routesWorld();
    const base = { name: "Assistant", person_id: w.tech };
    // absent = off
    const plain = await post(w.admin, { ...base, scope: "write" });
    expect(plain.status).toBe(201);
    expect(plain.body.assistant_writes).toBe(false);
    // on, for a write token
    const on = await post(w.admin, { ...base, scope: "write", assistant_writes: true });
    expect(on.status).toBe(201);
    expect(on.body.assistant_writes).toBe(true);
    // off, said so
    const off = await post(w.admin, { ...base, scope: "write", assistant_writes: false });
    expect(off.body.assistant_writes).toBe(false);
    // a read token has nothing to switch: on is 400, off and absent are fine
    expect((await post(w.admin, { ...base, scope: "read", assistant_writes: true })).status).toBe(
      400,
    );
    expect(
      (await post(w.admin, { ...base, scope: "read", assistant_writes: false })).body
        .assistant_writes,
    ).toBe(false);
    expect((await post(w.admin, { ...base, scope: "read" })).body.assistant_writes).toBe(false);
    // not a boolean
    for (const bad of ["yes", 1, 0, null, {}, []]) {
      const r = await post(w.admin, { ...base, scope: "write", assistant_writes: bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body.error).toBe("invalid");
    }
    // the stored row
    const stored = w.s.runtime.db.get<{ assistant_writes: number }>(
      "SELECT assistant_writes FROM api_token WHERE node_id = $id",
      { id: on.body.id as string },
    );
    expect(stored?.assistant_writes).toBe(1);
    const storedOff = w.s.runtime.db.get<{ assistant_writes: number }>(
      "SELECT assistant_writes FROM api_token WHERE node_id = $id",
      { id: plain.body.id as string },
    );
    expect(storedOff?.assistant_writes).toBe(0);
    // the list carries it
    const list = (await (await w.admin.fetch("/api/admin/api-tokens")).json()) as {
      tokens: Array<{ id: string; assistant_writes: boolean }>;
    };
    expect(list.tokens.find((t) => t.id === on.body.id)?.assistant_writes).toBe(true);
    expect(list.tokens.find((t) => t.id === plain.body.id)?.assistant_writes).toBe(false);
    // the audit row of the creation records it
    const rows = audits(w, "api_token_created");
    const flagOf = (id: unknown) =>
      rows
        .map((r) => r.detail as { token_id: string; assistant_writes: boolean })
        .find((d) => d.token_id === id)?.assistant_writes;
    expect(flagOf(on.body.id)).toBe(true);
    expect(flagOf(plain.body.id)).toBe(false);
  });

  it("expires_days: absent is a year, null never, 30 and 90 as asked", async () => {
    const w = await routesWorld();
    const base = { name: "T", person_id: w.manager, scope: "read" };
    const year = (await post(w.admin, base)).body as unknown as Made;
    expect(year.expires_at).toBe(w.s.clock.now() + 365 * DAY);
    const never = (await post(w.admin, { ...base, expires_days: null })).body as unknown as Made;
    expect(never.expires_at).toBeNull();
    const thirty = (await post(w.admin, { ...base, expires_days: 30 })).body as unknown as Made;
    expect(thirty.expires_at).toBe(w.s.clock.now() + 30 * DAY);
  });

  it("decision 11a: a token for an admin at any site must expire — never is 400 invalid; the other choices and every other role are as before", async () => {
    const w = await routesWorld();
    // the first admin, and a technician who is an admin at a second plant
    const org = [...w.s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
    const siteB = ulid(w.s.clock.now());
    const both = await w.s.runtime.createPerson({
      name: "Dee Dual",
      role: "technician",
      site_id: w.site,
    });
    if ("ok" in both) throw new Error(both.error);
    const res = await w.s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: siteB,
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
      {
        entity: "membership",
        entity_id: ulid(w.s.clock.now() + 1),
        kind: "create",
        payload: {
          person_id: both.person_id,
          site_id: siteB,
          role: "admin",
          created_at: w.s.clock.now(),
          updated_at: w.s.clock.now(),
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    const before = w.s.runtime.db.all("SELECT node_id FROM api_token").length;
    for (const person of [w.admin.person_id, both.person_id]) {
      const never = await post(w.admin, {
        name: "T",
        person_id: person,
        scope: "read",
        expires_days: null,
      });
      expect([never.status, never.body]).toEqual([
        400,
        { error: "invalid", reason: "admin_token_must_expire" },
      ]);
      // a number of days, or none (a year), is taken
      const year = await post(w.admin, { name: "T", person_id: person, scope: "read" });
      expect(year.status).toBe(201);
      expect((year.body as unknown as Made).expires_at).toBe(w.s.clock.now() + 365 * DAY);
      const ninety = await post(w.admin, {
        name: "T",
        person_id: person,
        scope: "write",
        expires_days: 90,
      });
      expect((ninety.body as unknown as Made).expires_at).toBe(w.s.clock.now() + 90 * DAY);
    }
    expect(w.s.runtime.db.all("SELECT node_id FROM api_token").length).toBe(before + 4);
    // everybody below admin may still have a token that never ends
    for (const person of [w.manager, w.tech, w.operator]) {
      const never = await post(w.admin, {
        name: "T",
        person_id: person,
        scope: "read",
        expires_days: null,
      });
      expect([never.status, (never.body as unknown as Made).expires_at]).toEqual([201, null]);
    }
    // an unknown person is still 404, whatever the expiry
    expect(
      (await post(w.admin, { name: "T", person_id: ulid(5), scope: "read", expires_days: null }))
        .status,
    ).toBe(404);
  });

  it("refuses a bad body 400 invalid, an unknown person 404, a contractor or a person without a role 409", async () => {
    const w = await routesWorld();
    const good = { name: "T", person_id: w.manager, scope: "read" };
    for (const bad of [
      { ...good, name: "" },
      { ...good, name: "   " },
      { ...good, name: "x".repeat(81) },
      { ...good, name: 5 },
      { ...good, scope: "admin" },
      { ...good, scope: undefined },
      { ...good, person_id: 5 },
      { ...good, person_id: undefined },
      { ...good, expires_days: 31 },
      { ...good, expires_days: "30" },
      { ...good, expires_days: 0 },
    ]) {
      const r = await post(w.admin, bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body).toEqual({ error: "invalid" });
    }
    for (const raw of ["not json", "[]", "5", ""]) {
      const res = await w.admin.fetch("/api/admin/api-tokens", { method: "POST", body: raw });
      expect(res.status, raw).toBe(400);
    }
    // 80 characters is fine
    expect((await post(w.admin, { ...good, name: "x".repeat(80) })).status).toBe(201);
    // unknown and deleted person
    expect((await post(w.admin, { ...good, person_id: ulid(7) })).body).toEqual({
      error: "person_not_found",
    });
    // a contractor and a person without a membership
    const contractor = ulid(w.s.clock.now());
    const bare = ulid(w.s.clock.now() + 1);
    const at = w.s.clock.now();
    const made = await w.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: contractor,
        kind: "create",
        payload: {
          name: "Acme",
          kind: "contractor",
          contractor_site_id: w.site,
          created_at: at,
          updated_at: at,
        },
      },
      {
        entity: "person",
        entity_id: bare,
        kind: "create",
        payload: { name: "Bare", created_at: at, updated_at: at },
      },
    ]);
    expect(made.rejected).toEqual([]);
    for (const p of [contractor, bare]) {
      const r = await post(w.admin, { ...good, person_id: p });
      expect(r.status).toBe(409);
      expect(r.body).toEqual({ error: "person_not_eligible" });
    }
    await w.s.runtime.instanceOps([
      { entity: "person", entity_id: w.operator, kind: "delete", payload: { deleted_at: at } },
    ]);
    expect((await post(w.admin, { ...good, person_id: w.operator })).status).toBe(404);
    // nothing but the one good token was made, and only that one was audited
    expect(w.s.runtime.db.all("SELECT node_id FROM api_token")).toHaveLength(1);
    expect(audits(w, "api_token_created")).toHaveLength(1);
  });

  it("allows 50 active tokens; the 51st is 409 too_many_tokens", async () => {
    const w = await routesWorld();
    const body = { name: "T", person_id: w.manager, scope: "read", expires_days: 30 };
    for (let i = 0; i < API_TOKENS_MAX; i++) {
      expect((await post(w.admin, body)).status, String(i)).toBe(201);
    }
    const r = await post(w.admin, body);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: "too_many_tokens" });
  }, 60_000);

  it("lists newest first with the person's name and the state, and never a secret, a hash or a key", async () => {
    const w = await routesWorld();
    const a = (await post(w.admin, { name: "A", person_id: w.tech, scope: "read" }))
      .body as unknown as Made;
    w.s.clock.advance(1000);
    const b = (await post(w.admin, { name: "B", person_id: w.manager, scope: "write" }))
      .body as unknown as Made;
    w.s.clock.advance(1000);
    const c = (
      await post(w.admin, { name: "C", person_id: w.manager, scope: "read", expires_days: 30 })
    ).body as unknown as Made;
    expect(
      (await w.admin.fetch(`/api/admin/api-tokens/${a.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    // the admin's session slides for 30 days: it is used in between
    w.s.clock.advance(20 * DAY);
    await w.admin.fetch("/api/admin/api-tokens");
    w.s.clock.advance(11 * DAY);
    const res = await w.admin.fetch("/api/admin/api-tokens");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    const body = JSON.parse(text) as {
      tokens: Array<Record<string, unknown>>;
    };
    expect(body.tokens.map((t) => [t.name, t.state])).toEqual([
      ["C", "expired"],
      ["B", "active"],
      ["A", "revoked"],
    ]);
    expect(body.tokens[1]).toEqual({
      id: b.id,
      name: "B",
      person_id: w.manager,
      person_name: "Mia Manager",
      scope: "write",
      assistant_writes: false,
      hint: b.hint,
      created_by: w.admin.person_id,
      created_at: T0 + 1000 + 1000,
      expires_at: T0 + 1000 + 1000 + 365 * DAY,
      last_used_at: null,
      revoked_at: null,
      revoked_by: null,
      state: "active",
    });
    expect(body.tokens[2]).toMatchObject({ revoked_by: w.admin.person_id });
    expect(c.hint).toBeDefined();
    for (const t of [a, b, c]) expect(text).not.toContain(t.token);
    expect(text).not.toContain("token_hash");
    expect(text).not.toContain("private_key");
    const row = w.s.runtime.apiTokens.rowOf(a.id);
    expect(text).not.toContain(row?.token_hash ?? "x");
    expect(text).not.toContain(row?.private_key ?? "x");
    // a person who lost the last role shows «person_inactive»
    const membership = [...w.s.runtime.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === w.manager,
    );
    await w.s.runtime.instanceOps([
      {
        entity: "membership",
        entity_id: membership?.entity_id ?? "",
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    const after = (await (await w.admin.fetch("/api/admin/api-tokens")).json()) as {
      tokens: Array<{ name: string; state: string }>;
    };
    expect(after.tokens.map((t) => [t.name, t.state])).toEqual([
      ["C", "expired"],
      ["B", "person_inactive"],
      ["A", "revoked"],
    ]);
  });

  it("revokes at once: 204, one audit row, the hook refuses; a second revoke is 204 without a row; unknown is 404", async () => {
    const w = await routesWorld();
    const made = (await post(w.admin, { name: "T", person_id: w.manager, scope: "write" }))
      .body as unknown as Made;
    const ok = await w.s.runtime.tokenOps(made.id, [location(w)]);
    expect(ok.rejected).toEqual([]);
    w.s.clock.advance(5);
    const del = await w.admin.fetch(`/api/admin/api-tokens/${made.id}`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe("");
    const rows = audits(w, "api_token_revoked");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      who: w.admin.person_id,
      node: w.admin.node.node_id,
      detail: { token_id: made.id, person_id: w.manager },
    });
    const late = await w.s.runtime.tokenOps(made.id, [location(w, "Late")]);
    expect(late.rejected.map((r) => r.reason)).toEqual(["node_revoked"]);
    w.s.clock.advance(5);
    expect(
      (await w.admin.fetch(`/api/admin/api-tokens/${made.id}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(audits(w, "api_token_revoked")).toHaveLength(1);
    // the first revoke's time stands
    expect(
      w.s.runtime.db.get<{ revoked_at: number }>(
        "SELECT revoked_at FROM api_token WHERE node_id = $id",
        { id: made.id },
      )?.revoked_at,
    ).toBe(T0 + 1000 + 5);
    // unknown, and a node that is not a token
    for (const id of [ulid(9), w.admin.node.node_id, "nope"]) {
      const res = await w.admin.fetch(`/api/admin/api-tokens/${id}`, { method: "DELETE" });
      expect(res.status, id).toBe(404);
      expect(await res.json()).toEqual({ error: "token_not_found" });
    }
    expect(audits(w, "api_token_revoked")).toHaveLength(1);
  });

  it("admins only: every other role is 403 on each route, no session is 401; a token's secret is no session", async () => {
    const w = await routesWorld();
    const made = (await post(w.admin, { name: "T", person_id: w.manager, scope: "write" }))
      .body as unknown as Made;
    const calls: Array<[string, string, unknown?]> = [
      ["GET", "/api/admin/api-tokens"],
      ["POST", "/api/admin/api-tokens", { name: "X", person_id: w.tech, scope: "read" }],
      ["DELETE", `/api/admin/api-tokens/${made.id}`],
    ];
    for (const c of [w.managerC, w.techC, w.operatorC]) {
      for (const [method, path, body] of calls) {
        const res = await c.fetch(path, {
          method,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect(res.status, `${c.role} ${method} ${path}`).toBe(403);
      }
    }
    for (const [method, path, body] of calls) {
      for (const authorization of [undefined, "Bearer nope", `Bearer ${made.token}`]) {
        const res = await w.s.app.request(path, {
          method,
          headers: {
            "Content-Type": "application/json",
            ...(authorization ? { Authorization: authorization } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect(res.status, `${method} ${path} ${authorization}`).toBe(401);
      }
    }
    // nothing changed: one token, still active, one audit row
    expect(w.s.runtime.db.all("SELECT node_id FROM api_token")).toHaveLength(1);
    expect(audits(w, "api_token_revoked")).toEqual([]);
    expect(w.s.runtime.apiTokens.state(w.s.runtime.apiTokens.rowOf(made.id) as ApiTokenRow)).toBe(
      "active",
    );
  });

  it("the admin routes answer 503 while a restore swaps the database", async () => {
    const w = await routesWorld();
    w.s.runtime.restoring = true;
    try {
      for (const [method, path] of [
        ["GET", "/api/admin/api-tokens"],
        ["POST", "/api/admin/api-tokens"],
        ["DELETE", `/api/admin/api-tokens/${ulid(3)}`],
      ] as const) {
        const res = await w.admin.fetch(path, {
          method,
          body: method === "POST" ? "{}" : undefined,
        });
        expect(res.status, `${method} ${path}`).toBe(503);
        expect(await res.json()).toEqual({ error: "restoring" });
      }
    } finally {
      w.s.runtime.restoring = false;
    }
  });
});

// ----- the secret never leaves its response (contracts §115.12) --------------------------------

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

/**
 * Every byte the server keeps after a token was made and used: the database and its write-ahead
 * log, the audit file, a snapshot, the journal, `everything.json`, the captured log. None holds a
 * secret.
 */
async function expectNoSecret(w: RoutesWorld, secrets: string[], admin: TestClient): Promise<void> {
  w.s.runtime.snapshot();
  w.s.runtime.journal.exportNow();
  const files = filesUnder(w.s.dir);
  expect(files.some((f) => f.endsWith("lkup.db"))).toBe(true);
  expect(files.some((f) => f.endsWith("audit.db"))).toBe(true);
  for (const f of files) {
    const bytes = readFileSync(f);
    for (const secret of secrets) {
      expect(bytes.includes(Buffer.from(secret)), `${f} holds a secret`).toBe(false);
    }
  }
  const everything = await admin.fetch("/api/export/everything.json");
  expect(everything.status).toBe(200);
  const texts = [
    await everything.text(),
    w.s.logs.join("\n"),
    JSON.stringify(w.s.runtime.listAudit(1000)),
    JSON.stringify(w.s.runtime.listNodes()),
    JSON.stringify(w.s.runtime.listPeople()),
  ];
  for (const path of [
    "/api/admin/api-tokens",
    "/api/admin/audit?limit=1000",
    "/api/admin/nodes",
    "/api/admin/people",
    "/api/admin/sessions",
    "/api/admin/server",
  ]) {
    const res = await admin.fetch(path);
    texts.push(await res.text());
  }
  const row = w.s.runtime.db.all<{ private_key: string; token_hash: string }>(
    "SELECT private_key, token_hash FROM api_token",
  );
  for (const t of texts) {
    for (const secret of secrets) expect(t).not.toContain(secret);
    for (const r of row) {
      expect(t).not.toContain(r.private_key);
      expect(t).not.toContain(r.token_hash);
    }
  }
}

describe("the secret scan (contracts §115.12 (1))", () => {
  it("after a token is made, listed, used (accepted, refused, a forced 500) and revoked, no secret is in any file, log or answer", async () => {
    const w = await routesWorld();
    const made = (await post(w.admin, { name: "T", person_id: w.manager, scope: "write" }))
      .body as unknown as Made;
    const read = (await post(w.admin, { name: "R", person_id: w.tech, scope: "read" }))
      .body as unknown as Made;
    const dead = (await post(w.admin, { name: "D", person_id: w.operator, scope: "read" }))
      .body as unknown as Made;
    const unknown = `lkup_${"Z".repeat(43)}`;
    await w.admin.fetch("/api/admin/api-tokens");
    expect((await w.s.runtime.tokenOps(made.id, [location(w)])).rejected).toEqual([]);
    expect((await w.s.runtime.tokenOps(read.id, [location(w)])).rejected).toHaveLength(1);
    // used through the API: accepted reads and writes-that-are-refused, a revoked and an unknown token
    expect((await api(w.s, made.token, "me")).status).toBe(200);
    expect((await api(w.s, made.token, "people")).status).toBe(200);
    expect((await api(w.s, read.token, "work-orders")).status).toBe(200);
    expect((await api(w.s, read.token, "work-orders", { method: "POST", body: {} })).status).toBe(
      403,
    );
    await w.admin.fetch(`/api/admin/api-tokens/${dead.id}`, { method: "DELETE" });
    expect((await api(w.s, dead.token, "me")).status).toBe(401);
    expect((await api(w.s, unknown, "me")).status).toBe(401);
    expect((await api(w.s, null, `/api/v1/me?token=${made.token}`)).status).toBe(401);
    // a forced 500: the reader throws an error whose message echoes the secret; neither the
    // answer nor the console holds it (method and path only)
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    const reader = vi.spyOn(w.s.runtime, "canReadState").mockImplementation(() => {
      throw new Error(`parse failed near ${made.token}`);
    });
    let forced: ApiAnswer;
    try {
      forced = await api(w.s, made.token, "people");
    } finally {
      reader.mockRestore();
      spy.mockRestore();
    }
    expect(forced.status).toBe(500);
    expect(forced.body.error).toBe("internal_error");
    expect(JSON.stringify(forced.body)).not.toContain(made.token);
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain(made.token);
      expect(line).toContain("/api/v1/people");
    }
    expect(logged.join("\n")).not.toContain("?");
    // writes: accepted (with a key), refused by the schema, by the matrix and by the scope, and a
    // forced 500 in the middle of a write whose error message echoes the secret
    const keyed = { "Idempotency-Key": "scan-1" };
    const accepted = await api(w.s, made.token, "locations", {
      method: "POST",
      body: { site_id: w.site, name: "Scan hall" },
      headers: keyed,
    });
    expect(accepted.status).toBe(201);
    const replayed = await api(w.s, made.token, "locations", {
      method: "POST",
      body: { site_id: w.site, name: "Scan hall" },
      headers: keyed,
    });
    expect(replayed.headers.get("idempotent-replayed")).toBe("true");
    expect(
      (await api(w.s, made.token, "locations", { method: "POST", body: { name: made.token } }))
        .status,
    ).toBe(400);
    expect(
      (
        await api(w.s, made.token, `locations/${(accepted.body.data as { id: string }).id}`, {
          method: "PATCH",
          body: { name: "Scan hall 2", bogus: made.token },
        })
      ).status,
    ).toBe(400);
    expect(
      (await api(w.s, read.token, "locations", { method: "POST", body: { name: "x" } })).status,
    ).toBe(403);
    const writeLogged: string[] = [];
    const writeSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      writeLogged.push(args.map(String).join(" "));
    });
    const signing = vi.spyOn(w.s.runtime, "tokenOps").mockImplementation(async () => {
      throw new Error(`could not sign for ${made.token} (${made.token.slice(0, 12)})`);
    });
    let forcedWrite: ApiAnswer;
    try {
      forcedWrite = await api(w.s, made.token, "locations", {
        method: "POST",
        body: { site_id: w.site, name: "Doomed hall" },
        headers: { "Idempotency-Key": "scan-2" },
      });
    } finally {
      signing.mockRestore();
      writeSpy.mockRestore();
    }
    expect(forcedWrite.status).toBe(500);
    expect(forcedWrite.body.error).toBe("internal_error");
    expect(JSON.stringify(forcedWrite.body)).not.toContain(made.token);
    expect(writeLogged.length).toBeGreaterThan(0);
    for (const line of writeLogged) {
      expect(line).not.toContain(made.token);
      expect(line).not.toContain(made.token.slice(0, 12));
      expect(line).toContain("POST /api/v1/locations");
    }
    await w.admin.fetch(`/api/admin/api-tokens/${read.id}`, { method: "DELETE" });
    await expectNoSecret(w, [made.token, read.token, dead.token, unknown], w.admin);
    // the refusals are in the audit by reason, without the secret (the `?token=` call sent no
    // header: a missing one is not audited)
    const refused = audits(w, "api_token_refused");
    expect(refused.map((r) => r.detail?.reason).sort()).toEqual(["revoked", "unknown"]);
  });
});

// ----- a token is no session, a session is no token (contracts §115.12 (4)) --------------------

/** The `ADMIN_ENDPOINTS` of p8 (`e2e/tests/pilot/p8-operator-isolation.spec.ts`), read as text. */
function adminEndpoints(): Array<[string, string]> {
  const source = readFileSync(
    join(__dirname, "../../../../e2e/tests/pilot/p8-operator-isolation.spec.ts"),
    "utf8",
  );
  const block = /const ADMIN_ENDPOINTS = \[([\s\S]*?)\n\] as const;/.exec(source)?.[1] ?? "";
  const x = /const X = "([0-9A-Z]{26})";/.exec(source)?.[1] ?? "";
  const out: Array<[string, string]> = [];
  for (const m of block.matchAll(/\["([A-Z]+)", [`"]([^`"]+)[`"]\]/g)) {
    out.push([m[1] ?? "", (m[2] ?? "").replace(/\$\{X\}/g, x)]);
  }
  return out;
}

describe("separation of tokens and sessions (contracts §115.12 (4))", () => {
  it("a token's secret is 401 on every admin endpoint of p8 and on sync, blobs and export", async () => {
    const w = await routesWorld();
    const made = (await post(w.admin, { name: "T", person_id: w.manager, scope: "write" }))
      .body as unknown as Made;
    const endpoints = adminEndpoints();
    expect(endpoints.length).toBeGreaterThan(60);
    expect(endpoints).toContainEqual(["POST", "/api/admin/api-tokens"]);
    expect(endpoints).toContainEqual([
      "DELETE",
      `/api/admin/api-tokens/${"01K00000000000000000000000"}`,
    ]);
    const all: Array<[string, string]> = [
      ...endpoints,
      ["GET", "/sync/bootstrap"],
      ["GET", "/sync/pull?since=0&cursor=0"],
      ["POST", "/sync/push"],
      ["GET", "/api/export/everything.json"],
      ["GET", "/api/session"],
      ["GET", `/blobs/${"a".repeat(64)}`],
    ];
    for (const [method, path] of all) {
      const res = await w.s.app.request(path, {
        method,
        headers: { Authorization: `Bearer ${made.token}`, "Content-Type": "application/json" },
        body: method === "GET" || method === "HEAD" ? undefined : "{}",
      });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    // and the token was neither used up nor harmed by any of it
    expect(w.s.runtime.apiTokens.state(w.s.runtime.apiTokens.rowOf(made.id) as ApiTokenRow)).toBe(
      "active",
    );
    expect(audits(w, "api_token_revoked")).toEqual([]);
  }, 60_000);
});

// ----- the system actor is no person (review 04.10, finding 1; contracts §115.3) ----------------

describe("nobody acts as the system actor through a person id (contracts §115.3)", () => {
  /** What a database made before the engine refused the id may hold: a person row 000… (SQL and state). */
  function plantSystemPerson(s: TestServer): void {
    const now = s.clock.now();
    s.runtime.db.run(
      "INSERT INTO person (id, name, created_at, updated_at) VALUES ($id, 'Shadow', $now, $now)",
      { id: SYSTEM_ACTOR_ID, now },
    );
    s.runtime.authority.store.put({
      cls: "editable",
      entity: "person",
      entity_id: SYSTEM_ACTOR_ID,
      fields: { name: "Shadow", created_at: now, updated_at: now },
      _clocks: {},
    });
  }

  it("a device cannot make the reserved person: the push is refused, and no invite or token follows", async () => {
    // the paired device signs with the real clock, so the world starts on the real clock too: a
    // server pinned at T0 would refuse the push as `hlc_drift` once the real day is past T0 + 1 h,
    // and a session made at T0 is gone after its sliding 30 days (SESSION_TTL_MS)
    const w = await routesWorld(Date.now());
    await w.admin.node.localWrite({
      entity: "person",
      entity_id: SYSTEM_ACTOR_ID,
      kind: "create",
      payload: { name: "Shadow" },
    });
    const out = await w.admin.sync();
    expect(out.push?.rejected.map((r) => r.reason)).toEqual(["entity_id_reserved"]);
    expect(w.s.runtime.authority.store.get("person", SYSTEM_ACTOR_ID)).toBeUndefined();
    // the invite and the token for it are refused the same way as for any unknown person
    const invite = await w.admin.fetch("/api/admin/invites", {
      method: "POST",
      body: JSON.stringify({ person_id: SYSTEM_ACTOR_ID }),
    });
    expect(invite.status).toBe(404);
    expect(await invite.json()).toEqual({ error: "person_not_found" });
    const token = await post(w.admin, {
      name: "shadow",
      person_id: SYSTEM_ACTOR_ID,
      scope: "write",
    });
    expect(token.status).toBe(409);
    expect(token.body).toEqual({ error: "person_not_eligible" });
    expect(w.s.runtime.db.all("SELECT node_id FROM api_token")).toEqual([]);
    expect(
      w.s.runtime.db.all("SELECT code_hash FROM invite WHERE person_id = $id", {
        id: SYSTEM_ACTOR_ID,
      }),
    ).toEqual([]);
  });

  it("a person row 000… that an older database holds is refused by every route that binds a person", async () => {
    const w = await routesWorld();
    plantSystemPerson(w.s);
    // the token
    const made = await post(w.admin, {
      name: "shadow",
      person_id: SYSTEM_ACTOR_ID,
      scope: "write",
    });
    expect([made.status, made.body]).toEqual([409, { error: "person_not_eligible" }]);
    expect(
      await w.s.runtime.apiTokens.create({
        name: "x",
        personId: SYSTEM_ACTOR_ID,
        scope: "write",
        days: 30,
        by: w.manager,
      }),
    ).toMatchObject({ ok: false, status: 409, error: "person_not_eligible" });
    // the person is neither live nor has a role; the runtime refuses to invite or to open a session
    expect(w.s.runtime.livePerson(SYSTEM_ACTOR_ID)).toBe(false);
    expect(w.s.runtime.roleOf(SYSTEM_ACTOR_ID)).toBeNull();
    await expect(w.s.runtime.createInvite(SYSTEM_ACTOR_ID, 60_000)).rejects.toThrow();
    const node = await w.s.runtime.validateNode({
      node_id: ulid(w.s.clock.now()),
      public_key: (await generateKeyPair()).publicKeyB64,
      kind: "phone",
      label: null,
    });
    expect(node).not.toBeNull();
    if (node) {
      expect(await w.s.runtime.openSession(node, undefined, SYSTEM_ACTOR_ID)).toMatchObject({
        ok: false,
        error: "actor_unknown",
      });
    }
    // the admin routes
    const call = (method: string, path: string, body?: unknown) =>
      w.admin.fetch(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    const id = SYSTEM_ACTOR_ID;
    const invite = await call("POST", "/api/admin/invites", { person_id: id });
    expect([invite.status, await invite.json()]).toEqual([404, { error: "person_not_found" }]);
    const password = await call("POST", `/api/admin/people/${id}/password`, {
      new_password: "correct horse battery staple",
    });
    expect(password.status).toBe(404);
    const pin = await call("POST", `/api/admin/people/${id}/pin`, { pin: "482915" });
    expect(pin.status).toBe(404);
    expect((await call("DELETE", `/api/admin/people/${id}/password`)).status).toBe(404);
    expect((await call("DELETE", `/api/admin/people/${id}/pin`)).status).toBe(404);
    // a pending device cannot be approved as the system actor
    const dev = await generateKeyPair();
    const ask = await w.s.app.request("/api/pair/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        node: {
          node_id: ulid(w.s.clock.now()),
          public_key: dev.publicKeyB64,
          kind: "phone",
          label: "Pixel",
        },
        name: "Shadow",
      }),
    });
    expect(ask.status).toBe(202);
    const ticket = (await ask.json()) as { request_id: string };
    const approve = await call("POST", `/api/admin/pair-requests/${ticket.request_id}/approve`, {
      person_id: id,
    });
    expect([approve.status, await approve.json()]).toEqual([404, { error: "person_not_found" }]);
    // nothing was bound to it
    expect(w.s.runtime.db.all("SELECT 1 FROM invite WHERE person_id = $id", { id })).toEqual([]);
    expect(w.s.runtime.db.all("SELECT 1 FROM session WHERE person_id = $id", { id })).toEqual([]);
    expect(w.s.runtime.db.all("SELECT 1 FROM person_secret WHERE person_id = $id", { id })).toEqual(
      [],
    );
  });

  it("a token an older build made for 000… stops: /me is 401, a write is refused, nothing is exempt from e-records", async () => {
    const w = await routesWorld();
    // an ordinary token, then its row moved to the reserved person (what the defect produced)
    const own = (await post(w.admin, { name: "mia", person_id: w.manager, scope: "write" }))
      .body as unknown as Made;
    const shadow = (await post(w.admin, { name: "tom", person_id: w.tech, scope: "write" }))
      .body as unknown as Made;
    plantSystemPerson(w.s);
    w.s.runtime.db.run("UPDATE api_token SET person_id = $p WHERE node_id = $id", {
      p: SYSTEM_ACTOR_ID,
      id: shadow.id,
    });
    w.s.runtime.db.run("UPDATE node SET person_id = $p WHERE id = $id", {
      p: SYSTEM_ACTOR_ID,
      id: shadow.id,
    });
    // electronic records on, and a finished work order
    const org = [...w.s.runtime.authority.store.scan("org")][0];
    await seed(w.s, [
      rec(
        "org",
        { settings: { ...((org?.fields.settings as object) ?? {}), electronic_records: true } },
        w.s.clock.now(),
        "update",
        org?.entity_id,
      ),
    ]);
    const wo = rec("work_order", { site_id: w.site, title: "Done one" }, w.s.clock.now());
    await seed(w.s, [wo]);
    await seed(w.s, [
      rec("work_order", { status: "in_progress" }, w.s.clock.now(), "update", wo.entity_id),
    ]);
    await seed(w.s, [
      rec(
        "work_order",
        { status: "done", closed_at: w.s.clock.now() },
        w.s.clock.now(),
        "update",
        wo.entity_id,
      ),
    ]);
    // the honest token: a change of a finished record needs a reason
    const honest = await api(w.s, own.token, `work-orders/${wo.entity_id}`, {
      method: "PATCH",
      body: { title: "edited by the manager's token" },
    });
    expect([honest.status, (honest.body as { error?: string }).error]).toEqual([409, "rejected"]);
    // the shadow token is nobody
    const me = await api(w.s, shadow.token, "me");
    expect(me.status).toBe(401);
    const patch = await api(w.s, shadow.token, `work-orders/${wo.entity_id}`, {
      method: "PATCH",
      body: { title: "edited by the shadow token" },
    });
    expect(patch.status).toBe(401);
    expect(w.s.runtime.authority.store.get("work_order", wo.entity_id)?.fields.title).toBe(
      "Done one",
    );
    // the authority's hook refuses the node for the system actor, whoever asks
    const row = w.s.runtime.apiTokens.rowOf(shadow.id) as ApiTokenRow;
    expect(w.s.runtime.apiTokens.state(row)).toBe("person_inactive");
    expect(w.s.runtime.apiTokens.actorFor(shadow.id, SYSTEM_ACTOR_ID)).toBe(API_TOKEN_INACTIVE);
    const res = await w.s.runtime.tokenOps(shadow.id, [location(w, "By the shadow")]);
    expect(res.rejected.map((r) => r.reason)).toEqual([API_TOKEN_INACTIVE]);
  });

  it("the hook refuses a token whose actor would be the system actor even when the person looks live", async () => {
    // `actorFor` is the last line: it must not hand out the system actor whatever the facts say
    const w = await world();
    const { row } = await makeToken(w, w.manager);
    plantSystemPerson(w.s);
    w.s.runtime.db.run("UPDATE api_token SET person_id = $p WHERE node_id = $id", {
      p: SYSTEM_ACTOR_ID,
      id: row.node_id,
    });
    const answer = w.s.runtime.apiTokens.actorFor(row.node_id, SYSTEM_ACTOR_ID);
    expect(typeof answer === "string" ? answer : answer?.actor_id).toBe(API_TOKEN_INACTIVE);
  });
});
