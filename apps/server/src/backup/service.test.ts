// Contracts §31: the nightly snapshot of the running server — 02:00 in the oldest live site's
// timezone, once a night, skipped when a snapshot is fresh, caught up at start, 14 kept, retried
// an hour after a failure, never during a restore — driven with a manual clock.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { SCHEMA_VERSION, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { createTestServer, type TestServer } from "../sync/testkit.ts";
import { readVersionFile } from "../version.ts";
import { HOUR_MS } from "./schedule.ts";
import { readBackupState } from "./service.ts";
import type { SnapshotManifest } from "./snapshots.ts";

const servers: TestServer[] = [];
async function server(
  start: string,
  opts: Parameters<typeof createTestServer>[0] = {},
): Promise<TestServer> {
  const s = await createTestServer({ clock: new testkit.ManualClock(Date.parse(start)), ...opts });
  servers.push(s);
  return s;
}
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const DAY = 24 * HOUR_MS;
const snapshotNames = (s: TestServer) =>
  existsSync(s.runtime.snapshotDir) ? readdirSync(s.runtime.snapshotDir).sort() : [];
const autos = (s: TestServer) => snapshotNames(s).filter((n) => /^auto-.*\.db$/.test(n));
const setClock = (s: TestServer, iso: string) => s.clock.set(Date.parse(iso));

describe("nightly snapshot (contracts §31)", () => {
  it("catches up at start, then takes one at 02:00 site time each night, with its manifest", async () => {
    // Los Angeles, 01:00 PST on 6 March 2027: no snapshot exists, the night of the 5th was
    // missed (the server did not exist): it is taken at once.
    const s = await server("2027-03-06T09:00:00Z");
    const first = await s.runtime.backups.runNow();
    expect(first).toMatchObject({ snapshot: "taken", copy: "no_target", pruned: [] });
    expect(first.snapshot_name).toBe("auto-2027-03-06T09-00-00.000Z.db");
    expect(autos(s)).toEqual(["auto-2027-03-06T09-00-00.000Z.db"]);
    const manifest = JSON.parse(
      readFileSync(join(s.runtime.snapshotDir, "auto-2027-03-06T09-00-00.000Z.json"), "utf8"),
    ) as SnapshotManifest;
    const db = readFileSync(join(s.runtime.snapshotDir, "auto-2027-03-06T09-00-00.000Z.db"));
    expect(manifest).toEqual({
      file: "auto-2027-03-06T09-00-00.000Z.db",
      created_at: "2027-03-06T09:00:00.000Z",
      instance_id: s.instanceId,
      epoch: s.runtime.epoch,
      seq_high: 5,
      schema_version: SCHEMA_VERSION,
      server_version: readVersionFile(),
      sha256: createHash("sha256").update(db).digest("hex"),
      size: db.length,
    });
    expect(s.logs.at(-1)).toMatch(
      /nightly snapshot auto-2027-03-06T09-00-00\.000Z\.db \(seq_high 5\)/,
    );

    // The same night: nothing. 02:00 on the 6th: the one from 01:00 is fresh, the night is skipped.
    setClock(s, "2027-03-06T09:59:00Z");
    expect((await s.runtime.backups.runNow()).snapshot).toBe("not_due");
    setClock(s, "2027-03-06T10:00:00Z");
    expect((await s.runtime.backups.runNow()).snapshot).toBe("fresh");
    setClock(s, "2027-03-06T20:00:00Z");
    expect((await s.runtime.backups.runNow()).snapshot).toBe("not_due");
    // 02:00 on the 7th: 25 hours later, taken.
    setClock(s, "2027-03-07T10:00:00Z");
    expect((await s.runtime.backups.runNow()).snapshot_name).toBe(
      "auto-2027-03-07T10-00-00.000Z.db",
    );
    expect((await s.runtime.backups.runNow()).snapshot).toBe("not_due");
    expect(readBackupState(s.dir).slot).toBe("2027-03-07");
  });

  it("follows the site's clock across DST: the missing 02:00 runs at 03:00, the repeated one once", async () => {
    const la = await server("2027-03-13T10:00:00Z"); // 02:00 PST on the 13th
    expect((await la.runtime.backups.runNow()).snapshot).toBe("taken");
    // 14 March: 02:00 PST does not exist; at 01:59 PST (09:59Z) nothing, at 03:00 PDT (10:00Z) yes.
    setClock(la, "2027-03-14T09:59:00Z");
    expect((await la.runtime.backups.runNow()).snapshot).toBe("not_due");
    setClock(la, "2027-03-14T10:00:00Z");
    expect((await la.runtime.backups.runNow()).snapshot_name).toBe(
      "auto-2027-03-14T10-00-00.000Z.db",
    );

    const berlin = await server("2027-10-30T00:00:00Z", { timezone: "Europe/Berlin" });
    expect((await berlin.runtime.backups.runNow()).snapshot).toBe("taken");
    // 31 October: 02:00 CEST (00:00Z) is taken; the second 02:00 (02:00 CET, 01:00Z) is the same night.
    setClock(berlin, "2027-10-31T00:00:00Z");
    expect((await berlin.runtime.backups.runNow()).snapshot).toBe("taken");
    for (const iso of ["2027-10-31T00:30:00Z", "2027-10-31T01:00:00Z", "2027-10-31T01:45:00Z"]) {
      setClock(berlin, iso);
      expect((await berlin.runtime.backups.runNow()).snapshot, iso).toBe("not_due");
    }
    // 1 November 02:00 CET = 01:00Z.
    setClock(berlin, "2027-11-01T00:59:00Z");
    expect((await berlin.runtime.backups.runNow()).snapshot).toBe("not_due");
    setClock(berlin, "2027-11-01T01:00:00Z");
    expect((await berlin.runtime.backups.runNow()).snapshot).toBe("taken");
    expect(autos(berlin)).toEqual([
      "auto-2027-10-30T00-00-00.000Z.db",
      "auto-2027-10-31T00-00-00.000Z.db",
      "auto-2027-11-01T01-00-00.000Z.db",
    ]);
  });

  it("uses the oldest live site's zone, the server's own without a site", async () => {
    const s = await server("2027-09-27T12:00:00Z", { timezone: "Asia/Kolkata" });
    expect(s.runtime.backupZone()).toBe("Asia/Kolkata");
    const orgId = (() => {
      for (const st of s.runtime.authority.store.scan("org")) return st.entity_id;
      throw new Error("no org");
    })();
    const now = s.clock.now();
    const later = ulid(now + 1000); // sorts after the seeded site
    const res = await s.runtime.instanceOps([
      {
        entity: "site",
        entity_id: later,
        kind: "create",
        payload: {
          org_id: orgId,
          name: "Plant 2",
          timezone: "America/New_York",
          locale: "en-US",
          currency: "USD",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    expect(s.runtime.backupZone()).toBe("Asia/Kolkata");
    // Kolkata's night is 20:30Z: at 12:00Z the current slot is the 27th's, taken now (catch-up).
    expect((await s.runtime.backups.runNow()).snapshot).toBe("taken");
    setClock(s, "2027-09-27T20:29:00Z");
    expect(s.runtime.backups.status().next_snapshot_at).toBe(Date.parse("2027-09-28T20:30:00Z"));
    // Without any live site the host's zone is used.
    for (const site of [s.runtime.defaultSiteId(), later]) {
      await s.runtime.instanceOps([
        {
          entity: "site",
          entity_id: site as string,
          kind: "delete",
          payload: { deleted_at: s.clock.now() },
        },
      ]);
    }
    expect(s.runtime.defaultSiteId()).toBeUndefined();
    expect(s.runtime.backupZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("keeps the 14 newest nightly snapshots; manual and pre-restore ones are never pruned", async () => {
    const s = await server("2027-01-01T10:00:00Z");
    const manual = s.runtime.snapshot();
    mkdirSync(s.runtime.snapshotDir, { recursive: true });
    writeFileSync(join(s.runtime.snapshotDir, "pre-restore-2026-12-01T00-00-00.000Z.db"), "old");
    // The manual one is fresh: the first night is skipped, then 16 nights are taken.
    expect((await s.runtime.backups.runNow()).snapshot).toBe("fresh");
    const pruned: string[] = [];
    for (let day = 1; day <= 16; day++) {
      s.clock.advance(DAY);
      const r = await s.runtime.backups.runNow();
      expect(r.snapshot).toBe("taken");
      pruned.push(...(r.pruned ?? []));
    }
    expect(pruned).toEqual([
      "auto-2027-01-02T10-00-00.000Z.db",
      "auto-2027-01-03T10-00-00.000Z.db",
    ]);
    expect(autos(s)).toHaveLength(14);
    expect(autos(s)[0]).toBe("auto-2027-01-04T10-00-00.000Z.db");
    const names = snapshotNames(s);
    expect(names).toContain(basename(manual.file));
    expect(names).toContain("pre-restore-2026-12-01T00-00-00.000Z.db");
    // Every kept nightly snapshot still has its manifest, the pruned ones lost theirs.
    expect(names.filter((n) => n.startsWith("auto-") && n.endsWith(".json"))).toHaveLength(14);
    expect(names).not.toContain("auto-2027-01-02T10-00-00.000Z.json");
  });

  it("a failure is recorded and retried an hour later; nothing runs during a restore", async () => {
    const s = await server("2027-05-10T10:00:00Z");
    // A file where the snapshot directory should be: VACUUM INTO cannot write there.
    rmSync(s.runtime.snapshotDir, { recursive: true, force: true });
    mkdirSync(join(s.dir, "backups"), { recursive: true });
    writeFileSync(s.runtime.snapshotDir, "not a directory");
    expect((await s.runtime.backups.runNow()).snapshot).toBe("failed");
    const failed = s.runtime.backups.status();
    expect(failed.last_snapshot_error).toMatch(/.+/);
    expect(failed.next_snapshot_at).toBe(s.clock.now() + HOUR_MS);
    expect(s.logs.at(-1)).toMatch(/nightly snapshot failed \(retried in an hour\)/);
    s.clock.advance(30 * 60_000);
    expect((await s.runtime.backups.runNow()).snapshot).toBe("not_due");
    rmSync(s.runtime.snapshotDir, { force: true });
    s.clock.advance(30 * 60_000);
    expect((await s.runtime.backups.runNow()).snapshot).toBe("taken");
    expect(s.runtime.backups.status().last_snapshot_error).toBeNull();

    s.clock.advance(DAY);
    s.runtime.restoring = true;
    expect(await s.runtime.backups.runNow()).toEqual({ snapshot: "not_due", copy: "not_due" });
    s.runtime.restoring = false;
    expect((await s.runtime.backups.runNow()).snapshot).toBe("taken");
  });

  it("remembers the night across a restart; a server down at 02:00 takes it when it starts", async () => {
    const s = await server("2027-06-01T09:00:00Z"); // 02:00 PDT
    expect((await s.runtime.backups.runNow()).snapshot).toBe("taken");
    s.clock.set(Date.parse("2027-06-01T23:00:00Z"));
    const again = await s.reopen();
    servers.push(again);
    // 21 hours after the snapshot, but the night is handled: nothing.
    expect((await again.runtime.backups.runNow()).snapshot).toBe("not_due");
    // Down from before 02:00 on the 2nd until 07:00 on the 3rd: taken at start, once.
    again.clock.set(Date.parse("2027-06-03T14:00:00Z"));
    const late = await again.reopen();
    servers.push(late);
    expect((await late.runtime.backups.runNow()).snapshot_name).toBe(
      "auto-2027-06-03T14-00-00.000Z.db",
    );
    expect(late.runtime.backups.status()).toMatchObject({
      last_snapshot_at: Date.parse("2027-06-03T14:00:00Z"),
      // 02:00 on the 4th is only 19 hours after the catch-up: skipped, so the 5th.
      next_snapshot_at: Date.parse("2027-06-05T09:00:00Z"),
      last_snapshot_error: null,
      target: null,
      last_copy_at: null,
      last_copy_error: null,
      keys_saved_at: null,
    });
  });
});
