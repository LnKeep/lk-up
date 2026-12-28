import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ulid } from "@lkup/schema";
import { verifyReceipt } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { SqliteDriver } from "../db/driver.ts";
import { readJournal, scanExportedSeq } from "./journal.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
  woPayload,
} from "./testkit.ts";

const servers: TestServer[] = [];
async function server(opts: Parameters<typeof createTestServer>[0] = {}): Promise<TestServer> {
  const s = await createTestServer(opts);
  servers.push(s);
  return s;
}
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

/** Admin creates a work order and a comment on it and syncs; returns the work order id. */
async function createWoWithComment(s: TestServer, admin: TestClient): Promise<string> {
  const now = s.clock.now();
  const wo = await admin.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: woPayload(mainSiteId(s), now),
  });
  await admin.node.localWrite({
    entity: "comment",
    kind: "append",
    payload: {
      entity: "work_order",
      entity_id: wo.entity_id,
      body: "Checked the seal",
      by: admin.person_id,
      at: now,
    },
  });
  const out = await admin.sync();
  expect(out.push?.rejected).toEqual([]);
  return wo.entity_id;
}

describe("first run", () => {
  it("seeds org, site, person and membership through instance-signed ops and logs the invite", async () => {
    const s = await server();
    expect(s.logs).toContain(`first admin invite: ${FIRST_INVITE}`);
    const file = join(s.dir, "first-invite.txt");
    expect(readFileSync(file, "utf8").trim()).toBe(FIRST_INVITE);
    if (process.platform !== "win32") {
      expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
    }
    const db = s.runtime.db;
    // org, site, person, membership, and the site's storeroom (contracts §35)
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM ops")?.n).toBe(5);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM epochs")?.n).toBe(1);
    const org = db.get<{ name: string; _clocks: string; currency: string }>("SELECT * FROM org");
    expect(org?.name).toBe("LineKeeper Up");
    expect(org?.currency).toBe("USD");
    expect(Object.keys(JSON.parse(org?._clocks ?? "{}"))).toEqual(
      expect.arrayContaining(["name", "currency", "created_at", "updated_at"]),
    );
    const site = db.get<{ name: string; timezone: string; locale: string }>("SELECT * FROM site");
    expect(site).toMatchObject({
      name: "Main site",
      timezone: "America/Los_Angeles",
      locale: "en-US",
    });
    const membership = db.get<{ role: string }>("SELECT role FROM membership");
    expect(membership?.role).toBe("admin");
    const node = db.get<{ kind: string; person_id: string | null }>("SELECT * FROM node");
    expect(node).toMatchObject({ kind: "server", person_id: null });
    expect(s.runtime.authority.seq_high).toBe(5);
    const ops = db.all<{ actor_id: string; received_at: number | null }>("SELECT * FROM ops");
    for (const op of ops) {
      expect(op.actor_id).toBe("00000000000000000000000000");
      expect(op.received_at).toBeTypeOf("number");
    }
  });

  it("does not seed again on restart and forgets the invite file once the invite is used", async () => {
    const s = await server();
    const first = await s.reopen();
    servers.push(first);
    expect(first.runtime.authority.seq_high).toBe(5);
    expect(first.logs.filter((l) => l.startsWith("first admin invite:"))).toHaveLength(1);
    expect(existsSync(join(first.dir, "first-invite.txt"))).toBe(true);
    await pairClient(first, FIRST_INVITE);
    expect(existsSync(join(first.dir, "first-invite.txt"))).toBe(false);
  });

  it("replaces an expired first invite at a start while nobody has paired (contracts §198)", async () => {
    const s = await server();
    const file = join(s.dir, "first-invite.txt");
    // 29 days: still the same code after a restart
    s.clock.advance(29 * 24 * 60 * 60 * 1000);
    const early = await s.reopen();
    servers.push(early);
    expect(readFileSync(file, "utf8").trim()).toBe(FIRST_INVITE);
    // 31 days: the old code is refused, a restart writes a new one that pairs
    early.clock.advance(2 * 24 * 60 * 60 * 1000);
    const late = await early.reopen();
    servers.push(late);
    const renewed = readFileSync(file, "utf8").trim();
    expect(renewed).not.toBe(FIRST_INVITE);
    expect(late.logs).toContain(`first admin invite: ${renewed}`);
    if (process.platform !== "win32") {
      expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
    }
    expect(late.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM invite")?.n).toBe(1);
    expect(late.runtime.authority.seq_high).toBe(5);
    await expect(pairClient(late, FIRST_INVITE)).rejects.toThrow();
    await pairClient(late, renewed);
    expect(existsSync(file)).toBe(false);
  });

  it("imports the epoch of a phase-0 config.json once", async () => {
    const legacy = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const s = await server({ legacyEpoch: legacy });
    expect(s.runtime.epoch).toBe(legacy);
    expect(s.runtime.db.all("SELECT id FROM epochs")).toEqual([{ id: legacy }]);
    const again = await s.reopen();
    servers.push(again);
    expect(again.runtime.epoch).toBe(legacy);
  });

  it("generates a code when LKUP_FIRST_INVITE is unset", async () => {
    const s = await server({ firstInvite: undefined });
    const line = s.logs.find((l) => l.startsWith("first admin invite: "));
    expect(line).toMatch(/^first admin invite: [A-Z2-7]{4}-[A-Z2-7]{4}$/);
    const code = line?.slice("first admin invite: ".length) ?? "";
    const client = await pairClient(s, code.toLowerCase());
    expect(client.role).toBe("admin");
  });
});

describe("projection and restart", () => {
  it("writes the entity tables with _clocks and the counters from the same transaction", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const woId = await createWoWithComment(s, admin);
    const db = s.runtime.db;
    const wo = db.get<Record<string, unknown>>("SELECT * FROM work_order WHERE id = $id", {
      id: woId,
    });
    expect(wo).toMatchObject({ number: "WO-1", status: "open", title: "Pump leaking" });
    const clocks = JSON.parse(wo?._clocks as string) as Record<
      string,
      { hlc: string; op_id: string }
    >;
    expect(clocks.title?.op_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(clocks.title?.hlc).toHaveLength(45);
    expect(clocks.number?.op_id).toBe(clocks.title?.op_id);
    expect(db.get("SELECT value FROM counters WHERE name = 'work_order_number'")).toEqual({
      value: 1,
    });
    const comment = db.get<Record<string, unknown>>("SELECT * FROM comment");
    expect(comment).toMatchObject({
      entity: "work_order",
      entity_id: woId,
      body: "Checked the seal",
    });

    await admin.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "update",
      payload: { status: "in_progress", updated_at: s.clock.now() + 1 },
    });
    await admin.node.localWrite({
      entity: "work_order",
      entity_id: woId,
      kind: "delete",
      payload: { deleted_at: s.clock.now() + 2 },
    });
    const out = await admin.sync();
    expect(out.push?.rejected).toEqual([]);
    const after = db.get<Record<string, unknown>>("SELECT * FROM work_order WHERE id = $id", {
      id: woId,
    });
    expect(after).toMatchObject({ status: "in_progress", deleted_by: admin.person_id });
    expect(after?.deleted_at).toBe(s.clock.now() + 2);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM ops")?.n).toBe(5 + 4);
  });

  it("rejects an op whose foreign key points nowhere instead of failing the projection", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(s), s.clock.now(), {
        assignee_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      }),
    });
    const out = await admin.sync();
    expect(out.push?.rejected.map((r) => r.reason)).toEqual(["fk_missing: assignee_id"]);
    expect(s.runtime.authority.seq_high).toBe(6);
    expect(s.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM work_order")?.n).toBe(0);
  });

  it("a persist failure surfaces (exit(1) in production) and the DB stays consistent", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const woId = await createWoWithComment(s, admin);
    s.runtime.db.exec("DROP TABLE comment");
    await admin.node.localWrite({
      entity: "comment",
      kind: "append",
      payload: {
        entity: "work_order",
        entity_id: woId,
        body: "again",
        by: admin.person_id,
        at: s.clock.now(),
      },
    });
    const res = await admin.fetch("/sync/push", {
      method: "POST",
      body: JSON.stringify({ epoch: admin.node.epoch, ops: admin.node.pendingOps() }),
    });
    expect(res.status).toBe(500);
    expect(s.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM ops")?.n).toBe(7);
  });

  it("a restart rebuilds the same state, receipts, numbering and idempotency from lkup.db", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const woId = await createWoWithComment(s, admin);
    const before = s.runtime.authority.store.snapshot();
    const receipts = s.runtime.authority.log.map((e) => e.receipt);
    const nodeId = admin.node.node_id;

    const r = await s.reopen();
    servers.push(r);
    admin.server = r;
    expect(r.runtime.authority.seq_high).toBe(7);
    expect(r.runtime.authority.store.snapshot()).toEqual(before);
    expect(r.runtime.authority.log.map((e) => e.receipt)).toEqual(receipts);
    for (const receipt of r.runtime.authority.log.map((e) => e.receipt)) {
      expect(await verifyReceipt(receipt, r.instanceKey.publicKey)).toBe(true);
    }
    expect(r.runtime.authority.getNode(nodeId)?.actor_id).toBe(admin.person_id);
    expect(r.runtime.authority.getActor(admin.person_id)?.role).toBe("admin");

    // The session survives, a retry of the last push is answered with the original receipts,
    // and numbering continues.
    const retry = await admin.fetch("/sync/push", {
      method: "POST",
      body: JSON.stringify({
        epoch: r.runtime.epoch,
        ops: [...(admin.node.outboxes.get(admin.person_id)?.confirmed.values() ?? [])].map(
          (h) => h.op,
        ),
      }),
    });
    expect(retry.status).toBe(200);
    const body = (await retry.json()) as { receipts: unknown[]; seq_high: number };
    expect(body.receipts).toEqual(receipts.slice(5));
    expect(body.seq_high).toBe(7);
    await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(r), r.clock.now()),
    });
    const next = await admin.sync();
    expect(next.push?.receipts[0]?.result.assigned?.number).toBe("WO-2");
    expect(r.runtime.authority.store.get("work_order", woId)).toBeDefined();
  });
});

describe("actors", () => {
  it("derives role and sites from memberships and follows membership changes", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const tech = await inviteFor(admin, "Tom", "technician");
    const site = mainSiteId(s);
    expect(s.runtime.authority.getActor(tech.person_id)).toEqual({
      actor_id: tech.person_id,
      role: "technician",
      site_ids: [site],
      site_roles: { [site]: "technician" },
    });
    expect(s.runtime.authority.getActor("00000000000000000000000000")?.site_ids).toEqual([site]);
    const membership = s.runtime.db.get<{ id: string }>(
      "SELECT id FROM membership WHERE person_id = $p",
      { p: tech.person_id },
    );
    await s.runtime.instanceOps([
      {
        entity: "membership",
        entity_id: membership?.id ?? "",
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    // No membership left: last role kept, no sites (the adapter's rule), so the person can still
    // sync and receive the `forget`s for what they may no longer see.
    expect(s.runtime.authority.getActor(tech.person_id)).toEqual({
      actor_id: tech.person_id,
      role: "technician",
      site_ids: [],
      site_roles: {},
    });
    const client = await pairClient(s, tech.code);
    expect(client.site_ids).toEqual([]);
    const boot = await client.sync();
    // Contracts §127.1: a person without a site reads their own person row and nothing else — not
    // the org, not their own (soft-deleted) membership row.
    expect(boot.boot?.states.map((st) => st.entity).sort()).toEqual(["person"]);
  });
});

describe("a session of a person without a membership (contracts §118.3)", () => {
  it("has no role: an open admin session fails the admin gate at the next request and gets it back with a membership", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const adminRoute = () => admin.fetch("/api/admin/plant");
    // a gate on "manager and up" (the stop does not exist: past the gate it is 404, not 403)
    const managerRoute = () =>
      admin.fetch("/api/reliability/stops/01K0000000000000000000NONE/resolve", {
        method: "POST",
        body: JSON.stringify({}),
      });
    expect((await adminRoute()).status).toBe(200);
    expect((await managerRoute()).status).not.toBe(403);
    expect(s.runtime.roleOf(admin.person_id)).toBe("admin");
    const open = await admin.fetch("/api/session");
    expect(((await open.json()) as { role: string | null }).role).toBe("admin");

    // the last membership is removed while the session is open
    const membership = s.runtime.db.get<{ id: string }>(
      "SELECT id FROM membership WHERE person_id = $p",
      { p: admin.person_id },
    );
    s.clock.advance(1000);
    const removed = await s.runtime.instanceOps([
      {
        entity: "membership",
        entity_id: membership?.id ?? "",
        kind: "delete",
        payload: { deleted_at: s.clock.now() },
      },
    ]);
    expect(removed.rejected).toEqual([]);
    // the registry keeps the last role (so the person can sync and be told to forget), but a session
    // has none: `roleOf` is the one place that says whether a person has a role
    expect(s.runtime.authority.getActor(admin.person_id)?.role).toBe("admin");
    expect(s.runtime.roleOf(admin.person_id)).toBeNull();
    expect((await adminRoute()).status).toBe(403);
    expect((await managerRoute()).status).toBe(403);
    const closed = (await (await admin.fetch("/api/session")).json()) as {
      role: string | null;
      site_ids: string[];
    };
    expect(closed).toMatchObject({ role: null, site_ids: [] });
    // the device still syncs (it is told to forget what it may no longer see)
    expect((await admin.fetch("/sync/pull?since=0")).status).not.toBe(401);

    // a membership returns (a new one at another site: the removed row keeps its (person, site) key):
    // the same session is an admin again
    const other = ulid(s.clock.now());
    s.clock.advance(1000);
    const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
    const given = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: other,
        kind: "create",
        payload: {
          org_id: org,
          name: "Plant B",
          timezone: "UTC",
          locale: "en-US",
          currency: "USD",
          created_at: s.clock.now(),
          updated_at: s.clock.now(),
        },
      },
      {
        entity: "membership",
        entity_id: ulid(s.clock.now() + 1),
        kind: "create",
        payload: {
          person_id: admin.person_id,
          site_id: other,
          role: "admin",
          created_at: s.clock.now(),
          updated_at: s.clock.now(),
        },
      },
    ]);
    expect(given.rejected).toEqual([]);
    expect(s.runtime.roleOf(admin.person_id)).toBe("admin");
    expect((await adminRoute()).status).toBe(200);
    expect((await managerRoute()).status).not.toBe(403);
  });
});

describe("journal export", () => {
  it("appends {op, receipt} lines per epoch and day, resumes idempotently and reports the lag", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    await createWoWithComment(s, admin);
    const journal = s.runtime.journal;
    expect(journal.status(7)).toMatchObject({ exported_seq: 0, exported_at: null, lag_ops: 7 });
    expect(journal.exportNow()).toBe(7);
    expect(journal.exportNow()).toBe(0);
    const dir = join(s.dir, "backups", "journal", s.runtime.epoch);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}\.jsonl$/);
    const lines = readFileSync(join(dir, files[0] ?? ""), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(7);
    const entry = JSON.parse(lines[6] ?? "") as {
      op: { server_seq: number };
      receipt: { sig: string };
    };
    expect(entry.op.server_seq).toBe(7);
    expect(entry.receipt.sig).toBeTypeOf("string");
    expect(journal.status(7)).toMatchObject({
      exported_seq: 7,
      lag_ops: 0,
      exported_at: s.clock.now(),
    });
    const health = (await (await s.app.request("/api/health")).json()) as Record<string, unknown>;
    expect(health).toMatchObject({
      seq_high: 7,
      journal_exported_seq: 7,
      journal_exported_at: s.clock.now(),
    });

    // A restart scans the files: nothing is written twice; a torn last line is repaired.
    writeFileSync(join(dir, files[0] ?? ""), '{"op":{"server_seq":8', { flag: "a" });
    expect(scanExportedSeq(join(s.dir, "backups", "journal"), s.runtime.epoch)).toBe(7);
    const r = await s.reopen();
    servers.push(r);
    expect(r.runtime.journal.exportedSeq).toBe(7);
    expect(r.runtime.journal.exportedAt).toBe(s.clock.now());
    expect(r.runtime.journal.exportNow()).toBe(0);
    expect(readJournal(join(r.dir, "backups", "journal"), r.runtime.epoch)).toHaveLength(7);
  });
});

describe("snapshot and restore", () => {
  async function prepare(): Promise<{
    s: TestServer;
    admin: TestClient;
    file: string;
    beforeTail: string;
    wo1: string;
    wo2: string;
  }> {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const wo1 = await createWoWithComment(s, admin);
    const snap = s.runtime.snapshot();
    expect(existsSync(snap.file)).toBe(true);
    expect(snap).toMatchObject({ seq_high: 7, epoch: s.runtime.epoch });
    // Two more ops after the snapshot: a second work order and a status change.
    const wo2Op = await admin.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(s), s.clock.now(), { title: "Belt" }),
    });
    await admin.node.localWrite({
      entity: "work_order",
      entity_id: wo1,
      kind: "update",
      payload: { status: "in_progress", updated_at: s.clock.now() },
    });
    const out = await admin.sync();
    expect(out.push?.rejected).toEqual([]);
    expect(s.runtime.authority.seq_high).toBe(9);
    s.runtime.journal.exportNow();
    return {
      s,
      admin,
      file: snap.file,
      beforeTail: JSON.stringify(s.runtime.authority.store.snapshot()),
      wo1,
      wo2: wo2Op.entity_id,
    };
  }

  it("with the journal: nothing is lost, numbers are unchanged, clients see already_present", async () => {
    const { s, admin, file, beforeTail, wo1, wo2 } = await prepare();
    const oldEpoch = s.runtime.epoch;
    const res = await s.runtime.restore({ file, journal: true });
    expect("ok" in res).toBe(false);
    if ("ok" in res) return;
    expect(res).toMatchObject({ restored_from_epoch: oldEpoch, restored_seq: 7, replayed: 2 });
    expect(s.runtime.epoch).toBe(res.epoch);
    // The journal brought the whole tail back: no known gaps.
    expect(s.runtime.recoveryStatus()).toMatchObject({
      restored_from_epoch: oldEpoch,
      returned: 2,
      highest_returned: 9,
      known_gaps: { count: 0 },
    });
    expect(s.runtime.epochs.map((e) => e.id)).toEqual([oldEpoch, res.epoch]);
    expect(JSON.stringify(s.runtime.authority.store.snapshot())).toBe(beforeTail);
    expect(s.runtime.authority.store.get("work_order", wo2)?.fields.number).toBe("WO-2");
    expect(s.runtime.authority.store.get("work_order", wo1)?.fields.status).toBe("in_progress");
    expect(s.runtime.authority.seq_high).toBe(2);
    const db = s.runtime.db;
    expect(
      db.get<{ n: number }>("SELECT count(*) AS n FROM ops WHERE epoch_id = $e", { e: res.epoch })
        ?.n,
    ).toBe(2);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM work_order")?.n).toBe(2);
    expect(db.get("SELECT value FROM counters WHERE name = 'work_order_number'")).toEqual({
      value: 2,
    });
    // Health follows, the journal exporter restarted for the new epoch.
    const health = (await (await s.app.request("/api/health")).json()) as Record<string, unknown>;
    expect(health.epoch).toBe(res.epoch);
    expect(s.runtime.journal.epoch).toBe(res.epoch);
    // The client's next push is refused until it recovers; recovery finds everything present.
    await admin.node.localWrite({
      entity: "comment",
      kind: "append",
      payload: {
        entity: "work_order",
        entity_id: wo2,
        body: "after restore",
        by: admin.person_id,
        at: s.clock.now(),
      },
    });
    const out = await admin.sync();
    // The unsent comment travels in the recover payload's outbox and is validated there.
    expect(out.recovered).toMatchObject({
      restored: 0,
      already_present: 2,
      revalidated: { accepted: 1, rejected: 0 },
      known_gaps: { count: 0 },
    });
    expect(admin.node.epoch).toBe(res.epoch);
    expect(admin.node.pendingOps()).toEqual([]);
    expect(s.runtime.authority.seq_high).toBe(3);
    // A restart of the restored server replays both epochs in order.
    const r = await s.reopen();
    servers.push(r);
    expect(r.runtime.epochs.map((e) => e.id)).toEqual([oldEpoch, res.epoch]);
    // What came back is counted in memory: after a restart the count starts again.
    expect(r.runtime.recoveryStatus()).toMatchObject({ restored_seq: 7, returned: 0 });
    expect(r.runtime.authority.seq_high).toBe(3);
    expect(r.runtime.authority.store.snapshot()).toEqual(s.runtime.authority.store.snapshot());
  });

  it("without the journal: the tail is lost and the client brings it back through /sync/recover", async () => {
    const { s, admin, file, beforeTail, wo1, wo2 } = await prepare();
    const oldEpoch = s.runtime.epoch;
    expect(s.runtime.recoveryStatus(), "no restore yet").toBeNull();
    const res = await s.runtime.restore({ file, journal: false });
    if ("ok" in res) throw new Error(res.error);
    expect(res).toMatchObject({ restored_from_epoch: oldEpoch, restored_seq: 7, replayed: 0 });
    // Plan 4.3 item 7: the admin's readout before any device came back.
    expect(s.runtime.recoveryStatus()).toEqual({
      restored_from_epoch: oldEpoch,
      restored_seq: 7,
      returned: 0,
      highest_returned: null,
      known_gaps: { count: 0, ranges: [] },
    });
    expect(s.runtime.authority.seq_high).toBe(0);
    expect(s.runtime.authority.store.get("work_order", wo2)).toBeUndefined();
    expect(s.runtime.authority.store.get("work_order", wo1)?.fields.status).toBe("open");
    const out = await admin.sync();
    expect(out.recovered).toMatchObject({
      restored: 2,
      already_present: 0,
      revalidated: { accepted: 0, rejected: 0 },
    });
    expect(JSON.stringify(s.runtime.authority.store.snapshot())).toBe(beforeTail);
    expect(s.runtime.authority.store.get("work_order", wo2)?.fields.number).toBe("WO-2");
    expect(s.runtime.authority.seq_high).toBe(2);
    expect(admin.node.pendingOps()).toEqual([]);
    expect(admin.node.attention()).toEqual([]);
    // The two lost operations (#8, #9) came back from the device; nothing is missing below #9.
    expect(s.runtime.recoveryStatus()).toMatchObject({
      restored_seq: 7,
      returned: 2,
      highest_returned: 9,
      known_gaps: { count: 0, ranges: [] },
    });
  });

  it("a restart right after a restore with the journal off starts, keeps the data and seeds nothing again (contracts §126.5)", async () => {
    // The restored epoch is empty until an op arrives (`seq_high` 0) while the state, taken from the
    // snapshot, holds the whole plant. `seedIfEmpty` read the epoch's `seq_high` and seeded a second
    // organization and a second first invite — `UNIQUE invite.code_hash`, and the server did not come up.
    const { s, admin, file, wo1 } = await prepare();
    const count = (server: TestServer, table: string): number =>
      server.runtime.db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)?.n ?? -1;
    const tables = ["org", "site", "person", "membership", "invite", "node", "storeroom"];
    const seeded = s.logs.filter((l) => l.startsWith("seeded org")).length;
    expect(seeded).toBe(1);
    const res = await s.runtime.restore({ file, journal: false });
    if ("ok" in res) throw new Error(res.error);
    expect(s.runtime.authority.seq_high).toBe(0);
    const before = Object.fromEntries(tables.map((t) => [t, count(s, t)]));
    const state = JSON.stringify(s.runtime.authority.store.snapshot());

    // no op in between: the server restarts
    const r = await s.reopen();
    servers.push(r);
    expect(r.runtime.authority.seq_high).toBe(0);
    expect(Object.fromEntries(tables.map((t) => [t, count(r, t)]))).toEqual(before);
    expect(JSON.stringify(r.runtime.authority.store.snapshot())).toBe(state);
    expect(r.runtime.authority.store.get("work_order", wo1)?.fields.title).toBeDefined();
    expect(r.logs.filter((l) => l.startsWith("seeded org"))).toHaveLength(1);
    expect(r.logs.filter((l) => l.startsWith("first admin invite:"))).toHaveLength(1);
    expect([...r.runtime.authority.store.scan("org")]).toHaveLength(1);
    // the people still sign in: the restored server is the same plant
    admin.server = r;
    expect((await admin.fetch("/api/session")).status).toBe(200);

    // and a second restart of the still-empty epoch is no different
    const again = await r.reopen();
    servers.push(again);
    expect(Object.fromEntries(tables.map((t) => [t, count(again, t)]))).toEqual(before);
  });

  it("refuses a missing snapshot and one of another instance", async () => {
    const s = await server();
    expect(await s.runtime.restore({ file: "nope.db", journal: false })).toMatchObject({
      status: 404,
      error: "snapshot_not_found",
    });
    const other = await server();
    const snap = other.runtime.snapshot();
    // A copy of another instance's snapshot, put in this server's own snapshot directory (§128.2).
    mkdirSync(s.runtime.snapshotDir, { recursive: true });
    copyFileSync(snap.file, join(s.runtime.snapshotDir, "other-instance.db"));
    expect(await s.runtime.restore({ file: "other-instance.db", journal: false })).toMatchObject({
      status: 409,
      error: "instance_mismatch",
    });
    expect(s.runtime.restoring).toBe(false);
  });

  /** The runtime's own driver on a file, without the open PRAGMAs: the test alters a snapshot in place. */
  async function rawDriver(file: string): Promise<SqliteDriver> {
    if (typeof Bun !== "undefined") {
      return (await import("../db/bun-driver.ts")).createBunSqliteDriver(file);
    }
    return (await import("../db/node-driver.ts")).createBetterSqlite3Driver(file);
  }

  it("keeps the pre-restore database and rolls back when the snapshot cannot be loaded", async () => {
    const { s, admin, file, beforeTail } = await prepare();
    const oldEpoch = s.runtime.epoch;
    const seqBefore = s.runtime.authority.seq_high;
    // A snapshot whose log cannot be loaded (a torn payload): the swap must be undone.
    const snap = await rawDriver(file);
    snap.run("UPDATE ops SET payload = 'not json' WHERE server_seq = 3");
    snap.close();
    const res = await s.runtime.restore({ file, journal: false });
    expect(res).toMatchObject({ ok: false, status: 500, error: "restore_failed" });
    // The previous database is live again: same epoch, same log, same state, requests work.
    expect(s.runtime.restoring).toBe(false);
    expect(s.runtime.epoch).toBe(oldEpoch);
    expect(s.runtime.authority.seq_high).toBe(seqBefore);
    expect(JSON.stringify(s.runtime.authority.store.snapshot())).toBe(beforeTail);
    const boot = await s.runtime.authority.bootstrap({ node_id: admin.node.node_id });
    expect(boot.epoch).toBe(oldEpoch);
    expect(readdirSync(s.runtime.snapshotDir).filter((f) => f.startsWith("pre-restore-"))).toEqual(
      [],
    );
  });

  it("moves the replaced database aside as pre-restore-<iso>.db", async () => {
    const { s, file } = await prepare();
    const res = await s.runtime.restore({ file, journal: true });
    expect("ok" in res).toBe(false);
    const aside = readdirSync(s.runtime.snapshotDir).filter((f) => f.startsWith("pre-restore-"));
    expect(aside).toHaveLength(1);
  });
});
