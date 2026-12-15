// Fakes of what the relay talks to, for tests only (contracts §179.7): an APNs that speaks plain-text
// HTTP/2 (h2c) and a Google (OAuth2 token endpoint + FCM v1) on HTTP/1.1. Both check what the real
// ones check — the provider token's signature and claims, the OAuth assertion's, the headers — and
// record every call, so a test reads exactly what reached them. Keys are generated per process.

import { generateKeyPairSync, type KeyObject, verify } from "node:crypto";
import { createServer as createHttp, type IncomingMessage, type Server } from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";

export interface TestKeys {
  /** The `.p8` text (PKCS #8 EC P-256) and its public half. */
  apnsPem: string;
  apnsPublic: KeyObject;
  /** The service account's `private_key` (PKCS #8 RSA 2048) and its public half. */
  fcmPem: string;
  fcmPublic: KeyObject;
}

let keys: TestKeys | undefined;

export function testKeys(): TestKeys {
  if (keys) return keys;
  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  keys = {
    apnsPem: ec.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    apnsPublic: ec.publicKey,
    fcmPem: rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    fcmPublic: rsa.publicKey,
  };
  return keys;
}

export interface DecodedJwt {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
  /** Whether the signature verifies under the public key given to `decodeJwt`. */
  valid: boolean;
}

/** Splits a JWT and checks its signature the way a server does (ES256: raw r || s; RS256: PKCS #1). */
export function decodeJwt(
  jwt: string,
  alg: "ES256" | "RS256",
  publicKey: KeyObject,
): DecodedJwt | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString()) as Record<
      string,
      unknown
    >;
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString()) as Record<
      string,
      unknown
    >;
    const valid =
      header.alg === alg &&
      verify(
        "sha256",
        Buffer.from(`${parts[0]}.${parts[1]}`),
        alg === "ES256" ? { key: publicKey, dsaEncoding: "ieee-p1363" } : publicKey,
        Buffer.from(parts[2], "base64url"),
      );
    return { header, claims, valid };
  } catch {
    return null;
  }
}

// ----- APNs (h2c) -----

export interface ApnsCall {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  jwt: DecodedJwt | null;
}

/** A scripted answer, or "hang" (never answers). Without a script the fake answers as APNs would. */
export type ApnsReply = { status: number; reason?: string } | "hang";

export interface FakeApns {
  /** `http://127.0.0.1:<port>` — the relay's APNs origin in a test. */
  url: string;
  calls: ApnsCall[];
  replies: ApnsReply[];
  /** Connections accepted so far (a reused HTTP/2 connection counts once). */
  connections: () => number;
  /** Closes every open connection from the server's side (APNs dropping an idle client). */
  dropConnections: () => void;
  close: () => Promise<void>;
}

export async function fakeApns(opts: {
  publicKey: KeyObject;
  keyId: string;
  teamId: string;
  topic: string;
}): Promise<FakeApns> {
  const calls: ApnsCall[] = [];
  const replies: ApnsReply[] = [];
  const sessions = new Set<http2.ServerHttp2Session>();
  let connections = 0;
  const server = http2.createServer();
  server.on("session", (session) => {
    connections += 1;
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
    session.on("error", () => {});
  });
  server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("error", () => {});
    stream.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const flat: Record<string, string> = {};
      for (const [name, value] of Object.entries(headers)) {
        if (typeof value === "string") flat[name] = value;
      }
      const auth = flat.authorization ?? "";
      const jwt = /^bearer (\S+)$/i.test(auth)
        ? decodeJwt(auth.slice(7), "ES256", opts.publicKey)
        : null;
      let body: Record<string, unknown> | null = null;
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        body = null;
      }
      calls.push({ path: flat[":path"] ?? "", headers: flat, body, jwt });
      const reply = replies.shift();
      if (reply === "hang") return;
      const answer = reply ?? defaultAnswer(flat, jwt, opts);
      stream.respond({
        ":status": answer.status,
        "content-type": "application/json",
        "apns-id": "00000000-0000-4000-8000-000000000000",
      });
      stream.end(answer.reason ? JSON.stringify({ reason: answer.reason }) : undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    replies,
    connections: () => connections,
    dropConnections: () => {
      for (const s of sessions) s.destroy();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sessions) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/** What APNs answers to a request nobody scripted: the checks of the real thing, then `200`. */
function defaultAnswer(
  headers: Record<string, string>,
  jwt: DecodedJwt | null,
  opts: { keyId: string; teamId: string; topic: string },
): { status: number; reason?: string } {
  const ageS = Math.floor(Date.now() / 1000) - Number(jwt?.claims.iat);
  if (
    !jwt?.valid ||
    jwt.header.kid !== opts.keyId ||
    jwt.claims.iss !== opts.teamId ||
    !Number.isFinite(ageS)
  ) {
    return { status: 403, reason: "InvalidProviderToken" };
  }
  if (ageS > 3600) return { status: 403, reason: "ExpiredProviderToken" };
  if (headers["apns-topic"] !== opts.topic) return { status: 400, reason: "BadTopic" };
  if (!/^\/3\/device\/[0-9a-f]{64,200}$/.test(headers[":path"] ?? "")) {
    return { status: 400, reason: "BadDeviceToken" };
  }
  return { status: 200 };
}

// ----- Google: the OAuth2 token endpoint and FCM v1 -----

export interface TokenCall {
  grantType: string | null;
  jwt: DecodedJwt | null;
}

export interface FcmCall {
  path: string;
  authorization: string | null;
  body: { message?: Record<string, unknown> } | null;
}

export type FcmReply =
  | { status: number; body?: unknown; headers?: Record<string, string> }
  | "hang";

export interface FakeFcm {
  /** `http://127.0.0.1:<port>` — FCM's origin in a test. */
  origin: string;
  /** The service account's `token_uri`. */
  tokenUri: string;
  tokenCalls: TokenCall[];
  calls: FcmCall[];
  /** Scripted answers of `messages:send` and of the token endpoint. */
  replies: FcmReply[];
  tokenReplies: Array<{ status: number; body?: unknown }>;
  /** The lifetime the token endpoint announces (seconds). */
  expiresIn: number;
  /** Access tokens handed out, in order; one made unknown here is refused with 401. */
  issued: string[];
  forget: (accessToken: string) => void;
  close: () => Promise<void>;
}

export async function fakeFcm(opts: {
  publicKey: KeyObject;
  projectId: string;
  clientEmail: string;
}): Promise<FakeFcm> {
  const issued: string[] = [];
  const known = new Set<string>();
  const sockets = new Set<import("node:net").Socket>();
  const fake: FakeFcm = {
    origin: "",
    tokenUri: "",
    tokenCalls: [],
    calls: [],
    replies: [],
    tokenReplies: [],
    expiresIn: 3600,
    issued,
    forget: (t) => known.delete(t),
    close: () => Promise.resolve(),
  };
  const read = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
  const server: Server = createHttp(async (req, res) => {
    const text = await read(req);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/token") {
      const form = new URLSearchParams(text);
      const jwt = decodeJwt(form.get("assertion") ?? "", "RS256", opts.publicKey);
      fake.tokenCalls.push({ grantType: form.get("grant_type"), jwt });
      const scripted = fake.tokenReplies.shift();
      if (scripted) return send(scripted.status, scripted.body ?? {});
      const c = jwt?.claims;
      const ok =
        form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer" &&
        jwt?.valid &&
        jwt.header.typ === "JWT" &&
        c?.iss === opts.clientEmail &&
        c.scope === "https://www.googleapis.com/auth/firebase.messaging" &&
        c.aud === fake.tokenUri &&
        typeof c.iat === "number" &&
        c.exp === c.iat + 3600 &&
        Math.abs(c.iat - Date.now() / 1000) < 3600;
      if (!ok) return send(400, { error: "invalid_grant" });
      const token = `ya29.fake-${issued.length + 1}`;
      issued.push(token);
      known.add(token);
      return send(200, { access_token: token, expires_in: fake.expiresIn, token_type: "Bearer" });
    }
    if (req.url === `/v1/projects/${opts.projectId}/messages:send`) {
      let body: FcmCall["body"] = null;
      try {
        body = JSON.parse(text) as FcmCall["body"];
      } catch {
        body = null;
      }
      const authorization = req.headers.authorization ?? null;
      fake.calls.push({ path: req.url, authorization, body });
      const bearer = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (!known.has(bearer)) {
        return send(401, { error: { code: 401, status: "UNAUTHENTICATED", message: "expired" } });
      }
      const reply = fake.replies.shift();
      if (reply === "hang") return;
      if (reply) return send(reply.status, reply.body ?? {}, reply.headers);
      return send(200, { name: `projects/${opts.projectId}/messages/0:1` });
    }
    send(404, { error: { code: 404, status: "NOT_FOUND" } });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  fake.origin = `http://127.0.0.1:${port}`;
  fake.tokenUri = `${fake.origin}/token`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  return fake;
}
