import { getTableColumns, getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import { appliedMigrations, MIGRATIONS, migrate } from "../src/migrate.ts";
import { TABLES } from "../src/registry.ts";
import { SCHEMA_VERSION } from "../src/version.ts";

function tableNames(driver: ReturnType<typeof createBetterSqlite3Driver>): string[] {
  return driver
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .map((r) => r.name);
}

describe("migrate", () => {
  it("creates every registry table from an empty database", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const result = migrate(driver);
    expect(result.applied).toEqual(MIGRATIONS.map((m) => m.id));
    const names = tableNames(driver);
    for (const spec of Object.values(TABLES)) {
      expect(names, `table ${spec.name}`).toContain(spec.name);
      expect(getTableName(spec.table)).toBe(spec.name);
    }
    expect(names).toContain("schema_migrations");
    driver.close();
  });

  it("creates every Drizzle column (bundled SQL is in step with src/tables)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    migrate(driver);
    for (const spec of Object.values(TABLES)) {
      const actual = driver
        .all<{ name: string }>(`PRAGMA table_info(${spec.name})`)
        .map((c) => c.name)
        .sort();
      const expected = Object.values(getTableColumns(spec.table))
        .map((c) => c.name)
        .sort();
      expect(actual, spec.name).toEqual(expected);
    }
    driver.close();
  });

  it("is idempotent: a second run applies nothing", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    migrate(driver);
    expect(migrate(driver).applied).toEqual([]);
    expect(appliedMigrations(driver)).toEqual(MIGRATIONS.map((m) => m.id));
    driver.close();
  });

  it("applies only migrations that are missing", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    migrate(driver);
    const extra = { id: "9999_probe", sql: "CREATE TABLE probe (x INTEGER)" };
    expect(migrate(driver, [...MIGRATIONS, extra]).applied).toEqual(["9999_probe"]);
    expect(tableNames(driver)).toContain("probe");
    driver.close();
  });

  it("rolls a failing migration back as a unit", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    migrate(driver);
    const bad = {
      id: "9999_bad",
      sql: "CREATE TABLE half (x INTEGER); CREATE TABLE half (x INTEGER);",
    };
    expect(() => migrate(driver, [...MIGRATIONS, bad])).toThrow();
    expect(tableNames(driver)).not.toContain("half");
    expect(appliedMigrations(driver)).not.toContain("9999_bad");
    driver.close();
  });

  it("0027_org_parts keeps every part, its links and its indexes, and lets a part go org-wide (contracts §76)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id === "0027_org_parts");
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t}),
               ('S2', 'O1', 'B', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, created_at, updated_at) VALUES ('A1', 'S1', 'Press', ${t}, ${t});
      INSERT INTO storeroom (id, site_id, created_at, updated_at) VALUES ('R1', 'S1', ${t}, ${t});
      INSERT INTO part (id, site_id, code, name, unit, unit_cost, min_qty, max_qty, bin, created_at, updated_at, deleted_at, _clocks)
        VALUES ('P1', 'S1', 'P-0001', 'Bearing', 'pc', 4.5, 2, 10, 'A-1', ${t}, ${t}, NULL, '{"name":{"hlc":"x","op_id":"y"}}'),
               ('P2', 'S2', 'P-0001', 'Belt', 'm', NULL, NULL, NULL, NULL, ${t}, ${t}, ${t + 1}, '{}');
      INSERT INTO part_compatibility (id, site_id, part_id, asset_id, created_at, updated_at)
        VALUES ('C1', 'S1', 'P1', 'A1', ${t}, ${t});
      INSERT INTO component_instance (id, site_id, serial, name, part_id, created_at, updated_at)
        VALUES ('K1', 'S1', 'SN-1', 'Motor', 'P1', ${t}, ${t});
      INSERT INTO inventory_movement (id, site_id, part_id, storeroom_id, delta, reason, by, at)
        VALUES ('M1', 'S1', 'P1', 'R1', 5, 'receipt', 'U1', ${t});
    `);
    const before = driver.all("SELECT * FROM part ORDER BY id");
    // Only 0027 itself: later migrations may add columns to `part` (0033_vendors: `vendor_id`).
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual(["0027_org_parts"]);
    expect(driver.all("SELECT * FROM part ORDER BY id")).toEqual(before);
    expect(driver.all<{ id: string }>("SELECT id FROM part_compatibility")).toEqual([{ id: "C1" }]);
    expect(driver.all<{ part_id: string }>("SELECT part_id FROM component_instance")).toEqual([
      { part_id: "P1" },
    ]);
    expect(driver.all<{ id: string }>("SELECT id FROM inventory_movement")).toEqual([{ id: "M1" }]);
    const indexes = driver
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'part' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .map((r) => r.name);
    expect(indexes).toEqual(["part_category_idx", "part_site_code_uq", "part_site_idx"]);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    // The rebuilt table still checks its keys, and a part may now belong to no site.
    driver.run("UPDATE part SET site_id = NULL WHERE id = 'P1'");
    expect(
      driver.get<{ site_id: string | null }>("SELECT site_id FROM part WHERE id = 'P1'"),
    ).toEqual({
      site_id: null,
    });
    expect(() => driver.run("UPDATE part SET site_id = 'S9' WHERE id = 'P1'")).toThrow();
    expect(() =>
      driver.run(
        "INSERT INTO part_compatibility (id, site_id, part_id, asset_id, created_at, updated_at) VALUES ('C2', 'S1', 'P9', 'A1', 1, 1)",
      ),
    ).toThrow();
    driver.close();
  });

  it("the storerooms migration keeps every movement and every total exact (contracts §100.10)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_storerooms"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t}),
               ('S2', 'O1', 'B', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO storeroom (id, site_id, name, code, created_at, updated_at)
        VALUES ('R1', 'S1', 'Storeroom', 'MAIN', ${t}, ${t}),
               ('R2', 'S2', 'Crib', 'MAIN', ${t}, ${t});
      INSERT INTO part (id, site_id, code, name, unit, unit_cost, created_at, updated_at)
        VALUES ('P1', 'S1', 'P-0001', 'Bearing', 'pc', 4.5, ${t}, ${t}),
               ('P2', NULL, 'P-0002', 'Belt', 'm', 2.25, ${t}, ${t});
      INSERT INTO inventory_movement (id, site_id, part_id, storeroom_id, delta, reason, unit_cost_at, by, at, retracts)
        VALUES ('M1', 'S1', 'P1', 'R1', 10, 'receipt', 4.5, 'U1', ${t}, NULL),
               ('M2', 'S1', 'P1', 'R1', -3, 'consumption', 4.5, 'U1', ${t + 1}, NULL),
               ('M3', 'S1', 'P1', 'R1', -3, 'consumption', 4.5, 'U1', ${t + 2}, 'M2'),
               ('M4', 'S1', 'P1', 'R1', -2, 'consumption', 4.5, 'U1', ${t + 3}, NULL),
               ('M5', 'S1', 'P2', 'R1', 7.5, 'receipt', 2.25, 'U1', ${t + 4}, NULL),
               ('M6', 'S2', 'P2', 'R2', 4, 'receipt', 2.25, 'U1', ${t + 5}, NULL),
               ('M7', 'S2', 'P2', 'R2', -1.25, 'adjustment', NULL, 'U1', ${t + 6}, NULL);
    `);
    const totals = (): unknown[] =>
      driver.all(
        `SELECT part_id, site_id, storeroom_id, ROUND(SUM(delta), 6) AS qty FROM inventory_movement
         WHERE retracts IS NULL
           AND id NOT IN (SELECT retracts FROM inventory_movement WHERE retracts IS NOT NULL)
         GROUP BY part_id, site_id, storeroom_id
         ORDER BY part_id, site_id`,
      );
    const before = totals();
    const rows = driver.all("SELECT * FROM inventory_movement ORDER BY id");
    const rooms = driver.all("SELECT * FROM storeroom ORDER BY id");
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(totals()).toEqual(before);
    expect(before).toEqual([
      { part_id: "P1", site_id: "S1", storeroom_id: "R1", qty: 8 },
      { part_id: "P2", site_id: "S1", storeroom_id: "R1", qty: 7.5 },
      { part_id: "P2", site_id: "S2", storeroom_id: "R2", qty: 2.75 },
    ]);
    // Every old row as it was, with the new column empty; every storeroom as it was, no location.
    expect(driver.all("SELECT * FROM inventory_movement ORDER BY id")).toEqual(
      (rows as Record<string, unknown>[]).map((r) => ({ ...r, transfer_id: null })),
    );
    expect(driver.all("SELECT * FROM storeroom ORDER BY id")).toEqual(
      (rooms as Record<string, unknown>[]).map((r) => ({ ...r, location_id: null })),
    );
    expect(driver.all("SELECT id FROM part_storeroom_limits")).toEqual([]);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    // The new keys hold: a storeroom's location and a limits row's storeroom must exist.
    expect(() => driver.run("UPDATE storeroom SET location_id = 'L9' WHERE id = 'R1'")).toThrow();
    expect(() =>
      driver.run(
        "INSERT INTO part_storeroom_limits (id, site_id, part_id, storeroom_id, created_at, updated_at) VALUES ('X1', 'S1', 'P1', 'R9', 1, 1)",
      ),
    ).toThrow();
    driver.close();
  });

  it("the purchase orders migration keeps every movement and every total exact (contracts §103)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_purchase_orders"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO storeroom (id, site_id, name, code, created_at, updated_at)
        VALUES ('R1', 'S1', 'Storeroom', 'MAIN', ${t}, ${t}),
               ('R0', 'S1', 'Crib', 'CRIB', ${t}, ${t});
      INSERT INTO part (id, site_id, code, name, unit, unit_cost, created_at, updated_at)
        VALUES ('P1', 'S1', 'P-0001', 'Bearing', 'pc', 4.5, ${t}, ${t});
      INSERT INTO inventory_movement (id, site_id, part_id, storeroom_id, delta, reason, unit_cost_at, by, at, retracts, transfer_id)
        VALUES ('M1', 'S1', 'P1', 'R1', 10, 'receipt', 4.5, 'U1', ${t}, NULL, NULL),
               ('M2', 'S1', 'P1', 'R1', -3, 'consumption', 4.5, 'U1', ${t + 1}, NULL, NULL),
               ('M3', 'S1', 'P1', 'R1', -2, 'transfer', NULL, 'U1', ${t + 2}, NULL, 'T1'),
               ('M4', 'S1', 'P1', 'R0', 2, 'transfer', NULL, 'U1', ${t + 3}, NULL, 'T1');
    `);
    const totals = (): unknown[] =>
      driver.all(
        `SELECT part_id, storeroom_id, ROUND(SUM(delta), 6) AS qty FROM inventory_movement
         WHERE retracts IS NULL GROUP BY part_id, storeroom_id ORDER BY storeroom_id`,
      );
    const before = totals();
    const rows = driver.all("SELECT * FROM inventory_movement ORDER BY id");
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(totals()).toEqual(before);
    expect(before).toEqual([
      { part_id: "P1", storeroom_id: "R0", qty: 2 },
      { part_id: "P1", storeroom_id: "R1", qty: 5 },
    ]);
    // Every old row as it was, the two new columns empty; the three tables empty.
    expect(driver.all("SELECT * FROM inventory_movement ORDER BY id")).toEqual(
      (rows as Record<string, unknown>[]).map((r) => ({
        ...r,
        po_line_id: null,
        over_receipt: null,
      })),
    );
    for (const table of ["purchase_order", "purchase_order_line", "po_approval"]) {
      expect(driver.all(`SELECT id FROM ${table}`)).toEqual([]);
    }
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    // The new keys hold: a receipt's line must exist; a PO's vendor must exist.
    expect(() =>
      driver.run(
        `INSERT INTO inventory_movement (id, site_id, part_id, storeroom_id, delta, reason, by, at, po_line_id) VALUES ('M9', 'S1', 'P1', 'R1', 1, 'receipt', 'U1', ${t}, 'L9')`,
      ),
    ).toThrow();
    expect(() =>
      driver.run(
        `INSERT INTO purchase_order (id, site_id, vendor_id, created_at, updated_at) VALUES ('PO1', 'S1', 'V9', ${t}, ${t})`,
      ),
    ).toThrow();
    driver.close();
  });

  it("the stock counts migration keeps every movement and every total exact (contracts §104)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_stock_counts"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO storeroom (id, site_id, name, code, created_at, updated_at)
        VALUES ('R1', 'S1', 'Storeroom', 'MAIN', ${t}, ${t}),
               ('R0', 'S1', 'Crib', 'CRIB', ${t}, ${t});
      INSERT INTO part (id, site_id, code, name, unit, unit_cost, created_at, updated_at)
        VALUES ('P1', 'S1', 'P-0001', 'Bearing', 'pc', 4.5, ${t}, ${t});
      INSERT INTO inventory_movement (id, site_id, part_id, storeroom_id, delta, reason, unit_cost_at, by, at, retracts, transfer_id)
        VALUES ('M1', 'S1', 'P1', 'R1', 10, 'receipt', 4.5, 'U1', ${t}, NULL, NULL),
               ('M2', 'S1', 'P1', 'R1', -3, 'transfer', 4.5, 'U1', ${t + 1}, NULL, 'T1'),
               ('M3', 'S1', 'P1', 'R0', 3, 'transfer', 4.5, 'U1', ${t + 1}, NULL, 'T1'),
               ('M4', 'S1', 'P1', 'R0', -1, 'consumption', 4.5, 'U1', ${t + 2}, NULL, NULL),
               ('M5', 'S1', 'P1', 'R0', -1, 'consumption', 4.5, 'U1', ${t + 3}, 'M4', NULL);
    `);
    const totals = (): unknown[] =>
      driver.all(
        `SELECT part_id, storeroom_id, ROUND(SUM(delta), 6) AS qty FROM inventory_movement
         WHERE retracts IS NULL
           AND id NOT IN (SELECT retracts FROM inventory_movement WHERE retracts IS NOT NULL)
         GROUP BY part_id, storeroom_id ORDER BY storeroom_id`,
      );
    const before = totals();
    const rows = driver.all("SELECT * FROM inventory_movement ORDER BY id");
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(totals()).toEqual(before);
    expect(before).toEqual([
      { part_id: "P1", storeroom_id: "R0", qty: 3 },
      { part_id: "P1", storeroom_id: "R1", qty: 7 },
    ]);
    // Every old row as it was, the new column empty; the new tables empty.
    expect(driver.all("SELECT * FROM inventory_movement ORDER BY id")).toEqual(
      (rows as Record<string, unknown>[]).map((r) => ({ ...r, count_id: null })),
    );
    expect(driver.all("SELECT id FROM stock_count")).toEqual([]);
    expect(driver.all("SELECT id FROM stock_count_line")).toEqual([]);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    // The new keys hold: a session's storeroom and a line's session must exist; a session starts open.
    expect(() =>
      driver.run(
        "INSERT INTO stock_count (id, site_id, storeroom_id, started_by, created_at, updated_at) VALUES ('C1', 'S1', 'R9', 'U1', 1, 1)",
      ),
    ).toThrow();
    driver.exec(`
      INSERT INTO person (id, name, created_at, updated_at) VALUES ('U1', 'Ann', ${t}, ${t});
      INSERT INTO stock_count (id, site_id, storeroom_id, started_by, created_at, updated_at)
        VALUES ('C1', 'S1', 'R1', 'U1', ${t}, ${t});
    `);
    expect(driver.all("SELECT status, blind FROM stock_count")).toEqual([
      { status: "open", blind: 0 },
    ]);
    expect(() =>
      driver.run(
        "INSERT INTO stock_count_line (id, site_id, count_id, part_id, qty, by, at) VALUES ('L1', 'S1', 'C9', 'P1', 2, 'U1', 1)",
      ),
    ).toThrow();
    driver.close();
  });

  it("the transition reason migration keeps every transition as it was and adds an empty, keyed column (contracts §112)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_transition_reason_def"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO work_order (id, site_id, title, created_at, updated_at)
        VALUES ('W1', 'S1', 'Pump', ${t}, ${t});
      INSERT INTO hold_reason_def (id, site_id, label, created_at, updated_at)
        VALUES ('H1', 'S1', 'Crane', ${t}, ${t});
      INSERT INTO wo_status_transition (id, work_order_id, from_status, to_status, reason, by, at)
        VALUES ('T1', 'W1', 'open', 'in_progress', NULL, 'U1', ${t}),
               ('T2', 'W1', 'in_progress', 'on_hold', 'other', 'U1', ${t + 1}),
               ('T3', 'W1', 'on_hold', 'in_progress', NULL, 'U1', ${t + 2});
    `);
    const rows = driver.all("SELECT * FROM wo_status_transition ORDER BY id");
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    // Every old row as it was, the new column empty (no backfill).
    expect(driver.all("SELECT * FROM wo_status_transition ORDER BY id")).toEqual(
      (rows as Record<string, unknown>[]).map((r) => ({ ...r, reason_def_id: null })),
    );
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    // The key holds: the reason must exist; an existing one is kept on a new row.
    expect(() =>
      driver.run(
        "INSERT INTO wo_status_transition (id, work_order_id, from_status, to_status, reason, reason_def_id, by, at) VALUES ('T4', 'W1', 'in_progress', 'on_hold', 'other', 'H9', 'U1', 1)",
      ),
    ).toThrow();
    driver.run(
      "INSERT INTO wo_status_transition (id, work_order_id, from_status, to_status, reason, reason_def_id, by, at) VALUES ('T4', 'W1', 'in_progress', 'on_hold', 'other', 'H1', 'U1', 1)",
    );
    expect(
      driver.all(
        "SELECT id, reason_def_id FROM wo_status_transition WHERE reason_def_id IS NOT NULL",
      ),
    ).toEqual([{ id: "T4", reason_def_id: "H1" }]);
    driver.close();
  });

  it("the GL codes migration adds two tables and a nullable key to three, and leaves every old row as it was (contracts §122)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_gl_budgets"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO category (id, name, applies_to, created_at, updated_at)
        VALUES ('C1', 'Mechanical', 'work_order', ${t}, ${t}), ('C2', 'Bearings', 'part', ${t}, ${t});
      INSERT INTO work_order (id, site_id, title, created_at, updated_at)
        VALUES ('W1', 'S1', 'Pump', ${t}, ${t});
      INSERT INTO additional_cost (id, site_id, work_order_id, amount, label, by, at)
        VALUES ('X1', 'S1', 'W1', 300, 'Crane', 'U1', ${t});
      INSERT INTO vendor (id, site_id, name, created_at, updated_at)
        VALUES ('V1', 'S1', 'Acme', ${t}, ${t});
      INSERT INTO part (id, site_id, code, name, created_at, updated_at)
        VALUES ('P1', 'S1', 'P-1', 'Bearing', ${t}, ${t});
      INSERT INTO storeroom (id, site_id, name, created_at, updated_at)
        VALUES ('R1', 'S1', 'Main', ${t}, ${t});
      INSERT INTO purchase_order (id, site_id, vendor_id, status, created_at, updated_at)
        VALUES ('O9', 'S1', 'V1', 'draft', ${t}, ${t});
      INSERT INTO purchase_order_line
        (id, site_id, purchase_order_id, part_id, storeroom_id, qty, unit_price, created_at, updated_at)
        VALUES ('L1', 'S1', 'O9', 'P1', 'R1', 10, 5, ${t}, ${t});
    `);
    const before = {
      category: driver.all("SELECT * FROM category ORDER BY id"),
      cost: driver.all("SELECT * FROM additional_cost ORDER BY id"),
      line: driver.all("SELECT * FROM purchase_order_line ORDER BY id"),
    };
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    // Every old row as it was, the new column empty (no backfill, no rewrite).
    const withNull = (rows: unknown[]) =>
      (rows as Record<string, unknown>[]).map((r) => ({ ...r, gl_code_id: null }));
    expect(driver.all("SELECT * FROM category ORDER BY id")).toEqual(withNull(before.category));
    expect(driver.all("SELECT * FROM additional_cost ORDER BY id")).toEqual(withNull(before.cost));
    expect(driver.all("SELECT * FROM purchase_order_line ORDER BY id")).toEqual(
      withNull(before.line),
    );
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    // The new tables: columns, the default of `active`, the indexes — and no unique index (a typo
    // or two managers offline must reach the invariants, not a constraint error).
    const columns = (table: string) =>
      driver.all<{ name: string; notnull: number }>(`PRAGMA table_info(${table})`);
    const gl = columns("gl_code");
    expect(gl.map((c) => c.name)).toEqual(
      expect.arrayContaining(["id", "site_id", "code", "name", "active"]),
    );
    expect(gl.find((c) => c.name === "site_id")?.notnull).toBe(0);
    expect(gl.find((c) => c.name === "code")?.notnull).toBe(1);
    const bud = columns("budget");
    expect(bud.find((c) => c.name === "site_id")?.notnull).toBe(1);
    expect(bud.find((c) => c.name === "year")?.notnull).toBe(1);
    expect(bud.find((c) => c.name === "gl_code_id")?.notnull).toBe(0);
    expect(bud.find((c) => c.name === "amount")?.notnull).toBe(1);
    // The ones CREATE INDEX made (origin "c"): the primary key's own index is unique, of course.
    const indexes = (table: string) =>
      driver
        .all<{ name: string; unique: number; origin: string }>(`PRAGMA index_list(${table})`)
        .filter((i) => i.origin === "c");
    expect(indexes("gl_code").map((i) => i.name)).toEqual(["gl_code_site_idx"]);
    expect(
      indexes("budget")
        .map((i) => i.name)
        .sort(),
    ).toEqual(["budget_gl_code_idx", "budget_site_year_idx"]);
    expect([...indexes("gl_code"), ...indexes("budget")].some((i) => i.unique === 1)).toBe(false);
    // The keys hold: a code that does not exist is refused on all five columns; `active` defaults on.
    driver.run(
      `INSERT INTO gl_code (id, site_id, code, name, created_at, updated_at) VALUES ('G1', NULL, '6100', 'Maintenance', ${t}, ${t})`,
    );
    expect(driver.all("SELECT active FROM gl_code")).toEqual([{ active: 1 }]);
    for (const sql of [
      "UPDATE category SET gl_code_id = 'G9' WHERE id = 'C1'",
      "UPDATE additional_cost SET gl_code_id = 'G9' WHERE id = 'X1'",
      "UPDATE purchase_order_line SET gl_code_id = 'G9' WHERE id = 'L1'",
      `INSERT INTO budget (id, site_id, year, gl_code_id, amount, created_at, updated_at) VALUES ('B1', 'S1', 2026, 'G9', 1, ${t}, ${t})`,
      `INSERT INTO budget (id, site_id, year, gl_code_id, amount, created_at, updated_at) VALUES ('B1', 'S9', 2026, NULL, 1, ${t}, ${t})`,
    ]) {
      expect(() => driver.run(sql), sql).toThrow();
    }
    for (const sql of [
      "UPDATE category SET gl_code_id = 'G1' WHERE id = 'C1'",
      "UPDATE additional_cost SET gl_code_id = 'G1' WHERE id = 'X1'",
      "UPDATE purchase_order_line SET gl_code_id = 'G1' WHERE id = 'L1'",
      `INSERT INTO budget (id, site_id, year, gl_code_id, amount, created_at, updated_at) VALUES ('B1', 'S1', 2026, NULL, 1000, ${t}, ${t})`,
      `INSERT INTO budget (id, site_id, year, gl_code_id, amount, created_at, updated_at) VALUES ('B2', 'S1', 2026, 'G1', 100, ${t}, ${t})`,
      // Two live rows of one key are for the sync invariant to refuse, not for the database.
      `INSERT INTO budget (id, site_id, year, gl_code_id, amount, created_at, updated_at) VALUES ('B3', 'S1', 2026, 'G1', 200, ${t}, ${t})`,
    ])
      driver.run(sql);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("change_log (contracts §117.1): a server-only table with its three indexes and no keys", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    migrate(driver);
    expect(TABLES.change_log.kind).toBe("server-only");
    expect(TABLES.change_log.syncable).toBe(false);
    expect(
      driver.all<{ name: string; notnull: number; pk: number }>("PRAGMA table_info(change_log)"),
    ).toEqual(
      [
        ["id", 1, 1],
        ["epoch_id", 1, 0],
        ["server_seq", 1, 0],
        ["entity", 1, 0],
        ["entity_id", 1, 0],
        ["root_entity", 1, 0],
        ["root_id", 1, 0],
        ["root2_entity", 0, 0],
        ["root2_id", 0, 0],
        ["site_id", 0, 0],
        ["actor_id", 1, 0],
        ["node_id", 1, 0],
        ["node_kind", 1, 0],
        ["at", 1, 0],
        ["received_at", 1, 0],
        ["kind", 1, 0],
        ["fields", 0, 0],
        ["reason", 0, 0],
        // Contracts §119.16 (migration `_automations`): the rule behind a server-made line.
        ["rule_id", 0, 0],
        ["rule_name", 0, 0],
        // Contracts §147.5 (migration `_downtime_source`): the device behind a bridge-made line.
        ["device_link_id", 0, 0],
        ["device_name", 0, 0],
      ].map(([name, notnull, pk]) => expect.objectContaining({ name, notnull, pk })),
    );
    const indexes = driver.all<{ name: string; sql: string | null }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'change_log' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    expect(indexes.map((i) => i.name)).toEqual([
      "change_log_epoch_seq_uq",
      "change_log_root2_idx",
      "change_log_root_idx",
    ]);
    expect(indexes.find((i) => i.name === "change_log_epoch_seq_uq")?.sql).toContain("UNIQUE");
    expect(indexes.find((i) => i.name === "change_log_root2_idx")?.sql).toContain("IS NOT NULL");
    expect(driver.all("PRAGMA foreign_key_list(change_log)")).toEqual([]);
    // The integer key is the rowid (acceptance order), and (epoch, seq) is unique.
    const row = (seq: number) =>
      `INSERT INTO change_log (epoch_id, server_seq, entity, entity_id, root_entity, root_id, actor_id, node_id, node_kind, at, received_at, kind)
       VALUES ('E1', ${seq}, 'work_order', 'W1', 'work_order', 'W1', 'U1', 'N1', 'phone', 1, 2, 'create')`;
    driver.exec(row(1));
    driver.exec(row(2));
    expect(driver.all<{ id: number }>("SELECT id FROM change_log ORDER BY id")).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
    expect(() => driver.exec(row(2))).toThrow();
    driver.exec(row(2).replace("INSERT", "INSERT OR IGNORE"));
    expect(driver.get<{ n: number }>("SELECT count(*) AS n FROM change_log")?.n).toBe(2);
    driver.close();
  });

  it("the api tokens migration leaves nodes and sessions as they were and adds the two server-only tables (contracts §115)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_api_tokens"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO person (id, name, created_at, updated_at) VALUES ('U1', 'Ann', ${t}, ${t});
      INSERT INTO node (id, person_id, kind, public_key, label, created_at, last_seen_at)
        VALUES ('N0', NULL, 'server', 'pk0', 'this server', ${t}, NULL),
               ('N1', 'U1', 'phone', 'pk1', 'Ann phone', ${t}, ${t + 5}),
               ('N2', NULL, 'signer', 'pk2', 'Contractor links', ${t}, NULL);
      INSERT INTO session (id, token_hash, person_id, role, node_id, created_at, last_seen_at, expires_at)
        VALUES ('S1', 'h1', 'U1', 'admin', 'N1', ${t}, ${t}, ${t + 1000});
    `);
    const nodes = driver.all("SELECT * FROM node ORDER BY id");
    const sessions = driver.all("SELECT * FROM session ORDER BY id");
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    // No row rewritten, no column added to an old table.
    expect(driver.all("SELECT * FROM node ORDER BY id")).toEqual(nodes);
    expect(driver.all("SELECT * FROM session ORDER BY id")).toEqual(sessions);
    expect(driver.all("SELECT node_id FROM api_token")).toEqual([]);
    expect(driver.all("SELECT node_id FROM api_idempotency")).toEqual([]);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    // A token is a node of kind api_token (a text enum: no SQL check) and a row of api_token.
    driver.exec(`
      INSERT INTO node (id, person_id, kind, public_key, label, created_at)
        VALUES ('N3', 'U1', 'api_token', 'pk3', 'ERP', ${t}),
               ('N4', 'U1', 'api_token', 'pk4', 'BI', ${t});
      INSERT INTO api_token (node_id, name, person_id, token_hash, hint, private_key, scope, created_by, created_at)
        VALUES ('N3', 'ERP', 'U1', 'hash-1', 'AbCd', 'key3', 'read', 'U1', ${t});
    `);
    // The hash is unique; a token needs its node and its person; the idempotency key is unique per node.
    expect(() =>
      driver.run(
        "INSERT INTO api_token (node_id, name, person_id, token_hash, hint, private_key, scope, created_by, created_at) VALUES ('N4', 'BI', 'U1', 'hash-1', 'EfGh', 'key4', 'write', 'U1', 1)",
      ),
    ).toThrow();
    expect(() =>
      driver.run(
        "INSERT INTO api_token (node_id, name, person_id, token_hash, hint, private_key, scope, created_by, created_at) VALUES ('N9', 'X', 'U1', 'hash-2', 'EfGh', 'key9', 'write', 'U1', 1)",
      ),
    ).toThrow();
    expect(() =>
      driver.run(
        "INSERT INTO api_token (node_id, name, person_id, token_hash, hint, private_key, scope, created_by, created_at) VALUES ('N4', 'BI', 'U9', 'hash-2', 'EfGh', 'key4', 'write', 'U1', 1)",
      ),
    ).toThrow();
    driver.exec(`
      INSERT INTO api_idempotency (node_id, key, request_hash, created_at) VALUES ('N3', 'k1', 'r1', ${t});
      INSERT INTO api_idempotency (node_id, key, request_hash, created_at) VALUES ('N4', 'k1', 'r1', ${t});
    `);
    expect(() =>
      driver.run(
        "INSERT INTO api_idempotency (node_id, key, request_hash, created_at) VALUES ('N3', 'k1', 'r2', 1)",
      ),
    ).toThrow();
    // The request's planned writes are kept in `plan` (nullable: a row with an outcome has none).
    expect(driver.all("SELECT plan FROM api_idempotency ORDER BY node_id")).toEqual([
      { plan: null },
      { plan: null },
    ]);
    driver.run("UPDATE api_idempotency SET plan = '{}' WHERE node_id = 'N3'");
    expect(driver.get("SELECT plan FROM api_idempotency WHERE node_id = 'N3'")).toEqual({
      plan: "{}",
    });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the webhooks migration adds three server-only tables and leaves every row alone (contracts §116)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_webhooks"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO person (id, name, created_at, updated_at) VALUES ('U1', 'Ann', ${t}, ${t});
    `);
    const before = {
      site: driver.all("SELECT * FROM site ORDER BY id"),
      person: driver.all("SELECT * FROM person ORDER BY id"),
    };
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver).filter((n) => !tablesBefore.includes(n))).toEqual([
      "log_cursor",
      "webhook",
      "webhook_delivery",
    ]);
    // All three are server-only, as the registry says.
    for (const name of ["log_cursor", "webhook", "webhook_delivery"] as const) {
      expect(TABLES[name].kind).toBe("server-only");
      expect(TABLES[name].syncable).toBe(false);
    }
    // Existing rows are untouched; the new tables start empty.
    expect(driver.all("SELECT * FROM site ORDER BY id")).toEqual(before.site);
    expect(driver.all("SELECT * FROM person ORDER BY id")).toEqual(before.person);
    for (const name of ["log_cursor", "webhook", "webhook_delivery"]) {
      expect(driver.all(`SELECT * FROM ${name}`)).toEqual([]);
    }
    // The defaults of §116: JSON, active, no failures; a delivery waits, unsent, not a test.
    driver.exec(`
      INSERT INTO webhook (id, name, url, secret, kinds, created_by, created_at, updated_at)
        VALUES ('W1', 'ERP', 'http://erp.lan/hook', 'whsec_x', '["work_order.done"]', 'U1', ${t}, ${t});
      INSERT INTO webhook_delivery (id, webhook_id, event_id, kind, body, created_at)
        VALUES ('D1', 'W1', 'E1', 'work_order.done', '{}', ${t});
    `);
    expect(
      driver.all("SELECT site_id, format, locale, active, failures, paused_reason FROM webhook"),
    ).toEqual([
      { site_id: null, format: "json", locale: null, active: 1, failures: 0, paused_reason: null },
    ]);
    expect(
      driver.all("SELECT status, attempts, next_at, test, delivered_at FROM webhook_delivery"),
    ).toEqual([{ status: "pending", attempts: 0, next_at: null, test: 0, delivered_at: null }]);
    // One delivery per (webhook, event): a re-handed batch adds nothing, a second webhook still gets it.
    expect(() =>
      driver.run(
        "INSERT INTO webhook_delivery (id, webhook_id, event_id, kind, body, created_at) VALUES ('D2', 'W1', 'E1', 'work_order.done', '{}', 1)",
      ),
    ).toThrow();
    driver.run(
      "INSERT OR IGNORE INTO webhook_delivery (id, webhook_id, event_id, kind, body, created_at) VALUES ('D3', 'W1', 'E1', 'work_order.done', '{}', 1)",
    );
    expect(driver.all("SELECT id FROM webhook_delivery")).toEqual([{ id: "D1" }]);
    // The keys hold: a webhook's site and a delivery's webhook must exist (no cascade).
    expect(() =>
      driver.run(
        "INSERT INTO webhook (id, name, url, secret, kinds, site_id, created_by, created_at, updated_at) VALUES ('W2', 'x', 'http://a', 's', '[]', 'S9', 'U1', 1, 1)",
      ),
    ).toThrow();
    expect(() =>
      driver.run(
        "INSERT INTO webhook_delivery (id, webhook_id, event_id, kind, body, created_at) VALUES ('D4', 'W9', 'E1', 'x', '{}', 1)",
      ),
    ).toThrow();
    expect(() => driver.run("DELETE FROM webhook WHERE id = 'W1'")).toThrow();
    // A cursor is one row per name.
    driver.run(
      "INSERT INTO log_cursor (name, epoch, seq, updated_at) VALUES ('webhooks', 'E', 5, 1)",
    );
    expect(() =>
      driver.run(
        "INSERT INTO log_cursor (name, epoch, seq, updated_at) VALUES ('webhooks', 'E', 6, 2)",
      ),
    ).toThrow();
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the automations migration adds three server-only tables and two nullable change_log columns (contracts §119)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_automations"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO person (id, name, created_at, updated_at) VALUES ('U1', 'Ann', ${t}, ${t});
      INSERT INTO change_log (epoch_id, server_seq, entity, entity_id, root_entity, root_id, actor_id, node_id, node_kind, at, received_at, kind)
        VALUES ('E1', 1, 'work_order', 'W1', 'work_order', 'W1', 'U1', 'N1', 'phone', ${t}, ${t}, 'create');
    `);
    const before = {
      site: driver.all("SELECT * FROM site ORDER BY id"),
      person: driver.all("SELECT * FROM person ORDER BY id"),
    };
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver).filter((n) => !tablesBefore.includes(n))).toEqual([
      "automation_rule",
      "automation_run",
      "automation_timer",
    ]);
    for (const name of ["automation_rule", "automation_run", "automation_timer"] as const) {
      expect(TABLES[name].kind).toBe("server-only");
      expect(TABLES[name].syncable).toBe(false);
      expect(driver.all(`SELECT * FROM ${name}`)).toEqual([]);
    }
    // Existing rows are untouched; the history line written before has no rule.
    expect(driver.all("SELECT * FROM site ORDER BY id")).toEqual(before.site);
    expect(driver.all("SELECT * FROM person ORDER BY id")).toEqual(before.person);
    expect(driver.all("SELECT server_seq, rule_id, rule_name FROM change_log")).toEqual([
      { server_seq: 1, rule_id: null, rule_name: null },
    ]);
    // The indexes of 119's migration paragraph.
    const indexes = (table: string): string[] =>
      driver
        .all<{ name: string }>(`SELECT name FROM pragma_index_list('${table}')`)
        .map((r) => r.name)
        .filter((n) => !n.startsWith("sqlite_autoindex"))
        .sort();
    expect(indexes("automation_rule")).toEqual(["automation_rule_site_idx"]);
    expect(indexes("automation_run")).toEqual([
      "automation_run_due_idx",
      "automation_run_record_idx",
      "automation_run_rule_idx",
      "automation_run_source_uq",
    ]);
    expect(indexes("automation_timer")).toEqual([
      "automation_timer_due_idx",
      "automation_timer_key_uq",
      "automation_timer_record_idx",
    ]);
    // The defaults: a rule is on, with no failures and no repeats; a run waits; a timer starts at step 0.
    driver.exec(`
      INSERT INTO automation_rule (id, name, position, trigger_kind, trigger, conditions, actions, owner_id, active_since, created_by, created_at, updated_at)
        VALUES ('R1', 'Route', 1, 'event', 'request.created', '{}', '[]', 'U1', ${t}, 'U1', ${t}, ${t});
      INSERT INTO automation_run (id, rule_id, rule_name, trigger, source, entity, entity_id, plan, created_at)
        VALUES ('N1', 'R1', 'Route', 'request.created', 'EV1', 'request', 'Q1', '[]', ${t});
      INSERT INTO automation_timer (id, rule_id, entity, entity_id, state_key, since, anchor_at, created_at, updated_at)
        VALUES ('T1', 'R1', 'request', 'Q1', 'K1', ${t}, ${t}, ${t}, ${t});
    `);
    expect(
      driver.all(
        "SELECT site_id, active, repeat_max, failures, paused_reason, last_run_at FROM automation_rule",
      ),
    ).toEqual([
      {
        site_id: null,
        active: 1,
        repeat_max: 0,
        failures: 0,
        paused_reason: null,
        last_run_at: null,
      },
    ]);
    expect(
      driver.all("SELECT step, status, attempts, next_at, results FROM automation_run"),
    ).toEqual([{ step: 0, status: "pending", attempts: 0, next_at: null, results: null }]);
    expect(driver.all("SELECT step, next_at FROM automation_timer")).toEqual([
      { step: 0, next_at: null },
    ]);
    // One run per (rule, source, step): a re-handed batch adds nothing; a repeat step is another run.
    expect(() =>
      driver.run(
        "INSERT INTO automation_run (id, rule_id, rule_name, trigger, source, entity, entity_id, plan, created_at) VALUES ('N2', 'R1', 'Route', 'x', 'EV1', 'request', 'Q1', '[]', 1)",
      ),
    ).toThrow();
    driver.run(
      "INSERT OR IGNORE INTO automation_run (id, rule_id, rule_name, trigger, source, entity, entity_id, plan, created_at) VALUES ('N3', 'R1', 'Route', 'x', 'EV1', 'request', 'Q1', '[]', 1)",
    );
    driver.run(
      "INSERT INTO automation_run (id, rule_id, rule_name, trigger, source, step, entity, entity_id, plan, created_at) VALUES ('N4', 'R1', 'Route', 'x', 'EV1', 1, 'request', 'Q1', '[]', 1)",
    );
    expect(driver.all("SELECT id FROM automation_run ORDER BY id")).toEqual([
      { id: "N1" },
      { id: "N4" },
    ]);
    // One timer per (rule, record, state key): a new episode of the same record is a new key.
    expect(() =>
      driver.run(
        "INSERT INTO automation_timer (id, rule_id, entity, entity_id, state_key, since, anchor_at, created_at, updated_at) VALUES ('T2', 'R1', 'request', 'Q1', 'K1', 1, 1, 1, 1)",
      ),
    ).toThrow();
    driver.run(
      "INSERT INTO automation_timer (id, rule_id, entity, entity_id, state_key, since, anchor_at, created_at, updated_at) VALUES ('T3', 'R1', 'request', 'Q1', 'K2', 1, 1, 1, 1)",
    );
    // The keys hold: a rule's site and owner must exist; a run and a timer name no foreign key (the delete route deletes them).
    expect(() =>
      driver.run(
        "INSERT INTO automation_rule (id, name, site_id, position, trigger_kind, trigger, conditions, actions, owner_id, active_since, created_by, created_at, updated_at) VALUES ('R2', 'x', 'S9', 2, 'event', 'request.created', '{}', '[]', 'U1', 1, 'U1', 1, 1)",
      ),
    ).toThrow();
    expect(() =>
      driver.run(
        "INSERT INTO automation_rule (id, name, position, trigger_kind, trigger, conditions, actions, owner_id, active_since, created_by, created_at, updated_at) VALUES ('R3', 'x', 3, 'event', 'request.created', '{}', '[]', 'U9', 1, 'U1', 1, 1)",
      ),
    ).toThrow();
    driver.run("DELETE FROM automation_rule WHERE id = 'R1'");
    expect(driver.all("SELECT id FROM automation_run").length).toBe(2);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("person_removal: the membership index covers live rows only (old rows untouched, a second row of a pair is allowed once the first is deleted) and an invite remembers who made it (contracts §127.4, §127.6)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_person_removal"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t}), ('S2', 'O1', 'B', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO person (id, name, created_at, updated_at)
        VALUES ('P1', 'Pat', ${t}, ${t}), ('P2', 'Quinn', ${t}, ${t});
      INSERT INTO membership (id, person_id, site_id, role, created_at, updated_at, deleted_at)
        VALUES ('M1', 'P1', 'S1', 'technician', ${t}, ${t}, ${t + 1}),
               ('M2', 'P1', 'S2', 'technician', ${t}, ${t}, NULL),
               ('M3', 'P2', 'S1', 'manager', ${t}, ${t}, NULL);
      INSERT INTO invite (code_hash, person_id, created_at, expires_at)
        VALUES ('H1', 'P1', ${t}, ${t + 1000});
    `);
    expect(
      driver.all<{ name: string }>("PRAGMA table_info(invite)").map((c) => c.name),
    ).not.toContain("created_by");
    // Before: the unique index covers deleted rows too — the pair of M1 is taken for good.
    const second = (id: string, person: string, site: string, deleted: number | null) =>
      `INSERT INTO membership (id, person_id, site_id, role, created_at, updated_at, deleted_at) VALUES ('${id}', '${person}', '${site}', 'technician', ${t}, ${t}, ${deleted === null ? "NULL" : deleted})`;
    expect(() => driver.run(second("X1", "P1", "S1", null))).toThrow(/UNIQUE/);
    const before = driver.all("SELECT * FROM membership ORDER BY id");

    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    // Every old row as it was: no backfill, no rewrite.
    expect(driver.all("SELECT * FROM membership ORDER BY id")).toEqual(before);
    // The invite: a nullable `created_by`, unknown (null) on the rows from before.
    const created = driver
      .all<{ name: string; notnull: number }>("PRAGMA table_info(invite)")
      .find((c) => c.name === "created_by");
    expect(created).toMatchObject({ notnull: 0 });
    expect(driver.all("SELECT code_hash, created_by FROM invite")).toEqual([
      { code_hash: "H1", created_by: null },
    ]);
    // The index: the old one gone, the new one unique and partial.
    const indexes = driver.all<{ name: string; unique: number; partial: number }>(
      "PRAGMA index_list(membership)",
    );
    expect(indexes.map((i) => i.name)).not.toContain("membership_person_site_uq");
    const live = indexes.find((i) => i.name === "membership_person_site_live_uq");
    expect(live).toMatchObject({ unique: 1, partial: 1 });
    expect(
      driver
        .all<{ name: string }>("PRAGMA index_info(membership_person_site_live_uq)")
        .map((c) => c.name),
    ).toEqual(["person_id", "site_id"]);
    expect(indexes.map((i) => i.name)).toContain("membership_site_idx");

    // The reproduction of §127: "Remove from site" (M1 is deleted), then "Add to site" at the
    // same site writes a new row for the same pair — accepted now, as a deleted row and a live one.
    driver.run(second("X1", "P1", "S1", null));
    expect(
      driver.all("SELECT id FROM membership WHERE person_id = 'P1' AND site_id = 'S1' ORDER BY id"),
    ).toEqual([{ id: "M1" }, { id: "X1" }]);
    // A second LIVE row of a pair is still the database's error (the invariant refuses it first)…
    expect(() => driver.run(second("X2", "P1", "S1", null))).toThrow(/UNIQUE/);
    expect(() => driver.run(second("X3", "P2", "S1", null))).toThrow(/UNIQUE/);
    // …and any number of deleted rows of a pair is fine.
    driver.run(second("X4", "P1", "S1", t + 5));
    driver.run(second("X5", "P1", "S1", t + 6));
    // Deleting the live row of a pair frees it again.
    driver.run(`UPDATE membership SET deleted_at = ${t + 9} WHERE id = 'X1'`);
    driver.run(second("X6", "P1", "S1", null));
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the sso migration adds three server-only tables and a nullable hard expiry to session, leaving every session as it was (contracts §120)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_sso"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO person (id, name, created_at, updated_at) VALUES ('U1', 'Ann', ${t}, ${t}), ('U2', 'Bob', ${t}, ${t});
      INSERT INTO node (id, person_id, kind, public_key, label, created_at, last_seen_at)
        VALUES ('N1', 'U1', 'phone', 'pk1', 'Ann phone', ${t}, ${t + 5});
      INSERT INTO session (id, token_hash, person_id, role, node_id, created_at, last_seen_at, expires_at)
        VALUES ('SE1', 'h1', 'U1', 'admin', 'N1', ${t}, ${t}, ${t + 1000});
    `);
    const sessions = driver.all("SELECT * FROM session ORDER BY id");
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver).filter((n) => !tablesBefore.includes(n))).toEqual([
      "sso_flow",
      "sso_identity",
      "sso_provider",
    ]);
    for (const name of ["sso_provider", "sso_identity", "sso_flow"] as const) {
      expect(TABLES[name].kind).toBe("server-only");
      expect(TABLES[name].syncable).toBe(false);
      expect(driver.all(`SELECT * FROM ${name}`)).toEqual([]);
    }
    // No row rewritten: every old session is as it was, plus a null hard expiry (the sliding 30 days).
    expect(driver.all("SELECT * FROM session ORDER BY id")).toEqual(
      sessions.map((r) => ({ ...(r as object), hard_expires_at: null })),
    );
    const indexes = (table: string): string[] =>
      driver
        .all<{ name: string }>(`SELECT name FROM pragma_index_list('${table}')`)
        .map((r) => r.name)
        .filter((n) => !n.startsWith("sqlite_autoindex"))
        .sort();
    expect(indexes("sso_provider")).toEqual([]);
    expect(indexes("sso_identity")).toEqual(["sso_identity_person_uq", "sso_identity_sub_uq"]);
    expect(indexes("sso_flow")).toEqual(["sso_flow_created_idx", "sso_flow_state_uq"]);
    // The defaults: a provider is off, links by e-mail, creates nobody, allows every domain.
    driver.exec(`
      INSERT INTO sso_provider (id, kind, name, issuer, client_id, client_secret, redirect_base, created_by, created_at, updated_at)
        VALUES ('P1', 'oidc', 'Okta', 'https://idp.example', 'cid', 'sec', 'https://lk.example', 'U1', ${t}, ${t});
    `);
    expect(
      driver.all(
        "SELECT allowed_domains, link_by_email, auto_create, app_enabled, enabled, required, session_days, discovery, jwks FROM sso_provider",
      ),
    ).toEqual([
      {
        allowed_domains: "[]",
        link_by_email: 1,
        auto_create: 0,
        app_enabled: 0,
        enabled: 0,
        required: 0,
        session_days: null,
        discovery: null,
        jwks: null,
      },
    ]);
    // An identity is one per (issuer, subject) and one per (provider, person).
    const identity = (id: string, sub: string, person: string): string =>
      `INSERT INTO sso_identity (id, provider_id, issuer, subject, person_id, linked_by, linked_at) VALUES ('${id}', 'P1', 'https://idp.example', '${sub}', '${person}', 'email', ${t})`;
    driver.run(identity("I1", "sub-1", "U1"));
    expect(() => driver.run(identity("I2", "sub-1", "U2"))).toThrow(/UNIQUE/);
    expect(() => driver.run(identity("I3", "sub-3", "U1"))).toThrow(/UNIQUE/);
    driver.run(identity("I4", "sub-4", "U2"));
    // A flow's state is unique; the unknown provider is refused.
    const flow = (id: string, state: string, provider = "P1"): string =>
      `INSERT INTO sso_flow (id, provider_id, issuer, purpose, client, redirect_uri, state_hash, nonce, tab_binding, status, created_at, expires_at)
        VALUES ('${id}', '${provider}', 'https://idp.example', 'sign_in', 'web', 'https://lk.example/cb', '${state}', 'n', 'tab', 'started', ${t}, ${t + 600_000})`;
    driver.run(flow("F1", "st-1"));
    expect(() => driver.run(flow("F2", "st-1"))).toThrow(/UNIQUE/);
    expect(() => driver.run(flow("F3", "st-3", "NOPE"))).toThrow(/FOREIGN KEY/);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the downtime_source migration adds a nullable source to downtime_event and two nullable columns to change_log, leaving every row as it was (contracts §147)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_downtime_source"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, kind, created_at, updated_at)
        VALUES ('A1', 'S1', 'Press', 'machine', ${t}, ${t});
      INSERT INTO downtime_event (id, site_id, asset_id, started_at, reason, created_at, updated_at)
        VALUES ('D1', 'S1', 'A1', ${t}, 'breakdown', ${t}, ${t});
      INSERT INTO person (id, name, created_at, updated_at) VALUES ('U1', 'Ann', ${t}, ${t});
      INSERT INTO change_log (epoch_id, server_seq, entity, entity_id, root_entity, root_id, actor_id, node_id, node_kind, at, received_at, kind)
        VALUES ('E1', 1, 'downtime_event', 'D1', 'downtime_event', 'D1', 'U1', 'N1', 'phone', ${t}, ${t}, 'create');
    `);
    const stops = driver.all("SELECT * FROM downtime_event ORDER BY id");
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual(tablesBefore);
    // The stop made before the migration has no source; the rest of the row is as it was.
    expect(driver.all("SELECT * FROM downtime_event ORDER BY id")).toEqual(
      stops.map((r) => ({ ...(r as object), source: null })),
    );
    expect(
      driver
        .all<{ name: string; notnull: number }>("PRAGMA table_info(downtime_event)")
        .find((c) => c.name === "source"),
    ).toMatchObject({ notnull: 0 });
    expect(
      driver.all("SELECT server_seq, device_link_id, device_name FROM change_log ORDER BY id"),
    ).toEqual([{ server_seq: 1, device_link_id: null, device_name: null }]);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the lk_device_event_record migration adds a nullable record_id and the (link_id, record_id) index to lk_device_event, leaving every receipt as it was (contracts §149)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_lk_device_event_record"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, kind, created_at, updated_at)
        VALUES ('A1', 'S1', 'Press', 'machine', ${t}, ${t});
      INSERT INTO lk_device_link (id, name, asset_id, token_hash, hint, created_by, created_at)
        VALUES ('L1', 'Press panel', 'A1', 'hash', 'AbCd', 'U1', ${t});
      INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, downtime_id, received_at)
        VALUES ('L1', 'e1', 'run_state', ${t}, 'h1', 'accepted', 'D1', ${t});
    `);
    const receipts = driver.all("SELECT * FROM lk_device_event ORDER BY event_id");
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual(tablesBefore);
    // The receipt made before the migration has no record; the rest of the row is as it was.
    expect(driver.all("SELECT * FROM lk_device_event ORDER BY event_id")).toEqual(
      receipts.map((r) => ({ ...(r as object), record_id: null })),
    );
    expect(
      driver
        .all<{ name: string; notnull: number }>("PRAGMA table_info(lk_device_event)")
        .find((c) => c.name === "record_id"),
    ).toMatchObject({ notnull: 0 });
    expect(
      driver.all<{ seqno: number; name: string }>("PRAGMA index_info(lk_device_event_record_idx)"),
    ).toEqual([
      expect.objectContaining({ seqno: 0, name: "link_id" }),
      expect.objectContaining({ seqno: 1, name: "record_id" }),
    ]);
    // The key of a receipt is still (link, event).
    expect(() =>
      driver.run(
        `INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, record_id, received_at)
           VALUES ('L1', 'e1', 'help_request', ${t}, 'h2', 'accepted', 'R1', ${t})`,
      ),
    ).toThrow(/UNIQUE|PRIMARY/);
    driver.run(
      `INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, record_id, received_at)
         VALUES ('L1', 'e2', 'help_request', ${t}, 'h3', 'accepted', 'R1', ${t})`,
    );
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the lk_device_event_subject migration adds a nullable subject and the (subject) index to lk_device_event, leaving every receipt as it was (contracts §151)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_lk_device_event_subject"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, kind, created_at, updated_at)
        VALUES ('A1', 'S1', 'Press', 'machine', ${t}, ${t});
      INSERT INTO lk_device_link (id, name, asset_id, token_hash, hint, created_by, created_at)
        VALUES ('L1', 'Press panel', 'A1', 'hash', 'AbCd', 'U1', ${t});
      INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, record_id, received_at)
        VALUES ('L1', 'e1', 'help_request', ${t}, 'h1', 'accepted', 'R1', ${t});
    `);
    const receipts = driver.all("SELECT * FROM lk_device_event ORDER BY event_id");
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual(tablesBefore);
    // The receipt made before the migration has no subject; the rest of the row is as it was.
    expect(driver.all("SELECT * FROM lk_device_event ORDER BY event_id")).toEqual(
      receipts.map((r) => ({ ...(r as object), subject: null })),
    );
    expect(
      driver
        .all<{ name: string; notnull: number }>("PRAGMA table_info(lk_device_event)")
        .find((c) => c.name === "subject"),
    ).toMatchObject({ notnull: 0 });
    expect(
      driver.all<{ seqno: number; name: string }>("PRAGMA index_info(lk_device_event_subject_idx)"),
    ).toEqual([expect.objectContaining({ seqno: 0, name: "subject" })]);
    // The record index of §149 is still there.
    expect(
      driver.all<{ seqno: number; name: string }>("PRAGMA index_info(lk_device_event_record_idx)"),
    ).toEqual([
      expect.objectContaining({ seqno: 0, name: "link_id" }),
      expect.objectContaining({ seqno: 1, name: "record_id" }),
    ]);
    // The key of a receipt is still (link, event); a finding's receipt names its key as the subject.
    expect(() =>
      driver.run(
        `INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, record_id, subject, received_at)
           VALUES ('L1', 'e1', 'finding_opened', ${t}, 'h2', 'accepted', 'R2', 'f1:abc', ${t})`,
      ),
    ).toThrow(/UNIQUE|PRIMARY/);
    driver.run(
      `INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, record_id, subject, received_at)
         VALUES ('L1', 'e2', 'finding_opened', ${t}, 'h3', 'accepted', 'R2', 'f1:abc', ${t})`,
    );
    expect(driver.all("SELECT event_id FROM lk_device_event WHERE subject = 'f1:abc'")).toEqual([
      { event_id: "e2" },
    ]);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the asset_machine_note migration adds one nullable machine_note to asset, leaving every row as it was (contracts §153)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_asset_machine_note"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, kind, service_contract, created_at, updated_at)
        VALUES ('A1', 'S1', 'Press', 'machine', 'Acme 24/7', ${t}, ${t});
    `);
    const assets = driver.all("SELECT * FROM asset ORDER BY id");
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual(tablesBefore);
    // The machine made before the migration has no note; the rest of the row is as it was.
    expect(driver.all("SELECT * FROM asset ORDER BY id")).toEqual(
      assets.map((r) => ({ ...(r as object), machine_note: null })),
    );
    expect(
      driver
        .all<{ name: string; notnull: number; dflt_value: unknown }>("PRAGMA table_info(asset)")
        .find((c) => c.name === "machine_note"),
    ).toMatchObject({ notnull: 0, dflt_value: null });
    driver.run("UPDATE asset SET machine_note = 'Belt slips cold' WHERE id = 'A1'");
    expect(driver.all("SELECT machine_note FROM asset")).toEqual([
      { machine_note: "Belt slips cold" },
    ]);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the board_devices migration adds one server-only table with a unique hash and a site, and leaves every other table as it was (contracts §160)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_board_devices"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'Plant A', 'UTC', 'en', 'USD', ${t}, ${t});
    `);
    const tablesBefore = tableNames(driver);
    const sites = driver.all("SELECT * FROM site ORDER BY id");
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual([...tablesBefore, "board_device"].sort());
    expect(driver.all("SELECT * FROM site ORDER BY id")).toEqual(sites);
    expect(TABLES.board_device.kind).toBe("server-only");
    expect(TABLES.board_device.syncable).toBe(false);
    driver.exec(`
      INSERT INTO board_device (id, name, site_id, token_hash, hint, created_by, created_at)
        VALUES ('B1', 'Hall A', 'S1', 'hash-1', 'AbCd', 'U1', ${t});
    `);
    // The hash is unique, a board needs a site, and the three state columns start empty.
    expect(() =>
      driver.run(
        "INSERT INTO board_device (id, name, site_id, token_hash, hint, created_by, created_at) VALUES ('B2', 'Hall B', 'S1', 'hash-1', 'EfGh', 'U1', 1)",
      ),
    ).toThrow();
    expect(() =>
      driver.run(
        "INSERT INTO board_device (id, name, site_id, token_hash, hint, created_by, created_at) VALUES ('B3', 'Hall C', 'S9', 'hash-3', 'EfGh', 'U1', 1)",
      ),
    ).toThrow();
    expect(
      driver.get("SELECT last_seen_at, revoked_at, revoked_by FROM board_device WHERE id = 'B1'"),
    ).toEqual({ last_seen_at: null, revoked_at: null, revoked_by: null });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the request_remark migration adds kind (request) and floor_only (false) to request, so every old row is a plain request (contracts §165)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_request_remark"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO request (id, number, site_id, title, status, created_at, updated_at)
        VALUES ('R1', 'REQ-1', 'S1', 'Belt noise', 'new', ${t}, ${t});
    `);
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual(tablesBefore);
    // The request made before the migration is a plain request, not floor-only; nothing else moved.
    expect(
      driver.get("SELECT number, title, status, kind, floor_only FROM request WHERE id = 'R1'"),
    ).toEqual({
      number: "REQ-1",
      title: "Belt noise",
      status: "new",
      kind: "request",
      floor_only: 0,
    });
    const columns = driver.all<{ name: string; notnull: number; dflt_value: unknown }>(
      "PRAGMA table_info(request)",
    );
    expect(columns.find((c) => c.name === "kind")).toMatchObject({
      notnull: 1,
      dflt_value: "'request'",
    });
    expect(columns.find((c) => c.name === "floor_only")).toMatchObject({
      notnull: 1,
      dflt_value: "false",
    });
    driver.run(
      `INSERT INTO request (id, site_id, title, kind, floor_only, created_at, updated_at)
         VALUES ('R2', 'S1', 'Squeak', 'remark', 1, ${t}, ${t})`,
    );
    expect(driver.get("SELECT kind, floor_only FROM request WHERE id = 'R2'")).toEqual({
      kind: "remark",
      floor_only: 1,
    });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the remark_answer migration adds kind and by_name to comment, null on every old row, so an old comment is a plain one (contracts §166)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_remark_answer"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO comment (id, entity, entity_id, body, by, at)
        VALUES ('C1', 'request', 'R1', 'It got louder', 'P1', ${t});
    `);
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual(tablesBefore);
    expect(driver.get("SELECT body, kind, by_name FROM comment WHERE id = 'C1'")).toEqual({
      body: "It got louder",
      kind: null,
      by_name: null,
    });
    const columns = driver.all<{ name: string; notnull: number }>("PRAGMA table_info(comment)");
    expect(columns.find((c) => c.name === "kind")).toMatchObject({ notnull: 0 });
    expect(columns.find((c) => c.name === "by_name")).toMatchObject({ notnull: 0 });
    // Nothing of «Fixed» (the next migration, `quick_fix`): the work order table is untouched by this one.
    expect(
      driver.all<{ name: string }>("PRAGMA table_info(work_order)").map((c) => c.name),
    ).not.toContain("quick_fix");
    driver.run(
      `INSERT INTO comment (id, entity, entity_id, body, kind, by_name, by, at)
         VALUES ('C2', 'request', 'R1', 'Seen', 'seen', 'Tom', 'P2', ${t})`,
    );
    expect(driver.get("SELECT kind, by_name FROM comment WHERE id = 'C2'")).toEqual({
      kind: "seen",
      by_name: "Tom",
    });
    driver.close();
  });

  it("the quick_fix migration adds work_order.quick_fix, false on every old row, so no old work order is a quick fix (contracts §166.1)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_quick_fix"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO work_order (id, number, site_id, title, status, created_at, updated_at)
        VALUES ('W1', 'WO-1', 'S1', 'Belt noise', 'done', ${t}, ${t});
    `);
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual(tablesBefore);
    expect(
      driver.get("SELECT number, title, status, quick_fix FROM work_order WHERE id = 'W1'"),
    ).toEqual({ number: "WO-1", title: "Belt noise", status: "done", quick_fix: 0 });
    const columns = driver.all<{ name: string; notnull: number; dflt_value: unknown }>(
      "PRAGMA table_info(work_order)",
    );
    expect(columns.find((c) => c.name === "quick_fix")).toMatchObject({
      notnull: 1,
      dflt_value: "false",
    });
    driver.run(
      `INSERT INTO work_order (id, number, site_id, title, status, quick_fix, created_at, updated_at)
         VALUES ('W2', 'WO-2', 'S1', 'Quick fix: Belt noise', 'done', 1, ${t}, ${t})`,
    );
    expect(driver.get("SELECT quick_fix FROM work_order WHERE id = 'W2'")).toEqual({
      quick_fix: 1,
    });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the operator_check migration adds the inspection table and two columns: no procedure is a check and no machine has one (contracts §170)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_operator_check"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, created_at, updated_at)
        VALUES ('A1', 'S1', 'Filler', ${t}, ${t});
      INSERT INTO procedure (id, site_id, title, checklist, created_at, updated_at)
        VALUES ('PR1', 'S1', 'Daily', '{"version":1,"items":[]}', ${t}, ${t});
    `);
    const tablesBefore = tableNames(driver);
    expect(tablesBefore).not.toContain("inspection");
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual([...tablesBefore, "inspection"].sort());
    // Old rows: no procedure is an operator check, no machine names one.
    expect(driver.get("SELECT title, operator_check FROM procedure WHERE id = 'PR1'")).toEqual({
      title: "Daily",
      operator_check: 0,
    });
    expect(driver.get("SELECT name, check_procedure_id FROM asset WHERE id = 'A1'")).toEqual({
      name: "Filler",
      check_procedure_id: null,
    });
    const procedureColumns = driver.all<{ name: string; notnull: number; dflt_value: unknown }>(
      "PRAGMA table_info(procedure)",
    );
    expect(procedureColumns.find((c) => c.name === "operator_check")).toMatchObject({
      notnull: 1,
      dflt_value: "false",
    });
    const assetColumns = driver.all<{ name: string; notnull: number }>("PRAGMA table_info(asset)");
    expect(assetColumns.find((c) => c.name === "check_procedure_id")).toMatchObject({ notnull: 0 });
    // The table: append-only columns, the answers JSON, two indexes, a foreign key to the site and
    // the machine only (a deleted procedure refuses no check).
    const columns = driver.all<{ name: string; notnull: number }>("PRAGMA table_info(inspection)");
    expect(columns.map((c) => c.name)).toEqual([
      "id",
      "site_id",
      "asset_id",
      "procedure_id",
      "title",
      "version",
      "answers",
      "by_name",
      "by",
      "at",
      "retracts",
      "_extra",
    ]);
    expect(columns.filter((c) => c.notnull === 1).map((c) => c.name)).toEqual([
      "id",
      "site_id",
      "asset_id",
      "title",
      "version",
      "answers",
      "by",
      "at",
    ]);
    expect(
      driver
        .all<{ name: string }>("PRAGMA index_list(inspection)")
        .map((i) => i.name)
        .filter((n) => !n.startsWith("sqlite_autoindex"))
        .sort(),
    ).toEqual(["inspection_asset_idx", "inspection_site_idx"]);
    expect(
      driver
        .all<{ table: string }>("PRAGMA foreign_key_list(inspection)")
        .map((f) => f.table)
        .sort(),
    ).toEqual(["asset", "site"]);
    driver.run(
      `INSERT INTO inspection (id, site_id, asset_id, procedure_id, title, version, answers, by_name, by, at)
         VALUES ('I1', 'S1', 'A1', 'PR-gone', 'Daily', 1, '[{"item_id":"a","label":"Guard","kind":"pass_fail","pass":false}]', 'Olga', 'P1', ${t})`,
    );
    expect(driver.get("SELECT title, version, by_name FROM inspection WHERE id = 'I1'")).toEqual({
      title: "Daily",
      version: 1,
      by_name: "Olga",
    });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the check_when migration adds one nullable column: no procedure asks at a moment yet (contracts §171)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_check_when"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO procedure (id, site_id, title, checklist, operator_check, created_at, updated_at)
        VALUES ('PR1', 'S1', 'Daily', '{"version":1,"items":[]}', 1, ${t}, ${t});
    `);
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    // no table, one column
    expect(tableNames(driver)).toEqual(tablesBefore);
    const columns = driver.all<{ name: string; notnull: number }>("PRAGMA table_info(procedure)");
    expect(columns.find((c) => c.name === "check_when")).toMatchObject({ notnull: 0 });
    // an old check keeps its switch and asks at no moment
    expect(
      driver.get("SELECT title, operator_check, check_when FROM procedure WHERE id = 'PR1'"),
    ).toEqual({ title: "Daily", operator_check: 1, check_when: null });
    driver.run(
      `UPDATE procedure SET check_when = '{"moments":["after_stop"],"since":${t}}' WHERE id = 'PR1'`,
    );
    expect(driver.get("SELECT check_when FROM procedure WHERE id = 'PR1'")).toEqual({
      check_when: `{"moments":["after_stop"],"since":${t}}`,
    });
    driver.close();
  });

  it("the washdown_list migration adds three nullable columns: no list, run or kind exists yet (contracts §172)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_washdown_list"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO procedure (id, site_id, title, checklist, operator_check, created_at, updated_at)
        VALUES ('PR1', 'S1', 'Daily', '{"version":1,"items":[]}', 1, ${t}, ${t});
      INSERT INTO asset (id, site_id, name, check_procedure_id, created_at, updated_at)
        VALUES ('A1', 'S1', 'Filler', 'PR1', ${t}, ${t});
      INSERT INTO inspection (id, site_id, asset_id, procedure_id, title, version, answers, by_name, by, at)
        VALUES ('I1', 'S1', 'A1', 'PR1', 'Daily', 1, '[{"item_id":"a","label":"Guard","kind":"pass_fail","pass":false}]', 'Olga', 'P1', ${t});
    `);
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    // no table, three nullable columns
    expect(tableNames(driver)).toEqual(tablesBefore);
    const nullable = (table: string, column: string) =>
      driver
        .all<{ name: string; notnull: number }>(`PRAGMA table_info(${table})`)
        .find((c) => c.name === column);
    expect(nullable("procedure", "check_kind")).toMatchObject({ notnull: 0 });
    expect(nullable("asset", "washdown_procedure_id")).toMatchObject({ notnull: 0 });
    expect(nullable("inspection", "kind")).toMatchObject({ notnull: 0 });
    // an old check stays the machine's check, an old machine has no list, an old check no kind
    expect(
      driver.get("SELECT title, operator_check, check_kind FROM procedure WHERE id = 'PR1'"),
    ).toEqual({ title: "Daily", operator_check: 1, check_kind: null });
    expect(
      driver.get(
        "SELECT name, check_procedure_id, washdown_procedure_id FROM asset WHERE id = 'A1'",
      ),
    ).toEqual({ name: "Filler", check_procedure_id: "PR1", washdown_procedure_id: null });
    expect(driver.get("SELECT title, kind FROM inspection WHERE id = 'I1'")).toEqual({
      title: "Daily",
      kind: null,
    });
    // the new values go in
    driver.run("UPDATE procedure SET check_kind = 'washdown' WHERE id = 'PR1'");
    driver.run("UPDATE asset SET washdown_procedure_id = 'PR1' WHERE id = 'A1'");
    driver.run(
      `INSERT INTO inspection (id, site_id, asset_id, procedure_id, title, version, answers, by, at, kind)
         VALUES ('I2', 'S1', 'A1', 'PR1', 'Washdown', 1, '[]', 'P1', ${t}, 'washdown')`,
    );
    expect(driver.get("SELECT check_kind FROM procedure WHERE id = 'PR1'")).toEqual({
      check_kind: "washdown",
    });
    expect(driver.get("SELECT washdown_procedure_id FROM asset WHERE id = 'A1'")).toEqual({
      washdown_procedure_id: "PR1",
    });
    expect(driver.get("SELECT kind FROM inspection WHERE id = 'I2'")).toEqual({ kind: "washdown" });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the team_kind migration adds one nullable column: no crew exists yet, an old team stays plain (contracts §172)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_team_kind"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO team (id, site_id, name, member_ids, created_at, updated_at)
        VALUES ('T1', 'S1', 'Mechanics', '["P1"]', ${t}, ${t});
    `);
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    // no table, one nullable column
    expect(tableNames(driver)).toEqual(tablesBefore);
    expect(
      driver
        .all<{ name: string; notnull: number }>("PRAGMA table_info(team)")
        .find((c) => c.name === "kind"),
    ).toMatchObject({ notnull: 0 });
    // an old team is a plain team, its members untouched
    expect(driver.get("SELECT name, member_ids, kind FROM team WHERE id = 'T1'")).toEqual({
      name: "Mechanics",
      member_ids: '["P1"]',
      kind: null,
    });
    // the new value goes in
    driver.run("UPDATE team SET kind = 'washdown' WHERE id = 'T1'");
    expect(driver.get("SELECT kind FROM team WHERE id = 'T1'")).toEqual({ kind: "washdown" });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the api_token_device migration adds two nullable columns: a calendar link and a REST token stay as they were, a phone token goes in (contracts §174)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_api_token_device"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO person (id, name, created_at, updated_at) VALUES ('U1', 'Ann', ${t}, ${t});
      INSERT INTO node (id, person_id, kind, public_key, label, created_at)
        VALUES ('N1', 'U1', 'phone', 'pk1', 'Ann phone', ${t}),
               ('N3', 'U1', 'api_token', 'pk3', 'ERP', ${t}),
               ('N4', 'U1', 'api_token', 'pk4', 'Calendar link', ${t});
      INSERT INTO api_token (node_id, name, person_id, token_hash, hint, private_key, scope, created_by, created_at)
        VALUES ('N3', 'ERP', 'U1', 'hash-1', 'AbCd', 'key3', 'write', 'U1', ${t}),
               ('N4', 'Calendar link', 'U1', 'hash-2', 'EfGh', 'key4', 'calendar', 'U1', ${t});
    `);
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    // no table, two nullable columns, no backfill: no notify token exists yet
    expect(tableNames(driver)).toEqual(tablesBefore);
    const columns = driver.all<{ name: string; notnull: number }>("PRAGMA table_info(api_token)");
    expect(columns.find((c) => c.name === "device_node_id")).toMatchObject({ notnull: 0 });
    expect(columns.find((c) => c.name === "session_id")).toMatchObject({ notnull: 0 });
    expect(
      driver.all(
        "SELECT node_id, scope, device_node_id, session_id FROM api_token ORDER BY node_id",
      ),
    ).toEqual([
      { node_id: "N3", scope: "write", device_node_id: null, session_id: null },
      { node_id: "N4", scope: "calendar", device_node_id: null, session_id: null },
    ]);
    // a phone token: scope `notify`, bound to the phone's session node and to the session that minted it
    // (no foreign key on either)
    driver.exec(`
      INSERT INTO node (id, person_id, kind, public_key, label, created_at)
        VALUES ('N5', 'U1', 'api_token', 'pk5', 'Phone notifications', ${t});
      INSERT INTO api_token (node_id, name, person_id, token_hash, hint, private_key, scope, created_by, created_at, device_node_id, session_id)
        VALUES ('N5', 'Phone notifications', 'U1', 'hash-3', 'IjKl', 'key5', 'notify', 'U1', ${t}, 'N1', 'S1');
    `);
    expect(
      driver.get("SELECT scope, device_node_id, session_id FROM api_token WHERE node_id = 'N5'"),
    ).toEqual({
      scope: "notify",
      device_node_id: "N1",
      session_id: "S1",
    });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the site_wifi migration adds one nullable column: no network is named yet, an old site keeps every field (contracts §177)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_site_wifi"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'North plant', 'America/Chicago', 'en-US', 'USD', ${t}, ${t});
    `);
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    // no table, one nullable column with no default
    expect(tableNames(driver)).toEqual(tablesBefore);
    expect(
      driver
        .all<{ name: string; notnull: number; dflt_value: string | null }>(
          "PRAGMA table_info(site)",
        )
        .find((c) => c.name === "wifi_ssids"),
    ).toMatchObject({ notnull: 0, dflt_value: null });
    // an old site names no network and keeps what it had
    expect(
      driver.get("SELECT name, timezone, currency, wifi_ssids FROM site WHERE id = 'S1'"),
    ).toEqual({
      name: "North plant",
      timezone: "America/Chicago",
      currency: "USD",
      wifi_ssids: null,
    });
    // the list goes in as JSON text
    driver.run(`UPDATE site SET wifi_ssids = '["Plant","Plant guest"]' WHERE id = 'S1'`);
    expect(driver.get("SELECT wifi_ssids FROM site WHERE id = 'S1'")).toEqual({
      wifi_ssids: '["Plant","Plant guest"]',
    });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the push_device migration adds one server-only table over a database holding a phone token: nothing is copied, the token is unique, a person has many phones (contracts §179)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_push_device"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO person (id, name, created_at, updated_at) VALUES ('U1', 'Ann', ${t}, ${t});
      INSERT INTO node (id, person_id, kind, public_key, label, created_at)
        VALUES ('N1', 'U1', 'phone', 'pk1', 'Ann phone', ${t}),
               ('N5', 'U1', 'api_token', 'pk5', 'Phone notifications', ${t});
      INSERT INTO api_token (node_id, name, person_id, token_hash, hint, private_key, scope, created_by, created_at, device_node_id, session_id)
        VALUES ('N5', 'Phone notifications', 'U1', 'hash-3', 'IjKl', 'key5', 'notify', 'U1', ${t}, 'N1', 'S1');
    `);
    const tablesBefore = tableNames(driver);
    expect(tablesBefore).not.toContain("push_device");
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual([...tablesBefore, "push_device"].sort());
    // empty: a phone registers itself, nothing is backfilled; the phone token is as it was
    expect(driver.all("SELECT * FROM push_device")).toEqual([]);
    expect(
      driver.get("SELECT scope, device_node_id, session_id FROM api_token WHERE node_id = 'N5'"),
    ).toEqual({ scope: "notify", device_node_id: "N1", session_id: "S1" });
    // the columns: the node is the key, the token is not null, failures start at 0
    const columns = driver.all<{
      name: string;
      notnull: number;
      pk: number;
      dflt_value: string | null;
    }>("PRAGMA table_info(push_device)");
    expect(columns.map((c) => c.name)).toEqual([
      "device_node_id",
      "person_id",
      "session_id",
      "platform",
      "environment",
      "token",
      "registered_at",
      "last_ok_at",
      "failures",
      "last_error",
    ]);
    expect(columns.find((c) => c.pk === 1)?.name).toBe("device_node_id");
    expect(columns.find((c) => c.name === "token")).toMatchObject({ notnull: 1 });
    expect(columns.find((c) => c.name === "environment")).toMatchObject({ notnull: 0 });
    expect(columns.find((c) => c.name === "failures")).toMatchObject({
      notnull: 1,
      dflt_value: "0",
    });
    // no foreign key: the row is the server's, keyed by the device node and the session id as they are
    driver.exec(`
      INSERT INTO push_device (device_node_id, person_id, session_id, platform, environment, token, registered_at)
        VALUES ('N1', 'U1', 'S1', 'ios', 'production', 'aa', ${t});
      INSERT INTO push_device (device_node_id, person_id, session_id, platform, token, registered_at)
        VALUES ('N9', 'U1', 'S9', 'android', 'bb', ${t});
    `);
    expect(
      driver.get(
        "SELECT failures, last_ok_at, last_error FROM push_device WHERE device_node_id = 'N9'",
      ),
    ).toEqual({
      failures: 0,
      last_ok_at: null,
      last_error: null,
    });
    expect(() =>
      driver.exec(
        `INSERT INTO push_device (device_node_id, person_id, session_id, platform, token, registered_at) VALUES ('N7', 'U2', 'S7', 'ios', 'aa', ${t})`,
      ),
    ).toThrow(/UNIQUE/);
    expect(() =>
      driver.exec(
        `INSERT INTO push_device (device_node_id, person_id, session_id, platform, token, registered_at) VALUES ('N1', 'U1', 'S2', 'ios', 'cc', ${t})`,
      ),
    ).toThrow(/UNIQUE|PRIMARY/);
    const indexes = driver
      .all<{ name: string; unique: number }>("PRAGMA index_list(push_device)")
      .filter((i) => !i.name.startsWith("sqlite_autoindex"))
      .map((i) => [i.name, i.unique])
      .sort();
    expect(indexes).toEqual([
      ["push_device_person_idx", 0],
      ["push_device_token_uq", 1],
    ]);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the lk_device_readiness migration adds a nullable snapshot and its time to lk_device_link, leaving every link as it was (contracts §181.1)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_lk_device_readiness"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, kind, created_at, updated_at)
        VALUES ('A1', 'S1', 'Press', 'machine', ${t}, ${t});
      INSERT INTO lk_device_link (id, name, asset_id, token_hash, hint, device_id, device_name, software, created_by, created_at, bound_at)
        VALUES ('L1', 'Press panel', 'A1', 'hash', 'AbCd', 'D1', 'Press 4 panel', '1.37.0', 'U1', ${t}, ${t});
      INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, record_id, received_at)
        VALUES ('L1', 'e1', 'help_request', ${t}, 'h1', 'accepted', 'R1', ${t});
    `);
    const links = driver.all("SELECT * FROM lk_device_link ORDER BY id");
    const receipts = driver.all("SELECT * FROM lk_device_event ORDER BY event_id");
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual(tablesBefore);
    // The link made before the migration has no snapshot; the rest of the row is as it was.
    expect(driver.all("SELECT * FROM lk_device_link ORDER BY id")).toEqual(
      links.map((l) => ({ ...(l as object), readiness_json: null, readiness_at: null })),
    );
    expect(driver.all("SELECT * FROM lk_device_event ORDER BY event_id")).toEqual(receipts);
    const columns = driver.all<{ name: string; type: string; notnull: number; pk: number }>(
      "PRAGMA table_info(lk_device_link)",
    );
    expect(columns.find((c) => c.name === "readiness_json")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      pk: 0,
    });
    expect(columns.find((c) => c.name === "readiness_at")).toMatchObject({
      type: "INTEGER",
      notnull: 0,
      pk: 0,
    });
    // The indexes of the link are as they were: one live link per asset is the service's rule.
    expect(
      driver
        .all<{ name: string }>("PRAGMA index_list(lk_device_link)")
        .map((i) => i.name)
        .filter((n) => !n.startsWith("sqlite_autoindex"))
        .sort(),
    ).toEqual(["lk_device_link_asset_idx", "lk_device_link_hash_uq"]);
    // The snapshot and its time are written together and read back as they were.
    driver.run(
      `UPDATE lk_device_link SET readiness_json = '{"rows":[]}', readiness_at = ${t + 5} WHERE id = 'L1'`,
    );
    expect(
      driver.get("SELECT readiness_json, readiness_at FROM lk_device_link WHERE id = 'L1'"),
    ).toEqual({ readiness_json: '{"rows":[]}', readiness_at: t + 5 });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the lk_device_map migration adds a nullable map snapshot and its time to lk_device_link beside the readiness one, leaving every link as it was (contracts §181.2)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_lk_device_map"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, kind, created_at, updated_at)
        VALUES ('A1', 'S1', 'Press', 'machine', ${t}, ${t});
      INSERT INTO lk_device_link (id, name, asset_id, token_hash, hint, device_id, device_name, software, created_by, created_at, bound_at, readiness_json, readiness_at)
        VALUES ('L1', 'Press panel', 'A1', 'hash', 'AbCd', 'D1', 'Press 4 panel', '1.37.0', 'U1', ${t}, ${t}, '{"rows":[]}', ${t});
      INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, record_id, received_at)
        VALUES ('L1', 'e1', 'help_request', ${t}, 'h1', 'accepted', 'R1', ${t});
    `);
    const links = driver.all("SELECT * FROM lk_device_link ORDER BY id");
    const receipts = driver.all("SELECT * FROM lk_device_event ORDER BY event_id");
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual(tablesBefore);
    // The link made before the migration has no map; the rest of the row, the readiness snapshot
    // included, is as it was.
    expect(driver.all("SELECT * FROM lk_device_link ORDER BY id")).toEqual(
      links.map((l) => ({ ...(l as object), map_json: null, map_at: null })),
    );
    expect(driver.all("SELECT * FROM lk_device_event ORDER BY event_id")).toEqual(receipts);
    const columns = driver.all<{ name: string; type: string; notnull: number; pk: number }>(
      "PRAGMA table_info(lk_device_link)",
    );
    expect(columns.find((c) => c.name === "map_json")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      pk: 0,
    });
    expect(columns.find((c) => c.name === "map_at")).toMatchObject({
      type: "INTEGER",
      notnull: 0,
      pk: 0,
    });
    // The indexes of the link are as they were: one live link per asset is the service's rule.
    expect(
      driver
        .all<{ name: string }>("PRAGMA index_list(lk_device_link)")
        .map((i) => i.name)
        .filter((n) => !n.startsWith("sqlite_autoindex"))
        .sort(),
    ).toEqual(["lk_device_link_asset_idx", "lk_device_link_hash_uq"]);
    // The snapshot and its time are written together and read back as they were.
    driver.run(
      `UPDATE lk_device_link SET map_json = '{"groups":[],"more":0}', map_at = ${t + 5} WHERE id = 'L1'`,
    );
    expect(driver.get("SELECT map_json, map_at FROM lk_device_link WHERE id = 'L1'")).toEqual({
      map_json: '{"groups":[],"more":0}',
      map_at: t + 5,
    });
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the lk_device_stop_context migration adds one server-only table over a database holding links and receipts: nothing is copied, a stop has one row, the link must exist (contracts §181.3)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_lk_device_stop_context"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, kind, created_at, updated_at)
        VALUES ('A1', 'S1', 'Press', 'machine', ${t}, ${t});
      INSERT INTO lk_device_link (id, name, asset_id, token_hash, hint, device_id, device_name, software, created_by, created_at, bound_at)
        VALUES ('L1', 'Press panel', 'A1', 'hash', 'AbCd', 'D1', 'Press 4 panel', '1.37.0', 'U1', ${t}, ${t});
      INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, downtime_id, received_at)
        VALUES ('L1', 'e1', 'run_state', ${t}, 'h1', 'accepted', 'T1', ${t});
    `);
    const links = driver.all("SELECT * FROM lk_device_link ORDER BY id");
    const receipts = driver.all("SELECT * FROM lk_device_event ORDER BY event_id");
    const tablesBefore = tableNames(driver);
    expect(tablesBefore).not.toContain("lk_device_stop_context");
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual([...tablesBefore, "lk_device_stop_context"].sort());
    // empty: the contexts come from events, nothing is backfilled; links and receipts are as they were
    expect(driver.all("SELECT * FROM lk_device_stop_context")).toEqual([]);
    expect(driver.all("SELECT * FROM lk_device_link ORDER BY id")).toEqual(links);
    expect(driver.all("SELECT * FROM lk_device_event ORDER BY event_id")).toEqual(receipts);
    const columns = driver.all<{ name: string; type: string; notnull: number; pk: number }>(
      "PRAGMA table_info(lk_device_stop_context)",
    );
    expect(columns.map((c) => c.name)).toEqual([
      "downtime_id",
      "link_id",
      "event_id",
      "kind",
      "at",
      "request_id",
      "code",
      "message",
      "upstream",
      "downstream",
      "candidates_json",
      "check_first",
      "summary",
      "received_at",
    ]);
    expect(columns.find((c) => c.pk === 1)?.name).toBe("downtime_id");
    for (const name of [
      "link_id",
      "event_id",
      "kind",
      "at",
      "code",
      "message",
      "candidates_json",
      "received_at",
    ]) {
      expect(
        columns.find((c) => c.name === name),
        name,
      ).toMatchObject({ notnull: 1 });
    }
    for (const name of ["request_id", "upstream", "downstream", "check_first", "summary"]) {
      expect(
        columns.find((c) => c.name === name),
        name,
      ).toMatchObject({ notnull: 0 });
    }
    // a stop has one row; the first one written stays when a later one is ignored
    const insert = (verb: string, stop: string, event: string, link = "L1") =>
      driver.run(
        `${verb} INTO lk_device_stop_context (downtime_id, link_id, event_id, kind, at, code, message, candidates_json, received_at)
         VALUES ('${stop}', '${link}', '${event}', 'finding_opened', ${t}, 'c', 'm', '[]', ${t})`,
      );
    insert("INSERT", "T1", "e1");
    expect(() => insert("INSERT", "T1", "e2")).toThrow(/UNIQUE|PRIMARY/);
    insert("INSERT OR IGNORE", "T1", "e3");
    expect(driver.all("SELECT event_id FROM lk_device_stop_context")).toEqual([{ event_id: "e1" }]);
    // the link must exist, as for a receipt
    expect(() => insert("INSERT", "T2", "e4", "L9")).toThrow(/FOREIGN KEY/);
    // the request is looked up through its index
    expect(
      driver
        .all<{ name: string }>("PRAGMA index_list(lk_device_stop_context)")
        .map((i) => i.name)
        .filter((n) => !n.startsWith("sqlite_autoindex")),
    ).toEqual(["lk_device_stop_context_request_idx"]);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("the lk_drawing_parts migration adds a nullable snapshot and its time to lk_device_link and one server-only table of hidden numbers keyed by asset and number, leaving every link as it was (contracts §189.2)", () => {
    const driver = createBetterSqlite3Driver(":memory:");
    // By name, not number: the integrator renumbers a track's migration on merge.
    const upTo = MIGRATIONS.findIndex((m) => m.id.endsWith("_lk_drawing_parts"));
    expect(upTo).toBeGreaterThan(0);
    migrate(driver, MIGRATIONS.slice(0, upTo));
    const t = 1_700_000_000_000;
    driver.exec(`
      INSERT INTO org (id, name, created_at, updated_at) VALUES ('O1', 'Org', ${t}, ${t});
      INSERT INTO site (id, org_id, name, timezone, locale, currency, created_at, updated_at)
        VALUES ('S1', 'O1', 'A', 'UTC', 'en', 'USD', ${t}, ${t});
      INSERT INTO asset (id, site_id, name, kind, created_at, updated_at)
        VALUES ('A1', 'S1', 'Press', 'machine', ${t}, ${t});
      INSERT INTO lk_device_link (id, name, asset_id, token_hash, hint, device_id, device_name, software, created_by, created_at, bound_at, map_json, map_at)
        VALUES ('L1', 'Press panel', 'A1', 'hash', 'AbCd', 'D1', 'Press 4 panel', '1.37.0', 'U1', ${t}, ${t}, '{"groups":[],"more":0}', ${t});
    `);
    const links = driver.all("SELECT * FROM lk_device_link ORDER BY id");
    const tablesBefore = tableNames(driver);
    expect(migrate(driver, MIGRATIONS.slice(0, upTo + 1)).applied).toEqual([MIGRATIONS[upTo]?.id]);
    expect(tableNames(driver)).toEqual([...tablesBefore, "lk_drawing_part_hidden"].sort());
    expect(driver.all("SELECT * FROM lk_device_link ORDER BY id")).toEqual(
      links.map((l) => ({ ...(l as object), drawing_parts_json: null, drawing_parts_at: null })),
    );
    const columns = driver.all<{ name: string; type: string; notnull: number }>(
      "PRAGMA table_info(lk_device_link)",
    );
    expect(columns.find((c) => c.name === "drawing_parts_json")).toMatchObject({
      type: "TEXT",
      notnull: 0,
    });
    expect(columns.find((c) => c.name === "drawing_parts_at")).toMatchObject({
      type: "INTEGER",
      notnull: 0,
    });
    expect(driver.all("SELECT * FROM lk_drawing_part_hidden")).toEqual([]);
    const hide = (verb: string, asset: string, key: string) =>
      driver.run(
        `${verb} INTO lk_drawing_part_hidden (asset_id, part_key, hidden_by, hidden_at) VALUES ('${asset}', '${key}', 'U1', ${t})`,
      );
    hide("INSERT", "A1", "E5CC");
    expect(() => hide("INSERT", "A1", "E5CC")).toThrow(/UNIQUE|PRIMARY/);
    hide("INSERT OR IGNORE", "A1", "E5CC");
    expect(driver.all("SELECT part_key FROM lk_drawing_part_hidden")).toEqual([
      { part_key: "E5CC" },
    ]);
    // the asset must exist
    expect(() => hide("INSERT", "A9", "E5CC")).toThrow(/FOREIGN KEY/);
    expect(driver.all("PRAGMA foreign_key_check")).toEqual([]);
    driver.close();
  });

  it("schema version is 1 for the initial migration", () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(MIGRATIONS[0]?.id).toBe("0001_init");
  });
});
