// Contracts §179 (part 7b): the plant server's relay client (`PushRelay`, part 7a) against the real
// relay (`apps/cloud`, started as its own process under Bun, as it is deployed) with a fake APNs
// (plain-text HTTP/2) and a fake FCM behind it. The wire format, the key check, the answers and the
// retry all go over a real socket; only Apple and Google are fakes. The relay's fakes are the ones
// its own tests use (`apps/cloud/src/testkit.ts`).

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import type { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type FakeApns,
  type FakeFcm,
  fakeApns,
  fakeFcm,
  testKeys,
} from "../../../cloud/src/testkit.ts";
import { notificationLine, recordPath } from "./notify-texts.ts";
import { collapseId, RELAY_EXPIRY_MS } from "./push-relay.ts";
import {
  ANDROID_TOKEN,
  assign,
  IOS_TOKEN,
  note,
  pushRowOf,
  register,
  type Stand,
  send,
  servers,
  setRelay,
  stand,
} from "./push-relay-testkit.ts";

const CLOUD = resolve(__dirname, "..", "..", "..", "cloud", "src");
const SECRET = "the-relay-master-secret-for-this-test-run";
const KEY_ID = "ABC123DEFG";
const TEAM_ID = "TEAM123456";
const PROJECT = "linekeeper-up";
const EMAIL = "relay@linekeeper-up.iam.gserviceaccount.com";
/** A key id the relay is started with as revoked. */
const REVOKED_KID = "zzzzzzzzzzzzzzzz";

let dir: string;
let apns: FakeApns;
let fcm: FakeFcm;
let relay: ChildProcess;
let output = "";
let relayUrl = "";
let goodKey = "";
let revokedKey = "";
let foreignKey = "";

/** `bun apps/cloud/src/relay-key.ts issue [kid]`, the way the operator mints a key. */
function mint(secret: string, kid?: string): string {
  const run = spawnSync("bun", [join(CLOUD, "relay-key.ts"), "issue", ...(kid ? [kid] : [])], {
    env: { ...process.env, LKUP_RELAY_SECRET: secret },
    encoding: "utf8",
  });
  expect(run.status).toBe(0);
  return run.stdout.trim();
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lkup-relay-"));
  const k = testKeys();
  apns = await fakeApns({
    publicKey: k.apnsPublic,
    keyId: KEY_ID,
    teamId: TEAM_ID,
    topic: "net.linekeeper.up",
  });
  fcm = await fakeFcm({ publicKey: k.fcmPublic, projectId: PROJECT, clientEmail: EMAIL });
  writeFileSync(join(dir, "AuthKey.p8"), k.apnsPem);
  writeFileSync(
    join(dir, "google.json"),
    JSON.stringify({
      project_id: PROJECT,
      client_email: EMAIL,
      private_key: k.fcmPem,
      token_uri: fcm.tokenUri,
    }),
  );
  goodKey = mint(SECRET);
  revokedKey = mint(SECRET, REVOKED_KID);
  foreignKey = mint("another-relays-master-secret-of-32-chars");

  const child = spawn("bun", [join(CLOUD, "index.ts")], {
    env: {
      ...process.env,
      PORT: "0",
      LKUP_RELAY_HOST: "127.0.0.1",
      LKUP_RELAY_SECRET: SECRET,
      LKUP_RELAY_REVOKED: REVOKED_KID,
      LKUP_APNS_KEY: join(dir, "AuthKey.p8"),
      LKUP_APNS_KEY_ID: KEY_ID,
      LKUP_APNS_TEAM_ID: TEAM_ID,
      LKUP_APNS_ORIGIN: apns.url,
      LKUP_FCM_SERVICE_ACCOUNT: join(dir, "google.json"),
      LKUP_FCM_ORIGIN: fcm.origin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  relay = child;
  const listening = new Promise<string>((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error(`relay did not start: ${output}`)), 20_000);
    // The typings of a child process lack `on` here (as in bun-fetch-ca.test.ts): an emitter it is.
    (child as unknown as EventEmitter).on("exit", (code: number | null) =>
      reject(new Error(`relay exited ${code}: ${output}`)),
    );
    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const m = /listening on (127\.0\.0\.1:\d+)/.exec(output);
      if (m?.[1]) {
        clearTimeout(timer);
        resolveUrl(`http://${m[1]}`);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
  });
  relayUrl = await listening;
}, 40_000);

afterAll(async () => {
  relay?.kill("SIGTERM");
  await Promise.all([apns?.close(), fcm?.close()]);
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
  apns.calls.length = 0;
  apns.replies.length = 0;
  fcm.calls.length = 0;
  fcm.replies.length = 0;
});

/** The plant server of the test, with the real `fetch` to the relay (the timers stay manual). */
const plant = (): Promise<Stand> => stand({ relayFetch: (url, init) => fetch(url, init) });

/** A technician's phone is registered with the relay set; the manager's work order notifies them. */
async function away(platform: "ios" | "android") {
  const st = await plant();
  await setRelay(st, goodKey, relayUrl);
  if (platform === "ios") await register(st.tom, IOS_TOKEN, { environment: "sandbox" });
  else await register(st.tom, ANDROID_TOKEN, { platform: "android" });
  return st;
}

describe("the plant server against the real relay (contracts §179, 7b)", () => {
  it("the relay checks the key the administrator enters: its own are kept, a foreign one and a revoked one are refused", async () => {
    const st = await plant();
    const view = await send(st.admin, "/api/admin/push-relay", "POST", {
      url: relayUrl,
      key: goodKey,
    });
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({
      state: "ok",
      url: relayUrl,
      key_id: goodKey.slice(8, 24),
    });
    for (const key of [foreignKey, revokedKey]) {
      const refused = await send(st.admin, "/api/admin/push-relay", "POST", { url: relayUrl, key });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "relay_key_rejected" });
    }
    // The refusals kept nothing: the first key is still the setting.
    const now = await (await send(st.admin, "/api/admin/push-relay", "GET")).json();
    expect(now).toMatchObject({ state: "ok", key_id: goodKey.slice(8, 24) });
  });

  it("an away phone gets one push through the relay to APNs, with the frame's words, the collapse id and the 24 h expiry", async () => {
    const st = await away("ios");
    const wo = await assign(st, st.tom, "Pump leaking");
    const [call, ...more] = apns.calls;
    expect(more).toEqual([]);
    const row = [...st.s.runtime.authority.store.scan("notification")].find(
      (n) => n.cls === "editable" && n.fields.person_id === st.tom.person_id,
    );
    if (row?.cls !== "editable") throw new Error("no notification");
    const created = row.fields.created_at as number;
    const site = st.s.runtime.authority.store.get("site", st.site);
    const siteName = site?.cls === "editable" ? String(site.fields.name) : "";

    expect(call?.path).toBe(`/3/device/${IOS_TOKEN}`);
    expect(call?.headers).toMatchObject({
      "apns-topic": "net.linekeeper.up",
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-collapse-id": collapseId(row.entity_id),
      "apns-expiration": String(Math.floor((created + RELAY_EXPIRY_MS) / 1000)),
    });
    expect(call?.jwt?.valid).toBe(true);
    expect(call?.body).toEqual({
      aps: {
        alert: {
          title: siteName,
          body: notificationLine("en", "wo_assigned", row.fields.params as never),
        },
        sound: "default",
      },
      lkup: {
        id: row.entity_id,
        kind: "wo_assigned",
        link: recordPath("work_order", wo),
        instance_id: st.s.instanceId,
      },
    });
    // The plant knows it went through, and does not send it again.
    const device = pushRowOf(st.s, st.tom);
    expect(device?.last_ok_at).not.toBeNull();
    expect(device?.failures).toBe(0);
    await st.timers.advance(60_000);
    expect(apns.calls).toHaveLength(1);
  });

  it("APNs answering 410 deletes the phone's registration on the plant, and nothing is retried", async () => {
    const st = await away("ios");
    apns.replies.push({ status: 410, reason: "Unregistered" });
    await note(st.s, st.tom.person_id);
    expect(apns.calls).toHaveLength(1);
    expect(pushRowOf(st.s, st.tom)).toBeUndefined();
    await st.timers.advance(120_000);
    expect(apns.calls).toHaveLength(1);
  });

  it("a 503 from APNs comes back as retry; the plant tries again after its back-off and the second goes through", async () => {
    const st = await away("ios");
    apns.replies.push({ status: 503, reason: "ServiceUnavailable" });
    await note(st.s, st.tom.person_id);
    expect(apns.calls).toHaveLength(1);
    expect(pushRowOf(st.s, st.tom)?.last_ok_at).toBeNull();
    await st.timers.advance(2000);
    expect(apns.calls).toHaveLength(2);
    // The same notice twice: the phone shows one (one collapse id).
    expect(apns.calls[1]?.headers["apns-collapse-id"]).toBe(
      apns.calls[0]?.headers["apns-collapse-id"],
    );
    expect(pushRowOf(st.s, st.tom)?.last_ok_at).not.toBeNull();
    expect(pushRowOf(st.s, st.tom)?.failures).toBe(0);
  });

  it("an Android phone's push reaches FCM with the access token, the TTL and the tag", async () => {
    const st = await away("android");
    await note(st.s, st.tom.person_id);
    expect(fcm.tokenCalls).toHaveLength(1);
    expect(fcm.tokenCalls[0]?.jwt?.valid).toBe(true);
    const [call, ...more] = fcm.calls;
    expect(more).toEqual([]);
    const message = call?.body?.message as {
      token: string;
      notification: { title: string; body: string };
      android: {
        priority: string;
        ttl: string;
        collapse_key: string;
        notification: { tag: string };
      };
      data: Record<string, string>;
    };
    expect(message.token).toBe(ANDROID_TOKEN);
    expect(message.android.priority).toBe("HIGH");
    expect(message.android.collapse_key).toBe(message.android.notification.tag);
    expect(message.android.collapse_key).toBe(collapseId(message.data.id as string));
    // About a day, a few seconds of it spent on the test's clock.
    expect(Number.parseInt(message.android.ttl, 10)).toBeGreaterThan(86_300);
    expect(Number.parseInt(message.android.ttl, 10)).toBeLessThanOrEqual(86_400);
    expect(pushRowOf(st.s, st.tom)?.last_ok_at).not.toBeNull();
  });

  it("the relay's own log says kid, platform, result, status and time, and never a token or the words", async () => {
    const st = await away("ios");
    await assign(st, st.tom, "Secret pump words");
    expect(apns.calls).toHaveLength(1);
    expect(output).toMatch(
      new RegExp(`push kid=${goodKey.slice(8, 24)} platform=ios result=ok upstream=200 ms=\\d+`),
    );
    for (const secret of [IOS_TOKEN, ANDROID_TOKEN, "Secret pump words", goodKey, SECRET, "WO-"]) {
      expect(output, secret).not.toContain(secret);
    }
  });
});
