// Setup project of the sync stand: pairs the first admin with `LKUP_FIRST_INVITE` (one-time code)
// and saves the node for the scenario files. Skips itself while the server has no `/api/pair`.

import { test as setup } from "@playwright/test";
import { pairFirstAdmin, writeAdminFile } from "./admin.ts";
import { FIRST_INVITE } from "./env.ts";
import { Stand } from "./stand.ts";

setup("pair the first admin with LKUP_FIRST_INVITE", async () => {
  const stand = await Stand.open();
  try {
    const reason = await stand.unavailableReason();
    setup.skip(reason !== null, reason ?? "");
    const health = await stand.health();
    if (!health) throw new Error("health disappeared");
    const admin = await pairFirstAdmin(stand);
    setup
      .expect(admin.role, `invite ${FIRST_INVITE} must belong to the seeded admin`)
      .toBe("admin");
    const session = await admin.session();
    setup.expect(session.node_id).toBe(admin.node_id);
    writeAdminFile(await admin.save(health.instance_id));
  } finally {
    await stand.close();
  }
});
