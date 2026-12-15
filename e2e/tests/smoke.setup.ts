// Setup project of the smoke tests: pairs the seeded admin on the smoke server (8420) with the
// fixed first invite and saves its session for `signIn()` in tests/helpers.ts. In preview mode
// there is no server and the smoke tests fall back to a mocked session.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test as setup } from "@playwright/test";
import { isPreview } from "./helpers.ts";
import { SMOKE_ADMIN_FILE, SMOKE_INVITE } from "./smoke-env.ts";
import { EmulatedNode } from "./sync/node.ts";
import { Stand } from "./sync/stand.ts";

setup("pair the smoke admin with LKUP_FIRST_INVITE", async ({ baseURL }) => {
  setup.skip(isPreview, "preview mode has no server");
  const stand = await Stand.open(baseURL);
  try {
    const health = await stand.health();
    if (!health) throw new Error(`no server at ${baseURL}`);
    const admin = await EmulatedNode.pair(stand, SMOKE_INVITE, {
      kind: "station",
      label: "e2e smoke admin",
    });
    setup.expect(admin.role, "the first invite belongs to the seeded admin").toBe("admin");
    mkdirSync(dirname(SMOKE_ADMIN_FILE), { recursive: true });
    writeFileSync(SMOKE_ADMIN_FILE, JSON.stringify(await admin.save(health.instance_id), null, 2));
  } finally {
    await stand.close();
  }
});
