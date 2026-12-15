import { describe, expect, it } from "vitest";
import {
  cancelScheduledNotifications,
  canNotifyLocally,
  diffScheduled,
  ensureLocalNotificationPermission,
  localNotificationId,
  MIN_AHEAD_MS,
  onLocalNotificationOpened,
  postLocalNotifications,
  type ScheduledNote,
  type SchedulePlugin,
  type SchedulerEnv,
  syncScheduledNotifications,
} from "./local-notifications";

// Outside a Capacitor shell nothing is posted and no permission is asked (contracts §139.5); the
// ids are what the native side will get: stable, positive, 31-bit.
describe("local notifications facade on the web", () => {
  it("is off on the web: no permission, no post, no listener", async () => {
    expect(canNotifyLocally()).toBe(false);
    await expect(ensureLocalNotificationPermission()).resolves.toBe(false);
    await expect(
      postLocalNotifications([{ key: "01K", title: "t", body: "b", href: "/work-orders/1" }]),
    ).resolves.toBeUndefined();
    const off = onLocalNotificationOpened(() => undefined);
    expect(() => off()).not.toThrow();
  });

  it("maps a key to a stable 31-bit id; different keys, different ids", () => {
    const a = localNotificationId("01K8X2ZV9Q5M3N7P1R4T6W8Y0A");
    expect(a).toBe(localNotificationId("01K8X2ZV9Q5M3N7P1R4T6W8Y0A"));
    expect(Number.isInteger(a)).toBe(true);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThanOrEqual(0x7fffffff);
    expect(localNotificationId("01K8X2ZV9Q5M3N7P1R4T6W8Y0B")).not.toBe(a);
    expect(localNotificationId("")).toBe(0x811c9dc5 & 0x7fffffff);
  });

  // The server stamps the push relay's collapse id with its own copy of this hash (contracts §179.1 (e),
  // `collapseNumber` in apps/server/src/sync/push-relay.ts); its test pins the same vectors, so that an
  // APNs notice and a local one of one notification share one identifier on the phone.
  it("pins the vectors the server's collapse id is tested against", () => {
    const vectors: Array<[string, number]> = [
      ["", 18652613],
      ["a", 1678518572],
      ["01K8X2ZV9Q5M3N7P1R4T6W8Y0A", 1262979097],
      ["01K8X2ZV9Q5M3N7P1R4T6W8Y0B", 1212646240],
      ["01K9ZZZZZZZZZZZZZZZZZZZZZZ", 1481007978],
      ["é", 1812687940],
    ];
    for (const [key, id] of vectors) expect(localNotificationId(key), key).toBe(id);
  });
});

// Reminders for moments ahead (contracts §176): the plan against what is pending, with a fake
// plugin that keeps its pending set like the OS does (the same id replaces).
interface FakePending {
  id: number;
  title: string;
  body: string;
  at: Date;
  sound?: string;
  extra: unknown;
}

function fakePlugin(initial: FakePending[] = []) {
  const pending = new Map<number, FakePending>(initial.map((p) => [p.id, p]));
  const calls: string[] = [];
  const failIds = new Set<number>();
  let failPending = false;
  const plugin: SchedulePlugin = {
    async getPending() {
      calls.push("getPending");
      if (failPending) throw new Error("no plugin");
      return { notifications: [...pending.values()].map((p) => ({ id: p.id, extra: p.extra })) };
    },
    async cancel(options) {
      calls.push(`cancel:${options.notifications.map((n) => n.id).join(",")}`);
      for (const n of options.notifications) pending.delete(n.id);
    },
    async schedule(options) {
      for (const n of options.notifications) {
        calls.push(`schedule:${n.id}`);
        if (failIds.has(n.id)) throw new Error("Scheduled time must be *after* current time");
        pending.set(n.id, {
          id: n.id,
          title: n.title,
          body: n.body,
          at: n.schedule.at,
          sound: n.sound,
          extra: n.extra,
        });
      }
    },
  };
  return {
    plugin,
    pending,
    calls,
    failIds,
    failGetPending: () => {
      failPending = true;
    },
  };
}

const NOW = Date.parse("2026-10-22T12:00:00Z");
const HOUR = 3_600_000;

function envOf(
  fake: ReturnType<typeof fakePlugin>,
  over: Partial<SchedulerEnv> = {},
): SchedulerEnv {
  return {
    native: () => true,
    granted: async () => true,
    plugin: fake.plugin,
    now: () => NOW,
    ...over,
  };
}

const note = (
  key: string,
  hoursAhead: number,
  over: Partial<ScheduledNote> = {},
): ScheduledNote => ({
  key,
  at: NOW + hoursAhead * HOUR,
  title: `title ${key}`,
  body: `body ${key}`,
  href: `/work-orders/${key}`,
  ...over,
});

const ON = { sound: true };

describe("diffScheduled", () => {
  it("schedules all when nothing is pending and nothing when the plan is the pending set", () => {
    const plan = [note("a", 20), note("b", 30)];
    const first = diffScheduled(plan, [], true);
    expect(first.cancel).toEqual([]);
    expect(first.schedule.map((s) => s.id)).toEqual(plan.map((p) => localNotificationId(p.key)));
    const pending = first.schedule.map((s) => ({
      id: s.id,
      extra: { href: s.note.href, due: 1, sig: s.sig },
    }));
    expect(diffScheduled(plan, pending, true)).toEqual({ cancel: [], schedule: [] });
  });

  it("takes notes without extra.due for someone else's and never cancels them", () => {
    const pending = [
      { id: 1, extra: { href: "/work-orders/x" } },
      { id: 2, extra: undefined },
      { id: 3 },
      { id: 4, extra: null },
      { id: 5, extra: { due: 2 } },
    ];
    expect(diffScheduled([], pending, true).cancel).toEqual([]);
  });

  it("two planned notes with one id: the first wins", () => {
    const a = note("same", 20, { title: "first" });
    const b = note("same", 30, { title: "second" });
    const diff = diffScheduled([a, b], [], true);
    expect(diff.schedule).toHaveLength(1);
    expect(diff.schedule[0]?.note.title).toBe("first");
  });
});

describe("syncScheduledNotifications", () => {
  it("schedules the plan once, then nothing on the second apply", async () => {
    const fake = fakePlugin();
    const plan = [note("a", 20), note("b", 30)];
    const first = await syncScheduledNotifications(plan, ON, envOf(fake));
    expect(first).toEqual({ scheduled: 2, cancelled: 0 });
    expect(fake.pending.size).toBe(2);
    const a = fake.pending.get(localNotificationId("a"));
    expect(a?.at.getTime()).toBe(NOW + 20 * HOUR);
    expect(a?.title).toBe("title a");
    expect(a?.sound).toBe("default");
    expect(a?.extra).toMatchObject({ href: "/work-orders/a", due: 1 });
    fake.calls.length = 0;
    const second = await syncScheduledNotifications(plan, ON, envOf(fake));
    expect(second).toEqual({ scheduled: 0, cancelled: 0 });
    expect(fake.calls).toEqual(["getPending"]);
  });

  it("a moved date cancels the old moment and schedules the new one", async () => {
    const fake = fakePlugin();
    await syncScheduledNotifications([note("pm:S:1:day", 20)], ON, envOf(fake));
    const moved = note("pm:S:2:day", 44);
    const res = await syncScheduledNotifications([moved], ON, envOf(fake));
    expect(res).toEqual({ scheduled: 1, cancelled: 1 });
    expect([...fake.pending.keys()]).toEqual([localNotificationId("pm:S:2:day")]);
  });

  it("a rescheduled note under the same key replaces the old time", async () => {
    const fake = fakePlugin();
    await syncScheduledNotifications([note("wo:1:day", 20)], ON, envOf(fake));
    const res = await syncScheduledNotifications([note("wo:1:day", 44)], ON, envOf(fake));
    expect(res).toEqual({ scheduled: 1, cancelled: 1 });
    expect(fake.pending.get(localNotificationId("wo:1:day"))?.at.getTime()).toBe(NOW + 44 * HOUR);
  });

  it("a done work order (gone from the plan) is cancelled; the others stay", async () => {
    const fake = fakePlugin();
    await syncScheduledNotifications([note("a", 20), note("b", 30)], ON, envOf(fake));
    const res = await syncScheduledNotifications([note("b", 30)], ON, envOf(fake));
    expect(res).toEqual({ scheduled: 0, cancelled: 1 });
    expect([...fake.pending.keys()]).toEqual([localNotificationId("b")]);
  });

  it("never cancels a pending note that is not ours", async () => {
    const theirs = localNotificationId("01K8X2ZV9Q5M3N7P1R4T6W8Y0A");
    const fake = fakePlugin([
      { id: theirs, title: "t", body: "b", at: new Date(NOW + HOUR), extra: { href: "/x" } },
    ]);
    const res = await syncScheduledNotifications([note("a", 20)], ON, envOf(fake));
    expect(res).toEqual({ scheduled: 1, cancelled: 0 });
    await syncScheduledNotifications([], ON, envOf(fake));
    expect(fake.pending.has(theirs)).toBe(true);
    expect(fake.pending.size).toBe(1);
  });

  it("changed words, link or sound reschedule the note", async () => {
    const fake = fakePlugin();
    await syncScheduledNotifications([note("a", 20)], ON, envOf(fake));
    const words = await syncScheduledNotifications(
      [note("a", 20, { title: "otro título" })],
      ON,
      envOf(fake),
    );
    expect(words).toEqual({ scheduled: 1, cancelled: 1 });
    const link = await syncScheduledNotifications(
      [note("a", 20, { title: "otro título", href: "/pm/1" })],
      ON,
      envOf(fake),
    );
    expect(link).toEqual({ scheduled: 1, cancelled: 1 });
    const quiet = await syncScheduledNotifications(
      [note("a", 20, { title: "otro título", href: "/pm/1" })],
      { sound: false },
      envOf(fake),
    );
    expect(quiet).toEqual({ scheduled: 1, cancelled: 1 });
    expect(fake.pending.get(localNotificationId("a"))?.sound).toBeUndefined();
  });

  it("one refusal does not lose the others", async () => {
    const fake = fakePlugin();
    fake.failIds.add(localNotificationId("bad"));
    const res = await syncScheduledNotifications(
      [note("a", 20), note("bad", 21), note("c", 22)],
      ON,
      envOf(fake),
    );
    expect(res.scheduled).toBe(2);
    expect(fake.pending.has(localNotificationId("a"))).toBe(true);
    expect(fake.pending.has(localNotificationId("c"))).toBe(true);
    expect(fake.pending.has(localNotificationId("bad"))).toBe(false);
  });

  it("skips a note less than five seconds ahead (iOS refuses the call otherwise)", async () => {
    const fake = fakePlugin();
    const soon = note("soon", 0, { at: NOW + MIN_AHEAD_MS - 1 });
    const edge = note("edge", 0, { at: NOW + MIN_AHEAD_MS });
    const past = note("past", -1);
    const res = await syncScheduledNotifications(
      [soon, edge, past, note("a", 20)],
      ON,
      envOf(fake),
    );
    expect(res.scheduled).toBe(2);
    expect(fake.pending.has(localNotificationId("edge"))).toBe(true);
    expect(fake.pending.has(localNotificationId("soon"))).toBe(false);
    expect(fake.pending.has(localNotificationId("past"))).toBe(false);
  });

  it("does nothing without the permission, and nothing on the web", async () => {
    const fake = fakePlugin();
    const denied = await syncScheduledNotifications(
      [note("a", 20)],
      ON,
      envOf(fake, { granted: async () => false }),
    );
    expect(denied).toEqual({ scheduled: 0, cancelled: 0 });
    const web = await syncScheduledNotifications(
      [note("a", 20)],
      ON,
      envOf(fake, { native: () => false }),
    );
    expect(web).toEqual({ scheduled: 0, cancelled: 0 });
    expect(fake.calls).toEqual([]);
    // The real environment on the web is the same: no plugin is touched, nothing rejects.
    await expect(syncScheduledNotifications([note("a", 20)], ON)).resolves.toEqual({
      scheduled: 0,
      cancelled: 0,
    });
  });

  it("a plugin that fails is swallowed", async () => {
    const fake = fakePlugin();
    fake.failGetPending();
    await expect(syncScheduledNotifications([note("a", 20)], ON, envOf(fake))).resolves.toEqual({
      scheduled: 0,
      cancelled: 0,
    });
  });

  it("applies queue in the order asked, one at a time", async () => {
    const fake = fakePlugin();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let first = true;
    const slow = envOf(fake, {
      granted: async () => {
        if (first) {
          first = false;
          await gate;
        }
        return true;
      },
    });
    const a = syncScheduledNotifications([note("a", 20)], ON, slow);
    const cleared = cancelScheduledNotifications(slow);
    const b = syncScheduledNotifications([note("b", 30)], ON, slow);
    await Promise.resolve();
    expect(fake.calls).toEqual([]);
    release();
    await Promise.all([a, cleared, b]);
    // a is scheduled, then cleared, then b alone is scheduled: the order of asking.
    expect(fake.calls.filter((c) => c.startsWith("schedule") || c.startsWith("cancel"))).toEqual([
      `schedule:${localNotificationId("a")}`,
      `cancel:${localNotificationId("a")}`,
      `schedule:${localNotificationId("b")}`,
    ]);
    expect([...fake.pending.keys()]).toEqual([localNotificationId("b")]);
  });
});

describe("cancelScheduledNotifications", () => {
  it("takes only the reminders of ours", async () => {
    const theirs = localNotificationId("01K8X2ZV9Q5M3N7P1R4T6W8Y0A");
    const fake = fakePlugin([
      { id: theirs, title: "t", body: "b", at: new Date(NOW + HOUR), extra: { href: "/x" } },
    ]);
    await syncScheduledNotifications([note("a", 20), note("b", 30)], ON, envOf(fake));
    expect(await cancelScheduledNotifications(envOf(fake))).toBe(2);
    expect([...fake.pending.keys()]).toEqual([theirs]);
    expect(await cancelScheduledNotifications(envOf(fake))).toBe(0);
  });

  it("is nothing on the web and when the plugin fails", async () => {
    const fake = fakePlugin();
    expect(await cancelScheduledNotifications(envOf(fake, { native: () => false }))).toBe(0);
    fake.failGetPending();
    expect(await cancelScheduledNotifications(envOf(fake))).toBe(0);
    await expect(cancelScheduledNotifications()).resolves.toBe(0);
  });
});
