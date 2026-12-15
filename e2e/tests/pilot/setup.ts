// Setup project of the pilot scenarios (contracts §34): pairs the seeded admin of the pilot server
// and of scenario 5's own server with their fixed first invites and saves both nodes. The scenario
// files use these admins only through the admin API (people, invites, approvals); every sync write
// comes from a node of the scenario's own people.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test as setup } from "@playwright/test";
import { isPreview } from "../helpers.ts";
import { EmulatedNode } from "../sync/node.ts";
import { Stand } from "../sync/stand.ts";
import {
  PILOT_ADMIN_FILE,
  PILOT_INVITE,
  PILOT_URL,
  RESTORE_ADMIN_FILE,
  RESTORE_INVITE,
  RESTORE_URL,
} from "./env.ts";

for (const [url, invite, file] of [
  [PILOT_URL, PILOT_INVITE, PILOT_ADMIN_FILE],
  [RESTORE_URL, RESTORE_INVITE, RESTORE_ADMIN_FILE],
] as const) {
  setup(`pair the first admin of ${url}`, async () => {
    setup.skip(isPreview, "preview mode has no server");
    const stand = await Stand.open(url);
    try {
      const health = await stand.health();
      if (!health) throw new Error(`no server at ${url}`);
      const admin = await EmulatedNode.pair(stand, invite, {
        kind: "station",
        label: "e2e pilot admin",
      });
      setup.expect(admin.role, `invite ${invite} must belong to the seeded admin`).toBe("admin");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(await admin.save(health.instance_id), null, 2));
    } finally {
      await stand.close();
    }
  });
}
