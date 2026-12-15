// Contracts §25: the rules after each commit, through the real runtime — per kind, never the
// actor, instance-signed creates only the recipient pulls, `read_at` from the recipient's phone,
// nothing again on a restart, and the daily overdue sweep at 07:00 site time with one row per
// work order, person and day.

import { type Role, ulid } from "@lkup/schema";
import { ClientNode, type EditableState, generateKeyPair } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { digestIds } from "./digest.ts";
import { overdueNotificationId, siteClock } from "./notify-rules.ts";
import { SYSTEM_ACTOR_ID, serverPolicies } from "./policies.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

/** A phone on the server's manual clock, so the server and the phones agree on time. */
async function phone(s: TestServer, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(),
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
    role: Role;
    site_ids: string[];
  };
  node.signIn(body.person_id);
  return clientFor(s, node, body);
}

interface Plant {
  s: TestServer;
  site: string;
  admin: TestClient;
  manager: TestClient;
  tom: TestClient;
  olga: TestClient;
}

async function plant(opts: Parameters<typeof createTestServer>[0] = {}): Promise<Plant> {
  const s = await createTestServer(opts);
  servers.push(s);
  const admin = await phone(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const join = async (name: string, role: Role) =>
    phone(s, (await inviteFor(admin, name, role, site)).code);
  const manager = await join("Mia Manager", "manager");
  const tom = await join("Tom Tech", "technician");
  const olga = await join("Olga Operator", "operator");
  for (const c of [admin, manager, tom, olga]) await c.sync();
  return { s, site, admin, manager, tom, olga };
}

/** Pushes one local write and waits until the notifications it caused are committed. */
async function write(
  s: TestServer,
  client: TestClient,
  input: Parameters<ClientNode["localWrite"]>[0],
): Promise<string> {
  s.clock.advance(1000);
  const op = await client.node.localWrite(input);
  const out = await client.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
  await s.runtime.notifier.idle();
  return op.entity_id;
}

function notes(s: TestServer, personId?: string): EditableState[] {
  const out: EditableState[] = [];
  for (const st of s.runtime.authority.store.scan("notification")) {
    if (st.cls === "editable" && (personId === undefined || st.fields.person_id === personId)) {
      out.push(st);
    }
  }
  return out.sort((a, b) => a.entity_id.localeCompare(b.entity_id));
}

function kinds(s: TestServer, personId: string): string[] {
  return notes(s, personId).map((n) => String(n.fields.kind));
}

const woCreate = (site: string, extra: Record<string, unknown> = {}) => ({
  entity: "work_order",
  kind: "create" as const,
  payload: { site_id: site, title: "Pump leaking", status: "open", ...extra },
});

describe("notification rules (contracts §25)", () => {
  it("wo_assigned: the new assignee, never the one who assigned themselves; changes only", async () => {
    const { s, site, manager, tom, olga } = await plant();
    const wo = await write(
      s,
      manager,
      woCreate(site, { assignee_id: tom.person_id, priority: "high" }),
    );
    const [note] = notes(s, tom.person_id);
    expect(note?.fields).toMatchObject({
      kind: "wo_assigned",
      entity: "work_order",
      entity_id: wo,
      params: { number: "WO-1", title: "Pump leaking" },
      read_at: null,
    });
    expect(notes(s, manager.person_id)).toEqual([]);

    // a patch that leaves the assignee alone tells nobody; a new assignee is told
    await write(s, manager, {
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { priority: "critical" },
    });
    await write(s, manager, {
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { assignee_id: olga.person_id },
    });
    expect(kinds(s, tom.person_id)).toEqual(["wo_assigned"]);
    expect(kinds(s, olga.person_id)).toEqual(["wo_assigned"]);

    // a technician who assigns themselves hears nothing
    await write(s, tom, woCreate(site, { assignee_id: tom.person_id }));
    expect(kinds(s, tom.person_id)).toEqual(["wo_assigned"]);

    // every notification is instance-signed
    for (const n of notes(s)) {
      expect(
        s.runtime.db.get<{ actor_id: string }>(
          "SELECT actor_id FROM ops WHERE entity = 'notification' AND entity_id = $id",
          { id: n.entity_id },
        )?.actor_id,
      ).toBe(SYSTEM_ACTOR_ID);
    }
  });

  it("wo_done: the creator and the reporter of the request, not the one who finished it", async () => {
    const { s, site, manager, tom, olga } = await plant();
    const req = await write(s, olga, {
      entity: "request",
      kind: "create",
      payload: { site_id: site, title: "Belt noise", reporter_id: olga.person_id },
    });
    // the manager accepts it: a work order for Tom, the request accepted
    const wo = await write(
      s,
      manager,
      woCreate(site, { title: "Belt noise", assignee_id: tom.person_id, source_request_id: req }),
    );
    await write(s, manager, {
      entity: "request",
      entity_id: req,
      kind: "update",
      payload: {
        status: "accepted",
        work_order_id: wo,
        triaged_by: manager.person_id,
        triaged_at: s.clock.now(),
      },
    });
    expect(kinds(s, olga.person_id)).toEqual(["request_accepted"]);
    expect(notes(s, olga.person_id)[0]?.fields.params).toEqual({
      number: "REQ-1",
      title: "Belt noise",
      wo_number: "WO-1",
    });

    for (const status of ["in_progress", "done"]) {
      await write(s, tom, {
        entity: "work_order",
        entity_id: wo,
        kind: "update",
        payload: { status },
      });
    }
    const done = notes(s).filter((n) => n.fields.kind === "wo_done");
    expect(
      done.map((n) => [n.fields.person_id, n.fields.entity, n.fields.entity_id]).sort(),
    ).toEqual(
      [
        [manager.person_id, "work_order", wo],
        [olga.person_id, "request", req],
      ].sort(),
    );
    expect(kinds(s, tom.person_id)).toEqual(["wo_assigned"]);
  });

  it("wo_comment: the assignee, unless they wrote it; request_new: the site's managers and admins", async () => {
    const { s, site, admin, manager, tom, olga } = await plant();
    const wo = await write(s, manager, woCreate(site, { assignee_id: tom.person_id }));
    await write(s, manager, {
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: wo, body: "Parts are here" },
    });
    await write(s, tom, {
      entity: "comment",
      kind: "append",
      payload: { entity: "work_order", entity_id: wo, body: "On it" },
    });
    const comments = notes(s, tom.person_id).filter((n) => n.fields.kind === "wo_comment");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.fields.params).toEqual({
      number: "WO-1",
      title: "Pump leaking",
      by: "Mia Manager",
    });

    const req = await write(s, olga, {
      entity: "request",
      kind: "create",
      payload: {
        site_id: site,
        title: "Oil on the floor",
        priority: "critical",
        reporter_id: olga.person_id,
      },
    });
    for (const lead of [admin, manager]) {
      const n = notes(s, lead.person_id).find((x) => x.fields.kind === "request_new");
      expect(n?.fields).toMatchObject({
        entity: "request",
        entity_id: req,
        params: { number: "REQ-1", title: "Oil on the floor", priority: "critical" },
      });
    }
    expect(kinds(s, tom.person_id)).not.toContain("request_new");
    expect(kinds(s, olga.person_id)).toEqual([]);

    // an anonymous report through /report reaches the same people
    const res = await s.app.request("/api/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Door stuck" }),
    });
    expect(res.status).toBe(201);
    await s.runtime.notifier.idle();
    expect(kinds(s, manager.person_id).filter((k) => k === "request_new")).toHaveLength(2);
  });

  it("request_rejected: the reporter, with the reason", async () => {
    const { s, site, manager, olga } = await plant();
    const req = await write(s, olga, {
      entity: "request",
      kind: "create",
      payload: { site_id: site, title: "Squeak", reporter_id: olga.person_id },
    });
    await write(s, manager, {
      entity: "request",
      entity_id: req,
      kind: "update",
      payload: { status: "rejected", reject_reason: "Duplicate of REQ-0" },
    });
    expect(notes(s, olga.person_id).map((n) => n.fields)).toEqual([
      expect.objectContaining({
        kind: "request_rejected",
        params: { number: "REQ-1", title: "Squeak", reason: "Duplicate of REQ-0" },
      }),
    ]);
  });

  it("only the recipient pulls it and may set read_at; a restart tells nobody again", async () => {
    const { s, site, manager, tom } = await plant();
    const wo = await write(s, manager, woCreate(site, { assignee_id: tom.person_id }));
    await tom.sync();
    await manager.sync();
    const mine = [...tom.node.replica.scan("notification")];
    expect(mine).toHaveLength(1);
    expect(mine[0]?.fields.entity_id).toBe(wo);
    expect([...manager.node.replica.scan("notification")]).toEqual([]);

    const id = mine[0]?.entity_id ?? "";
    s.clock.advance(1000);
    const readAt = s.clock.now();
    await tom.node.localWrite({
      entity: "notification",
      entity_id: id,
      kind: "update",
      payload: { read_at: readAt },
    });
    expect((await tom.sync()).push?.accepted).toHaveLength(1);
    expect(s.runtime.authority.store.get("notification", id)?.fields.read_at).toBe(readAt);

    // someone else's phone cannot, and nobody creates one through sync
    await manager.node.localWrite({
      entity: "notification",
      entity_id: id,
      kind: "update",
      payload: { read_at: null },
    });
    await manager.node.localWrite({
      entity: "notification",
      kind: "create",
      payload: {
        person_id: tom.person_id,
        kind: "wo_assigned",
        entity: "work_order",
        entity_id: wo,
      },
    });
    const refused = (await manager.sync()).push?.rejected.map((r) => r.reason);
    expect(refused).toEqual([
      "only the recipient may update a notification",
      "notifications are created by the server only",
    ]);

    const before = notes(s).length;
    const again = await s.reopen();
    servers.push(again);
    await again.runtime.notifier.idle();
    expect(notes(again).length).toBe(before);
  });
});

describe("a work order's team (contracts §69.3)", () => {
  it("wo_team_assigned: the members who read it, not the assignee, the actor or an operator; a restore with the journal tells nobody again", async () => {
    const { s, site, admin, manager, tom, olga } = await plant();
    const snapshot = s.runtime.snapshot();
    const tia = await phone(s, (await inviteFor(admin, "Tia Tech", "technician", site)).code);
    await tia.sync();
    const team = await write(s, manager, {
      entity: "team",
      kind: "create",
      payload: {
        site_id: site,
        name: "Mechanics",
        member_ids: [tom.person_id, tia.person_id, olga.person_id, manager.person_id],
        lead_id: tom.person_id,
      },
    });
    const wo = await write(
      s,
      manager,
      woCreate(site, { assignee_id: tom.person_id, team_id: team }),
    );
    expect(kinds(s, tom.person_id)).toEqual(["wo_assigned"]);
    expect(kinds(s, tia.person_id)).toEqual(["wo_team_assigned"]);
    expect(notes(s, tia.person_id)[0]?.fields).toMatchObject({
      entity: "work_order",
      entity_id: wo,
      params: { number: "WO-1", title: "Pump leaking", team: "Mechanics", by: "Mia Manager" },
    });
    expect(kinds(s, olga.person_id)).toEqual([]);
    expect(kinds(s, manager.person_id)).toEqual([]);

    // another field tells nobody; another team tells its members; the helpers stay as they were
    await write(s, manager, {
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { priority: "critical" },
    });
    const other = await write(s, manager, {
      entity: "team",
      kind: "create",
      payload: { site_id: null, name: "Electricians", member_ids: [tia.person_id, tom.person_id] },
    });
    await write(s, manager, {
      entity: "work_order",
      entity_id: wo,
      kind: "update",
      payload: { team_id: other },
    });
    expect(kinds(s, tia.person_id)).toEqual(["wo_team_assigned", "wo_team_assigned"]);
    expect(kinds(s, tom.person_id)).toEqual(["wo_assigned"]);
    const count = notes(s).length;

    // contracts §1: a restore re-commits the journal through recovery, silently
    s.runtime.journal.exportNow();
    const restored = await s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await s.runtime.notifier.idle();
    expect(notes(s).length).toBe(count);
    expect(kinds(s, tia.person_id)).toEqual(["wo_team_assigned", "wo_team_assigned"]);
  });
});

describe("overdue sweep (contracts §25)", () => {
  /** The first instant after `from` at `hh:mm` in the site's zone (minute steps). */
  function nextLocal(from: number, zone: string, hh: number, mm: number): number {
    let t = Math.ceil(from / 60_000) * 60_000;
    for (let i = 0; i < 2 * 24 * 60; i++, t += 60_000) {
      if (siteClock(t, zone).minutes === hh * 60 + mm) return t;
    }
    throw new Error("no such minute");
  }

  it("at 07:00 site time: the assignee and the site's managers, once per work order and day", async () => {
    const { s, site, admin, manager, tom } = await plant();
    const zone = "America/Los_Angeles"; // the test server seeds its site there
    const late = await write(
      s,
      manager,
      woCreate(site, {
        title: "Grease the press",
        assignee_id: tom.person_id,
        due_at: s.clock.now() - 1000,
      }),
    );
    // not overdue: due later, finished, or without a due date
    await write(s, manager, woCreate(site, { due_at: s.clock.now() + 7 * 86_400_000 }));
    await write(s, manager, woCreate(site, { title: "No date", assignee_id: tom.person_id }));
    const before = notes(s).length;

    s.clock.set(nextLocal(s.clock.now() + 3_600_000, zone, 6, 59));
    expect(await s.runtime.notifier.runOverdue()).toBe(0);

    s.clock.advance(60_000); // 07:00
    expect(await s.runtime.notifier.runOverdue()).toBe(3);
    const overdue = notes(s).filter((n) => n.fields.kind === "wo_overdue");
    expect(overdue.map((n) => n.fields.person_id).sort()).toEqual(
      [admin.person_id, manager.person_id, tom.person_id].sort(),
    );
    const date = siteClock(s.clock.now(), zone).date;
    expect(overdue.map((n) => n.entity_id).sort()).toEqual(
      [admin, manager, tom].map((p) => overdueNotificationId(late, p.person_id, date)).sort(),
    );
    expect(overdue[0]?.fields).toMatchObject({
      entity: "work_order",
      entity_id: late,
      params: { number: "WO-1", title: "Grease the press" },
    });
    expect(notes(s).length).toBe(before + 3);

    // the same day again, and after a restart: nothing new
    s.clock.advance(3_600_000);
    expect(await s.runtime.notifier.runOverdue()).toBe(0);
    const again = await s.reopen();
    servers.push(again);
    expect(await again.runtime.notifier.runOverdue()).toBe(0);
    expect(notes(again).length).toBe(before + 3);

    // the next day: once more
    again.clock.set(nextLocal(again.clock.now(), zone, 7, 5));
    expect(await again.runtime.notifier.runOverdue()).toBe(3);
  });

  it("a finished work order stops being overdue", async () => {
    const { s, site, manager, tom } = await plant();
    const wo = await write(
      s,
      manager,
      woCreate(site, { assignee_id: tom.person_id, due_at: s.clock.now() - 1000 }),
    );
    for (const status of ["in_progress", "done"]) {
      await write(s, tom, {
        entity: "work_order",
        entity_id: wo,
        kind: "update",
        payload: { status },
      });
    }
    s.clock.set(nextLocal(s.clock.now() + 3_600_000, "America/Los_Angeles", 8, 0));
    expect(await s.runtime.notifier.runOverdue()).toBe(0);
  });
});

describe("the daily digest (contracts §73.1)", () => {
  /** The first instant after `from` at `hh:mm` in `zone` (minute steps). */
  function nextLocal(from: number, zone: string, hh: number, mm: number): number {
    let t = Math.ceil(from / 60_000) * 60_000;
    for (let i = 0; i < 2 * 24 * 60; i++, t += 60_000) {
      if (siteClock(t, zone).minutes === hh * 60 + mm) return t;
    }
    throw new Error("no such minute");
  }
  const LA = "America/Los_Angeles"; // the test server seeds its site there
  const TOKYO = "Asia/Tokyo";

  /** A second site in Tokyo with Bea its manager, and Mia (manager on A) a technician there. */
  async function twoZones() {
    const p = await plant();
    const { s, admin, manager } = p;
    const org = (await (await admin.fetch("/api/admin/plant")).json()) as { org: { id: string } };
    s.clock.advance(1000);
    const now = s.clock.now();
    const siteB = ulid(now);
    const seeded = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: siteB,
        kind: "create",
        payload: {
          org_id: org.org.id,
          name: "Tokyo",
          timezone: TOKYO,
          locale: "en-US",
          currency: "USD",
          created_at: now,
          updated_at: now,
        },
      },
      {
        entity: "membership",
        entity_id: ulid(now + 1),
        kind: "create",
        payload: {
          person_id: manager.person_id,
          site_id: siteB,
          role: "technician",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    expect(seeded.rejected).toEqual([]);
    const bea = await phone(s, (await inviteFor(admin, "Bea Manager", "manager", siteB)).code);
    await bea.sync();
    return { ...p, siteB, bea };
  }

  function digests(s: TestServer): EditableState[] {
    return notes(s).filter((n) => n.fields.kind === "daily_digest");
  }

  it("once per site day at 07:00 in each site's zone, to the managers and admins at that site; derived ids survive a restart", async () => {
    const { s, site, siteB, admin, manager, bea } = await twoZones();
    await write(s, manager, woCreate(site, { due_at: s.clock.now() - 1000 }));
    await write(s, bea, woCreate(siteB));

    // 00:30 in Tokyo = 08:30 in Los Angeles: A's digest, not B's yet
    s.clock.set(nextLocal(s.clock.now() + 3_600_000, TOKYO, 0, 30));
    expect(siteClock(s.clock.now(), LA).minutes).toBeGreaterThanOrEqual(7 * 60);
    expect(await s.runtime.notifier.runDigest()).toBe(2);
    await s.runtime.notifier.idle();
    const dateA = siteClock(s.clock.now(), LA).date;
    expect(
      digests(s)
        .map((n) => n.entity_id)
        .sort(),
    ).toEqual([admin, manager].map((p) => digestIds(site, dateA, p.person_id).notification).sort());
    expect(digests(s)[0]?.fields).toMatchObject({
      entity: "site",
      entity_id: site,
      params: { open: 1, overdue: 1, date: dateA },
    });
    expect(await s.runtime.notifier.runDigest()).toBe(0);

    // 07:00 in Tokyo: B's digest for Bea only — Mia is a technician there; A not again today
    s.clock.set(nextLocal(s.clock.now(), TOKYO, 7, 0));
    expect(siteClock(s.clock.now(), LA).date).toBe(dateA);
    expect(await s.runtime.notifier.runDigest()).toBe(1);
    await s.runtime.notifier.idle();
    const dateB = siteClock(s.clock.now(), TOKYO).date;
    const forB = digests(s).filter((n) => n.fields.entity_id === siteB);
    expect(forB.map((n) => [n.entity_id, n.fields.person_id])).toEqual([
      [digestIds(siteB, dateB, bea.person_id).notification, bea.person_id],
    ]);
    expect(digests(s).filter((n) => n.fields.person_id === manager.person_id)).toHaveLength(1);

    // a restart the same day writes nothing new; the next day in Los Angeles, A once more
    const count = digests(s).length;
    const again = await s.reopen();
    servers.push(again);
    expect(await again.runtime.notifier.runDigest()).toBe(0);
    expect(digests(again)).toHaveLength(count);
    again.clock.set(nextLocal(again.clock.now(), LA, 7, 5));
    expect(await again.runtime.notifier.runDigest()).toBe(2);
  });

  it("a site with nothing to count sends nothing; muted sends nothing; a restore with the journal tells nobody again", async () => {
    const { s, site, manager, tom } = await plant();
    s.clock.set(nextLocal(s.clock.now() + 3_600_000, LA, 7, 30));
    expect(await s.runtime.notifier.runDigest()).toBe(0);
    expect(digests(s)).toEqual([]);

    // the next day there is work: muted (a history import) says nothing and does not use the day up
    const snapshot = s.runtime.snapshot();
    await write(s, manager, woCreate(site, { assignee_id: tom.person_id }));
    s.clock.set(nextLocal(s.clock.now(), LA, 7, 30));
    s.runtime.notifier.mute(true);
    expect(await s.runtime.notifier.runDigest()).toBe(0);
    s.runtime.notifier.mute(false);
    expect(await s.runtime.notifier.runDigest()).toBe(2);
    await s.runtime.notifier.idle();
    const count = notes(s).length;

    // contracts §1: a restore re-commits the journal through recovery, silently
    s.runtime.journal.exportNow();
    const restored = await s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await s.runtime.notifier.idle();
    expect(notes(s).length).toBe(count);
    expect(await s.runtime.notifier.runDigest()).toBe(0);
    expect(notes(s).length).toBe(count);
  });
});

describe("certification reminders (contracts §87.2)", () => {
  /** The first instant after `from` at `hh:mm` Los Angeles time (the test server's site). */
  function nextLa(from: number, hh: number, mm: number): number {
    let t = Math.ceil(from / 60_000) * 60_000;
    for (let i = 0; i < 2 * 24 * 60; i++, t += 60_000) {
      if (siteClock(t, "America/Los_Angeles").minutes === hh * 60 + mm) return t;
    }
    throw new Error("no such minute");
  }
  const day = (ms: number, plus: number) =>
    siteClock(ms + plus * 86_400_000, "America/Los_Angeles").date;
  const reminders = (s: TestServer) =>
    notes(s).filter((n) => n.fields.kind === "certification_expiring");

  it("at 07:00 the person and the site's managers and admins are told once; a restart and the next day say nothing again", async () => {
    const { s, admin, manager, tom } = await plant();
    const skill = await write(s, manager, {
      entity: "skill",
      kind: "create",
      payload: { site_id: null, name: "Forklift" },
    });
    s.clock.set(nextLa(s.clock.now() + 3_600_000, 7, 30));
    const cert = await write(s, manager, {
      entity: "person_certification",
      kind: "create",
      payload: { person_id: tom.person_id, skill_id: skill, valid_until: day(s.clock.now(), 10) },
    });
    expect(await s.runtime.notifier.runCertExpiry()).toBe(3);
    await s.runtime.notifier.idle();
    expect(
      reminders(s)
        .map((n) => n.fields.person_id)
        .sort(),
    ).toEqual([admin.person_id, manager.person_id, tom.person_id].sort());
    const own = reminders(s).find((n) => n.fields.person_id === tom.person_id);
    expect(own?.fields).toMatchObject({ entity: "person", entity_id: tom.person_id });
    expect(own?.fields.params).not.toHaveProperty("name");
    // Tom pulls his own reminder and his certificate; nobody else's
    await tom.sync();
    expect(tom.node.get("person_certification", cert)).toBeDefined();
    expect(await s.runtime.notifier.runCertExpiry()).toBe(0);

    // a restart the same day and the next day write nothing new
    const again = await s.reopen();
    servers.push(again);
    expect(await again.runtime.notifier.runCertExpiry()).toBe(0);
    again.clock.set(nextLa(again.clock.now(), 7, 5));
    expect(await again.runtime.notifier.runCertExpiry()).toBe(0);
    expect(reminders(again)).toHaveLength(3);
  });

  it("muted says nothing; a restore with the journal tells nobody again", async () => {
    const { s, manager, tom } = await plant();
    const skill = await write(s, manager, {
      entity: "skill",
      kind: "create",
      payload: { site_id: null, name: "Welding" },
    });
    const snapshot = s.runtime.snapshot();
    s.clock.set(nextLa(s.clock.now() + 3_600_000, 7, 30));
    await write(s, manager, {
      entity: "person_certification",
      kind: "create",
      payload: { person_id: tom.person_id, skill_id: skill, valid_until: day(s.clock.now(), 3) },
    });
    s.runtime.notifier.mute(true);
    expect(await s.runtime.notifier.runCertExpiry()).toBe(0);
    s.runtime.notifier.mute(false);
    expect(await s.runtime.notifier.runCertExpiry()).toBe(3);
    await s.runtime.notifier.idle();
    const count = notes(s).length;
    s.runtime.journal.exportNow();
    const restored = await s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await s.runtime.notifier.idle();
    expect(notes(s).length).toBe(count);
    expect(await s.runtime.notifier.runCertExpiry()).toBe(0);
    expect(notes(s).length).toBe(count);
  });
});

describe("vendor document reminders (contracts §101.7)", () => {
  /** The first instant after `from` at `hh:mm` Los Angeles time (the test server's site). */
  function nextLa(from: number, hh: number, mm: number): number {
    let t = Math.ceil(from / 60_000) * 60_000;
    for (let i = 0; i < 2 * 24 * 60; i++, t += 60_000) {
      if (siteClock(t, "America/Los_Angeles").minutes === hh * 60 + mm) return t;
    }
    throw new Error("no such minute");
  }
  const day = (ms: number, plus: number) =>
    siteClock(ms + plus * 86_400_000, "America/Los_Angeles").date;
  const reminders = (s: TestServer) =>
    notes(s).filter((n) => n.fields.kind === "vendor_document_expiring");

  it("at 07:00 the site's managers and admins are told once; a restart, the next day and a technician say nothing; a moved date is new", async () => {
    const { s, site, admin, manager, tom } = await plant();
    const vendor = await write(s, manager, {
      entity: "vendor",
      kind: "create",
      payload: { site_id: site, name: "Acme Electric" },
    });
    s.clock.set(nextLa(s.clock.now() + 3_600_000, 7, 30));
    await write(s, manager, {
      entity: "vendor_document",
      kind: "create",
      payload: {
        site_id: site,
        vendor_id: vendor,
        kind: "insurance",
        title: "Certificate of insurance",
        valid_until: day(s.clock.now(), 10),
      },
    });
    expect(await s.runtime.notifier.runVendorDocs()).toBe(2);
    await s.runtime.notifier.idle();
    expect(
      reminders(s)
        .map((n) => n.fields.person_id)
        .sort(),
    ).toEqual([admin.person_id, manager.person_id].sort());
    expect(reminders(s)[0]?.fields).toMatchObject({ entity: "vendor", entity_id: vendor });
    expect(reminders(s).some((n) => n.fields.person_id === tom.person_id)).toBe(false);
    expect(await s.runtime.notifier.runVendorDocs()).toBe(0);

    // a restart the same day and the next day write nothing new
    const again = await s.reopen();
    servers.push(again);
    expect(await again.runtime.notifier.runVendorDocs()).toBe(0);
    again.clock.set(nextLa(again.clock.now(), 7, 5));
    expect(await again.runtime.notifier.runVendorDocs()).toBe(0);
    expect(reminders(again)).toHaveLength(2);
  });

  it("a moved date is a new reminder the next morning", async () => {
    const { s, site, manager } = await plant();
    const vendor = await write(s, manager, {
      entity: "vendor",
      kind: "create",
      payload: { site_id: site, name: "Acme Electric" },
    });
    s.clock.set(nextLa(s.clock.now() + 3_600_000, 7, 30));
    const doc = await write(s, manager, {
      entity: "vendor_document",
      kind: "create",
      payload: {
        site_id: site,
        vendor_id: vendor,
        kind: "insurance",
        title: "Certificate of insurance",
        valid_until: day(s.clock.now(), 10),
      },
    });
    expect(await s.runtime.notifier.runVendorDocs()).toBe(2);
    await s.runtime.notifier.idle();
    await write(s, manager, {
      entity: "vendor_document",
      entity_id: doc,
      kind: "update",
      payload: { valid_until: day(s.clock.now(), 12) },
    });
    expect(await s.runtime.notifier.runVendorDocs()).toBe(0);
    s.clock.set(nextLa(s.clock.now(), 7, 5));
    expect(await s.runtime.notifier.runVendorDocs()).toBe(2);
    await s.runtime.notifier.idle();
    expect(reminders(s)).toHaveLength(4);
  });

  it("muted says nothing; a restore with the journal tells nobody again", async () => {
    const { s, site, manager } = await plant();
    const vendor = await write(s, manager, {
      entity: "vendor",
      kind: "create",
      payload: { site_id: site, name: "Bolt Co" },
    });
    const snapshot = s.runtime.snapshot();
    s.clock.set(nextLa(s.clock.now() + 3_600_000, 7, 30));
    await write(s, manager, {
      entity: "vendor_document",
      kind: "create",
      payload: {
        site_id: site,
        vendor_id: vendor,
        kind: "license",
        title: "Electrical licence",
        valid_until: day(s.clock.now(), 3),
      },
    });
    s.runtime.notifier.mute(true);
    expect(await s.runtime.notifier.runVendorDocs()).toBe(0);
    s.runtime.notifier.mute(false);
    expect(await s.runtime.notifier.runVendorDocs()).toBe(2);
    await s.runtime.notifier.idle();
    const count = notes(s).length;
    s.runtime.journal.exportNow();
    const restored = await s.runtime.restore({ file: snapshot.file, journal: true });
    expect("epoch" in restored).toBe(true);
    await s.runtime.notifier.idle();
    expect(notes(s).length).toBe(count);
    expect(await s.runtime.notifier.runVendorDocs()).toBe(0);
    expect(notes(s).length).toBe(count);
  });
});
