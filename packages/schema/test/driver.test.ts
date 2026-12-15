import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";

describe("createBetterSqlite3Driver", () => {
  it("opens with foreign_keys=ON and synchronous=FULL", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    expect(driver.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
    expect(driver.get<{ synchronous: number }>("PRAGMA synchronous")?.synchronous).toBe(2);
    driver.close();
  });

  it("uses WAL for file databases", () => {
    const dir = mkdtempSync(join(tmpdir(), "lkup-schema-"));
    const driver = createBetterSqlite3Driver(join(dir, "t.db"));
    expect(driver.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode).toBe("wal");
    driver.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("binds positional and named params, booleans and bytes", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    driver.exec("CREATE TABLE t (a INTEGER, b TEXT, c BLOB)");
    driver.run("INSERT INTO t VALUES (?, ?, ?)", [true, "x", new Uint8Array([1, 2])]);
    driver.run("INSERT INTO t VALUES (@a, @b, @c)", { a: false, b: "y", c: null });
    const rows = driver.all<{ a: number; b: string; c: Uint8Array | null }>(
      "SELECT * FROM t ORDER BY b",
    );
    expect(rows.map((r) => [r.a, r.b])).toEqual([
      [1, "x"],
      [0, "y"],
    ]);
    expect(Array.from(rows[0]?.c ?? [])).toEqual([1, 2]);
    expect(driver.run("DELETE FROM t").changes).toBe(2);
    driver.close();
  });

  it("commits the outer transaction and rolls back only the failed inner savepoint", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    driver.exec("CREATE TABLE t (v TEXT)");
    driver.transaction(() => {
      driver.run("INSERT INTO t VALUES ('outer')");
      expect(() =>
        driver.transaction(() => {
          driver.run("INSERT INTO t VALUES ('inner')");
          throw new Error("boom");
        }),
      ).toThrow("boom");
      driver.run("INSERT INTO t VALUES ('after')");
    });
    expect(driver.all<{ v: string }>("SELECT v FROM t ORDER BY v").map((r) => r.v)).toEqual([
      "after",
      "outer",
    ]);
    driver.close();
  });

  it("a failing outer transaction discards inner work too", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    driver.exec("CREATE TABLE t (v TEXT)");
    expect(() =>
      driver.transaction(() => {
        driver.transaction(() => driver.run("INSERT INTO t VALUES ('inner')"));
        throw new Error("outer failed");
      }),
    ).toThrow("outer failed");
    expect(driver.all("SELECT * FROM t")).toEqual([]);
    // The driver is usable afterwards.
    driver.transaction(() => driver.run("INSERT INTO t VALUES ('ok')"));
    expect(driver.all("SELECT * FROM t")).toHaveLength(1);
    driver.close();
  });

  it("returns the value of the transaction body", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    expect(driver.transaction(() => driver.transaction(() => 42))).toBe(42);
    driver.close();
  });
});
