// The SqliteDriver contract on the runtime's own driver: better-sqlite3 under Node (the gate) and
// bun:sqlite under Bun (the shipped server; `bun --bun x vitest run` runs this file there). One file
// for both, so the two drivers cannot drift apart (contracts §131).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SqliteDriver } from "./driver.ts";
import { ensureMeta, openDatabase, readMeta, writeMeta } from "./open.ts";

let db: SqliteDriver;

beforeEach(async () => {
  db = await openDatabase(":memory:");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, flag INTEGER, data BLOB)");
});

afterEach(() => {
  db.close();
});

describe("the runtime's SQLite driver", () => {
  it("runs, reads and reports changes with positional and named parameters", () => {
    const first = db.run("INSERT INTO t (name, flag, data) VALUES (?, ?, ?)", [
      "a",
      true,
      new Uint8Array([1, 2, 3]),
    ]);
    expect(first).toEqual({ changes: 1, lastInsertRowid: 1 });

    const second = db.run("INSERT INTO t (name, flag) VALUES ($name, $flag)", {
      name: "b",
      flag: false,
    });
    expect(second.lastInsertRowid).toBe(2);
    // Prefixed keys are accepted too.
    db.run("INSERT INTO t (name) VALUES ($name)", { $name: "c" });

    const rows = db.all<{ id: number; name: string; flag: number | null }>(
      "SELECT id, name, flag FROM t ORDER BY id",
    );
    expect(rows).toEqual([
      { id: 1, name: "a", flag: 1 },
      { id: 2, name: "b", flag: 0 },
      { id: 3, name: "c", flag: null },
    ]);

    const blob = db.get<{ data: Uint8Array; len: number }>(
      "SELECT data, length(data) AS len FROM t WHERE id = 1",
    );
    expect(blob?.len).toBe(3);
    expect(Array.from(blob?.data ?? [])).toEqual([1, 2, 3]);

    expect(db.get("SELECT * FROM t WHERE id = ?", [999])).toBeUndefined();
    expect(db.run("UPDATE t SET flag = 1 WHERE flag IS NULL").changes).toBe(1);
  });

  it("applies the contract PRAGMAs", () => {
    expect(db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
    expect(db.get<{ synchronous: number }>("PRAGMA synchronous")?.synchronous).toBe(2);
    // SQLite names the busy_timeout result column "timeout".
    expect(db.get<{ timeout: number }>("PRAGMA busy_timeout")?.timeout).toBe(5000);
  });

  it("commits a transaction and returns its value", () => {
    const count = db.transaction(() => {
      db.run("INSERT INTO t (name) VALUES ('x')");
      db.run("INSERT INTO t (name) VALUES ('y')");
      return db.get<{ n: number }>("SELECT count(*) AS n FROM t")?.n;
    });
    expect(count).toBe(2);
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM t")?.n).toBe(2);
  });

  it("rolls back a failing transaction and rethrows", () => {
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO t (name) VALUES ('doomed')");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM t")?.n).toBe(0);
    // The connection is usable afterwards.
    db.run("INSERT INTO t (name) VALUES ('after')");
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM t")?.n).toBe(1);
  });

  it("nests with SAVEPOINT: an inner failure rolls back only its own level", () => {
    db.transaction(() => {
      db.run("INSERT INTO t (name) VALUES ('outer')");
      expect(() =>
        db.transaction(() => {
          db.run("INSERT INTO t (name) VALUES ('inner')");
          throw new Error("inner failed");
        }),
      ).toThrow("inner failed");
      db.transaction(() => {
        db.run("INSERT INTO t (name) VALUES ('inner-2')");
      });
    });
    const names = db.all<{ name: string }>("SELECT name FROM t ORDER BY id").map((r) => r.name);
    expect(names).toEqual(["outer", "inner-2"]);
  });

  it("nests with SAVEPOINT: an outer failure discards committed inner work", () => {
    expect(() =>
      db.transaction(() => {
        db.transaction(() => {
          db.run("INSERT INTO t (name) VALUES ('inner')");
        });
        throw new Error("outer failed");
      }),
    ).toThrow("outer failed");
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM t")?.n).toBe(0);
  });

  it("ensureMeta records the identity once and keeps the stored one", () => {
    const identity = { instanceId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" };
    expect(ensureMeta(db, identity)).toEqual(identity);
    const other = { instanceId: "01ARZ3NDEKTSV4RRFFQ69G5FAX" };
    expect(ensureMeta(db, other)).toEqual(identity);
    writeMeta(db, "probe", "1");
    writeMeta(db, "probe", "2");
    expect(readMeta(db, "probe")).toBe("2");
    expect(readMeta(db, "missing")).toBeUndefined();
  });

  // A snapshot, a `pre-restore-*.db` and the database of a stopped server are WAL-mode files with no
  // `-wal` / `-shm` beside them; bun:sqlite's plain read-only open cannot read them (contracts §131).
  it("opens a WAL-mode file read-only without its -wal/-shm, reads it and refuses writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lkup-driver-"));
    try {
      const file = join(dir, "snap.db");
      const writer = await openDatabase(file);
      writer.exec("CREATE TABLE t (a INTEGER)");
      writer.run("INSERT INTO t (a) VALUES (1)");
      writer.close();
      for (const side of ["-wal", "-shm"]) rmSync(`${file}${side}`, { force: true });
      const ro = await openDatabase(file, { readonly: true });
      try {
        expect(ro.get<{ n: number }>("SELECT COUNT(*) AS n FROM t")?.n).toBe(1);
        expect(() => ro.run("INSERT INTO t (a) VALUES (2)")).toThrow(/readonly/);
      } finally {
        ro.close();
      }
      await expect(openDatabase(join(dir, "missing.db"), { readonly: true })).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
