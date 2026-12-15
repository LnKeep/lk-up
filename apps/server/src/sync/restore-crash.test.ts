// Contracts §128.4: a restore that crashes is put back at the next start. The restore's crash points
// are driven through the test seam `SyncRuntimeOptions.restoreFault` (a thrown `SimulatedCrash` is
// a killed process: nothing more is touched); the test then closes the handle and `reopen()`s,
// which is the next start. Recovery's own two crash points have their own seam.

import {
  existsSync,
  readdirSync,
  statSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { uptime } from "node:os";
import { basename, join } from "node:path";
import { type BackupRequest, type CliIo, runCli } from "@lkup/cli";
import { afterEach, describe, expect, it } from "vitest";
import { runBackup, runRestoreKeys } from "../backup/cli.ts";
import { openDatabase, writeMeta } from "../db/open.ts";
import { runResetSecondFactor } from "../second-factor-cli.ts";
import type { AuditEvent } from "./audit.ts";
import {
  RESTORE_MARKER,
  RestoreRecoveryError,
  recoverUnfinishedRestore,
  SimulatedCrash,
} from "./restore-recovery.ts";
import type { RestoreFaultPoint } from "./runtime.ts";
import { newDevice } from "./second-factor-testkit.ts";
import {
  createTestServer,
  FIRST_INVITE,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const TOM = { name: "Tom Technician", email: "tom@plant.example", password: "tom password 1" };

/** What the seam does at the next call of `at`: runs `before`, then throws a crash (or `error`). */
interface Plan {
  at: RestoreFaultPoint | null;
  before?: () => void;
  error?: Error;
}

interface Phone {
  token: string;
  node_id: string;
}

interface World {
  s: TestServer;
  plan: Plan;
  admin: TestClient;
  /** Revoked after the snapshot, and what it hears then (not 200). */
  revoked: Phone;
  revokedProbe: { session: number; pull: number };
  /** Signed out after the snapshot. */
  signedOut: Phone;
  snapFile: string;
  epoch: string;
  orgId: string;
}

async function signInTom(s: TestServer): Promise<Phone> {
  const device = await newDevice();
  const res = await s.app.request("/api/sign-in", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login: TOM.email, password: TOM.password, node: device }),
  });
  if (res.status !== 200) throw new Error(`sign-in: ${res.status} ${await res.text()}`);
  return { token: ((await res.json()) as { token: string }).token, node_id: device.node_id };
}

const get = (s: TestServer, token: string, path: string): Promise<Response> | Response =>
  s.app.request(path, { headers: { Authorization: `Bearer ${token}` } });

/** What a device with this token hears today: the session and a pull. */
async function probe(s: TestServer, token: string): Promise<{ session: number; pull: number }> {
  return {
    session: (await get(s, token, "/api/session")).status,
    pull: (await get(s, token, "/sync/pull?since=0&cursor=0")).status,
  };
}

const orgIds = (s: TestServer): string[] =>
  [...s.runtime.authority.store.scan("org")].map((o) => o.entity_id);

/**
 * A plant with an administrator and Tom on two phones; a snapshot; and, after it, one phone
 * revoked and the other signed out — the access facts a half-restored file would bring back.
 */
async function world(): Promise<World> {
  const plan: Plan = { at: null };
  const s = await createTestServer({
    restoreFault: (point) => {
      if (plan.at !== point) return;
      plan.at = null;
      plan.before?.();
      throw plan.error ?? new SimulatedCrash(point);
    },
  });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const tom = await s.runtime.createPerson({
    name: TOM.name,
    role: "technician",
    email: TOM.email,
  });
  if (!("person_id" in tom)) throw new Error(`person: ${JSON.stringify(tom)}`);
  await s.runtime.setPassword(tom.person_id, TOM.password);
  const revoked = await signInTom(s);
  const signedOut = await signInTom(s);
  const snap = s.runtime.snapshot();

  const res = await admin.fetch(`/api/admin/nodes/${revoked.node_id}/revoke`, { method: "POST" });
  expect(res.status).toBeLessThan(300);
  const out = await s.app.request("/api/session", {
    method: "DELETE",
    headers: { Authorization: `Bearer ${signedOut.token}` },
  });
  expect(out.status).toBeLessThan(300);
  const revokedProbe = await probe(s, revoked.token);
  expect(revokedProbe.session).not.toBe(200);
  expect(revokedProbe.pull).not.toBe(200);
  expect((await probe(s, signedOut.token)).session).toBe(401);
  const [orgId] = orgIds(s);
  expect(orgIds(s)).toHaveLength(1);
  return {
    s,
    plan,
    admin,
    revoked,
    revokedProbe,
    signedOut,
    snapFile: snap.file,
    epoch: s.runtime.epoch,
    orgId: orgId as string,
  };
}

async function personId(s: TestServer, email: string): Promise<string> {
  const p = await s.runtime.createPerson({ name: email, role: "technician", email });
  if (!("person_id" in p)) throw new Error(`person: ${JSON.stringify(p)}`);
  return p.person_id;
}

const hasPerson = (s: TestServer, id: string): boolean =>
  s.runtime.authority.store.get("person", id) !== undefined;

const preRestoreFiles = (s: TestServer): string[] =>
  readdirSync(s.runtime.snapshotDir).filter((n) => n.startsWith("pre-restore-"));
const markerPath = (s: TestServer): string => join(s.dir, RESTORE_MARKER);
const auditOf = (s: TestServer, what: string): AuditEvent[] =>
  s.runtime.listAudit(1000).filter((e) => e.what === what);

/** Runs the restore, which dies at `point` (the seam), and returns the server the next start opens. */
async function crashAt(
  w: World,
  point: RestoreFaultPoint,
  opts: { before?: () => void; journal?: boolean } = {},
): Promise<TestServer> {
  w.plan.at = point;
  w.plan.before = opts.before;
  await expect(
    w.s.runtime.restore({ file: basename(w.snapFile), journal: opts.journal ?? true }),
  ).rejects.toBeInstanceOf(SimulatedCrash);
  const next = await w.s.reopen();
  servers.push(next);
  return next;
}

/** The state after a put-back: the plant as before the restore, nothing left behind. */
async function expectAsBefore(w: World, s2: TestServer): Promise<void> {
  expect(s2.runtime.epoch).toBe(w.epoch);
  expect(await probe(s2, w.revoked.token)).toEqual(w.revokedProbe);
  expect((await probe(s2, w.signedOut.token)).session).toBe(401);
  expect((await probe(s2, w.admin.token)).session).toBe(200);
  expect(orgIds(s2)).toEqual([w.orgId]);
  expect(existsSync(join(s2.dir, "first-invite.txt"))).toBe(false);
  expect(preRestoreFiles(s2)).toEqual([]);
  expect(existsSync(markerPath(s2))).toBe(false);
}

describe("a restore that crashes is put back at the next start (contracts §128.4)", () => {
  it("1. a crash after the journal replay brings back neither the revoked device nor the ended session (the attack)", async () => {
    const w = await world();
    const s2 = await crashAt(w, "after_replay");

    expect(await probe(s2, w.revoked.token)).toEqual(w.revokedProbe);
    expect((await probe(s2, w.signedOut.token)).session).toBe(401);
    expect(s2.runtime.epoch).toBe(w.epoch);
    expect(preRestoreFiles(s2)).toEqual([]);
    expect(existsSync(markerPath(s2))).toBe(false);
    const rows = auditOf(s2, "restore_rolled_back");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toMatchObject({
      snapshot: basename(w.snapFile),
      reason: "unfinished",
    });
    expect(
      s2.logs.some((l) => l.includes("did not finish: the database from before it is back")),
    ).toBe(true);

    // the same restore then succeeds
    const res = await s2.runtime.restore({ file: basename(w.snapFile), journal: true });
    expect("ok" in res).toBe(false);
    expect(s2.runtime.epoch).not.toBe(w.epoch);
    expect(await probe(s2, w.revoked.token)).toEqual(w.revokedProbe);
    expect((await probe(s2, w.signedOut.token)).session).toBe(401);
    expect(existsSync(markerPath(s2))).toBe(false);
  });

  describe("2. one case per crash point", () => {
    it("before_marker: nothing changed, no marker", async () => {
      const w = await world();
      const s2 = await crashAt(w, "before_marker");
      await expectAsBefore(w, s2);
      expect(auditOf(s2, "restore_rolled_back")).toHaveLength(0);
    });

    it("after_marker: the restore did not start; the live file runs", async () => {
      const w = await world();
      const s2 = await crashAt(w, "after_marker", {
        before: () => expect(existsSync(markerPath(w.s))).toBe(true),
      });
      await expectAsBefore(w, s2);
      expect(s2.logs.some((l) => l.includes("did not start"))).toBe(true);
      expect(auditOf(s2, "restore_rolled_back")).toHaveLength(0);
      expect(auditOf(s2, "restore")).toHaveLength(0);
    });

    it("after_rename: put back, not a new plant", async () => {
      const w = await world();
      const s2 = await crashAt(w, "after_rename", {
        before: () => expect(existsSync(w.s.runtime.dbPath)).toBe(false),
      });
      await expectAsBefore(w, s2);
      expect(auditOf(s2, "restore_rolled_back")).toHaveLength(1);
    });

    it("after_copy with lkup.db truncated to half (the half copy): put back", async () => {
      const w = await world();
      const s2 = await crashAt(w, "after_copy", {
        before: () => {
          const path = w.s.runtime.dbPath;
          truncateSync(path, Math.floor(statSync(path).size / 2));
        },
      });
      await expectAsBefore(w, s2);
      expect(auditOf(s2, "restore_rolled_back")).toHaveLength(1);
    });

    it.each(["after_build", "after_factor_carry"] as const)("%s: put back", async (point) => {
      const w = await world();
      const s2 = await crashAt(w, point);
      await expectAsBefore(w, s2);
      expect(auditOf(s2, "restore_rolled_back")).toHaveLength(1);
    });

    it("after_commit: finished forward — restored epoch, carried facts, marker gone, audited", async () => {
      const w = await world();
      const s2 = await crashAt(w, "after_commit");
      const last = s2.runtime.epochs[s2.runtime.epochs.length - 1];
      expect(s2.runtime.epoch).not.toBe(w.epoch);
      expect(last?.id).toBe(s2.runtime.epoch);
      expect(last?.restored_from_epoch).not.toBeNull();
      // the carried access facts are those of the live database
      expect(await probe(s2, w.revoked.token)).toEqual(w.revokedProbe);
      expect((await probe(s2, w.signedOut.token)).session).toBe(401);
      expect((await probe(s2, w.admin.token)).session).toBe(200);
      expect(existsSync(markerPath(s2))).toBe(false);
      const rows = auditOf(s2, "restore");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.detail).toMatchObject({
        file: basename(w.snapFile),
        finished_at_start: true,
      });
      expect(auditOf(s2, "restore_rolled_back")).toHaveLength(0);
      // the pre-restore file stays, as after a restore that was not cut off
      expect(preRestoreFiles(s2)).toHaveLength(1);
    });
  });

  describe("3. a crash inside the recovery", () => {
    it.each(["after_remove", "after_rename"] as const)(
      "%s: the next start gets the same state as a put-back",
      async (fault) => {
        const w = await world();
        w.plan.at = "after_replay";
        await expect(
          w.s.runtime.restore({ file: basename(w.snapFile), journal: true }),
        ).rejects.toBeInstanceOf(SimulatedCrash);
        w.s.close();
        await expect(recoverUnfinishedRestore(w.s.dir, { fault })).rejects.toBeInstanceOf(
          SimulatedCrash,
        );
        // R1: no lkup.db and the marker still there; R2: the file is back and the marker still there
        expect(existsSync(w.s.runtime.dbPath)).toBe(fault === "after_rename");
        expect(existsSync(markerPath(w.s))).toBe(true);

        const s2 = await w.s.reopen();
        servers.push(s2);
        await expectAsBefore(w, s2);
      },
    );
  });

  describe("4. a start that cannot tell what happened refuses and changes nothing", () => {
    it("no marker, lkup.db missing beside a pre-restore-*.db: open throws, no lkup.db is made", async () => {
      const w = await world();
      w.plan.at = "after_rename";
      await expect(
        w.s.runtime.restore({ file: basename(w.snapFile), journal: true }),
      ).rejects.toBeInstanceOf(SimulatedCrash);
      w.s.close();
      unlinkSync(markerPath(w.s));
      const aside = preRestoreFiles(w.s);
      expect(aside).toHaveLength(1);

      await expect(w.s.reopen()).rejects.toBeInstanceOf(RestoreRecoveryError);
      expect(existsSync(w.s.runtime.dbPath)).toBe(false);
      expect(preRestoreFiles(w.s)).toEqual(aside);
      expect(existsSync(join(w.s.dir, "first-invite.txt"))).toBe(false);
    });

    it("marker present with both files missing: open throws and the marker stays", async () => {
      const w = await world();
      w.plan.at = "after_rename";
      await expect(
        w.s.runtime.restore({ file: basename(w.snapFile), journal: true }),
      ).rejects.toBeInstanceOf(SimulatedCrash);
      w.s.close();
      for (const name of preRestoreFiles(w.s)) unlinkSync(join(w.s.runtime.snapshotDir, name));

      await expect(w.s.reopen()).rejects.toBeInstanceOf(RestoreRecoveryError);
      expect(existsSync(w.s.runtime.dbPath)).toBe(false);
      expect(existsSync(markerPath(w.s))).toBe(true);
    });

    it("an unreadable marker: open throws", async () => {
      const w = await world();
      w.plan.at = "after_marker";
      await expect(
        w.s.runtime.restore({ file: basename(w.snapFile), journal: true }),
      ).rejects.toBeInstanceOf(SimulatedCrash);
      w.s.close();
      writeFileSync(markerPath(w.s), '{"id":"x","snapshot":"../evil.db"');
      await expect(w.s.reopen()).rejects.toBeInstanceOf(RestoreRecoveryError);
      expect(existsSync(w.s.runtime.dbPath)).toBe(true);
    });

    it("a data directory with neither a database nor a pre-restore file starts as a new plant", async () => {
      const fresh = await createTestServer();
      servers.push(fresh);
      expect(orgIds(fresh)).toHaveLength(1);
    });
  });

  it("5. a second connection that holds a read (the CLI): 409 database_busy, nothing moved", async () => {
    const w = await world();
    const other = await openDatabase(w.s.runtime.dbPath);
    try {
      // A read transaction on an old snapshot of the WAL: the checkpoint cannot truncate it.
      other.exec("BEGIN");
      other.get("SELECT COUNT(*) AS n FROM meta");
      writeMeta(w.s.runtime.db, "after_the_read", "1");
      const res = await w.s.runtime.restore({ file: basename(w.snapFile), journal: true });
      expect(res).toEqual({ ok: false, status: 409, error: "database_busy" });
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(existsSync(markerPath(w.s))).toBe(false);
    expect(preRestoreFiles(w.s)).toEqual([]);
    expect(w.s.runtime.restoring).toBe(false);
    expect(w.s.runtime.epoch).toBe(w.epoch);
    expect((await probe(w.s, w.admin.token)).pull).toBe(200);
    // the write is in the live file the runtime reopened
    expect(
      w.s.runtime.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'after_the_read'")
        ?.value,
    ).toBe("1");
    // and a restore with no other connection goes through
    const again = await w.s.runtime.restore({ file: basename(w.snapFile), journal: true });
    expect("ok" in again).toBe(false);
  }, 30_000);

  it("5b. the file kept from before the restore holds every row committed before it", async () => {
    const w = await world();
    // another connection commits (the CLI), the runtime too; nothing is checkpointed by hand
    const other = await openDatabase(w.s.runtime.dbPath);
    try {
      writeMeta(other, "cli_probe", "1");
    } finally {
      other.close();
    }
    writeMeta(w.s.runtime.db, "runtime_probe", "2");
    const people = w.s.runtime.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM person")?.n;
    const res = await w.s.runtime.restore({ file: basename(w.snapFile), journal: false });
    expect("ok" in res).toBe(false);
    const [aside] = preRestoreFiles(w.s);
    const kept = await openDatabase(join(w.s.runtime.snapshotDir, aside as string), {
      readonly: true,
    });
    try {
      const meta = (key: string): string | undefined =>
        kept.get<{ value: string }>("SELECT value FROM meta WHERE key = $key", { key })?.value;
      expect(meta("cli_probe")).toBe("1");
      expect(meta("runtime_probe")).toBe("2");
      expect(kept.get<{ n: number }>("SELECT COUNT(*) AS n FROM person")?.n).toBe(people);
    } finally {
      kept.close();
    }
  });

  it("6. an ordinary error at after_build: the in-process rollback puts back and the marker is gone", async () => {
    const w = await world();
    w.plan.at = "after_build";
    w.plan.error = new Error("boom");
    const res = await w.s.runtime.restore({ file: basename(w.snapFile), journal: true });
    expect(res).toEqual({ ok: false, status: 500, error: "restore_failed" });
    await expectAsBefore(w, w.s);
    // and the next start has nothing to recover
    const s2 = await w.s.reopen();
    servers.push(s2);
    await expectAsBefore(w, s2);
    expect(auditOf(s2, "restore_rolled_back")).toHaveLength(0);
  });

  it("M1. a second start on the data directory during a restore refuses and changes nothing", async () => {
    let second: Promise<unknown> | null = null;
    const s = await createTestServer({
      restoreFault: (point: RestoreFaultPoint) => {
        // A second `lkup serve` begins here; a live process (the test runner's parent) holds the pid file.
        if (point === "after_copy" && second === null) {
          writeFileSync(join(s.dir, "server.pid"), `${process.ppid}\n`);
          second = recoverUnfinishedRestore(s.dir).catch((e: unknown) => e);
        }
      },
    });
    servers.push(s);
    await pairClient(s, FIRST_INVITE);
    const snap = s.runtime.snapshot();
    const afterSnapshot = await personId(s, "after-snapshot@plant.example");

    const res = await s.runtime.restore({ file: basename(snap.file), journal: false });
    expect(await second).toBeInstanceOf(RestoreRecoveryError);
    if ("ok" in res) throw new Error(`restore: ${res.status} ${res.error}`);
    const afterRestore = await personId(s, "after-restore@plant.example");

    const s2 = await s.reopen();
    servers.push(s2);
    expect(s2.runtime.epoch).toBe(res.epoch);
    expect(hasPerson(s2, afterRestore)).toBe(true);
    expect(hasPerson(s2, afterSnapshot)).toBe(false);
  });

  it("M1. a pid file from before the machine booted, or naming a dead process, does not stop the recovery", async () => {
    const w = await world();
    w.plan.at = "after_replay";
    await expect(
      w.s.runtime.restore({ file: basename(w.snapFile), journal: true }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    w.s.close();
    const pidFile = join(w.s.dir, "server.pid");
    writeFileSync(pidFile, `${process.ppid}\n`);
    const old = new Date(Date.now() - (uptime() + 3600) * 1000);
    utimesSync(pidFile, old, old);
    const s2 = await w.s.reopen();
    servers.push(s2);
    await expectAsBefore(w, s2);
  });

  it("L1. an aside name that already exists is never renamed over, and a crash at after_marker keeps the live file", async () => {
    // The test clock stands still: the second restore's aside name is the first one's.
    const w = await world();
    const first = await w.s.runtime.restore({ file: basename(w.snapFile), journal: false });
    if ("ok" in first) throw new Error(`restore: ${first.status} ${first.error}`);
    const work = await personId(w.s, "after-first-restore@plant.example");
    const [firstAside] = preRestoreFiles(w.s);
    const firstBytes = statSync(join(w.s.runtime.snapshotDir, firstAside as string)).size;

    w.plan.at = "after_marker";
    await expect(
      w.s.runtime.restore({ file: basename(w.snapFile), journal: false }),
    ).rejects.toBeInstanceOf(SimulatedCrash);
    const s2 = await w.s.reopen();
    servers.push(s2);
    expect(s2.runtime.epoch).toBe(first.epoch);
    expect(hasPerson(s2, work)).toBe(true);
    expect(preRestoreFiles(s2)).toEqual([firstAside]);
    expect(statSync(join(s2.runtime.snapshotDir, firstAside as string)).size).toBe(firstBytes);

    // without a crash, the second restore keeps both files
    const second = await s2.runtime.restore({ file: basename(w.snapFile), journal: false });
    expect("ok" in second).toBe(false);
    expect(preRestoreFiles(s2)).toHaveLength(2);
  });

  it("L2. an error after the commit point does not undo the restore", async () => {
    const w = await world();
    w.plan.at = "after_commit";
    w.plan.error = new Error("a step after the commit failed");
    const res = await w.s.runtime.restore({ file: basename(w.snapFile), journal: true });
    expect("ok" in res).toBe(false);
    expect(w.s.runtime.epoch).not.toBe(w.epoch);
    expect(existsSync(markerPath(w.s))).toBe(false);
    expect(preRestoreFiles(w.s)).toHaveLength(1);
    expect(w.s.logs.some((l) => l.includes("after the commit point failed"))).toBe(true);
    const restored = w.s.runtime.epoch;
    const s2 = await w.s.reopen();
    servers.push(s2);
    expect(s2.runtime.epoch).toBe(restored);
    expect(auditOf(s2, "restore_rolled_back")).toHaveLength(0);
  });

  it("L3. an error before the close starts the journal exporter again", async () => {
    const w = await world();
    const before = w.s.runtime.journal;
    // a carry that cannot be read
    (w.s.runtime.apiTokens as unknown as { revocations: () => never }).revocations = () => {
      throw new Error("cannot read the revocations");
    };
    const res = await w.s.runtime.restore({ file: basename(w.snapFile), journal: true });
    expect(res).toEqual({ ok: false, status: 500, error: "restore_failed" });
    expect(w.s.runtime.journal).not.toBe(before);
    expect(existsSync(markerPath(w.s))).toBe(false);
    expect(preRestoreFiles(w.s)).toEqual([]);
    expect(w.s.runtime.epoch).toBe(w.epoch);
  });

  describe("7. the CLI commands refuse while a restore is unfinished", () => {
    function makeIo(cwd: string) {
      let err = "";
      const io: CliIo = {
        stdout: { write: () => {} },
        stderr: {
          write: (c) => {
            err += c;
          },
        },
        env: {},
        cwd,
        platform: process.platform,
      };
      return { io, err: () => err };
    }

    it("reset-second-factor exits 1 and changes nothing", async () => {
      const w = await world();
      w.plan.at = "after_marker";
      await expect(
        w.s.runtime.restore({ file: basename(w.snapFile), journal: true }),
      ).rejects.toBeInstanceOf(SimulatedCrash);
      w.s.close();
      const run = makeIo(w.s.dir);
      const code = await runCli(["reset-second-factor", TOM.email, "--data-dir", w.s.dir], run.io, {
        resetSecondFactor: runResetSecondFactor,
      });
      expect(code).toBe(1);
      expect(run.err()).toContain("start the server once first");
      expect(existsSync(markerPath(w.s))).toBe(true);
    });

    it("lkup backup (every profile) exits 1 as well", async () => {
      const w = await world();
      w.plan.at = "after_marker";
      await expect(
        w.s.runtime.restore({ file: basename(w.snapFile), journal: true }),
      ).rejects.toBeInstanceOf(SimulatedCrash);
      w.s.close();
      for (const profile of ["snapshot", "full", "keys"] as const) {
        const run = makeIo(w.s.dir);
        const code = await runBackup({ profile, dataDir: w.s.dir } as BackupRequest, run.io);
        expect(code, profile).toBe(1);
        expect(run.err(), profile).toContain("start the server once first");
      }
      expect(preRestoreFiles(w.s)).toEqual([]);
      expect(readdirSync(w.s.runtime.snapshotDir).filter((n) => n.startsWith("auto-"))).toEqual([]);
    });

    it("restore-keys exits 1 as well", async () => {
      const w = await world();
      w.plan.at = "after_marker";
      await expect(
        w.s.runtime.restore({ file: basename(w.snapFile), journal: true }),
      ).rejects.toBeInstanceOf(SimulatedCrash);
      w.s.close();
      const run = makeIo(w.s.dir);
      const code = await runRestoreKeys(
        {
          file: "keys.json",
          dataDir: w.s.dir,
          force: false,
          passphrase: "a passphrase long enough",
        },
        run.io,
      );
      expect(code).toBe(1);
      expect(run.err()).toContain("start the server once first");
    });
  });
});
