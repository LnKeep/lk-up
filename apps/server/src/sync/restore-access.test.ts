// Contracts §128.1: a restore keeps the live access facts — devices, sessions, invites, reset
// links and passwords. What was ended after the snapshot stays ended; the administrator who
// restores stays signed in; a new PC of the same instance keeps what its snapshot holds.

import { copyFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Mailer, OutgoingEmail } from "./email.ts";
import { newDevice, SMTP } from "./second-factor-testkit.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  pairClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const TOM = { name: "Tom Technician", email: "tom@plant.example", password: "tom password 1" };

interface World {
  s: TestServer;
  sent: OutgoingEmail[];
}

async function world(): Promise<World> {
  const sent: OutgoingEmail[] = [];
  const mailer = (): Mailer => ({
    async send(message) {
      sent.push(message);
    },
    close() {},
  });
  const s = await createTestServer({
    emailMailer: mailer,
    publicUrl: "https://cmms.plant.example",
  });
  servers.push(s);
  s.runtime.email.saveSettings(SMTP);
  return { s, sent };
}

/** Tom, a technician with a password and an email, made by the server. */
async function makeTom(s: TestServer): Promise<string> {
  const res = await s.runtime.createPerson({
    name: TOM.name,
    role: "technician",
    email: TOM.email,
  });
  if (!("person_id" in res)) throw new Error(`person: ${JSON.stringify(res)}`);
  await s.runtime.setPassword(res.person_id, TOM.password);
  return res.person_id;
}

interface Signed {
  token: string;
  node_id: string;
  device: Awaited<ReturnType<typeof newDevice>>;
}

async function signInOn(
  s: TestServer,
  device: Awaited<ReturnType<typeof newDevice>>,
  password = TOM.password,
): Promise<Response> {
  return s.app.request("/api/sign-in", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login: TOM.email, password, node: device }),
  });
}

async function tomOnNewDevice(s: TestServer): Promise<Signed> {
  const device = await newDevice();
  const res = await signInOn(s, device);
  if (res.status !== 200) throw new Error(`sign-in: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { token: string };
  return { token: body.token, node_id: device.node_id, device };
}

const get = (s: TestServer, token: string, path: string): Promise<Response> | Response =>
  s.app.request(path, { headers: { Authorization: `Bearer ${token}` } });

/** What a device with this token hears today: the session and a pull. */
async function probe(
  s: TestServer,
  token: string,
): Promise<{ session: number; pull: number; error?: string }> {
  const session = await get(s, token, "/api/session");
  const pull = await get(s, token, "/sync/pull?since=0&cursor=0");
  const body = (await session.json().catch(() => ({}))) as { error?: string };
  return { session: session.status, pull: pull.status, error: body.error };
}

async function restore(s: TestServer, file: string, journal = true): Promise<void> {
  const res = await s.runtime.restore({ file: basename(file), journal });
  if ("ok" in res) throw new Error(`restore: ${res.status} ${res.error}`);
}

describe("a restore keeps the live access facts (contracts §128.1)", () => {
  it("1. a device revoked after the snapshot stays revoked (the attack)", async () => {
    const { s } = await world();
    const admin = await pairClient(s, FIRST_INVITE);
    await makeTom(s);
    const phone = await tomOnNewDevice(s);
    expect((await probe(s, phone.token)).session).toBe(200);
    const snap = s.runtime.snapshot();

    const revoked = await admin.fetch(`/api/admin/nodes/${phone.node_id}/revoke`, {
      method: "POST",
    });
    expect(revoked.status).toBeLessThan(300);
    const before = await probe(s, phone.token);
    expect(before.session).not.toBe(200);
    expect(before.pull).not.toBe(200);

    await restore(s, snap.file);

    // the old token and a pull with the device's key are refused as before the restore
    expect(await probe(s, phone.token)).toEqual(before);
    expect(
      s.runtime.db.get<{ revoked_at: number | null }>(
        "SELECT revoked_at FROM node WHERE id = $id",
        {
          id: phone.node_id,
        },
      )?.revoked_at,
    ).not.toBeNull();
    // and a password sign-in on it is refused
    const again = await signInOn(s, phone.device);
    expect(again.status).toBe(403);
    expect(((await again.json()) as { error: string }).error).toBe("node_revoked");
    // the administrator, signed in after the snapshot or not, is not affected
    expect((await admin.fetch("/api/session")).status).toBe(200);
  });

  it("2. a forgotten device stays forgotten", async () => {
    const { s } = await world();
    const admin = await pairClient(s, FIRST_INVITE);
    await makeTom(s);
    const phone = await tomOnNewDevice(s);
    const snap = s.runtime.snapshot();
    const forgot = await admin.fetch(`/api/admin/nodes/${phone.node_id}/forget`, {
      method: "POST",
    });
    expect(forgot.status).toBe(200);
    const before = await probe(s, phone.token);
    expect(before.error).toBe("node_forgotten");

    await restore(s, snap.file);

    expect(await probe(s, phone.token)).toEqual(before);
    const again = await signInOn(s, phone.device);
    expect(again.status).toBe(403);
    expect(((await again.json()) as { error: string }).error).toBe("node_forgotten");
  });

  it("3. a session signed out after the snapshot stays signed out", async () => {
    const { s } = await world();
    await makeTom(s);
    const phone = await tomOnNewDevice(s);
    const snap = s.runtime.snapshot();
    const out = await s.app.request("/api/session", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${phone.token}` },
    });
    expect(out.status).toBeLessThan(300);
    expect((await probe(s, phone.token)).session).toBe(401);

    await restore(s, snap.file);

    expect((await probe(s, phone.token)).session).toBe(401);
  });

  it("4. an administrator's «end session» and a password reset's sign-out stay", async () => {
    const { s, sent } = await world();
    const admin = await pairClient(s, FIRST_INVITE);
    const tomId = await makeTom(s);
    const ended = await tomOnNewDevice(s);
    const reset = await tomOnNewDevice(s);
    // a link asked for before the snapshot
    expect(
      (
        await s.app.request("/api/sign-in/forgot", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: TOM.email }),
        })
      ).status,
    ).toBe(202);
    await s.runtime.email.idle();
    const snap = s.runtime.snapshot();

    const sessionId = s.runtime.listSessions(tomId).find((x) => x.node_id === ended.node_id)?.id;
    expect(sessionId).toBeDefined();
    expect(
      (await admin.fetch(`/api/admin/sessions/${sessionId}`, { method: "DELETE" })).status,
    ).toBe(204);
    const link = /\/sign-in\/reset\?token=([A-Za-z0-9_-]+)/.exec(sent[0]?.text ?? "")?.[1];
    expect(link).toBeDefined();
    const done = await s.app.request("/api/sign-in/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: link, new_password: "a brand new password 2" }),
    });
    expect(done.status).toBe(204);
    expect((await probe(s, ended.token)).session).toBe(401);
    expect((await probe(s, reset.token)).session).toBe(401);

    await restore(s, snap.file);

    expect((await probe(s, ended.token)).session).toBe(401);
    expect((await probe(s, reset.token)).session).toBe(401);
  });

  it("5. the restoring administrator's session, opened after the snapshot, still works", async () => {
    const { s } = await world();
    const snap = s.runtime.snapshot();
    const admin = await pairClient(s, FIRST_INVITE);
    expect((await admin.fetch("/api/session")).status).toBe(200);

    await restore(s, snap.file);

    const session = await admin.fetch("/api/session");
    expect(session.status).toBe(200);
    expect(((await session.json()) as { epoch: string }).epoch).toBe(s.runtime.epoch);
  });

  it("6. a phone paired after the snapshot pulls in the new epoch", async () => {
    const { s } = await world();
    const first = await pairClient(s, FIRST_INVITE);
    const { code } = await inviteFor(first, "Mona Manager", "manager");
    const snap = s.runtime.snapshot();
    const later = await pairClient(s, code, "phone", "paired later");
    await later.sync();
    const epochBefore = s.runtime.epoch;

    await restore(s, snap.file);

    expect(s.runtime.epoch).not.toBe(epochBefore);
    const out = await later.sync();
    expect(out.boot ?? out.pull).toBeDefined();
    expect(later.node.epoch).toBe(s.runtime.epoch);
    expect((await later.fetch("/api/session")).status).toBe(200);
  });

  it("7. an invite used after the snapshot, or deleted after it, pairs nobody", async () => {
    const { s } = await world();
    const admin = await pairClient(s, FIRST_INVITE);
    const used = await inviteFor(admin, "Una Used", "technician");
    const deleted = await inviteFor(admin, "Dan Deleted", "technician");
    const snap = s.runtime.snapshot();

    await pairClient(s, used.code);
    const list = (await (await admin.fetch("/api/admin/invites")).json()) as {
      invites: { id: string; person_id: string }[];
    };
    const row = list.invites.find((i) => i.person_id === deleted.person_id);
    expect(row).toBeDefined();
    expect((await admin.fetch(`/api/admin/invites/${row?.id}`, { method: "DELETE" })).status).toBe(
      204,
    );

    await restore(s, snap.file);

    for (const code of [used.code, deleted.code]) {
      const res = await s.app.request("/api/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, node: await newDevice("phone", "again") }),
      });
      expect(res.status, code).toBe(403);
    }
  });

  it("8. a reset link used after the snapshot is refused", async () => {
    const { s, sent } = await world();
    await makeTom(s);
    await s.app.request("/api/sign-in/forgot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: TOM.email }),
    });
    await s.runtime.email.idle();
    const token = /\/sign-in\/reset\?token=([A-Za-z0-9_-]+)/.exec(sent[0]?.text ?? "")?.[1];
    expect(token).toBeDefined();
    const snap = s.runtime.snapshot();
    const use = (): Promise<Response> | Response =>
      s.app.request("/api/sign-in/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, new_password: "a brand new password 2" }),
      });
    expect((await use()).status).toBe(204);
    expect((await use()).status).toBe(400);

    await restore(s, snap.file);

    const again = await use();
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toBe("reset_link_invalid");
  });

  it("9. a password changed after the snapshot stays changed (Owner's decision 1)", async () => {
    const { s } = await world();
    const tomId = await makeTom(s);
    const snap = s.runtime.snapshot();
    await s.runtime.setPassword(tomId, "a newer password 3");

    await restore(s, snap.file);

    const old = await signInOn(s, await newDevice());
    expect(old.status).toBe(403);
    expect(((await old.json()) as { error: string }).error).toBe("bad_credentials");
    expect((await signInOn(s, await newDevice(), "a newer password 3")).status).toBe(200);
  });

  // Cases 10 and 11 guard against carrying too much: they also pass with the carry switched off.
  it("10. (guards over-carrying) a new PC of the same instance keeps the snapshot's sessions and devices", async () => {
    const { s } = await world();
    const admin = await pairClient(s, FIRST_INVITE);
    await makeTom(s);
    const live = await tomOnNewDevice(s);
    const revoked = await tomOnNewDevice(s);
    expect(
      (await admin.fetch(`/api/admin/nodes/${revoked.node_id}/revoke`, { method: "POST" })).status,
    ).toBeLessThan(300);
    const snap = s.runtime.snapshot();

    const fresh = await createTestServer({ instanceId: s.instanceId, instanceKey: s.instanceKey });
    servers.push(fresh);
    mkdirSync(fresh.runtime.snapshotDir, { recursive: true });
    copyFileSync(snap.file, join(fresh.runtime.snapshotDir, basename(snap.file)));
    await restore(fresh, snap.file);

    expect((await probe(fresh, live.token)).session).toBe(200);
    expect((await probe(fresh, admin.token)).session).toBe(200);
    expect((await probe(fresh, revoked.token)).session).not.toBe(200);
    expect((await signInOn(fresh, revoked.device)).status).toBe(403);
  });

  it("11. (guards over-carrying) without the journal, a person made after the snapshot is gone with their device and session, and the restore succeeds", async () => {
    const { s } = await world();
    const admin = await pairClient(s, FIRST_INVITE);
    const snap = s.runtime.snapshot();
    const tomId = await makeTom(s);
    const phone = await tomOnNewDevice(s);
    expect((await probe(s, phone.token)).session).toBe(200);
    expect(s.runtime.db.get("SELECT 1 AS x FROM person WHERE id = $p", { p: tomId })).toBeDefined();

    await restore(s, snap.file, false);

    expect(
      s.runtime.db.get("SELECT 1 AS x FROM person WHERE id = $p", { p: tomId }),
    ).toBeUndefined();
    expect(
      s.runtime.db.get("SELECT 1 AS x FROM node WHERE id = $id", { id: phone.node_id }),
    ).toBeUndefined();
    expect((await probe(s, phone.token)).session).toBe(401);
    expect(
      s.runtime.db.get("SELECT 1 AS x FROM session WHERE person_id = $p", { p: tomId }),
    ).toBeUndefined();
    // the administrator who restored stays signed in
    expect((await admin.fetch("/api/session")).status).toBe(200);
  });
});
