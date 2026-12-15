import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { APNS_TOKEN_MAX_AGE_MS, ApnsClient, apnsBody, mapApnsAnswer } from "./apns.ts";
import type { PushRequest } from "./request.ts";
import { type FakeApns, fakeApns, testKeys } from "./testkit.ts";

const KEY_ID = "ABC123DEFG";
const TEAM_ID = "TEAM123456";
const TOPIC = "net.linekeeper.up";
const TOKEN = "ab".repeat(32);
const NOW_MS = Date.parse("2026-10-23T12:00:00Z");

const push = (over: Partial<PushRequest> = {}): PushRequest => ({
  platform: "ios",
  environment: "production",
  token: TOKEN,
  collapse_id: "123456789",
  expires_at: Math.floor(NOW_MS / 1000) + 86_400,
  alert: { title: "Plant 1", body: "WO-9 assigned to you: Belt" },
  data: { id: "n1", kind: "wo_assigned", link: "/work-orders/wo1", instance_id: "inst-1" },
  ...over,
});

let production: FakeApns;
let sandbox: FakeApns;
let client: ApnsClient;
let clock = NOW_MS;

async function start(over: { timeoutMs?: number } = {}) {
  const k = testKeys();
  const fake = () =>
    fakeApns({ publicKey: k.apnsPublic, keyId: KEY_ID, teamId: TEAM_ID, topic: TOPIC });
  production = await fake();
  sandbox = await fake();
  clock = Date.now();
  client = await ApnsClient.create({
    keyPem: k.apnsPem,
    keyId: KEY_ID,
    teamId: TEAM_ID,
    topic: TOPIC,
    origins: { production: production.url, sandbox: sandbox.url },
    now: () => clock,
    ...over,
  });
}

afterEach(async () => {
  client?.close();
  await Promise.all([production?.close(), sandbox?.close()]);
});

describe("APNs request (contracts §179.5)", () => {
  it("posts to /3/device/<token> with the headers APNs wants and the plant's words", async () => {
    await start();
    const expires = Math.floor(clock / 1000) + 86_400;
    const out = await client.send(push({ expires_at: expires }));
    expect(out).toEqual({ result: "ok", status: 200 });
    expect(production.calls).toHaveLength(1);
    const call = production.calls[0];
    expect(call?.path).toBe(`/3/device/${TOKEN}`);
    expect(call?.headers).toMatchObject({
      ":method": "POST",
      "apns-topic": TOPIC,
      "apns-push-type": "alert",
      "apns-priority": "10",
      // The expiry is the plant's, in Unix seconds, as given.
      "apns-expiration": String(expires),
      "apns-collapse-id": "123456789",
    });
    expect(call?.headers.authorization).toMatch(/^bearer \S+\.\S+\.\S+$/);
    expect(call?.body).toEqual({
      aps: { alert: { title: "Plant 1", body: "WO-9 assigned to you: Belt" }, sound: "default" },
      lkup: { id: "n1", kind: "wo_assigned", link: "/work-orders/wo1", instance_id: "inst-1" },
    });
    // No silent push, no extension: contracts §179.1 (e).
    const aps = (call?.body?.aps ?? {}) as Record<string, unknown>;
    expect(aps).not.toHaveProperty("content-available");
    expect(aps).not.toHaveProperty("mutable-content");
    expect(sandbox.calls).toHaveLength(0);
  });

  it("goes to the sandbox host for a sandbox build and the production host otherwise", async () => {
    await start();
    await client.send(push({ environment: "sandbox" }));
    await client.send(push({ environment: "production" }));
    expect(sandbox.calls).toHaveLength(1);
    expect(production.calls).toHaveLength(1);
  });

  it("signs the provider token as Apple asks: ES256, the key id in the header, the team id and the time in the claims", async () => {
    await start();
    await client.send(push());
    const jwt = production.calls[0]?.jwt;
    expect(jwt?.valid).toBe(true);
    expect(jwt?.header).toEqual({ alg: "ES256", kid: KEY_ID });
    expect(jwt?.claims).toEqual({ iss: TEAM_ID, iat: Math.floor(clock / 1000) });
  });

  it("reuses the provider token for 50 minutes and then signs a new one", async () => {
    await start();
    const tokens = () => production.calls.map((c) => c.headers.authorization);
    await client.send(push());
    clock += 49 * 60 * 1000;
    await client.send(push());
    expect(tokens()[1]).toBe(tokens()[0]);
    clock += 60 * 1000 + 1;
    await client.send(push());
    expect(APNS_TOKEN_MAX_AGE_MS).toBe(50 * 60 * 1000);
    expect(tokens()[2]).not.toBe(tokens()[0]);
    expect(production.calls[2]?.jwt?.valid).toBe(true);
    expect(production.calls[2]?.jwt?.claims.iat).toBe(Math.floor(clock / 1000));
  });

  it("shares one signature between pushes that start together", async () => {
    await start();
    await Promise.all([client.send(push()), client.send(push()), client.send(push())]);
    const tokens = new Set(production.calls.map((c) => c.headers.authorization));
    expect(production.calls).toHaveLength(3);
    expect(tokens.size).toBe(1);
  });

  it("keeps one HTTP/2 connection for many pushes, and opens a new one when APNs drops it", async () => {
    await start();
    await client.send(push());
    await client.send(push());
    expect(production.connections()).toBe(1);
    production.dropConnections();
    await new Promise((r) => setTimeout(r, 50));
    const out = await client.send(push());
    expect(out.result).toBe("ok");
    expect(production.connections()).toBe(2);
  });

  it("passes the expiry through as given and never rewrites it", async () => {
    await start();
    const soon = Math.floor(clock / 1000) + 5;
    await client.send(push({ expires_at: soon }));
    expect(production.calls[0]?.headers["apns-expiration"]).toBe(String(soon));
  });
});

describe("APNs responses → the relay's result (contracts §179.5)", () => {
  it("maps 200 to ok", () => {
    expect(mapApnsAnswer(200, null)).toEqual({ result: "ok", status: 200 });
  });

  it("maps 410 and BadDeviceToken / DeviceTokenNotForTopic to token_invalid", () => {
    expect(mapApnsAnswer(410, "Unregistered").result).toBe("token_invalid");
    expect(mapApnsAnswer(410, null).result).toBe("token_invalid");
    expect(mapApnsAnswer(400, "BadDeviceToken").result).toBe("token_invalid");
    expect(mapApnsAnswer(400, "DeviceTokenNotForTopic").result).toBe("token_invalid");
  });

  it("maps everything else to retry, with the status", () => {
    for (const [status, reason] of [
      [429, "TooManyRequests"],
      [500, "InternalServerError"],
      [503, "ServiceUnavailable"],
      [400, "BadTopic"],
      [400, "PayloadEmpty"],
      [413, "PayloadTooLarge"],
      [403, "InvalidProviderToken"],
      [403, "BadCertificate"],
    ] as const) {
      expect(mapApnsAnswer(status, reason), `${status} ${reason}`).toEqual({
        result: "retry",
        status,
      });
    }
  });

  it("answers token_invalid when APNs says 410, over the wire", async () => {
    await start();
    production.replies.push({ status: 410, reason: "Unregistered" });
    expect(await client.send(push())).toEqual({ result: "token_invalid", status: 410 });
    production.replies.push({ status: 400, reason: "BadDeviceToken" });
    expect((await client.send(push())).result).toBe("token_invalid");
  });

  it("answers retry for 429 and 5xx, over the wire", async () => {
    await start();
    production.replies.push(
      { status: 429, reason: "TooManyRequests" },
      { status: 503, reason: "ServiceUnavailable" },
    );
    expect(await client.send(push())).toEqual({ result: "retry", status: 429 });
    expect(await client.send(push())).toEqual({ result: "retry", status: 503 });
  });

  it("signs a fresh provider token and tries again once when APNs calls it expired", async () => {
    await start();
    await client.send(push());
    const first = production.calls[0]?.headers.authorization;
    clock += 60_000;
    production.replies.push({ status: 403, reason: "ExpiredProviderToken" });
    const out = await client.send(push());
    expect(out.result).toBe("ok");
    expect(production.calls).toHaveLength(3);
    expect(production.calls[1]?.headers.authorization).toBe(first);
    expect(production.calls[2]?.headers.authorization).not.toBe(first);
    expect(production.calls[2]?.jwt?.valid).toBe(true);
    // And the new one is kept for the next push.
    await client.send(push());
    expect(production.calls[3]?.headers.authorization).toBe(
      production.calls[2]?.headers.authorization,
    );
  });

  it("gives up after a second ExpiredProviderToken: one more try, not a loop", async () => {
    await start();
    production.replies.push(
      { status: 403, reason: "ExpiredProviderToken" },
      { status: 403, reason: "ExpiredProviderToken" },
    );
    expect(await client.send(push())).toEqual({ result: "retry", status: 403 });
    expect(production.calls).toHaveLength(2);
  });

  it("refuses to pass for a different key: the fake answers InvalidProviderToken to a wrong signature", async () => {
    await start();
    const other = await ApnsClient.create({
      keyPem: generateKeyPairSync("ec", { namedCurve: "prime256v1" })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString(),
      keyId: KEY_ID,
      teamId: TEAM_ID,
      topic: TOPIC,
      origins: { production: production.url, sandbox: sandbox.url },
    });
    expect(await other.send(push())).toEqual({ result: "retry", status: 403 });
    expect(production.calls[0]?.jwt?.valid).toBe(false);
    other.close();
  });

  it("answers retry when APNs does not answer in time, and opens a new connection next time", async () => {
    await start({ timeoutMs: 150 });
    production.replies.push("hang");
    expect(await client.send(push())).toEqual({ result: "retry", status: null });
    expect(await client.send(push())).toEqual({ result: "ok", status: 200 });
    expect(production.connections()).toBe(2);
  });

  it("answers retry when APNs cannot be reached, and works once it can", async () => {
    await start();
    await production.close();
    expect(await client.send(push())).toEqual({ result: "retry", status: null });
    expect(await client.send(push({ environment: "sandbox" }))).toEqual({
      result: "ok",
      status: 200,
    });
  });
});

describe("the APNs body (contracts §179.5)", () => {
  const size = (req: PushRequest) => Buffer.byteLength(JSON.stringify(apnsBody(req)));

  it("leaves a payload under 4 KiB as it is", () => {
    expect(apnsBody(push())).toEqual({
      aps: { alert: { title: "Plant 1", body: "WO-9 assigned to you: Belt" }, sound: "default" },
      lkup: push().data,
    });
  });

  it("cuts the body to fit 4 KiB, with an ellipsis and never inside a character", () => {
    const long = "ж😀".repeat(1200);
    const body = apnsBody(push({ alert: { title: "Plant 1", body: long } })) as {
      aps: { alert: { title: string; body: string } };
    };
    expect(size(push({ alert: { title: "Plant 1", body: long } }))).toBeLessThanOrEqual(4096);
    expect(body.aps.alert.title).toBe("Plant 1");
    expect(body.aps.alert.body.endsWith("…")).toBe(true);
    expect(body.aps.alert.body.length).toBeGreaterThan(100);
    expect(body.aps.alert.body).not.toContain("�");
    expect(Array.from(body.aps.alert.body.slice(0, -1)).every((c) => c === "ж" || c === "😀")).toBe(
      true,
    );
  });

  it("cuts the title too when the title alone is over the limit", () => {
    const req = push({
      alert: { title: "T".repeat(2000), body: "x".repeat(2000) },
      data: { big: "d".repeat(2000) },
    });
    expect(size(req)).toBeLessThanOrEqual(4096);
  });
});
