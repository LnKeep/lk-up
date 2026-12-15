import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { TEST_HOOKS_KEY, TestHooks } from "../sync/test-hooks.tsx";
import { createRig } from "./sync-rig.tsx";

describe("TestHooks", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
    localStorage.removeItem(TEST_HOOKS_KEY);
    delete window.__lkup;
  });

  it("stays absent unless the opt-in flag is set", async () => {
    const rig = await createRig(30);
    render(
      <rig.App>
        <TestHooks />
      </rig.App>,
    );
    await waitFor(() => expect(rig.loop.state.pending).toBe(0));
    expect(window.__lkup).toBeUndefined();
  });

  it("exposes the sync context: a write through it queues an op on the node", async () => {
    localStorage.setItem(TEST_HOOKS_KEY, "1");
    const rig = await createRig(31);
    rig.flags.offline = true;
    render(
      <rig.App>
        <TestHooks />
      </rig.App>,
    );
    await waitFor(() => expect(window.__lkup?.ready).toBe(true));
    expect(window.__lkup?.personId).toBe(rig.person.actor_id);
    const op = await window.__lkup?.write({
      entity: "work_order",
      kind: "create",
      payload: { title: "from the hook", status: "open", site_id: rig.person.site_ids[0] },
    });
    expect(op?.actor_id).toBe(rig.person.actor_id);
    // the provider's node (over the rig's database) holds the op; offline, it stays pending
    expect(window.__lkup?.node?.pendingOps().map((o) => o.op_id)).toEqual([op?.op_id]);
    expect(window.__lkup?.node?.get("work_order", op?.entity_id ?? "")?.fields.title).toBe(
      "from the hook",
    );
    const rows = await rig.db.outbox();
    expect(rows.map((r) => [r.op_id, r.status])).toEqual([[op?.op_id, "pending"]]);
  });
});
