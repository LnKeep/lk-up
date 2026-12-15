import type { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { ApnsClient } from "./apns.ts";
import { ConfigError, DEFAULT_TOPIC, loadConfig } from "./config.ts";
import { FcmClient } from "./fcm.ts";
import {
  createRelay,
  PUSHES_PER_MINUTE,
  REFUSED_KEYS_PER_WINDOW,
  REFUSED_WINDOW_MS,
} from "./relay.ts";
import { issueKey } from "./relay-key.ts";
import type { Platform, PushRequest, PushSender, UpstreamResult } from "./request.ts";
import { type FakeApns, type FakeFcm, fakeApns, fakeFcm, testKeys } from "./testkit.ts";

const SECRET = "relay-master-secret-of-at-least-32-characters";
const KEY = issueKey(SECRET, "abcdefghijklmnop");
const OTHER_KEY = issueKey(SECRET, "qrstuvwxyz234567");
const REVOKED_KEY = issueKey(SECRET, "zzzzzzzzzzzzzzzz");
const IOS_TOKEN = "ab".repeat(32);
const ANDROID_TOKEN = `fcm:${"x".repeat(40)}`;
/** Words no log line may carry. */
const TITLE = "Plant One";
const BODY = "WO-9 assigned to you: Secret belt job";
const LINK = "/work-orders/wo-secret-1";

class Clock {
  constructor(public ms = Date.parse("2026-10-23T12:00:00Z")) {}
  now = () => this.ms;
  advance(ms: number) {
    this.ms += ms;
  }
  seconds = () => Math.floor(this.ms / 1000);
}

class Stub implements PushSender {
  calls: PushRequest[] = [];
  next: Array<UpstreamResult | Error> = [];
  async send(req: PushRequest): Promise<UpstreamResult> {
    this.calls.push(req);
    const n = this.next.shift() ?? { result: "ok", status: 200 };
    if (n instanceof Error) throw n;
    return n;
  }
}

function setup(
  over: { platforms?: Platform[]; limits?: Parameters<typeof createRelay>[0]["limits"] } = {},
) {
  const clock = new Clock();
  const log: string[] = [];
  const ios = new Stub();
  const android = new Stub();
  const platforms = over.platforms ?? ["ios", "android"];
  const app = createRelay({
    secret: SECRET,
    revoked: new Set(["zzzzzzzzzzzzzzzz"]),
    senders: {
      ...(platforms.includes("ios") ? { ios } : {}),
      ...(platforms.includes("android") ? { android } : {}),
    },
    now: clock.now,
    log: (l) => log.push(l),
    ...(over.limits ? { limits: over.limits } : {}),
  });
  return { app, clock, log, ios, android };
}

const body = (clock: Clock, over: Record<string, unknown> = {}) => ({
  platform: "ios",
  environment: "production",
  token: IOS_TOKEN,
  collapse_id: "1234567890",
  expires_at: clock.seconds() + 86_400,
  alert: { title: TITLE, body: BODY },
  data: { id: "n1", kind: "wo_assigned", link: LINK, instance_id: "inst-1" },
  ...over,
});

const post = (
  app: Hono,
  payload: unknown,
  key: string | null = KEY,
  headers: Record<string, string> = {},
) =>
  app.request("/v1/push", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key === null ? {} : { authorization: `Bearer ${key}` }),
      ...headers,
    },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });

const get = (
  app: Hono,
  path: string,
  key: string | null = KEY,
  headers: Record<string, string> = {},
) =>
  app.request(path, {
    headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), ...headers },
  });

describe("GET /health and /v1/check", () => {
  it("answers /health to anyone with the platforms configured, and nothing else", async () => {
    const { app } = setup();
    const res = await get(app, "/health", null);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, platforms: ["ios", "android"] });
    const iosOnly = setup({ platforms: ["ios"] });
    expect(await (await get(iosOnly.app, "/health", null)).json()).toEqual({
      ok: true,
      platforms: ["ios"],
    });
  });

  it("answers /v1/check with the key's kid and the configured platforms", async () => {
    const { app } = setup({ platforms: ["android"] });
    const res = await get(app, "/v1/check");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kid: "abcdefghijklmnop", platforms: ["android"] });
  });

  it("sends no-store and answers an unknown path with 404 JSON", async () => {
    const { app } = setup();
    const res = await get(app, "/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("the key (contracts §179.1 (f))", () => {
  const sig = KEY.split(".")[1] ?? "";
  const refusals: Array<[string, string | null, Record<string, string>?]> = [
    ["no Authorization header", null],
    ["a Basic scheme", "", { authorization: `Basic ${KEY}` }],
    ["an empty bearer", "", { authorization: "Bearer " }],
    ["a key without the prefix", KEY.replace("lkrelay_", "")],
    ["a changed character in the signature", `${KEY.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`],
    ["a changed kid", KEY.replace("abcdefghijklmnop", "abcdefghijklmnoq")],
    [
      "a key signed under another secret",
      issueKey("another-master-secret-of-32-characters!", "abcdefghijklmnop"),
    ],
    ["a revoked kid", REVOKED_KEY],
    ["a phone token", `lkup_${"a".repeat(40)}`],
  ];

  for (const [what, key, headers] of refusals) {
    it(`refuses ${what}: one 401, the same answer for each, and no sender is asked`, async () => {
      const { app, ios } = setup();
      const asks = [
        await post(app, body(new Clock()), key, headers),
        await get(app, "/v1/check", key, headers),
      ];
      for (const res of asks) {
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthorized" });
      }
      expect(ios.calls).toEqual([]);
    });
  }

  it("accepts the bearer scheme in any case", async () => {
    const { app } = setup();
    expect((await get(app, "/v1/check", null, { authorization: `bearer ${KEY}` })).status).toBe(
      200,
    );
  });

  it("answers 429 with Retry-After after 20 refused keys from one address in 10 minutes, and still takes a valid key", async () => {
    const { app, clock } = setup();
    const from = (ip: string) => ({ "cf-connecting-ip": ip });
    for (let i = 0; i < REFUSED_KEYS_PER_WINDOW; i += 1) {
      expect((await get(app, "/v1/check", REVOKED_KEY, from("203.0.113.9"))).status).toBe(401);
      clock.advance(1000);
    }
    const blocked = await get(app, "/v1/check", REVOKED_KEY, from("203.0.113.9"));
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "rate_limited" });
    // The oldest refusal frees its slot 10 minutes after it was made: 20 s ago it was made.
    expect(blocked.headers.get("retry-after")).toBe(
      String(REFUSED_WINDOW_MS / 1000 - REFUSED_KEYS_PER_WINDOW),
    );
    // A plant behind the same address with a good key is not locked out; another address is not touched.
    expect((await get(app, "/v1/check", KEY, from("203.0.113.9"))).status).toBe(200);
    expect((await get(app, "/v1/check", REVOKED_KEY, from("198.51.100.1"))).status).toBe(401);
    // The window slides.
    clock.advance(REFUSED_WINDOW_MS);
    expect((await get(app, "/v1/check", REVOKED_KEY, from("203.0.113.9"))).status).toBe(401);
  });
});

describe("POST /v1/push: limits and refusals (contracts §179.5)", () => {
  it("limits a key to 600 pushes a minute with a Retry-After, per kid, and the window slides", async () => {
    const { app, clock, ios } = setup();
    for (let i = 0; i < PUSHES_PER_MINUTE; i += 1) {
      const res = await post(app, body(clock));
      if (res.status !== 200) throw new Error(`push ${i}: ${res.status}`);
      clock.advance(10);
    }
    expect(ios.calls).toHaveLength(600);
    const refused = await post(app, body(clock));
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "rate_limited" });
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect(ios.calls).toHaveLength(600);
    // Another kid has a window of its own.
    expect((await post(app, body(clock), OTHER_KEY)).status).toBe(200);
    // After the Retry-After the first slot is free again.
    clock.advance(Number(refused.headers.get("retry-after")) * 1000);
    expect((await post(app, body(clock))).status).toBe(200);
  });

  it("answers 413 for a body over 8 KiB, by the declared length without reading it, and by the bytes read", async () => {
    const { app, clock, ios } = setup();
    const declared = await post(app, body(clock), KEY, { "content-length": "99999" });
    expect(declared.status).toBe(413);
    const big = await post(
      app,
      body(clock, {
        data: {
          id: "x",
          pad: "p".repeat(2000),
          pad2: "p".repeat(2000),
          pad3: "p".repeat(2000),
          pad4: "p".repeat(2000),
          pad5: "p".repeat(2000),
        },
      }),
    );
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "too_large" });
    expect(ios.calls).toEqual([]);
  });

  it("answers 400 invalid, naming the field and never its value", async () => {
    const { app, clock, ios } = setup();
    const c = clock;
    const cases: Array<[string, unknown]> = [
      ["body", "{not json"],
      ["body", "[1]"],
      ["body", "null"],
      ["platform", body(c, { platform: "web" })],
      ["platform", body(c, { platform: undefined })],
      ["environment", body(c, { environment: "staging" })],
      ["token", body(c, { token: "NOT-HEX" })],
      ["token", body(c, { token: "ab".repeat(31) })],
      ["token", body(c, { token: `../${"ab".repeat(32)}` })],
      ["token", body(c, { platform: "android", token: "short" })],
      ["collapse_id", body(c, { collapse_id: "" })],
      ["collapse_id", body(c, { collapse_id: "a".repeat(65) })],
      ["collapse_id", body(c, { collapse_id: "a b" })],
      ["expires_at", body(c, { expires_at: "1" })],
      ["expires_at", body(c, { expires_at: 1.5 })],
      ["expires_at", body(c, { expires_at: 0 })],
      ["alert", body(c, { alert: "hello" })],
      ["alert.title", body(c, { alert: { title: 1, body: "b" } })],
      ["alert.body", body(c, { alert: { title: "t", body: "b".repeat(4001) } })],
      ["data", body(c, { data: { id: 1 } })],
      ["data", body(c, { data: { "bad key": "x" } })],
      ["data", body(c, { data: ["a"] })],
    ];
    for (const [field, payload] of cases) {
      const res = await post(app, payload);
      expect(res.status, `${field}: ${JSON.stringify(payload)}`).toBe(400);
      const answer = (await res.json()) as { error: string; field: string };
      expect(answer).toEqual({ error: "invalid", field });
    }
    expect(ios.calls).toEqual([]);
  });

  it("answers 400 platform_unavailable for a platform the relay holds no key for", async () => {
    const { app, clock, android } = setup({ platforms: ["ios"] });
    const res = await post(app, body(clock, { platform: "android", token: ANDROID_TOKEN }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "platform_unavailable" });
    expect(android.calls).toEqual([]);
  });

  it("refuses a notice that has already expired, without asking APNs or FCM", async () => {
    const { app, clock, ios } = setup();
    const past = await post(app, body(clock, { expires_at: clock.seconds() - 1 }));
    expect(past.status).toBe(400);
    expect(await past.json()).toEqual({ error: "expired" });
    expect((await post(app, body(clock, { expires_at: clock.seconds() }))).status).toBe(400);
    expect(ios.calls).toEqual([]);
    // One second left is enough, and the sender gets the plant's expiry as it is.
    const ok = await post(app, body(clock, { expires_at: clock.seconds() + 1 }));
    expect(ok.status).toBe(200);
    expect(ios.calls[0]?.expires_at).toBe(clock.seconds() + 1);
  });
});

describe("POST /v1/push: the push and its answers", () => {
  it("hands the sender what the plant sent, to the platform's sender, and answers ok", async () => {
    const { app, clock, ios, android } = setup();
    const res = await post(app, body(clock, { environment: "sandbox" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "ok" });
    expect(ios.calls).toEqual([
      {
        platform: "ios",
        environment: "sandbox",
        token: IOS_TOKEN,
        collapse_id: "1234567890",
        expires_at: clock.seconds() + 86_400,
        alert: { title: TITLE, body: BODY },
        data: { id: "n1", kind: "wo_assigned", link: LINK, instance_id: "inst-1" },
      },
    ]);
    await post(
      app,
      body(clock, { platform: "android", token: ANDROID_TOKEN, environment: undefined }),
    );
    expect(android.calls).toHaveLength(1);
    expect(android.calls[0]?.environment).toBe("production");
  });

  it("answers token_invalid, and retry with Retry-After when the sender knows one", async () => {
    const { app, clock, ios } = setup();
    ios.next.push(
      { result: "token_invalid", status: 410 },
      { result: "retry", status: 503 },
      { result: "retry", status: 429, retry_after_s: 30 },
    );
    expect(await (await post(app, body(clock))).json()).toEqual({ result: "token_invalid" });
    const plain = await post(app, body(clock));
    expect(await plain.json()).toEqual({ result: "retry" });
    expect(plain.headers.get("retry-after")).toBeNull();
    const timed = await post(app, body(clock));
    expect(await timed.json()).toEqual({ result: "retry", retry_after_s: 30 });
    expect(timed.headers.get("retry-after")).toBe("30");
  });

  it("answers retry when a sender throws, and says nothing of what it threw", async () => {
    const { app, clock, ios, log } = setup();
    ios.next.push(new Error(`boom ${IOS_TOKEN} ${TITLE}`));
    const res = await post(app, body(clock));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "retry" });
    expect(log.join("\n")).not.toContain("boom");
  });

  it("logs the kid, the platform, the result, the upstream status and the milliseconds, and nothing the notice carries", async () => {
    const { app, clock, ios, log } = setup();
    ios.next.push(
      { result: "ok", status: 200 },
      { result: "token_invalid", status: 410 },
      new Error("x"),
    );
    for (let i = 0; i < 3; i += 1) await post(app, body(clock));
    await post(app, body(clock), REVOKED_KEY);
    await post(app, `{broken ${IOS_TOKEN}${TITLE}`);
    await post(app, body(clock, { token: `${IOS_TOKEN}!`, alert: { title: TITLE, body: BODY } }));
    await post(app, body(clock, { platform: "android", token: ANDROID_TOKEN }), KEY);
    expect(log.slice(0, 3)).toEqual([
      "push kid=abcdefghijklmnop platform=ios result=ok upstream=200 ms=0",
      "push kid=abcdefghijklmnop platform=ios result=token_invalid upstream=410 ms=0",
      "push kid=abcdefghijklmnop platform=ios result=retry upstream=none ms=0",
    ]);
    const all = log.join("\n");
    for (const secret of [
      IOS_TOKEN,
      ANDROID_TOKEN,
      TITLE,
      BODY,
      LINK,
      "inst-1",
      KEY,
      REVOKED_KEY,
      SECRET,
      "1234567890",
    ]) {
      expect(all, secret).not.toContain(secret);
    }
    expect(log.some((l) => l.startsWith("refused"))).toBe(true);
  });
});

describe("the relay with APNs and FCM behind it", () => {
  let apns: FakeApns;
  let fcm: FakeFcm;
  let apnsClient: ApnsClient;

  async function behind() {
    const k = testKeys();
    apns = await fakeApns({
      publicKey: k.apnsPublic,
      keyId: "ABC123DEFG",
      teamId: "TEAM123456",
      topic: DEFAULT_TOPIC,
    });
    fcm = await fakeFcm({
      publicKey: k.fcmPublic,
      projectId: "linekeeper-up",
      clientEmail: "relay@x.iam.gserviceaccount.com",
    });
    apnsClient = await ApnsClient.create({
      keyPem: k.apnsPem,
      keyId: "ABC123DEFG",
      teamId: "TEAM123456",
      topic: DEFAULT_TOPIC,
      origins: { production: apns.url, sandbox: apns.url },
    });
    const fcmClient = await FcmClient.create({
      account: {
        project_id: "linekeeper-up",
        client_email: "relay@x.iam.gserviceaccount.com",
        private_key: k.fcmPem,
        token_uri: fcm.tokenUri,
      },
      origin: fcm.origin,
    });
    const log: string[] = [];
    const app = createRelay({
      secret: SECRET,
      revoked: new Set(),
      senders: { ios: apnsClient, android: fcmClient },
      log: (l) => log.push(l),
    });
    return { app, log };
  }

  afterEach(async () => {
    apnsClient?.close();
    await Promise.all([apns?.close(), fcm?.close()]);
  });

  const notice = (over: Record<string, unknown> = {}) => ({
    platform: "ios",
    token: IOS_TOKEN,
    collapse_id: "1234567890",
    expires_at: Math.floor(Date.now() / 1000) + 86_400,
    alert: { title: TITLE, body: BODY },
    data: { id: "n1", kind: "wo_assigned", link: LINK, instance_id: "inst-1" },
    ...over,
  });

  it("delivers to APNs and to FCM, maps the refusals, and logs neither token nor words", async () => {
    const { app, log } = await behind();
    const asked = notice();
    expect(await (await post(app, asked)).json()).toEqual({ result: "ok" });
    expect(apns.calls[0]?.headers["apns-expiration"]).toBe(String(asked.expires_at));
    expect(apns.calls[0]?.jwt?.valid).toBe(true);

    apns.replies.push(
      { status: 410, reason: "Unregistered" },
      { status: 503, reason: "ServiceUnavailable" },
    );
    expect(await (await post(app, notice())).json()).toEqual({ result: "token_invalid" });
    expect(await (await post(app, notice())).json()).toEqual({ result: "retry" });

    expect(
      await (await post(app, notice({ platform: "android", token: ANDROID_TOKEN }))).json(),
    ).toEqual({ result: "ok" });
    fcm.replies.push({
      status: 404,
      body: { error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } },
    });
    expect(
      await (await post(app, notice({ platform: "android", token: ANDROID_TOKEN }))).json(),
    ).toEqual({ result: "token_invalid" });
    fcm.replies.push({ status: 503, body: {}, headers: { "retry-after": "12" } });
    const waiting = await post(app, notice({ platform: "android", token: ANDROID_TOKEN }));
    expect(await waiting.json()).toEqual({ result: "retry", retry_after_s: 12 });
    expect(waiting.headers.get("retry-after")).toBe("12");

    expect(log).toHaveLength(6);
    for (const line of log)
      expect(line).toMatch(
        /^push kid=abcdefghijklmnop platform=(ios|android) result=\w+ upstream=(\d+|none) ms=\d+$/,
      );
    const all = log.join("\n");
    for (const word of [IOS_TOKEN, ANDROID_TOKEN, TITLE, BODY, LINK, KEY, "inst-1"])
      expect(all).not.toContain(word);
  });
});

describe("configuration (contracts §179.5)", () => {
  const dir: Record<string, string> = {
    "/keys/AuthKey.p8": "-----BEGIN PRIVATE KEY-----\nMIGH\n-----END PRIVATE KEY-----\n",
    "/keys/google.json": JSON.stringify({
      project_id: "linekeeper-up",
      client_email: "relay@x.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n",
    }),
  };
  const read = (path: string) => {
    const text = dir[path];
    if (text === undefined) throw new Error("ENOENT");
    return text;
  };
  const env = {
    LKUP_RELAY_SECRET: SECRET,
    LKUP_APNS_KEY: "/keys/AuthKey.p8",
    LKUP_APNS_KEY_ID: "ABC123DEFG",
    LKUP_APNS_TEAM_ID: "TEAM123456",
  };

  it("reads the environment: the port, the revoked kids, APNs with the default topic, FCM with Google's token URI", () => {
    const config = loadConfig(
      {
        ...env,
        PORT: "9000",
        LKUP_RELAY_REVOKED: "abcdefghijklmnop, qrstuvwxyz234567",
        LKUP_FCM_SERVICE_ACCOUNT: "/keys/google.json",
      },
      read,
    );
    expect(config.port).toBe(9000);
    expect(config.host).toBe("0.0.0.0");
    expect([...config.revoked]).toEqual(["abcdefghijklmnop", "qrstuvwxyz234567"]);
    expect(config.apns).toMatchObject({
      keyId: "ABC123DEFG",
      teamId: "TEAM123456",
      topic: "net.linekeeper.up",
      origin: null,
    });
    expect(config.fcm?.account).toMatchObject({
      project_id: "linekeeper-up",
      token_uri: "https://oauth2.googleapis.com/token",
    });
  });

  it("offers only the platforms that have a key", () => {
    expect(loadConfig(env, read).fcm).toBeNull();
    const fcmOnly = loadConfig(
      { LKUP_RELAY_SECRET: SECRET, LKUP_FCM_SERVICE_ACCOUNT: "/keys/google.json" },
      read,
    );
    expect(fcmOnly.apns).toBeNull();
    expect(fcmOnly.port).toBe(8080);
  });

  it("refuses to start on a missing or short secret, no platform, bad ids, an unreadable file, a bad kid or port, naming the variable and no value", () => {
    const bad = (e: Record<string, string>) => {
      try {
        loadConfig(e, read);
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        return (err as Error).message;
      }
      throw new Error("started");
    };
    expect(bad({ ...env, LKUP_RELAY_SECRET: "short" })).toContain("LKUP_RELAY_SECRET");
    expect(bad({})).toContain("LKUP_RELAY_SECRET");
    expect(bad({ LKUP_RELAY_SECRET: SECRET })).toContain("no platform");
    expect(bad({ ...env, LKUP_APNS_KEY_ID: "x" })).toContain("LKUP_APNS_KEY_ID");
    expect(bad({ ...env, LKUP_APNS_TEAM_ID: "" })).toContain("LKUP_APNS_TEAM_ID");
    expect(bad({ ...env, LKUP_APNS_KEY: "/missing.p8" })).toContain("LKUP_APNS_KEY: cannot read");
    expect(bad({ ...env, LKUP_FCM_SERVICE_ACCOUNT: "/keys/AuthKey.p8" })).toContain(
      "LKUP_FCM_SERVICE_ACCOUNT",
    );
    expect(bad({ ...env, LKUP_RELAY_REVOKED: "NOPE" })).toContain("LKUP_RELAY_REVOKED");
    expect(bad({ ...env, PORT: "http" })).toContain("PORT");
    const message = bad({
      ...env,
      LKUP_RELAY_SECRET: "tiny-secret-value",
      LKUP_RELAY_REVOKED: "SECRETKID",
    });
    expect(message).not.toContain("tiny-secret-value");
    expect(message).not.toContain("SECRETKID");
  });

  it("takes a test seam for the upstream hosts", () => {
    const config = loadConfig(
      {
        ...env,
        LKUP_APNS_ORIGIN: "http://127.0.0.1:1",
        LKUP_FCM_SERVICE_ACCOUNT: "/keys/google.json",
        LKUP_FCM_ORIGIN: "http://127.0.0.1:2",
      },
      read,
    );
    expect(config.apns?.origin).toBe("http://127.0.0.1:1");
    expect(config.fcm?.origin).toBe("http://127.0.0.1:2");
  });
});
