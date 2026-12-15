// A person without a site and the removal of a person on the server (contracts §127): V1–V7 and V10
// (sessions, PIN sessions, API tokens and invites end with the person, the gate, the audit row,
// replay and recovery, a person who only lost their last membership) and V8 and V9 (the membership
// that comes back at the same site, self-removal).

import { Authority, ClientNode, generateKeyPair, HybridClock, sha256Hex, ulid } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { generateSessionToken, insertSession, sessionTokenHash } from "./auth.ts";
import { isLivePerson, mayBeTold } from "./notify-rules.ts";
import { serverPolicies } from "./policies.ts";
import { person, pinSignIn, type StationWorld } from "./station-testkit.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  nodeProofFor,
  pairClient,
  type TestClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

const servers: TestServer[] = [];
const failures: unknown[] = [];
async function server(): Promise<TestServer> {
  const s = await createTestServer({
    onPersistFailure: (err) => {
      failures.push(err);
      throw err;
    },
  });
  servers.push(s);
  return s;
}
afterEach(() => {
  failures.length = 0;
  for (const s of servers.splice(0)) s.destroy();
});

/** The ids of a person's live memberships, from state. */
function liveMemberships(s: TestServer, personId: string): string[] {
  return [...s.runtime.authority.store.scan("membership")]
    .filter((m) => m.cls === "editable" && m.fields.person_id === personId && !m.fields.deleted_at)
    .map((m) => m.entity_id);
}

/** The admin's page writes: the ops of "Remove from site" / "Add to site", pushed and pulled. */
async function pushOps(
  admin: TestClient,
  ...ops: Parameters<TestClient["node"]["localWrite"]>[0][]
) {
  for (const op of ops) await admin.node.localWrite(op);
  const out = await admin.sync();
  return out.push;
}

describe("V8: a membership comes back at the same site (contracts §127.6)", () => {
  it("Remove from site, then Add to site there is accepted and the server keeps running; the person reads again", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const tom = await inviteFor(admin, "Tom", "technician");
    const tomPhone = await pairClient(s, tom.code);
    await tomPhone.sync();
    const wo = await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(site, s.clock.now()),
    });
    await admin.sync();
    await tomPhone.sync();
    expect(tomPhone.node.get("work_order", wo.entity_id)).toBeDefined();

    const [membershipId] = liveMemberships(s, tom.person_id);
    expect(membershipId).toBeDefined();
    // "Remove from site" (the page writes the delete) …
    const removed = await pushOps(admin, {
      entity: "membership",
      entity_id: membershipId as string,
      kind: "delete",
      payload: {},
    });
    expect(removed?.rejected).toEqual([]);
    await tomPhone.sync();
    expect(tomPhone.node.get("work_order", wo.entity_id)).toBeUndefined();

    // … then "Add to site" at the same site: a NEW row with the deleted row's pair. It used to throw
    // `UNIQUE constraint failed: membership.person_id, membership.site_id` out of `upsertState` and
    // stop the server through `onPersistFailure`; the admin's device sent it again after every restart.
    const added = await pushOps(admin, {
      entity: "membership",
      kind: "create",
      payload: { person_id: tom.person_id, site_id: site, role: "technician" },
    });
    expect(failures).toEqual([]);
    expect(added?.rejected).toEqual([]);
    expect(added?.accepted).toHaveLength(1);
    expect(liveMemberships(s, tom.person_id)).toHaveLength(1);
    expect(
      s.runtime.db.all(
        "SELECT id, deleted_at IS NULL AS live FROM membership WHERE person_id = $p AND site_id = $s ORDER BY live",
        { p: tom.person_id, s: site },
      ),
    ).toHaveLength(2);

    // the person reads the plant again, on the same device
    await tomPhone.sync();
    expect(tomPhone.node.get("work_order", wo.entity_id)).toBeDefined();
    expect(s.runtime.roleOf(tom.person_id)).toBe("technician");

    // a restart replays the log: the projection holds both rows, nothing fails
    const again = await s.reopen();
    servers.push(again);
    expect(liveMemberships(again, tom.person_id)).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it("a second live membership of the pair is refused with the invariant's reason, not by the database", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const tom = await inviteFor(admin, "Tom", "technician");
    const out = await pushOps(admin, {
      entity: "membership",
      kind: "create",
      payload: { person_id: tom.person_id, site_id: site, role: "manager" },
    });
    expect(failures).toEqual([]);
    expect(out?.accepted).toEqual([]);
    expect(out?.rejected.map((r) => r.reason)).toEqual([
      "membership_exists: this person is already on that site",
    ]);
    expect(liveMemberships(s, tom.person_id)).toHaveLength(1);
  });
});

describe("V9: nobody removes themselves (contracts §127.8)", () => {
  it("an administrator's own person delete is refused; another administrator's is accepted", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const second = await inviteFor(admin, "Second", "admin");
    const secondPhone = await pairClient(s, second.code);
    await secondPhone.sync();

    // by a hand-made op (the web hides the button): refused with the section's reason
    const mine = await pushOps(admin, {
      entity: "person",
      entity_id: admin.person_id,
      kind: "delete",
      payload: {},
    });
    expect(mine?.accepted).toEqual([]);
    expect(mine?.rejected.map((r) => r.reason)).toEqual([
      "self_remove: you cannot remove yourself; another administrator can",
    ]);
    expect(s.runtime.livePerson(admin.person_id)).toBe(true);

    // another administrator removes the first one (their memberships first, as the page writes them)
    const theirs = liveMemberships(s, admin.person_id);
    const out = await pushOps(
      secondPhone,
      ...theirs.map((id) => ({
        entity: "membership",
        entity_id: id,
        kind: "delete" as const,
        payload: {},
      })),
      { entity: "person", entity_id: admin.person_id, kind: "delete", payload: {} },
    );
    expect(out?.rejected).toEqual([]);
    expect(s.runtime.livePerson(admin.person_id)).toBe(false);
  });
});

// ----- V1–V7, V10: the rule `PersonRemoval` and the gate (contracts §127.4) -----

interface Removal {
  w: StationWorld;
  /** Ann's: a phone, a browser, a PIN session on the tablet, an API token, an unused invite. */
  ann: {
    phone: TestClient;
    browser: TestClient;
    pin: string;
    token: { node_id: string; secret: string };
    invite: string;
  };
  /** Bob, untouched by any of it: a phone, a token, an invite. */
  bob: { phone: TestClient; token: { node_id: string }; invite: string };
}

async function inviteCode(s: TestServer, personId: string): Promise<string> {
  return (await s.runtime.createInvite(personId, 3_600_000)).code;
}

async function removalWorld(): Promise<Removal> {
  // A real-time clock: the admin's `ClientNode` stamps ops with the system clock, and the authority
  // refuses a stamp far from its own (`hlc_drift`).
  const s = await server();
  const admin = await pairClient(s, FIRST_INVITE, "browser", "Office PC");
  const site = mainSiteId(s);
  const ann = await person(admin, "Ann", "technician", site, "1234");
  const bob = await person(admin, "Bob", "operator", site, "5678");
  const tablet = await inviteFor(admin, "Tablet", "technician", site);
  const tab = await pairClient(s, tablet.code, "browser", "Line 1 tablet");
  const made = await admin.fetch(`/api/admin/nodes/${tab.node.node_id}/station`, {
    method: "POST",
    body: JSON.stringify({ site_id: site }),
  });
  expect(made.status).toBe(200);
  const w = {
    s,
    admin,
    site,
    other: "",
    tab,
    ann,
    bob,
    eve: "",
    mia: "",
    hlc: new HybridClock(tab.node.node_id, s.clock),
  } satisfies StationWorld;
  const apiToken = async (personId: string) => {
    const res = await s.runtime.apiTokens.create({
      name: "ERP",
      personId,
      scope: "write",
      days: 365,
      by: admin.person_id,
    });
    if (!res.ok) throw new Error(`token: ${res.error}`);
    return { node_id: res.row.node_id, secret: res.secret };
  };
  const phone = await pairClient(s, await inviteCode(s, w.ann), "phone", "Ann's phone");
  const browser = await pairClient(s, await inviteCode(s, w.ann), "browser", "Ann's PC");
  const pin = await pinSignIn(w, w.ann, "1234");
  expect(pin.status).toBe(200);
  const bobPhone = await pairClient(s, await inviteCode(s, w.bob), "phone", "Bob's phone");
  s.clock.advance(1000);
  return {
    w,
    ann: {
      phone,
      browser,
      pin: pin.body.token as string,
      token: await apiToken(w.ann),
      invite: await inviteCode(s, w.ann),
    },
    bob: { phone: bobPhone, token: await apiToken(w.bob), invite: await inviteCode(s, w.bob) },
  };
}

/** The page's ops (Settings → People → Remove person): a membership delete per live one, then the person. */
async function removePerson(r: Removal, personId: string, opts: { onlyPerson?: boolean } = {}) {
  const { s, admin } = r.w;
  if (!opts.onlyPerson) {
    for (const id of liveMemberships(s, personId)) {
      await admin.node.localWrite({
        entity: "membership",
        entity_id: id,
        kind: "delete",
        payload: {},
      });
    }
  }
  await admin.node.localWrite({
    entity: "person",
    entity_id: personId,
    kind: "delete",
    payload: {},
  });
  const out = await admin.sync();
  expect(out.push?.rejected).toEqual([]);
  s.clock.advance(1000);
}

const REMOVED = { error: "unauthorized", reason: "person_removed" };

async function call(
  s: TestServer,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await s.app.request(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { text };
  }
  return { status: res.status, body };
}

const removedAudit = (s: TestServer) =>
  s.runtime.listAudit(1000).filter((e) => e.what === "person_removed");

/** Every way a removed person's session can ask: all of them are 401 `person_removed`. */
async function expectRefused(s: TestServer, token: string, what: string) {
  const sha = "a".repeat(64);
  const routes: Array<[string, string, RequestInit]> = [
    ["pull", "/sync/pull?since=0&cursor=0", {}],
    ["push", "/sync/push", { method: "POST", body: JSON.stringify({ ops: [] }) }],
    ["bootstrap", "/sync/bootstrap", {}],
    ["session", "/api/session", {}],
    ["blob", `/blobs/${sha}`, {}],
    ["admin", "/api/admin/people", {}],
  ];
  for (const [name, path, init] of routes) {
    const got = await call(s, token, path, init);
    expect(got, `${what}: ${name}`).toEqual({ status: 401, body: REMOVED });
  }
  // sockets and event streams carry the token in the query string
  const sse = await s.app.request(`/sync/sse?token=${token}`);
  expect(sse.status, `${what}: sse`).toBe(401);
  expect(await sse.json(), `${what}: sse`).toEqual(REMOVED);
}

describe("V1: the page's ops end everything the person held (contracts §127.4)", () => {
  it("sessions, the PIN session, the API token and the unused invite end; another person's stay; nodes are neither revoked nor forgotten; one audit row", async () => {
    const r = await removalWorld();
    const { s, admin } = r.w;
    const nodesBefore = s.runtime.db.all<{ id: string; revoked_at: number | null }>(
      "SELECT id, revoked_at FROM node WHERE person_id = $p AND kind IN ('phone', 'browser') ORDER BY id",
      { p: r.w.ann },
    );
    // the phone, the browser, and the tablet the PIN sign-in bound to her
    expect(nodesBefore).toHaveLength(3);

    await removePerson(r, r.w.ann);

    // every session of Ann's is over (rows revoked), the PIN session too
    const sessions = s.runtime.db.all<{ revoked_at: number | null; station_id: string | null }>(
      "SELECT revoked_at, station_id FROM session WHERE person_id = $p",
      { p: r.w.ann },
    );
    expect(sessions).toHaveLength(3);
    expect(sessions.every((x) => x.revoked_at !== null)).toBe(true);
    expect(sessions.filter((x) => x.station_id !== null)).toHaveLength(1);
    // the station stays a station; Ann's node rows are neither revoked nor forgotten
    expect(
      s.runtime.db.get<{ site_id: string }>("SELECT site_id FROM station WHERE node_id = $id", {
        id: r.w.tab.node.node_id,
      })?.site_id,
    ).toBe(r.w.site);
    const nodes = s.runtime.db.all<{
      id: string;
      revoked_at: number | null;
      forgotten_at: number | null;
    }>(
      "SELECT id, revoked_at, forgotten_at FROM node WHERE person_id = $p AND kind IN ('phone', 'browser') ORDER BY id",
      { p: r.w.ann },
    );
    expect(nodes.map((n) => n.id)).toEqual(nodesBefore.map((n) => n.id));
    expect(nodes.every((n) => n.revoked_at === null && n.forgotten_at === null)).toBe(true);
    expect(s.runtime.authority.getNode(r.ann.phone.node.node_id)?.revoked).toBe(false);
    // the API token: revoked for good, by the administrator, node revoked too
    const token = s.runtime.db.get<{ revoked_at: number | null; revoked_by: string | null }>(
      "SELECT revoked_at, revoked_by FROM api_token WHERE node_id = $id",
      { id: r.ann.token.node_id },
    );
    expect(token?.revoked_at).not.toBeNull();
    expect(token?.revoked_by).toBe(admin.person_id);
    expect(
      s.runtime.db.get<{ revoked_at: number | null }>(
        "SELECT revoked_at FROM node WHERE id = $id",
        {
          id: r.ann.token.node_id,
        },
      )?.revoked_at,
    ).not.toBeNull();
    expect(s.runtime.authority.getNode(r.ann.token.node_id)?.revoked).toBe(true);
    // her unused invite is gone (the used ones are history)
    expect(
      s.runtime.db.get<{ n: number }>(
        "SELECT count(*) AS n FROM invite WHERE person_id = $p AND used_at IS NULL",
        { p: r.w.ann },
      )?.n,
    ).toBe(0);

    // Bob is untouched: session, token, invite
    expect(
      s.runtime.db.all("SELECT 1 FROM session WHERE person_id = $p AND revoked_at IS NULL", {
        p: r.w.bob,
      }),
    ).toHaveLength(1);
    expect(
      s.runtime.db.get<{ revoked_at: number | null }>(
        "SELECT revoked_at FROM api_token WHERE node_id = $id",
        { id: r.bob.token.node_id },
      )?.revoked_at,
    ).toBeNull();
    expect(
      s.runtime.db.get<{ n: number }>(
        "SELECT count(*) AS n FROM invite WHERE person_id = $p AND used_at IS NULL",
        { p: r.w.bob },
      )?.n,
    ).toBe(1);
    expect((await call(s, r.bob.phone.token, "/api/session")).status).toBe(200);

    // exactly one audit row, with the counts, by the administrator from their node
    const rows = removedAudit(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      who: admin.person_id,
      node: admin.node.node_id,
      detail: {
        person_id: r.w.ann,
        sessions_ended: 2,
        station_sessions_ended: 1,
        tokens_revoked: 1,
        invites_deleted: 1,
        invites_by_person: 0,
      },
    });
  });
});

describe("V2: the removed person's sessions are refused on every route (contracts §127.4)", () => {
  it("pull, push, bootstrap, /api/session, blobs, admin, sse and the station's PIN session: 401 person_removed", async () => {
    const r = await removalWorld();
    const { s } = r.w;
    // before: all alive
    expect((await call(s, r.ann.phone.token, "/api/session")).status).toBe(200);
    expect((await call(s, r.ann.pin, "/api/session")).status).toBe(200);
    await removePerson(r, r.w.ann);
    await expectRefused(s, r.ann.phone.token, "phone");
    await expectRefused(s, r.ann.browser.token, "browser");
    await expectRefused(s, r.ann.pin, "station PIN session");
    // the station itself and the others are fine
    expect((await call(s, r.bob.phone.token, "/api/session")).status).toBe(200);
    expect((await call(s, r.w.admin.token, "/api/session")).status).toBe(200);
  });
});

describe("V3: an old-style op that deletes only the person (contracts §127.4)", () => {
  it("memberships left live: V1 and V2 hold all the same — the server, not the page, is the place", async () => {
    const r = await removalWorld();
    const { s } = r.w;
    await removePerson(r, r.w.ann, { onlyPerson: true });
    expect(liveMemberships(s, r.w.ann)).toHaveLength(1);
    await expectRefused(s, r.ann.phone.token, "phone");
    await expectRefused(s, r.ann.pin, "station PIN session");
    const rows = removedAudit(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toMatchObject({
      sessions_ended: 2,
      station_sessions_ended: 1,
      tokens_revoked: 1,
      invites_deleted: 1,
    });
    expect(
      s.runtime.db.get<{ revoked_at: number | null }>(
        "SELECT revoked_at FROM api_token WHERE node_id = $id",
        { id: r.ann.token.node_id },
      )?.revoked_at,
    ).not.toBeNull();
  });

  it("the same from the instance (the system actor) — no node of a person is needed", async () => {
    const r = await removalWorld();
    const { s } = r.w;
    const out = await s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: r.w.ann,
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    expect(out.rejected).toEqual([]);
    await expectRefused(s, r.ann.phone.token, "phone");
    expect(removedAudit(s)).toHaveLength(1);
    expect(removedAudit(s)[0]?.who).toBe("00000000000000000000000000");
  });
});

describe("V4: idempotent, silent on replay, recovery and import (contracts §127.4)", () => {
  it("a second delete op ends nothing more and writes a row of zeros", async () => {
    const r = await removalWorld();
    const { s } = r.w;
    await removePerson(r, r.w.ann);
    const second = await s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: r.w.ann,
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    expect(second.rejected).toEqual([]);
    const rows = removedAudit(s);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.detail).toMatchObject({
      sessions_ended: 0,
      station_sessions_ended: 0,
      tokens_revoked: 0,
      invites_deleted: 0,
    });
  });

  it("a restart replays the log: no audit row, nothing revoked again; sessions stay refused", async () => {
    const r = await removalWorld();
    await removePerson(r, r.w.ann);
    const revokedAt = r.w.s.runtime.db.get<{ revoked_at: number }>(
      "SELECT revoked_at FROM api_token WHERE node_id = $id",
      { id: r.ann.token.node_id },
    )?.revoked_at;
    const again = await r.w.s.reopen();
    servers.push(again);
    expect(removedAudit(again)).toHaveLength(1);
    expect(
      again.runtime.db.get<{ revoked_at: number }>(
        "SELECT revoked_at FROM api_token WHERE node_id = $id",
        { id: r.ann.token.node_id },
      )?.revoked_at,
    ).toBe(revokedAt);
    await expectRefused(again, r.ann.phone.token, "phone after a restart");
  });

  it("a restore with the journal (the removal replayed) and /sync/recover carrying the delete do not run the rule — the gate refuses anyway", async () => {
    for (const journal of [true, false]) {
      const r = await removalWorld();
      const { s, admin } = r.w;
      const snap = s.runtime.snapshot();
      s.clock.advance(1000);
      await removePerson(r, r.w.ann);
      expect(removedAudit(s)).toHaveLength(1);
      s.clock.advance(1000);
      if (journal) s.runtime.journal.exportNow();
      const restored = await s.runtime.restore({ file: snap.file, journal });
      expect("ok" in restored).toBe(false);
      // a client that carried the removal brings it back through /sync/recover when the journal did not
      if (!journal) {
        const out = await admin.sync();
        expect(out.recovered ?? out.push).toBeDefined();
      }
      expect(s.runtime.livePerson(r.w.ann)).toBe(false);
      // the audit log survives a restore: still the one row, no second from the replay or the recovery
      expect(removedAudit(s)).toHaveLength(1);
      // the live rows stay (contracts §128.1: a restore keeps what the live database ended or
      // deleted — the removal's sign-outs and its deleted invite are not brought back) …
      expect(
        s.runtime.db.all(
          "SELECT 1 FROM session WHERE person_id = $p AND station_id IS NULL AND revoked_at IS NULL",
          { p: r.w.ann },
        ),
        `journal ${journal}`,
      ).toHaveLength(0);
      expect(
        s.runtime.db.get<{ n: number }>(
          "SELECT count(*) AS n FROM invite WHERE person_id = $p AND used_at IS NULL",
          { p: r.w.ann },
        )?.n,
        `journal ${journal}`,
      ).toBe(0);
      // … and the gate refuses the sessions, the pairing the invite
      await expectRefused(s, r.ann.phone.token, `phone, journal ${journal}`);
      await expectRefused(s, r.ann.pin, `station, journal ${journal}`);
      const paired = await s.app.request("/api/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: r.ann.invite,
          node: {
            node_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
            public_key: r.ann.phone.node.keys.publicKeyB64,
            kind: "phone",
            label: "x",
          },
        }),
      });
      expect(paired.status, `journal ${journal}`).toBe(403);
      expect(await paired.json()).toEqual({ error: "invite_invalid" });
    }
  });

  it("under holdSideEffects (an import) the rule is muted: nothing ended, no row — the gate still refuses", async () => {
    const r = await removalWorld();
    const { s } = r.w;
    const out = await s.runtime.holdSideEffects(() =>
      s.runtime.instanceOps([
        {
          entity: "person",
          entity_id: r.w.ann,
          kind: "delete",
          payload: { deleted_at: s.clock.now() },
        },
      ]),
    );
    expect(out.rejected).toEqual([]);
    expect(removedAudit(s)).toHaveLength(0);
    expect(
      s.runtime.db.all("SELECT 1 FROM session WHERE person_id = $p AND revoked_at IS NULL", {
        p: r.w.ann,
      }),
    ).toHaveLength(3);
    await expectRefused(s, r.ann.phone.token, "phone");
  });
});

describe("V5: pairing refuses a removed person's invite (contracts §127.4)", () => {
  it("403 invite_invalid; the same device pairs another person", async () => {
    const r = await removalWorld();
    const { s } = r.w;
    await removePerson(r, r.w.ann);
    // an invite made for her after the removal (a replayed state, an old backup) pairs nobody
    const late = await inviteCode(s, r.w.ann);
    // Contracts §128.3: the same device pairing another person is a re-bind, so it shows its key.
    const attempt = async (code: string) =>
      s.app.request("/api/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          node: {
            node_id: r.ann.phone.node.node_id,
            public_key: r.ann.phone.node.keys.publicKeyB64,
            kind: "phone",
            label: "Ann's phone",
          },
          node_proof: await nodeProofFor(s, r.ann.phone.node.keys, r.ann.phone.node.node_id),
        }),
      });
    const refused = await attempt(late);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "invite_invalid" });
    // the invite was not spent, and Bob's pairs the very same device
    expect(
      s.runtime.db.get<{ n: number }>(
        "SELECT count(*) AS n FROM invite WHERE person_id = $p AND used_at IS NULL",
        { p: r.w.ann },
      )?.n,
    ).toBe(1);
    const ok = await attempt(r.bob.invite);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { person_id: string }).person_id).toBe(r.w.bob);
  });
});

describe("V6: the audit row (contracts §127.4)", () => {
  it("one row for a staff person, with the counts, the administrator and their device; a contractor's delete writes none", async () => {
    const r = await removalWorld();
    const { s } = r.w;
    await removePerson(r, r.w.bob);
    const rows = removedAudit(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.what).toBe("person_removed");
    expect(rows[0]?.detail).toEqual({
      person_id: r.w.bob,
      sessions_ended: 1,
      station_sessions_ended: 0,
      tokens_revoked: 1,
      invites_deleted: 1,
      invites_by_person: 0,
    });
    // the detail carries no secret
    expect(JSON.stringify(rows[0])).not.toContain(r.ann.token.secret);

    const contractor = "01ARZ3NDEKTSV4RRFFQ69G5FA1";
    const made = await s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: contractor,
        kind: "create",
        payload: {
          name: "Acme Repair",
          kind: "contractor",
          contractor_site_id: r.w.site,
          created_at: s.clock.now(),
          updated_at: s.clock.now(),
        },
      },
    ]);
    expect(made.rejected).toEqual([]);
    const gone = await s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: contractor,
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    expect(gone.rejected).toEqual([]);
    expect(removedAudit(s)).toHaveLength(1);
  });
});

describe("V7 and V10: the last membership alone (contracts §127.4, §127.2)", () => {
  it("no session ends, the role is null, the bootstrap is the person row; after a restart the device still pulls", async () => {
    const r = await removalWorld();
    const { s, admin } = r.w;
    await admin.node.localWrite({
      entity: "membership",
      entity_id: liveMemberships(s, r.w.bob)[0] as string,
      kind: "delete",
      payload: {},
    });
    const out = await admin.sync();
    expect(out.push?.rejected).toEqual([]);

    // the session stays: it is alive, with no role and no site (§118.3)
    const session = await call(s, r.bob.phone.token, "/api/session");
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({ person_id: r.w.bob, role: null, site_ids: [] });
    expect(
      s.runtime.db.all("SELECT 1 FROM session WHERE person_id = $p AND revoked_at IS NULL", {
        p: r.w.bob,
      }),
    ).toHaveLength(1);
    expect(removedAudit(s)).toHaveLength(0);
    // V10: the people list says the same as the session
    const people = s.runtime.listPeople();
    expect(people.find((p) => p.person_id === r.w.bob)).toMatchObject({ role: null, site_ids: [] });
    expect(people.find((p) => p.person_id === r.w.ann)?.role).toBe("technician");
    // the device is told to forget: it holds its person row and nothing else
    await r.bob.phone.sync();
    expect(r.bob.phone.node.replica.states().map((st) => `${st.entity}/${st.entity_id}`)).toEqual([
      `person/${r.w.bob}`,
    ]);

    // a restart builds a fresh registry: the ex-member's device still pulls (it used to be told
    // `actor_unknown`, which the web took for a failed round, so the forgets never came)
    const again = await s.reopen();
    servers.push(again);
    r.bob.phone.server = again;
    expect(again.runtime.authority.getActor(r.w.bob)).toMatchObject({
      role: "operator",
      site_ids: [],
    });
    const pulled = await r.bob.phone.fetch(
      `/sync/pull?since=${r.bob.phone.node.confirmed_seq}&cursor=${r.bob.phone.node.cursor}`,
    );
    expect([200, 409]).toContain(pulled.status);
    const boot = await r.bob.phone.fetch("/sync/bootstrap");
    expect(boot.status).toBe(200);
    expect(
      ((await boot.json()) as { states: Array<{ entity: string }> }).states.map((st) => st.entity),
    ).toEqual(["person"]);
    expect(again.runtime.listPeople().find((p) => p.person_id === r.w.bob)?.role).toBeNull();
  });
});

// ----- the independent review's fixes (H1, M2, L3) -----

describe("H1: Revoke on a removed person's device changes nothing (contracts §127.4)", () => {
  it("a revoked node of a removed person is told person_removed — whichever came first; a revoked node of a live person is still node_revoked", async () => {
    const r = await removalWorld();
    const { s, admin } = r.w;
    const revoke = async (nodeId: string) => {
      const res = await admin.fetch(`/api/admin/nodes/${nodeId}/revoke`, { method: "POST" });
      expect(res.status).toBe(200);
    };
    const pull = (token: string) => call(s, token, "/sync/pull?since=0&cursor=0");

    // control: a live person's revoked phone is node_revoked, the rule of §2.1
    await revoke(r.bob.phone.node.node_id);
    expect(await pull(r.bob.phone.token)).toEqual({ status: 403, body: { error: "node_revoked" } });

    // removed first, revoked after (the person page still offers Revoke)
    await removePerson(r, r.w.ann);
    await revoke(r.ann.phone.node.node_id);
    expect(await pull(r.ann.phone.token)).toEqual({ status: 401, body: REMOVED });

    // revoked first, removed after
    await removePerson(r, r.w.bob);
    expect(await pull(r.bob.phone.token)).toEqual({ status: 401, body: REMOVED });
  });
});

describe("M2: no row is not «removed» (contracts §127.4)", () => {
  it("a session that names a person with no row is plain unauthorized — no reason; a soft-deleted row is person_removed", async () => {
    const r = await removalWorld();
    const { s } = r.w;
    // A session row whose person the state store does not hold (the projection and the store can
    // differ inside a restore): the foreign key is switched off for the insert only.
    const ghost = ulid(s.clock.now(), Math.random);
    const token = generateSessionToken();
    s.runtime.db.run("PRAGMA foreign_keys = OFF");
    insertSession(s.runtime.db, {
      token_hash: await sessionTokenHash(token),
      person_id: ghost,
      role: "technician",
      node_id: r.bob.phone.node.node_id,
      now: s.clock.now(),
    });
    s.runtime.db.run("PRAGMA foreign_keys = ON");
    expect(await s.runtime.authenticate(token)).toEqual({ error: "unauthorized" });
    const got = await call(s, token, "/sync/pull?since=0&cursor=0");
    expect(got).toEqual({ status: 401, body: { error: "unauthorized" } });
    // the removed person (the row exists and is soft-deleted) is still told
    await removePerson(r, r.w.ann);
    expect(await call(s, r.ann.phone.token, "/sync/pull?since=0&cursor=0")).toEqual({
      status: 401,
      body: REMOVED,
    });
  });

  it("a request inside a restore is told restoring (503), never person_removed; the person is as live as before", async () => {
    const r = await removalWorld();
    const { s } = r.w;
    const snap = s.runtime.snapshot();
    // Hold build()'s loadLog open: the new authority is empty and being filled.
    const proto = Authority.prototype as unknown as {
      loadLog: (...a: unknown[]) => Promise<unknown>;
    };
    const realLoad = proto.loadLog;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inWindow = false;
    proto.loadLog = async function (this: unknown, ...a: unknown[]) {
      inWindow = true;
      await gate;
      return realLoad.apply(this, a);
    };
    // A request that passed the route's `restoring` guard before the restore began and reaches the
    // session check inside the window (the pattern of the §115 review's restore race).
    const rt = s.runtime as unknown as { authenticate: (...a: unknown[]) => Promise<unknown> };
    const realAuth = rt.authenticate.bind(s.runtime);
    rt.authenticate = async (...a: unknown[]) => {
      while (!inWindow) await new Promise((resolve) => setTimeout(resolve, 1));
      return realAuth(...a);
    };
    try {
      const pulled = call(s, r.bob.phone.token, "/sync/pull?since=0&cursor=0");
      await new Promise((resolve) => setTimeout(resolve, 0));
      const restored = s.runtime.restore({ file: snap.file, journal: false });
      const got = await pulled;
      release();
      expect("epoch" in ((await restored) as object)).toBe(true);
      expect(got).toEqual({ status: 503, body: { error: "restoring" } });
      rt.authenticate = realAuth;
      expect((await call(s, r.bob.phone.token, "/api/session")).status).toBe(200);
    } finally {
      proto.loadLog = realLoad;
      rt.authenticate = realAuth;
      release();
    }
  });
});

describe("L3: pair requests and the actor of a removed person (contracts §127.4, §127.2)", () => {
  it("an approved pair request of the person expires with the removal: the device's poll opens no session", async () => {
    const r = await removalWorld();
    const { s, admin } = r.w;
    const node = new ClientNode({
      node_id: ulid(s.clock.now(), Math.random),
      keys: await generateKeyPair(),
      policies: serverPolicies().policies,
    });
    const asked = await s.app.request("/api/pair/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        node: {
          node_id: node.node_id,
          public_key: node.keys.publicKeyB64,
          kind: "phone",
          label: "New phone",
        },
        name: "Ann",
      }),
    });
    expect(asked.status).toBe(202);
    const ticket = (await asked.json()) as { request_id: string; poll_token: string };
    const approved = await admin.fetch(`/api/admin/pair-requests/${ticket.request_id}/approve`, {
      method: "POST",
      body: JSON.stringify({ person_id: r.w.ann }),
    });
    expect(approved.status).toBe(200);

    await removePerson(r, r.w.ann);

    const polled = await s.app.request(`/api/pair/request/${ticket.request_id}`, {
      headers: { Authorization: `Bearer ${ticket.poll_token}` },
    });
    expect(await polled.json()).toEqual({ status: "expired" });
    expect(
      s.runtime.db.get<{ status: string }>("SELECT status FROM pair_request WHERE id = $id", {
        id: ticket.request_id,
      })?.status,
    ).toBe("expired");
    // no session, no node row for the asking device
    expect(
      s.runtime.db.all("SELECT 1 FROM node WHERE id = $id", { id: node.node_id }),
    ).toHaveLength(0);
  });

  it("after a restart a removed person has no actor again; the live ex-member keeps theirs", async () => {
    const r = await removalWorld();
    const { s, admin } = r.w;
    // Bob only loses his last membership; Ann is removed (memberships, then the person)
    await admin.node.localWrite({
      entity: "membership",
      entity_id: liveMemberships(s, r.w.bob)[0] as string,
      kind: "delete",
      payload: {},
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await removePerson(r, r.w.ann);
    const again = await s.reopen();
    servers.push(again);
    expect(again.runtime.authority.getActor(r.w.ann)).toBeUndefined();
    expect(again.runtime.authority.getActor(r.w.bob)).toMatchObject({ site_ids: [] });
  });
});

// ----- M3: the pair of a membership is fixed after create (contracts §127.6) -----

/** A phone whose node stamps ops with the server's manual clock, so a test orders them. */
async function phoneOnServerClock(s: TestServer, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(s.clock.now(), Math.random),
    keys,
    policies: serverPolicies().policies,
    clock: s.clock,
  });
  const res = await s.app.request("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "phone" },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    token: string;
    person_id: string;
    role: "admin";
    site_ids: string[];
  };
  node.signIn(body.person_id);
  return clientFor(s, node, body);
}

describe("M3: a concurrent update cannot give the projection a second live row of a pair (contracts §127.6)", () => {
  it("the review's reproduction: A moves Tom's row to Ann at another site while B writes its site — A's op is refused, the server keeps running", async () => {
    const s = await server();
    const a = await phoneOnServerClock(s, FIRST_INVITE);
    const site1 = mainSiteId(s);
    const b = await phoneOnServerClock(s, (await inviteFor(a, "Second admin", "admin")).code);
    const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id as string;
    const site2 = ulid(s.clock.now(), Math.random);
    const made = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: site2,
        kind: "create",
        payload: {
          org_id: org,
          name: "Plant 2",
          timezone: "UTC",
          locale: "en-US",
          currency: "USD",
          created_at: s.clock.now(),
          updated_at: s.clock.now(),
        },
      },
    ]);
    expect(made.rejected).toEqual([]);
    const tom = await inviteFor(a, "Tom", "technician", site1);
    const ann = await inviteFor(a, "Ann", "technician", site1);
    await a.sync();
    await b.sync();
    const tomRow = liveMemberships(s, tom.person_id)[0] as string;

    // A, offline at t1: moves Tom's row to Ann at the other site (a hand-made op)
    s.clock.advance(1000);
    await a.node.localWrite({
      entity: "membership",
      entity_id: tomRow,
      kind: "update",
      payload: { person_id: ann.person_id, site_id: site2 },
    });
    // B, online at t2 > t1: writes the row's site (the same value, a newer clock)
    s.clock.advance(1000);
    await b.node.localWrite({
      entity: "membership",
      entity_id: tomRow,
      kind: "update",
      payload: { site_id: site1 },
    });
    expect((await b.sync()).push?.rejected).toEqual([]);
    // A comes back: the pair changes, so the op is refused; nothing reaches the projection
    const out = await a.sync();
    expect(out.push?.rejected.map((r) => r.reason.split(":")[0])).toEqual(["membership_fixed"]);
    expect(failures).toEqual([]);
    expect(liveMemberships(s, tom.person_id)).toEqual([tomRow]);
    expect(liveMemberships(s, ann.person_id)).toHaveLength(1);
    expect(
      s.runtime.db.get<{ n: number }>(
        "SELECT count(*) AS n FROM membership WHERE person_id = $p AND site_id = $s AND deleted_at IS NULL",
        { p: ann.person_id, s: site1 },
      )?.n,
    ).toBe(1);
  });
});

// ----- M4, L5: what the removed person minted for others (contracts §127.4) -----

/** Two administrators; the second (`gone`) is the one to be removed. */
async function twoAdmins() {
  const s = await server();
  const admin = await pairClient(s, FIRST_INVITE, "browser", "Office PC");
  const site = mainSiteId(s);
  const second = await inviteFor(admin, "Second admin", "admin");
  const gone = await pairClient(s, second.code, "phone", "Second's phone");
  await gone.sync();
  return { s, admin, gone, site };
}

async function removeBy(admin: TestClient, s: TestServer, personId: string): Promise<void> {
  for (const id of liveMemberships(s, personId)) {
    await admin.node.localWrite({
      entity: "membership",
      entity_id: id,
      kind: "delete",
      payload: {},
    });
  }
  await admin.node.localWrite({
    entity: "person",
    entity_id: personId,
    kind: "delete",
    payload: {},
  });
  expect((await admin.sync()).push?.rejected).toEqual([]);
  s.clock.advance(1000);
}

describe("M4: the invites the removed person made end with them (contracts §127.4)", () => {
  it("an unused invite the removed administrator made for Bob is invite_invalid; a used one stays; another administrator's stays valid; the audit counts them", async () => {
    const { s, admin, gone, site } = await twoAdmins();
    const bob = await inviteFor(gone, "Bob", "technician", site);
    const eve = await inviteFor(gone, "Eve", "technician", site);
    const dan = await inviteFor(admin, "Dan", "technician", site);
    // Eve's invite was used before the removal: history, it stays
    await pairClient(s, eve.code, "phone", "Eve's phone");
    expect(
      s.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM invite WHERE created_by = $p", {
        p: gone.person_id,
      })?.n,
    ).toBe(2);

    await removeBy(admin, s, gone.person_id);

    const row = (personId: string) =>
      s.runtime.db.all<{ used_at: number | null }>(
        "SELECT used_at FROM invite WHERE person_id = $p",
        { p: personId },
      );
    expect(row(bob.person_id)).toEqual([]);
    expect(row(eve.person_id)).toHaveLength(1);
    expect(row(dan.person_id)).toHaveLength(1);
    const attempt = (code: string) =>
      s.app.request("/api/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          node: { node_id: ulid(s.clock.now(), Math.random), public_key: "x", kind: "phone" },
        }),
      });
    // (a malformed key is 400 before the invite is looked at, so pair with a real key)
    const keys = await generateKeyPair();
    const pairWith = async (code: string) => {
      const res = await s.app.request("/api/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          node: {
            node_id: ulid(s.clock.now(), Math.random),
            public_key: keys.publicKeyB64,
            kind: "phone",
          },
        }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    void attempt;
    expect(await pairWith(bob.code)).toEqual({ status: 403, body: { error: "invite_invalid" } });
    expect((await pairWith(dan.code)).status).toBe(200);
    const rows = removedAudit(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toMatchObject({ person_id: gone.person_id, invites_by_person: 1 });
  });
});

describe("L5: every token the rule revokes has its own audit row (contracts §127.4)", () => {
  it("one api_token_revoked row per token, by the administrator, naming the token and the person", async () => {
    const r = await removalWorld();
    const { s, admin } = r.w;
    await removePerson(r, r.w.ann);
    const rows = s.runtime.listAudit(1000).filter((e) => e.what === "api_token_revoked");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      who: admin.person_id,
      node: admin.node.node_id,
      detail: { token_id: r.ann.token.node_id, person_id: r.w.ann },
    });
    // Bob's token is not touched, so it has no row
    expect(JSON.stringify(rows)).not.toContain(r.bob.token.node_id);
  });
});

describe("M4: GET /api/admin/people/:id/minted lists what outlives the person (contracts §127.7)", () => {
  it("the active API tokens they made for others, the active webhooks they set up and the live contractor links they issued; nothing else", async () => {
    const { s, admin, gone, site } = await twoAdmins();
    const bob = await inviteFor(admin, "Bob", "technician", site);
    const mint = async (name: string, personId: string, by: string) => {
      const res = await s.runtime.apiTokens.create({ name, personId, scope: "read", days: 30, by });
      if (!res.ok) throw new Error(res.error);
      return res.row.node_id;
    };
    const forBob = await mint("ERP", bob.person_id, gone.person_id);
    const revoked = await mint("Old", bob.person_id, gone.person_id);
    s.runtime.apiTokens.revoke(revoked, admin.person_id);
    await mint("Own", gone.person_id, gone.person_id); // for the person themselves: the removal revokes it
    await mint("Others", bob.person_id, admin.person_id); // somebody else's
    const hook = (id: string, by: string, active: number) =>
      s.runtime.db.run(
        `INSERT INTO webhook (id, name, url, secret, kinds, format, active, failures, created_by, created_at, updated_at)
         VALUES ($id, $name, 'https://erp.example/hook', 'whsec_x', '[]', 'json', $active, 0, $by, 1, 1)`,
        { id, name: `hook ${id}`, by, active },
      );
    hook("01HOOK000000000000000000A", gone.person_id, 1);
    hook("01HOOK000000000000000000B", gone.person_id, 0); // paused: sends nothing
    hook("01HOOK000000000000000000C", admin.person_id, 1);
    const wo = await gone.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(site, s.clock.now()),
    });
    await gone.sync();
    const link = await gone.fetch(`/api/work-orders/${wo.entity_id}/contractor-links`, {
      method: "POST",
      body: JSON.stringify({ name: "Acme Repair" }),
    });
    expect(link.status).toBe(201);

    const got = await admin.fetch(`/api/admin/people/${gone.person_id}/minted`);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({
      api_tokens: [{ id: forBob, name: "ERP" }],
      webhooks: [{ id: "01HOOK000000000000000000A", name: "hook 01HOOK000000000000000000A" }],
      contractor_links: 1,
      invites_for_others: 0,
    });
    // the other administrator made none; an unknown person is 404; only an administrator asks
    expect(
      await (await admin.fetch(`/api/admin/people/${admin.person_id}/minted`)).json(),
    ).toMatchObject({
      contractor_links: 0,
    });
    expect((await admin.fetch("/api/admin/people/01ARZ3NDEKTSV4RRFFQ69G5FAV/minted")).status).toBe(
      404,
    );
    const tech = await pairClient(s, bob.code);
    expect((await tech.fetch(`/api/admin/people/${gone.person_id}/minted`)).status).toBe(403);
  });
});

describe("review2 N1: an invite whose maker is removed pairs nobody (contracts §127.4)", () => {
  /** `POST /api/pair` with a real key; the node id is fresh. */
  async function pairWith(s: TestServer, code: string) {
    const keys = await generateKeyPair();
    const res = await s.app.request("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code,
        node: {
          node_id: ulid(s.clock.now(), Math.random),
          public_key: keys.publicKeyB64,
          kind: "phone",
        },
      }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it("the review's reproduction, inverted: after a restore with the journal Bob's invite from the removed Ann stays deleted (the live rows win, §128.1) and refused; Dan's from a live administrator pairs", async () => {
    const { s, admin, gone: ann, site } = await twoAdmins();
    const bob = await inviteFor(ann, "Bob", "technician", site);
    const dan = await inviteFor(admin, "Dan", "technician", site);
    expect(
      s.runtime.db.get<{ created_by: string | null }>(
        "SELECT created_by FROM invite WHERE person_id = $p",
        { p: bob.person_id },
      )?.created_by,
    ).toBe(ann.person_id);
    // the hourly snapshot, then the removal (the rule deletes Bob's unused invite)
    const snapshot = s.runtime.snapshot();
    s.clock.advance(1000);
    await removeBy(admin, s, ann.person_id);
    expect(
      s.runtime.db.get("SELECT 1 AS x FROM invite WHERE person_id = $p", { p: bob.person_id }),
    ).toBeUndefined();
    // disaster recovery: the snapshot with the journal; the replay runs no `onAccepted`
    s.runtime.journal.exportNow();
    const restored = await s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    expect(s.runtime.livePerson(ann.person_id)).toBe(false);
    // the removal's delete is in the live rows, which a restore keeps (it was a snapshot row before §128.1)
    expect(
      s.runtime.db.get("SELECT 1 AS x FROM invite WHERE person_id = $p", { p: bob.person_id }),
    ).toBeUndefined();
    // Ann knows the code, but it was made by a person who is removed
    expect(await pairWith(s, bob.code)).toEqual({ status: 403, body: { error: "invite_invalid" } });
    // a live administrator's invite works
    expect((await pairWith(s, dan.code)).status).toBe(200);
  });

  it("with the removal rule muted (a recovery, an import, a crash before the hook) the invite is still in the table and still refused; the list does not show it as open", async () => {
    const { s, admin, gone: ann, site } = await twoAdmins();
    const bob = await inviteFor(ann, "Bob", "technician", site);
    const eve = await inviteFor(ann, "Eve", "technician", site);
    // Eve's was used before: history, the gate has nothing to say about it
    await pairClient(s, eve.code, "phone", "Eve's phone");
    const out = await s.runtime.holdSideEffects(() =>
      s.runtime.instanceOps([
        {
          entity: "person",
          entity_id: ann.person_id,
          kind: "delete",
          payload: { deleted_at: s.clock.now() },
        },
      ]),
    );
    expect(out.rejected).toEqual([]);
    expect(
      s.runtime.db.all("SELECT 1 FROM invite WHERE person_id = $p AND used_at IS NULL", {
        p: bob.person_id,
      }),
    ).toHaveLength(1);
    expect(await pairWith(s, bob.code)).toEqual({ status: 403, body: { error: "invite_invalid" } });
    // the Settings list: Bob's unused invite from the removed maker is not offered as open
    const listed = await admin.fetch(`/api/admin/invites?person_id=${bob.person_id}`);
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { invites: unknown[] }).invites).toEqual([]);
    // Eve's used invite still shows as history
    const history = await admin.fetch(`/api/admin/invites?person_id=${eve.person_id}`);
    expect(
      ((await history.json()) as { invites: Array<{ used_at: number | null }> }).invites,
    ).toHaveLength(1);
  });

  it("no row for the maker (a store that is not filled) is not «removed»: the invite is judged by its person only; a first-run invite has no maker", async () => {
    const { s, admin, gone: ann, site } = await twoAdmins();
    const bob = await inviteFor(ann, "Bob", "technician", site);
    // a maker id that names no person row at all (positive evidence only, as in M2)
    s.runtime.db.run("UPDATE invite SET created_by = $ghost WHERE person_id = $p", {
      ghost: ulid(s.clock.now(), Math.random),
      p: bob.person_id,
    });
    expect((await pairWith(s, bob.code)).status).toBe(200);
    const cat = await inviteFor(admin, "Cat", "technician", site);
    s.runtime.db.run("UPDATE invite SET created_by = NULL WHERE person_id = $p", {
      p: cat.person_id,
    });
    expect((await pairWith(s, cat.code)).status).toBe(200);
  });
});

describe("review2 N8: one spelling of «removed» (contracts §127.4)", () => {
  it("a person deleted by a hand-made op with deleted_at 0 is removed for the gate, the invites, the sign-in, the notices and the list alike", async () => {
    const r = await removalWorld();
    const { s, admin } = r.w;
    // The delete op of a hand-made client: `DeletePayloadSchema` accepts a `deleted_at` of 0, and the
    // merge keeps it (`??` only fills null). Memberships stay live: only the person row says so.
    await admin.node.localWrite({
      entity: "person",
      entity_id: r.w.ann,
      kind: "delete",
      payload: { deleted_at: 0 },
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    expect(s.runtime.authority.store.get("person", r.w.ann)).toMatchObject({
      fields: { deleted_at: 0 },
    });
    // the gate was always `!= null`
    expect(await s.runtime.authenticate(r.ann.phone.token)).toEqual({
      error: "unauthorized",
      reason: "person_removed",
    });
    // … and everything else now says the same
    expect(s.runtime.livePerson(r.w.ann)).toBe(false);
    expect(s.runtime.findPersonByLogin("Ann")).toBeNull();
    const ctx = {
      get: (entity: string, id: string) => s.runtime.authority.store.get(entity, id),
      scan: (entity: string) => s.runtime.authority.store.scan(entity),
    };
    expect(isLivePerson(ctx, r.w.ann)).toBe(false);
    expect(mayBeTold(ctx)(r.w.ann)).toBe(false);
    expect(s.runtime.listPeople().map((p) => p.person_id)).not.toContain(r.w.ann);
    expect(s.runtime.listPeople().map((p) => p.person_id)).toContain(r.w.bob);
    // an invite of the person pairs nobody
    const keys = await generateKeyPair();
    const pairWith = async (code: string) => {
      const res = await s.app.request("/api/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          node: {
            node_id: ulid(s.clock.now(), Math.random),
            public_key: keys.publicKeyB64,
            kind: "phone",
          },
        }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    expect(await pairWith(r.ann.invite)).toEqual({
      status: 403,
      body: { error: "invite_invalid" },
    });
    expect((await pairWith(r.bob.invite)).status).toBe(200);
  });
});

describe("review2 N3: GET /api/admin/people/:id/minted counts the invites that stop (contracts §127.7)", () => {
  it("unused, unexpired invites the person made for other people — not used ones, expired ones, their own or another administrator's", async () => {
    const { s, admin, gone, site } = await twoAdmins();
    const bob = await inviteFor(gone, "Bob", "technician", site);
    const invite = (by: TestClient, personId: string, body: Record<string, unknown> = {}) =>
      by.fetch("/api/admin/invites", {
        method: "POST",
        body: JSON.stringify({ person_id: personId, ...body }),
      });
    expect((await invite(gone, bob.person_id)).status).toBe(201); // a second one for Bob
    const eve = await inviteFor(gone, "Eve", "technician", site);
    await pairClient(s, eve.code, "phone", "Eve's phone"); // used: history
    const gus = await gone.fetch("/api/admin/people", {
      method: "POST",
      body: JSON.stringify({ name: "Gus", role: "technician", site_id: site }),
    });
    const gusId = ((await gus.json()) as { person_id: string }).person_id;
    expect((await invite(gone, gusId, { expires_in_s: 1 })).status).toBe(201);
    expect((await invite(gone, gone.person_id)).status).toBe(201); // for themselves: not "others"
    await inviteFor(admin, "Dan", "technician", site); // another administrator's
    s.clock.advance(5000); // Gus's invite has expired

    const got = await admin.fetch(`/api/admin/people/${gone.person_id}/minted`);
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({ invites_for_others: 2 });
    expect(
      await (await admin.fetch(`/api/admin/people/${admin.person_id}/minted`)).json(),
    ).toMatchObject({ invites_for_others: 1 });
    // and that is what the removal deletes of them (the audit counts every unused one, expired too)
    await removeBy(admin, s, gone.person_id);
    // (the invite they made for themselves counts as theirs, the other three as made for others)
    expect(removedAudit(s)[0]?.detail).toMatchObject({ invites_deleted: 1, invites_by_person: 3 });
    expect(
      await (await admin.fetch(`/api/admin/people/${gone.person_id}/minted`)).json(),
    ).toMatchObject({ invites_for_others: 0 });
  });
});

// ----- L4: the blob route for a session without a site (contracts §127.1) -----

describe("L4: a person without a site is served no photo, not even their own upload; the logo stays", () => {
  it("own upload: 200 with a site, 404 without; the organisation's logo: 200 both ways; another person's upload: 404", async () => {
    const { s, admin, site } = await twoAdmins();
    const tom = await pairClient(s, (await inviteFor(admin, "Tom", "technician", site)).code);
    const put = async (client: TestClient, text: string): Promise<string> => {
      const data = new TextEncoder().encode(text);
      const sha = await sha256Hex(data);
      const chunk = await client.fetch(`/blobs/${sha}/chunks/0`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: data,
      });
      expect(chunk.status).toBe(200);
      const done = await client.fetch(`/blobs/${sha}/complete`, {
        method: "POST",
        body: JSON.stringify({ size: data.byteLength, mime: "text/plain" }),
      });
      expect(done.status).toBe(200);
      return sha;
    };
    const photo = await put(tom, "Tom's photo of the press");
    const theirs = await put(admin, "the admin's photo");
    const logo = await put(admin, "the organisation's logo");
    const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id as string;
    const set = await s.runtime.instanceOps([
      {
        entity: "org",
        entity_id: org,
        kind: "update",
        payload: { settings: { logo_sha: logo }, updated_at: s.clock.now() },
      },
    ]);
    expect(set.rejected).toEqual([]);
    expect((await tom.fetch(`/blobs/${photo}`)).status).toBe(200);
    expect((await tom.fetch(`/blobs/${logo}`)).status).toBe(200);
    expect((await tom.fetch(`/blobs/${theirs}`)).status).toBe(404);

    // the admin takes Tom off his only site
    s.clock.advance(1000);
    await admin.node.localWrite({
      entity: "membership",
      entity_id: liveMemberships(s, tom.person_id)[0] as string,
      kind: "delete",
      payload: {},
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    expect((await tom.fetch("/api/session")).status).toBe(200);
    expect((await tom.fetch(`/blobs/${photo}`)).status).toBe(404);
    expect((await tom.fetch(`/blobs/${logo}`)).status).toBe(200);
    expect((await tom.fetch(`/blobs/${theirs}`)).status).toBe(404);
    // the uploader with a site (the admin) is unaffected
    expect((await admin.fetch(`/blobs/${theirs}`)).status).toBe(200);
  });
});
