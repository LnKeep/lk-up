import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { FCM_TTL_MAX_S, FcmClient, fcmMessage, mapFcmAnswer } from "./fcm.ts";
import type { PushRequest } from "./request.ts";
import { type FakeFcm, fakeFcm, testKeys } from "./testkit.ts";

const PROJECT = "linekeeper-up";
const EMAIL = "relay@linekeeper-up.iam.gserviceaccount.com";
const TOKEN = `fcm:${"x".repeat(40)}`;

let fake: FakeFcm;
let clock = Date.now();

const push = (over: Partial<PushRequest> = {}): PushRequest => ({
  platform: "android",
  environment: "production",
  token: TOKEN,
  collapse_id: "123456789",
  expires_at: Math.floor(clock / 1000) + 86_400,
  alert: { title: "Plant 1", body: "WO-9 assigned to you: Belt" },
  data: { id: "n1", kind: "wo_assigned", link: "/work-orders/wo1", instance_id: "inst-1" },
  ...over,
});

async function start(over: { timeoutMs?: number } = {}) {
  fake = await fakeFcm({ publicKey: testKeys().fcmPublic, projectId: PROJECT, clientEmail: EMAIL });
  clock = Date.now();
  return FcmClient.create({
    account: {
      project_id: PROJECT,
      client_email: EMAIL,
      private_key: testKeys().fcmPem,
      token_uri: fake.tokenUri,
    },
    origin: fake.origin,
    now: () => clock,
    ...over,
  });
}

afterEach(async () => {
  await fake?.close();
});

describe("FCM message (contracts §179.5)", () => {
  it("posts messages:send with the notification, the data, high priority, a TTL and the collapse id", async () => {
    const client = await start();
    const out = await client.send(push());
    expect(out).toEqual({ result: "ok", status: 200 });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.path).toBe(`/v1/projects/${PROJECT}/messages:send`);
    expect(fake.calls[0]?.authorization).toBe("Bearer ya29.fake-1");
    expect(fake.calls[0]?.body).toEqual({
      message: {
        token: TOKEN,
        notification: { title: "Plant 1", body: "WO-9 assigned to you: Belt" },
        data: { id: "n1", kind: "wo_assigned", link: "/work-orders/wo1", instance_id: "inst-1" },
        android: {
          priority: "HIGH",
          ttl: "86400s",
          collapse_key: "123456789",
          notification: { tag: "123456789" },
        },
      },
    });
  });

  it("respects the expiry: the TTL is the time left, never negative and never beyond four weeks", () => {
    const now = Date.parse("2026-10-23T12:00:00Z");
    const at = Math.floor(now / 1000);
    const ttl = (expires_at: number) =>
      (fcmMessage(push({ expires_at }), now) as { android: { ttl: string } }).android.ttl;
    expect(ttl(at + 90)).toBe("90s");
    expect(ttl(at + 86_400)).toBe("86400s");
    expect(ttl(at - 5)).toBe("0s");
    expect(ttl(at + 10 * FCM_TTL_MAX_S)).toBe(`${FCM_TTL_MAX_S}s`);
  });

  it("cuts the body to fit FCM's 4 KiB, keeping the ids and the data", () => {
    const msg = fcmMessage(
      push({ alert: { title: "Plant 1", body: "я".repeat(3000) } }),
      clock,
    ) as {
      notification: { body: string };
      data: Record<string, string>;
    };
    expect(Buffer.byteLength(JSON.stringify({ message: msg }))).toBeLessThanOrEqual(4096);
    expect(msg.notification.body.endsWith("…")).toBe(true);
    expect(msg.data.id).toBe("n1");
  });
});

describe("FCM OAuth2 token (contracts §179.5)", () => {
  it("exchanges a service-account JWT (RS256, the right claims) for an access token", async () => {
    const client = await start();
    await client.send(push());
    expect(fake.tokenCalls).toHaveLength(1);
    const call = fake.tokenCalls[0];
    expect(call?.grantType).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(call?.jwt?.valid).toBe(true);
    expect(call?.jwt?.header).toEqual({ alg: "RS256", typ: "JWT" });
    const iat = Math.floor(clock / 1000);
    expect(call?.jwt?.claims).toEqual({
      iss: EMAIL,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: fake.tokenUri,
      iat,
      exp: iat + 3600,
    });
  });

  it("caches the token until five minutes before it expires", async () => {
    const client = await start();
    await client.send(push());
    clock += 54 * 60 * 1000;
    await client.send(push());
    expect(fake.tokenCalls).toHaveLength(1);
    expect(fake.calls.map((c) => c.authorization)).toEqual([
      "Bearer ya29.fake-1",
      "Bearer ya29.fake-1",
    ]);
    clock += 60 * 1000 + 1;
    await client.send(push());
    expect(fake.tokenCalls).toHaveLength(2);
    expect(fake.calls[2]?.authorization).toBe("Bearer ya29.fake-2");
  });

  it("is refused by Google when the assertion is signed with another key", async () => {
    await start();
    const other = await FcmClient.create({
      account: {
        project_id: PROJECT,
        client_email: EMAIL,
        private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString(),
        token_uri: fake.tokenUri,
      },
      origin: fake.origin,
    });
    expect(await other.send(push())).toEqual({ result: "retry", status: 400 });
    expect(fake.tokenCalls[0]?.jwt?.valid).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it("makes one exchange for pushes that start together", async () => {
    const client = await start();
    const outs = await Promise.all([client.send(push()), client.send(push()), client.send(push())]);
    expect(outs.map((o) => o.result)).toEqual(["ok", "ok", "ok"]);
    expect(fake.tokenCalls).toHaveLength(1);
  });

  it("asks for a new token once when FCM answers 401, then sends again", async () => {
    const client = await start();
    await client.send(push());
    fake.forget("ya29.fake-1");
    const out = await client.send(push());
    expect(out.result).toBe("ok");
    expect(fake.tokenCalls).toHaveLength(2);
    expect(fake.calls.map((c) => c.authorization)).toEqual([
      "Bearer ya29.fake-1",
      "Bearer ya29.fake-1",
      "Bearer ya29.fake-2",
    ]);
  });

  it("answers retry (not a loop) when the new token is refused too", async () => {
    const client = await start();
    await client.send(push());
    fake.forget("ya29.fake-1");
    fake.tokenReplies.push({
      status: 200,
      body: { access_token: "never-known", expires_in: 3600 },
    });
    expect(await client.send(push())).toEqual({ result: "retry", status: 401 });
    expect(fake.tokenCalls).toHaveLength(2);
  });

  it("answers retry with the status when Google refuses the exchange, and when it cannot be reached", async () => {
    const client = await start();
    fake.tokenReplies.push({ status: 400, body: { error: "invalid_grant" } });
    expect(await client.send(push())).toEqual({ result: "retry", status: 400 });
    expect(fake.calls).toHaveLength(0);
    fake.tokenReplies.push({ status: 503, body: {} });
    expect(await client.send(push())).toEqual({ result: "retry", status: 503 });
    // Then it works again, and a very short lifetime is still used for the push that asked.
    fake.expiresIn = 120;
    expect((await client.send(push())).result).toBe("ok");
    expect(fake.calls).toHaveLength(1);
    const dead = await FcmClient.create({
      account: {
        project_id: PROJECT,
        client_email: EMAIL,
        private_key: testKeys().fcmPem,
        token_uri: "http://127.0.0.1:1/token",
      },
      origin: fake.origin,
    });
    expect(await dead.send(push())).toEqual({ result: "retry", status: null });
  });
});

describe("FCM responses → the relay's result (contracts §179.5)", () => {
  const error = (status: string, code?: string, message = "", fields: string[] = []) => ({
    error: {
      code: 0,
      status,
      message,
      details: [
        ...(code ? [{ errorCode: code }] : []),
        ...(fields.length ? [{ fieldViolations: fields.map((field) => ({ field })) }] : []),
      ],
    },
  });

  it("maps 200 to ok", () => {
    expect(mapFcmAnswer(200, { name: "projects/p/messages/1" }, null)).toEqual({
      result: "ok",
      status: 200,
    });
  });

  it("maps 404 UNREGISTERED to token_invalid", () => {
    expect(mapFcmAnswer(404, error("NOT_FOUND", "UNREGISTERED"), null).result).toBe(
      "token_invalid",
    );
    expect(mapFcmAnswer(404, null, null).result).toBe("token_invalid");
    expect(mapFcmAnswer(403, error("PERMISSION_DENIED", "SENDER_ID_MISMATCH"), null).result).toBe(
      "token_invalid",
    );
  });

  it("maps 400 INVALID_ARGUMENT about the token to token_invalid, and about anything else to retry", () => {
    const bad = "The registration token is not a valid FCM registration token";
    expect(mapFcmAnswer(400, error("INVALID_ARGUMENT", "INVALID_ARGUMENT", bad), null).result).toBe(
      "token_invalid",
    );
    expect(
      mapFcmAnswer(400, error("INVALID_ARGUMENT", undefined, "", ["message.token"]), null).result,
    ).toBe("token_invalid");
    expect(
      mapFcmAnswer(
        400,
        error("INVALID_ARGUMENT", "INVALID_ARGUMENT", "Invalid value at 'message.data'", [
          "message.data",
        ]),
        null,
      ),
    ).toEqual({ result: "retry", status: 400 });
  });

  it("maps 429, 5xx and the rest to retry, passing a Retry-After on up to five minutes", () => {
    expect(mapFcmAnswer(429, error("RESOURCE_EXHAUSTED", "QUOTA_EXCEEDED"), "30")).toEqual({
      result: "retry",
      status: 429,
      retry_after_s: 30,
    });
    expect(mapFcmAnswer(503, error("UNAVAILABLE", "UNAVAILABLE"), "9999")).toEqual({
      result: "retry",
      status: 503,
      retry_after_s: 300,
    });
    expect(mapFcmAnswer(500, null, null)).toEqual({ result: "retry", status: 500 });
    expect(mapFcmAnswer(500, null, "soon")).toEqual({ result: "retry", status: 500 });
    expect(mapFcmAnswer(403, error("PERMISSION_DENIED"), null)).toEqual({
      result: "retry",
      status: 403,
    });
  });

  it("answers over the wire: UNREGISTERED, 429 with Retry-After, a timeout", async () => {
    const client = await start({ timeoutMs: 150 });
    fake.replies.push(
      { status: 404, body: error("NOT_FOUND", "UNREGISTERED") },
      { status: 429, body: error("RESOURCE_EXHAUSTED"), headers: { "retry-after": "7" } },
      "hang",
    );
    expect(await client.send(push())).toEqual({ result: "token_invalid", status: 404 });
    expect(await client.send(push())).toEqual({ result: "retry", status: 429, retry_after_s: 7 });
    expect(await client.send(push())).toEqual({ result: "retry", status: null });
    expect((await client.send(push())).result).toBe("ok");
  });
});
