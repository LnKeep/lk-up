// Contracts §179 (part 7a): the push rule, the `push_device` registry, the registration and relay
// routes, and the relay client — against a fake relay (an injected `fetch`), timers run by hand on
// the server's clock, and the real stream registry with sinks that only count. No test reaches a
// real relay, APNs or FCM.

import {
  COLLAPSED_NOTIFICATION_KINDS,
  notificationCollapseKey,
  PUSH_ENVIRONMENTS,
} from "@lkup/schema";
import { afterEach, describe, expect, it } from "vitest";
import { serverSecrets } from "../backup/keys.ts";
import { PUSH_REGISTRATIONS } from "./notify-routes.ts";
import { notificationLine, recordPath } from "./notify-texts.ts";
import {
  checkPushRegistration,
  checkRelayUrl,
  collapseId,
  collapseNumber,
  cutText,
  RELAY_ACK_WAIT_MS,
  RELAY_EXPIRY_MS,
  RELAY_TEXT_MAX,
  relayJobs,
  relayKeyId,
  relayVerdict,
} from "./push-relay.ts";
import {
  ANDROID_TOKEN,
  assign,
  auditOf,
  IOS_TOKEN,
  IOS_TOKEN_2,
  KEY_ID,
  markRead,
  note,
  OTHER_KEY,
  openStream,
  pushRowOf,
  RELAY_KEY,
  RELAY_URL,
  register,
  type Stand,
  secondPhone,
  send,
  servers,
  setRelay,
  stand,
} from "./push-relay-testkit.ts";
import { pinSignIn, stationServers, stationWorld } from "./station-testkit.ts";
import type { TestClient, TestServer } from "./testkit.ts";

afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
  for (const s of stationServers.splice(0)) s.destroy();
});

/** The ids of Tom's notification rows, oldest first. */
function notificationsOf(s: TestServer, personId: string): string[] {
  const out: string[] = [];
  for (const st of s.runtime.authority.store.scan("notification")) {
    if (st.cls === "editable" && st.fields.person_id === personId) out.push(st.entity_id);
  }
  return out.sort();
}

function ack(client: TestClient, ids: string[]): Promise<Response> {
  return send(client, "/api/notify/ack", "POST", { ids });
}

/** A relay set, Tom's phone registered, a notification handed over with the given stream state. */
async function readyTom(opts: { stream?: boolean } = {}) {
  const st = await stand();
  await setRelay(st);
  await register(st.tom);
  const stream = opts.stream ? openStream(st.s, st.tom) : null;
  return { st, stream };
}

// ----- the rule, pure -----

describe("the rule (contracts §179.1 (a))", () => {
  it("relayJobs: one job per registered device, at once without a stream, after 10 s with one; none without a relay", () => {
    const connected = (n: string) => n === "a";
    expect(relayJobs({ relay: true, devices: ["a", "b"], connected })).toEqual([
      { node_id: "a", wait_ms: RELAY_ACK_WAIT_MS },
      { node_id: "b", wait_ms: 0 },
    ]);
    expect(RELAY_ACK_WAIT_MS).toBe(10_000);
    expect(relayJobs({ relay: true, devices: [], connected })).toEqual([]);
    expect(relayJobs({ relay: false, devices: ["a", "b"], connected })).toEqual([]);
  });

  it("relayVerdict: send, or the first reason to skip — the relay, an ack, the row, the person, the registration", () => {
    const ok = {
      relay: "on",
      acked: false,
      row: "live",
      mayDeliver: true,
      registration: "live",
    } as const;
    expect(relayVerdict(ok)).toBe("send");
    expect(relayVerdict({ ...ok, relay: "off" })).toBe("relay_off");
    expect(relayVerdict({ ...ok, relay: "rejected" })).toBe("relay_rejected");
    expect(relayVerdict({ ...ok, acked: true })).toBe("acked");
    expect(relayVerdict({ ...ok, row: "gone" })).toBe("row_gone");
    expect(relayVerdict({ ...ok, row: "read" })).toBe("row_read");
    expect(relayVerdict({ ...ok, mayDeliver: false })).toBe("person_not_told");
    expect(relayVerdict({ ...ok, registration: "gone" })).toBe("registration_gone");
    expect(relayVerdict({ ...ok, registration: "dead" })).toBe("registration_dead");
    // the order: the relay first, then the ack, the row, the person, the registration
    expect(
      relayVerdict({
        relay: "off",
        acked: true,
        row: "gone",
        mayDeliver: false,
        registration: "gone",
      }),
    ).toBe("relay_off");
    expect(
      relayVerdict({ ...ok, acked: true, row: "read", mayDeliver: false, registration: "dead" }),
    ).toBe("acked");
  });

  it("the collapse id is the 31-bit FNV-1a of the notification id (the vectors apps/mobile's test pins too)", () => {
    const vectors: Array<[string, number]> = [
      ["", 18652613],
      ["a", 1678518572],
      ["01K8X2ZV9Q5M3N7P1R4T6W8Y0A", 1262979097],
      ["01K8X2ZV9Q5M3N7P1R4T6W8Y0B", 1212646240],
      ["01K9ZZZZZZZZZZZZZZZZZZZZZZ", 1481007978],
      ["é", 1812687940],
    ];
    for (const [key, want] of vectors) {
      expect(collapseNumber(key), key).toBe(want);
      expect(collapseId(key)).toBe(String(want));
    }
  });

  it("a batch kind's pushes share one collapse id per kind, every other kind keeps its row's (contracts §194)", () => {
    expect(COLLAPSED_NOTIFICATION_KINDS).toEqual(["wo_overdue", "daily_digest"]);
    expect(notificationCollapseKey("01A", "wo_overdue")).toBe("kind:wo_overdue");
    expect(notificationCollapseKey("01B", "wo_overdue")).toBe("kind:wo_overdue");
    expect(notificationCollapseKey("01C", "daily_digest")).toBe("kind:daily_digest");
    expect(notificationCollapseKey("01D", "wo_assigned")).toBe("01D");
    expect(collapseId(notificationCollapseKey("01A", "wo_overdue"))).toBe(
      String(collapseNumber("kind:wo_overdue")),
    );
  });

  it("the words are cut at 1 000 characters with an ellipsis, never inside a surrogate pair", () => {
    expect(cutText("short")).toBe("short");
    expect(cutText("x".repeat(RELAY_TEXT_MAX))).toHaveLength(RELAY_TEXT_MAX);
    const cut = cutText("y".repeat(RELAY_TEXT_MAX + 50));
    expect(cut).toHaveLength(RELAY_TEXT_MAX);
    expect(cut.endsWith("…")).toBe(true);
    // a pair that straddles the cut goes whole
    const pair = `${"z".repeat(RELAY_TEXT_MAX - 2)}😀tail`;
    const clean = cutText(pair);
    expect(clean).toBe(`${"z".repeat(RELAY_TEXT_MAX - 2)}…`);
    expect(clean.length).toBeLessThanOrEqual(RELAY_TEXT_MAX);
  });

  it("what the routes accept: tokens by platform, the environment for iOS only, a key's format, the relay's address", () => {
    expect(checkPushRegistration({ platform: "ios", token: IOS_TOKEN })).toEqual({
      platform: "ios",
      token: IOS_TOKEN,
      environment: "production",
    });
    expect(
      checkPushRegistration({ platform: "ios", token: IOS_TOKEN, environment: "sandbox" }),
    ).toMatchObject({ environment: "sandbox" });
    expect(checkPushRegistration({ platform: "android", token: ANDROID_TOKEN })).toEqual({
      platform: "android",
      token: ANDROID_TOKEN,
      environment: null,
    });
    const bad: Array<Record<string, unknown> | null> = [
      null,
      {},
      { platform: "web", token: IOS_TOKEN },
      { platform: "ios", token: "AB".repeat(32) },
      { platform: "ios", token: "ab".repeat(31) },
      { platform: "ios", token: "ab".repeat(101) },
      { platform: "ios", token: IOS_TOKEN, environment: "staging" },
      { platform: "ios", token: 5 },
      { platform: "android", token: "short" },
      { platform: "android", token: "a b".repeat(20) },
      { platform: "android", token: ANDROID_TOKEN, environment: "sandbox" },
    ];
    for (const body of bad) expect(checkPushRegistration(body), JSON.stringify(body)).toBeNull();
    expect([...PUSH_ENVIRONMENTS]).toEqual(["production", "sandbox"]);

    expect(relayKeyId(RELAY_KEY)).toBe(KEY_ID);
    for (const key of [
      "lkrelay_abcdefghijklmnop.short",
      `lkrelay_ABCDEFGHIJKLMNOP.${"A".repeat(43)}`,
      `lkrelay_abcdefghijklmno1.${"A".repeat(43)}`,
      `lkrelay_abcdefghijklmnop.${"A".repeat(44)}`,
      `lkrelay_abcdefghijklmnopq.${"A".repeat(43)}`,
      `xlkrelay_abcdefghijklmnop.${"A".repeat(43)}`,
      "",
      5,
    ]) {
      expect(relayKeyId(key), String(key)).toBeNull();
    }

    expect(checkRelayUrl("https://relay.example.com/")).toEqual({
      ok: true,
      url: "https://relay.example.com",
      host: "relay.example.com",
    });
    expect(checkRelayUrl(" https://relay.example.com:8443/lk/ ")).toEqual({
      ok: true,
      url: "https://relay.example.com:8443/lk",
      host: "relay.example.com:8443",
    });
    for (const loop of ["http://127.0.0.1:9000", "http://localhost:9000", "http://[::1]:9000"]) {
      expect(checkRelayUrl(loop), loop).toMatchObject({ ok: true });
    }
    for (const no of [
      "http://relay.example.com",
      "http://192.168.1.5:9000",
      "ftp://relay.example.com",
      "https://user:pw@relay.example.com",
      "https://relay.example.com/?a=1",
      "https://relay.example.com/#x",
      "relay.example.com",
      "",
      5,
      `https://${"a".repeat(2100)}.com`,
    ]) {
      expect(checkRelayUrl(no), String(no)).toEqual({ ok: false });
    }
  });
});

// ----- one push per notification and phone -----

describe("one job per notification and registered phone (contracts §179.1 (a), §179.7 case 1)", () => {
  it("at the plant, with the stream open and acknowledging: the frame goes to the stream once, the relay is never asked", async () => {
    const { st, stream } = await readyTom({ stream: true });
    await assign(st, st.tom);
    const [id] = notificationsOf(st.s, st.tom.person_id);
    expect(stream?.frames).toEqual([id]);
    expect(st.s.runtime.pushRelay.pending()).toBe(1);
    expect(st.relay.pushes()).toEqual([]);

    // the ack comes well under a second on a working LAN
    await st.timers.advance(300);
    expect((await ack(st.tom, [id as string])).status).toBe(204);
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
    await st.timers.advance(RELAY_ACK_WAIT_MS * 3);
    expect(st.relay.pushes()).toEqual([]);
    expect(stream?.frames).toEqual([id]);
  });

  it("away with internet: no stream, one push at once with the frame's words — title, text, link — and nothing else", async () => {
    const { st } = await readyTom();
    const wo = await assign(st, st.tom, "Pump leaking");
    const [id] = notificationsOf(st.s, st.tom.person_id);
    const row = st.s.runtime.authority.store.get("notification", id as string);
    if (row?.cls !== "editable") throw new Error("no row");
    const created = row.fields.created_at as number;
    const site = st.s.runtime.authority.store.get("site", st.site);
    const siteName = site?.cls === "editable" ? String(site.fields.name) : "";

    const pushes = st.relay.pushes();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toEqual({
      platform: "ios",
      environment: "production",
      token: IOS_TOKEN,
      collapse_id: collapseId(id as string),
      expires_at: Math.floor((created + RELAY_EXPIRY_MS) / 1000),
      alert: {
        title: siteName,
        body: notificationLine("en", "wo_assigned", row.fields.params as never),
      },
      data: {
        id,
        kind: "wo_assigned",
        link: recordPath("work_order", wo),
        instance_id: st.s.instanceId,
      },
    });
    expect((pushes[0] as { alert: { body: string } }).alert.body).toContain("Pump leaking");
    const call = st.relay.calls.find((c) => c.path === "/v1/push");
    expect(call).toMatchObject({ method: "POST", key: RELAY_KEY });
    // nothing further is ever sent for it
    await st.timers.advance(5 * RELAY_ACK_WAIT_MS);
    expect(st.relay.pushes()).toHaveLength(1);
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
  });

  it("the words are in the person's language, else English", async () => {
    const { st } = await readyTom();
    const done = await st.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: st.tom.person_id,
        kind: "update",
        payload: { locale: "es", updated_at: st.s.clock.now() },
      },
    ]);
    expect(done.rejected).toEqual([]);
    const row = await note(st.s, st.tom.person_id, { title: "Banda" });
    const body = st.relay.pushes()[0] as { alert: { body: string } };
    expect(body.alert.body).toBe(notificationLine("es", "wo_assigned", row.params));
    expect(body.alert.body).not.toBe(notificationLine("en", "wo_assigned", row.params));
  });

  it("an Android registration sends no environment, its own platform", async () => {
    const st = await stand();
    await setRelay(st);
    expect(
      (
        await send(st.tom, "/api/session/push-device", "POST", {
          platform: "android",
          token: ANDROID_TOKEN,
        })
      ).status,
    ).toBe(204);
    await note(st.s, st.tom.person_id);
    const body = st.relay.pushes()[0] ?? {};
    expect(body).toMatchObject({ platform: "android", token: ANDROID_TOKEN });
    expect(body).not.toHaveProperty("environment");
  });

  it("a half-open socket: the stream is open and nothing acknowledges — the push goes at 10 s, not before", async () => {
    const { st, stream } = await readyTom({ stream: true });
    const row = await note(st.s, st.tom.person_id);
    expect(stream?.frames).toEqual([row.id]);
    await st.timers.advance(RELAY_ACK_WAIT_MS - 1);
    expect(st.relay.pushes()).toEqual([]);
    await st.timers.advance(1);
    expect(st.relay.pushes()).toHaveLength(1);
    expect(st.relay.pushes()[0]).toMatchObject({ data: { id: row.id } });
    // and only once
    await st.timers.advance(60_000);
    expect(st.relay.pushes()).toHaveLength(1);
  });

  it("an ack within 10 s skips it; so does the keepalive ack that lands after the stream closed", async () => {
    const { st, stream } = await readyTom({ stream: true });
    const first = await note(st.s, st.tom.person_id);
    await st.timers.advance(2000);
    expect((await ack(st.tom, [first.id])).status).toBe(204);

    // the second: the app went to the background, the stream closed, then the ack arrived
    const second = await note(st.s, st.tom.person_id);
    stream?.close();
    expect(st.s.runtime.notifyStreams.isConnected(st.tom.person_id, st.tom.node.node_id)).toBe(
      false,
    );
    expect(st.s.runtime.notifyStreams.acked(st.tom.person_id, st.tom.node.node_id, second.id)).toBe(
      false,
    );
    expect((await ack(st.tom, [second.id])).status).toBe(204);
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
    await st.timers.advance(RELAY_ACK_WAIT_MS * 2);
    expect(st.relay.pushes()).toEqual([]);
  });

  it("an ack after the send changes nothing; an ack of another person's id or of an unknown id is ignored", async () => {
    const { st } = await readyTom();
    const row = await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toHaveLength(1);
    expect((await ack(st.tom, [row.id])).status).toBe(204);
    await st.timers.advance(60_000);
    expect(st.relay.pushes()).toHaveLength(1);

    // Ann cannot cancel Tom's job: her ack of his id is not recorded
    const { st: st2, stream } = await readyTom({ stream: true });
    const mine = await note(st2.s, st2.tom.person_id);
    expect((await ack(st2.ann, [mine.id, "nope"])).status).toBe(204);
    expect(st2.s.runtime.pushRelay.pending()).toBe(1);
    await st2.timers.advance(RELAY_ACK_WAIT_MS);
    expect(st2.relay.pushes()).toHaveLength(1);
    expect(stream?.frames).toEqual([mine.id]);
  });

  it("two phones of one person, one acknowledging and one away: one push, to the away one", async () => {
    const { st } = await readyTom({ stream: true });
    const phone2 = await secondPhone(st, st.tom);
    await register(phone2, IOS_TOKEN_2);
    expect(st.s.runtime.pushRelay.view().devices).toBe(2);
    const row = await note(st.s, st.tom.person_id);
    // phone 2 has no stream: pushed at once; phone 1's job waits
    expect(st.relay.pushes().map((p) => p.token)).toEqual([IOS_TOKEN_2]);
    expect((await ack(st.tom, [row.id])).status).toBe(204);
    await st.timers.advance(RELAY_ACK_WAIT_MS * 2);
    expect(st.relay.pushes().map((p) => p.token)).toEqual([IOS_TOKEN_2]);
  });

  it("the same id handed over twice makes one job", async () => {
    const { st } = await readyTom();
    const row = await note(st.s, st.tom.person_id);
    // a second hand-off of the same id (the notifier never makes one; the relay still makes one job)
    st.s.runtime.pushRelay.onCreated(row);
    await st.s.runtime.pushRelay.idle();
    await st.timers.advance(RELAY_ACK_WAIT_MS);
    expect(st.relay.pushes()).toHaveLength(1);
  });

  it("a notice of someone with no registered phone makes none; a registration belongs to its person only", async () => {
    const { st } = await readyTom();
    await note(st.s, st.ann.person_id);
    await note(st.s, st.manager.person_id);
    expect(st.relay.pushes()).toEqual([]);
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
  });

  it("read before the 10 s are up: no push; a row deleted by retention: none either", async () => {
    const { st } = await readyTom({ stream: true });
    const read = await note(st.s, st.tom.person_id);
    const gone = await note(st.s, st.tom.person_id);
    await markRead(st, st.tom, read.id);
    const removed = await st.s.runtime.instanceOps([
      {
        entity: "notification",
        entity_id: gone.id,
        kind: "delete",
        payload: { deleted_at: st.s.clock.now() },
      },
    ]);
    expect(removed.rejected).toEqual([]);
    await st.timers.advance(RELAY_ACK_WAIT_MS + 1);
    expect(st.relay.pushes()).toEqual([]);
  });

  it("a notification already read when it is handed over is not pushed", async () => {
    const { st } = await readyTom();
    await note(st.s, st.tom.person_id, { read: true });
    expect(st.relay.pushes()).toEqual([]);
  });

  async function waits(): Promise<Stand> {
    const { st } = await readyTom({ stream: true });
    return st;
  }

  it("sign-out, Forget device and Revoke device stop it: the registration no longer holds", async () => {
    for (const kill of [
      async (st: Stand) => {
        expect((await st.tom.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
      },
      async (st: Stand) => {
        const res = await st.admin.fetch(`/api/admin/nodes/${st.tom.node.node_id}/forget`, {
          method: "POST",
        });
        expect(res.status).toBe(200);
      },
      async (st: Stand) => {
        const res = await st.admin.fetch(`/api/admin/nodes/${st.tom.node.node_id}/revoke`, {
          method: "POST",
        });
        expect(res.status).toBe(200);
      },
      async (st: Stand) => {
        const mine = st.s.runtime.listSessions(st.tom.person_id);
        const res = await st.admin.fetch(`/api/admin/sessions/${mine[0]?.id}`, {
          method: "DELETE",
        });
        expect(res.status).toBe(204);
      },
    ]) {
      const st = await waits();
      await note(st.s, st.tom.person_id);
      await kill(st);
      await st.timers.advance(RELAY_ACK_WAIT_MS + 1);
      expect(st.relay.pushes()).toEqual([]);
      // nothing at once either, for a notification written after it
      await note(st.s, st.tom.person_id);
      expect(st.relay.pushes()).toEqual([]);
    }
  });

  it("removing the person and losing the last membership stop it", async () => {
    const st = await waits();
    await note(st.s, st.tom.person_id);
    const row = [...st.s.runtime.authority.store.scan("membership")].find(
      (m) =>
        m.cls === "editable" && m.fields.person_id === st.tom.person_id && !m.fields.deleted_at,
    );
    st.s.clock.advance(1000);
    await st.admin.node.localWrite({
      entity: "membership",
      entity_id: row?.entity_id as string,
      kind: "delete",
      payload: {},
    });
    expect((await st.admin.sync()).push?.rejected).toEqual([]);
    await st.timers.advance(RELAY_ACK_WAIT_MS + 1);
    expect(st.relay.pushes()).toEqual([]);

    // the person removed with their memberships: also silent
    const st2 = await stand();
    await setRelay(st2);
    const rob = await st2.join("Rob Removed", "technician");
    await register(rob);
    openStream(st2.s, rob);
    await note(st2.s, rob.person_id);
    st2.s.clock.advance(1000);
    for (const m of st2.s.runtime.authority.store.scan("membership")) {
      if (m.cls === "editable" && m.fields.person_id === rob.person_id && !m.fields.deleted_at) {
        await st2.admin.node.localWrite({
          entity: "membership",
          entity_id: m.entity_id,
          kind: "delete",
          payload: {},
        });
      }
    }
    await st2.admin.node.localWrite({
      entity: "person",
      entity_id: rob.person_id,
      kind: "delete",
      payload: {},
    });
    expect((await st2.admin.sync()).push?.rejected ?? []).toEqual([]);
    await st2.timers.advance(RELAY_ACK_WAIT_MS + 1);
    expect(st2.relay.pushes()).toEqual([]);
  });

  it("the relay removed while a job waits: no push, the job dropped at once, the registration kept", async () => {
    const st = await waits();
    await note(st.s, st.tom.person_id);
    expect(st.s.runtime.pushRelay.pending()).toBe(1);
    expect((await send(st.admin, "/api/admin/push-relay", "DELETE")).status).toBe(204);
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
    await st.timers.advance(RELAY_ACK_WAIT_MS + 1);
    expect(st.relay.pushes()).toEqual([]);
    expect(pushRowOf(st.s, st.tom)).toMatchObject({ token: IOS_TOKEN });
  });

  it("no relay set: no job; a relay set later pushes nothing old, only what is written after", async () => {
    const st = await stand();
    await register(st.tom);
    await note(st.s, st.tom.person_id);
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
    await setRelay(st);
    await st.timers.advance(RELAY_ACK_WAIT_MS * 3);
    expect(st.relay.pushes()).toEqual([]);
    const fresh = await note(st.s, st.tom.person_id);
    expect(st.relay.pushes().map((p) => (p.data as { id: string }).id)).toEqual([fresh.id]);
  });

  it("the notifier's own hand-off reaches the relay; a muted notifier (a bulk import of history) does not", async () => {
    const { st } = await readyTom();
    st.s.runtime.notifier.mute(true);
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toEqual([]);
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
    st.s.runtime.notifier.mute(false);
    await assign(st, st.tom);
    expect(st.relay.pushes()).toHaveLength(1);
  });

  it("a restore's swap and a restart drop the jobs; the setting and the registrations are read back", async () => {
    const { st } = await readyTom({ stream: true });
    await note(st.s, st.tom.person_id);
    expect(st.s.runtime.pushRelay.pending()).toBe(1);
    // what the restore calls after the swap
    st.s.runtime.pushRelay.start();
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
    expect(st.s.runtime.pushRelay.view()).toMatchObject({ state: "ok", key_id: KEY_ID });
    await st.timers.advance(RELAY_ACK_WAIT_MS + 1);
    expect(st.relay.pushes()).toEqual([]);

    // a restart: the relay is read from `server_secret`, the registration from its table
    await note(st.s, st.tom.person_id);
    const again = await st.s.reopen();
    servers.push(again);
    expect(again.runtime.pushRelay.pending()).toBe(0);
    expect(again.runtime.pushRelay.view()).toMatchObject({
      state: "ok",
      url: RELAY_URL,
      devices: 1,
    });
  });
});

// ----- the client -----

describe("the relay client (contracts §179.4)", () => {
  it("ok: last_ok_at, no failures, nothing more", async () => {
    const { st } = await readyTom();
    st.s.runtime.db.run("UPDATE push_device SET failures = 2, last_error = 'old'");
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toHaveLength(1);
    expect(pushRowOf(st.s, st.tom)).toMatchObject({
      last_ok_at: st.s.clock.now(),
      failures: 0,
      last_error: null,
    });
    expect(st.s.runtime.pushRelay.view().last_ok_at).toBe(st.s.clock.now());
  });

  it("token_invalid unregisters the phone and is not retried", async () => {
    const { st } = await readyTom();
    st.relay.replies.push({ status: 200, body: { result: "token_invalid" } });
    await note(st.s, st.tom.person_id);
    expect(pushRowOf(st.s, st.tom)).toBeUndefined();
    await st.timers.advance(120_000);
    expect(st.relay.pushes()).toHaveLength(1);
    expect(st.s.runtime.pushRelay.view().devices).toBe(0);
    // the next notification makes no job: no registered phone
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toHaveLength(1);
  });

  it("a token that moved on while the push was in flight is not deleted by the old token's answer", async () => {
    const { st } = await readyTom();
    st.relay.replies.push("hold");
    await note(st.s, st.tom.person_id, { wait: false });
    expect(st.relay.pushes()).toHaveLength(1);
    await register(st.tom, IOS_TOKEN_2);
    st.relay.release({ status: 200, body: { result: "token_invalid" } });
    await st.s.runtime.pushRelay.idle();
    // the old token was the dead one: the row holds the new token and stays
    expect(pushRowOf(st.s, st.tom)).toMatchObject({ token: IOS_TOKEN_2 });
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
  });

  it("retry, 429, 5xx, a lost connection and a timeout back off 2, 4, 8, 16 s (a Retry-After wins when larger); five attempts, then failures + 1", async () => {
    const { st } = await readyTom();
    const { timers, relay } = st;
    relay.replies.push(
      { status: 200, body: { result: "retry" } },
      { status: 429, headers: { "retry-after": "30" } },
      { status: 503 },
      "network",
      "hang",
    );
    await note(st.s, st.tom.person_id);
    expect(relay.pushes()).toHaveLength(1);
    expect(timers.delays()).toEqual([2000]);
    await timers.advance(1999);
    expect(relay.pushes()).toHaveLength(1);
    await timers.advance(1);
    expect(relay.pushes()).toHaveLength(2);
    expect(timers.delays()).toEqual([30_000]);
    await timers.advance(30_000);
    expect(relay.pushes()).toHaveLength(3);
    expect(timers.delays()).toEqual([8000]);
    await timers.advance(8000);
    expect(relay.pushes()).toHaveLength(4);
    expect(timers.delays()).toEqual([16_000]);
    await timers.advance(16_000);
    // the fifth attempt hangs: the client gives up on it after 10 s
    expect(relay.pushes()).toHaveLength(5);
    expect(timers.delays()).toEqual([10_000]);
    expect(pushRowOf(st.s, st.tom)).toMatchObject({ failures: 0 });
    await timers.advance(10_000);
    expect(pushRowOf(st.s, st.tom)).toMatchObject({ failures: 1, last_error: "unreachable" });
    expect(timers.delays()).toEqual([]);
    expect(st.s.runtime.pushRelay.pending()).toBe(0);
    await timers.advance(600_000);
    expect(relay.pushes()).toHaveLength(5);
  });

  it("retry_after_s of the answer is honoured when larger than the back-off, and capped at 5 minutes", async () => {
    const { st } = await readyTom();
    st.relay.replies.push(
      { status: 200, body: { result: "retry", retry_after_s: 20 } },
      { status: 503, headers: { "retry-after": "100000" } },
    );
    await note(st.s, st.tom.person_id);
    expect(st.timers.delays()).toEqual([20_000]);
    await st.timers.advance(20_000);
    expect(st.timers.delays()).toEqual([300_000]);
    await st.timers.advance(300_000);
    expect(st.relay.pushes()).toHaveLength(3);
    expect(pushRowOf(st.s, st.tom)).toMatchObject({ failures: 0 });
  });

  it("a retry asks again before it sends: an ack, a read row or a sign-out between the attempts ends it", async () => {
    const { st } = await readyTom();
    st.relay.replies.push({ status: 503 }, { status: 503 }, { status: 503 });
    const a = await note(st.s, st.tom.person_id);
    expect(st.timers.delays()).toEqual([2000]);
    expect((await ack(st.tom, [a.id])).status).toBe(204);
    expect(st.timers.delays()).toEqual([]);
    expect(st.relay.pushes()).toHaveLength(1);

    const b = await note(st.s, st.tom.person_id);
    await markRead(st, st.tom, b.id);
    await st.timers.advance(5000);
    expect(st.relay.pushes()).toHaveLength(2);

    await note(st.s, st.tom.person_id);
    expect((await st.tom.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
    await st.timers.advance(5000);
    expect(st.relay.pushes()).toHaveLength(3);
  });

  it("401 sets relay_key_rejected and nothing is sent until the key is set again", async () => {
    const { st } = await readyTom();
    st.relay.replies.push({ status: 401, body: { error: "unauthorized" } });
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toHaveLength(1);
    const view = (await (await st.admin.fetch("/api/admin/push-relay")).json()) as Record<
      string,
      unknown
    >;
    expect(view).toMatchObject({ state: "error", error: "relay_key_rejected", key_id: KEY_ID });
    const mine = (await (await st.tom.fetch("/api/session/notifications")).json()) as {
      push: unknown;
    };
    expect(mine.push).toMatchObject({ relay: "error" });
    // no retry of that one, and nothing for the next
    await st.timers.advance(120_000);
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toHaveLength(1);
    // the next POST clears it
    await setRelay(st);
    expect(st.s.runtime.pushRelay.view()).toMatchObject({ state: "ok", error: null });
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toHaveLength(2);
  });

  it("400 (and any other 4xx) is dropped for good, counted as a failure", async () => {
    const { st } = await readyTom();
    st.relay.replies.push({ status: 400, body: { error: "invalid" } });
    await note(st.s, st.tom.person_id);
    await st.timers.advance(120_000);
    expect(st.relay.pushes()).toHaveLength(1);
    expect(pushRowOf(st.s, st.tom)).toMatchObject({ failures: 1, last_error: "http_400" });
    expect(st.s.runtime.pushRelay.view()).toMatchObject({ state: "ok" });
  });

  it("an answer that is not the relay's (200 without a result) is a retry", async () => {
    const { st } = await readyTom();
    st.relay.replies.push({ status: 200, body: { hello: 1 } });
    await note(st.s, st.tom.person_id);
    expect(st.timers.delays()).toEqual([2000]);
    await st.timers.advance(2000);
    expect(st.relay.pushes()).toHaveLength(2);
    expect(pushRowOf(st.s, st.tom)).toMatchObject({ failures: 0 });
  });

  it("at most 4 requests are in flight; the rest wait for a free place", async () => {
    const { st } = await readyTom();
    for (let i = 0; i < 6; i += 1) st.relay.replies.push("hang");
    for (let i = 0; i < 6; i += 1) await note(st.s, st.tom.person_id, { wait: false });
    expect(st.relay.pushes()).toHaveLength(4);
    expect(st.relay.active()).toBe(4);
    await st.timers.advance(10_000);
    expect(st.relay.mostActive()).toBe(4);
    // the four timed out; the two that waited went next
    expect(st.relay.pushes().length).toBeGreaterThanOrEqual(6);
  });

  it("the key is the bearer and never leaves the Authorization header; no token, title, text or key in a log line", async () => {
    const { st } = await readyTom();
    st.relay.replies.push({ status: 503 }, { status: 400 });
    await note(st.s, st.tom.person_id, { title: "Secret pump words" });
    await st.timers.advance(10_000);
    expect(st.relay.calls.filter((c) => c.key !== RELAY_KEY && c.key !== null)).toEqual([]);
    expect(st.relay.calls.every((c) => c.key === RELAY_KEY)).toBe(true);
    const log = st.s.logs.join("\n");
    expect(log).toContain("push relay:");
    for (const secret of [IOS_TOKEN, RELAY_KEY, "Secret pump words", "Belt", "A".repeat(43)]) {
      expect(log).not.toContain(secret);
    }
    expect(JSON.stringify(st.s.runtime.listAudit(1000))).not.toContain(IOS_TOKEN);
  });
});

// ----- registration -----

describe("POST | DELETE /api/session/push-device (contracts §179.2)", () => {
  const PATH = "/api/session/push-device";

  it("registers this device: one row per node, with the registering session; 204, no-store, the token never returned", async () => {
    const st = await stand();
    const res = await send(st.tom, PATH, "POST", { platform: "ios", token: IOS_TOKEN });
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("");
    const sessions = st.s.runtime.listSessions(st.tom.person_id);
    expect(pushRowOf(st.s, st.tom)).toEqual({
      device_node_id: st.tom.node.node_id,
      person_id: st.tom.person_id,
      session_id: sessions[0]?.id,
      platform: "ios",
      environment: "production",
      token: IOS_TOKEN,
      registered_at: st.s.clock.now(),
      last_ok_at: null,
      failures: 0,
      last_error: null,
    });
    // Ann's phone is another node: another row
    await register(st.ann, IOS_TOKEN_2, { environment: "sandbox" });
    expect(pushRowOf(st.s, st.ann)).toMatchObject({ environment: "sandbox", token: IOS_TOKEN_2 });
    expect(st.s.runtime.db.all("SELECT * FROM push_device")).toHaveLength(2);
  });

  it("registering again: the same token and session is a no-op; a new token replaces the row and forgets the old answers", async () => {
    const st = await stand();
    await register(st.tom);
    const first = pushRowOf(st.s, st.tom);
    st.s.clock.advance(60_000);
    st.s.runtime.db.run("UPDATE push_device SET last_ok_at = 5, failures = 3, last_error = 'x'");
    await register(st.tom);
    // untouched: not even the counters
    expect(pushRowOf(st.s, st.tom)).toMatchObject({
      registered_at: first?.registered_at,
      last_ok_at: 5,
      failures: 3,
      last_error: "x",
    });
    await register(st.tom, IOS_TOKEN_2);
    expect(pushRowOf(st.s, st.tom)).toMatchObject({
      token: IOS_TOKEN_2,
      registered_at: st.s.clock.now(),
      last_ok_at: null,
      failures: 0,
      last_error: null,
    });
    expect(st.s.runtime.db.all("SELECT * FROM push_device")).toHaveLength(1);
    // the environment changing is a change too
    await register(st.tom, IOS_TOKEN_2, { environment: "sandbox" });
    expect(pushRowOf(st.s, st.tom)).toMatchObject({ environment: "sandbox" });
  });

  it("a token belongs to one person: Bob registering Ann's token takes it from her row", async () => {
    const st = await stand();
    await register(st.ann, IOS_TOKEN);
    await register(st.tom, IOS_TOKEN);
    expect(pushRowOf(st.s, st.ann)).toBeUndefined();
    expect(pushRowOf(st.s, st.tom)).toMatchObject({
      token: IOS_TOKEN,
      person_id: st.tom.person_id,
    });
    expect(st.s.runtime.db.all("SELECT * FROM push_device")).toHaveLength(1);
    // Ann's phone gets nothing now, Tom's does
    await setRelay(st);
    await note(st.s, st.ann.person_id);
    expect(st.relay.pushes()).toEqual([]);
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toHaveLength(1);
  });

  it("is refused without a valid body: platform, token and environment (400 invalid), and no row is made", async () => {
    const st = await stand();
    const bad: unknown[] = [
      {},
      { platform: "web", token: IOS_TOKEN },
      { platform: "ios", token: "nothex" },
      { platform: "ios", token: IOS_TOKEN, environment: "dev" },
      { platform: "android", token: "short" },
      { platform: "android", token: ANDROID_TOKEN, environment: "production" },
      [],
      "x",
    ];
    for (const body of bad) {
      const res = await send(st.tom, PATH, "POST", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    const garbage = await st.tom.fetch(PATH, { method: "POST", body: "{nope" });
    expect(garbage.status).toBe(400);
    expect(st.s.runtime.db.all("SELECT * FROM push_device")).toEqual([]);
  });

  it("needs the app's own session: no bearer and a phone token are 401; a station's PIN session 403; no membership 409", async () => {
    const st = await stand();
    expect((await st.s.app.request(PATH, { method: "POST" })).status).toBe(401);
    expect(
      (
        await st.s.app.request(PATH, {
          method: "POST",
          headers: { Authorization: "Bearer lkup_notatoken0000000000000000000000" },
          body: JSON.stringify({ platform: "ios", token: IOS_TOKEN }),
        })
      ).status,
    ).toBe(401);
    // a real phone token (scope notify) is not a session
    const minted = await send(st.tom, "/api/session/notifications/phone-token", "POST");
    const { token } = (await minted.json()) as { token: string };
    const withToken = await st.s.app.request(PATH, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "ios", token: IOS_TOKEN }),
    });
    expect(withToken.status).toBe(401);
    expect(
      (
        await st.s.app.request(PATH, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(401);

    const row = [...st.s.runtime.authority.store.scan("membership")].find(
      (m) =>
        m.cls === "editable" && m.fields.person_id === st.ann.person_id && !m.fields.deleted_at,
    );
    st.s.clock.advance(1000);
    await st.admin.node.localWrite({
      entity: "membership",
      entity_id: row?.entity_id as string,
      kind: "delete",
      payload: {},
    });
    expect((await st.admin.sync()).push?.rejected).toEqual([]);
    const none = await send(st.ann, PATH, "POST", { platform: "ios", token: IOS_TOKEN });
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: "person_not_eligible" });
    expect(st.s.runtime.db.all("SELECT * FROM push_device")).toEqual([]);

    const w = await stationWorld();
    const signedIn = await pinSignIn(w, w.ann, "1234");
    expect(signedIn.status).toBe(200);
    const asStation = await w.s.app.request(PATH, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${signedIn.body.token as string}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ platform: "ios", token: IOS_TOKEN }),
    });
    expect(asStation.status).toBe(403);
    expect(await asStation.json()).toEqual({ error: "forbidden" });
    expect(w.s.runtime.db.all("SELECT * FROM push_device")).toEqual([]);
  });

  it("10 registrations per person in 10 minutes; the 11th is 429 rate_limited with Retry-After, another person has their own, and later it passes", async () => {
    const st = await stand();
    for (let i = 0; i < PUSH_REGISTRATIONS; i += 1) await register(st.tom);
    const eleventh = await send(st.tom, PATH, "POST", { platform: "ios", token: IOS_TOKEN });
    expect(eleventh.status).toBe(429);
    expect(Number(eleventh.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await eleventh.json()).toEqual({ error: "rate_limited" });
    await register(st.ann);
    st.s.clock.advance(10 * 60_000 + 1000);
    await register(st.tom);
  });

  it("DELETE removes this device's row — twice is 204 — and leaves other phones' rows", async () => {
    const st = await stand();
    await register(st.tom);
    await register(st.ann, IOS_TOKEN_2);
    const first = await send(st.tom, PATH, "DELETE");
    expect(first.status).toBe(204);
    expect(pushRowOf(st.s, st.tom)).toBeUndefined();
    expect(pushRowOf(st.s, st.ann)).toBeDefined();
    expect((await send(st.tom, PATH, "DELETE")).status).toBe(204);
    expect((await st.s.app.request(PATH, { method: "DELETE" })).status).toBe(401);
  });

  it("sign-out ends it with no hook: after the session is gone nothing is pushed", async () => {
    const st = await stand();
    await setRelay(st);
    await register(st.tom);
    const mine = async () =>
      ((await (await st.tom.fetch("/api/session/notifications")).json()) as { push: unknown }).push;
    expect(await mine()).toEqual({
      relay: "on",
      device: {
        platform: "ios",
        registered_at: st.s.clock.now(),
        last_ok_at: null,
        failures: 0,
      },
    });
    expect((await st.tom.fetch("/api/session", { method: "DELETE" })).status).toBe(204);
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toEqual([]);
  });

  it("`push` in GET /api/session/notifications: off with no relay, no device for a phone that did not register, this node only", async () => {
    const st = await stand();
    const read = async (c: TestClient) =>
      ((await (await c.fetch("/api/session/notifications")).json()) as { push: unknown }).push;
    expect(await read(st.tom)).toEqual({ relay: "off", device: null });
    await setRelay(st);
    await register(st.tom);
    expect(await read(st.ann)).toEqual({ relay: "on", device: null });
    expect(await read(st.tom)).toMatchObject({ relay: "on", device: { platform: "ios" } });
    // the token itself is nowhere in it
    expect(JSON.stringify(await read(st.tom))).not.toContain(IOS_TOKEN);
    // the prefs route answers with the same field
    const prefs = await send(st.tom, "/api/session/notifications/prefs", "PUT", {
      prefs: { wo_comment: true },
    });
    expect(((await prefs.json()) as { push: { relay: string } }).push.relay).toBe("on");
  });
});

// ----- the relay setting -----

describe("GET | POST | DELETE /api/admin/push-relay (contracts §179.3)", () => {
  const PATH = "/api/admin/push-relay";

  it("starts off; POST checks the key against the relay, keeps both rows, audits the host and the key id — never the key", async () => {
    const st = await stand();
    const off = await st.admin.fetch(PATH);
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({
      state: "off",
      url: null,
      key_id: null,
      error: null,
      last_ok_at: null,
      devices: 0,
    });
    await register(st.tom);

    const set = await send(st.admin, PATH, "POST", { url: `${RELAY_URL}/`, key: RELAY_KEY });
    expect(set.status).toBe(200);
    const view = await set.json();
    expect(view).toEqual({
      state: "ok",
      url: RELAY_URL,
      key_id: KEY_ID,
      error: null,
      last_ok_at: st.s.clock.now(),
      devices: 1,
    });
    expect(JSON.stringify(view)).not.toContain(RELAY_KEY);
    expect(st.relay.calls.map((c) => [c.method, c.path, c.key])).toEqual([
      ["GET", "/v1/check", RELAY_KEY],
    ]);
    // both are rows of server_secret; a GET shows the same view
    expect(
      st.s.runtime.db.all(
        "SELECT name, value FROM server_secret WHERE name LIKE 'push_relay.%' ORDER BY name",
      ),
    ).toEqual([
      { name: "push_relay.key", value: RELAY_KEY },
      { name: "push_relay.url", value: RELAY_URL },
    ]);
    const again = await (await st.admin.fetch(PATH)).json();
    expect(again).toEqual(view);
    expect(JSON.stringify(again)).not.toContain(RELAY_KEY);
    // the audit row names the host and the key id; the key is nowhere in the log
    expect(auditOf(st.s, "push_relay_set")).toEqual([
      { host: "relay.example.test", key_id: KEY_ID },
    ]);
    expect(JSON.stringify(st.s.runtime.listAudit(1000))).not.toContain(RELAY_KEY);
    expect(st.s.logs.join("\n")).not.toContain(RELAY_KEY);
    // org.settings (synced to every phone) holds nothing of it
    const org = [...st.s.runtime.authority.store.scan("org")][0];
    expect(JSON.stringify(org)).not.toContain("push_relay");
    expect(JSON.stringify(org)).not.toContain(RELAY_KEY);
  });

  it("a key the relay refuses is 400 relay_key_rejected and nothing is kept; an unreachable relay is 502 relay_unreachable", async () => {
    const st = await stand();
    const refused = await send(st.admin, PATH, "POST", { url: RELAY_URL, key: OTHER_KEY });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "relay_key_rejected" });
    st.relay.setDown(true);
    const down = await send(st.admin, PATH, "POST", { url: RELAY_URL, key: RELAY_KEY });
    expect(down.status).toBe(502);
    expect(await down.json()).toEqual({ error: "relay_unreachable" });
    st.relay.setDown(false);
    expect(
      st.s.runtime.db.all("SELECT * FROM server_secret WHERE name LIKE 'push_relay.%'"),
    ).toEqual([]);
    expect(st.s.runtime.pushRelay.isOn()).toBe(false);
    expect(auditOf(st.s, "push_relay_set")).toEqual([]);
    // a relay answering something else (a 500, a 404) is unreachable too
    st.relay.accepted.add(OTHER_KEY);
    const broken = await send(st.admin, PATH, "POST", {
      url: `${RELAY_URL}/other`,
      key: OTHER_KEY,
    });
    expect(broken.status).toBe(502);
  });

  it("a bad address or key is 400 invalid, before the relay is asked: http:// only to a loopback host", async () => {
    const st = await stand();
    const bodies: unknown[] = [
      {},
      { url: "http://relay.example.com", key: RELAY_KEY },
      { url: "http://192.168.1.5", key: RELAY_KEY },
      { url: "ftp://relay.example.com", key: RELAY_KEY },
      { url: "https://user:pw@relay.example.com", key: RELAY_KEY },
      { url: RELAY_URL, key: "lkrelay_short" },
      { url: RELAY_URL, key: `lkrelay_ABCDEFGHIJKLMNOP.${"A".repeat(43)}` },
      { url: RELAY_URL },
      { key: RELAY_KEY },
    ];
    for (const body of bodies) {
      const res = await send(st.admin, PATH, "POST", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    expect(st.relay.calls).toEqual([]);
    // loopback over http is allowed (the smoke's fake relay)
    const loop = await send(st.admin, PATH, "POST", {
      url: "http://127.0.0.1:9911",
      key: RELAY_KEY,
    });
    expect(loop.status).toBe(200);
    expect(((await loop.json()) as { url: string }).url).toBe("http://127.0.0.1:9911");
  });

  it("admins only: a manager and a technician are 403, nobody 401", async () => {
    const st = await stand();
    for (const who of [st.manager, st.tom]) {
      for (const [method, body] of [
        ["GET", undefined],
        ["POST", { url: RELAY_URL, key: RELAY_KEY }],
        ["DELETE", undefined],
      ] as const) {
        const res = await send(who, PATH, method, body);
        expect(res.status, `${who.role} ${method}`).toBe(403);
      }
    }
    for (const method of ["GET", "POST", "DELETE"]) {
      expect((await st.s.app.request(PATH, { method })).status).toBe(401);
    }
    expect(st.relay.calls).toEqual([]);
    expect(st.s.runtime.pushRelay.isOn()).toBe(false);
  });

  it("POST …/test (the card's «Test», 7c): nothing set is 409 relay_off and asks no one; a working relay answers its platforms — /health with no key, the check with it — and the key is nowhere in the answer", async () => {
    const st = await stand();
    const none = await send(st.admin, `${PATH}/test`, "POST");
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: "relay_off" });
    expect(st.relay.calls).toEqual([]);

    await setRelay(st);
    st.relay.calls.length = 0;
    st.s.clock.advance(60_000);
    const ok = await send(st.admin, `${PATH}/test`, "POST");
    expect(ok.status).toBe(200);
    const text = await ok.text();
    expect(JSON.parse(text)).toEqual({ ok: true, platforms: ["ios", "android"] });
    expect(text).not.toContain(RELAY_KEY);
    expect(st.relay.calls.map((c) => [c.method, c.path, c.key])).toEqual([
      ["GET", "/health", null],
      ["GET", "/v1/check", RELAY_KEY],
    ]);
    // the test is a read: nothing is kept, no audit row, and the view is the working one
    expect(st.s.runtime.pushRelay.view()).toMatchObject({
      state: "ok",
      key_id: KEY_ID,
      last_ok_at: st.s.clock.now(),
    });
    expect(auditOf(st.s, "push_relay_set")).toHaveLength(1);
    expect(st.s.logs.join("\n")).not.toContain(RELAY_KEY);
  });

  it("POST …/test: a key the relay no longer accepts is 400 relay_key_rejected and the card shows the error, until the relay accepts it again; a relay that does not answer is 502 and changes nothing", async () => {
    const st = await stand();
    await setRelay(st);
    st.relay.accepted.delete(RELAY_KEY);
    const rejected = await send(st.admin, `${PATH}/test`, "POST");
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "relay_key_rejected" });
    expect(st.s.runtime.pushRelay.view()).toMatchObject({
      state: "error",
      error: "relay_key_rejected",
    });

    // accepted again (the relay un-revoked it): the test passes and the sends are back
    st.relay.accepted.add(RELAY_KEY);
    expect((await send(st.admin, `${PATH}/test`, "POST")).status).toBe(200);
    expect(st.s.runtime.pushRelay.view()).toMatchObject({ state: "ok", error: null });

    const before = st.s.runtime.pushRelay.view();
    st.relay.setDown(true);
    const down = await send(st.admin, `${PATH}/test`, "POST");
    expect(down.status).toBe(502);
    expect(await down.json()).toEqual({ error: "relay_unreachable" });
    st.relay.setDown(false);
    expect(st.s.runtime.pushRelay.view()).toEqual(before);
  });

  it("POST …/test is the administrator's: a manager and a technician are 403, nobody 401, and the relay is not asked", async () => {
    const st = await stand();
    await setRelay(st);
    st.relay.calls.length = 0;
    for (const who of [st.manager, st.tom]) {
      expect((await send(who, `${PATH}/test`, "POST")).status, who.role).toBe(403);
    }
    expect((await st.s.app.request(`${PATH}/test`, { method: "POST" })).status).toBe(401);
    expect(st.relay.calls).toEqual([]);
  });

  it("DELETE turns it off (204, audited), drops the jobs and keeps the registrations; setting it again uses them", async () => {
    const st = await stand();
    await setRelay(st);
    await register(st.tom);
    expect((await send(st.admin, PATH, "DELETE")).status).toBe(204);
    expect(auditOf(st.s, "push_relay_cleared")).toEqual([null]);
    expect(
      st.s.runtime.db.all("SELECT * FROM server_secret WHERE name LIKE 'push_relay.%'"),
    ).toEqual([]);
    expect(await (await st.admin.fetch(PATH)).json()).toEqual({
      state: "off",
      url: null,
      key_id: null,
      error: null,
      last_ok_at: null,
      devices: 1,
    });
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toEqual([]);
    expect((await send(st.admin, PATH, "DELETE")).status).toBe(204);
    await setRelay(st);
    await note(st.s, st.tom.person_id);
    expect(st.relay.pushes()).toHaveLength(1);
  });

  it("a restart reads the setting back; the keys file carries the two rows (server_secret)", async () => {
    const st = await stand();
    await setRelay(st);
    const again = await st.s.reopen();
    servers.push(again);
    expect(again.runtime.pushRelay.view()).toMatchObject({
      state: "ok",
      url: RELAY_URL,
      key_id: KEY_ID,
    });
    expect(
      serverSecrets(again.runtime.db)
        .map((r) => r.name)
        .filter((n) => n.startsWith("push_relay."))
        .sort(),
    ).toEqual(["push_relay.key", "push_relay.url"]);
  });
});
