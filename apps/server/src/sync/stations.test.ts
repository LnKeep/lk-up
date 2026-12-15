// Contracts §90: station mode on the server — an admin makes a paired device a station, the
// station speaks with its node key until a PIN sign-in, a PIN session lives 12 hours at most and
// ends after the idle time without a touch, one person at a time, the PIN limit, the PIN pad, and
// the authority accepting a station's op only for the person whose session there is live.

import { ulid } from "@lkup/schema";
import { signStationRequest } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { PIN_ROLES } from "./runtime.ts";
import {
  api,
  MIN,
  person,
  pinSignIn,
  push,
  reportAs,
  type StationWorld,
  signed,
  stationServers,
  stationWorld,
} from "./station-testkit.ts";
import { STATION_ROLES, STATION_SESSION_MAX_MS } from "./stations.ts";
import { inviteFor, nodeProofFor } from "./testkit.ts";

afterEach(async () => {
  for (const s of stationServers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

function audits(w: StationWorld, what: string) {
  return w.s.runtime.listAudit(1000).filter((e) => e.what === what);
}

describe("making a station (contracts §90.1)", () => {
  it("ends the tablet's own session, refuses its key a personal one and lists the station", async () => {
    const w = await stationWorld();
    const own = await api(w.s, "GET", "/api/session", undefined, w.tab.token);
    expect(own).toEqual({ status: 403, body: { error: "node_station" } });
    const pair = await api(w.s, "POST", "/api/pair", {
      code: (await inviteFor(w.admin, "Again", "technician", w.site)).code,
      node: {
        node_id: w.tab.node.node_id,
        public_key: w.tab.node.keys.publicKeyB64,
        kind: "browser",
      },
    });
    expect(pair).toEqual({ status: 403, body: { error: "node_station" } });
    const nodes = await api(w.s, "GET", "/api/admin/nodes", undefined, w.admin.token);
    const row = (nodes.body.nodes as Array<Record<string, unknown>>).find(
      (n) => n.node_id === w.tab.node.node_id,
    );
    expect(row?.station_site_id).toBe(w.site);
    expect(audits(w, "station_made")[0]?.detail).toEqual({
      node_id: w.tab.node.node_id,
      site_id: w.site,
    });
    // only an admin may do it, and only for a live site and a known device
    const bad = await api(
      w.s,
      "POST",
      `/api/admin/nodes/${w.tab.node.node_id}/station`,
      { site_id: ulid() },
      w.admin.token,
    );
    expect(bad).toEqual({ status: 404, body: { error: "site_not_found" } });
    const unknown = await api(
      w.s,
      "POST",
      `/api/admin/nodes/${ulid()}/station`,
      { site_id: w.site },
      w.admin.token,
    );
    expect(unknown.status).toBe(404);
  });

  it("the station role list is the PIN role list", () => {
    expect([...STATION_ROLES]).toEqual([...PIN_ROLES]);
  });
});

describe("hello (signed by the node key)", () => {
  it("tells the site, the mode and the tiles: people of the site who may sign in and have a PIN", async () => {
    const w = await stationWorld();
    const res = await api(w.s, "POST", "/api/station/hello", await signed(w, "hello"));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      node_id: w.tab.node.node_id,
      site_id: w.site,
      mode: "tiles",
      idle_min: 10,
    });
    expect((res.body.people as Array<{ name: string }>).map((p) => p.name)).toEqual(["Ann", "Bob"]);
  });

  it("refuses a bad signature, a replay, a skewed clock, another purpose and a plain device", async () => {
    const w = await stationWorld();
    const body = await signed(w, "hello");
    expect((await api(w.s, "POST", "/api/station/hello", { ...body, sig: "AAAA" })).body).toEqual({
      error: "bad_signature",
    });
    expect((await api(w.s, "POST", "/api/station/hello", body)).status).toBe(200);
    expect(await api(w.s, "POST", "/api/station/hello", body)).toEqual({
      status: 401,
      body: { error: "replayed" },
    });
    const old = await signed(w, "hello", { at: w.s.clock.now() - 3 * MIN });
    expect((await api(w.s, "POST", "/api/station/hello", old)).body).toEqual({
      error: "clock_skew",
    });
    const asSignIn = await signed(w, "sign_in");
    expect((await api(w.s, "POST", "/api/station/hello", asSignIn)).body).toEqual({
      error: "bad_signature",
    });
    const plain = await signStationRequest(w.admin.node.keys.privateKey, "hello", {
      node_id: w.admin.node.node_id,
      at: w.s.clock.now(),
    });
    expect(await api(w.s, "POST", "/api/station/hello", plain)).toEqual({
      status: 404,
      body: { error: "not_a_station" },
    });
  });
});

describe("PIN sign-in (contracts §90.1, §90.2)", () => {
  it("a wrong PIN is bad_pin and audited; the right one opens a station session at the site only", async () => {
    const w = await stationWorld();
    const wrong = await pinSignIn(w, w.ann, "9999");
    expect(wrong).toEqual({ status: 403, body: { error: "bad_pin" } });
    expect(audits(w, "station_sign_in_failed")[0]).toMatchObject({
      node: w.tab.node.node_id,
      detail: { person_id: w.ann, reason: "wrong_pin" },
    });
    const ok = await pinSignIn(w, w.ann, "1234");
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      person_id: w.ann,
      role: "technician",
      site_ids: [w.site],
      node_id: w.tab.node.node_id,
      station: { site_id: w.site, mode: "tiles", idle_min: 10 },
    });
    const token = ok.body.token as string;
    const session = await api(w.s, "GET", "/api/session", undefined, token);
    expect(session.body).toMatchObject({
      person_id: w.ann,
      site_ids: [w.site],
      station: { site_id: w.site },
    });
    // «who pressed»: the person on the station's node
    expect(audits(w, "station_sign_in")[0]).toMatchObject({
      who: w.ann,
      node: w.tab.node.node_id,
      detail: { site_id: w.site, method: "pin" },
    });
    // the station session is no way into the admin API
    expect((await api(w.s, "GET", "/api/admin/nodes", undefined, token)).status).toBe(403);
  });

  it("refuses a member of another site, a manager and a malformed PIN", async () => {
    const w = await stationWorld();
    expect((await pinSignIn(w, w.eve, "1111")).body).toEqual({ error: "bad_pin" });
    expect(audits(w, "station_sign_in_failed")[0]?.detail).toMatchObject({
      reason: "not_eligible",
    });
    expect((await pinSignIn(w, w.mia, "1234")).body).toEqual({ error: "bad_pin" });
    expect((await pinSignIn(w, w.ann, "12")).status).toBe(400);
    // tiles mode: a PIN without a person is no sign-in
    expect((await pinSignIn(w, null, "1234")).status).toBe(400);
  });

  it("five wrong PINs for a person lock that person on this station for five minutes", async () => {
    const w = await stationWorld();
    for (let i = 0; i < 5; i++) expect((await pinSignIn(w, w.ann, "0000")).status).toBe(403);
    const locked = await pinSignIn(w, w.ann, "1234");
    expect(locked.status).toBe(429);
    expect(locked.body.error).toBe("too_many_attempts");
    expect(audits(w, "station_rate_limited")).toHaveLength(1);
    // another person is not locked
    expect((await pinSignIn(w, w.bob, "5678")).status).toBe(200);
    w.s.clock.advance(5 * MIN + 1000);
    expect((await pinSignIn(w, w.ann, "1234")).status).toBe(200);
  });

  it("twenty wrong PINs on one station lock the station whoever is picked", async () => {
    const w = await stationWorld();
    const extra: string[] = [];
    for (const name of ["Cy", "Di", "Ed", "Flo"]) {
      extra.push(await person(w.admin, name, "technician", w.site, "2468"));
    }
    // four wrong PINs each for five people: no person reaches their own limit of five
    for (const who of [w.ann, ...extra]) {
      for (let i = 0; i < 4; i++) expect((await pinSignIn(w, who, "0000")).status).toBe(403);
    }
    const res = await pinSignIn(w, w.bob, "5678");
    expect(res.status).toBe(429);
    w.s.clock.advance(5 * MIN + 1000);
    expect((await pinSignIn(w, w.bob, "5678")).status).toBe(200);
  });

  it("one person at a time: the next sign-in ends the previous session, audited as replaced", async () => {
    const w = await stationWorld();
    const ann = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    const bob = (await pinSignIn(w, w.bob, "5678")).body.token as string;
    expect((await api(w.s, "GET", "/api/session", undefined, ann)).status).toBe(401);
    expect((await api(w.s, "GET", "/api/session", undefined, bob)).status).toBe(200);
    expect(audits(w, "station_sign_out")[0]).toMatchObject({
      who: w.ann,
      detail: { reason: "replaced" },
    });
  });
});

describe("the authority accepts a station's op only for the live session (contracts §90.1)", () => {
  it("the signed-in person's op is accepted; another person's or another site's is refused", async () => {
    const w = await stationWorld();
    const token = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    const mine = await reportAs(w, w.ann);
    expect((await push(w, token, [mine])).body.accepted).toEqual([mine.op_id]);
    const bobs = await reportAs(w, w.bob);
    expect((await push(w, token, [bobs])).body.rejected).toEqual([
      { op_id: bobs.op_id, reason: "station_session_required" },
    ]);
    const elsewhere = await reportAs(w, w.ann, w.other);
    const res = await push(w, token, [elsewhere]);
    expect(res.body.accepted).toEqual([]);
    expect(res.body.rejected[0]?.reason).not.toBe("station_session_required");
    // the logged op says who pressed and on which station
    const logged = w.s.runtime.authority.log.find((e) => e.op.op_id === mine.op_id);
    expect(logged?.op.actor_id).toBe(w.ann);
    expect(logged?.op.node_id).toBe(w.tab.node.node_id);
  });

  it("a person who left the site is refused even while signed in", async () => {
    const w = await stationWorld();
    const token = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    const membership = [...w.s.runtime.authority.store.scan("membership")].find(
      (m) => m.fields.person_id === w.ann && !m.fields.deleted_at,
    );
    const del = await w.s.runtime.instanceOps([
      {
        entity: "membership",
        entity_id: membership?.entity_id ?? "",
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    expect(del.rejected).toEqual([]);
    expect((await api(w.s, "GET", "/api/session", undefined, token)).status).toBe(401);
    expect(w.s.runtime.stations.actorFor(w.tab.node.node_id, w.ann)).toBe("station_not_member");
  });

  it("idle: no touch for the idle time ends the session; a pull is no touch, input and pushes are", async () => {
    const w = await stationWorld();
    const token = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    w.s.clock.advance(6 * MIN);
    expect((await api(w.s, "GET", "/sync/bootstrap", undefined, token)).status).toBe(200);
    expect((await api(w.s, "POST", "/api/station/touch", {}, token)).status).toBe(204);
    w.s.clock.advance(9 * MIN);
    const op = await reportAs(w, w.ann);
    expect((await push(w, token, [op])).body.accepted).toEqual([op.op_id]);
    w.s.clock.advance(9 * MIN);
    expect((await api(w.s, "GET", "/sync/pull", undefined, token)).status).toBe(200);
    w.s.clock.advance(2 * MIN);
    // 11 minutes after the push, the pull in between did not count
    const late = await reportAs(w, w.ann);
    expect((await push(w, token, [late])).status).toBe(401);
    expect(audits(w, "station_sign_out")[0]).toMatchObject({
      who: w.ann,
      detail: { reason: "idle" },
    });
    // the queued op goes out when Ann signs in again
    const again = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    expect((await push(w, again, [late])).body.accepted).toEqual([late.op_id]);
  });

  it("the organization's idle time applies", async () => {
    const w = await stationWorld();
    const org = [...w.s.runtime.authority.store.scan("org")][0];
    const set = await w.s.runtime.instanceOps([
      {
        entity: "org",
        entity_id: org?.entity_id ?? "",
        kind: "update",
        payload: {
          settings: { ...(org?.fields.settings as object), station_idle_min: 2 },
          updated_at: w.s.clock.now(),
        },
      },
    ]);
    expect(set.rejected).toEqual([]);
    const token = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    expect((await api(w.s, "GET", "/api/session", undefined, token)).body).toMatchObject({
      station: { idle_min: 2 },
    });
    w.s.clock.advance(2 * MIN + 1);
    expect((await api(w.s, "GET", "/api/session", undefined, token)).status).toBe(401);
  });

  it("twelve hours after the sign-in the session ends however busy the station is", async () => {
    const w = await stationWorld();
    const token = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    for (let t = 0; t < STATION_SESSION_MAX_MS - 5 * MIN; t += 5 * MIN) {
      w.s.clock.advance(5 * MIN);
      expect((await api(w.s, "POST", "/api/station/touch", {}, token)).status).toBe(204);
    }
    w.s.clock.advance(5 * MIN);
    expect((await api(w.s, "POST", "/api/station/touch", {}, token)).status).toBe(401);
    expect(audits(w, "station_sign_out")[0]?.detail).toMatchObject({ reason: "expired" });
  });

  it("sign-out by the button, a changed PIN and removing the station all end the session", async () => {
    const w = await stationWorld();
    let token = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    expect(
      (await api(w.s, "POST", "/api/station/sign-out", { reason: "idle" }, token)).status,
    ).toBe(204);
    expect(audits(w, "station_sign_out")[0]?.detail).toMatchObject({ reason: "idle" });
    expect((await api(w.s, "GET", "/api/session", undefined, token)).status).toBe(401);

    token = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    const changed = await w.admin.fetch(`/api/admin/people/${w.ann}/pin`, {
      method: "POST",
      body: JSON.stringify({ pin: "4321" }),
    });
    expect(changed.status).toBe(204);
    expect((await api(w.s, "GET", "/api/session", undefined, token)).status).toBe(401);
    expect(audits(w, "station_sign_out")[0]?.detail).toMatchObject({ reason: "pin_changed" });

    token = (await pinSignIn(w, w.ann, "4321")).body.token as string;
    const removed = await api(
      w.s,
      "DELETE",
      `/api/admin/nodes/${w.tab.node.node_id}/station`,
      undefined,
      w.admin.token,
    );
    expect(removed.status).toBe(204);
    expect((await api(w.s, "GET", "/api/session", undefined, token)).status).toBe(401);
    expect(w.s.runtime.stations.actorFor(w.tab.node.node_id, w.ann)).toBeUndefined();
    expect(audits(w, "station_removed")).toHaveLength(1);
    // an ordinary device again: the key may pair again (the last PIN person is still bound to the
    // row, so this is a re-bind and carries the tablet's proof, contracts §128.3)
    const pair = await api(w.s, "POST", "/api/pair", {
      code: (await inviteFor(w.admin, "Again", "technician", w.site)).code,
      node: {
        node_id: w.tab.node.node_id,
        public_key: w.tab.node.keys.publicKeyB64,
        kind: "browser",
      },
      node_proof: await nodeProofFor(w.s, w.tab.node.keys, w.tab.node.node_id),
    });
    expect(pair.status).toBe(200);
  });
});

describe("the PIN pad (contracts §90.2, org setting station_mode = pad)", () => {
  async function padWorld(): Promise<StationWorld> {
    const w = await stationWorld();
    const org = [...w.s.runtime.authority.store.scan("org")][0];
    const set = await w.s.runtime.instanceOps([
      {
        entity: "org",
        entity_id: org?.entity_id ?? "",
        kind: "update",
        payload: {
          settings: { ...(org?.fields.settings as object), station_mode: "pad" },
          updated_at: w.s.clock.now(),
        },
      },
    ]);
    expect(set.rejected).toEqual([]);
    return w;
  }

  it("lists nobody and finds the one person whose PIN it is", async () => {
    const w = await padWorld();
    const hello = await api(w.s, "POST", "/api/station/hello", await signed(w, "hello"));
    expect(hello.body).toMatchObject({ mode: "pad", people: [] });
    const res = await pinSignIn(w, null, "5678");
    expect(res.body).toMatchObject({ person_id: w.bob, role: "operator" });
    expect((await pinSignIn(w, null, "0000")).body).toEqual({ error: "bad_pin" });
  });

  it("two people with the same PIN sign in neither; the audit says why", async () => {
    const w = await padWorld();
    const set = await w.admin.fetch(`/api/admin/people/${w.bob}/pin`, {
      method: "POST",
      body: JSON.stringify({ pin: "1234" }),
    });
    expect(set.status).toBe(204);
    expect((await pinSignIn(w, null, "1234")).body).toEqual({ error: "bad_pin" });
    expect(audits(w, "station_sign_in_failed")[0]?.detail).toMatchObject({
      reason: "pin_ambiguous",
    });
  });

  it("five wrong PINs lock the pad", async () => {
    const w = await padWorld();
    for (let i = 0; i < 5; i++) await pinSignIn(w, null, "0000");
    expect((await pinSignIn(w, null, "1234")).status).toBe(429);
  });
});
