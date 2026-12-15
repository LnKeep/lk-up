// Contracts §131: the route table is one and the same on every runtime and OS. The server is one
// code base compiled per OS, so a route can only differ where the code reads the environment; this
// test writes the sorted `METHOD path` list of the app the testkit builds and compares it with the
// file in the repository. It runs on Node in the gate and under Bun (`bun --bun x vitest run`): a
// route that appears or disappears on one of them fails here, not at a plant.
//
// To record a deliberate change: LKUP_UPDATE_GOLDEN=1 bunx vitest run apps/server/src/routes-golden.test.ts

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestServer } from "./sync/testkit.ts";

const GOLDEN = join(__dirname, "..", "routes.golden.txt");

describe("the route table (contracts §131)", () => {
  it("is the one recorded in apps/server/routes.golden.txt", async () => {
    const s = await createTestServer();
    try {
      const lines = new Set<string>();
      for (const route of s.app.routes) lines.add(`${route.method} ${route.path}`);
      const table = `${[...lines].sort().join("\n")}\n`;
      if (process.env.LKUP_UPDATE_GOLDEN === "1") writeFileSync(GOLDEN, table);
      expect(lines.size).toBeGreaterThan(100);
      expect(table).toBe(readFileSync(GOLDEN, "utf8"));
    } finally {
      s.destroy();
    }
  });
});
