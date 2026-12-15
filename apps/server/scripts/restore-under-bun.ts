// A restore on the Bun driver (contracts §128.4, review H1). The server test gate runs on Node with
// better-sqlite3, whose `close()` is a real close; production runs on bun:sqlite, which caches 20
// statements and keeps the connection alive (no checkpoint, the WAL stays) while evicted ones await
// the GC. This script opens a runtime on the Bun driver, makes the connection use far more than 20
// distinct statements, restores a snapshot and expects: no `409 database_busy`, a new epoch, the
// people of the snapshot, and a file kept from before the restore that holds every row committed
// before it. `sync/restore-under-bun.test.ts` runs it from vitest (`bun` must be on the PATH).
//
//   bun apps/server/scripts/restore-under-bun.ts
//
// Exit code is non-zero on any failure.

import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { STATEMENT_CACHE_SIZE } from "../src/db/bun-driver.ts";
import { openDatabase } from "../src/db/open.ts";
import { PID_FILE } from "../src/pidfile.ts";
import { startServer } from "../src/serve.ts";
import { createTestServer, FIRST_INVITE, pairClient } from "../src/sync/testkit.ts";

if (typeof Bun === "undefined") {
  console.error("restore-under-bun.ts must run under bun");
  process.exit(2);
}

// The driver itself (contracts §128.4, review M2): `close()` is a real close however many distinct
// SQL texts the connection used. With Bun's own `db.query()` cache (20 statements) a connection that
// used more left the file open: the WAL stayed with its data, and a rename of the file failed with
// EBUSY on Windows. 600 > STATEMENT_CACHE_SIZE also takes the eviction path, and the statement that
// was evicted first must prepare again when it is used again.
{
  const distinct = STATEMENT_CACHE_SIZE + 88;
  const dir = mkdtempSync(join(tmpdir(), "lkup-bun-close-"));
  const file = join(dir, "t.db");
  const db = await openDatabase(file);
  db.exec("CREATE TABLE t (a INTEGER, b TEXT)");
  for (let i = 0; i < distinct; i++) {
    db.run(`INSERT INTO t (a, b) VALUES ($a, 'x${i}')`, { a: i });
  }
  // The statement used first was evicted long ago: it still works.
  db.run("INSERT INTO t (a, b) VALUES ($a, 'x0')", { a: -1 });
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM t")?.n, distinct + 1);
  assert.ok(
    statSync(`${file}-wal`).size > 0,
    "the WAL is expected to hold the rows before the close",
  );
  db.close();
  db.close(); // closing twice is harmless
  const wal = `${file}-wal`;
  assert.ok(
    !existsSync(wal) || statSync(wal).size === 0,
    `the WAL still holds data after close(): ${existsSync(wal) ? statSync(wal).size : 0} bytes`,
  );
  // A file that is still open cannot be renamed on Windows.
  renameSync(file, `${file}.aside`);
  const again = await openDatabase(`${file}.aside`);
  assert.equal(again.get<{ n: number }>("SELECT COUNT(*) AS n FROM t")?.n, distinct + 1);
  again.close();
  // A file that is not a database (the half copy of a crashed restore): the open fails, and it must
  // not leave the file open, or a start could not delete it to put the old database back.
  const junk = join(dir, "junk.db");
  writeFileSync(junk, Buffer.alloc(4096, 7));
  await assert.rejects(openDatabase(junk));
  rmSync(junk);
  rmSync(dir, { recursive: true, force: true });
  console.log(
    `driver: close() after ${distinct} distinct statements leaves no WAL and frees the file; a failed open leaves nothing open`,
  );
}

// The undo of a restore (contracts §128.2, §131): `pre-restore-<iso>.db` is a WAL-mode file with no
// `-wal` / `-shm` beside it, which bun:sqlite's plain read-only open cannot read; the driver's
// read-only connection can, so the file the restore moved aside is itself restorable.
{
  const u = await createTestServer();
  try {
    const admin = await pairClient(u, FIRST_INVITE);
    const snap = u.runtime.snapshot();
    const later = await u.runtime.createPerson({ name: "After the snapshot", role: "technician" });
    assert.ok("person_id" in later, JSON.stringify(later));
    const first = await u.runtime.restore({ file: basename(snap.file), journal: false });
    assert.ok(!("ok" in first), `the restore was refused: ${JSON.stringify(first)}`);
    assert.equal(u.runtime.authority.store.get("person", later.person_id), undefined);
    const undo = readdirSync(u.runtime.snapshotDir).find((n) => n.startsWith("pre-restore-"));
    assert.ok(undo, "no pre-restore-*.db after the restore");
    const back = await u.runtime.restore({ file: undo, journal: false });
    assert.ok(!("ok" in back), `the undo was refused: ${JSON.stringify(back)}`);
    assert.ok(
      u.runtime.authority.store.get("person", later.person_id),
      "the undo did not bring the later person back",
    );
    assert.equal((await admin.fetch("/api/admin/people")).status, 200, "the server is not usable");
    console.log("undo: the pre-restore-*.db of a restore is restorable under bun");
  } finally {
    u.destroy();
  }
}

// An ordinary error after the swap (contracts §128.4, review N1): the restore answers
// `500 restore_failed`, the database from before it is back and in use, nothing is left behind, and
// a second restore of the same snapshot goes through. The last one holds only if the put-back really
// released the files of the failed attempt: on Windows an open file can be neither deleted nor renamed.
{
  let failAt: string | null = "after_build";
  const f = await createTestServer({
    restoreFault: (point) => {
      if (point !== failAt) return;
      failAt = null;
      throw new Error("boom");
    },
  });
  try {
    const admin = await pairClient(f, FIRST_INVITE);
    const kept = await f.runtime.createPerson({ name: "Kept", role: "technician" });
    assert.ok("person_id" in kept, JSON.stringify(kept));
    const snap = f.runtime.snapshot();
    const later = await f.runtime.createPerson({ name: "Later", role: "technician" });
    assert.ok("person_id" in later, JSON.stringify(later));
    for (let i = 0; i < 30; i++) await admin.fetch(`/api/admin/people?probe=${i}`);
    const file = snap.file.split(/[\\/]/).pop() as string;
    const people = (): number =>
      f.runtime.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM person")?.n ?? 0;
    const before = people();

    const failed = await f.runtime.restore({ file, journal: false });
    assert.deepEqual(failed, { ok: false, status: 500, error: "restore_failed" });
    assert.equal(people(), before, "the database from before the failed restore is not back");
    assert.ok(f.runtime.authority.store.get("person", later.person_id), "a later person is gone");
    assert.equal(existsSync(join(f.dir, "restore.pending")), false, "the marker is still there");
    assert.equal((await admin.fetch("/api/admin/people")).status, 200, "the server is not usable");

    const again = await f.runtime.restore({ file, journal: false });
    assert.ok(!("ok" in again), `the second restore was refused: ${JSON.stringify(again)}`);
    assert.equal(
      f.runtime.authority.store.get("person", later.person_id),
      undefined,
      "the second restore kept a later person",
    );
    console.log("failed restore: put back, usable, and the same snapshot restores afterwards");
  } finally {
    f.destroy();
  }
}

// A second `lkup serve` on a data directory that a server runs on (contracts §128.4, review N3):
// it refuses before the CA, the keys or the database are touched, and its message names server.pid.
{
  const dir = mkdtempSync(join(tmpdir(), "lkup-second-serve-"));
  try {
    writeFileSync(join(dir, PID_FILE), `${process.ppid}\n`); // a live process that is not this one
    const written: string[] = [];
    const sink = { write: (chunk: string): void => void written.push(chunk) };
    await assert.rejects(
      startServer({
        stdout: sink,
        stderr: sink,
        env: { LKUP_DATA_DIR: dir, LKUP_PORT: "18420" },
        cwd: process.cwd(),
      }),
      (err: Error) => {
        assert.match(err.message, /another server \(pid \d+\) is running on /);
        assert.ok(
          err.message.includes(join(dir, PID_FILE)),
          "the message does not name server.pid",
        );
        return true;
      },
    );
    assert.deepEqual(readdirSync(dir), [PID_FILE], "a refused start wrote into the data directory");
    console.log("second serve: refused before anything was opened; the message names server.pid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const s = await createTestServer();
try {
  const admin = await pairClient(s, FIRST_INVITE);
  const before: string[] = [];
  for (let i = 0; i < 4; i++) {
    const made = await s.runtime.createPerson({
      name: `Before ${i}`,
      role: "technician",
      email: `before${i}@plant.example`,
    });
    assert.ok("person_id" in made, JSON.stringify(made));
    await s.runtime.setPassword(made.person_id, `a password ${i} long`);
    before.push(made.person_id);
  }
  const snap = s.runtime.snapshot();

  // After the snapshot: more people, passwords, sessions and settings — a good many distinct statements.
  const after: string[] = [];
  for (let i = 0; i < 6; i++) {
    const made = await s.runtime.createPerson({
      name: `After ${i}`,
      role: "technician",
      email: `after${i}@plant.example`,
    });
    assert.ok("person_id" in made, JSON.stringify(made));
    await s.runtime.setPassword(made.person_id, `a password ${i} long`);
    await s.app.request("/api/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login: `after${i}@plant.example`, password: `a password ${i} long` }),
    });
    after.push(made.person_id);
  }
  for (const path of [
    "/api/session",
    "/api/admin/people",
    "/api/admin/snapshots",
    "/api/admin/audit",
  ]) {
    await admin.fetch(path);
  }
  const peopleBefore = s.runtime.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM person")?.n ?? 0;
  assert.ok(peopleBefore >= 11, `people before the restore: ${peopleBefore}`);

  const res = await s.runtime.restore({
    file: snap.file.split("/").pop() as string,
    journal: false,
  });
  console.log(`restore: ${JSON.stringify(res)}`);
  assert.ok(!("ok" in res), `the restore was refused: ${JSON.stringify(res)}`);
  assert.notEqual(res.epoch, snap.epoch);

  const store = s.runtime.authority.store;
  for (const id of before)
    assert.ok(store.get("person", id), "a person of the snapshot is missing");
  for (const id of after)
    assert.equal(store.get("person", id), undefined, "a later person is back");

  // The file kept from before the restore holds every row committed before it.
  const [aside] = readdirSync(s.runtime.snapshotDir).filter((n) => n.startsWith("pre-restore-"));
  assert.ok(aside, "no pre-restore file");
  // A copy of the file alone (its `-wal` is not copied: whatever it held is lost, as at the next
  // start after the swap), opened read-write in a scratch directory.
  const scratch = mkdtempSync(join(tmpdir(), "lkup-restore-bun-"));
  copyFileSync(join(s.runtime.snapshotDir, aside), join(scratch, "kept.db"));
  const kept = await openDatabase(join(scratch, "kept.db"));
  try {
    const n = kept.get<{ n: number }>("SELECT COUNT(*) AS n FROM person")?.n;
    assert.equal(n, peopleBefore, "the pre-restore file lacks rows committed before the restore");
  } finally {
    kept.close();
    rmSync(scratch, { recursive: true, force: true });
  }
  console.log(
    `OK: restored under bun ${Bun.version}; the pre-restore file holds ${peopleBefore} people`,
  );
} finally {
  s.destroy();
}
process.exit(0);
