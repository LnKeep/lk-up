import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PullResult } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { DAY_MS, pruneJournalFiles, Retention, type RetentionReport } from "./retention.ts";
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

async function createWo(
  s: TestServer,
  admin: TestClient,
  title: string,
): Promise<{ id: string; op_id: string }> {
  const op = await admin.node.localWrite({
    entity: "work_order",
    kind: "create",
    payload: woPayload(mainSiteId(s), s.clock.now(), { title }),
  });
  const out = await admin.sync();
  expect(out.push?.rejected).toEqual([]);
  return { id: op.entity_id, op_id: op.op_id };
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Moves the clock in steps short enough to keep the 30-day sliding sessions of `clients` alive. */
async function advanceDays(s: TestServer, days: number, clients: TestClient[]): Promise<void> {
  let left = days;
  while (left > 0) {
    const step = Math.min(25, left);
    s.clock.advance(step * DAY_MS);
    left -= step;
    for (const c of clients) expect((await c.fetch("/api/session")).status).toBe(200);
  }
}
const opsSeqs = (s: TestServer) =>
  s.runtime.db.all<{ server_seq: number }>("SELECT server_seq FROM ops ORDER BY server_seq");

describe("retention (contracts §11)", () => {
  it("prunes exported ops older than the window, restarts from floor + tail, answers log_pruned below the floor", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    // seeds 1-5 (the site's storeroom is the fifth, contracts §35); the technician's person +
    // membership 6-7; a work order 8; the technician has confirmed everything up to 7 when the
    // log is pruned.
    const tech = await pairClient(s, (await inviteFor(admin, "Tom", "technician")).code);
    await tech.sync();
    expect(tech.node.confirmed_seq).toBe(7);
    const wo1 = await createWo(s, admin, "Pump");
    const t0 = s.clock.now();
    expect(s.runtime.journal.exportNow()).toBe(8);
    await advanceDays(s, 181, [admin, tech]);
    const wo2 = await createWo(s, admin, "Belt");
    expect(s.runtime.journal.exportNow()).toBe(1);
    const journalDir = join(s.dir, "backups", "journal", s.runtime.epoch);
    expect(readdirSync(journalDir).sort()).toEqual([
      `${day(t0)}.jsonl`,
      `${day(s.clock.now())}.jsonl`,
    ]);
    const before = s.runtime.authority.store.snapshot();

    const report = s.runtime.retention.runNow();
    expect(report).toEqual({ journal_files_deleted: 1, log_floor_seq: 8, ops_pruned: 8 });
    expect(readdirSync(journalDir)).toEqual([`${day(s.clock.now())}.jsonl`]);
    expect(opsSeqs(s)).toEqual([{ server_seq: 9 }]);
    expect(s.runtime.db.get("SELECT epoch_id, seq, created_at FROM log_floor")).toEqual({
      epoch_id: s.runtime.epoch,
      seq: 8,
      created_at: s.clock.now(),
    });
    expect(s.runtime.authority.floor_seq).toBe(8);
    expect(s.runtime.authority.log.map((e) => e.op.server_seq)).toEqual([9]);
    expect(s.runtime.authority.store.snapshot()).toEqual(before);
    expect(s.runtime.authority.receiptOf(wo1.op_id)).toBeUndefined();
    expect(s.runtime.authority.receiptOf(wo2.op_id)).toBeDefined();
    const health = (await (await s.app.request("/api/health")).json()) as Record<string, unknown>;
    expect(Object.keys(health).slice(-2)).toEqual(["log_floor_seq", "min_client_version"]);
    expect(health.log_floor_seq).toBe(8);
    expect(await (await admin.fetch("/api/admin/journal")).json()).toEqual({
      exported_seq: 9,
      exported_at: s.clock.now(),
      seq_high: 9,
      lag_ops: 0,
      log_floor_seq: 8,
    });
    // A second pass finds nothing new.
    expect(s.runtime.retention.runNow()).toEqual({
      journal_files_deleted: 0,
      log_floor_seq: 8,
      ops_pruned: 0,
    });

    // Below the floor the log is gone: 409 log_pruned; at the floor the tail comes back.
    const below = await admin.fetch("/sync/pull?since=7&cursor=0");
    expect(below.status).toBe(409);
    expect(await below.json()).toEqual({ code: "log_pruned" });
    const at = await admin.fetch("/sync/pull?since=8&cursor=0");
    expect(at.status).toBe(200);
    expect(((await at.json()) as PullResult).ops.map((o) => o.server_seq)).toEqual([9]);
    // The technician (confirmed 7) bootstraps instead and ends up with the whole state.
    const techOut = await tech.sync();
    expect(techOut.pull).toBeUndefined();
    expect(techOut.boot?.seq_high).toBe(9);
    expect(tech.node.get("work_order", wo1.id)?.fields.title).toBe("Pump");
    expect(tech.node.get("work_order", wo2.id)?.fields.number).toBe("WO-2");

    // A restart rebuilds from the floor plus the tail: same state, same floor, numbering continues,
    // the exporter resumes above the floor.
    const r = await s.reopen();
    servers.push(r);
    admin.server = r;
    // (the webhooks' cursor was behind the floor: the follower's gap line comes after this one, §116.4)
    expect(r.logs.filter((line) => /ops replayed/.test(line)).at(-1)).toMatch(
      /1 ops replayed, seq_high 9, log floor 8$/,
    );
    expect(r.runtime.authority.seq_high).toBe(9);
    expect(r.runtime.authority.floor_seq).toBe(8);
    expect(r.runtime.authority.store.snapshot()).toEqual(before);
    expect(r.runtime.authority.log.map((e) => e.op.server_seq)).toEqual([9]);
    expect(r.runtime.authority.receiptOf(wo2.op_id)).toBeDefined();
    expect(r.runtime.journal.exportedSeq).toBe(9);
    const wo3 = await createWo(r, admin, "Motor");
    expect(r.runtime.authority.store.get("work_order", wo3.id)?.fields.number).toBe("WO-3");
    expect(r.runtime.journal.exportNow()).toBe(1);
    expect(r.runtime.retention.runNow().log_floor_seq).toBe(8);
  });

  it("restores a snapshot that carries a log_floor row and restarts the restored server", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const wo1 = await createWo(s, admin, "Pump");
    s.runtime.journal.exportNow();
    await advanceDays(s, 181, [admin]);
    const wo2 = await createWo(s, admin, "Belt");
    s.runtime.journal.exportNow();
    expect(s.runtime.retention.runNow().log_floor_seq).toBe(6);
    const snap = s.runtime.snapshot();
    expect(snap.seq_high).toBe(7);
    const wo3 = await createWo(s, admin, "Motor");
    const oldEpoch = s.runtime.epoch;
    const beforeRestore = s.runtime.authority.store.snapshot();

    const res = await s.runtime.restore({ file: snap.file, journal: false });
    if ("ok" in res) throw new Error(res.error);
    expect(res).toMatchObject({ restored_from_epoch: oldEpoch, restored_seq: 7, replayed: 0 });
    // The old epoch's floor contributed its states; nothing of the new epoch is pruned.
    expect(s.runtime.authority.seq_high).toBe(0);
    expect(s.runtime.authority.floor_seq).toBe(0);
    expect(s.runtime.authority.store.get("work_order", wo1.id)?.fields.number).toBe("WO-1");
    expect(s.runtime.authority.store.get("work_order", wo2.id)?.fields.number).toBe("WO-2");
    expect(s.runtime.authority.store.get("work_order", wo3.id)).toBeUndefined();
    const health = (await (await s.app.request("/api/health")).json()) as Record<string, unknown>;
    expect(health.log_floor_seq).toBe(0);
    // The client brings the lost tail back through recover; numbers are unchanged.
    const out = await admin.sync();
    expect(out.recovered).toMatchObject({ restored: 1, already_present: 0 });
    expect(s.runtime.authority.store.get("work_order", wo3.id)?.fields.number).toBe("WO-3");
    expect(s.runtime.authority.store.snapshot()).toEqual(beforeRestore);
    const wo4 = await createWo(s, admin, "Valve");
    expect(s.runtime.authority.store.get("work_order", wo4.id)?.fields.number).toBe("WO-4");
    // A restart of the restored server reads the earlier epoch's floor the same way.
    const r = await s.reopen();
    servers.push(r);
    expect(r.runtime.authority.floor_seq).toBe(0);
    expect(r.runtime.authority.seq_high).toBe(2);
    expect(r.runtime.authority.store.snapshot()).toEqual(s.runtime.authority.store.snapshot());
    // Retention in the new epoch prunes the old epoch's rows and replaces the floor row.
    r.runtime.journal.exportNow();
    admin.server = r;
    await advanceDays(r, 181, [admin]);
    expect(r.runtime.retention.runNow()).toEqual({
      journal_files_deleted: 1,
      log_floor_seq: 2,
      ops_pruned: 3,
    });
    expect(r.runtime.db.all("SELECT epoch_id, seq FROM log_floor")).toEqual([
      { epoch_id: r.runtime.epoch, seq: 2 },
    ]);
    expect(opsSeqs(r)).toEqual([]);
    expect(existsSync(join(r.dir, "backups", "journal", oldEpoch))).toBe(false);
  });

  it("never prunes above the journal, keeps today's and the only file, and 0 disables it", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    await createWo(s, admin, "Pump");
    await advanceDays(s, 181, [admin]);
    await createWo(s, admin, "Belt");
    // Nothing exported: nothing pruned.
    expect(s.runtime.retention.runNow()).toEqual({
      journal_files_deleted: 0,
      log_floor_seq: 0,
      ops_pruned: 0,
    });
    expect(opsSeqs(s)).toHaveLength(7);
    // Everything exported into today's file: the old ops go, today's file stays.
    s.runtime.journal.exportNow();
    expect(s.runtime.retention.runNow()).toEqual({
      journal_files_deleted: 0,
      log_floor_seq: 6,
      ops_pruned: 6,
    });
    const journalDir = join(s.dir, "backups", "journal", s.runtime.epoch);
    expect(readdirSync(journalDir)).toHaveLength(1);
    // Half a year later that file is old, but it is the only one of the current epoch: kept;
    // the remaining op is pruned and the log is empty, seq_high stays.
    await advanceDays(s, 181, [admin]);
    expect(s.runtime.retention.runNow()).toEqual({
      journal_files_deleted: 0,
      log_floor_seq: 7,
      ops_pruned: 1,
    });
    expect(readdirSync(journalDir)).toHaveLength(1);
    expect(s.runtime.authority.log).toEqual([]);
    expect(s.runtime.authority.seq_high).toBe(7);
    const r = await s.reopen();
    servers.push(r);
    admin.server = r;
    expect(r.runtime.authority.seq_high).toBe(7);
    expect(r.runtime.journal.exportedSeq).toBe(7);
    await createWo(r, admin, "Motor");
    expect(r.runtime.journal.exportNow()).toBe(1);
    expect(readdirSync(journalDir)).toHaveLength(2);

    const off = await server({ retentionDays: 0 });
    const boss = await pairClient(off, FIRST_INVITE);
    await createWo(off, boss, "Pump");
    off.runtime.journal.exportNow();
    await advanceDays(off, 400, [boss]);
    expect(off.runtime.retention.runNow()).toEqual({
      journal_files_deleted: 0,
      log_floor_seq: 0,
      ops_pruned: 0,
    });
    expect(opsSeqs(off)).toHaveLength(6);
  });

  it("pruneJournalFiles: by UTC day, today's file and a lone current-epoch file survive", () => {
    const dir = mkdtempSync(join(tmpdir(), "lkup-retention-"));
    const current = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const old = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    for (const [epoch, files] of [
      [current, ["2026-01-01.jsonl", "2026-03-01.jsonl", "2026-09-25.jsonl", "notes.txt"]],
      [old, ["2025-12-31.jsonl", "2026-01-02.jsonl"]],
    ] as const) {
      mkdirSync(join(dir, epoch), { recursive: true });
      for (const f of files) writeFileSync(join(dir, epoch, f), "");
    }
    const now = Date.UTC(2026, 8, 25, 12);
    const cutoff = now - 180 * DAY_MS; // 2026-03-29
    expect(pruneJournalFiles(dir, current, now, cutoff)).toBe(4);
    expect(readdirSync(join(dir, current)).sort()).toEqual(["2026-09-25.jsonl", "notes.txt"]);
    expect(existsSync(join(dir, old))).toBe(false);
    // The day the cutoff falls in is kept until it has fully ended.
    writeFileSync(join(dir, current, "2026-03-29.jsonl"), "");
    expect(pruneJournalFiles(dir, current, now, Date.UTC(2026, 2, 29, 23))).toBe(0);
    expect(pruneJournalFiles(dir, current, now, Date.UTC(2026, 2, 30))).toBe(1);
    // A lone file of the current epoch is never deleted, whatever its age.
    const lone = mkdtempSync(join(tmpdir(), "lkup-retention-"));
    mkdirSync(join(lone, current));
    writeFileSync(join(lone, current, "2020-01-01.jsonl"), "");
    expect(pruneJournalFiles(lone, current, now, cutoff)).toBe(0);
    expect(existsSync(join(lone, current, "2020-01-01.jsonl"))).toBe(true);
    expect(pruneJournalFiles(join(lone, "missing"), current, now, cutoff)).toBe(0);
    rmSync(dir, { recursive: true, force: true });
    rmSync(lone, { recursive: true, force: true });
  });

  it("runs on a timer: first after the delay, then every interval, never while paused", async () => {
    const runs: RetentionReport[] = [];
    let paused = true;
    const s = await server();
    const task = new Retention({
      journalDir: s.runtime.journalDir,
      retentionDays: 0,
      db: () => s.runtime.db,
      authority: () => s.runtime.authority,
      exportedSeq: () => 0,
      intervalMs: 8,
      firstRunDelayMs: 4,
      paused: () => paused,
      onRun: (r) => runs.push(r),
    });
    task.start();
    await new Promise((r) => setTimeout(r, 30));
    expect(runs).toEqual([]);
    paused = false;
    await new Promise((r) => setTimeout(r, 40));
    task.stop();
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(runs[0]).toEqual({ journal_files_deleted: 0, log_floor_seq: 0, ops_pruned: 0 });
    const count = runs.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(runs).toHaveLength(count);
  });
});
