// Helpers for the server's sync tests: a runtime on a temporary data dir driven through
// `app.request()`, and HTTP clients around `ClientNode` from @lkup/sync with real Ed25519 keys.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Role, ulid } from "@lkup/schema";
import {
  type BootstrapResult,
  ClientNode,
  generateKeyPair,
  type KeyPair,
  nodeProofMessage,
  type PullResult,
  type PushResult,
  type RecoverReport,
  signBytes,
  testkit,
} from "@lkup/sync";
import type { Hono } from "hono";
import { type AppContext, createApp } from "../app.ts";
import type { Mailer, SmtpSettings } from "./email.ts";
import type { ImageType } from "./file-type.ts";
import { serverPolicies } from "./policies.ts";
import { SyncRuntime, type SyncRuntimeOptions } from "./runtime.ts";
import type { FetchLike, Schedule } from "./telegram.ts";

export const FIRST_INVITE = "AAAA-BBBB";
export const FINGERPRINT = "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";

export interface TestServerOptions {
  dir?: string;
  instanceKey?: KeyPair;
  instanceId?: string;
  clock?: testkit.ManualClock;
  firstInvite?: string | undefined;
  legacyEpoch?: string;
  onPersistFailure?: SyncRuntimeOptions["onPersistFailure"];
  logs?: string[];
  /** `AppContext.minClientVersion` (contracts §7). */
  minClientVersion?: string;
  /** `AppContext.offlineLimitS` (contracts §9). */
  offlineLimitS?: number;
  /** Retention window (contracts §11); default 180 days, timers off (`retention.runNow()`). */
  retentionDays?: number;
  /**
   * The fake api.telegram.org (contracts §25). Default: every call fails as if the server had no
   * internet — a test never reaches the real Telegram.
   */
  telegramFetch?: FetchLike;
  /** Timers of the Telegram send queue; default real (unref'd) timers. */
  telegramSchedule?: Schedule;
  /** Timers of the email queue (contracts §42); default real (unref'd) timers. */
  emailSchedule?: Schedule;
  /** The SMTP client (contracts §42); default nodemailer against whatever host is configured. */
  emailMailer?: (settings: SmtpSettings) => Mailer;
  /** The fake push relay (contracts §179.4); default: every call fails as if the server had no internet. */
  relayFetch?: FetchLike;
  /** Timers of the push relay's client (the wait for an ack, the back-off); default real (unref'd) timers. */
  relaySchedule?: Schedule;
  /** The address Telegram messages link to; default none. */
  publicUrl?: string;
  /** IANA zone of the seeded site; default America/Los_Angeles. */
  timezone?: string;
  /** Contracts §95.1: the seeded organization's modules; default the server's (`core`). */
  newOrgModules?: SyncRuntimeOptions["newOrgModules"];
  /** The copy lock of the backups (contracts §31); default the platform's (a pid file on Node). */
  backupLock?: import("../backup/lock.ts").TryLock;
  /** Consumers on the log follower (contracts §116.1); its timer is off, `runtime.followers.runNow()` drives it. */
  followerConsumers?: SyncRuntimeOptions["followerConsumers"];
  /** How long a restore waits for the followers to settle (review S2); default 30 s. */
  followerIdleTimeoutMs?: number;
  /** The webhooks' network, timers and timeout (contracts §116.10); default the real ones. */
  webhooks?: SyncRuntimeOptions["webhooks"];
  /** The single sign-on client's network (contracts §120.4): the fake IdP's `fetch` (`sso-testkit.ts`); default the real one. */
  sso?: SyncRuntimeOptions["sso"];
  /** The automations' clock (contracts §119.10); default manual: no timer, tests call `automations.runNow()` and `pumpNow()`. */
  automations?: SyncRuntimeOptions["automations"];
  /** `AppContext.serverInfo` (the certificate's names and the port: the origins `/api/mcp` accepts, §123.3); default none. */
  serverInfo?: AppContext["serverInfo"];
  /** `AppContext.clientIp`: the peer address of a request for the audit log and the address limit; default none. */
  clientIp?: AppContext["clientIp"];
  /** The restore's crash points (contracts §128.4); a test throws `SimulatedCrash` from it. */
  restoreFault?: SyncRuntimeOptions["restoreFault"];
  /** `AppContext.listScanMax`: the ids a filtered REST page walks at most (contracts §123.5 (d)); default the real figure. */
  listScanMax?: AppContext["listScanMax"];
}

/** What a test server's Telegram client gets without a fake: no network at all. */
export const NO_NETWORK: FetchLike = async () => {
  throw new TypeError("fetch failed: no network in tests");
};

export interface TestServer {
  dir: string;
  instanceId: string;
  instanceKey: KeyPair;
  clock: testkit.ManualClock;
  runtime: SyncRuntime;
  app: Hono;
  logs: string[];
  /** Closes the runtime and opens a fresh one on the same data dir (a restart). */
  reopen(): Promise<TestServer>;
  close(): void;
  /** Closes and deletes the data dir. */
  destroy(): void;
}

/**
 * The servers that share one data directory (a `reopen()` is a second one on the same files).
 * The directory goes with the last of them: a test that destroys the first before the restarted one
 * would delete files the restarted server still has open, which Windows refuses (EBUSY).
 */
const serversOnDir = new Map<string, Set<symbol>>();

export async function createTestServer(opts: TestServerOptions = {}): Promise<TestServer> {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "lkup-sync-"));
  const self = Symbol("server");
  const sharing = serversOnDir.get(dir) ?? new Set<symbol>();
  sharing.add(self);
  serversOnDir.set(dir, sharing);
  const instanceKey = opts.instanceKey ?? (await generateKeyPair());
  const instanceId = opts.instanceId ?? ulid();
  const clock = opts.clock ?? new testkit.ManualClock(Date.now());
  const logs = opts.logs ?? [];
  const runtime = await SyncRuntime.open({
    dataDir: dir,
    instanceId,
    instanceKey,
    policies: serverPolicies(),
    legacyEpoch: opts.legacyEpoch,
    firstInvite: "firstInvite" in opts ? opts.firstInvite : FIRST_INVITE,
    newOrgModules: opts.newOrgModules,
    clock,
    log: (m) => logs.push(m),
    onPersistFailure:
      opts.onPersistFailure ??
      ((err) => {
        throw err;
      }),
    journalIntervalMs: 0,
    followerIntervalMs: 0,
    followerConsumers: opts.followerConsumers,
    followerIdleTimeoutMs: opts.followerIdleTimeoutMs,
    webhooks: opts.webhooks,
    sso: opts.sso,
    automations: opts.automations ?? { tickMs: 0, firstTickMs: 0 },
    retentionDays: opts.retentionDays,
    retentionIntervalMs: 0,
    // Contracts §121.6: no minute timer in tests (`runtime.factorNotices.sweep()`).
    factorSweepIntervalMs: 0,
    notify: {
      telegramFetch: opts.telegramFetch ?? NO_NETWORK,
      telegramPoll: false,
      telegramSchedule: opts.telegramSchedule,
      emailSchedule: opts.emailSchedule,
      emailMailer: opts.emailMailer,
      relayFetch: opts.relayFetch ?? NO_NETWORK,
      relaySchedule: opts.relaySchedule,
      publicUrl: opts.publicUrl ?? null,
      overdueIntervalMs: 0,
    },
    // Contracts §24: no 10-minute timer in tests; the generator still runs at start and after
    // schedule ops (`runtime.pm.settled()` waits for it, `runtime.pm.runNow()` forces a run).
    pmIntervalMs: 0,
    timezone: opts.timezone ?? "America/Los_Angeles",
    // Contracts §31: no backup timer in tests (`runtime.backups.runNow()`).
    backups: { intervalMs: 0, tryLock: opts.backupLock },
    restoreFault: opts.restoreFault,
  });
  const app = createApp({
    version: "0.1.0-test",
    schemaVersion: 1,
    instanceId,
    epoch: () => runtime.epoch,
    fingerprint: FINGERPRINT,
    mode: "authority",
    web: null,
    sync: runtime,
    sseKeepAliveMs: 50,
    minClientVersion: opts.minClientVersion,
    offlineLimitS: opts.offlineLimitS,
    serverInfo: opts.serverInfo,
    clientIp: opts.clientIp,
    listScanMax: opts.listScanMax,
  });
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    runtime.close();
  };
  return {
    dir,
    instanceId,
    instanceKey,
    clock,
    runtime,
    app,
    logs,
    async reopen() {
      close();
      return createTestServer({ ...opts, dir, instanceKey, instanceId, clock, logs });
    },
    close,
    destroy() {
      close();
      sharing.delete(self);
      if (sharing.size > 0) return;
      serversOnDir.delete(dir);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A node proof (contracts §128.3) as the device's own app makes it, on the test server's clock
 * (a `ClientNode` reads the machine's): what a sign-in that re-binds the device must carry.
 * `at` and `nodeId` are for the tests that sign it wrong.
 */
export async function nodeProofFor(
  server: Pick<TestServer, "clock" | "instanceId">,
  keys: KeyPair,
  nodeId: string,
  over: { at?: number; instanceId?: string } = {},
): Promise<{ at: number; sig: string }> {
  const at = over.at ?? server.clock.now();
  const message = nodeProofMessage(over.instanceId ?? server.instanceId, nodeId, at);
  return { at, sig: await signBytes(keys.privateKey, message) };
}

export interface TestClient {
  /** The server the client talks to; reassign after `reopen()`. */
  server: TestServer;
  node: ClientNode;
  token: string;
  person_id: string;
  role: Role;
  site_ids: readonly string[];
  headers(extra?: Record<string, string>): Record<string, string>;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  /** Push the outbox, then pull (or bootstrap / recover when needed), like the app's sync loop. */
  sync(): Promise<SyncOutcome>;
}

export interface SyncOutcome {
  push?: PushResult;
  pull?: PullResult;
  boot?: BootstrapResult;
  recovered?: RecoverReport;
}

export async function pairClient(
  server: TestServer,
  code: string,
  kind: "phone" | "browser" | "station" = "phone",
  label = "test phone",
): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({ node_id: ulid(), keys, policies: serverPolicies().policies });
  const res = await server.app.request("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind, label },
    }),
  });
  if (res.status !== 200) throw new Error(`pair failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as {
    token: string;
    person_id: string;
    role: Role;
    site_ids: string[];
  };
  node.signIn(body.person_id);
  return clientFor(server, node, body);
}

export function clientFor(
  server: TestServer,
  node: ClientNode,
  session: { token: string; person_id: string; role: Role; site_ids: readonly string[] },
): TestClient {
  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({
    Authorization: `Bearer ${session.token}`,
    "Content-Type": "application/json",
    ...extra,
  });
  const doFetch = async (path: string, init: RequestInit = {}): Promise<Response> =>
    client.server.app.request(path, { ...init, headers: headers(init.headers as never) });
  const json = async <T>(res: Response): Promise<T> => {
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  };
  const client: TestClient = {
    server,
    node,
    token: session.token,
    person_id: session.person_id,
    role: session.role,
    site_ids: session.site_ids,
    headers,
    fetch: doFetch,
    async sync() {
      const out: SyncOutcome = {};
      const ops = node.pendingOps();
      let epochChanged = false;
      if (ops.length > 0) {
        const res = await doFetch("/sync/push", {
          method: "POST",
          body: JSON.stringify({ epoch: node.epoch ?? undefined, ops }),
        });
        if (res.status === 409) epochChanged = true;
        else {
          out.push = await json<PushResult>(res);
          node.applyPushResponse(out.push);
        }
      }
      if (node.epoch !== null && !epochChanged) {
        const res = await doFetch(`/sync/pull?since=${node.confirmed_seq}&cursor=${node.cursor}`);
        if (res.status !== 409) {
          out.pull = await json<PullResult>(res);
          if (!node.applyPull(out.pull).epochChanged) return out;
        }
      }
      let boot = await json<BootstrapResult>(await doFetch("/sync/bootstrap"));
      if (node.applyBootstrap(boot).epochChanged) {
        const payload = node.detectEpochChange(boot.epoch, boot.epochs);
        if (payload) {
          out.recovered = await json<RecoverReport>(
            await doFetch("/sync/recover", { method: "POST", body: JSON.stringify(payload) }),
          );
          node.applyRecoverReport(out.recovered);
        }
        node.clearReplica();
        boot = await json<BootstrapResult>(await doFetch("/sync/bootstrap"));
        node.applyBootstrap(boot);
      }
      out.boot = boot;
      return out;
    },
  };
  return client;
}

/** Admin creates a person with a role and hands back an invite code for them. */
export async function inviteFor(
  admin: TestClient,
  name: string,
  role: Role,
  siteId?: string,
): Promise<{ person_id: string; code: string }> {
  const created = await admin.fetch("/api/admin/people", {
    method: "POST",
    body: JSON.stringify({ name, role, site_id: siteId }),
  });
  if (created.status !== 201) throw new Error(`people: ${created.status} ${await created.text()}`);
  const { person_id } = (await created.json()) as { person_id: string };
  const invited = await admin.fetch("/api/admin/invites", {
    method: "POST",
    body: JSON.stringify({ person_id }),
  });
  if (invited.status !== 201) throw new Error(`invites: ${invited.status} ${await invited.text()}`);
  const { code } = (await invited.json()) as { code: string };
  return { person_id, code };
}

/** The seeded site's id (the only site on a fresh server). */
export function mainSiteId(server: TestServer): string {
  const site = server.runtime.defaultSiteId();
  if (!site) throw new Error("no site seeded");
  return site;
}

export function woPayload(siteId: string, now: number, extra: Record<string, unknown> = {}) {
  return {
    site_id: siteId,
    title: "Pump leaking",
    type: "corrective",
    status: "open",
    priority: "medium",
    created_at: now,
    updated_at: now,
    ...extra,
  };
}

const ascii = (text: string): number[] => Array.from(text, (ch) => ch.charCodeAt(0));

/** An ISO-BMFF `ftyp` box: the major brand, a zero minor version, the compatible brands. */
export function ftyp(major: string, ...compatible: string[]): Uint8Array<ArrayBuffer> {
  const size = 16 + 4 * compatible.length;
  return Uint8Array.from([
    0,
    0,
    0,
    size,
    ...ascii("ftyp"),
    ...ascii(major),
    0,
    0,
    0,
    0,
    ...compatible.flatMap(ascii),
  ]);
}

const IMAGE_HEADERS: Record<ImageType, Uint8Array<ArrayBuffer>> = {
  "image/jpeg": Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]),
  "image/png": Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/gif": Uint8Array.from(ascii("GIF89a")),
  "image/webp": Uint8Array.from([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")]),
  "image/heic": ftyp("heic", "mif1", "heic"),
  "image/heif": ftyp("mif1", "mif1", "msf1"),
  "image/avif": ftyp("avif", "mif1", "miaf"),
};

/**
 * Bytes that start with the signature of `type` (contracts §130: the server decides a photo's type
 * from its bytes), then `fill` up to `length` — never shorter than the signature itself.
 */
export function imageBytes(type: ImageType, length = 64, fill = 7): Uint8Array<ArrayBuffer> {
  const header = IMAGE_HEADERS[type];
  const bytes = new Uint8Array(Math.max(length, header.length)).fill(fill);
  bytes.set(header);
  return bytes;
}

/** A real 1x1 PNG. */
export const PNG_1X1: Uint8Array<ArrayBuffer> = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (ch) => ch.charCodeAt(0),
);
