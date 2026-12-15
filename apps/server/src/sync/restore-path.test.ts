// Contracts §128.2: `POST /api/admin/restore` takes only a snapshot of its own directory.

import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "./audit.ts";
import {
  createTestServer,
  FIRST_INVITE,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function world(): Promise<{ s: TestServer; admin: TestClient; snapFile: string }> {
  const s = await createTestServer();
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const snapFile = s.runtime.snapshot().file;
  return { s, admin, snapFile };
}

function restore(admin: TestClient, file: string): Promise<Response> {
  return admin.fetch("/api/admin/restore", {
    method: "POST",
    body: JSON.stringify({ file, journal: false }),
  });
}

async function errorOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: string }).error;
}

async function failures(admin: TestClient): Promise<AuditEvent[]> {
  const res = await admin.fetch("/api/admin/audit");
  return ((await res.json()) as { events: AuditEvent[] }).events.filter(
    (e) => e.what === "restore_failed",
  );
}

describe("restore path (contracts §128.2)", () => {
  it("refuses a valid snapshot of the same instance outside the snapshot directory (the attack)", async () => {
    const { s, admin, snapFile } = await world();
    const outside = mkdtempSync(join(tmpdir(), "lkup-restore-out-"));
    dirs.push(outside);
    // An attachment lands at <data dir>/blobs/<sha[0..2]>/<sha>: the administrator's own database there.
    const blobDir = join(s.dir, "blobs", "ab");
    mkdirSync(blobDir, { recursive: true });
    const inBlobs = join(blobDir, "abcdef0123456789.db");
    copyFileSync(snapFile, inBlobs);
    const inTemp = join(outside, "mine.db");
    copyFileSync(snapFile, inTemp);

    const epoch = s.runtime.epoch;
    for (const file of [inBlobs, inTemp]) {
      const res = await restore(admin, file);
      expect(res.status).toBe(400);
      expect(await errorOf(res)).toBe("snapshot_path");
    }
    expect(s.runtime.epoch).toBe(epoch);
    const rows = await failures(admin);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => (r.detail as { file: string }).file).sort()).toEqual(
      [inBlobs, inTemp].sort(),
    );
    for (const r of rows) expect(r.detail).toMatchObject({ error: "snapshot_path" });
  });

  it("refuses names that are not a plain snapshot file name", async () => {
    const { s, admin } = await world();
    const epoch = s.runtime.epoch;
    for (const file of [
      "../lkup.db",
      "sub/x.db",
      ".x.db",
      "x.sqlite",
      "",
      "a/../b.db",
      "..\\x.db",
    ]) {
      const res = await restore(admin, file);
      expect(res.status, JSON.stringify(file)).toBe(400);
      expect(await errorOf(res), JSON.stringify(file)).toBe("snapshot_path");
    }
    expect(s.runtime.epoch).toBe(epoch);
  });

  it("takes the snapshot answer's absolute file, the bare name and a pre-restore name", async () => {
    const { s, admin, snapFile } = await world();
    const abs = await restore(admin, snapFile);
    expect(abs.status).toBe(200);
    const name = snapFile.slice(snapFile.lastIndexOf("/") + 1);
    const bare = await restore(admin, name);
    expect(bare.status).toBe(200);
    // The two restores moved the replaced databases aside; the undo of a restore is restorable.
    const listed = (await (await admin.fetch("/api/admin/snapshots")).json()) as {
      snapshots: { name: string }[];
    };
    const undo = listed.snapshots.find((x) => x.name.startsWith("pre-restore-"));
    expect(undo).toBeDefined();
    const res = await restore(admin, undo?.name ?? "");
    expect(res.status).toBe(200);
    expect(s.runtime.restoring).toBe(false);
  });

  it("does not follow a symlink in the directory and never lists it", async (ctx) => {
    const { s, admin, snapFile } = await world();
    const outside = mkdtempSync(join(tmpdir(), "lkup-restore-out-"));
    dirs.push(outside);
    const target = join(outside, "real.db");
    copyFileSync(snapFile, target);
    try {
      symlinkSync(target, join(s.runtime.snapshotDir, "link.db"));
    } catch (e) {
      // Windows lets only an administrator or a user with Developer Mode create a symlink.
      if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") {
        ctx.skip("creating a symlink needs a privilege on Windows (EPERM)");
      }
      throw e;
    }
    const epoch = s.runtime.epoch;

    const res = await restore(admin, "link.db");
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toBe("snapshot_not_found");
    const abs = await restore(admin, join(s.runtime.snapshotDir, "link.db"));
    expect(abs.status).toBe(404);
    expect(s.runtime.epoch).toBe(epoch);
    const listed = (await (await admin.fetch("/api/admin/snapshots")).json()) as {
      snapshots: { name: string }[];
    };
    expect(listed.snapshots.map((x) => x.name)).not.toContain("link.db");
  });

  it("answers 404 for a missing name and for a directory called x.db", async () => {
    const { s, admin } = await world();
    const missing = await restore(admin, "gone.db");
    expect(missing.status).toBe(404);
    expect(await errorOf(missing)).toBe("snapshot_not_found");
    mkdirSync(join(s.runtime.snapshotDir, "dir.db"));
    const dir = await restore(admin, "dir.db");
    expect(dir.status).toBe(404);
    writeFileSync(join(s.runtime.snapshotDir, "junk.db"), "not a database");
    expect((await restore(admin, "junk.db")).status).toBe(400);
  });
});
