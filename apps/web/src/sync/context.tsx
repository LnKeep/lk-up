// React binding of the client node and the sync loop: `SyncProvider` opens the client database,
// loads the `PersistentClientNode`, checks the session and runs the `SyncLoop`; `useSync()` gives
// pages the state, the node and the actions (sign in / out, write, retry, discard, sync now).
//
// Phase 1 tails: the node, the loop and `last_contact_at` read the `CorrectedClock` (§8); a
// `426 client_too_old` or a too-old `min_client_version` in the health poll sets `updateRequired`
// (§7); the device is `locked` after the server's offline limit without contact (§9); a
// `403 node_forgotten` wipes the database and the person keys and shows the notice on `/sign-in`
// (§10); confirmed ops older than the retention are pruned once a day (§11); the database is
// opened with the outbox cipher over the person key store (§12). Phase 2a: `write(input, { blob })`
// queues an attached photo with its op, and the loop uploads it after the push (§23); the
// documents kept on this device go with the replica on sign-out and on a wipe (§27).

import { useLingui } from "@lingui/react/macro";
import {
  type ClientDb,
  type ClientDbBackend,
  META,
  MemoryClientDb,
  type OpenWaiting,
  openClientDb,
  PersistentClientNode,
  type QueuedBlob,
} from "@lkup/db-client";
import { hasNativeBackground } from "@lkup/mobile";
import {
  type ClockSource,
  changeReasonNeed,
  hasChangeReason,
  type LocalWrite,
  type Op,
  type Payload,
  type PolicyRegistry,
  type ReasonNeed,
  schemaRegistry,
  withChangeReason,
} from "@lkup/sync";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChangeReasonDialog } from "../components/ChangeReasonDialog.tsx";
import { clearDocCache } from "../lib/doc-cache.ts";
import { onUpdateRequired, type UpdateRequired } from "../lib/health.ts";
import { releaseNotifyService } from "../lib/notify-service.ts";
import { isNativeShell } from "../lib/server.ts";
import { clearSessionToken, getSessionToken, setSessionToken } from "../lib/session.ts";
import {
  isSsoReturnTo,
  newTabSecret,
  SsoCancelled,
  type SsoFlowRecord,
  type SsoPurpose,
  tabBinding,
  writeSsoFlow,
} from "../lib/sso.ts";
import { runSsoSheet, SsoSheetError, ssoAppAvailable } from "../lib/sso-native.ts";
import {
  isStationDevice,
  readStationInfo,
  type StationSignIn,
  setStationDevice,
  stationSignOut,
  writeStationInfo,
} from "../lib/station.ts";
import type { PasskeyRequestOptions } from "../lib/webauthn.ts";
import { notifyRoundListeners, startBackgroundSync } from "./background.ts";
import { CorrectedClock } from "./clock.ts";
import { createPersonKeyStore, outboxCipher, type PersonKeyStore } from "./keys.ts";
import { browserLive } from "./live.ts";
import {
  type BlobOutcome,
  type LiveFactory,
  SyncLoop,
  type SyncOutcome,
  type SyncState,
} from "./loop.ts";
import { browserNotifyOpen, type NotifyOpen } from "./notify-live.ts";
import {
  type AccessTicket,
  type BlobTransport,
  type EnrollResult,
  type EnrollSetup,
  type FactorRequest,
  HttpSyncTransport,
  isBlobTransport,
  isSignInStep,
  isSsoLinked,
  isSyncError,
  minClientVersionOf,
  type NodeKind,
  type NodeProof,
  type PairRequest,
  type PairResult,
  type SessionInfo,
  type SessionTransport,
  type SignInStep,
  type SsoLinkProof,
  type StationInfo,
  SyncError,
  type SyncTransport,
} from "./transport.ts";

/** Injection points, mainly for tests: a memory database, an in-process transport, no live channel. */
export interface SyncRuntime {
  db?: ClientDb;
  /** With the blob endpoints (`BlobTransport`) queued photos are uploaded too (§23). */
  transport?: SyncTransport & SessionTransport & Partial<BlobTransport>;
  /** Defaults to the real matrix (`schemaRegistry()` from `@lkup/sync`). */
  policies?: PolicyRegistry;
  /** `null` = no live channel (timer only). Default: WebSocket, then SSE. */
  live?: LiveFactory | null;
  /**
   * How the shell opens the notification stream (contracts §175); `null` = none. Default: the real
   * one, unless `live` is `null`: a runtime without live channels has no stream either.
   */
  notify?: NotifyOpen | null;
  timerMs?: number;
  nodeKind?: NodeKind;
  label?: string;
  /** The node's physical clock (tests use a manual one). Default: `CorrectedClock` (§8). */
  clock?: ClockSource;
  /** Where the outbox keys live (§12). Default: IndexedDB / secure storage / memory. */
  keyStore?: PersonKeyStore;
}

export interface StorageInfo {
  backend: ClientDbBackend;
  persistent: boolean;
  fallbackReason: string | null;
  /** Queue rows the database could not decrypt at load (§12); shown on `/sync`. */
  unreadable: number;
}

/**
 * How the opening of the local database is going (contracts §125.3). Quiet until `openClientDb`
 * says it is taking long (4 s, then after each failed attempt): the splash then offers the way out.
 */
export interface OpeningState {
  slow: boolean;
  /** Attempts that have failed so far. */
  attempts: number;
  /** The last phase `openClientDb` reported; null while it is quiet. */
  reason: OpenWaiting["reason"] | null;
}

const QUIET_OPENING: OpeningState = { slow: false, attempts: 0, reason: null };

/** Thrown by `write()` and `retry()` while the device is locked (§9). */
export class OfflineLockedError extends Error {
  readonly code = "offline_locked";
  constructor() {
    super("offline_locked");
    this.name = "OfflineLockedError";
  }
}

/**
 * Contracts §108.10: thrown by `write`, `writeMany` and `retry` when a change needs a reason for
 * electronic records mode and the person cancelled the dialog; nothing was written. The message
 * is in the person's language (the provider words it).
 */
export class ChangeReasonCancelledError extends Error {
  readonly code = "change_reason_cancelled";
  constructor(message: string) {
    super(message);
    this.name = "ChangeReasonCancelledError";
  }
}

export const FORGOTTEN_NOTICE_KEY = "lkup.forgotten_notice";
/** How many unsent changes the removed person's device discarded, for the notice (contracts §127.5). */
export const REMOVED_COUNT_KEY = "lkup.person_removed_count";

/** What `write` may carry besides the op. */
export interface WriteOptions {
  /** Bytes the op names (an `attachment_link` append): queued with it in one transaction (§23). */
  blob?: QueuedBlob;
  /** Contracts §108.10: the reason for the change, asked already (else the dialog asks). */
  reason?: string;
}

/** What `writeMany` may carry besides the ops. */
export interface WriteManyOptions {
  /**
   * Bytes the ops name (a photo or signature answer: the `attachment_link` append and the
   * `checklist_result` naming the same hash, contracts §53): queued in the same transaction.
   */
  blobs?: readonly QueuedBlob[];
  /** Contracts §108.10: the reason for the change, asked already (else the dialog asks). */
  reason?: string;
}

export interface SyncContextValue {
  /** True once the database is open and the node loaded. */
  ready: boolean;
  /** Why the runtime could not start (database error); the app cannot work without it. */
  error: string | null;
  /** The opening of the local database, while `ready` is false (contracts §125.3). */
  opening: OpeningState;
  node: PersistentClientNode | null;
  loop: SyncLoop | null;
  state: SyncState;
  storage: StorageInfo | null;
  /** A session token exists and the node has an active person. */
  signedIn: boolean;
  personId: string | null;
  /** Bumps on every node or loop change so consumers re-render. */
  version: number;
  /** The server needs a newer app (§7): the shell shows "Update required" instead of content. */
  updateRequired: UpdateRequired | null;
  /** Offline longer than the server's limit (§9): the shell shows "Sign in online to continue". */
  locked: boolean;
  /** Seconds of the server's offline limit, `0` = none (§9). */
  offlineLimitS: number;
  /** Milliseconds the server is ahead of this device's clock (§8); `0` until the first response. */
  clockOffsetMs: number;
  /** Contracts §175: opens the notification stream for the banner host; null = no stream here. */
  notifyLive: NotifyOpen | null;
  /**
   * Set after a wipe (§10): `forgotten` by an administrator, or `revoked` — a revoked node with
   * nothing left to push starts over too, since its key can never pair again. `/sign-in` shows the
   * notice until the next sign-in.
   */
  forgottenNotice: SignInNotice | null;
  /**
   * With the `person_removed` notice: how many changes made on this device had not reached the
   * server and were discarded with the person's session (contracts §127.5); 0 otherwise.
   */
  discardedCount: number;
  dismissForgottenNotice(): void;
  /** Ops waiting on this device: the active queue plus sealed ones (§10 header, §13 budget). */
  pendingCount(): number;
  /** `GET /api/session` now: refreshes `last_contact_at` / the limit; `401` signs out. */
  checkConnection(): Promise<void>;
  signIn(code: string): Promise<void>;
  /**
   * Plan 5.5: `POST /api/sign-in` with a login and a password on this device's node. Resolves
   * `null` once signed in, or the `SignInStep` (contracts §121.5) when the person needs a second
   * step: nothing is signed in then, the page takes the step with `signInFactor` / `signInEnroll`
   * and ends with `finishSignIn`.
   */
  signInWithPassword(login: string, password: string): Promise<SignInStep | null>;
  /** Contracts §121.5: the factor step; the session (not applied yet) or the set-up step. */
  signInFactor(req: FactorRequest): Promise<PairResult | SignInStep>;
  /** Contracts §121.10: the challenge a passkey signs for the half session at this page's host. */
  signInPasskeyOptions(factorToken: string, rpId: string): Promise<PasskeyRequestOptions>;
  /** Contracts §121.5: a new authenticator's secret and link for a half session in a set-up. */
  signInEnroll(factorToken: string): Promise<EnrollSetup>;
  /** Contracts §121.5: the first code of the new authenticator; the session (not applied yet) and the recovery codes. */
  signInEnrollConfirm(factorToken: string, code: string): Promise<EnrollResult>;
  /** Signs in with a session the server handed out (`applyPair`); the sign-in page calls it last. */
  finishSignIn(res: PairResult): Promise<void>;
  /**
   * Contracts §120.12: starts single sign-on in this tab — makes `tab_secret` (WebCrypto), sends only
   * its SHA-256 with this device's node (`sign_in`) or one's own proof (`link`, B2's dialog), keeps
   * `lkup.sso_flow` in `sessionStorage` and sends the tab to the provider (`location.assign`). Rejects
   * with the server's `SyncError` (`sso_off`, `sso_wrong_origin`, `busy`, the node codes, the link's
   * proof) and navigates nowhere then. `returnTo` is `/` or a person page, picked by the caller.
   * Contracts §120.14: in the iPhone app with the `LkUpAuth` plugin available (sign-in only) it starts with
   * `client: "app"`, runs the system sheet, posts the intercepted address to `/api/sso/app-callback` and
   * signs in before it resolves; nothing is stored. A closed sheet rejects with `SsoCancelled`; a sheet
   * that failed with `SyncError(0, "sso_sheet_failed")`.
   */
  startSso(
    purpose: SsoPurpose,
    returnTo: string | undefined,
    extra: { name: string; proof?: SsoLinkProof },
  ): Promise<void>;
  /**
   * Contracts §120.12: finishes the flow the return page took from `lkup.sso_flow` with the ticket
   * from the fragment. A sign-in is applied through `applyPair`, exactly as a password sign-in
   * (`"signed_in"`); a link signs nobody in (`"linked"`). Rejects with the server's `SyncError`
   * (`sso_refused`, `no_access`, `not_linked`, …).
   */
  finishSso(ticket: string, flow: SsoFlowRecord): Promise<"signed_in" | "linked">;
  /**
   * Contracts §26: asks an administrator for access with this device's node and the name the
   * person typed; the caller keeps the ticket (and polls with it) until the request is decided.
   */
  requestAccess(name: string, note?: string): Promise<AccessTicket>;
  /**
   * One poll of a request (contracts §26). On the first poll after the approval the device is
   * signed in exactly as by `signIn` and the answer is `"approved"`.
   */
  pollAccess(
    ticket: Pick<AccessTicket, "request_id" | "poll_token">,
  ): Promise<"pending" | "approved" | "rejected" | "expired" | "claimed">;
  /** Contracts §32: withdraws the request on the server (the caller forgets it either way). */
  cancelAccess(ticket: Pick<AccessTicket, "request_id" | "poll_token">): Promise<void>;
  signOut(mode: "keep" | "discard"): Promise<void>;
  /**
   * The phone forgets the server it trusted (its pinned certificate, or the server altogether,
   * on `/connect`): the session token belongs to that server and must never reach the next one
   * the person trusts. Drops the token locally like `node_changed` — the replica and the queue
   * stay for the sign-in on the server trusted next — and `/sign-in` says why. No request is
   * made: the server being forgotten is not trusted to receive anything. Call it before the pin
   * is cleared.
   */
  forgetServer(): void;
  /** One round now; failed photos are tried again at once (their back-off is cleared). */
  syncNow(): Promise<SyncOutcome>;
  /** One pass over the queued photos now (§23); joins a pass in progress; never rejects. */
  uploadBlobs(): Promise<BlobOutcome>;
  write(input: LocalWrite, opts?: WriteOptions): Promise<Op>;
  /**
   * Several writes as one unit (contracts §37: a replacement; §53: a photo or signature answer
   * with its bytes): queued in one transaction, one sync round after the last — the screen never
   * waits on a round between two halves of one change.
   */
  writeMany(inputs: readonly LocalWrite[], opts?: WriteManyOptions): Promise<Op[]>;
  retry(opId: string, payload: Payload): Promise<Op>;
  discard(opId: string): Promise<void>;
  /**
   * Contracts §108.10: whether these writes need a reason for electronic records mode (the
   * authority's own rule over this device's view) and carry none.
   */
  changeReasonNeeded(inputs: readonly LocalWrite[]): boolean;
  /** Contracts §108.10: asks «Reason for change» once; null when the person cancels. */
  askChangeReason(): Promise<string | null>;
  /**
   * Contracts §90: this device is a shared station (an administrator made it one); signed out it
   * shows `/station` instead of `/sign-in`.
   */
  stationDevice: boolean;
  /** Contracts §90: the station's site, mode and idle time while a person is signed in on it. */
  station: StationInfo | null;
  /** Signs the person of a PIN sign-in in on this node (contracts §90). */
  adoptStationSession(res: StationSignIn): Promise<void>;
  /**
   * Contracts §139.5: hears every background sync round once it ended (`ok`: it went through);
   * returns the unsubscribe. Absent outside the provider (a test context). Contracts §176: a
   * listener may return a promise; the OS task is not ended (`complete`) before every one settled.
   */
  onBackgroundRound?: (listener: (ok: boolean) => void | Promise<void>) => () => void;
  /**
   * Ends the station's person (contracts §90): what they wrote is pushed first while the server
   * answers (a few seconds at most), the session ends on the server with the reason, and the
   * device seals their queue and drops the replica — the next person sees nothing of theirs.
   */
  endStationSession(reason: "button" | "idle"): Promise<void>;
  /** The server says this device is no station (any more): `/sign-in` again. */
  leaveStationMode(): void;
}

const SyncContext = createContext<SyncContextValue | null>(null);

/** The stream opener the shell gets (contracts §175): the runtime's, else the real one. */
function notifyOpenOf(runtime: SyncRuntime | undefined): NotifyOpen | null {
  if (runtime?.notify !== undefined) return runtime.notify;
  return runtime?.live === null ? null : browserNotifyOpen;
}

interface Runtime {
  db: ClientDb;
  node: PersistentClientNode;
  transport: SyncTransport & SessionTransport & Partial<BlobTransport>;
  loop: SyncLoop;
  clock: ClockSource;
  keyStore: PersonKeyStore;
  /** Wipes and restarts the runtime (§10); idempotent. */
  forget(): Promise<void>;
}

const IDLE_STATE: SyncState = {
  syncing: false,
  lastSyncAt: null,
  pending: 0,
  live: "off",
  lastError: null,
  epoch: null,
  lastRecovery: null,
  blobs: 0,
  blobError: null,
  lastPush: null,
};

/** Contracts §90: how long a station's sign-out waits for the person's last push. */
const STATION_FLUSH_MS = 4000;
/** Contracts §90: how long a PIN sign-in waits for the sign-out before it (see `stationLeaving`). */
const STATION_LEAVE_WAIT_MS = 10_000;
/** How often `locked` is re-evaluated without any other change. */
const LOCK_CHECK_MS = 60_000;
/** The retention pass (§11) while the app runs; `open()` runs one at start. */
const PRUNE_MS = 24 * 60 * 60 * 1000;

/** What this device calls itself: the node's label, and the default name of a new passkey. */
export function deviceLabel(): string {
  const nav = globalThis.navigator as
    | (Navigator & { userAgentData?: { platform?: string } })
    | undefined;
  const platform = nav?.userAgentData?.platform || nav?.platform || "";
  const kind = isNativeShell() ? "Phone" : "Browser";
  return platform ? `${kind} · ${platform}` : kind;
}

function offlineLimitOf(node: PersistentClientNode): number {
  const limit = Number(node.meta(META.offline_limit_s) ?? 0);
  return Number.isFinite(limit) && limit > 0 ? limit : 0;
}

/**
 * Locked when signed in, the server set a limit and the last contact is older than it (§9). A
 * database without `last_contact_at` (written before this version) is not locked: the running
 * loop stamps it on the first contact.
 */
function isLocked(node: PersistentClientNode, now: number): boolean {
  const limit = offlineLimitOf(node);
  const last = Number(node.meta(META.last_contact_at));
  if (limit === 0 || !Number.isFinite(last) || last <= 0) return false;
  return now - last > limit * 1000;
}

export type WipeReason = "forgotten" | "revoked";

/**
 * Why /sign-in shows a notice: the device was wiped (`WipeReason`), or `node_changed` — the
 * session belonged to another node than the one this database holds (a fresh database under an
 * old token: storage reset, the memory fallback), so the server refused what this node signed
 * (§34). Nothing was wiped then; the person's queue waits for the sign-in that pairs this node.
 * `server_forgotten`: the person forgot the server's certificate or the server itself on
 * `/connect`, and the session stayed behind with it (`forgetServer`); nothing was wiped either.
 * `person_removed`: an administrator removed the person (contracts §127.5): the device signed them
 * out and discarded their copy of the plant's data and what they had not sent; the node stays.
 */
export type SignInNotice = WipeReason | "node_changed" | "server_forgotten" | "person_removed";

function readForgottenNotice(): SignInNotice | null {
  try {
    const v = globalThis.localStorage?.getItem(FORGOTTEN_NOTICE_KEY);
    if (v === "node_changed" || v === "server_forgotten" || v === "person_removed") return v;
    // "1" is how the notice was stored before revoked nodes wiped too.
    return v === "revoked" ? "revoked" : v === "1" || v === "forgotten" ? "forgotten" : null;
  } catch {
    return null;
  }
}

function writeForgottenNotice(reason: SignInNotice | null): void {
  try {
    if (reason) globalThis.localStorage?.setItem(FORGOTTEN_NOTICE_KEY, reason);
    else globalThis.localStorage?.removeItem(FORGOTTEN_NOTICE_KEY);
  } catch {
    // storage blocked: the in-memory flag still shows the notice this session
  }
}

function readRemovedCount(): number {
  try {
    const n = Number(globalThis.localStorage?.getItem(REMOVED_COUNT_KEY));
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeRemovedCount(n: number): void {
  try {
    if (n > 0) globalThis.localStorage?.setItem(REMOVED_COUNT_KEY, String(n));
    else globalThis.localStorage?.removeItem(REMOVED_COUNT_KEY);
  } catch {
    // storage blocked: the in-memory count still shows this session
  }
}

/** A `401` that says the person is gone (contracts §127.4): the device signs them out and discards. */
export function isPersonRemoved(e: unknown): boolean {
  return isSyncError(e, "unauthorized") && e.status === 401 && e.body?.reason === "person_removed";
}

interface TransportHooks {
  /** After every successful authenticated response (pair, session, push, pull, bootstrap, recover). */
  onContact(): Promise<void>;
  /**
   * Every failure of any call, before it propagates. `who` is the person signed in when the call
   * began (contracts §127.5: a late answer for a person who has since left the device is not
   * about whoever is signed in now).
   */
  onError(e: unknown, who: string | null): void;
  /** The person signed in on the node now. */
  activePerson(): string | null;
}

/**
 * The node's proof for a call that opens a session (contracts §128.3), made for this server: the
 * instance id comes from `/api/health` first. No health (the server is away): no proof — the call
 * fails on its own, and a re-bind that still gets through is refused by the server (426).
 */
async function nodeProofFor(rt: Runtime): Promise<NodeProof | undefined> {
  const instanceId = await rt.transport.instanceId().catch(() => null);
  if (instanceId === null) return undefined;
  return rt.node.node.nodeProof(instanceId);
}

/**
 * Wraps a transport so the provider sees every authenticated success (→ `last_contact_at`, §9)
 * and every failure (→ `node_forgotten` §10, `client_too_old` §7), whatever transport a test
 * injected. `signOut` reports failures only: it is not a contact that keeps a device unlocked.
 * The blob endpoints (§23) are passed through the same way when the base has them.
 */
function observeTransport(
  base: SyncTransport & SessionTransport & Partial<BlobTransport>,
  hooks: TransportHooks,
): SyncTransport & SessionTransport & Partial<BlobTransport> {
  const wrap =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      let result: R;
      const who = hooks.activePerson();
      try {
        result = await fn(...args);
      } catch (e) {
        hooks.onError(e, who);
        throw e;
      }
      await hooks.onContact();
      return result;
    };
  const blobs: Partial<BlobTransport> = isBlobTransport(base)
    ? {
        hasBlob: wrap((sha) => base.hasBlob(sha)),
        putBlob: wrap((sha, bytes, mime) => base.putBlob(sha, bytes, mime)),
      }
    : {};
  return {
    ...blobs,
    push: wrap((epoch, ops) => base.push(epoch, ops)),
    pull: wrap((since, cursor) => base.pull(since, cursor)),
    bootstrap: wrap(() => base.bootstrap()),
    recover: wrap((payload) => base.recover(payload)),
    instanceId: () => base.instanceId(),
    pair: wrap((req) => base.pair(req)),
    signInWithPassword: wrap((req) => base.signInWithPassword(req)),
    signInFactor: wrap((req) => base.signInFactor(req)),
    signInPasskeyOptions: wrap((req) => base.signInPasskeyOptions(req)),
    signInEnroll: wrap((req) => base.signInEnroll(req)),
    signInEnrollConfirm: wrap((req) => base.signInEnrollConfirm(req)),
    ssoStart: wrap((req) => base.ssoStart(req)),
    ssoLinkStart: wrap((req) => base.ssoLinkStart(req)),
    ssoFinish: wrap((req) => base.ssoFinish(req)),
    ssoAppCallback: wrap((req) => base.ssoAppCallback(req)),
    requestAccess: wrap((req) => base.requestAccess(req)),
    pollAccess: wrap((ticket) => base.pollAccess(ticket)),
    cancelAccess: wrap((ticket) => base.cancelAccess(ticket)),
    session: wrap(() => base.session()),
    async signOut() {
      const who = hooks.activePerson();
      try {
        await base.signOut();
      } catch (e) {
        hooks.onError(e, who);
        throw e;
      }
    },
  };
}

export interface SyncProviderProps {
  runtime?: SyncRuntime;
  children: ReactNode;
}

export function SyncProvider({ runtime, children }: SyncProviderProps) {
  const [rt, setRt] = useState<Runtime | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<OpeningState>(QUIET_OPENING);
  const [hasToken, setHasToken] = useState<boolean>(() => getSessionToken() !== null);
  const [version, setVersion] = useState(0);
  const [updateRequired, setUpdateRequired] = useState<UpdateRequired | null>(null);
  const [forgottenNotice, setForgottenNotice] = useState<SignInNotice | null>(readForgottenNotice);
  const [discardedCount, setDiscardedCount] = useState<number>(readRemovedCount);
  const [stationDevice, setStationDeviceState] = useState<boolean>(isStationDevice);
  const [station, setStation] = useState<StationInfo | null>(() =>
    getSessionToken() !== null && isStationDevice() ? readStationInfo() : null,
  );
  /** Bumped by a wipe (§10): the runtime is opened again on the same database → a new node id. */
  const [generation, setGeneration] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  const runtimeRef = useRef(runtime);
  /**
   * Contracts §90: the sign-out of a station's person that is still running (it seals a queue and
   * drops a replica). A PIN typed meanwhile — the device has just become a station — waits for it:
   * its last step used to land after the new sign-in and take the station's frame away.
   */
  const stationLeaving = useRef<Promise<void> | null>(null);
  runtimeRef.current = runtime;
  /** The database survives a wipe and re-open; only the node is rebuilt. */
  const dbRef = useRef<ClientDb | null>(null);
  const keyStoreRef = useRef<PersonKeyStore | null>(null);
  const clockRef = useRef<ClockSource | null>(null);

  useEffect(() => onUpdateRequired((u) => setUpdateRequired(u)), []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `generation` re-opens the runtime after a wipe (§10)
  useEffect(() => {
    let cancelled = false;
    let loop: SyncLoop | null = null;
    let unsubscribe: (() => void) | null = null;
    const timers: ReturnType<typeof setInterval>[] = [];
    const opts = runtimeRef.current ?? {};
    (async () => {
      if (keyStoreRef.current === null) {
        keyStoreRef.current = opts.keyStore ?? createPersonKeyStore();
      }
      if (clockRef.current === null) clockRef.current = opts.clock ?? new CorrectedClock();
      const keyStore = keyStoreRef.current;
      const clock = clockRef.current;
      let db = dbRef.current;
      if (db === null) {
        // The cipher asks the database it serves whether a person has sealed rows before it ever
        // makes a key for a write (§12); until the database is open, assume they do.
        let sealedIn: ClientDb | null = null;
        const hasSealedRows = (personId: string) =>
          sealedIn ? sealedIn.hasSealedRows(personId) : Promise.resolve(true);
        const openingStarted = Date.now();
        let openingSlow: OpenWaiting | null = null;
        const opened =
          opts.db ??
          (await openClientDb({
            cipher: outboxCipher(keyStore, hasSealedRows),
            // Support reads the browser console: a memory database means nothing survives a
            // reload, and a token from before it names another node (§34).
            onFallback: (reason) =>
              console.warn(`LineKeeper Up: the local database is in memory only (${reason})`),
            // Contracts §125.3: the splash offers the way out; the console keeps each phase, so
            // the trace of a failed run shows where the open was.
            onWaiting: (waiting) => {
              openingSlow = waiting;
              console.info("LineKeeper Up: still opening the local database", waiting);
              if (!cancelled) {
                setOpening({
                  slow: true,
                  attempts: waiting.attempts,
                  reason: waiting.reason,
                });
              }
            },
          }));
        if (openingSlow !== null) {
          console.info(
            `LineKeeper Up: the local database opened after ${(openingSlow as OpenWaiting).attempts} failed attempts in ${Date.now() - openingStarted} ms`,
          );
          if (!cancelled) setOpening(QUIET_OPENING);
        }
        if (cancelled) {
          if (!opts.db) await opened.close();
          return;
        }
        sealedIn = opened;
        db = opened;
        dbRef.current = db;
      }
      const node = await PersistentClientNode.open({
        db,
        policies: opts.policies ?? schemaRegistry(),
        clock,
      });
      if (cancelled) return;

      let forgetting = false;
      const forget = async (reason: WipeReason = "forgotten"): Promise<void> => {
        if (forgetting) return;
        forgetting = true;
        loop?.stop();
        try {
          await node.wipe();
        } finally {
          await clearDocCache();
          try {
            await keyStore.removeAll();
          } catch {
            // the keys of a wiped database are worthless anyway
          }
          clearSessionToken();
          writeForgottenNotice(reason);
          if (!cancelled) {
            setForgottenNotice(reason);
            setHasToken(false);
            setRt(null);
            setGeneration((g) => g + 1);
          }
        }
      };

      /**
       * Contracts §90: the station's person is gone — signed out elsewhere, idle, replaced, or the
       * device has just become a station. Their queue is sealed (it goes out the next time they
       * sign in here), the replica is dropped, and the device shows `/station`. With `discard`
       * (contracts §127.5: the person was removed) the queue goes too — no one could send it.
       */
      const leaveStationPerson = (mode: "keep" | "discard" = "keep"): Promise<void> => {
        const leaving = (async () => {
          loop?.stop();
          clearSessionToken();
          writeStationInfo(null);
          try {
            // Everything above is synchronous: the active person is gone from the node before any
            // other handler (the loop's `onUnauthorized`) can seal or discard anything.
            await node.signOut(mode);
          } catch {
            // the replica goes with the next sign-in at the latest
          }
          await clearDocCache();
          if (!cancelled) {
            setStation(null);
            setHasToken(false);
            bump();
          }
        })();
        // The next sign-in on the station waits for this one (`adoptStationSession`).
        stationLeaving.current = leaving;
        void leaving.finally(() => {
          if (stationLeaving.current === leaving) stationLeaving.current = null;
        });
        return leaving;
      };
      const becomeStation = (who: string | null): void => {
        setStationDevice(true);
        if (!cancelled) setStationDeviceState(true);
        // A late answer for a person who has left the device since: whoever signed in on the
        // station meanwhile stays.
        if (who !== node.activeActor) return;
        void leaveStationPerson();
      };

      /**
       * Contracts §127.5: the server says this session's person was removed (`401 person_removed`).
       * One flag, like `forgetting`: the loop's `onUnauthorized` that follows the failed round
       * seals and discards nothing. The person's unsent changes are discarded (no one else's session
       * sends them and the server would refuse them), their replica and document cache go, other
       * people's sealed queues stay; `/sign-in` says so and how many changes were lost. On a station
       * the PIN pad comes back, no notice (a shared screen). Reset by the next successful call.
       */
      let removing = false;
      const personRemoved = async (who: string | null): Promise<void> => {
        if (removing || forgetting) return;
        // A late answer for a person who has left the device since: nothing of whoever is here now.
        if (who !== node.activeActor) return;
        removing = true;
        if (isStationDevice()) {
          await leaveStationPerson("discard");
          try {
            if (who !== null) await node.dropAttentionOf(who);
          } catch {
            // the items go with the next sign-in's reset at the latest
          }
          return;
        }
        loop?.stop();
        let discarded = node.pendingOps().length + node.pendingBlobCount();
        try {
          await node.signOut("discard");
        } catch {
          // the replica goes with the next sign-in at the latest
        }
        // Needs attention is device-wide and keeps what the person wrote: theirs go too (counted;
        // contracts §127.5), other people's stay.
        try {
          if (who !== null) discarded += await node.dropAttentionOf(who);
        } catch {
          // the items go with the next sign-in's reset at the latest
        }
        await clearDocCache();
        clearSessionToken();
        writeForgottenNotice("person_removed");
        writeRemovedCount(discarded);
        if (!cancelled) {
          setForgottenNotice("person_removed");
          setDiscardedCount(discarded);
          setHasToken(false);
          bump();
        }
      };

      const base =
        opts.transport ??
        new HttpSyncTransport({
          onServerTime: (serverMs, sentAt, receivedAt) => {
            if (clock instanceof CorrectedClock) clock.sample(serverMs, sentAt, receivedAt);
            if (!cancelled) bump();
          },
          unsyncedCount: () => node.unsyncedCount(),
        });
      const transport = observeTransport(base, {
        activePerson: () => node.activeActor,
        onContact: async () => {
          if (forgetting) return;
          removing = false;
          await node.setMeta(META.last_contact_at, String(clock.now()));
          if (!cancelled) bump();
        },
        onError: (e, who) => {
          if (isPersonRemoved(e)) void personRemoved(who);
          else if (isSyncError(e, "node_forgotten")) void forget();
          // Contracts §90: an administrator made this device a station.
          else if (isSyncError(e, "node_station")) becomeStation(who);
          // A revoked key is refused by /api/pair too, so the device could never sign in again
          // (a browser would sit "signed in" with every call failing). With nothing unsynced to
          // lose it starts over as a fresh node; queued ops keep it as is for the admin to see.
          else if (
            isSyncError(e, "node_revoked") &&
            node.unsyncedCount() + node.pendingBlobCount() === 0
          ) {
            void forget("revoked");
          } else if (isSyncError(e, "client_too_old") && !cancelled) {
            setUpdateRequired({ min_client_version: minClientVersionOf(e) });
          }
        },
      });
      const applySession = (info: SessionInfo | PairResult) =>
        node.setMeta(META.offline_limit_s, String(info.offline_limit_s ?? 0));
      /**
       * The session is not this node's (§34): drop it and say so on /sign-in. Nothing is wiped —
       * the person's queue, signed by this node, goes out once they sign in and this node is
       * paired.
       */
      const dropSession = (reason: SignInNotice) => {
        loop?.stop();
        clearSessionToken();
        writeForgottenNotice(reason);
        if (!cancelled) {
          setForgottenNotice(reason);
          setHasToken(false);
          bump();
        }
      };

      loop = new SyncLoop({
        node,
        transport,
        timerMs: opts.timerMs,
        now: () => clock.now(),
        live: opts.live === null ? undefined : (opts.live ?? browserLive),
        onUnauthorized: () => {
          // Contracts §127.5: a removed person's session was handled by the transport's observer.
          if (removing) return;
          // Contracts §90: on a station the person's session ended (idle, 12 hours, replaced).
          if (isStationDevice()) {
            void leaveStationPerson();
            return;
          }
          clearSessionToken();
          setHasToken(false);
          loop?.stop();
        },
        onClientTooOld: (min) => {
          if (!cancelled) setUpdateRequired({ min_client_version: min });
        },
        onNodeRejected: (reason) => {
          if (forgetting) return;
          if (reason === "node_revoked") {
            // As the transport path above: a revoked key never pairs again.
            if (node.unsyncedCount() + node.pendingBlobCount() === 0) void forget("revoked");
            return;
          }
          // node_mismatch, bad_signature, node_unknown: the session was made for another node.
          dropSession("node_changed");
        },
        blobs: isBlobTransport(transport) ? transport : undefined,
      });
      unsubscribe = loop.subscribe(bump);
      // A token without an active person (fresh database, old token): ask the server who we are.
      if (getSessionToken() !== null && node.activeActor === null) {
        try {
          const session = await transport.session();
          if (session.node_id !== node.node_id) {
            // The token was handed to another node: this database is new (storage reset, or the
            // OPFS fallback to memory) and the server would refuse every op this node signs,
            // without a receipt — the import that waited for good (§34). Sign in again.
            dropSession("node_changed");
          } else {
            await node.signIn(session.person_id);
            await applySession(session);
            if (session.station) {
              writeStationInfo(session.station);
              setStation(session.station);
            }
          }
        } catch (e) {
          if (isSyncError(e) && (e.status === 401 || e.status === 403)) clearSessionToken();
          // Offline: keep the token; the gate shows sign-in until the server confirms it.
        }
      } else if (getSessionToken() !== null && isStationDevice()) {
        // Contracts §90: a station reopened with its person signed in — is the session still on?
        try {
          const session = await transport.session();
          if (session.station) {
            writeStationInfo(session.station);
            if (!cancelled) setStation(session.station);
          }
        } catch (e) {
          // Contracts §127.5: a removed person was handled (and discarded) by the observer.
          if (isSyncError(e) && (e.status === 401 || e.status === 403) && !removing) {
            await leaveStationPerson();
          }
          // Offline: the person stays signed in; the server judges their ops when it is back.
        }
      }
      if (cancelled) {
        unsubscribe();
        return;
      }
      timers.push(
        setInterval(bump, LOCK_CHECK_MS),
        setInterval(() => {
          node
            .prune(clock.now())
            .then((n) => {
              if (n > 0) bump();
            })
            .catch(() => undefined);
        }, PRUNE_MS),
      );
      setRt({ db, node, transport, loop, clock, keyStore, forget });
      setHasToken(getSessionToken() !== null);
      if (getSessionToken() !== null && node.activeActor !== null) loop.start();
    })().catch((e: unknown) => {
      if (!cancelled) setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
      loop?.stop();
      for (const t of timers) clearInterval(t);
    };
  }, [bump, generation]);

  const dismissForgottenNotice = useCallback(() => {
    writeForgottenNotice(null);
    writeRemovedCount(0);
    setForgottenNotice(null);
    setDiscardedCount(0);
  }, []);

  /** This device's node as `/api/pair` and `/api/sign-in` describe it. */
  const nodeDescriptor = useCallback((r: Runtime): PairRequest["node"] => {
    const opts = runtimeRef.current ?? {};
    return {
      node_id: r.node.node_id,
      public_key: r.node.keys.publicKeyB64,
      kind: opts.nodeKind ?? (isNativeShell() ? "phone" : "browser"),
      label: opts.label ?? deviceLabel(),
    };
  }, []);

  /** What both sign-in paths do with the session the server handed out. */
  const applyPair = useCallback(
    async (r: Runtime, res: PairResult) => {
      // The person's outbox key exists from their first sign-in on this device (§12).
      await r.keyStore.getOrCreate(res.person_id);
      setSessionToken(res.token);
      await r.node.signIn(res.person_id);
      await r.node.setMeta(META.offline_limit_s, String(res.offline_limit_s ?? 0));
      writeForgottenNotice(null);
      writeRemovedCount(0);
      setForgottenNotice(null);
      setDiscardedCount(0);
      setHasToken(true);
      bump();
      r.loop.start();
    },
    [bump],
  );

  const signIn = useCallback(
    async (code: string) => {
      if (!rt) throw new Error("sync runtime is not ready");
      const res = await rt.transport.pair({
        code: code.trim(),
        node: nodeDescriptor(rt),
        node_proof: await nodeProofFor(rt),
      });
      await applyPair(rt, res);
    },
    [rt, nodeDescriptor, applyPair],
  );

  const signInWithPassword = useCallback(
    async (login: string, password: string): Promise<SignInStep | null> => {
      if (!rt) throw new Error("sync runtime is not ready");
      const res = await rt.transport.signInWithPassword({
        login: login.trim(),
        password,
        node: nodeDescriptor(rt),
        second_factor: 1,
        node_proof: await nodeProofFor(rt),
      });
      if (isSignInStep(res)) return res;
      await applyPair(rt, res);
      return null;
    },
    [rt, nodeDescriptor, applyPair],
  );

  const signInFactor = useCallback(
    async (req: FactorRequest) => {
      if (!rt) throw new Error("sync runtime is not ready");
      return rt.transport.signInFactor({ ...req, node_proof: await nodeProofFor(rt) });
    },
    [rt],
  );

  const signInPasskeyOptions = useCallback(
    async (factorToken: string, rpId: string) => {
      if (!rt) throw new Error("sync runtime is not ready");
      return rt.transport.signInPasskeyOptions({ factor_token: factorToken, rp_id: rpId });
    },
    [rt],
  );

  const signInEnroll = useCallback(
    async (factorToken: string) => {
      if (!rt) throw new Error("sync runtime is not ready");
      return rt.transport.signInEnroll({ factor_token: factorToken });
    },
    [rt],
  );

  const signInEnrollConfirm = useCallback(
    async (factorToken: string, code: string) => {
      if (!rt) throw new Error("sync runtime is not ready");
      return rt.transport.signInEnrollConfirm({
        factor_token: factorToken,
        code,
        node_proof: await nodeProofFor(rt),
      });
    },
    [rt],
  );

  const finishSignIn = useCallback(
    async (res: PairResult) => {
      if (!rt) throw new Error("sync runtime is not ready");
      await applyPair(rt, res);
    },
    [rt, applyPair],
  );

  const startSso = useCallback(
    async (
      purpose: SsoPurpose,
      returnTo: string | undefined,
      extra: { name: string; proof?: SsoLinkProof },
    ) => {
      if (!rt) throw new Error("sync runtime is not ready");
      if (purpose === "link" && !extra.proof) throw new SyncError(400, "invalid");
      const secret = newTabSecret();
      const binding = await tabBinding(secret);
      // Contracts §120.14: in the iPhone app with the system sheet the flow ends in this call, in
      // memory; nothing is kept in `sessionStorage` and the tab never leaves.
      if (purpose === "sign_in" && (await ssoAppAvailable())) {
        const started = await rt.transport.ssoStart({
          node: nodeDescriptor(rt),
          tab_binding: binding,
          client: "app",
        });
        let target: URL | null = null;
        try {
          target = new URL(started.authorize_url);
        } catch {
          target = null;
        }
        if (target === null || target.protocol !== "https:") {
          throw new SyncError(502, "sso_bad_url");
        }
        let returned: string;
        try {
          returned = await runSsoSheet(target.href);
        } catch (e) {
          if (e instanceof SsoSheetError && e.reason === "cancelled") throw new SsoCancelled();
          throw new SyncError(0, "sso_sheet_failed");
        }
        const res = await rt.transport.ssoAppCallback({
          flow_id: started.flow_id,
          url: returned,
          tab_secret: secret,
          node_proof: await nodeProofFor(rt),
        });
        await applyPair(rt, res);
        return;
      }
      const started =
        purpose === "sign_in"
          ? await rt.transport.ssoStart({
              node: nodeDescriptor(rt),
              tab_binding: binding,
              client: "web",
            })
          : await rt.transport.ssoLinkStart({
              tab_binding: binding,
              ...(extra.proof as SsoLinkProof),
            });
      // Only a provider's https page may take this tab, whatever the answer says.
      let target: URL | null = null;
      try {
        target = new URL(started.authorize_url);
      } catch {
        target = null;
      }
      if (target === null || target.protocol !== "https:") {
        throw new SyncError(502, "sso_bad_url");
      }
      const kept = writeSsoFlow({
        flow_id: started.flow_id,
        tab_secret: secret,
        purpose,
        return_to: isSsoReturnTo(returnTo) ? returnTo : "/",
        name: extra.name,
      });
      // Without this tab's storage the return page could never finish: do not leave.
      if (!kept) throw new SyncError(0, "sso_storage");
      globalThis.location.assign(target.href);
    },
    [rt, nodeDescriptor, applyPair],
  );

  const finishSso = useCallback(
    async (ticket: string, flow: SsoFlowRecord) => {
      if (!rt) throw new Error("sync runtime is not ready");
      const res = await rt.transport.ssoFinish({
        flow_id: flow.flow_id,
        ticket,
        tab_secret: flow.tab_secret,
        node_proof: await nodeProofFor(rt),
      });
      if (flow.purpose === "link") return "linked" as const;
      // A sign-in answers the session; anything else is not one and signs nobody in.
      if (isSsoLinked(res)) throw new SyncError(502, "sso_refused");
      await applyPair(rt, res);
      return "signed_in" as const;
    },
    [rt, applyPair],
  );

  const requestAccess = useCallback(
    async (name: string, note?: string) => {
      if (!rt) throw new Error("sync runtime is not ready");
      const trimmedNote = note?.trim() ?? "";
      return rt.transport.requestAccess({
        node: nodeDescriptor(rt),
        name: name.trim(),
        ...(trimmedNote === "" ? {} : { note: trimmedNote }),
      });
    },
    [rt, nodeDescriptor],
  );

  const pollAccess = useCallback(
    async (ticket: Pick<AccessTicket, "request_id" | "poll_token">) => {
      if (!rt) throw new Error("sync runtime is not ready");
      const res = await rt.transport.pollAccess(ticket);
      if (res.status !== "approved") return res.status;
      const { status: _status, ...session } = res;
      await applyPair(rt, session);
      return "approved" as const;
    },
    [rt, applyPair],
  );

  const cancelAccess = useCallback(
    async (ticket: Pick<AccessTicket, "request_id" | "poll_token">) => {
      if (!rt) throw new Error("sync runtime is not ready");
      await rt.transport.cancelAccess(ticket);
    },
    [rt],
  );

  const signOut = useCallback(
    async (mode: "keep" | "discard") => {
      if (!rt) return;
      rt.loop.stop();
      // Contracts §178.1 (k): on an Android phone the notification service ends and the server is told
      // while the session still exists (two seconds at most). Nothing anywhere else.
      await releaseNotifyService();
      try {
        await rt.transport.signOut();
      } catch {
        // The session is revoked server-side on the next contact; the local sign-out proceeds.
      }
      clearSessionToken();
      await rt.node.signOut(mode);
      await clearDocCache();
      setHasToken(false);
      bump();
    },
    [rt, bump],
  );

  const adoptStationSession = useCallback(
    async (res: StationSignIn) => {
      if (!rt) throw new Error("sync runtime is not ready");
      // The person before (or the session the device had when it became a station) leaves first.
      // Bounded: a sign-out that hangs must not keep the next person at the PIN pad for good.
      await Promise.race([
        stationLeaving.current?.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, STATION_LEAVE_WAIT_MS)),
      ]);
      writeStationInfo(res.station);
      setStationDevice(true);
      setStationDeviceState(true);
      setStation(res.station);
      await applyPair(rt, res);
    },
    [rt, applyPair],
  );

  const endStationSession = useCallback(
    async (reason: "button" | "idle") => {
      if (!rt) return;
      // What the person wrote goes out first while the server answers; a sealed queue waits for
      // their next sign-in otherwise.
      await Promise.race([
        rt.loop.syncNow().catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, STATION_FLUSH_MS)),
      ]);
      rt.loop.stop();
      try {
        await stationSignOut(reason);
      } catch {
        // offline: the server ends the session by itself after the idle time
      }
      clearSessionToken();
      writeStationInfo(null);
      await rt.node.signOut("keep");
      await clearDocCache();
      setStation(null);
      setHasToken(false);
      bump();
    },
    [rt, bump],
  );

  const leaveStationMode = useCallback(() => {
    setStationDevice(false);
    setStationDeviceState(false);
  }, []);

  const forgetServer = useCallback(() => {
    rt?.loop.stop();
    // Never signed in here (a first connection that went wrong): nothing to drop, nothing to say.
    if (getSessionToken() === null) return;
    clearSessionToken();
    writeForgottenNotice("server_forgotten");
    setForgottenNotice("server_forgotten");
    setHasToken(false);
    bump();
  }, [rt, bump]);

  const checkConnection = useCallback(async () => {
    if (!rt) throw new Error("sync runtime is not ready");
    try {
      const session = await rt.transport.session();
      await rt.node.setMeta(META.offline_limit_s, String(session.offline_limit_s ?? 0));
      bump();
    } catch (e) {
      if (isSyncError(e) && e.status === 401) {
        rt.loop.stop();
        clearSessionToken();
        setHasToken(false);
      }
      throw e;
    }
  }, [rt, bump]);

  const syncNow = useCallback(async () => {
    if (!rt) throw new Error("sync runtime is not ready");
    // Someone asked: photos waiting out a back-off go with this round.
    rt.loop.retryBlobsNow();
    return rt.loop.syncNow();
  }, [rt]);

  const uploadBlobs = useCallback(async () => {
    if (!rt) throw new Error("sync runtime is not ready");
    return rt.loop.uploadBlobs();
  }, [rt]);

  // ----- contracts §108.10: the reason for a change of a finished record -----

  const { t } = useLingui();
  const [reasonAsk, setReasonAsk] = useState<{ resolve: (reason: string | null) => void } | null>(
    null,
  );
  const pendingAsk = useRef<Promise<string | null> | null>(null);
  const askChangeReason = useCallback((): Promise<string | null> => {
    // Two writes asking at once share one dialog and one answer.
    if (pendingAsk.current) return pendingAsk.current;
    const asked = new Promise<string | null>((resolve) => {
      setReasonAsk({
        resolve: (reason) => {
          pendingAsk.current = null;
          setReasonAsk(null);
          resolve(reason);
        },
      });
    });
    pendingAsk.current = asked;
    return asked;
  }, []);

  /** What each write still lacks: the rule's need when it carries no reason, else null. */
  const missingReasons = useCallback(
    (inputs: readonly LocalWrite[]): Array<ReasonNeed | null> => {
      if (!rt) return inputs.map(() => null);
      const actor = rt.node.activeActor;
      if (actor === null) return inputs.map(() => null);
      const view = rt.node.view();
      return inputs.map((w) => {
        const need = changeReasonNeed({ ...w, actor_id: actor }, view.lookup, view.scan);
        return need !== null && !hasChangeReason(need, w.payload) ? need : null;
      });
    },
    [rt],
  );

  const changeReasonNeeded = useCallback(
    (inputs: readonly LocalWrite[]) => missingReasons(inputs).some((n) => n !== null),
    [missingReasons],
  );

  /** The writes with the reason stamped, asking for it when needed; throws when cancelled. */
  const withReason = useCallback(
    async (inputs: readonly LocalWrite[], given?: string): Promise<LocalWrite[]> => {
      const needs = missingReasons(inputs);
      if (needs.every((n) => n === null)) return [...inputs];
      const reason = given?.trim() ? given.trim() : await askChangeReason();
      if (reason === null) {
        throw new ChangeReasonCancelledError(t`A reason for the change is needed.`);
      }
      return withChangeReason(inputs, needs, reason);
    },
    [missingReasons, askChangeReason, t],
  );

  const write = useCallback(
    async (input: LocalWrite, opts?: WriteOptions) => {
      if (!rt) throw new Error("sync runtime is not ready");
      if (isLocked(rt.node, rt.clock.now())) throw new OfflineLockedError();
      const { reason, ...rest } = opts ?? {};
      const [stamped = input] = await withReason([input], reason);
      const op = await rt.node.localWrite(stamped, rest);
      rt.loop.touch();
      rt.loop.syncNow().catch(() => undefined);
      return op;
    },
    [rt, withReason],
  );

  const writeMany = useCallback(
    async (inputs: readonly LocalWrite[], opts?: WriteManyOptions) => {
      if (!rt) throw new Error("sync runtime is not ready");
      if (isLocked(rt.node, rt.clock.now())) throw new OfflineLockedError();
      const { reason, ...rest } = opts ?? {};
      const stamped = await withReason(inputs, reason);
      const ops = await rt.node.localWriteMany(stamped, rest);
      rt.loop.touch();
      rt.loop.syncNow().catch(() => undefined);
      return ops;
    },
    [rt, withReason],
  );

  const retry = useCallback(
    async (opId: string, payload: Payload) => {
      if (!rt) throw new Error("sync runtime is not ready");
      if (isLocked(rt.node, rt.clock.now())) throw new OfflineLockedError();
      // Contracts §108.10: a change refused for want of a reason is sent again with one.
      const refused = rt.node.attention().find((i) => i.op.op_id === opId)?.op;
      let fixed = payload;
      if (refused) {
        const [stamped] = await withReason([
          {
            entity: refused.entity,
            entity_id: refused.entity_id,
            kind: refused.kind,
            payload,
          },
        ]);
        if (stamped) fixed = stamped.payload;
      }
      const op = await rt.node.retry(opId, () => fixed);
      rt.loop.touch();
      rt.loop.syncNow().catch(() => undefined);
      return op;
    },
    [rt, withReason],
  );

  const discard = useCallback(
    async (opId: string) => {
      if (!rt) throw new Error("sync runtime is not ready");
      await rt.node.discard(opId);
      bump();
    },
    [rt, bump],
  );

  const pendingCount = useCallback(() => rt?.node.unsyncedCount() ?? 0, [rt]);

  // Background sync (plan 5.10, contracts §13): only inside the phone shells, only while a person
  // is signed in; the glue schedules the OS task, runs one round per grant and answers `complete`.
  // Within the same budget the round is followed by a pass over the queued photos (§23), and the
  // count the native side keeps the app alive for includes them.
  const backgroundActive = rt !== null && hasToken && rt.node.activeActor !== null;
  // Contracts §139.5: whoever wants to act after a background round (the shell's local notes).
  const roundListeners = useRef(new Set<(ok: boolean) => void | Promise<void>>());
  const onBackgroundRound = useCallback((listener: (ok: boolean) => void | Promise<void>) => {
    roundListeners.current.add(listener);
    return () => {
      roundListeners.current.delete(listener);
    };
  }, []);
  useEffect(() => {
    if (!rt || !backgroundActive || !hasNativeBackground()) return;
    return startBackgroundSync({
      syncNow: async () => {
        const outcome = await rt.loop.syncNow();
        await rt.loop.uploadBlobs();
        return outcome;
      },
      pendingCount: () => rt.node.unsyncedCount() + rt.node.pendingBlobCount(),
      subscribe: (listener) => rt.loop.subscribe(listener),
      // §176: a listener's work (scheduling reminders) is finished before the OS task ends.
      afterRound: (ok) => notifyRoundListeners(roundListeners.current, ok),
    });
  }, [rt, backgroundActive]);

  const value = useMemo<SyncContextValue>(() => {
    const db = rt?.db ?? null;
    const storage: StorageInfo | null = db
      ? {
          backend: db.backend,
          persistent: db.persistent,
          fallbackReason: db instanceof MemoryClientDb ? db.fallbackReason : null,
          unreadable: db.unreadable,
        }
      : null;
    const personId = rt?.node.activeActor ?? null;
    const signedIn = hasToken && personId !== null;
    const clock = rt?.clock ?? null;
    return {
      ready: rt !== null,
      error,
      opening,
      node: rt?.node ?? null,
      loop: rt?.loop ?? null,
      state: rt ? { ...rt.loop.state } : IDLE_STATE,
      storage,
      signedIn,
      personId,
      version,
      updateRequired,
      locked: rt !== null && signedIn && isLocked(rt.node, rt.clock.now()),
      offlineLimitS: rt ? offlineLimitOf(rt.node) : 0,
      clockOffsetMs: clock instanceof CorrectedClock ? clock.offsetMs : 0,
      notifyLive: notifyOpenOf(runtimeRef.current),
      forgottenNotice,
      discardedCount,
      dismissForgottenNotice,
      pendingCount,
      checkConnection,
      signIn,
      signInWithPassword,
      signInFactor,
      signInPasskeyOptions,
      signInEnroll,
      signInEnrollConfirm,
      finishSignIn,
      startSso,
      finishSso,
      requestAccess,
      pollAccess,
      cancelAccess,
      signOut,
      forgetServer,
      syncNow,
      uploadBlobs,
      write,
      writeMany,
      retry,
      discard,
      changeReasonNeeded,
      askChangeReason,
      stationDevice,
      station: signedIn ? station : null,
      adoptStationSession,
      endStationSession,
      leaveStationMode,
      onBackgroundRound,
    };
  }, [
    rt,
    error,
    opening,
    hasToken,
    version,
    updateRequired,
    forgottenNotice,
    discardedCount,
    dismissForgottenNotice,
    pendingCount,
    checkConnection,
    signIn,
    signInWithPassword,
    signInFactor,
    signInPasskeyOptions,
    signInEnroll,
    signInEnrollConfirm,
    finishSignIn,
    startSso,
    finishSso,
    requestAccess,
    pollAccess,
    cancelAccess,
    signOut,
    forgetServer,
    syncNow,
    uploadBlobs,
    write,
    writeMany,
    retry,
    discard,
    changeReasonNeeded,
    askChangeReason,
    stationDevice,
    station,
    adoptStationSession,
    endStationSession,
    leaveStationMode,
    onBackgroundRound,
  ]);

  return (
    <SyncContext.Provider value={value}>
      {children}
      {reasonAsk ? <ChangeReasonDialog onDone={reasonAsk.resolve} /> : null}
    </SyncContext.Provider>
  );
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error("useSync must be used inside <SyncProvider>");
  return ctx;
}

/** `useSync()` or null outside a `<SyncProvider>` (a component that also renders without one). */
export function useOptionalSync(): SyncContextValue | null {
  return useContext(SyncContext);
}
