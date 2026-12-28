// The sync runtime (plan 5.2, 5.5, 5.8): `Authority` from `@lkup/sync` over lkup.db. Memory is
// rebuilt at start by replaying the `ops` log; every commit is one SQLite transaction (ops row,
// in-memory apply, projection, counters) through the authority's commit hook; the journal
// exporter, blobs, nodes, invites and sessions live here too. Restore swaps the database in
// process and starts a new epoch.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  docThemeOf,
  electronicRecordsOn,
  isPersonRemoved,
  isUlid,
  knownSiteSwitches,
  logoShaOf,
  mailTemplateOf,
  maxFileBytes,
  migrate,
  newOrgModules,
  pmZone,
  ROLES,
  type Role,
  type RoleSwitch,
  SCHEMA_VERSION,
  type SqliteDriver,
  ulid,
} from "@lkup/schema";
import {
  type ActorCtx,
  Authority,
  type ClockSource,
  compareHlc,
  type EditableState,
  type EntityState,
  type Epoch,
  fillOpPayload,
  HybridClock,
  importPublicKeyB64,
  type KeyPair,
  type LogEntry,
  nodeProofMessage,
  type Op,
  type OpKind,
  type Payload,
  type PushResult,
  type RecoverReport,
  type Role as SyncRole,
  signOp,
  systemClock,
  verifyBytes,
} from "@lkup/sync";
import { Backups } from "../backup/service.ts";
import { vacuumInto } from "../backup/snapshots.ts";
import { ensureMeta, openDatabase, readMeta, writeMeta } from "../db/open.ts";
import { linkUrlInUse } from "../link-url.ts";
import { resolveVersion } from "../version.ts";
import { type AccessCarry, applyAccessCarry, readAccessCarry } from "./access-carry.ts";
import { liveSiteIds, syncActorsAfter, syncAllActors } from "./actors.ts";
import { ApiTokens } from "./api-tokens.ts";
import { ApprovalsRule } from "./approvals.ts";
import {
  AUDIT_FILE,
  type AuditEvent,
  type AuditInput,
  auditBetween,
  listAudit,
  openAuditLog,
  recordAudit,
} from "./audit.ts";
import {
  allNodeRows,
  bindNodeRow,
  checkInvite,
  FIRST_INVITE_TTL_MS,
  forgetNodeRow,
  forgottenNodeByKey,
  formatInviteCode,
  generateInviteCode,
  generateSessionToken,
  getInvite,
  getNodeRow,
  getSessionByHash,
  type InviteRow,
  insertInvite,
  insertNodeRow,
  insertSession,
  inviteCodeHash,
  isSessionLive,
  markInviteUsed,
  NODE_TOUCH_MS,
  type NodeRow,
  normalizeInviteCode,
  revokeNodeRow,
  revokeSession,
  type SessionRow,
  sessionTokenHash,
  touchNodeRow,
  touchSession,
} from "./auth.ts";
import { type AutomationRuntimeOptions, AutomationService } from "./automations.ts";
import { BlobStore, logoFileOf } from "./blobs.ts";
import { ChangeLog, changeRowOf, seenBefore } from "./change-log.ts";
import { ContractorLinks, ensureSigner } from "./contractor-links.ts";
import { RoleAudit } from "./custom-roles.ts";
import { DowntimeSeen } from "./downtime-seen.ts";
import {
  EMAIL_LOGO_MAX_BYTES,
  type EmailLogo,
  EmailService,
  type Mailer,
  type SmtpSettings,
} from "./email.ts";
import { SyncHub } from "./hub.ts";
import { JournalExporter, readJournal } from "./journal.ts";
import { FOLLOWER_IDLE_TIMEOUT_MS, type FollowerConsumer, LogFollowers } from "./log-follower.ts";
import { pruneNotifications } from "./notification-retention.ts";
import { Notifier } from "./notify.ts";
import { type FrameSource, NotifyStreams, type StreamVia } from "./notify-stream.ts";
import { OutOfLimitsRule } from "./out-of-limits.ts";
import { PartsSearch } from "./parts-search.ts";
import { DUMMY_PASSWORD_HASH, hashPassword, isValidPin, verifyPassword } from "./password.ts";
import { Projection } from "./persist.ts";
import { PersonRemoval } from "./person-removal.ts";
import { PmGenerator } from "./pm.ts";
import { wakesMeterSchedule } from "./pm-meter.ts";
import { type ServerPolicies, SYSTEM_ACTOR_ID } from "./policies.ts";
import { PurchasingRule } from "./purchasing.ts";
import { PushRelay } from "./push-relay.ts";
import { ReportScheduler } from "./report-schedules.ts";
import { RequestSurvey } from "./request-survey.ts";
import {
  DB_FILE,
  fsyncDir,
  fsyncFile,
  RESTORE_DONE_KEY,
  type RecoveryOutcome,
  type RestoreMarker,
  recoverUnfinishedRestore,
  removeRestoreMarker,
  SimulatedCrash,
  writeRestoreMarker,
} from "./restore-recovery.ts";
import { DEFAULT_RETENTION_DAYS, Retention } from "./retention.ts";
import { FactorNotices } from "./second-factor-notices.ts";
import { instanceSecretKey } from "./second-factor-secret.ts";
import { type FactorCarry, Restoring, SecondFactorStore } from "./second-factor-store.ts";
import { getSecret, secretFlags, setPasswordHash, setPinHash } from "./secrets.ts";
import { SsoService } from "./sso.ts";
import {
  revokeNodeSessions,
  type StationFailure,
  type StationInfo,
  type StationPerson,
  type StationRow,
  Stations,
  stationSessionState,
} from "./stations.ts";
import { StockAlerts } from "./stock-alerts.ts";
import { StoreroomKeeper } from "./storerooms.ts";
import { type FetchLike, type Schedule, TelegramService } from "./telegram.ts";
import { TelegramIntake } from "./telegram-intake.ts";
import { type WebhookRuntimeOptions, WebhookService, webhookPausedDrafts } from "./webhooks.ts";

export { DB_FILE };
export const FIRST_INVITE_FILE = "first-invite.txt";
/** A restorable snapshot file name: no separator, no leading dot, always `.db` (contracts §128.2). */
const SNAPSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.db$/;
export const PAIR_NODE_KINDS = ["phone", "browser", "station"] as const;

/** One row of `GET /api/admin/people` (README "API"). */
export interface AdminPerson {
  person_id: string;
  name: string;
  email: string | null;
  /** Highest role among live memberships; null for a person that never had one. */
  role: SyncRole | null;
  site_ids: string[];
  created_at: number;
  /** Whether a password / PIN hash exists (plan 5.5); the hashes themselves never leave the server. */
  has_password: boolean;
  has_pin: boolean;
  /** Contracts §121.8: whether the person has a second factor, and whether its TOTP is locked. */
  second_factor: "off" | "on" | "locked" | "unreadable";
  nodes: NodeSummary[];
}

export interface SyncRuntimeOptions {
  dataDir: string;
  instanceId: string;
  instanceKey: KeyPair;
  policies: ServerPolicies;
  /** `epoch` of a phase-0 config.json: imported once when the `epochs` table is empty. */
  legacyEpoch?: string;
  /** Fixed first-run invite code (normalised or `XXXX-XXXX`). */
  firstInvite?: string;
  /**
   * Contracts §95.1: the modules of the organization the first-run seed creates — `core` (default:
   * `newOrgModules()`, every optional module off) or `all` (no `modules` key: everything on).
   */
  newOrgModules?: "core" | "all";
  clock?: ClockSource;
  log?: (message: string) => void;
  /** What to do when the commit transaction fails. Default: log and exit(1). */
  onPersistFailure?: (err: unknown) => never;
  /** Journal export period; 0 = no timer (tests call `journal.exportNow()`). */
  journalIntervalMs?: number;
  /** Contracts §116.1: the log followers' pass period; default 2 s, 0 = no timer and no nudge (tests call `followers.runNow()`). */
  followerIntervalMs?: number;
  /**
   * Contracts §116.1 (review S2): the longest a restore waits for the followers to settle before it
   * logs which consumer did not and goes on; default `FOLLOWER_IDLE_TIMEOUT_MS` (30 s).
   */
  followerIdleTimeoutMs?: number;
  /** Consumers registered on the log follower besides the server's own (tests; contracts §116.1). */
  followerConsumers?: readonly FollowerConsumer[];
  /** Contracts §116.10: the webhooks' network, timers and timeout; tests pass fakes (a local sink). */
  webhooks?: WebhookRuntimeOptions;
  /** Contracts §119.10: the automations' clock; `tickMs: 0` = no timer and no automatic pump (tests call `automations.runNow()` and `pumpNow()`). */
  automations?: AutomationRuntimeOptions;
  /** Retention window in days (contracts §11); default 180, 0 = never prune. */
  retentionDays?: number;
  /** Retention period; default daily, 0 = no timer (tests call `retention.runNow()`). */
  retentionIntervalMs?: number;
  /** Delay of the first retention run after start; default 60 s. */
  retentionFirstRunMs?: number;
  /** Contracts §121.6: the sweep of half sessions that ended on a wrong code; default every minute, 0 = no timer. */
  factorSweepIntervalMs?: number;
  /**
   * Contracts §120.4: the single sign-on client's network; tests inject the fake IdP's `fetch`
   * (`sso-testkit.ts`). Default the platform's `fetch` (Bun's `tls: { ca }` carries a provider's CA).
   */
  sso?: { fetch?: FetchLike };
  /** IANA zone of the seeded site; default: the host's. */
  timezone?: string;
  /**
   * PM generator period (contracts §24); default 10 minutes, 0 = no timer. It also runs at start
   * and right after a schedule op or a work order status change, timer or not.
   */
  pmIntervalMs?: number;
  /** Contracts §103.8: the purchasing rule's interval; default the PM interval when that is set. */
  purchasingIntervalMs?: number;
  /** Notifications and Telegram (contracts §25). */
  notify?: NotifyRuntimeOptions;
  /** The nightly snapshot and the copies (contracts §31). */
  backups?: BackupRuntimeOptions;
  /** For the snapshot manifests; default `resolveVersion()`. */
  serverVersion?: string;
  /**
   * Test seam (contracts §128.4): called by `restore` at each crash point; a test throws
   * `SimulatedCrash` from it (the restore then rethrows it and touches nothing more, like a killed
   * process) or any other error (the in-process rollback runs).
   */
  restoreFault?: (point: RestoreFaultPoint) => void;
}

/** The points of `restore` where the test seam is called (contracts §128.4). */
export type RestoreFaultPoint =
  | "before_marker"
  | "after_marker"
  | "after_rename"
  | "after_copy"
  | "after_build"
  | "after_replay"
  | "after_factor_carry"
  | "after_commit";

/** Contracts §31: the timer of the backup task (tests drive `backups.runNow()`). */
export interface BackupRuntimeOptions {
  /** Tick period; default 5 minutes, 0 = no timer. */
  intervalMs?: number;
  /** Delay of the first tick (the catch-up of a missed night); default 45 s. */
  firstRunDelayMs?: number;
  /** The copy lock; default the platform's (`backup/lock.ts`). */
  tryLock?: import("../backup/lock.ts").TryLock;
}

/** Contracts §25: what the notification rules and the Telegram service are built with. */
export interface NotifyRuntimeOptions {
  /** The `fetch` of the Telegram client; tests pass a fake api.telegram.org. */
  telegramFetch?: FetchLike;
  telegramApi?: string;
  /** Background `getUpdates` polling; default true (tests call `telegram.pollOnce()`). */
  telegramPoll?: boolean;
  /** Timers of the Telegram send queue (tests drive a manual one). */
  telegramSchedule?: Schedule;
  /**
   * The automatic address for links in Telegram messages (`automaticLinkUrl()`, contracts §32);
   * the org's `settings.link_url` wins over it. Null = no links unless the org sets one.
   */
  publicUrl?: string | null;
  /** Period of the overdue sweep; 0 = no timer (tests call `notifier.runOverdue()`). */
  overdueIntervalMs?: number;
  /** Timers of the email queue (contracts §42; tests drive a manual one). */
  emailSchedule?: Schedule;
  /** The SMTP client for the settings; default nodemailer (tests may stub it). */
  emailMailer?: (settings: SmtpSettings) => Mailer;
  /** The `fetch` of the push relay's client (contracts §179.4); tests and the smoke pass a fake relay. */
  relayFetch?: FetchLike;
  /** Timers of the push relay's client: the wait for an ack, the back-off, the timeout (tests drive a manual one). */
  relaySchedule?: Schedule;
}

export interface SessionCtx {
  session_id: string;
  person_id: string;
  node_id: string;
  /**
   * Contracts §90: set for a PIN session on a station — the station's site; `site_ids` and
   * `site_roles` are then that one site, whatever else the person is a member of.
   */
  station?: { site_id: string };
  /** Live role from memberships (the highest); null when the person has no membership any more. */
  role: Role | null;
  site_ids: readonly string[];
  /** Contracts §68.2: the role at each site (absent site = `role`). */
  site_roles: Readonly<Record<string, Role>>;
  /**
   * Contracts §118.3: the capabilities the person's custom roles take away, by site; absent when
   * none. A station session carries the switches of the station's site only.
   */
  site_switches?: Readonly<Record<string, readonly RoleSwitch[]>>;
}

export type Failure = { ok: false; status: number; error: string; reason?: string };

export interface PairInput {
  code: unknown;
  node: { node_id: unknown; public_key: unknown; kind: unknown; label?: unknown };
  /** The body's `node_proof` as it came (contracts §128.3): judged by `openSession` on a re-bind. */
  nodeProof?: unknown;
}

/** How far a node proof's `at` may be from the server's clock (contracts §128.3). */
export const NODE_PROOF_WINDOW_MS = 600_000;

export interface PairResult {
  token: string;
  person_id: string;
  role: Role;
  site_ids: readonly string[];
  node_id: string;
}

export interface RestoreResult {
  epoch: string;
  restored_from_epoch: string;
  restored_seq: number;
  replayed: number;
  /** Contracts §121.13: factors taken from the live database, and factors that stayed from the snapshot. */
  second_factors: { carried: number; kept: number };
}

/**
 * After a restore (plan 4.3 item 7): what has come back of the lost tail — replayed from the
 * journal or brought back by the devices' `recover` — and the known gaps, sequence numbers below
 * the highest returned one that no returning device held yet. Kept in memory: a restart of the
 * server starts the count again (the log keeps what came back, not where it came from).
 */
export interface RecoveryStatus {
  restored_from_epoch: string;
  /** The last operation of the old epoch in the snapshot. */
  restored_seq: number;
  /** Operations of the old epoch past `restored_seq` that came back. */
  returned: number;
  highest_returned: number | null;
  known_gaps: RecoverReport["known_gaps"];
}

/** `POST /api/sign-in` (plan 5.5): a login (email or name), a password, the node to sign in on. */
export interface SignInInput {
  login: unknown;
  password: unknown;
  node: PairInput["node"];
}

/** A validated `node` object of `/api/pair`, `/api/sign-in` and `/api/pair/request`. */
export interface NodeInput {
  node_id: string;
  public_key: string;
  kind: string;
  label: string | null;
}

/** One row of `GET /api/admin/sessions` (plan 5.5). */
export interface SessionSummary {
  id: string;
  person_id: string;
  node_id: string;
  kind: string;
  label: string | null;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

/** One row of `GET /api/admin/snapshots`. */
export interface SnapshotSummary {
  /** File name inside `backups/snapshots`, what `POST /api/admin/restore` takes as `file`. */
  name: string;
  file: string;
  size: number;
  created_at: number;
}

/**
 * Roles that may sign in with a password (plan 5.5: technician and up; contracts §68.1: a viewer
 * too — the office reader on a PC).
 */
export const PASSWORD_ROLES: readonly Role[] = ["viewer", "technician", "manager", "admin"];
/** Roles that may have a PIN (plan 5.5: operators and technicians; stations in phase 3). */
export const PIN_ROLES: readonly Role[] = ["operator", "technician"];

/** One row of `GET /api/admin/nodes` (contracts §10). */
export interface NodeSummary {
  node_id: string;
  person_id: string | null;
  kind: string;
  label: string | null;
  created_at: number;
  last_seen_at: number | null;
  last_unsynced: number | null;
  revoked_at: number | null;
  forgotten_at: number | null;
  /** Contracts §90: the site when the node is a station; absent otherwise. */
  station_site_id?: string;
}

/** `node_station` (contracts §90): a station's own (non-PIN) session, refused once it became one. */
export type AuthError =
  | "unauthorized"
  | "node_revoked"
  | "node_forgotten"
  | "node_station"
  // Contracts §127.4: a restore is filling the store; nobody is judged against it meanwhile.
  | "restoring";

export interface InstanceWrite {
  entity: string;
  entity_id: string;
  kind: OpKind;
  payload: Payload;
  /** A fixed op id (the PM generator derives its ids, contracts §24); default a fresh ULID. */
  op_id?: string;
}

function fatalPersist(err: unknown): never {
  console.error(
    "[lkup] fatal: could not persist a commit; memory is rebuilt from the log on restart:",
    err,
  );
  process.exit(1);
}

export class SyncRuntime {
  readonly dataDir: string;
  readonly instanceId: string;
  readonly instanceKey: KeyPair;
  readonly hub = new SyncHub();
  readonly blobs: BlobStore;
  /** Contracts §25: the rules after each commit and the daily overdue sweep. */
  readonly notifier: Notifier;
  /** Contracts §174: the open notification streams of the phones, and who is connected. */
  readonly notifyStreams: NotifyStreams;
  /** Contracts §179: the phones' push tokens and the client of the push relay (optional, off until set). */
  readonly pushRelay: PushRelay;
  /** Contracts §25: the optional Telegram bot. */
  readonly telegram: TelegramService;
  /** Contracts §159: what the linked chat writes to the bot, done as the person. */
  readonly telegramIntake: TelegramIntake;
  /** Contracts §42: the optional email channel (SMTP). */
  readonly email: EmailService;
  /** Contracts §91.3: saved reports mailed on a schedule, swept on the digest's clock. */
  readonly reportScheduler: ReportScheduler;
  /** Contracts §116.1: durable cursors over the accepted-op log (webhooks; automations later). */
  readonly followers: LogFollowers;
  /** Contracts §116.9–116.11: the outgoing webhooks, their deliveries and the pump that posts them. */
  readonly webhooks: WebhookService;
  /** Contracts §119: the automations — the consumer on the log follower, the clock and the pump. */
  readonly automations: AutomationService;
  /** Contracts §35, decision 3: the one storeroom of every site, created by the server. */
  private readonly storeroomTask: StoreroomKeeper;
  /** Contracts §32: where links point when the org has no `settings.link_url`. */
  automaticLinkUrl: string | null;
  /** True while `restore` swaps the database; requests get 503. */
  restoring = false;

  private readonly policies: ServerPolicies;
  private readonly clock: ClockSource;
  private readonly logFn: (message: string) => void;
  private readonly restoreFault?: (point: RestoreFaultPoint) => void;
  /** How long `restore()` waits for the followers to settle (contracts §116.1, review S2). */
  private readonly followerIdleTimeoutMs: number;
  private readonly onPersistFailure: (err: unknown) => never;
  private readonly journalIntervalMs: number;
  private readonly timezone: string;
  private readonly firstInvite: string | undefined;
  private readonly newOrgModules: "core" | "all";
  private readonly hlc: HybridClock;
  private legacyEpoch: string | undefined;
  private database!: SqliteDriver;
  /** `audit.db`: outlives a restore of `lkup.db` (plan 5.5). */
  private auditDb!: SqliteDriver;
  private projection!: Projection;
  private auth!: Authority;
  private chain: Epoch[] = [];
  private exporter!: JournalExporter;
  private readonly retentionTask: Retention;
  private readonly pmTask: PmGenerator;
  /** Contracts §38: the corrective work order after an out-of-limits checklist answer. */
  private readonly outOfLimitsRule: OutOfLimitsRule;
  /** Contracts §36: `stock_negative` / `stock_low` after an accepted movement. */
  private readonly stockAlertsRule: StockAlerts;
  /** Contracts §78.4: the return from a hold after an approval, and the approval notices. */
  private readonly approvalsRule: ApprovalsRule;
  /** Contracts §103.8: the received states of purchase orders and the server's draft POs. */
  private readonly purchasingRule: PurchasingRule;
  /** Contracts §55: when the server saw each stop start and end (`downtime_seen`). */
  readonly downtimeSeen: DowntimeSeen;
  /** Contracts §118.11: the audit of custom roles and role assignments, from `onAccepted`. */
  readonly roleAudit: RoleAudit;
  /** Contracts §127.4: a removed person's sessions, tokens and invites end, from `onAccepted`. */
  readonly personRemoval: PersonRemoval;
  /** Contracts §72.5: the in-memory FTS5 index of the parts (`GET /api/parts/search`). */
  readonly partsSearch: PartsSearch;
  /** Contracts §117: the durable history of the records, written inside the acceptance transaction. */
  private readonly changeLogTable: ChangeLog;
  private readonly backupTask: Backups;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  /** Nodes with `forgotten_at` set (contracts §10): answered with `node_forgotten` before anything else. */
  private readonly forgotten = new Set<string>();
  /** Last write of `node.last_seen_at` / `last_unsynced` per node, to throttle the contact report. */
  private readonly nodeTouches = new Map<string, { at: number; unsynced: number | null }>();
  /** Contracts §90: the station registry, PIN sign-in and who a station's key may act for. */
  readonly stations: Stations;
  /** Contracts §99: the contractor links and whom the signer node may act for. */
  readonly contractorLinks: ContractorLinks;
  /** Contracts §115: the API tokens (nodes of kind `api_token`) and whom their keys may act for. */
  readonly apiTokens: ApiTokens;
  /**
   * Contracts §121: the second factor's rows — TOTP, recovery codes, the half sessions and the
   * policy. No cache: every use reads the database as it is now (a reset or a restore is seen at once).
   */
  readonly secondFactor: SecondFactorStore;
  /** Contracts §121.6: tells the people whose half sessions ended on a wrong answer; swept every minute. */
  readonly factorNotices: FactorNotices;
  /**
   * Contracts §120: single sign-on — the provider, the flows, who an identity is, the sessions an
   * identity opens. Reads the database as it is now (a restore swaps it); never meets the factor step.
   */
  readonly sso: SsoService;
  /** Contracts §99.1: the server's signer node (id and key), set by `build()`. */
  private signer: { node_id: string; keys: KeyPair } | null = null;
  /** Contracts §107: the requester survey — its links, whom the signer answers for, follow-ups. */
  readonly requestSurvey: RequestSurvey;

  private constructor(opts: SyncRuntimeOptions, factorKey: Uint8Array) {
    this.dataDir = opts.dataDir;
    this.instanceId = opts.instanceId;
    this.instanceKey = opts.instanceKey;
    this.policies = opts.policies;
    this.clock = opts.clock ?? systemClock;
    this.logFn = opts.log ?? (() => {});
    this.restoreFault = opts.restoreFault;
    this.followerIdleTimeoutMs = opts.followerIdleTimeoutMs ?? FOLLOWER_IDLE_TIMEOUT_MS;
    this.onPersistFailure = opts.onPersistFailure ?? fatalPersist;
    this.journalIntervalMs = opts.journalIntervalMs ?? 2000;
    this.timezone = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.firstInvite = opts.firstInvite;
    this.newOrgModules = opts.newOrgModules ?? "core";
    this.legacyEpoch = opts.legacyEpoch;
    this.hlc = new HybridClock(opts.instanceId, this.clock);
    this.blobs = new BlobStore(join(opts.dataDir, "blobs"));
    this.stations = new Stations({
      db: () => this.database,
      authority: () => this.auth,
      now: () => this.now(),
      settings: () => this.liveOrg()?.fields.settings,
      hasPin: (personId) => this.hasPin(personId),
      verifyPin: (personId, pin) =>
        verifyPassword(pin, getSecret(this.database, personId)?.pin_hash ?? null),
    });
    this.contractorLinks = new ContractorLinks({
      db: () => this.database,
      authority: () => this.auth,
      now: () => this.now(),
    });
    this.apiTokens = new ApiTokens({
      db: () => this.database,
      authority: () => this.auth,
      now: () => this.now(),
      touchNode: (nodeId, now) => this.touchNode(nodeId, null, now),
      deviceSignedIn: (nodeId, personId, sessionId) =>
        this.deviceSignedIn(nodeId, personId, sessionId),
    });
    this.secondFactor = new SecondFactorStore({
      db: () => this.database,
      now: () => this.now(),
      // Contracts §121.13: no factor write lands while a restore swaps the file.
      writable: () => !this.restoring,
      secretKey: factorKey,
    });
    this.factorNotices = new FactorNotices(this, {
      intervalMs: opts.factorSweepIntervalMs,
      log: this.logFn,
    });
    this.sso = new SsoService(this, {
      fetch: opts.sso?.fetch,
      version: opts.serverVersion ?? resolveVersion(),
    });
    // Reads everything through accessors, so it survives a restore (which swaps the database and
    // rebuilds the authority) and is merely paused while one is in progress.
    this.retentionTask = new Retention({
      journalDir: this.journalDir,
      retentionDays: opts.retentionDays ?? DEFAULT_RETENTION_DAYS,
      db: () => this.database,
      authority: () => this.auth,
      exportedSeq: () => this.exporter.exportedSeq,
      clock: this.clock,
      intervalMs: opts.retentionIntervalMs,
      firstRunDelayMs: opts.retentionFirstRunMs,
      paused: () => this.restoring,
      // Contracts §108.8: electronic records mode keeps the whole trail.
      keepAll: () => this.electronicRecordsOn(),
      log: this.logFn,
      onError: (err) => this.logFn(`retention failed: ${String(err)}`),
      // Contracts §31: old notifications go with the same daily run.
      notifications: (now) =>
        pruneNotifications({
          states: () => this.auth.store.scan("notification"),
          instanceOps: (writes) => this.instanceOps(writes),
          now,
        }),
    });
    const notify = opts.notify ?? {};
    this.automaticLinkUrl = notify.publicUrl ? notify.publicUrl.replace(/\/+$/, "") : null;
    // A live person's name, email and locale for the channels (null once deleted).
    const person = (id: string) => {
      const state = this.auth.store.get("person", id);
      if (state?.cls !== "editable" || isPersonRemoved(state.fields)) return null;
      const { name, locale, email } = state.fields;
      return {
        name: typeof name === "string" ? name : "",
        email: typeof email === "string" ? email : null,
        locale: typeof locale === "string" ? locale : null,
      };
    };
    this.notifyStreams = new NotifyStreams({ now: () => this.now() });
    this.pushRelay = new PushRelay({
      db: () => this.database,
      now: () => this.now(),
      instanceId: () => this.instanceId,
      presence: this.notifyStreams,
      source: () => this.streamFrameSource(),
      // Contracts §127.1: a person without a live membership is told nothing, whatever was queued.
      mayDeliver: (id) => this.roleOf(id) !== null,
      // Contracts §179.1 (c): a registration lives with the session that made it, as a phone token.
      deviceSignedIn: (node, personId, sessionId) => this.deviceSignedIn(node, personId, sessionId),
      fetch: notify.relayFetch,
      schedule: notify.relaySchedule,
      log: this.logFn,
    });
    this.telegram = new TelegramService({
      db: () => this.database,
      clock: this.clock,
      fetch: notify.telegramFetch,
      apiBase: notify.telegramApi,
      linkUrl: () => this.linkUrl(),
      autoPoll: notify.telegramPoll,
      schedule: notify.telegramSchedule,
      person,
      // Contracts §127.1: a person without a live membership is told nothing, whatever was queued.
      mayDeliver: (id) => this.roleOf(id) !== null,
      log: this.logFn,
      audit: (what, personId, detail) => {
        // Contracts §162.5: once per link, whatever the number of starts and restores.
        if (what === "telegram_group_link_stopped" && this.groupLinkAudited(personId, detail))
          return;
        this.audit({ who: personId, what, detail: { person_id: personId, ...detail } });
      },
    });
    this.telegramIntake = new TelegramIntake({ runtime: this, telegram: this.telegram });
    this.telegram.setIntake(this.telegramIntake);
    // Contracts §42: the same notifications by email, from the SMTP settings in `server_secret`.
    this.email = new EmailService({
      db: () => this.database,
      clock: this.clock,
      linkUrl: () => this.linkUrl(),
      person,
      mayDeliver: (id) => this.roleOf(id) !== null,
      log: this.logFn,
      schedule: notify.emailSchedule,
      mailer: notify.emailMailer,
      logo: () => this.emailLogo(),
      // Contracts §92: the live org's template, read at each message.
      mailTemplate: (kind, locale) => mailTemplateOf(this.liveOrg()?.fields.settings, kind, locale),
    });
    // Contracts §91.3: the scheduled reports read the authority's projection and mail through the
    // email channel; the notifier's tick sweeps them (never a replay or a recovery, paused by a
    // restore like every sweep).
    this.reportScheduler = new ReportScheduler({
      db: () => this.database,
      store: () => this.auth.store,
      clock: this.clock,
      email: () => this.email,
      org: () => {
        const org = this.liveOrg();
        const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
        const logo = this.emailLogo();
        return {
          name: text(org?.fields.name) ?? "",
          currency: text(org?.fields.currency),
          logo: logo ? { bytes: logo.bytes, mime: logo.mime } : null,
          theme: docThemeOf(org?.fields.settings),
        };
      },
      linkUrl: () => this.linkUrl(),
      log: this.logFn,
    });
    this.notifier = new Notifier({
      authority: () => this.auth,
      db: () => this.database,
      instanceOps: (writes) => this.instanceOps(writes),
      clock: this.clock,
      log: this.logFn,
      paused: () => this.restoring,
      onCreated: (n) => {
        this.telegram.deliver(n);
        this.email.deliver(n);
        // Contracts §174.3: the open streams of the person; a stream checks the credential again.
        this.notifyStreams.publish(n);
        // Contracts §179.4: then the push relay, so that presence is read after the frame was handed over.
        this.pushRelay.onCreated(n);
      },
      overdueIntervalMs: notify.overdueIntervalMs,
      reportSweep: () => this.reportScheduler.run(),
    });
    // Contracts §24: plans from whatever authority is current and commits through `instanceOps`,
    // the normal commit path; paused while a restore swaps the database.
    this.pmTask = new PmGenerator({
      state: () => this.auth.store,
      push: (writes) => this.instanceOps(writes),
      clock: this.clock,
      intervalMs: opts.pmIntervalMs,
      paused: () => this.restoring,
      log: this.logFn,
      onError: (err) => this.logFn(`PM generator failed: ${String(err)}`),
    });
    // Contracts §38: reacts to accepted checklist answers through the same commit path; its ids
    // are derived, so a sweep at start or a second runner writes nothing twice.
    this.outOfLimitsRule = new OutOfLimitsRule({
      state: () => this.auth.store,
      push: (writes) => this.instanceOps(writes),
      notify: (drafts) => this.notifier.notify(drafts),
      clock: this.clock,
      paused: () => this.restoring,
      log: this.logFn,
      onError: (err) => this.logFn(`out-of-limits rule failed: ${String(err)}`),
    });
    // Contracts §78.4: reacts to accepted approvals through the same commit path; derived ids, so
    // a sweep at start or a second runner writes nothing twice.
    this.approvalsRule = new ApprovalsRule({
      state: () => this.auth.store,
      push: (writes) => this.instanceOps(writes),
      notify: (drafts) => this.notifier.notify(drafts),
      clock: this.clock,
      paused: () => this.restoring,
      log: this.logFn,
      onError: (err) => this.logFn(`approvals rule failed: ${String(err)}`),
    });
    // Contracts §103.8: keeps the received states true and drafts POs below minimum where a site
    // asked for it; derived ids, so a restart or a second runner writes nothing twice.
    this.purchasingRule = new PurchasingRule({
      state: () => this.auth.store,
      push: (writes) => this.instanceOps(writes),
      clock: this.clock,
      intervalMs: opts.purchasingIntervalMs ?? opts.pmIntervalMs,
      paused: () => this.restoring,
      log: this.logFn,
      onError: (err) => this.logFn(`purchasing failed: ${String(err)}`),
    });
    // Contracts §36: reads the stock around every accepted movement inside the same hook and
    // hands the crossings to the notifier; derived ids, so a replay or a sweep writes nothing twice.
    this.stockAlertsRule = new StockAlerts({
      state: () => this.auth.store,
      notify: (drafts) => this.notifier.notify(drafts),
      clock: this.clock,
      paused: () => this.restoring,
      log: this.logFn,
      onError: (err) => this.logFn(`stock alerts failed: ${String(err)}`),
    });
    // Contracts §55: the seen times of the stops, written inside the same hook.
    this.downtimeSeen = new DowntimeSeen({
      db: () => this.database,
      state: () => this.auth.store,
      clock: this.clock,
      log: this.logFn,
    });
    // Contracts §118.11: custom roles saved and removed, roles assigned — never on recovery.
    this.roleAudit = new RoleAudit({
      state: () => this.auth.store,
      audit: (input) => this.audit(input),
    });
    // Contracts §127.4: the removal of a person ends their sessions, tokens and invites — never on
    // recovery, muted while history is imported.
    this.personRemoval = new PersonRemoval({
      db: () => this.database,
      now: () => this.now(),
      state: () => this.auth.store,
      stations: () => this.stations,
      apiTokens: () => this.apiTokens,
      audit: (input) => this.audit(input),
      log: this.logFn,
    });
    // Contracts §72.5: the parts index, read from whatever authority is current; built in
    // `build()` (start, restore, rollback) and after a recovery, kept by `onAccepted`.
    this.partsSearch = new PartsSearch({ state: () => this.auth.store, log: this.logFn });
    this.changeLogTable = new ChangeLog({
      db: () => this.database,
      state: () => this.auth.store,
      log: this.logFn,
    });
    // Contracts §107: mails the survey link after a Done, opens the follow-up of a «No» through
    // the same commit path (derived ids), and tells the signer whom a survey link answers for.
    this.requestSurvey = new RequestSurvey({
      db: () => this.database,
      state: () => this.auth.store,
      signerId: () => this.signer?.node_id ?? null,
      settings: () => this.liveOrg()?.fields.settings,
      push: (writes) => this.instanceOps(writes),
      queueMail: (message) => this.email.queueMessage(message),
      mailOn: () => this.email.settings() !== null,
      linkUrl: () => this.linkUrl(),
      audit: (input) => this.audit(input),
      clock: this.clock,
      paused: () => this.restoring,
      log: this.logFn,
      onError: (err) => this.logFn(`requester survey failed: ${String(err)}`),
    });
    // Contracts §35: the storeroom of every site, an instance-signed create with a derived id — at
    // start, after a site create and after a restore; paused while a restore swaps the database.
    this.storeroomTask = new StoreroomKeeper({
      state: () => this.auth.store,
      push: (writes) => this.instanceOps(writes),
      clock: this.clock,
      paused: () => this.restoring,
      log: this.logFn,
      onError: (err) => this.logFn(`storerooms failed: ${String(err)}`),
    });
    // Contracts §31: reads the database and the sites through accessors, like the tasks above.
    const backups = opts.backups ?? {};
    this.backupTask = new Backups({
      dataDir: this.dataDir,
      instanceId: this.instanceId,
      clock: this.clock,
      zone: () => this.backupZone(),
      snapshot: (name) => this.snapshot({ name }),
      vacuumAudit: (path) => this.auditDb.run("VACUUM INTO $file", { file: path }),
      db: () => this.database,
      serverVersion: opts.serverVersion ?? resolveVersion(),
      schemaVersion: SCHEMA_VERSION,
      paused: () => this.restoring,
      log: this.logFn,
      intervalMs: backups.intervalMs,
      firstRunDelayMs: backups.firstRunDelayMs,
      tryLock: backups.tryLock,
    });
    // Contracts §116.1: reads the authority and the database through accessors, so it survives a
    // restore (which swaps both) and is merely paused while one is in progress. Consumers are
    // registered here, before the first `build()` rebases the cursors.
    this.followers = new LogFollowers({
      authority: () => this.auth,
      db: () => this.database,
      clock: this.clock,
      paused: () => this.restoring,
      intervalMs: opts.followerIntervalMs ?? 2000,
      log: this.logFn,
    });
    for (const consumer of opts.followerConsumers ?? []) this.followers.register(consumer);
    // Contracts §116.10: the webhooks' consumer (an `apply`: its deliveries commit with its cursor).
    this.webhooks = new WebhookService({
      db: () => this.database,
      authority: () => this.auth,
      clock: this.clock,
      linkUrl: () => this.linkUrl(),
      paused: () => this.restoring,
      version: opts.serverVersion ?? resolveVersion(),
      // Contracts §116.11: the audit has no `who` (the server did it) and the admins get the bell notice.
      onPaused: (webhook, at) => {
        this.audit({
          what: "webhook_paused",
          detail: { webhook_id: webhook.id, reason: "failing", failures: webhook.failures },
        });
        const store = this.auth.store;
        void this.notifier
          .notify(
            webhookPausedDrafts(
              {
                get: (entity, id) => store.get(entity, id),
                scan: (entity) => store.scan(entity),
                systemActorId: SYSTEM_ACTOR_ID,
              },
              webhook,
              at,
            ),
          )
          .catch((err: unknown) => this.logFn(`webhook notice failed: ${String(err)}`));
      },
      log: this.logFn,
      ...opts.webhooks,
    });
    this.followers.register(this.webhooks.consumer());
    // Contracts §119.7: the automations' consumer, right after the webhooks' (an `apply`: its runs
    // and timers commit with its cursor). Every write goes through `instanceOps` after the owner's
    // own check (`writeCheckFor`); notices through the notifier.
    this.automations = new AutomationService({
      db: () => this.database,
      authority: () => this.auth,
      clock: this.clock,
      linkUrl: () => this.linkUrl(),
      paused: () => this.restoring,
      nodeId: () => this.nodeId,
      instanceOps: (writes) => this.instanceOps(writes),
      writeCheckFor: (actor, op) => this.writeCheckFor(actor, op),
      canReadState: (actor, state) => this.canReadState(actor, state),
      notify: (drafts) => this.notifier.notify(drafts),
      // Contracts §119.23: the webhook action is a delivery of §116's pump, not a second way out.
      postWebhook: (input) => this.webhooks.enqueue(input),
      audit: (input) => {
        this.audit(input);
      },
      log: this.logFn,
      ...opts.automations,
    });
    this.followers.register(this.automations.consumer());
  }

  static async open(opts: SyncRuntimeOptions): Promise<SyncRuntime> {
    // Contracts §128.4: first of all, before `lkup.db` is opened (which would create it when missing and
    // seed a new plant): a restore that was cut off is put back, or finished, or the start is refused.
    const recovery = await recoverUnfinishedRestore(opts.dataDir, { log: opts.log });
    // Contracts §121.14: the TOTP secrets are stored under a key derived from the instance key.
    const rt = new SyncRuntime(opts, await instanceSecretKey(opts.instanceKey.privateKey));
    await rt.openDatabase();
    rt.auditDb = await openAuditLog(join(rt.dataDir, AUDIT_FILE), rt.database);
    rt.auditRecovery(recovery);
    await rt.partsSearch.open();
    await rt.build();
    rt.logUnreadableFactors();
    await rt.seedIfEmpty();
    // Contracts §35: every site has its storeroom before anyone connects (the demo seeder and the
    // first phone rely on it).
    await rt.storeroomTask.runNow();
    rt.startJournal();
    rt.followers.start();
    rt.webhooks.start();
    // Contracts §119.13: after the webhooks; the scan arms what already waits.
    rt.automations.start();
    rt.retentionTask.start();
    rt.factorNotices.start();
    rt.notifier.start();
    // Never holds the start-up: a server without internet just shows `error: unreachable`.
    void rt.telegram.start();
    rt.email.start();
    rt.pushRelay.start();
    rt.pmTask.start();
    rt.outOfLimitsRule.start();
    void rt.outOfLimitsRule.runNow();
    rt.approvalsRule.start();
    void rt.approvalsRule.runNow();
    rt.requestSurvey.start();
    void rt.requestSurvey.runNow();
    rt.stockAlertsRule.start();
    void rt.stockAlertsRule.runNow();
    rt.purchasingRule.start();
    rt.backupTask.start();
    return rt;
  }

  get db(): SqliteDriver {
    return this.database;
  }

  /** Contracts §121.14: says how many authenticators cannot be read under this instance's key. */
  private logUnreadableFactors(): void {
    const n = this.secondFactor.unreadableCount();
    if (n > 0) {
      this.logFn(
        `second factor: ${n} authenticator secret(s) cannot be read (the instance key differs from the one they were stored under); those people sign in with a recovery code or are reset in Settings → Security`,
      );
    }
  }

  get authority(): Authority {
    return this.auth;
  }

  get epoch(): string {
    return this.auth.epoch;
  }

  get epochs(): readonly Epoch[] {
    return this.chain;
  }

  /** The admin's readout after a restore (`GET /api/admin/server`); null outside one. */
  recoveryStatus(): RecoveryStatus | null {
    const current = this.chain[this.chain.length - 1];
    const from = current?.restored_from_epoch;
    if (!current || !from) return null;
    const back = this.auth.recoveredFrom(from);
    return {
      restored_from_epoch: from,
      restored_seq: current.restored_seq ?? 0,
      returned: back.count,
      highest_returned: back.highest,
      known_gaps: this.auth.knownGaps(),
    };
  }

  get journal(): JournalExporter {
    return this.exporter;
  }

  /** The history of the records (contracts §117): the table, its backfill and the route's page. */
  get changeLog(): ChangeLog {
    return this.changeLogTable;
  }

  /** The retention task (contracts §11); tests call `retention.runNow()` with a manual clock. */
  get retention(): Retention {
    return this.retentionTask;
  }

  /** The nightly snapshot and the `full` copies (contracts §31); tests call `backups.runNow()`. */
  get backups(): Backups {
    return this.backupTask;
  }

  /**
   * The zone of the nightly snapshot (contracts §31): the oldest live site's timezone, else the
   * server's own.
   */
  backupZone(): string {
    const siteId = this.defaultSiteId();
    const site = siteId ? this.auth.store.get("site", siteId) : undefined;
    if (site?.cls === "editable") return pmZone(site.fields.timezone);
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  /**
   * The PM generator (contracts §24): `runNow()`, `settled()`, and `onGenerated(listener)` for
   * whatever should follow a generated work order (a `pm_generated` notification). The work order
   * itself is an ordinary instance-signed commit, so after-commit rules see it too.
   */
  get pm(): PmGenerator {
    return this.pmTask;
  }

  /** The out-of-limits rule (contracts §38): `runNow()` sweeps, `idle()` waits, `onChanged`. */
  get outOfLimits(): OutOfLimitsRule {
    return this.outOfLimitsRule;
  }

  /** The approvals rule (contracts §78.4): `runNow()` sweeps, `idle()` waits, `onChanged`. */
  get approvals(): ApprovalsRule {
    return this.approvalsRule;
  }

  /** The purchasing rule (contracts §103.8): `runNow()`, `idle()`. */
  get purchasing(): PurchasingRule {
    return this.purchasingRule;
  }

  /** The stock alerts (contracts §36): `runNow()` sweeps, `idle()` waits, `onChanged`. */
  get stockAlerts(): StockAlerts {
    return this.stockAlertsRule;
  }

  /** The storeroom keeper (contracts §35): `runNow()` and `settled()` for tests. */
  get storerooms(): StoreroomKeeper {
    return this.storeroomTask;
  }

  /** The server itself as a node: its id is the instance id, its key the instance key. */
  get nodeId(): string {
    return this.instanceId;
  }

  get dbPath(): string {
    return join(this.dataDir, DB_FILE);
  }

  get journalDir(): string {
    return join(this.dataDir, "backups", "journal");
  }

  get snapshotDir(): string {
    return join(this.dataDir, "backups", "snapshots");
  }

  now(): number {
    return this.clock.now();
  }

  // ----- start-up -----

  private async openDatabase(): Promise<void> {
    this.database = await openDatabase(this.dbPath);
    const migrated = migrate(this.database);
    if (migrated.applied.length > 0) {
      this.logFn(`applied migrations: ${migrated.applied.join(", ")}`);
    }
    const meta = ensureMeta(this.database, { instanceId: this.instanceId });
    if (meta.instanceId !== this.instanceId) {
      this.logFn(
        `warning: lkup.db belongs to instance ${meta.instanceId}, config.json says ${this.instanceId}`,
      );
    }
  }

  /** Epoch chain from the table; the first run (or a phase-0 database) inserts the initial epoch. */
  private ensureEpochs(): Epoch[] {
    const rows = this.database.all<Epoch>(
      "SELECT id, restored_from_epoch, restored_seq FROM epochs ORDER BY created_at, id",
    );
    if (rows.length > 0) return rows;
    const legacy = this.legacyEpoch ?? readMeta(this.database, "epoch");
    this.legacyEpoch = undefined;
    const id = legacy && isUlid(legacy) ? legacy : ulid(this.now());
    this.database.run(
      "INSERT INTO epochs (id, restored_from_epoch, restored_seq, created_at) VALUES ($id, NULL, NULL, $now)",
      { id, now: this.now() },
    );
    this.logFn(legacy ? `epoch ${id} imported from config.json` : `epoch ${id} created`);
    return [{ id, restored_from_epoch: null, restored_seq: null }];
  }

  /**
   * Registers every node row of the database with the authority (with its `revoked` flag), refills
   * the set of forgotten devices and forgets the touches: `build()` and, after the access carry,
   * `restore` (contracts §128.1; `Authority.registerNode` overwrites).
   */
  private async registerNodes(): Promise<void> {
    this.forgotten.clear();
    this.nodeTouches.clear();
    for (const row of allNodeRows(this.database)) {
      if (row.forgotten_at !== null) this.forgotten.add(row.id);
      await this.auth.registerNode({
        node_id: row.id,
        // Contracts §99.1: the signer is bound to nobody (its own id), so even the default rule
        // could never let it act for a person or the system; the hook decides every op of it.
        // Contracts §115.1: so is an API token's node (its person is the row's `person_id`).
        actor_id:
          row.kind === "signer" || row.kind === "api_token"
            ? row.id
            : (row.person_id ?? SYSTEM_ACTOR_ID),
        public_key: row.public_key,
        revoked: row.revoked_at !== null,
      });
    }
  }

  /** Builds the authority from the database: epochs, nodes, the whole ops log, actors. */
  private async build(): Promise<void> {
    this.chain = this.ensureEpochs();
    this.projection = new Projection(this.database);
    this.auth = new Authority({
      instanceKey: this.instanceKey,
      policies: this.policies.policies,
      writeCheck: this.policies.writeCheck,
      readPredicate: this.policies.readPredicate,
      clock: this.clock,
      instanceId: this.instanceId,
      epochs: this.chain,
      hooks: {
        commit: (entry, apply) => this.persist(entry, apply),
        hasBlob: (sha) => this.blobs.has(sha),
        // Contracts §25: never called for replays (`loadLog`) or recovery.
        onAccepted: (op) => {
          // Contracts §116.2: first. A hook below that throws (the parts index writes to the
          // database) must not cost the follower its mark: the op is committed either way, and an
          // unmarked one is passed over as quiet for good. The pass itself runs on a later
          // macrotask, so it still sees what the rules below did.
          this.followers.onAccepted(op);
          this.notifier.onAccepted(op);
          this.outOfLimitsRule.onAccepted(op);
          this.approvalsRule.onAccepted(op);
          this.purchasingRule.onAccepted(op);
          this.requestSurvey.onAccepted(op);
          this.stockAlertsRule.onAccepted(op);
          this.downtimeSeen.onAccepted(op);
          this.partsSearch.onAccepted(op);
          this.roleAudit.onAccepted(op);
          this.personRemoval.onAccepted(op);
        },
        // Contracts §90: a station's key acts only for a person with a live PIN session on it.
        // Contracts §99.1: the signer node only for a contractor with a live link (never undefined).
        // Contracts §107.4: a survey link's id before the contractors (any other id falls through).
        // Contracts §159.2: the signer node for a person who linked a Telegram chat (undefined for
        // anyone else, so the contractor links decide as before).
        // Contracts §115.3: an API token's node only for its person while the token is active
        // (never undefined for a token node).
        nodeActor: (node, actorId) =>
          this.stations.actorFor(node.node_id, actorId) ??
          this.requestSurvey.actorFor(node.node_id, actorId) ??
          this.telegramIntake.actorFor(node.node_id, actorId) ??
          this.contractorLinks.actorFor(node.node_id, actorId) ??
          this.apiTokens.actorFor(node.node_id, actorId),
      },
    });
    if (!getNodeRow(this.database, this.nodeId)) {
      insertNodeRow(this.database, {
        id: this.nodeId,
        person_id: null,
        kind: "server",
        public_key: this.instanceKey.publicKeyB64,
        label: "this server",
        created_at: this.now(),
      });
    }
    // Contracts §99.1: the signer node and its key (made once, read back after a restore).
    this.signer = await ensureSigner(this.database, this.now());
    this.contractorLinks.signerId = this.signer.node_id;
    this.stations.load();
    // Contracts §115.1: the token node ids and a clean key cache (start, restore).
    this.apiTokens.load();
    await this.registerNodes();
    // Retention (contracts §11): the floor first, then the tail. A floor of an earlier epoch (a
    // restored snapshot) contributes its states with seq 0: the current epoch's log starts at 1.
    const floors = this.projection.loadFloors();
    for (const epoch of this.chain) {
      const floor = floors.get(epoch.id);
      if (floor) this.auth.loadFloor({ ...floor, seq: epoch.id === this.epoch ? floor.seq : 0 });
    }
    const ops = this.projection.loadOps();
    const { loaded } = await this.auth.loadLog(ops);
    // Contracts §117.8: the first start after the migration fills the history from the log.
    this.changeLogTable.backfillIfNeeded({
      policies: this.policies.policies,
      chain: this.chain,
      floors,
      ops,
      now: this.now(),
    });
    syncAllActors(this.auth);
    // Contracts §72.5: the parts index from the state just built (start, restore, rollback).
    this.partsSearch.rebuild();
    this.logFn(
      `epoch ${this.epoch}, ${loaded} ops replayed, seq_high ${this.auth.seq_high}, log floor ${this.auth.floor_seq}`,
    );
    // Contracts §116.4: last, once the authority and its log are what the cursors are checked against.
    this.followers.rebase();
  }

  private startJournal(): void {
    this.exporter = new JournalExporter({
      dir: this.journalDir,
      epoch: this.epoch,
      log: () => this.auth.log,
      floor: () => this.auth.floor_seq,
      db: this.database,
      clock: this.clock,
      intervalMs: this.journalIntervalMs,
      onError: (err) => this.logFn(`journal export failed: ${String(err)}`),
    });
    this.exporter.start();
  }

  /** The transaction boundary of every commit (plan 5.2). */
  private persist(entry: LogEntry, apply: () => void): void {
    this.notifier.beforeCommit(entry);
    try {
      this.database.transaction(() => {
        const now = this.now();
        this.projection.insertOp(entry, now);
        // Contracts §117.5: the record as it was, read before `apply()` replaces it.
        const accepted = entry.op.result.status === "accepted";
        const seen = accepted ? seenBefore(this.auth.store, entry.op) : null;
        apply();
        if (accepted) {
          const state = this.auth.store.get(entry.op.entity, entry.op.entity_id);
          if (state) this.projection.upsertState(state);
          this.projection.bumpCounter(entry.op.result);
          const line = seen
            ? changeRowOf(entry.op, seen, state, {
                receivedAt: now,
                nodeKind: this.changeLogTable.nodeKind(entry.op),
              })
            : null;
          if (line) this.changeLogTable.record(line);
        }
      });
    } catch (err) {
      this.onPersistFailure(err);
    }
    if (entry.op.result.status === "accepted") {
      syncActorsAfter(this.auth, entry.op);
      if (triggersPm(entry.op) || wakesMeterSchedule(this.auth.store, entry.op)) {
        this.pmTask.trigger();
      }
      // Contracts §35: a new site gets its storeroom (outside this commit, on the next tick).
      if (entry.op.entity === "site" && entry.op.kind === "create") this.storeroomTask.trigger();
    }
    this.scheduleHint();
  }

  /** One `seq` frame per tick however many ops a push committed. */
  private scheduleHint(): void {
    if (this.hintTimer) return;
    this.hintTimer = setTimeout(() => {
      this.hintTimer = null;
      this.hub.broadcast({ type: "seq", epoch: this.epoch, seq_high: this.auth.seq_high });
    }, 0);
  }

  // ----- instance-signed ops -----

  /**
   * Signs ops with the instance key as the system actor and pushes them. An op on an existing
   * record is stamped after every field clock the record carries, so it is causally after the
   * writes it reacts to (the PM generator's bookkeeping after a manager's postpone from a phone
   * whose clock runs ahead, an admin edit after a phone's).
   */
  async instanceOps(writes: readonly InstanceWrite[]): Promise<PushResult> {
    const ops = [];
    for (const w of writes) {
      this.observeClocks(w.entity, w.entity_id);
      ops.push(
        await signOp(
          {
            op_id: w.op_id ?? ulid(this.now()),
            hlc: this.hlc.send(),
            node_id: this.nodeId,
            actor_id: SYSTEM_ACTOR_ID,
            entity: w.entity,
            entity_id: w.entity_id,
            kind: w.kind,
            payload: w.payload,
            schema_v: this.policies.policies.schema_v,
          },
          this.instanceKey.privateKey,
        ),
      );
    }
    return this.auth.push(ops, { node_id: this.nodeId });
  }

  /**
   * Contracts §99.1: signs ops with the signer node's key for a person who has no device (a
   * contractor through a link) and pushes them through the authority like a device's push — the
   * matrix (the `nodeActor` hook gives the confined actor), the invariants, the numbering and
   * `onAccepted`. The payload is completed like `ClientNode.localWrite` does (`by`/`at`,
   * `created_at`/`updated_at`). Unlike `instanceOps` nothing here passes past the matrix.
   */
  async signerOps(personId: string, writes: readonly InstanceWrite[]): Promise<PushResult> {
    const signer = this.signer;
    if (!signer) throw new Error("the signer node is not ready");
    const ops = [];
    for (const w of writes) {
      this.observeClocks(w.entity, w.entity_id);
      ops.push(
        await signOp(
          {
            op_id: w.op_id ?? ulid(this.now()),
            hlc: this.hlc.send(),
            node_id: signer.node_id,
            actor_id: personId,
            entity: w.entity,
            entity_id: w.entity_id,
            kind: w.kind,
            payload: fillOpPayload(w.kind, w.payload, personId, this.now()),
            schema_v: this.policies.policies.schema_v,
          },
          signer.keys.privateKey,
        ),
      );
    }
    return this.auth.push(ops, { node_id: signer.node_id });
  }

  /**
   * Contracts §115.3: signs ops with an API token node's key for the person the token acts for and
   * pushes them through the authority like a device's push — the matrix (the `nodeActor` hook
   * gives the person's ordinary actor while the token is active and `write`), the invariants, the
   * numbering and `onAccepted`; never `instanceOps`. The payload is completed like `signerOps`
   * does (keys already present win, so the API's own fills stay).
   */
  async tokenOps(nodeId: string, writes: readonly InstanceWrite[]): Promise<PushResult> {
    const token = this.apiTokens.rowOf(nodeId);
    if (!token) throw new Error("unknown API token");
    const keys = await this.apiTokens.keysOf(nodeId);
    const ops = [];
    for (const w of writes) {
      this.observeClocks(w.entity, w.entity_id);
      ops.push(
        await signOp(
          {
            op_id: w.op_id ?? ulid(this.now()),
            hlc: this.hlc.send(),
            node_id: nodeId,
            actor_id: token.person_id,
            entity: w.entity,
            entity_id: w.entity_id,
            kind: w.kind,
            payload: fillOpPayload(w.kind, w.payload, token.person_id, this.now()),
            schema_v: this.policies.policies.schema_v,
          },
          keys.privateKey,
        ),
      );
    }
    return this.auth.push(ops, { node_id: nodeId });
  }

  /**
   * Contracts §115.3: the authority's own write check for an op not signed yet — the matrix, as
   * `Authority.validate` would call it (null = allowed, else the reason). `op` is the write as an
   * unsigned `Op` (`actor_id` = the person, `node_id` = the token's node, the filled payload).
   */
  writeCheckFor(actor: ActorCtx, op: Op): string | null {
    const { lookup, scan } = this.auth.store;
    return this.policies.writeCheck({
      actor,
      op,
      current: this.auth.store.get(op.entity, op.entity_id),
      lookup,
      scan,
    });
  }

  /** Contracts §115.3: whether the actor may read the state — the predicate `bootstrap` applies. */
  canReadState(actor: ActorCtx, state: EntityState): boolean {
    const { lookup, scan } = this.auth.store;
    return this.policies.readPredicate({ actor, state, lookup, scan });
  }

  /** Contracts §99.1: the signer node's id (null before the first `build()`). */
  get signerNodeId(): string | null {
    return this.signer?.node_id ?? null;
  }

  /**
   * Runs `fn` with the after-commit work held (contracts §33): the PM generator stopped and the
   * notification rules silent, so a bulk import of history (the demo plant) is neither answered
   * with generated work orders computed from half the data nor announced as news. Both resume
   * afterwards, and the generator runs once at once.
   */
  async holdSideEffects<T>(fn: () => Promise<T>): Promise<T> {
    // Contracts §116.2: what is committed meanwhile is quiet for the log followers too.
    this.followers.mute(true);
    // Contracts §119.13: no run is executed and no timer fires while history is imported.
    this.automations.mute(true);
    await this.automations.idle();
    this.pmTask.stop();
    await this.pmTask.settled();
    this.outOfLimitsRule.mute(true);
    await this.outOfLimitsRule.idle();
    this.approvalsRule.mute(true);
    await this.approvalsRule.idle();
    this.requestSurvey.mute(true);
    await this.requestSurvey.idle();
    this.stockAlertsRule.mute(true);
    await this.stockAlertsRule.idle();
    this.purchasingRule.mute(true);
    await this.purchasingRule.idle();
    this.notifier.mute(true);
    // Contracts §55: history is not something the server saw happen.
    this.downtimeSeen.mute(true);
    this.roleAudit.mute(true);
    this.personRemoval.mute(true);
    try {
      return await fn();
    } finally {
      this.followers.mute(false);
      this.followers.nudge();
      this.roleAudit.mute(false);
      this.personRemoval.mute(false);
      this.automations.mute(false);
      this.downtimeSeen.mute(false);
      this.notifier.mute(false);
      this.outOfLimitsRule.mute(false);
      this.approvalsRule.mute(false);
      this.requestSurvey.mute(false);
      this.stockAlertsRule.mute(false);
      this.purchasingRule.mute(false);
      this.pmTask.start();
      this.purchasingRule.trigger();
      void this.outOfLimitsRule.runNow();
      void this.approvalsRule.runNow();
      void this.stockAlertsRule.runNow();
    }
  }

  private observeClocks(entity: string, entityId: string): void {
    const state = this.auth.store.get(entity, entityId);
    if (state?.cls !== "editable") return;
    let latest: string | null = null;
    for (const stamp of Object.values(state._clocks)) {
      if (latest === null || compareHlc(stamp.hlc, latest) > 0) latest = stamp.hlc;
    }
    if (latest === null) return;
    try {
      this.hlc.receive(latest);
    } catch {
      // A stamp more than the drift ahead of this clock cannot be in state; keep our own time.
    }
  }

  /**
   * Whether the state holds a plant: any organization or any person (deleted ones too — a row that
   * exists was made by someone). Not `seq_high`: the epoch of a server restored with the journal off
   * has no op yet (`seq_high` 0) while its state, from the snapshot, holds the whole plant (contracts
   * §126.5); the same after retention pruned everything, the floor holding the state (§11).
   */
  private hasPlant(): boolean {
    for (const _ of this.auth.store.scan("org")) return true;
    for (const _ of this.auth.store.scan("person")) return true;
    return false;
  }

  private async seedIfEmpty(): Promise<void> {
    const firstInvitePath = join(this.dataDir, FIRST_INVITE_FILE);
    // "Empty" is a state with no organization and no person, not an epoch with no op: a restored
    // server seeded a second plant, and its fixed first invite failed on `UNIQUE invite.code_hash`.
    if (this.hasPlant()) {
      // Not the first run: drop the reminder file once its invite is gone or used.
      if (existsSync(firstInvitePath)) {
        const code = normalizeInviteCode(readFileSync(firstInvitePath, "utf8"));
        const invite = code ? getInvite(this.database, await inviteCodeHash(code)) : undefined;
        if (!invite || invite.used_at !== null) rmSync(firstInvitePath, { force: true });
        else if (invite.expires_at <= this.now())
          await this.renewFirstInvite(invite, firstInvitePath);
      }
      return;
    }
    const now = this.now();
    const orgId = ulid(now);
    const siteId = ulid(now);
    const personId = ulid(now);
    const membershipId = ulid(now);
    const res = await this.instanceOps([
      {
        entity: "org",
        entity_id: orgId,
        kind: "create",
        payload: {
          name: "LineKeeper Up",
          currency: "USD",
          // Contracts §95.1: a new plant starts simple — the core only; Settings → Modules turns
          // the rest on. An organization that exists already is never touched here.
          ...(this.newOrgModules === "core" ? { settings: { modules: newOrgModules() } } : {}),
          created_at: now,
          updated_at: now,
        },
      },
      {
        entity: "site",
        entity_id: siteId,
        kind: "create",
        payload: {
          org_id: orgId,
          name: "Main site",
          timezone: this.timezone,
          locale: "en-US",
          currency: "USD",
          created_at: now,
          updated_at: now,
        },
      },
      {
        entity: "person",
        entity_id: personId,
        kind: "create",
        payload: { name: "Admin", created_at: now, updated_at: now },
      },
      {
        entity: "membership",
        entity_id: membershipId,
        kind: "create",
        payload: {
          person_id: personId,
          site_id: siteId,
          role: "admin",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    if (res.rejected.length > 0) {
      throw new Error(`first-run seed rejected: ${res.rejected.map((r) => r.reason).join("; ")}`);
    }
    const fixed = this.firstInvite ? normalizeInviteCode(this.firstInvite) : null;
    if (this.firstInvite && !fixed) throw new Error("LKUP_FIRST_INVITE is not a valid code");
    const invite = await this.createInvite(personId, FIRST_INVITE_TTL_MS, fixed ?? undefined);
    writeFileSync(firstInvitePath, `${invite.code}\n`, { mode: 0o600 });
    try {
      chmodSync(firstInvitePath, 0o600);
    } catch {
      // Windows has no POSIX modes.
    }
    this.logFn(
      `seeded org "LineKeeper Up", site "Main site" (${this.timezone}), person "Admin"; modules: ${this.newOrgModules === "core" ? "core only" : "all on"}`,
    );
    this.logFn(`first admin invite: ${invite.code}`);
  }

  // ----- people, invites, nodes, sessions -----

  /**
   * The address links in messages point at (contracts §32): the org's `settings.link_url`, read
   * from the authority's state on every call (a changed setting applies at once), else the
   * automatic one.
   */
  linkUrl(): string | null {
    return linkUrlInUse(this.liveOrg()?.fields.settings, this.automaticLinkUrl);
  }

  /** The live org with the smallest id (the one `linkUrl` and the PDF read), or undefined. */
  /**
   * Contracts §74.1: the largest file the org accepts, in bytes — `settings.max_file_mb` (1–200,
   * default 25) of the live org; the blob upload and the restricted upload refuse above it.
   */
  maxFileBytes(): number {
    return maxFileBytes(this.liveOrg()?.fields.settings);
  }

  private liveOrg(): EditableState | undefined {
    let org: EditableState | undefined;
    for (const state of this.auth.store.editable.values()) {
      if (state.entity !== "org" || state.fields.deleted_at) continue;
      if (!org || state.entity_id < org.entity_id) org = state;
    }
    return org;
  }

  /**
   * Contracts §66.7: the org's logo for an email — the bytes of `settings.logo_sha` when the
   * server holds them, PNG/JPEG of at most 1 MB, with the org's name for `alt`; else null.
   */
  emailLogo(): EmailLogo | null {
    const org = this.liveOrg();
    const file = logoFileOf(this.database, this.blobs, logoShaOf(org?.fields.settings));
    if (!file || file.size > EMAIL_LOGO_MAX_BYTES) return null;
    const name = org?.fields.name;
    return {
      bytes: new Uint8Array(readFileSync(this.blobs.finalPath(file.sha))),
      mime: file.mime,
      alt: typeof name === "string" ? name : "",
    };
  }

  /** Oldest live site, the default for admin-created memberships. */
  defaultSiteId(): string | undefined {
    return liveSiteIds(this.auth.store).sort()[0];
  }

  async createPerson(input: {
    name: string;
    role: Role;
    site_id?: string;
    /** The login of `POST /api/sign-in` (contracts §18); the route validates it. */
    email?: string;
  }): Promise<{ person_id: string } | Failure> {
    const siteId = input.site_id ?? this.defaultSiteId();
    if (!siteId) return { ok: false, status: 409, error: "no_site" };
    if (!this.auth.store.get("site", siteId)) {
      return { ok: false, status: 404, error: "site_not_found" };
    }
    const now = this.now();
    const personId = ulid(now);
    const res = await this.instanceOps([
      {
        entity: "person",
        entity_id: personId,
        kind: "create",
        payload: {
          name: input.name,
          ...(input.email === undefined ? {} : { email: input.email }),
          created_at: now,
          updated_at: now,
        },
      },
      {
        entity: "membership",
        entity_id: ulid(now),
        kind: "create",
        payload: {
          person_id: personId,
          site_id: siteId,
          role: input.role,
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    if (res.rejected.length > 0) {
      return { ok: false, status: 409, error: "rejected", reason: res.rejected[0]?.reason };
    }
    return { person_id: personId };
  }

  async createInvite(
    personId: string,
    ttlMs: number,
    fixedCode?: string,
    /** Contracts §127.4: the administrator who made it; removing them deletes it, unused. */
    createdBy?: string,
  ): Promise<{ code: string; expires_at: number }> {
    // The instance's own actor is no person: an invite for it would pair a device as the system.
    if (personId === SYSTEM_ACTOR_ID)
      throw new Error("createInvite: the system actor is no person");
    const normalized = fixedCode ?? normalizeInviteCode(generateInviteCode());
    if (!normalized) throw new Error("invite code generation failed");
    const now = this.now();
    const expires_at = now + ttlMs;
    const codeHash = await inviteCodeHash(normalized);
    if (this.restoring) throw new Restoring(); // contracts §128.1, as `setPassword`
    insertInvite(this.database, {
      code_hash: codeHash,
      person_id: personId,
      created_by: createdBy ?? null,
      created_at: now,
      expires_at,
    });
    return { code: formatInviteCode(normalized), expires_at };
  }

  /** Shape check of the `node` object of `/api/pair`, `/api/sign-in` and `/api/pair/request`. */
  async validateNode(input: PairInput["node"]): Promise<NodeInput | null> {
    const { node_id, public_key, kind } = input;
    const label = input.label;
    if (typeof node_id !== "string" || !isUlid(node_id)) return null;
    if (typeof public_key !== "string") return null;
    if (typeof kind !== "string" || !(PAIR_NODE_KINDS as readonly string[]).includes(kind)) {
      return null;
    }
    if (label !== undefined && label !== null && typeof label !== "string") return null;
    try {
      await importPublicKeyB64(public_key);
    } catch {
      return null;
    }
    return { node_id, public_key, kind, label: label ?? null };
  }

  /**
   * Whether this node may open a session at all (contracts §10, §2.1): a forgotten device (by id
   * or key) must wipe first; an existing id must carry the same key; a revoked node stays out.
   */
  nodeGate(node: NodeInput): Failure | { existing: NodeRow | undefined } {
    const existing = getNodeRow(this.database, node.node_id);
    if (existing?.forgotten_at != null || forgottenNodeByKey(this.database, node.public_key)) {
      return { ok: false, status: 403, error: "node_forgotten" };
    }
    if (existing) {
      if (existing.public_key !== node.public_key) {
        return { ok: false, status: 403, error: "node_key_mismatch" };
      }
      // Contracts §99.1: the server's own nodes (itself and the signer) have public keys anyone
      // may read; nobody signs in on them or binds them to a person. Contracts §115.1: nor on an
      // API token's node.
      if (
        existing.kind === "server" ||
        existing.kind === "signer" ||
        existing.kind === "api_token"
      ) {
        return { ok: false, status: 403, error: "node_reserved" };
      }
      if (existing.revoked_at !== null) return { ok: false, status: 403, error: "node_revoked" };
      // Contracts §90: a station's key never gets a personal session; PIN sign-in only.
      if (this.stations.isStation(existing.id)) {
        return { ok: false, status: 403, error: "node_station" };
      }
    }
    return { existing };
  }

  /**
   * Contracts §128.3: a sign-in that re-binds a known device to another person (`null` counts as
   * another) must show the device's own key. `null` = no re-bind, or a proof that holds. The two
   * refusals carry their audit `reason`: no proof → `426 client_too_old` (an app that does not
   * send one yet), a proof that is malformed, off the clock, made for another server or not signed
   * by the node's key → `403`.
   */
  async nodeProofRefusal(
    existing: NodeRow | undefined,
    personId: string,
    proof: unknown,
  ): Promise<Failure | null> {
    if (existing === undefined || existing.person_id === personId) return null;
    if (proof === undefined) {
      return { ok: false, status: 426, error: "client_too_old", reason: "node_proof_missing" };
    }
    const invalid: Failure = {
      ok: false,
      status: 403,
      error: "node_proof_invalid",
      reason: "node_proof_invalid",
    };
    if (typeof proof !== "object" || proof === null || Array.isArray(proof)) return invalid;
    const { at, sig } = proof as { at?: unknown; sig?: unknown };
    if (typeof at !== "number" || !Number.isInteger(at) || typeof sig !== "string") return invalid;
    if (Math.abs(this.now() - at) > NODE_PROOF_WINDOW_MS) return invalid;
    let key: CryptoKey;
    try {
      key = await importPublicKeyB64(existing.public_key);
    } catch {
      return invalid;
    }
    // Format 2: the message names this server, so a proof made for another instance is invalid.
    const message = nodeProofMessage(this.instanceId, existing.id, at);
    return (await verifyBytes(key, message, sig)) ? null : invalid;
  }

  /**
   * Registers the node for the person (or re-binds a known node of the same key) and opens a
   * session; `alongside` runs inside the same transaction (marking the invite used, or the pair
   * request claimed, or an SSO flow done). `options.hardExpiresAt` (contracts §120.9, an SSO
   * provider's `session_days`) is an absolute end the session never slides past; absent = the
   * sliding 30 days. `options.nodeProof` (contracts §128.3) is what a re-bind of a known node to
   * another person must carry; the previous person's sessions on the node end in the same
   * transaction, before the new one is written. No re-bind: the proof is ignored.
   */
  async openSession(
    node: NodeInput,
    existing: NodeRow | undefined,
    personId: string,
    alongside?: () => void,
    options: { hardExpiresAt?: number | null; nodeProof?: unknown } = {},
  ): Promise<PairResult | Failure> {
    const actor = personId === SYSTEM_ACTOR_ID ? undefined : this.auth.getActor(personId);
    if (!actor) return { ok: false, status: 403, error: "actor_unknown" };
    const proven = existing !== undefined && existing.person_id !== personId;
    if (proven) {
      const refused = await this.nodeProofRefusal(existing, personId, options.nodeProof);
      if (refused) return refused;
    }
    const now = this.now();
    const token = generateSessionToken();
    const tokenHash = await sessionTokenHash(token);
    if (!existing) {
      await this.auth.registerNode({
        node_id: node.node_id,
        actor_id: personId,
        public_key: node.public_key,
        revoked: false,
      });
    }
    // Contracts §121.13, review2 N3: a restore that began during the awaits above is about to swap
    // the file; a session written now would land in the restored one, past every check the live
    // file would have asked for. Synchronous from here to the transaction.
    if (this.restoring) return { ok: false, status: 503, error: "restoring" };
    // The row the caller read may be older than the awaits above: the device may have been bound to
    // someone else since. What is judged is the binding as it is now (contracts §128.3).
    const bound = existing ? getNodeRow(this.database, node.node_id) : undefined;
    const rebind = bound !== undefined && bound.person_id !== personId;
    if (rebind && !proven) {
      return { ok: false, status: 426, error: "client_too_old", reason: "node_proof_missing" };
    }
    this.database.transaction(() => {
      if (existing) {
        // Contracts §128.3: the proof held, so the device is the person's no more — their sessions
        // on it end before the new person's is written.
        if (rebind) revokeNodeSessions(this.database, node.node_id, now);
        bindNodeRow(this.database, node.node_id, personId, node.label, now);
      } else {
        insertNodeRow(this.database, {
          id: node.node_id,
          person_id: personId,
          kind: node.kind,
          public_key: node.public_key,
          label: node.label,
          created_at: now,
        });
      }
      alongside?.();
      insertSession(this.database, {
        token_hash: tokenHash,
        person_id: personId,
        role: actor.role,
        node_id: node.node_id,
        now,
        hardExpiresAt: options.hardExpiresAt ?? null,
      });
    });
    if (existing) this.auth.bindNode(node.node_id, personId);
    return {
      token,
      person_id: personId,
      role: actor.role,
      site_ids: actor.site_ids,
      node_id: node.node_id,
    };
  }

  /** `POST /api/pair`: invite → node registration → session. */
  async pair(input: PairInput): Promise<PairResult | Failure> {
    const invalid: Failure = { ok: false, status: 400, error: "invalid" };
    const code = normalizeInviteCode(input.code);
    if (!code) return invalid;
    const node = await this.validateNode(input.node);
    if (!node) return invalid;
    // Contracts §10: a forgotten device is refused before the invite is even looked at, so the
    // invite stays unused for the fresh identity.
    const gate = this.nodeGate(node);
    if ("ok" in gate) return gate;
    const now = this.now();
    const codeHash = await inviteCodeHash(code);
    const check = checkInvite(getInvite(this.database, codeHash), now);
    if (!check.ok) return { ok: false, status: 403, error: check.error };
    // Contracts §127.4: an invite of a removed person pairs nobody (the removal deletes the unused
    // ones; this is the line for one that slipped through, a replay or an old backup).
    if (!this.livePerson(check.invite.person_id)) {
      return { ok: false, status: 403, error: "invite_invalid" };
    }
    // … and so is an invite whose MAKER is removed (review2 N1): the delete-at-removal does not run
    // on a replay, a recovery or after a crash, and whoever made the invite still has the code.
    if (this.inviteMakerRemoved(check.invite.created_by)) {
      return { ok: false, status: 403, error: "invite_invalid" };
    }
    const res = await this.openSession(
      node,
      gate.existing,
      check.invite.person_id,
      () => markInviteUsed(this.database, codeHash, node.node_id, now),
      { nodeProof: input.nodeProof },
    );
    if (!("ok" in res)) this.forgetFirstInvite(code);
    return res;
  }

  // ----- password sign-in (plan 5.5) -----

  /**
   * The live person a login names: the email first (exact, case-insensitive), then the name.
   * `ambiguous` when more than one person matches, so two "John" rows cannot share a password.
   */
  findPersonByLogin(login: string): { person_id: string; name: string } | "ambiguous" | null {
    const wanted = login.trim().toLowerCase();
    if (wanted === "") return null;
    const byEmail: Array<{ person_id: string; name: string }> = [];
    const byName: Array<{ person_id: string; name: string }> = [];
    for (const state of this.auth.store.editable.values()) {
      if (state.entity !== "person" || isPersonRemoved(state.fields)) continue;
      const name = typeof state.fields.name === "string" ? state.fields.name : "";
      const email = typeof state.fields.email === "string" ? state.fields.email : "";
      const hit = { person_id: state.entity_id, name };
      if (email.trim().toLowerCase() === wanted) byEmail.push(hit);
      else if (name.trim().toLowerCase() === wanted) byName.push(hit);
    }
    const found = byEmail.length > 0 ? byEmail : byName;
    if (found.length === 0) return null;
    if (found.length > 1) return "ambiguous";
    return found[0] ?? null;
  }

  /** The person's live role (highest membership), or null without any membership. */
  roleOf(personId: string): Role | null {
    // `getActor` answers for the system actor with an admin; it is no person and has no role.
    if (personId === SYSTEM_ACTOR_ID) return null;
    const actor = this.auth.getActor(personId);
    return actor && actor.site_ids.length > 0 ? toRole(actor.role) : null;
  }

  /** Whether the person exists and is not soft-deleted. */
  livePerson(personId: string): boolean {
    if (personId === SYSTEM_ACTOR_ID) return false;
    const state = this.auth.store.get("person", personId);
    return state?.cls === "editable" && !isPersonRemoved(state.fields);
  }

  /**
   * Whether the person who made an invite is removed (contracts §127.4, review2 N1): their row
   * exists and is soft-deleted. Positive evidence only — no maker (the first-run and demo invites,
   * rows from before), no row (a store that is being filled during a restore) and the system actor
   * are not "removed", so a restore window cannot void a live administrator's invite.
   */
  inviteMakerRemoved(createdBy: string | null): boolean {
    if (createdBy === null || createdBy === SYSTEM_ACTOR_ID) return false;
    const state = this.auth.store.get("person", createdBy);
    return state?.cls === "editable" && isPersonRemoved(state.fields);
  }

  hasPassword(personId: string): boolean {
    return getSecret(this.database, personId)?.password_hash != null;
  }

  /**
   * Contracts §120.8, review2 N-A: was the person's password set or last changed at or after the
   * moment `sessionId` was opened? `person_secret.updated_at` is the one time the server keeps for
   * it: every way a password comes to exist (`setPassword`: the person's own route, an
   * administrator's reset, the reset by mail) stamps it. A PIN change stamps it too (one row), which
   * can only refuse more, never less. An unknown session counts as older (refused).
   */
  passwordNewerThanSession(personId: string, sessionId: string): boolean {
    const secret = getSecret(this.database, personId);
    if (secret?.password_hash == null) return false;
    const opened = this.database.get<{ created_at: number }>(
      "SELECT created_at FROM session WHERE id = $id AND person_id = $person",
      { id: sessionId, person: personId },
    )?.created_at;
    if (opened === undefined) return true;
    return secret.updated_at >= opened;
  }

  hasPin(personId: string): boolean {
    return getSecret(this.database, personId)?.pin_hash != null;
  }

  async verifyPersonPassword(personId: string, password: string): Promise<boolean> {
    return verifyPassword(password, getSecret(this.database, personId)?.password_hash ?? null);
  }

  async setPassword(personId: string, password: string | null): Promise<void> {
    const hash = password === null ? null : await hashPassword(password);
    // Contracts §128.1: the hash took a while; a restore that began meanwhile has swapped the file,
    // and the carry would undo this write (the answer would be 2xx for a password that is not in
    // force): refused, `503 restoring`, nothing written.
    if (this.restoring) throw new Restoring();
    setPasswordHash(this.database, personId, hash, this.now());
    // Contracts §121.5: a half session earned with the old password ends with it.
    this.secondFactor.dropChallenges(personId);
  }

  /**
   * Sets or clears a PIN. Contracts §90: the person's open station sessions end with the old PIN
   * (a PIN changed because someone else learned it must not leave that someone signed in); the
   * ended sessions are returned for the audit.
   */
  async setPin(
    personId: string,
    pin: string | null,
  ): Promise<Array<{ session_id: string; node_id: string }>> {
    const hash = pin === null ? null : await hashPassword(pin);
    if (this.restoring) throw new Restoring(); // contracts §128.1, as `setPassword`
    setPinHash(this.database, personId, hash, this.now());
    const ended = this.stations.liveSessionsOf(personId);
    for (const s of ended) this.stations.revoke(s.id);
    return ended.map((s) => ({ session_id: s.id, node_id: s.node_id }));
  }

  /**
   * The password step of `POST /api/sign-in` (plan 5.5): login + password for a node → the verified
   * person and the node to open a session on, or the refusal. Every refusal of the credentials is
   * `403 bad_credentials` with the reason kept for the audit only (the caller must not learn
   * whether the login exists). The rate limit lives in the route (it needs the peer address).
   * Contracts §121.5: a session is opened only after this and, where a factor is needed, the factor.
   */
  async verifyPasswordSignIn(input: SignInInput): Promise<
    | {
        node: NodeInput;
        existing: NodeRow | undefined;
        person_id: string;
        role: Role;
      }
    | (Failure & { reason?: string })
  > {
    const invalid: Failure = { ok: false, status: 400, error: "invalid" };
    if (typeof input.login !== "string" || typeof input.password !== "string") return invalid;
    const node = await this.validateNode(input.node);
    if (!node) return invalid;
    const gate = this.nodeGate(node);
    if ("ok" in gate) return gate;
    const bad = (reason: string): Failure & { reason: string } => ({
      ok: false,
      status: 403,
      error: "bad_credentials",
      reason,
    });
    const person = this.findPersonByLogin(input.login);
    if (person === null) {
      // An unknown login costs one scrypt like a known one: it must not answer faster.
      await verifyPassword(input.password, DUMMY_PASSWORD_HASH);
      return bad("unknown_login");
    }
    if (person === "ambiguous") return bad("ambiguous_login");
    const role = this.roleOf(person.person_id);
    if (role === null || !PASSWORD_ROLES.includes(role)) return bad("role_not_eligible");
    if (!(await this.verifyPersonPassword(person.person_id, input.password))) {
      return bad("wrong_password");
    }
    // Contracts §120.9: while «required» is on, only an administrator signs in with a password —
    // said after the password verified (a wrong one stays `bad_credentials`: the answer reveals no
    // account), and before the second factor (§121: the route that asks for it runs after this).
    // Not `bad_credentials`, so the route does not count it against the limiter.
    if (this.sso.passwordRefused(role)) {
      return { ok: false, status: 403, error: "sso_required", reason: "sso_required" };
    }
    return { node, existing: gate.existing, person_id: person.person_id, role };
  }

  // ----- audit (plan 5.5) -----

  audit(input: AuditInput): AuditEvent {
    return recordAudit(this.auditDb, this.now(), input);
  }

  /** Contracts §162.5: whether the audit log already holds the stop of this group link. */
  private groupLinkAudited(personId: string, detail: Record<string, unknown> | undefined): boolean {
    return (
      this.auditDb.get(
        "SELECT 1 AS found FROM audit WHERE what = 'telegram_group_link_stopped' AND who = $who AND json_extract(detail, '$.linked_at') = $at",
        { who: personId, at: Number(detail?.linked_at) },
      ) !== undefined
    );
  }

  listAudit(limit?: number): AuditEvent[] {
    return listAudit(this.auditDb, limit);
  }

  /** Contracts §108.1: whether electronic records mode is on (the live `org` row's settings). */
  electronicRecordsOn(): boolean {
    for (const state of this.auth.store.editable.values()) {
      if (state.entity === "org" && !state.fields.deleted_at) {
        return electronicRecordsOn(state.fields.settings);
      }
    }
    return false;
  }

  /** Contracts §108.7: the audit events of a period (null = open), oldest first. */
  auditBetween(from: number | null, to: number | null): AuditEvent[] {
    return auditBetween(this.auditDb, from, to);
  }

  /**
   * Contracts §198: the first invite ran out (30 days) before anyone used it, and nobody has ever
   * paired or signed in as its person: without a new one the plant is locked out of its own
   * server. At a start the server replaces it — a new code for the same person, the expired row
   * deleted, the file rewritten (0600) and the code logged as at the first run. A person with a
   * device keeps the file's old code untouched: an administrator makes invites in the app.
   */
  private async renewFirstInvite(expired: InviteRow, path: string): Promise<void> {
    const paired = this.database.get<{ n: number }>(
      "SELECT count(*) AS n FROM node WHERE person_id = $p",
      { p: expired.person_id },
    );
    if ((paired?.n ?? 0) > 0) return;
    const invite = await this.createInvite(expired.person_id, FIRST_INVITE_TTL_MS);
    this.database.run("DELETE FROM invite WHERE code_hash = $h", { h: expired.code_hash });
    writeFileSync(path, `${invite.code}\n`, { mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      // Windows has no POSIX modes.
    }
    this.logFn("the first admin invite expired unused: a new one replaces it");
    this.logFn(`first admin invite: ${invite.code}`);
  }

  private forgetFirstInvite(usedCode: string): void {
    const path = join(this.dataDir, FIRST_INVITE_FILE);
    if (!existsSync(path)) return;
    if (normalizeInviteCode(readFileSync(path, "utf8")) === usedCode) unlinkSync(path);
  }

  /**
   * Bearer token → session context, or the error to answer with. `unsynced` is the device's
   * `X-Lkup-Unsynced` report (contracts §10), recorded on the node row with `last_seen_at`.
   */
  async authenticate(
    token: string,
    unsynced: number | null = null,
  ): Promise<SessionCtx | { error: AuthError; reason?: "person_removed" }> {
    const now = this.now();
    const hash = await sessionTokenHash(token);
    // Contracts §127.4: a restore swaps in an empty store and fills it across several awaits; a
    // request that passed the route's guard before it began is judged against nothing. Checked
    // after the await above, so the window it opened is seen.
    if (this.restoring) return { error: "restoring" };
    const row = getSessionByHash(this.database, hash);
    if (!row) return { error: "unauthorized" };
    // A forgotten node is told so before anything else (it must wipe) (contracts §2.1, §10).
    if (this.forgotten.has(row.node_id)) return { error: "node_forgotten" };
    // Contracts §127.4: a session of a removed person is over, whatever its row says — the delete is
    // in state (also after a recovery or a journal replay, which run no `onAccepted`). Checked
    // before `node_revoked`: Revoke on a removed person's device changes nothing, the device still
    // discards. The answer is destructive, so it needs positive evidence: the person row exists and
    // is soft-deleted. The device reads `reason` to sign out and discard what only that person sent.
    const person = this.auth.store.get("person", row.person_id);
    if (person?.cls === "editable" && isPersonRemoved(person.fields)) {
      return { error: "unauthorized", reason: "person_removed" };
    }
    // A revoked node answers 403 even though its sessions were revoked with it.
    const node = this.auth.getNode(row.node_id);
    if (node?.revoked) return { error: "node_revoked" };
    // No row at all (the system actor's reserved id, a store that is not filled): plain, harmless.
    if (person?.cls !== "editable") return { error: "unauthorized" };
    const station = this.stations.get(row.node_id);
    if (station || row.station_id !== null) {
      if (!node) return { error: "unauthorized" };
      return this.authenticateStation(row, station, unsynced, now);
    }
    if (!node || !isSessionLive(row, now)) return { error: "unauthorized" };
    touchSession(this.database, row, now);
    this.touchNode(row.node_id, unsynced, now);
    // Contracts §118.3: a person with no membership has no role — the registry keeps their last role
    // so they can still sync and be told to forget, but a session of theirs has none (`roleOf` is the
    // one place that says so), whatever it was when the session was opened.
    const role = this.roleOf(row.person_id);
    const actor = role === null ? undefined : this.auth.getActor(row.person_id);
    const switches = knownSiteSwitches(actor?.site_switches);
    return {
      session_id: row.id,
      person_id: row.person_id,
      node_id: row.node_id,
      role,
      site_ids: actor ? actor.site_ids : [],
      site_roles: actor?.site_roles ? siteRolesOf(actor.site_roles) : {},
      ...(switches ? { site_switches: switches } : {}),
    };
  }

  /**
   * Contracts §90: a session on a station. The node's own sessions are `node_station`; a PIN
   * session is live until revoked, 12 hours after sign-in or `station_idle_min` after the last
   * touch — never slid by a request (the sync loop polls without anybody at the tablet). The
   * person is seen at the station's site only, with their role there; an idle or expired session
   * found here is revoked and audited once as the sign-out it was.
   */
  private authenticateStation(
    row: SessionRow,
    station: StationRow | undefined,
    unsynced: number | null,
    now: number,
  ): SessionCtx | { error: AuthError } {
    if (row.station_id === null) return { error: "node_station" };
    if (!station || station.node_id !== row.station_id) return { error: "unauthorized" };
    const state = stationSessionState(row, now, this.stations.idleMs());
    if (state !== "live") {
      if (state !== "revoked") {
        this.stations.revoke(row.id);
        this.audit({
          who: row.person_id,
          what: "station_sign_out",
          node: row.node_id,
          detail: { reason: state, site_id: station.site_id },
        });
      }
      return { error: "unauthorized" };
    }
    const role = this.stations.stationRole(station, row.person_id);
    if (role === null) return { error: "unauthorized" };
    this.touchNode(row.node_id, unsynced, now);
    // Contracts §118.8: the switches of the person at the station's site travel with the session.
    const switches = this.stations.switchesAt(station, row.person_id);
    return {
      session_id: row.id,
      person_id: row.person_id,
      node_id: row.node_id,
      role,
      site_ids: [station.site_id],
      site_roles: { [station.site_id]: role },
      ...(switches ? { site_switches: { [station.site_id]: switches } } : {}),
      station: { site_id: station.site_id },
    };
  }

  // ----- stations (contracts §90) -----

  /**
   * `POST /api/admin/nodes/:id/station`: the node becomes (or moves to) a station of a live site.
   * Every session on it ends — the person who paired it must not stay signed in on a shared
   * tablet — and it answers `node_station` until a PIN sign-in.
   */
  makeStation(nodeId: string, siteId: string, by: string): StationRow | Failure {
    // Contracts §128.1: the route read its body across an await; a station made in the restored file
    // before the carry would be undone.
    if (this.restoring) return { ok: false, status: 503, error: "restoring" };
    const row = getNodeRow(this.database, nodeId);
    if (
      !row ||
      nodeId === this.nodeId ||
      row.kind === "server" ||
      row.kind === "cloud" ||
      row.kind === "signer" ||
      row.kind === "api_token"
    ) {
      return { ok: false, status: 404, error: "node_not_found" };
    }
    if (row.revoked_at !== null || row.forgotten_at !== null) {
      return { ok: false, status: 409, error: "node_revoked" };
    }
    const site = this.auth.store.get("site", siteId);
    if (site?.cls !== "editable" || site.fields.deleted_at) {
      return { ok: false, status: 404, error: "site_not_found" };
    }
    const now = this.now();
    return this.database.transaction(() => {
      const station = this.stations.put(nodeId, siteId, by);
      revokeNodeSessions(this.database, nodeId, now);
      return station;
    });
  }

  /** `DELETE /api/admin/nodes/:id/station`: an ordinary device again, signed out everywhere. */
  removeStation(nodeId: string): boolean {
    if (!this.stations.isStation(nodeId)) return false;
    const now = this.now();
    this.database.transaction(() => {
      this.stations.remove(nodeId);
      revokeNodeSessions(this.database, nodeId, now);
    });
    return true;
  }

  stationInfo(nodeId: string): StationInfo | null {
    const row = this.stations.get(nodeId);
    return row ? this.stations.info(row) : null;
  }

  /** `POST /api/station/hello` (signed): the station's site, mode, idle time and tiles. */
  async stationHello(
    body: unknown,
  ): Promise<(StationInfo & { people: StationPerson[] }) | StationFailure> {
    const v = await this.stations.verify("hello", body);
    if ("ok" in v) return v;
    const info = this.stations.info(v.station);
    // The PIN pad lists nobody: a name there would only help guessing.
    return { ...info, people: info.mode === "tiles" ? this.stations.people(v.station) : [] };
  }

  /**
   * `POST /api/station/sign-in` (signed, with a PIN): a station session for the person. The
   * previous person's session on the station ends first (one person at a time); the node is bound
   * to the new person, so pull and bootstrap answer for them.
   */
  async stationSignIn(
    body: unknown,
  ): Promise<
    | (PairResult & { station: StationInfo; ended: string[] })
    | (StationFailure & { node_id?: string; person_id?: string | null })
  > {
    const v = await this.stations.verify("sign_in", body);
    if ("ok" in v) return v;
    const pin = (body as Record<string, unknown>).pin;
    const info = this.stations.info(v.station);
    if (!isValidPin(pin)) return { ok: false, status: 400, error: "invalid" };
    if (v.req.person_id === null && info.mode !== "pad") {
      return { ok: false, status: 400, error: "invalid" };
    }
    const who = await this.stations.checkPin(v.station, v.req.person_id, pin);
    if ("ok" in who) return { ...who, node_id: v.node.id, person_id: v.req.person_id };
    const token = generateSessionToken();
    const tokenHash = await sessionTokenHash(token);
    const ended: string[] = [];
    // Contracts §128.1: the PIN check and the token hash awaited; a session written now would land in
    // a file about to be carried over.
    if (this.restoring) {
      return {
        ok: false,
        status: 503,
        error: "restoring",
        node_id: v.node.id,
        person_id: v.req.person_id,
      };
    }
    this.database.transaction(() => {
      for (const s of this.stations.liveSessionsOn(v.node.id)) {
        this.stations.revoke(s.id);
        ended.push(s.person_id);
      }
      this.stations.insertSession({
        token_hash: tokenHash,
        person_id: who.person_id,
        role: who.role,
        node_id: v.node.id,
      });
      bindNodeRow(this.database, v.node.id, who.person_id, null, this.now());
    });
    this.auth.bindNode(v.node.id, who.person_id);
    return {
      token,
      person_id: who.person_id,
      role: who.role,
      site_ids: [v.station.site_id],
      node_id: v.node.id,
      station: info,
      ended,
    };
  }

  /** A touch on the station (contracts §90.1): input on the tablet, or a push with ops. */
  touchStation(session: SessionCtx): void {
    if (session.station) this.stations.touch(session.session_id);
  }

  /**
   * Re-derives every actor from state. The authority's `onAccepted` is silent while recovering,
   * so the server calls this after `/sync/recover` and after a journal replay (contracts §1).
   */
  resyncActors(): void {
    syncAllActors(this.auth);
    // Contracts §72.5: a recovery changed parts without `onAccepted`; the index follows.
    this.partsSearch.rebuild();
  }

  /**
   * The contact report (contracts §10): `node.last_seen_at` and `last_unsynced` on every
   * authenticated request, written at most once a minute per node unless the count changed.
   */
  touchNode(nodeId: string, unsynced: number | null, now: number): void {
    const last = this.nodeTouches.get(nodeId);
    const countChanged = unsynced !== null && (!last || last.unsynced !== unsynced);
    if (last && !countChanged && now - last.at < NODE_TOUCH_MS) return;
    touchNodeRow(this.database, nodeId, now, unsynced);
    this.nodeTouches.set(nodeId, { at: now, unsynced: unsynced ?? last?.unsynced ?? null });
  }

  /** `GET /api/admin/nodes`: every node, the server's own included (kind `server`). */
  listNodes(): NodeSummary[] {
    return allNodeRows(this.database).map((row) => ({
      node_id: row.id,
      person_id: row.person_id,
      kind: row.kind,
      label: row.label,
      created_at: row.created_at,
      last_seen_at: row.last_seen_at,
      last_unsynced: row.last_unsynced,
      revoked_at: row.revoked_at,
      forgotten_at: row.forgotten_at,
      // Contracts §90: only on a station (absent otherwise, like the field before it existed).
      ...(this.stations.isStation(row.id)
        ? { station_site_id: this.stations.get(row.id)?.site_id }
        : {}),
    }));
  }

  /**
   * Forget device (plan 5.5, contracts §10): the node is revoked and marked forgotten, its
   * sessions are revoked, and every later request of it (and any pairing with its id or key)
   * answers `node_forgotten`. Idempotent; the server's own node cannot be forgotten.
   */
  forgetNode(nodeId: string): { node_id: string; forgotten_at: number } | Failure {
    if (nodeId === this.nodeId) return { ok: false, status: 400, error: "invalid" };
    const row = getNodeRow(this.database, nodeId);
    // Contracts §99.1: the signer node is the server's, like its own node. Contracts §115.1: an
    // API token is revoked on Settings → API only.
    if (!row || row.kind === "signer" || row.kind === "api_token") {
      return { ok: false, status: 404, error: "node_not_found" };
    }
    const now = this.now();
    this.database.transaction(() => forgetNodeRow(this.database, nodeId, now));
    this.auth.revokeNode(nodeId);
    this.forgotten.add(nodeId);
    return { node_id: nodeId, forgotten_at: row.forgotten_at ?? now };
  }

  signOut(sessionId: string): void {
    revokeSession(this.database, sessionId, this.now());
  }

  /**
   * Contracts §174.3: whether a session still holds, for a notification stream that checks before
   * each frame and at each keep-alive. One read of the session row by its id; no touch, no slide
   * (a stream must not keep a session or a station's idle clock alive). It holds while the row is
   * live, its device is neither revoked nor forgotten, the person is not removed and still has a
   * live membership (a station: a role at the station's site, and not idle). While a restore swaps
   * the database it holds (`notifyStreams.closeAll` ends the streams when the swap is done).
   */
  streamHolds(session: { session_id: string }): boolean {
    if (this.restoring) return true;
    const row = this.database.get<SessionRow>("SELECT * FROM session WHERE id = $id", {
      id: session.session_id,
    });
    if (!row || this.forgotten.has(row.node_id)) return false;
    const person = this.auth.store.get("person", row.person_id);
    if (person?.cls !== "editable" || isPersonRemoved(person.fields)) return false;
    const node = this.auth.getNode(row.node_id);
    if (!node || node.revoked) return false;
    const now = this.now();
    const station = this.stations.get(row.node_id);
    if (station || row.station_id !== null) {
      if (!station || row.station_id !== station.node_id) return false;
      return (
        stationSessionState(row, now, this.stations.idleMs()) === "live" &&
        this.stations.stationRole(station, row.person_id) !== null
      );
    }
    return isSessionLive(row, now) && this.roleOf(row.person_id) !== null;
  }

  /**
   * Contracts §174.1 (c): whether the session a phone token was minted with is still live on its
   * device — the node is neither revoked nor forgotten, and that session (by its id, one read) is
   * the person's own, on that node, not a station's, not revoked, not past its expiry. What a phone
   * token's state asks at every use, so a sign-out, the admin's session revoke, Forget / Revoke
   * device and a station made of the device stop the token without a hook in any of those paths.
   * Only the minting session counts: another live session of the person on the same node (older or
   * newer, a re-sign-in without sign-out) neither keeps the token alive nor revives it — a stop is
   * for good, the app mints again with its new session. Reads; never slides the session (a
   * background service must not keep a phone signed in).
   */
  deviceSignedIn(nodeId: string, personId: string, sessionId: string | null): boolean {
    if (sessionId === null || this.forgotten.has(nodeId)) return false;
    const node = this.auth.getNode(nodeId);
    if (!node || node.revoked) return false;
    const row = this.database.get<SessionRow>("SELECT * FROM session WHERE id = $id", {
      id: sessionId,
    });
    return (
      row !== undefined &&
      row.person_id === personId &&
      row.node_id === nodeId &&
      row.station_id === null &&
      isSessionLive(row, this.now())
    );
  }

  /**
   * Contracts §174.3: whether a phone token still holds, for the stream it opened — the token node's
   * state, read fresh, as `streamHolds` does for a session (no touch). While a restore swaps the
   * database it holds; `notifyStreams.closeAll` ends the streams when the swap is done.
   */
  streamHoldsToken(tokenNodeId: string): boolean {
    return this.restoring || this.apiTokens.holds(tokenNodeId);
  }

  /** Contracts §174.3: the store a notification frame is built from. */
  streamFrameSource(): FrameSource {
    const store = this.auth.store;
    const name = this.liveOrg()?.fields.name;
    return {
      get: (entity, id) => store.get(entity, id),
      scan: (entity) => store.scan(entity),
      orgName: () => (typeof name === "string" && name.trim() !== "" ? name : null),
    };
  }

  /** Contracts §174.5: the person's connected devices with their labels (`GET /api/session/notifications`). */
  streamsOf(personId: string): Array<{
    node_id: string;
    label: string | null;
    via: StreamVia;
    since: number;
  }> {
    return this.notifyStreams.devicesOf(personId).map((d) => ({
      node_id: d.node_id,
      label: getNodeRow(this.database, d.node_id)?.label ?? null,
      via: d.via,
      since: d.since,
    }));
  }

  /** `GET /api/admin/sessions`: live sessions (not revoked, not expired), newest first. */
  listSessions(personId?: string): SessionSummary[] {
    const now = this.now();
    const rows = this.database.all<SessionRow & { kind: string; label: string | null }>(
      `SELECT s.*, n.kind AS kind, n.label AS label FROM session s JOIN node n ON n.id = s.node_id
       WHERE s.revoked_at IS NULL AND s.expires_at > $now
         AND (s.hard_expires_at IS NULL OR s.hard_expires_at > $now) ${personId === undefined ? "" : "AND s.person_id = $person"}
       ORDER BY s.last_seen_at DESC, s.id DESC`,
      personId === undefined ? { now } : { now, person: personId },
    );
    return rows.map((r) => ({
      id: r.id,
      person_id: r.person_id,
      node_id: r.node_id,
      kind: r.kind,
      label: r.label,
      created_at: r.created_at,
      last_seen_at: r.last_seen_at,
      expires_at: r.expires_at,
    }));
  }

  /** `DELETE /api/admin/sessions/:id`: false when no live session has that id. */
  revokeSessionById(sessionId: string): boolean {
    const now = this.now();
    const res = this.database.run(
      "UPDATE session SET revoked_at = $now WHERE id = $id AND revoked_at IS NULL AND expires_at > $now AND (hard_expires_at IS NULL OR hard_expires_at > $now)",
      { now, id: sessionId },
    );
    return res.changes > 0;
  }

  /** `GET /api/admin/snapshots`: every `*.db` in `backups/snapshots`, newest first. */
  listSnapshots(): SnapshotSummary[] {
    if (!existsSync(this.snapshotDir)) return [];
    const out: SnapshotSummary[] = [];
    for (const name of readdirSync(this.snapshotDir)) {
      // Only what a restore would take (§128.2): a listed name is always restorable.
      if (!SNAPSHOT_NAME.test(name)) continue;
      const file = join(this.snapshotDir, name);
      try {
        const st = lstatSync(file);
        if (!st.isFile()) continue;
        out.push({ name, file, size: st.size, created_at: Math.round(st.mtimeMs) });
      } catch {
        // Removed between readdir and stat.
      }
    }
    return out.sort((a, b) => b.created_at - a.created_at || b.name.localeCompare(a.name));
  }

  revokeNode(nodeId: string): boolean {
    const node = this.auth.getNode(nodeId);
    if (
      !node ||
      nodeId === this.nodeId ||
      this.contractorLinks.isSigner(nodeId) ||
      this.apiTokens.isToken(nodeId)
    ) {
      return false;
    }
    revokeNodeRow(this.database, nodeId, this.now());
    this.auth.revokeNode(nodeId);
    return true;
  }

  /**
   * Every live person with the role and sites of their actor and the nodes bound to them (server
   * node excluded: it belongs to no person). Read by the macOS app's "People & invites" (plan 5.3).
   */
  listPeople(): AdminPerson[] {
    const nodesByPerson = new Map<string, NodeSummary[]>();
    for (const node of this.listNodes()) {
      if (node.person_id === null) continue;
      const list = nodesByPerson.get(node.person_id) ?? [];
      list.push(node);
      nodesByPerson.set(node.person_id, list);
    }
    const secrets = secretFlags(this.database);
    const factors = this.secondFactor.states();
    const people: AdminPerson[] = [];
    for (const state of this.auth.store.editable.values()) {
      if (state.entity !== "person" || isPersonRemoved(state.fields)) continue;
      // Contracts §99.2: a contractor is the server's, not one of the plant's people.
      if (state.fields.kind === "contractor") continue;
      const actor = this.auth.getActor(state.entity_id);
      const flags = secrets.get(state.entity_id);
      people.push({
        person_id: state.entity_id,
        name: typeof state.fields.name === "string" ? state.fields.name : "",
        email: typeof state.fields.email === "string" ? state.fields.email : null,
        // Contracts §127.2: the registry keeps an ex-member's last role with no sites; the list says
        // what a session of theirs would — no role.
        role: this.roleOf(state.entity_id),
        site_ids: actor ? [...actor.site_ids].sort() : [],
        created_at: typeof state.fields.created_at === "number" ? state.fields.created_at : 0,
        has_password: flags?.has_password ?? false,
        has_pin: flags?.has_pin ?? false,
        second_factor: factors.get(state.entity_id)?.state ?? "off",
        nodes: nodesByPerson.get(state.entity_id) ?? [],
      });
    }
    people.sort((a, b) => a.created_at - b.created_at || a.person_id.localeCompare(b.person_id));
    return people;
  }

  // ----- snapshot / restore (plan 5.2 recovery layers 1 and 2) -----

  /**
   * `VACUUM INTO backups/snapshots/<iso>.db` (or `name`: the nightly task's `auto-<iso>.db`),
   * written under a temporary name and renamed, so no one ever sees half a snapshot.
   */
  snapshot(opts: { name?: string } = {}): { file: string; seq_high: number; epoch: string } {
    const name = opts.name ?? `${new Date(this.now()).toISOString().replace(/:/g, "-")}.db`;
    mkdirSync(this.snapshotDir, { recursive: true });
    const file = join(this.snapshotDir, basename(name));
    vacuumInto((path) => this.database.run("VACUUM INTO $file", { file: path }), file);
    return { file, seq_high: this.auth.seq_high, epoch: this.epoch };
  }

  /**
   * A snapshot name (in `backups/snapshots`) or the absolute path of a file directly inside that
   * directory; anything else is `null` (contracts §128.2): a restore never reads a file of another
   * place, so a database an administrator put on the disk by another route cannot be brought in.
   */
  resolveSnapshot(file: string): string | null {
    if (!isAbsolute(file)) {
      return SNAPSHOT_NAME.test(file) ? join(this.snapshotDir, file) : null;
    }
    if (resolve(dirname(file)) !== resolve(this.snapshotDir)) return null;
    return SNAPSHOT_NAME.test(basename(file)) ? join(this.snapshotDir, basename(file)) : null;
  }

  /**
   * Swaps the database for the snapshot in process and starts a new epoch. With `journal`, the old
   * epoch's exported entries past the snapshot's `seq_high` are re-committed through the recovery
   * path (original results, numbers unchanged, no side effects), so nothing that reached the
   * journal is lost; without it, clients bring the tail back through `/sync/recover`.
   */
  async restore(input: { file: string; journal: boolean }): Promise<RestoreResult | Failure> {
    const path = this.resolveSnapshot(input.file);
    if (path === null) return { ok: false, status: 400, error: "snapshot_path" };
    // `lstat`, not `stat`: a link, a directory or a FIFO is no snapshot (and opening a FIFO hangs).
    let isRegular = false;
    try {
      isRegular = lstatSync(path).isFile();
    } catch {
      // Missing.
    }
    if (!isRegular) return { ok: false, status: 404, error: "snapshot_not_found" };
    let snapshotEpoch: string;
    let snapshotSeqHigh: number;
    try {
      const snap = await openDatabase(path, { readonly: true });
      try {
        if (readMeta(snap, "instance_id") !== this.instanceId) {
          return { ok: false, status: 409, error: "instance_mismatch" };
        }
        const chain = snap.all<Epoch>(
          "SELECT id, restored_from_epoch, restored_seq FROM epochs ORDER BY created_at, id",
        );
        const last = chain[chain.length - 1];
        if (!last) return { ok: false, status: 400, error: "snapshot_invalid" };
        snapshotEpoch = last.id;
        snapshotSeqHigh = new Projection(snap).seqHighOf(snapshotEpoch);
      } finally {
        snap.close();
      }
    } catch {
      return { ok: false, status: 400, error: "snapshot_invalid" };
    }

    this.restoring = true;
    // A PM run in progress stops before its next push; let it finish before the swap.
    await this.pmTask.settled();
    // Contracts §116.4: a follower pass in flight ends (it begins no batch while restoring), and an
    // attempt of the webhooks in flight ends before the file under it is swapped (§116.10).
    this.webhooks.stop();
    this.automations.stop();
    // A consumer that never settles (a `handle` of the automations, one day) must not leave the
    // server answering 503 for good: wait a bounded time, log who did not settle, and go on. Its
    // late cursor write is dropped once the file is swapped (§116.3).
    await this.followers.idle(this.followerIdleTimeoutMs);
    await this.webhooks.idle();
    await this.automations.idle();
    let tokenRevocations: ReturnType<ApiTokens["revocations"]> = [];
    let factorCarry: FactorCarry | null = null;
    let accessCarry: AccessCarry | null = null;
    // The live file is moved aside (a new inode for lkup.db, so a lock the old connection is still
    // releasing cannot reach the restored file) and kept as `pre-restore-<iso>.db` in the snapshot
    // directory; a failed swap moves it back and reopens it.
    let aside = join(
      this.snapshotDir,
      `pre-restore-${new Date(this.now()).toISOString().replace(/:/g, "-")}.db`,
    );
    let swapped = false;
    let closedLive = false;
    let marker: RestoreMarker | null = null;
    try {
      this.exporter.stop();
      if (this.hintTimer) clearTimeout(this.hintTimer);
      this.hintTimer = null;
      // Contracts §115.1: a revoke made after the snapshot must not slide out with the swap. Read
      // after the last await, right before the database is closed: a DELETE that passed its
      // `restoring` guard before this call started can still finish while the PM run above
      // settles (review of §115, finding 4); nothing awaits between here and the close.
      tokenRevocations = this.apiTokens.revocations();
      // Contracts §121.13: so are the live second factors (a reset or an enrolment made after the
      // snapshot stays made) and the policy; read in the same stretch, before the close.
      factorCarry = this.secondFactor.carry();
      // Contracts §128.1: and the live access facts — devices, sessions, invites, reset links and
      // passwords — so that nothing ended after the snapshot comes back; the same stretch.
      accessCarry = readAccessCarry(this.database);
      // Contracts §128.4: every committed row goes from the WAL into `lkup.db` before the file is
      // moved aside (the WAL is deleted below; under Bun `close()` alone does not checkpoint, the
      // driver's statement cache keeps the connection alive). `busy` means another connection
      // holds a read (the CLI): the aside file would lose what it committed.
      const checkpoint = this.database.get<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)");
      const busy = checkpoint === undefined || checkpoint.busy !== 0;
      this.database.close();
      closedLive = true;
      mkdirSync(this.snapshotDir, { recursive: true });
      // A `-wal` that outlived the close and the checkpoint means a write slipped in: the same refusal;
      // no marker, no rename, as it was.
      if (busy || walHoldsData(`${this.dbPath}-wal`)) {
        await this.reopenLive();
        closedLive = false;
        this.logFn("restore refused: another connection holds the database (database_busy)");
        return { ok: false, status: 409, error: "database_busy" };
      }
      this.restoreFault?.("before_marker");
      const markerId = ulid(this.now());
      // Never rename over a file that is there (a clock stepped back onto an earlier restore's
      // millisecond): the recovery takes a present aside file for "the rename happened".
      if (existsSync(aside)) aside = aside.replace(/\.db$/, `-${markerId}.db`);
      marker = {
        id: markerId,
        snapshot: basename(path),
        aside: basename(aside),
        started_at: new Date(this.now()).toISOString(),
      };
      writeRestoreMarker(this.dataDir, marker);
      this.restoreFault?.("after_marker");
      renameSync(this.dbPath, aside);
      swapped = true;
      rmSync(`${this.dbPath}-wal`, { force: true });
      rmSync(`${this.dbPath}-shm`, { force: true });
      fsyncDir(this.snapshotDir);
      this.restoreFault?.("after_rename");
      copyFileSync(path, this.dbPath);
      fsyncFile(this.dbPath);
      fsyncDir(this.dataDir);
      this.restoreFault?.("after_copy");
      await this.openDatabase();
      // Contracts §120.3: no sign-in flow outlives a restore (the restored file's links and provider
      // stay as the snapshot has them).
      this.sso.dropFlows();
      // Contracts §115.1: the restored rows keep the revocations of the live database.
      this.apiTokens.applyRevocations(tokenRevocations);
      const epochId = ulid(this.now());
      this.database.run(
        "INSERT INTO epochs (id, restored_from_epoch, restored_seq, created_at) VALUES ($id, $from, $seq, $now)",
        { id: epochId, from: snapshotEpoch, seq: snapshotSeqHigh, now: this.now() },
      );
      await this.build();
      this.restoreFault?.("after_build");
      let replayed = 0;
      if (input.journal) {
        const held = readJournal(this.journalDir, snapshotEpoch).filter(
          (h) => h.receipt.server_seq > snapshotSeqHigh,
        );
        if (held.length > 0) {
          const report = await this.auth.recover({ node_id: this.nodeId, held, outbox: [] });
          this.resyncActors();
          replayed = report.restored + report.revalidated.accepted + report.revalidated.rejected;
          this.logFn(
            `journal replay: ${report.restored} restored, ${report.revalidated.accepted} re-accepted, ${report.revalidated.rejected} re-rejected, ${report.already_present} already present`,
          );
        }
      }
      this.restoreFault?.("after_replay");
      // Contracts §121.13: after the replay (the persons the file has are known now), the live
      // factors of the people the live database has replace the restored ones; half sessions and
      // set-ups of the old world are gone.
      const factors = factorCarry
        ? this.secondFactor.applyCarry(factorCarry)
        : { carried: 0, kept: 0 };
      this.restoreFault?.("after_factor_carry");
      // Contracts §128.1: the live devices, sessions, invites, reset links and passwords replace the
      // restored file's, per person; the authority learns the devices again.
      const access = accessCarry
        ? applyAccessCarry(this.database, accessCarry, this.now())
        : { people: 0, nodes: 0, sessions: 0 };
      this.stations.load();
      await this.registerNodes();
      // Contracts §128.4: the commit point, one statement under `synchronous=FULL`; from here a crash
      // is finished forward at the next start. Then the marker goes.
      writeMeta(this.database, RESTORE_DONE_KEY, marker.id);
      // From the commit point nothing undoes the restore: an error below is logged and the restore
      // stands (a start finishes what is left, as after a crash here).
      try {
        this.restoreFault?.("after_commit");
        removeRestoreMarker(this.dataDir);
        this.logUnreadableFactors();
        this.startJournal();
        // The restored database may hold another bot token and other SMTP settings (or none).
        void this.telegram.start();
        this.email.start();
        // Contracts §116.10: the restored database holds its own webhooks and deliveries.
        this.webhooks.start();
        // Contracts §119.13: the scan arms what still waits in the restored world, from the restore's time.
        this.automations.start();
        this.logFn(
          `restored from ${basename(path)}: epoch ${epochId} (from ${snapshotEpoch} at #${snapshotSeqHigh}), ${replayed} journal entries replayed, second factors: ${factors.carried} from the live database, ${factors.kept} from the snapshot, access: ${access.people} people, ${access.nodes} devices, ${access.sessions} sessions from the live database`,
        );
        this.hub.broadcast({ type: "epoch", epoch: epochId });
        // Contracts §174.2: the notification streams read the old database; they reconnect.
        this.notifyStreams.closeAll("restore");
        // Contracts §179.4: the jobs belong to the old database; the restored one holds its own relay setting.
        this.pushRelay.start();
        // Contracts §116.4: the cursors are in the new epoch; ops that arrive from now are loud.
        this.followers.nudge();
        this.pmTask.trigger();
        void this.outOfLimitsRule.runNow();
        void this.approvalsRule.runNow();
        void this.requestSurvey.runNow();
        void this.stockAlertsRule.runNow();
        this.purchasingRule.trigger();
        // A snapshot from before parts (contracts §35) may hold sites without a storeroom.
        this.storeroomTask.trigger();
      } catch (err) {
        if (err instanceof SimulatedCrash) throw err;
        try {
          removeRestoreMarker(this.dataDir);
        } catch {
          // The next start sees the commit point and removes it.
        }
        this.logFn(
          `restore: a step after the commit point failed (${String(err)}); the restore stands, the next start finishes what is left`,
        );
      }
      return {
        epoch: epochId,
        restored_from_epoch: snapshotEpoch,
        restored_seq: snapshotSeqHigh,
        replayed,
        second_factors: factors,
      };
    } catch (err) {
      if (err instanceof SimulatedCrash) throw err;
      this.logFn(`restore failed: ${String(err)}`);
      if (swapped) {
        await this.undoSwap(aside);
      } else if (closedLive) {
        // Failed before the file moved: the live file is as it was, only closed; the marker may be there.
        await this.guard(() => {
          removeRestoreMarker(this.dataDir);
          return this.reopenLive();
        }, "restore rollback");
      } else {
        // Failed before the close (a carry could not be read): the database is open; what was
        // stopped for the swap runs again.
        this.startJournal();
        this.webhooks.start();
        this.automations.start();
      }
      return { ok: false, status: 500, error: "restore_failed" };
    } finally {
      this.restoring = false;
    }
  }

  /** Puts the pre-restore database back and reopens it; exits when even that fails. */
  private async undoSwap(aside: string): Promise<void> {
    await this.guard(async () => {
      try {
        this.database.close();
      } catch {
        // The new file may never have opened.
      }
      rmSync(this.dbPath, { force: true });
      rmSync(`${this.dbPath}-wal`, { force: true });
      rmSync(`${this.dbPath}-shm`, { force: true });
      renameSync(aside, this.dbPath);
      fsyncDir(this.snapshotDir);
      fsyncDir(this.dataDir);
      // Contracts §128.4: the put-back is done; no marker may say a restore is in flight.
      removeRestoreMarker(this.dataDir);
      await this.reopenLive();
      this.logFn("restore rolled back: the previous database is live again");
    }, "restore rollback");
  }

  /** Opens the live file again and starts what a closed database stopped (the end of `undoSwap`; a refused restore). */
  private async reopenLive(): Promise<void> {
    await this.openDatabase();
    await this.build();
    this.startJournal();
    this.webhooks.start();
    this.automations.start();
  }

  /** Runs a recovery step; when even that fails the server cannot go on (`onPersistFailure`). */
  private async guard(step: () => Promise<void>, what: string): Promise<void> {
    try {
      await step();
    } catch (err) {
      this.onPersistFailure(new Error(`${what} failed: ${String(err)}`));
    }
  }

  /** The audit rows of what the start's recovery did (contracts §128.4); the log lines were written by it. */
  private auditRecovery(outcome: RecoveryOutcome): void {
    if (outcome.kind === "put_back") {
      this.audit({
        what: "restore_rolled_back",
        detail: {
          snapshot: outcome.marker.snapshot,
          started_at: outcome.marker.started_at,
          reason: "unfinished",
        },
      });
    } else if (outcome.kind === "finished") {
      // The route's own row was never written (the process died before the answer).
      this.audit({
        what: "restore",
        detail: { file: outcome.marker.snapshot, finished_at_start: true },
      });
    }
  }

  /** Stops the exporter (after a last export) and retention, ends the feeds, closes the database. */
  close(): void {
    this.followers.stop();
    this.webhooks.stop();
    this.automations.stop();
    this.backupTask.stop();
    this.pmTask.stop();
    this.outOfLimitsRule.stop();
    this.approvalsRule.stop();
    this.requestSurvey.stop();
    this.stockAlertsRule.stop();
    this.purchasingRule.stop();
    this.storeroomTask.stop();
    this.partsSearch.close();
    this.retentionTask.stop();
    this.factorNotices.stop();
    this.notifier.stop();
    this.telegram.stop();
    this.email.stop();
    this.pushRelay.stop();
    this.exporter.stop();
    try {
      this.exporter.exportNow();
    } catch (err) {
      this.logFn(`journal export on close failed: ${String(err)}`);
    }
    if (this.hintTimer) clearTimeout(this.hintTimer);
    this.hintTimer = null;
    this.hub.closeAll();
    this.notifyStreams.closeAll("shutdown");
    this.database.close();
    this.auditDb.close();
  }
}

/** Whether a `-wal` file exists with a size above zero (contracts §128.4). */
function walHoldsData(path: string): boolean {
  try {
    return statSync(path).size > 0;
  } catch {
    return false;
  }
}

/**
 * Ops after which the PM generator looks again (contracts §24): any schedule op (a new schedule,
 * an edit, a pause, the generator's own bookkeeping), and a work order's status change or delete
 * (a floating schedule moves when its work order is done). A reading of a meter an active meter
 * schedule names wakes it too (`wakesMeterSchedule`, contracts §54).
 */
function triggersPm(op: { entity: string; kind: string; payload: Payload }): boolean {
  if (op.entity === "pm_schedule") return true;
  if (op.entity !== "work_order") return false;
  return op.kind === "delete" || (op.kind === "update" && "status" in op.payload);
}

function toRole(role: SyncRole): Role {
  return (ROLES as readonly string[]).includes(role) ? (role as Role) : "operator";
}

/** The sync actor's per-site roles as schema roles (contracts §68.2). */
function siteRolesOf(roles: Readonly<Record<string, SyncRole>>): Record<string, Role> {
  const out: Record<string, Role> = {};
  for (const [site, role] of Object.entries(roles)) out[site] = toRole(role);
  return out;
}
