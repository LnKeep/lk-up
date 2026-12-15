// Contracts §31: the daily retention run soft-deletes notifications read more than 90 days ago
// and any older than 180 days, through instance-signed ops in batches of 200.

import { ulid } from "@lkup/schema";
import { type EntityState, type PushResult, testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import {
  NOTIFICATION_PRUNE_BATCH,
  pruneNotifications,
  staleNotificationIds,
} from "./notification-retention.ts";
import { DAY_MS } from "./retention.ts";
import type { InstanceWrite } from "./runtime.ts";
import { createTestServer, FIRST_INVITE, pairClient, type TestServer } from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

const NOW = Date.parse("2027-06-01T12:00:00Z");

function note(
  id: string,
  fields: { created_at: number; read_at?: number | null; deleted_at?: number },
): EntityState {
  return {
    cls: "editable",
    entity: "notification",
    entity_id: id,
    fields: { person_id: "P", kind: "wo_assigned", read_at: null, ...fields },
    _clocks: {},
  } as unknown as EntityState;
}

describe("notification retention (contracts §31)", () => {
  it("picks read > 90 days ago and anything > 180 days old, live rows only, oldest first", () => {
    const states = [
      note("read-91", { created_at: NOW - 100 * DAY_MS, read_at: NOW - 91 * DAY_MS }),
      note("read-89", { created_at: NOW - 100 * DAY_MS, read_at: NOW - 89 * DAY_MS }),
      note("unread-179", { created_at: NOW - 179 * DAY_MS }),
      note("unread-181", { created_at: NOW - 181 * DAY_MS }),
      note("read-yesterday-but-old", { created_at: NOW - 200 * DAY_MS, read_at: NOW - DAY_MS }),
      note("gone", { created_at: NOW - 400 * DAY_MS, deleted_at: NOW - 10 * DAY_MS }),
      { ...note("x", { created_at: 0 }), entity: "work_order" } as EntityState,
    ];
    expect(staleNotificationIds(states, NOW)).toEqual([
      "read-yesterday-but-old",
      "unread-181",
      "read-91",
    ]);
  });

  it("commits them as delete ops in batches of 200", async () => {
    const states = Array.from({ length: 450 }, (_, i) =>
      note(`n${String(i).padStart(3, "0")}`, { created_at: NOW - 200 * DAY_MS + i }),
    );
    const pushes: InstanceWrite[][] = [];
    const report = await pruneNotifications({
      states: () => states,
      now: NOW,
      instanceOps: async (writes) => {
        pushes.push([...writes]);
        return { accepted: writes.length, rejected: [] } as unknown as PushResult;
      },
    });
    expect(NOTIFICATION_PRUNE_BATCH).toBe(200);
    expect(pushes.map((p) => p.length)).toEqual([200, 200, 50]);
    expect(pushes[0]?.[0]).toEqual({
      entity: "notification",
      entity_id: "n000",
      kind: "delete",
      payload: { deleted_at: NOW },
    });
    expect(report).toEqual({ deleted: 450, batches: 3, rejected: 0 });
  });

  it("runs with the daily retention of the server; the recipient's device sees them deleted", async () => {
    const s = await createTestServer({ clock: new testkit.ManualClock(Date.now()) });
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    const t0 = s.clock.now();
    const make = (read: boolean) => {
      const id = ulid(s.clock.now());
      return {
        id,
        write: {
          entity: "notification",
          entity_id: id,
          kind: "create" as const,
          payload: {
            person_id: admin.person_id,
            kind: "wo_assigned",
            entity: "work_order",
            entity_id: ulid(),
            params: { number: "WO-1", title: "Pump" },
            read_at: read ? s.clock.now() : null,
            created_at: s.clock.now(),
            updated_at: s.clock.now(),
          },
        },
      };
    };
    const readOld = make(true);
    const unreadOld = make(false);
    expect((await s.runtime.instanceOps([readOld.write, unreadOld.write])).rejected).toEqual([]);
    const later = async (days: number) => {
      let left = days;
      while (left > 0) {
        const step = Math.min(25, left);
        s.clock.advance(step * DAY_MS);
        left -= step;
        expect((await admin.fetch("/api/session")).status).toBe(200);
      }
    };
    await later(100);
    const fresh = make(true);
    expect((await s.runtime.instanceOps([fresh.write])).rejected).toEqual([]);
    await admin.sync();
    expect(admin.node.get("notification", readOld.id)?.fields.deleted_at).toBeFalsy();

    // Day 100: the one read on day 0 goes; the unread one and the fresh one stay.
    expect(s.runtime.retention.runNow().ops_pruned).toBe(0);
    expect(await s.runtime.retention.pruneNotifications()).toBe(1);
    expect(s.logs.at(-1)).toBe("retention: 1 old notifications soft-deleted");
    const state = (id: string) => s.runtime.authority.store.get("notification", id)?.fields;
    expect(state(readOld.id)?.deleted_at).toBe(s.clock.now());
    expect(state(unreadOld.id)?.deleted_at).toBeFalsy();
    expect(state(fresh.id)?.deleted_at).toBeFalsy();
    // Nothing more the same day.
    expect(await s.runtime.retention.pruneNotifications()).toBe(0);
    // Day 181: the unread one is older than 180 days.
    await later(81);
    expect(await s.runtime.retention.pruneNotifications()).toBe(1);
    expect(state(unreadOld.id)?.deleted_at).toBe(s.clock.now());
    expect(state(fresh.id)?.deleted_at).toBeFalsy();
    await admin.sync();
    expect(admin.node.get("notification", readOld.id)?.fields.deleted_at).toBe(t0 + 100 * DAY_MS);
    expect(admin.node.get("notification", unreadOld.id)?.fields.deleted_at).toBe(s.clock.now());
  });
});
