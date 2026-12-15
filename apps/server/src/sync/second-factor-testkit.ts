// Helpers of the second factor's tests (contracts §121.16): a server with an administrator, a few
// people with passwords, a mail sink, an app that reads the peer address from `x-test-ip`, and the
// calls of the sign-in flow. Codes are computed from the secret and the test clock — the code of
// the next step is valid at once, so no test waits 30 seconds.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { generateKeyPair, type KeyPair, ulid } from "@lkup/sync";
import type { Hono } from "hono";
import { expect } from "vitest";
import { type AppContext, createApp } from "../app.ts";
import type { AuditEvent } from "./audit.ts";
import type { Mailer, OutgoingEmail } from "./email.ts";
import { RateLimiter } from "./ratelimit.ts";
import { base32Decode, stepOf, totpCode } from "./second-factor.ts";
import {
  createTestServer,
  FINGERPRINT,
  FIRST_INVITE,
  nodeProofFor,
  pairClient,
  type TestClient,
  type TestServer,
  type TestServerOptions,
} from "./testkit.ts";

export const SMTP = {
  host: "smtp.plant.example",
  port: 587,
  security: "starttls" as const,
  user: null,
  from_address: "cmms@plant.example",
  from_name: null,
};

export interface Who {
  person_id: string;
  name: string;
  email: string;
  password: string;
}

export interface SfWorld {
  s: TestServer;
  /** The app over the server's runtime that reads the peer address from `x-test-ip`. */
  app: Hono;
  limiter: RateLimiter;
  admin: TestClient;
  sent: OutgoingEmail[];
  /** The administrator as a login: «Admin», password `admin password 1`. */
  adminWho: Who;
  mona: Who;
  tom: Who;
  vera: Who;
  /** A technician with no password at all. */
  nora: Who;
  /** The certificate's names and the port the app was given (contracts §121.8); none unless asked. */
  serverInfo: AppContext["serverInfo"];
}

const servers: TestServer[] = [];
export function releaseServers(): void {
  for (const s of servers.splice(0)) s.destroy();
}

/** The app over a server's runtime that reads the peer address from `x-test-ip`. */
function appOver(s: TestServer, limiter: RateLimiter, serverInfo?: AppContext["serverInfo"]): Hono {
  return createApp({
    version: "0.1.0-test",
    schemaVersion: 1,
    instanceId: s.instanceId,
    epoch: () => s.runtime.epoch,
    fingerprint: FINGERPRINT,
    mode: "authority",
    web: null,
    sync: s.runtime,
    sseKeepAliveMs: 50,
    clientIp: (c) => c.req.header("x-test-ip") ?? null,
    signInLimiter: limiter,
    serverInfo,
  });
}

/**
 * The world's calls on another server (a new PC of the same instance): same people and passwords
 * once a snapshot is restored into it; the mail sink stays the world's. Released with the others.
 */
export function rehost(w: SfWorld, s: TestServer): SfWorld {
  servers.push(s);
  const limiter = new RateLimiter();
  return { ...w, s, app: appOver(s, limiter, w.serverInfo), limiter };
}

export async function sfWorld(
  opts: {
    smtp?: boolean;
    server?: TestServerOptions;
    /** What the app reports as its own listener: the passkey address is chosen among its DNS names. */
    serverInfo?: AppContext["serverInfo"];
  } = {},
): Promise<SfWorld> {
  const sent: OutgoingEmail[] = [];
  const mailer = (): Mailer => ({
    async send(message) {
      sent.push(message);
    },
    close() {},
  });
  const s = await createTestServer({ emailMailer: mailer, ...opts.server });
  servers.push(s);
  const limiter = new RateLimiter();
  const app = appOver(s, limiter, opts.serverInfo);
  const admin = await pairClient(s, FIRST_INVITE);
  const adminPassword = "admin password 1";
  await s.runtime.setPassword(admin.person_id, adminPassword);
  if (opts.smtp !== false) s.runtime.email.saveSettings(SMTP);
  const make = async (
    name: string,
    role: "viewer" | "technician" | "manager" | "admin",
    email: string,
    password: string | null,
  ): Promise<Who> => {
    const res = await s.runtime.createPerson({ name, role, email });
    if (!("person_id" in res)) throw new Error(`person ${name}: ${JSON.stringify(res)}`);
    if (password !== null) await s.runtime.setPassword(res.person_id, password);
    return { person_id: res.person_id, name, email, password: password ?? "" };
  };
  const adminWho: Who = {
    person_id: admin.person_id,
    name: "Admin",
    email: "Admin",
    password: adminPassword,
  };
  return {
    s,
    app,
    limiter,
    admin,
    sent,
    adminWho,
    mona: await make("Mona Manager", "manager", "mona@plant.example", "mona password 1"),
    tom: await make("Tom Technician", "technician", "tom@plant.example", "tom password 1"),
    vera: await make("Vera Viewer", "viewer", "vera@plant.example", "vera password 1"),
    nora: await make("Nora NoPassword", "technician", "nora@plant.example", null),
    serverInfo: opts.serverInfo,
  };
}

/** What `body.node` of a sign-in carries: a fresh browser identity. */
export interface Device {
  node_id: string;
  public_key: string;
  kind: string;
  label: string;
}

/** The keys of the devices `newDevice` made (a `Device` is only what the body carries). */
const deviceKeys = new WeakMap<Device, KeyPair>();

export async function newDevice(kind = "browser", label = "Test browser"): Promise<Device> {
  const keys = await generateKeyPair();
  const device = {
    node_id: ulid(Date.now(), Math.random),
    public_key: keys.publicKeyB64,
    kind,
    label,
  };
  deviceKeys.set(device, keys);
  return device;
}

/**
 * The device's proof of its key (contracts §128.3), made as its app does and on the world's clock;
 * a sign-in that re-binds the device to another person carries it. `at` and `nodeId` are for the
 * tests that sign it wrong.
 */
export function proofOf(
  w: SfWorld,
  device: Device,
  over: { at?: number; nodeId?: string; instanceId?: string } = {},
): Promise<{ at: number; sig: string }> {
  const keys = deviceKeys.get(device);
  if (!keys) throw new Error("proofOf: not a device made by newDevice");
  return nodeProofFor(w.s, keys, over.nodeId ?? device.node_id, over);
}

export interface Answer {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

/** A JSON call to the world's app. */
export async function call(
  w: SfWorld,
  method: string,
  path: string,
  body?: unknown,
  opts: { ip?: string; token?: string; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(opts.ip ? { "x-test-ip": opts.ip } : {}),
    ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    ...opts.headers,
  };
  const res = await w.app.request(path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    parsed = { _raw: text };
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

/** `POST /api/sign-in` as a new client (`second_factor: 1`) unless told otherwise. */
export async function signIn(
  w: SfWorld,
  who: { email: string; password: string },
  device: Device,
  opts: {
    ip?: string;
    password?: string;
    secondFactor?: boolean;
    /** `false` = none (an app that does not send one); an object = as given; default = the device's own. */
    nodeProof?: false | Record<string, unknown>;
  } = {},
): Promise<Answer> {
  const proof =
    opts.nodeProof === undefined
      ? deviceKeys.has(device)
        ? await proofOf(w, device)
        : false
      : opts.nodeProof;
  return call(
    w,
    "POST",
    "/api/sign-in",
    {
      login: who.email,
      password: opts.password ?? who.password,
      node: device,
      ...(opts.secondFactor === false ? {} : { second_factor: 1 }),
      ...(proof === false ? {} : { node_proof: proof }),
    },
    { ip: opts.ip },
  );
}

export const factorToken = (a: Answer): string => String(a.body.factor_token);

/** The code of `stepOf(now) + offset` for a secret on the world's clock. */
export function codeAt(w: SfWorld, secret: string, offset = 0): string {
  return totpCode(secret, stepOf(w.s.clock.now()) + offset) ?? "";
}

/** A code no step around now has, for a secret. */
export function wrongCodeFor(w: SfWorld, secret: string): string {
  const around = [-3, -2, -1, 0, 1, 2, 3].map((d) => codeAt(w, secret, d));
  return ["000000", "111111", "222222", "333333", "444444"].find((c) => !around.includes(c)) ?? "";
}

/** A fresh code: moves the world's clock to the next 30-second step and returns that step's code. */
export function freshCode(w: SfWorld, secret: string): string {
  w.s.clock.advance(30_000);
  return codeAt(w, secret);
}

export interface Enrolled {
  secret: string;
  recovery_codes: string[];
  session: Record<string, unknown>;
  token: string;
  device: Device;
}

/**
 * Takes a person through the first set-up at sign-in (the policy must require a factor of them, or
 * they must have no way but this): password → enroll → secret → code → session and ten codes.
 */
export async function enrolThroughSignIn(
  w: SfWorld,
  who: { email: string; password: string },
  device?: Device,
): Promise<Enrolled> {
  const d = device ?? (await newDevice());
  const first = await signIn(w, who, d);
  if (first.body.step !== "enroll") throw new Error(`no enrol step: ${JSON.stringify(first)}`);
  const token = factorToken(first);
  const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
  if (set.status !== 200) throw new Error(`enroll: ${JSON.stringify(set)}`);
  const secret = String(set.body.secret);
  const done = await call(w, "POST", "/api/sign-in/enroll/confirm", {
    factor_token: token,
    code: codeAt(w, secret),
    ...(deviceKeys.has(d) ? { node_proof: await proofOf(w, d) } : {}),
  });
  if (done.status !== 200) throw new Error(`confirm: ${JSON.stringify(done)}`);
  return {
    secret,
    recovery_codes: done.body.recovery_codes as string[],
    session: done.body,
    token: String(done.body.token),
    device: d,
  };
}

/** A set-up made through the store (no HTTP), for tests that start with a person who has a factor. */
export function enrolDirect(w: SfWorld, personId: string): { secret: string; codes: string[] } {
  const store = w.s.runtime.secondFactor;
  const secret = store.startSetup(personId, "account");
  const res = store.confirmSetup(personId, codeAt(w, secret), {
    newCodes: true,
    origin: "account",
    via: "account",
    ip: null,
  });
  if (res.outcome !== "ok" || !res.recovery_codes) throw new Error(`enrol: ${res.outcome}`);
  return { secret, codes: res.recovery_codes };
}

/** The whole audit log, newest first. */
export function auditAll(w: SfWorld, what?: string): AuditEvent[] {
  const all = w.s.runtime.listAudit(1000);
  return what ? all.filter((e) => e.what === what) : all;
}

/** Waits for the mail queue to drain. */
export async function settleMail(w: SfWorld): Promise<void> {
  await w.s.runtime.email.idle();
}

/** Runs the sweep of the half sessions that ended on a wrong code (contracts §121.6) and waits for the mail. */
export async function sweepNotices(w: SfWorld): Promise<void> {
  w.s.runtime.factorNotices.sweep();
  await settleMail(w);
}

// ----- the secret scan (contracts §121.14) -------------------------------------------------------

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

/**
 * Every form a TOTP secret could be written down in: the base32 text, its 20 raw bytes as hex
 * (lower and upper case), base64 and base64url text, and the raw bytes themselves.
 */
export function secretForms(secret: string): { text: string[]; bytes: Buffer[] } {
  const raw = Buffer.from(base32Decode(secret) ?? []);
  const hex = raw.toString("hex");
  return {
    text: [secret, hex, hex.toUpperCase(), raw.toString("base64"), raw.toString("base64url")],
    bytes: [raw, Buffer.from(secret)],
  };
}

export interface Scanned {
  /** The 10 recovery codes of the run, formatted and normalised. */
  codes: string[];
  handles: string[];
  /** TOTP secrets in plain (base32): since SP3 they are in no table, no file and no answer. */
  secrets: string[];
  /** Things that may appear in a session answer and nowhere else: tokens, set-up links. */
  extra: string[];
}

/** `/x/:id/y/:rest{.+}` → `/x/<id>/y/<id>`; `*` → a segment. */
const FIXED_ID = ulid(1_700_000_000_000);
function filledPath(path: string): string {
  return path
    .replace(/:[A-Za-z_]+(\{[^}]*\})?\??/g, FIXED_ID)
    .replace(/\*/g, "x")
    .replace(/\/{2,}/g, "/");
}

/**
 * Every place the server keeps or says something after the flows: every table, every file (the
 * databases, their snapshots and the journal included), the server log, the mail, and the answer
 * of every GET route under `/api/session/` and `/api/admin/` (derived from `app.routes`, so a
 * route added later is scanned without anyone listing it). Shared with the later tests of the
 * routes of §121.7–121.8 through `scanEverything`.
 */
export async function scanEverything(
  w: SfWorld,
  found: Scanned,
  extraTexts: string[] = [],
): Promise<void> {
  w.s.runtime.snapshot();
  w.s.runtime.journal.exportNow();
  const never = [...found.codes, ...found.handles, ...found.extra];
  const forms = found.secrets.map(secretForms);
  const secretTexts = forms.flatMap((f) => f.text);
  const secretBytes = forms.flatMap((f) => f.bytes);

  // 1. Every text column of every table: no code, handle or link, and no form of a secret — not
  //    even in the tables that hold it, where it is ciphertext.
  const tables = w.s.runtime.db
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .map((r) => r.name);
  for (const table of tables) {
    const dump = JSON.stringify(w.s.runtime.db.all(`SELECT * FROM "${table}"`));
    for (const s of never) expect(dump, `${table} holds ${s.slice(0, 6)}…`).not.toContain(s);
    for (const t of secretTexts) {
      expect(dump, `${table} holds a TOTP secret (${t.slice(0, 6)}…)`).not.toContain(t);
    }
  }

  // 2. Every file, the databases and the snapshots included.
  const files = filesUnder(w.s.dir);
  expect(files.some((f) => f.endsWith("lkup.db"))).toBe(true);
  expect(files.some((f) => f.endsWith("audit.db"))).toBe(true);
  for (const f of files) {
    const bytes = readFileSync(f);
    for (const s of never) {
      expect(bytes.includes(Buffer.from(s)), `${f} holds ${s.slice(0, 6)}…`).toBe(false);
    }
    for (const t of secretTexts) {
      expect(bytes.includes(Buffer.from(t)), `${f} holds a TOTP secret (${t.slice(0, 6)}…)`).toBe(
        false,
      );
    }
    for (const b of secretBytes) {
      expect(bytes.includes(b), `${f} holds the raw bytes of a TOTP secret`).toBe(false);
    }
  }

  // 3. Answers and logs: none holds any of them.
  const texts = [
    ...extraTexts,
    w.s.logs.join("\n"),
    JSON.stringify(w.s.runtime.listAudit(1000)),
    JSON.stringify(w.s.runtime.listNodes()),
    JSON.stringify(w.s.runtime.listPeople()),
    w.sent.map((m) => `${m.subject}\n${m.text}`).join("\n"),
  ];
  const everything = await w.admin.fetch("/api/export/everything.json");
  expect(everything.status).toBe(200);
  texts.push(await everything.text());
  const paths = new Set<string>();
  for (const route of w.app.routes) {
    if (route.method !== "GET") continue;
    if (!/^\/api\/(session|admin)(\/|$)/.test(route.path)) continue;
    paths.add(filledPath(route.path));
  }
  expect(paths.size, "GET routes under /api/session and /api/admin").toBeGreaterThan(20);
  for (const path of paths) {
    const res = await w.admin.fetch(path);
    texts.push(await res.text());
  }
  for (const t of texts) {
    for (const s of [...never, ...secretTexts]) expect(t).not.toContain(s);
  }
}

/** A signed-in session (the token) for a person who needs no factor. */
export async function sessionFor(
  w: SfWorld,
  who: { email: string; password: string },
): Promise<string> {
  const res = await signIn(w, who, await newDevice());
  if (typeof res.body.token !== "string")
    throw new Error(`no session: ${JSON.stringify(res.body)}`);
  return res.body.token;
}

/** A call to `/api/session/second-factor<tail>` with a session. */
export function own(
  w: SfWorld,
  token: string,
  method: string,
  tail: string,
  body?: unknown,
  opts: { ip?: string } = {},
): Promise<Answer> {
  return call(w, method, `/api/session/second-factor${tail}`, body, { token, ...opts });
}

/** A call to an admin route of the second factor with an administrator's session. */
export function adminCall(
  w: SfWorld,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  return call(w, method, path, body, { token });
}

/**
 * A passkey row written straight into the table, for tests that need passkeys as a fixture: the
 * registration route and `addPasskey` (which checks the factor, the challenge and the address)
 * have their own tests.
 */
export function seedPasskey(
  w: SfWorld,
  row: {
    id: string;
    person_id: string;
    rp_id?: string;
    public_key?: string;
    alg?: number;
    sign_count?: number;
    transports?: string[] | null;
    name?: string;
  },
): void {
  w.s.runtime.db.run(
    "INSERT INTO passkey (id, person_id, rp_id, public_key, alg, sign_count, transports, name, created_at) VALUES ($id, $p, $rp, $pk, $alg, $count, $tr, $name, $now)",
    {
      id: row.id,
      p: row.person_id,
      rp: row.rp_id ?? "plant.lan",
      pk: row.public_key ?? "pk",
      alg: row.alg ?? -7,
      count: row.sign_count ?? 0,
      tr: row.transports ? JSON.stringify(row.transports) : null,
      name: row.name ?? row.id,
      now: w.s.clock.now(),
    },
  );
}
