// Contracts §128.1, the review's fixes (M1, L1, L2, S1): a write of an access fact that lands while a
// restore runs is refused (`503 restoring`) instead of being answered 2xx and undone by the carry;
// stations follow the live database; a device re-bound after the snapshot stays bound to the live
// person; the carry never inserts a node without a person.

import { basename } from "node:path";
import { ulid } from "@lkup/schema";
import { generateKeyPair, HybridClock, signOp } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { revokeSessionsOf } from "./auth.ts";
import { newDevice } from "./second-factor-testkit.ts";
import { pinSignIn, stationServers, stationWorld } from "./station-testkit.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  nodeProofFor,
  pairClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) s.destroy();
});

const TOM = { email: "tom@plant.example", password: "tom password 1" };

async function setup(): Promise<{ s: TestServer; tomId: string }> {
  const s = await createTestServer();
  servers.push(s);
  const res = await s.runtime.createPerson({ name: "Tom", role: "technician", email: TOM.email });
  if (!("person_id" in res)) throw new Error("person");
  await s.runtime.setPassword(res.person_id, TOM.password);
  return { s, tomId: res.person_id };
}

async function makePerson(s: TestServer, name: string, email: string): Promise<string> {
  const res = await s.runtime.createPerson({ name, role: "manager", email });
  if (!("person_id" in res)) throw new Error("person");
  await s.runtime.setPassword(res.person_id, TOM.password);
  return res.person_id;
}

async function signIn(s: TestServer, password: string): Promise<number> {
  const res = await s.app.request("/api/sign-in", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login: TOM.email, password, node: await newDevice() }),
  });
  return res.status;
}

/**
 * Runs `during` inside the restore, after the file swap and `build()`, before the carry is applied
 * — where the tail of a request whose `await` straddled the swap lands (a scrypt in
 * `setPassword`, the reset-link confirm, …). The routes check `restoring` only at their start.
 */
function duringRestore(s: TestServer, during: () => Promise<void>): void {
  const rt = s.runtime as unknown as { build: () => Promise<void> };
  const original = rt.build.bind(s.runtime);
  let armed = true;
  vi.spyOn(rt, "build").mockImplementation(async () => {
    await original();
    if (armed) {
      armed = false;
      await during();
    }
  });
}

describe("writes of access facts during a restore, stations, re-binding (contracts §128.1)", () => {
  it("M1a: a password change whose write lands after the swap is refused or kept, never answered and then undone by the carry", async () => {
    const { s, tomId } = await setup();
    const snap = s.runtime.snapshot();
    let threw = false;
    duringRestore(s, async () => {
      try {
        await s.runtime.setPassword(tomId, "changed during the restore");
      } catch {
        threw = true; // the fix: refused (503 restoring at the route)
      }
    });
    const res = await s.runtime.restore({ file: basename(snap.file), journal: true });
    expect("epoch" in res).toBe(true);
    // either the caller was told it failed, or the new password is the one in force
    expect(threw || (await signIn(s, "changed during the restore")) === 200).toBe(true);
  });

  it("M1b: a reset-link confirm whose tail lands after the swap does not leave the link usable, the sessions live and the old password valid", async () => {
    const { s, tomId } = await setup();
    // a live session of Tom (the reset is meant to end it) and an open reset link
    const device = await newDevice();
    const signed = await s.app.request("/api/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login: TOM.email, password: TOM.password, node: device }),
    });
    const { token } = (await signed.json()) as { token: string };
    const snap = s.runtime.snapshot();
    let threw = false;
    duringRestore(s, async () => {
      // the exact statements of `/api/sign-in/reset` after its `await runtime.setPassword(…)`
      // (password-reset.ts:222–231)
      try {
        await s.runtime.setPassword(tomId, "reset during the restore");
        const db = s.runtime.db;
        db.transaction(() => {
          db.run(
            "UPDATE password_reset SET used_at = $now WHERE person_id = $p AND used_at IS NULL",
            {
              now: s.clock.now(),
              p: tomId,
            },
          );
          revokeSessionsOf(db, tomId, s.clock.now());
        });
      } catch {
        threw = true;
      }
    });
    await s.runtime.restore({ file: basename(snap.file), journal: true });
    if (threw) return;
    // answered 204 to the person: then the reset must hold
    const session = await s.app.request("/api/session", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(session.status).toBe(401);
    expect(await signIn(s, TOM.password)).toBe(403);
  });

  it("L1: a device made a station after the snapshot is still a station after the restore", async () => {
    const s = await createTestServer();
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    const { code } = await inviteFor(admin, "Kiosk owner", "technician");
    const kiosk = await pairClient(s, code, "browser", "kiosk");
    const nodeId = kiosk.node.node_id;
    const snap = s.runtime.snapshot();
    const made = await admin.fetch(`/api/admin/nodes/${nodeId}/station`, {
      method: "POST",
      body: JSON.stringify({ site_id: mainSiteId(s) }),
    });
    expect(made.status).toBe(200);
    expect(s.runtime.stations.isStation(nodeId)).toBe(true);
    await s.runtime.restore({ file: basename(snap.file), journal: true });
    expect(s.runtime.stations.isStation(nodeId)).toBe(true);
  });

  it("S1: a live node with no person is never inserted by the carry (§128.1: build() reads null as the system actor)", async () => {
    const s = await createTestServer();
    servers.push(s);
    await pairClient(s, FIRST_INVITE);
    const snap = s.runtime.snapshot();
    const device = await newDevice("phone", "orphan");
    s.runtime.db.run(
      "INSERT INTO node (id, person_id, kind, public_key, label, created_at) VALUES ($id, NULL, 'phone', $pk, 'orphan', $now)",
      { id: device.node_id, pk: device.public_key, now: s.clock.now() },
    );
    await s.runtime.restore({ file: basename(snap.file), journal: true });
    expect(
      s.runtime.db.get("SELECT 1 AS x FROM node WHERE id = $id", { id: device.node_id }),
    ).toBeUndefined();
  });

  it("L1b: a station un-made after the snapshot stays an ordinary device after the restore", async () => {
    const s = await createTestServer();
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    const { code } = await inviteFor(admin, "Kiosk owner", "technician");
    const kiosk = await pairClient(s, code, "browser", "kiosk");
    const nodeId = kiosk.node.node_id;
    const made = await admin.fetch(`/api/admin/nodes/${nodeId}/station`, {
      method: "POST",
      body: JSON.stringify({ site_id: mainSiteId(s) }),
    });
    expect(made.status).toBe(200);
    const snap = s.runtime.snapshot();
    expect(
      (await admin.fetch(`/api/admin/nodes/${nodeId}/station`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(s.runtime.stations.isStation(nodeId)).toBe(false);
    await s.runtime.restore({ file: basename(snap.file), journal: true });
    expect(s.runtime.stations.isStation(nodeId)).toBe(false);
    expect(
      s.runtime.db.get("SELECT 1 AS x FROM station WHERE node_id = $id", { id: nodeId }),
    ).toBeUndefined();
  });

  it("M1c: the routes that write an access fact answer 503 restoring when the swap began during their await, and write nothing", async () => {
    const { s, tomId } = await setup();
    const admin = await pairClient(s, FIRST_INVITE);
    const during = <T>(fn: () => Promise<T>): Promise<T> => {
      s.runtime.restoring = true;
      return fn().finally(() => {
        s.runtime.restoring = false;
      });
    };
    // the administrator sets a password: the write is refused after the hash
    const orig = s.runtime.setPassword.bind(s.runtime);
    vi.spyOn(s.runtime, "setPassword").mockImplementation(async (id, pw) => {
      s.runtime.restoring = true;
      try {
        return await orig(id, pw);
      } finally {
        s.runtime.restoring = false;
      }
    });
    const set = await admin.fetch(`/api/admin/people/${tomId}/password`, {
      method: "POST",
      body: JSON.stringify({ new_password: "a password set meanwhile 2" }),
    });
    expect(set.status).toBe(503);
    expect(await set.json()).toEqual({ error: "restoring" });
    vi.restoreAllMocks();
    expect(await signIn(s, TOM.password)).toBe(200);
    // an invite made across the swap is refused
    await expect(during(() => s.runtime.createInvite(tomId, 60_000))).rejects.toThrow("restoring");
    expect(
      s.runtime.db.all("SELECT 1 FROM invite WHERE person_id = $p", { p: tomId }),
    ).toHaveLength(0);
  });

  it("M1d: a reset link asked for across the swap is refused, none written", async () => {
    const { s } = await setup();
    s.runtime.email.saveSettings({
      host: "smtp.plant.example",
      port: 587,
      security: "starttls",
      user: null,
      from_address: "cmms@plant.example",
      from_name: null,
    });
    const orig = s.runtime.linkUrl.bind(s.runtime);
    vi.spyOn(s.runtime, "linkUrl").mockImplementation(() => {
      s.runtime.restoring = true; // the swap begins while the token is hashed
      return orig() ?? "https://cmms.plant.example";
    });
    const res = await s.app.request("/api/sign-in/forgot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: TOM.email }),
    });
    s.runtime.restoring = false;
    expect(res.status).toBe(503);
    expect(s.runtime.db.all("SELECT 1 FROM password_reset")).toHaveLength(0);
  });

  it("M1e: a PIN sign-in on a station whose PIN check straddled the swap is 503 restoring and opens no session", async () => {
    const w = await stationWorld();
    stationServers.splice(stationServers.indexOf(w.s), 1);
    servers.push(w.s);
    const orig = w.s.runtime.stations.checkPin.bind(w.s.runtime.stations);
    vi.spyOn(w.s.runtime.stations, "checkPin").mockImplementation(async (...args) => {
      const out = await orig(...args);
      w.s.runtime.restoring = true;
      return out;
    });
    const before = w.s.runtime.db.all("SELECT 1 FROM session WHERE station_id IS NOT NULL").length;
    const res = await pinSignIn(w, w.ann, "1234");
    w.s.runtime.restoring = false;
    expect(res).toEqual({ status: 503, body: { error: "restoring" } });
    expect(w.s.runtime.db.all("SELECT 1 FROM session WHERE station_id IS NOT NULL")).toHaveLength(
      before,
    );
  });

  it("L2: a device re-bound to another person after the snapshot stays bound to the live person (the row and the authority's binding)", async () => {
    const s = await createTestServer();
    servers.push(s);
    const tom = await makePerson(s, "Tom", "tom@plant.example");
    const una = await makePerson(s, "Una", "una@plant.example");
    const keys = await generateKeyPair();
    const device = {
      node_id: ulid(s.clock.now()),
      public_key: keys.publicKeyB64,
      kind: "phone",
      label: "shared phone",
    };
    // Contracts §128.3: the second person on the same device carries the device's proof.
    const signAs = async (email: string): Promise<number> =>
      (
        await s.app.request("/api/sign-in", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            login: email,
            password: TOM.password,
            node: device,
            node_proof: await nodeProofFor(s, keys, device.node_id),
          }),
        })
      ).status;
    expect(await signAs("tom@plant.example")).toBe(200);
    const snap = s.runtime.snapshot();
    expect(await signAs("una@plant.example")).toBe(200);
    expect(
      s.runtime.db.get<{ person_id: string }>("SELECT person_id FROM node WHERE id = $id", {
        id: device.node_id,
      })?.person_id,
    ).toBe(una);

    await s.runtime.restore({ file: basename(snap.file), journal: true });

    expect(
      s.runtime.db.get<{ person_id: string }>("SELECT person_id FROM node WHERE id = $id", {
        id: device.node_id,
      })?.person_id,
    ).toBe(una);
    const hlc = new HybridClock(device.node_id, s.clock);
    const push = async (actorId: string) => {
      const now = s.clock.now();
      const op = await signOp(
        {
          op_id: ulid(now),
          hlc: hlc.send(),
          node_id: device.node_id,
          actor_id: actorId,
          entity: "location",
          entity_id: ulid(now),
          kind: "create",
          payload: { site_id: mainSiteId(s), name: `by ${actorId}`, created_at: 1, updated_at: 1 },
          schema_v: s.runtime.authority.policies.schema_v,
        },
        keys.privateKey,
      );
      return s.runtime.authority.push([op], { node_id: device.node_id });
    };
    // the live person acts through the device; the snapshot's person is refused
    expect((await push(una)).rejected).toEqual([]);
    expect((await push(tom)).rejected.map((r) => r.reason)).toEqual(["actor_mismatch"]);
  });
});
