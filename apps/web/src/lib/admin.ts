// Typed client of the server endpoints the Settings screens, the setup wizard and the account
// page use (contracts §2.1, §10, "Password sign-in"; plan 5.3, 5.5, 5.8, 5.11). Server-only tables
// — invites, nodes, sessions, secrets, the audit log, snapshots — are managed through these calls,
// never through sync ops; people, memberships, sites and the org go through `useSync().write`.

import type {
  WebhookDeliveryStatus,
  WebhookEventKind,
  WebhookFormat,
  WebhookLocale,
  WebhookPauseReason,
} from "@lkup/schema";
import { createContext, useContext } from "react";
import { SyncError } from "../sync/transport.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";
import type { PasskeyCreationOptions, PasskeyRegistration } from "./webauthn.ts";

/** One invite as `GET /api/admin/invites` lists it; `id` is opaque (the code hash). */
export interface AdminInvite {
  id: string;
  person_id: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  used_by_node: string | null;
}

/** `POST /api/admin/invites`: the code is shown once and never stored in clear. */
export interface CreatedInvite {
  code: string;
  expires_at: number;
}

/**
 * Contracts §99.1: `signer` is the server's signer node (contractor links), listed without actions.
 * Contracts §115.1: `api_token` is the node of one API token — listed without actions too (a token
 * is revoked on Settings → API only).
 */
export type AdminNodeKind =
  | "phone"
  | "browser"
  | "station"
  | "server"
  | "cloud"
  | "signer"
  | "api_token";

/** One device as `GET /api/admin/nodes` lists it (contracts §10). */
export interface AdminNode {
  node_id: string;
  person_id: string | null;
  kind: AdminNodeKind;
  label: string | null;
  created_at: number;
  last_seen_at: number | null;
  /** Pending ops the device reported on its last contact (`X-Lkup-Unsynced`). */
  last_unsynced: number | null;
  revoked_at: number | null;
  forgotten_at: number | null;
  /** Contracts §90: the site when the device is a station; absent otherwise. */
  station_site_id?: string;
}

/** `cancelled`: the device withdrew its request (contracts §32). */
export type PairRequestStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "claimed"
  | "cancelled";

/** One request for access as `GET /api/admin/pair-requests` lists it (contracts §26). */
export interface AdminPairRequest {
  id: string;
  /** What the person typed on the device. */
  name: string;
  note: string | null;
  kind: "phone" | "browser" | "station";
  label: string | null;
  /** The peer address the request came from. */
  ip: string | null;
  created_at: number;
  expires_at: number;
  status: PairRequestStatus;
  person_id: string | null;
  decided_at: number | null;
}

/** Who an approved device signs in as: an existing person, or a new one created on the spot. */
export type PairApproval =
  | { person_id: string }
  | { person: { name: string; role: string; site_id?: string; email?: string } };

/** One person as `GET /api/admin/people` lists them: the server's view, with the secret flags. */
export interface AdminPerson {
  person_id: string;
  name: string;
  email: string | null;
  role: string | null;
  site_ids: string[];
  created_at: number;
  has_password: boolean;
  has_pin: boolean;
  /** Contracts §121.8: whether the person has a second factor, and whether its codes are locked. */
  second_factor: SecondFactorState;
  nodes: AdminNode[];
}

/**
 * `off`: no second factor; `on`; `locked`: ten wrong codes in a seven-day window (contracts §121.6);
 * `unreadable`: the authenticator's secret does not open (a snapshot restored without the keys file,
 * §121.14) — the person sets it up again with a recovery code, or an administrator resets it.
 */
export type SecondFactorState = "off" | "on" | "locked" | "unreadable";

/** Who the organization asks for a second factor (contracts §121.2). */
export const SECOND_FACTOR_POLICIES = ["optional", "admins", "managers", "everyone"] as const;
export type SecondFactorPolicy = (typeof SECOND_FACTOR_POLICIES)[number];

/** `GET /api/session/second-factor` (contracts §121.7): where the signed-in person stands. */
export interface OwnSecondFactor {
  /** A role that may have a password, with one set; others sign in by invite and have nothing to protect. */
  eligible: boolean;
  /** The policy asks this person's role for a factor. */
  required: boolean;
  policy: SecondFactorPolicy;
  state: SecondFactorState;
  enrolled_at: number | null;
  recovery_codes_left: number;
  /** Contracts §121.10: the person's passkeys, wherever they work (also while passkeys are off). */
  passkeys: OwnPasskey[];
  /** `https://<passkey address>:<port>` while passkeys are on, else null. */
  passkey_url: string | null;
}

/** One passkey in the list of Sign-in security. */
export interface OwnPasskey {
  id: string;
  name: string;
  rp_id: string;
  created_at: number;
  last_used_at: number | null;
}

/** The proof every change of one's own factor carries (contracts §121.7). */
export interface FactorChangeProof {
  password: string;
  /** A current code from the authenticator, or a recovery code (used up); one when a factor exists. */
  code?: string;
  recovery_code?: string;
}

/** What an administrator's reset carries: their own proof, and whether to sign the person out. */
export interface ResetSecondFactorBody extends Partial<FactorChangeProof> {
  /** Default true on the server: the person's sessions end. */
  sign_out: boolean;
}

/** One row of Settings → Security's people table (`GET /api/admin/second-factor`, contracts §121.8). */
export interface SecondFactorPerson {
  person_id: string;
  name: string;
  email: string | null;
  role: string;
  has_password: boolean;
  state: SecondFactorState;
  enrolled_at: number | null;
  /** How the current authenticator was set up, and from which address; null while off (review SP4). */
  enrolled_via: "account" | "sign_in" | "replace" | null;
  enrolled_ip: string | null;
  recovery_codes_left: number;
  /** How many passkeys the person holds (contracts §121.8). */
  passkeys: number;
  required: boolean;
}

export interface SecondFactorOverview {
  policy: SecondFactorPolicy;
  /** The address passkeys work at (a name of the certificate); null = passkeys are off (contracts §121.8). */
  passkey_rp_id: string | null;
  /** The names the server's certificate offers for it; IP addresses are never choices. */
  passkey_choices: string[];
  /** The port the server listens on, for `https://<name>:<port>`. */
  port: number;
  people: SecondFactorPerson[];
}

/** One live session as `GET /api/admin/sessions` lists it (plan 5.5). */
export interface AdminSession {
  id: string;
  person_id: string;
  node_id: string;
  kind: AdminNodeKind;
  label: string | null;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  /** The session of the caller (revoking it signs this browser out). */
  current: boolean;
}

/** One row of the audit log (`GET /api/admin/audit`), newest first. */
export interface AuditEvent {
  id: string;
  at: number;
  who: string | null;
  what: string;
  node: string | null;
  ip: string | null;
  detail: Record<string, unknown> | null;
}

/** `GET /api/admin/policy`: the numbers Settings → Security shows. */
export interface Policy {
  min_password_length: number;
  max_password_length: number;
  pin_digits: [number, number];
  session_ttl_s: number;
  invite_ttl_s: number;
  invite_max_ttl_s: number;
  sign_in_attempts: number;
  sign_in_window_s: number;
  offline_limit_s: number;
  audit_limit: number;
}

/** One snapshot file as `GET /api/admin/snapshots` lists it, newest first. */
export interface SnapshotInfo {
  name: string;
  file: string;
  size: number;
  created_at: number;
}

export interface CreatedSnapshot {
  file: string;
  seq_high: number;
  epoch: string;
}

export interface RestoreResult {
  epoch: string;
  restored_from_epoch: string;
  restored_seq: number;
  replayed: number;
}

export interface JournalStatus {
  exported_seq: number;
  exported_at: number | null;
  seq_high: number;
  lag_ops: number;
  log_floor_seq: number;
}

/** `GET /api/admin/server`: what Settings → Server shows. */
export interface ServerInfo {
  version: string;
  instance_id: string;
  epoch: string;
  fingerprint: string;
  mode: string;
  host: string;
  port: number;
  /** `https://<address>:<port>/` for every certificate SAN, LAN IPv4 first. */
  addresses: string[];
  san: Array<{ type: string; value: string }>;
  data_dir: string;
  snapshot_dir: string;
  journal: JournalStatus;
  seq_high: number;
  retention_days: number;
  min_client_version: string;
  offline_limit_s: number;
  /** Contracts §25: `off`, `ok` or `error: <reason>`. */
  telegram?: string;
  /** Contracts §42: the email channel the same way. */
  email?: string;
  /** Contracts §32: the address links in messages use now (`https://host:port`), if any. */
  link_url?: string | null;
  /** Contracts §32: the one the server picks when the org sets none. */
  link_url_automatic?: string | null;
  /** The server's `process.platform` (`darwin`: the macOS app makes the backup copies). */
  platform?: string;
  /** Contracts §31; absent on servers before it. */
  backups?: BackupsInfo;
  /** Plan 4.3 item 7: after a restore, what came back and the known gaps; null otherwise. */
  recovery?: RecoveryInfo | null;
  /** Contracts §51: the Addresses setting (extra names and addresses of the certificate). */
  extra_sans?: string[];
  /** Contracts §51: `LKUP_EXTRA_SANS` on the server, read-only here. */
  extra_sans_env?: string[];
  /** Contracts §51: entries of the environment the server refused. */
  extra_sans_invalid?: string[];
  /** Contracts §51: how many extra entries the server takes. */
  extra_sans_max?: number;
  /** Contracts §51: expiry of the certificate in use, unix ms. */
  certificate_not_after?: number | null;
  /** Contracts §51: a reissued certificate is written but not served yet. */
  certificate_pending?: boolean;
}

/** `recovery` of `GET /api/admin/server`: the tail lost with a restore, as it comes back. */
export interface RecoveryInfo {
  restored_from_epoch: string;
  /** The last operation of the old epoch the snapshot held. */
  restored_seq: number;
  /** Operations past it that came back (the journal replay, the devices' recover). */
  returned: number;
  highest_returned: number | null;
  /** Sequence numbers below the highest returned one that no returning device held yet. */
  known_gaps: {
    count: number;
    ranges: Array<{ epoch_id: string; from_seq: number; to_seq: number }>;
  };
}

/** `backups` of `GET /api/admin/server` (contracts §31). */
export interface BackupsInfo {
  /** The newest snapshot (nightly, manual or the macOS app's), unix ms. */
  last_snapshot_at: number | null;
  next_snapshot_at: number;
  /** Why the last nightly snapshot failed (retried an hour later). */
  last_snapshot_error: string | null;
  /** The folder of the copies (another disk, a NAS), or null. */
  target: string | null;
  last_copy_at: number | null;
  last_copy_error: string | null;
  /** When the recovery keys file was last saved; null = never. */
  keys_saved_at: number | null;
}

/** `POST /api/admin/backup/keys`: the encrypted keys file and its name. */
export interface KeysFile {
  blob: Blob;
  filename: string;
}

/** `GET /api/admin/telegram` (contracts §25): the bot, never its token. */
export interface TelegramAdmin {
  state: "off" | "ok" | "error";
  /** `unreachable`, `unauthorized`, `conflict`, `http_<status>` while `state` is `error`. */
  reason: string | null;
  bot_username: string | null;
  /** People who linked a chat. */
  linked: number;
}

/**
 * `GET /api/admin/push-relay` (contracts §179.3): the push relay the server hands notifications to for
 * phones away from the plant. The relay's address and the key's id (`lkrelay_<kid>.<sig>`: the `kid`);
 * never the key itself.
 */
export interface PushRelayAdmin {
  state: "off" | "ok" | "error";
  url: string | null;
  key_id: string | null;
  /** While `state` is `error`: the relay refused the key. */
  error: "relay_key_rejected" | null;
  last_ok_at: number | null;
  /** Phones registered for push (a count; the list is not offered). */
  devices: number;
}

/** `POST /api/admin/push-relay/test`: the relay answered; the platforms it can push to. */
export interface PushRelayTestResult {
  ok: true;
  platforms: string[];
}

export type SmtpSecurity = "starttls" | "tls" | "none";
export type NotifyChannel = "telegram" | "email";

/** `GET /api/admin/email` (contracts §42): the SMTP settings without the password, the last send and error. */
export interface EmailAdmin {
  state: "off" | "ok" | "error";
  reason: string | null;
  host: string | null;
  port: number | null;
  security: SmtpSecurity | null;
  user: string | null;
  /** A password is stored (it is never returned). */
  has_password: boolean;
  from_address: string | null;
  from_name: string | null;
  last_sent_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
  /** Messages waiting or being retried, and the ones dropped after five tries. */
  queued: number;
  dropped: number;
}

/** `PUT /api/admin/email`: `password` left out keeps the stored one, empty clears it. */
export interface EmailSettingsInput {
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string;
  password?: string;
  from_address: string;
  from_name: string;
}

/**
 * `GET /api/session/notifications` (contracts §25, §42): the person's own Telegram, the email
 * channel's state and their address, and the switches per kind of both channels.
 */
export interface MyNotificationSettings {
  telegram: {
    state: "off" | "ok" | "error";
    bot_username: string | null;
    linked: boolean;
    linked_at: number | null;
    /** Contracts §162.3: the link names a group; nothing is sent there. Absent on a server before §162. */
    needs_reconnect?: boolean;
  };
  /** The Telegram switches (the name predates the email channel). */
  prefs: Record<string, boolean>;
  email: {
    state: "off" | "ok" | "error";
    /** `person.email`, or null: without an address nothing is mailed. */
    address: string | null;
  };
  email_prefs: Record<string, boolean>;
  /**
   * Contracts §174.5, §177: the person's own devices connected to the notification stream now (`via`:
   * the open app or the phone's background service; `since` in ms). Absent on a server before §174.
   */
  streams?: Array<{ node_id: string; label: string | null; via: "app" | "service"; since: number }>;
  /**
   * Contracts §179.2: the push relay and this device's registration with it (this node only). Absent on a
   * server before §179.
   */
  push?: {
    relay: "off" | "on" | "error";
    device: {
      platform: "ios" | "android";
      registered_at: number;
      last_ok_at: number | null;
      failures: number;
    } | null;
  };
}

/** `POST /api/session/notifications/telegram`: the one-time link, 15 minutes. */
export interface TelegramLinkCode {
  code: string;
  url: string;
  expires_at: number;
}

/** `GET /api/session/calendar-link` (contracts §158.3): whether the person's link works; never the address. */
export interface CalendarLinkState {
  active: boolean;
  created_at: number | null;
  last_used_at: number | null;
}

/** `POST /api/session/calendar-link`: the address of the new link, the one time the server gives it. */
export interface CalendarLinkIssued {
  url: string;
  created_at: number;
}

type FetchLike = typeof fetch;

export interface AdminApiOptions {
  fetch?: FetchLike;
}

async function readError(res: Response): Promise<SyncError> {
  let code = `http_${res.status}`;
  let parsed: Record<string, unknown> | null = null;
  try {
    const body = (await res.json()) as Record<string, unknown>;
    parsed = body;
    if (typeof body.code === "string") code = body.code;
    else if (typeof body.error === "string") code = body.error;
  } catch {
    // no JSON body
  }
  return new SyncError(res.status, code, undefined, parsed);
}

/** Failures are `SyncError { status, code, body }` with the server's `error` / `code`. */
export class AdminApi {
  private readonly fetchFn: FetchLike;

  constructor(opts: AdminApiOptions = {}) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  private async call<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", ...authHeaders() };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchFn(apiUrl(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
    if (!res.ok) throw await readError(res);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  // ----- people and invites -----

  async listPeople(): Promise<AdminPerson[]> {
    const res = await this.call<{ people: AdminPerson[] }>("GET", "/api/admin/people");
    return res.people;
  }

  /** `expiresInS` defaults to 24 h on the server (max 30 days). */
  createInvite(personId: string, expiresInS?: number): Promise<CreatedInvite> {
    const body: { person_id: string; expires_in_s?: number } = { person_id: personId };
    if (expiresInS !== undefined) body.expires_in_s = expiresInS;
    return this.call("POST", "/api/admin/invites", body);
  }

  /** Newest first; expired and used ones included (the UI hides them). */
  async listInvites(personId?: string): Promise<AdminInvite[]> {
    const query = personId ? `?person_id=${encodeURIComponent(personId)}` : "";
    const res = await this.call<{ invites: AdminInvite[] }>("GET", `/api/admin/invites${query}`);
    return res.invites;
  }

  deleteInvite(id: string): Promise<void> {
    return this.call("DELETE", `/api/admin/invites/${encodeURIComponent(id)}`);
  }

  // ----- the second factor (contracts §121.7, §121.8) -----

  ownSecondFactor(): Promise<OwnSecondFactor> {
    return this.call("GET", "/api/session/second-factor");
  }

  /** Starts a set-up or a replace: the secret and the link; `403 bad_credentials | wrong_code | wrong_recovery_code`. */
  startOwnSecondFactor(proof: FactorChangeProof): Promise<{ secret: string; otpauth_uri: string }> {
    return this.call("POST", "/api/session/second-factor/totp", proof);
  }

  /** The first code of the new authenticator; the recovery codes come with a first set-up only. */
  confirmOwnSecondFactor(
    code: string,
  ): Promise<{ recovery_codes: string[] | null; clock_offset_s: number }> {
    return this.call("POST", "/api/session/second-factor/totp/confirm", { code });
  }

  /** `409 second_factor_required` while the policy asks the person's role for a factor. */
  removeOwnSecondFactor(proof: FactorChangeProof): Promise<void> {
    return this.call("POST", "/api/session/second-factor/remove", proof);
  }

  /** A new set of ten; the old ones stop working. */
  async newOwnRecoveryCodes(proof: FactorChangeProof): Promise<string[]> {
    const res = await this.call<{ recovery_codes: string[] }>(
      "POST",
      "/api/session/second-factor/recovery-codes",
      proof,
    );
    return res.recovery_codes;
  }

  secondFactorOverview(): Promise<SecondFactorOverview> {
    return this.call("GET", "/api/admin/second-factor");
  }

  /** `409 enrol_first`: the policy would ask the caller for a factor they have not set up. */
  setSecondFactorPolicy(policy: SecondFactorPolicy): Promise<SecondFactorOverview> {
    return this.call("PATCH", "/api/admin/second-factor", { policy });
  }

  /** Contracts §121.8: the passkey address, a name among `passkey_choices` or null (off); `400 invalid`. */
  setPasskeyAddress(passkeyRpId: string | null): Promise<SecondFactorOverview> {
    return this.call("PATCH", "/api/admin/second-factor", { passkey_rp_id: passkeyRpId });
  }

  // ----- passkeys (contracts §121.10) -----

  /**
   * The challenge for adding a passkey, with the page's own host as `rp_id`: `409 no_totp |
   * passkeys_off | passkey_wrong_address { passkey_url } | too_many_passkeys`, then the proof's
   * `403`s. The proof is spent only when a challenge is issued.
   */
  passkeyOptions(proof: FactorChangeProof, rpId: string): Promise<PasskeyCreationOptions> {
    return this.call("POST", "/api/session/second-factor/passkeys/options", {
      ...proof,
      rp_id: rpId,
    });
  }

  /**
   * Stores what the browser made: `400 passkey_invalid | passkey_unsupported`, `409 passkey_exists |
   * too_many_passkeys | no_totp | passkeys_off | passkey_wrong_address { passkey_url }`.
   */
  async addPasskey(name: string, registration: PasskeyRegistration): Promise<OwnPasskey> {
    const res = await this.call<{
      passkey: Pick<OwnPasskey, "id" | "name" | "rp_id" | "created_at">;
    }>("POST", "/api/session/second-factor/passkeys", { name, ...registration });
    return { ...res.passkey, last_used_at: null };
  }

  /** `404 passkey_not_found`, then the proof's `403`s. */
  removePasskey(id: string, proof: FactorChangeProof): Promise<void> {
    return this.call(
      "POST",
      `/api/session/second-factor/passkeys/${encodeURIComponent(id)}/remove`,
      proof,
    );
  }

  /**
   * Resets someone else's two-step sign-in with the acting administrator's own proof (their
   * password and, once they have a factor, a code or a recovery code; none for an administrator
   * who signs in by invite) and whether the person is signed out on every device (contracts §121.8).
   * `409 own_factor` for oneself; `403 bad_credentials | wrong_code | wrong_recovery_code`.
   */
  resetSecondFactor(personId: string, body: ResetSecondFactorBody): Promise<void> {
    return this.call(
      "POST",
      `/api/admin/people/${encodeURIComponent(personId)}/second-factor/reset`,
      body,
    );
  }

  /**
   * Contracts §127.7: what the person made for others that outlives them — the active API tokens
   * they created for other people, the active webhooks they set up, the live contractor links they
   * issued. Names and counts, never a secret.
   */
  mintedBy(personId: string): Promise<MintedBy> {
    return this.call("GET", `/api/admin/people/${encodeURIComponent(personId)}/minted`);
  }

  // ----- API tokens (contracts §115.4) -----

  /** Newest first; revoked and expired ones included. */
  async listApiTokens(): Promise<ApiTokenInfo[]> {
    const res = await this.call<{ tokens: ApiTokenInfo[] }>("GET", "/api/admin/api-tokens");
    return res.tokens;
  }

  /** `409 person_not_eligible` (a contractor, or no role), `409 too_many_tokens`, `404 person_not_found`. */
  createApiToken(input: NewApiToken): Promise<MadeApiToken> {
    return this.call("POST", "/api/admin/api-tokens", input);
  }

  /** Immediate: the next request with the token is 401. */
  revokeApiToken(id: string): Promise<void> {
    return this.call("DELETE", `/api/admin/api-tokens/${encodeURIComponent(id)}`);
  }

  // ----- LineKeeper On devices (contracts §146.1) -----

  /** Newest first; revoked links included. Never a secret or a hash. */
  async listLkDevices(): Promise<LkDeviceInfo[]> {
    const res = await this.call<{ devices: LkDeviceInfo[] }>("GET", "/api/admin/lk-devices");
    return res.devices;
  }

  /**
   * Makes the link of one asset: the secret and `connect` (the `lkup://device?…` text) come back this
   * once. `404 asset_not_found`, `409 asset_has_device`.
   */
  createLkDevice(input: NewLkDevice): Promise<MadeLkDevice> {
    return this.call("POST", "/api/admin/lk-devices", input);
  }

  /** Immediate: the device's next call is 401. `204` also for one already revoked. */
  revokeLkDevice(id: string): Promise<void> {
    return this.call("DELETE", `/api/admin/lk-devices/${encodeURIComponent(id)}`);
  }

  // ----- wall boards (contracts §160.2) -----

  /** Newest first; revoked boards included. Never a secret or a hash. */
  async listBoards(): Promise<BoardInfo[]> {
    const res = await this.call<{ boards: BoardInfo[] }>("GET", "/api/admin/boards");
    return res.boards;
  }

  /**
   * Makes the board of one site: the pairing address (`<origin>/board#t=<secret>`) comes back this
   * once. `400 invalid`, `404 site_not_found`.
   */
  createBoard(input: NewBoard): Promise<MadeBoard> {
    return this.call("POST", "/api/admin/boards", input);
  }

  /** Immediate: the screen's next poll is 401. `204` also for one already revoked. */
  revokeBoard(id: string): Promise<void> {
    return this.call("DELETE", `/api/admin/boards/${encodeURIComponent(id)}`);
  }

  // ----- single sign-on (contracts §120.8, §120.11) -----

  /** The provider (never its secret), the linked people, the default address and whether an admin has a password. */
  getSso(): Promise<AdminSso> {
    return this.call("GET", "/api/admin/sso");
  }

  /**
   * Makes the provider or changes it; an omitted field keeps its value (`client_secret` too). `400
   * invalid { field } | url_* | ca_invalid { detail }`, `404 site_not_found`, `409 issuer_has_links { count }
   * | no_admin_password | discovery_failed { reason }`.
   */
  async saveSsoProvider(input: SsoProviderInput): Promise<SsoProviderView> {
    const res = await this.call<{ provider: SsoProviderView }>(
      "PUT",
      "/api/admin/sso/provider",
      input,
    );
    return res.provider;
  }

  /** Discovery and keys now; a failed test is a `200` with `ok: false`, `404 provider_not_found` without a provider. */
  testSsoProvider(): Promise<SsoTestResult> {
    return this.call("POST", "/api/admin/sso/provider/test");
  }

  /** The provider and its links go; nobody is signed out. */
  deleteSsoProvider(): Promise<void> {
    return this.call("DELETE", "/api/admin/sso/provider");
  }

  /** An administrator removes someone's link; `404 identity_not_found`. */
  unlinkSsoIdentity(id: string): Promise<void> {
    return this.call("DELETE", `/api/admin/sso/identities/${encodeURIComponent(id)}`);
  }

  /** The signed-in person's own link (a station session is `403 forbidden`). */
  ownSso(): Promise<OwnSso> {
    return this.call("GET", "/api/session/sso");
  }

  /** Removes one's own link, no proof asked; `404 not_linked`. */
  unlinkOwnSso(): Promise<void> {
    return this.call("DELETE", "/api/session/sso");
  }

  // ----- devices -----

  async listNodes(): Promise<AdminNode[]> {
    const res = await this.call<{ nodes: AdminNode[] }>("GET", "/api/admin/nodes");
    return res.nodes;
  }

  revokeNode(nodeId: string): Promise<{ node_id: string; revoked_at: number }> {
    return this.call("POST", `/api/admin/nodes/${encodeURIComponent(nodeId)}/revoke`);
  }

  forgetNode(nodeId: string): Promise<{ node_id: string; forgotten_at: number }> {
    return this.call("POST", `/api/admin/nodes/${encodeURIComponent(nodeId)}/forget`);
  }

  /**
   * Contracts §90: the device becomes a station of the site (or moves to it); every session on it
   * ends, the one of this browser too when it is this device.
   */
  makeStation(nodeId: string, siteId: string): Promise<{ node_id: string; site_id: string }> {
    return this.call("POST", `/api/admin/nodes/${encodeURIComponent(nodeId)}/station`, {
      site_id: siteId,
    });
  }

  /** Contracts §90: an ordinary device again; whoever was signed in on it is signed out. */
  removeStation(nodeId: string): Promise<void> {
    return this.call("DELETE", `/api/admin/nodes/${encodeURIComponent(nodeId)}/station`);
  }

  // ----- pending devices (contracts §26) -----

  /** Pending requests first (newest first), then the last 20 decided ones. */
  async listPairRequests(): Promise<AdminPairRequest[]> {
    const res = await this.call<{ requests: AdminPairRequest[] }>(
      "GET",
      "/api/admin/pair-requests",
    );
    return res.requests;
  }

  approvePairRequest(id: string, approval: PairApproval): Promise<{ person_id: string }> {
    return this.call(
      "POST",
      `/api/admin/pair-requests/${encodeURIComponent(id)}/approve`,
      approval,
    );
  }

  rejectPairRequest(id: string): Promise<void> {
    return this.call("POST", `/api/admin/pair-requests/${encodeURIComponent(id)}/reject`);
  }

  // ----- passwords, PINs, sessions (plan 5.5) -----

  /** The signed-in person's own password; `currentPassword` is required once one exists. */
  setOwnPassword(newPassword: string, currentPassword?: string): Promise<void> {
    const body: { new_password: string; current_password?: string } = {
      new_password: newPassword,
    };
    if (currentPassword !== undefined && currentPassword !== "") {
      body.current_password = currentPassword;
    }
    return this.call("POST", "/api/session/password", body);
  }

  setPersonPassword(personId: string, newPassword: string): Promise<void> {
    return this.call("POST", `/api/admin/people/${encodeURIComponent(personId)}/password`, {
      new_password: newPassword,
    });
  }

  clearPersonPassword(personId: string): Promise<void> {
    return this.call("DELETE", `/api/admin/people/${encodeURIComponent(personId)}/password`);
  }

  setPersonPin(personId: string, pin: string): Promise<void> {
    return this.call("POST", `/api/admin/people/${encodeURIComponent(personId)}/pin`, { pin });
  }

  clearPersonPin(personId: string): Promise<void> {
    return this.call("DELETE", `/api/admin/people/${encodeURIComponent(personId)}/pin`);
  }

  async listSessions(personId?: string): Promise<AdminSession[]> {
    const query = personId ? `?person_id=${encodeURIComponent(personId)}` : "";
    const res = await this.call<{ sessions: AdminSession[] }>("GET", `/api/admin/sessions${query}`);
    return res.sessions;
  }

  revokeSession(id: string): Promise<void> {
    return this.call("DELETE", `/api/admin/sessions/${encodeURIComponent(id)}`);
  }

  // ----- security and server -----

  async listAudit(limit?: number): Promise<AuditEvent[]> {
    const query = limit ? `?limit=${limit}` : "";
    const res = await this.call<{ events: AuditEvent[] }>("GET", `/api/admin/audit${query}`);
    return res.events;
  }

  policy(): Promise<Policy> {
    return this.call("GET", "/api/admin/policy");
  }

  serverInfo(): Promise<ServerInfo> {
    return this.call("GET", "/api/admin/server");
  }

  /**
   * Contracts §51: the Addresses setting. The server validates every entry (`400 invalid_address
   * { invalid }`, `400 too_many { max }`), stores the list and reissues the certificate; the
   * answer is the readout of `serverInfo()`.
   */
  setExtraSans(extraSans: string[]): Promise<ServerInfo> {
    return this.call("PATCH", "/api/admin/server", { extra_sans: extraSans });
  }

  async listSnapshots(): Promise<{ dir: string; snapshots: SnapshotInfo[] }> {
    return this.call("GET", "/api/admin/snapshots");
  }

  createSnapshot(): Promise<CreatedSnapshot> {
    return this.call("POST", "/api/admin/snapshot");
  }

  restore(file: string, journal: boolean): Promise<RestoreResult> {
    return this.call("POST", "/api/admin/restore", { file, journal });
  }

  // ----- backups (contracts §31) -----

  /** `400 path_not_writable { reason, detail? }` when the server cannot write there; null stops. */
  setBackupTarget(path: string | null): Promise<BackupsInfo> {
    return this.call("PUT", "/api/admin/backup/target", { path });
  }

  /** The recovery keys file, encrypted with the passphrase (12 characters or more). */
  async saveRecoveryKeys(passphrase: string, instanceId: string): Promise<KeysFile> {
    const res = await this.fetchFn(apiUrl("/api/admin/backup/keys"), {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ passphrase }),
      cache: "no-store",
    });
    if (!res.ok) throw await readError(res);
    const named = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1];
    const blob = await res.blob();
    return {
      blob: new Blob([blob], { type: "application/octet-stream" }),
      filename: named ?? `lkup-keys-${instanceId}.lkupkeys`,
    };
  }

  // ----- notifications and Telegram (contracts §25) -----

  telegram(): Promise<TelegramAdmin> {
    return this.call("GET", "/api/admin/telegram");
  }

  /** `400 invalid | telegram_token_rejected`, `502 telegram_unreachable`. */
  setTelegramToken(token: string): Promise<TelegramAdmin> {
    return this.call("POST", "/api/admin/telegram", { token });
  }

  clearTelegramToken(): Promise<void> {
    return this.call("DELETE", "/api/admin/telegram");
  }

  // ----- the push relay (contracts §179.3) -----

  pushRelay(): Promise<PushRelayAdmin> {
    return this.call("GET", "/api/admin/push-relay");
  }

  /** `400 invalid | relay_key_rejected`, `502 relay_unreachable` (nothing is kept). */
  setPushRelay(url: string, key: string): Promise<PushRelayAdmin> {
    return this.call("POST", "/api/admin/push-relay", { url, key });
  }

  /** `409 relay_off`, `400 relay_key_rejected`, `502 relay_unreachable`. */
  testPushRelay(): Promise<PushRelayTestResult> {
    return this.call("POST", "/api/admin/push-relay/test");
  }

  clearPushRelay(): Promise<void> {
    return this.call("DELETE", "/api/admin/push-relay");
  }

  myNotifications(): Promise<MyNotificationSettings> {
    return this.call("GET", "/api/session/notifications");
  }

  /** `409 telegram_off` while no bot is set up. */
  connectTelegram(locale: string): Promise<TelegramLinkCode> {
    return this.call("POST", "/api/session/notifications/telegram", { locale });
  }

  disconnectTelegram(): Promise<void> {
    return this.call("DELETE", "/api/session/notifications/telegram");
  }

  // ----- the calendar link (contracts §158) -----

  calendarLink(): Promise<CalendarLinkState> {
    return this.call("GET", "/api/session/calendar-link");
  }

  /** Makes a new link (the old one stops); `403 forbidden` from a station's PIN session, `429 rate_limited`. */
  issueCalendarLink(): Promise<CalendarLinkIssued> {
    return this.call("POST", "/api/session/calendar-link");
  }

  /** Turns the link off (204, also when there is none). */
  revokeCalendarLink(): Promise<void> {
    return this.call("DELETE", "/api/session/calendar-link");
  }

  /** The switches of one channel; Telegram unless said otherwise. */
  setNotifyPrefs(
    prefs: Record<string, boolean>,
    channel: NotifyChannel = "telegram",
  ): Promise<MyNotificationSettings> {
    return this.call(
      "PUT",
      "/api/session/notifications/prefs",
      channel === "telegram" ? { prefs } : { prefs, channel },
    );
  }

  // ----- email (contracts §42) -----

  email(): Promise<EmailAdmin> {
    return this.call("GET", "/api/admin/email");
  }

  /** `400 invalid` with `body.detail` naming the field. */
  setEmail(settings: EmailSettingsInput): Promise<EmailAdmin> {
    return this.call("PUT", "/api/admin/email", settings);
  }

  clearEmail(): Promise<void> {
    return this.call("DELETE", "/api/admin/email");
  }

  /** `409 email_off`, `400 no_address`, `502 smtp_failed` with `body.reason`. */
  testEmail(): Promise<EmailAdmin & { sent_to: string }> {
    return this.call("POST", "/api/admin/email/test");
  }

  // ----- mail templates (contracts §92) -----

  /**
   * The sample message of `kind` in `locale` under the subject and intro being edited (blank =
   * the default). `400 unknown_placeholder` / `400 brace` with `body.detail` (the field),
   * `body.unknown` and `body.placeholders`; `400 invalid` with `body.detail`.
   */
  previewMailTemplate(input: {
    kind: string;
    locale: "en" | "es";
    subject?: string;
    intro?: string;
  }): Promise<MailPreview> {
    return this.call("POST", "/api/admin/mail-templates/preview", input);
  }

  // ----- scheduled reports (contracts §91.3) -----

  /** The schedules the caller may see (managers and admins), of one saved report or of all. */
  listReportSchedules(reportId?: string): Promise<ReportScheduleList> {
    const query = reportId ? `?report=${encodeURIComponent(reportId)}` : "";
    return this.call("GET", `/api/report-schedules${query}`);
  }

  /**
   * A new schedule. `400 invalid` with `body.detail` (the field), `409 recipient_not_allowed`
   * with `body.person_id`, `409 too_many_schedules`, `403 forbidden`, `404 report_not_found`.
   */
  async createReportSchedule(input: ReportScheduleInput): Promise<ReportSchedule> {
    const res = await this.call<{ schedule: ReportSchedule }>(
      "POST",
      "/api/report-schedules",
      input,
    );
    return res.schedule;
  }

  async updateReportSchedule(
    id: string,
    input: Partial<Omit<ReportScheduleInput, "report_id">>,
  ): Promise<ReportSchedule> {
    const res = await this.call<{ schedule: ReportSchedule }>(
      "PATCH",
      `/api/report-schedules/${encodeURIComponent(id)}`,
      input,
    );
    return res.schedule;
  }

  deleteReportSchedule(id: string): Promise<void> {
    return this.call("DELETE", `/api/report-schedules/${encodeURIComponent(id)}`);
  }

  /** A copy to the caller now: `{ to }`; `409 email_off` / `409 nothing_to_send`. */
  sendReportScheduleCopy(id: string): Promise<{ to: string }> {
    return this.call("POST", `/api/report-schedules/${encodeURIComponent(id)}/copy`);
  }

  // ----- outgoing webhooks (contracts §116.13) -----

  /** The webhooks, the catalog of event kinds and the state of the event reader. */
  listWebhooks(): Promise<{
    webhooks: AdminWebhook[];
    kinds: WebhookEventKind[];
    reader: WebhookReader;
  }> {
    return this.call("GET", "/api/admin/webhooks");
  }

  /** The secret is in the answer once and never again. */
  createWebhook(input: WebhookInput): Promise<{ webhook: AdminWebhook; secret: string }> {
    return this.call("POST", "/api/admin/webhooks", input);
  }

  async updateWebhook(id: string, patch: Partial<WebhookInput>): Promise<AdminWebhook> {
    const res = await this.call<{ webhook: AdminWebhook }>(
      "PATCH",
      `/api/admin/webhooks/${encodeURIComponent(id)}`,
      patch,
    );
    return res.webhook;
  }

  deleteWebhook(id: string): Promise<void> {
    return this.call("DELETE", `/api/admin/webhooks/${encodeURIComponent(id)}`);
  }

  /** `409 already_paused`. */
  async pauseWebhook(id: string): Promise<AdminWebhook> {
    const res = await this.call<{ webhook: AdminWebhook }>(
      "POST",
      `/api/admin/webhooks/${encodeURIComponent(id)}/pause`,
    );
    return res.webhook;
  }

  /** The waiting deliveries are sent or skipped; `409 not_paused`. */
  async resumeWebhook(id: string, waiting: "send" | "skip"): Promise<AdminWebhook> {
    const res = await this.call<{ webhook: AdminWebhook }>(
      "POST",
      `/api/admin/webhooks/${encodeURIComponent(id)}/resume`,
      { waiting },
    );
    return res.webhook;
  }

  /** The new secret is in the answer once. */
  rotateWebhookSecret(id: string): Promise<{ webhook: AdminWebhook; secret: string }> {
    return this.call("POST", `/api/admin/webhooks/${encodeURIComponent(id)}/rotate-secret`);
  }

  /** One attempt now, awaited; the delivery says how it went. */
  async testWebhook(id: string): Promise<AdminWebhookDelivery> {
    const res = await this.call<{ delivery: AdminWebhookDelivery }>(
      "POST",
      `/api/admin/webhooks/${encodeURIComponent(id)}/test`,
    );
    return res.delivery;
  }

  /** The delivery log, newest first; `before` is the previous answer's `next`. */
  listWebhookDeliveries(
    id: string,
    query: { status?: WebhookDeliveryStatus; before?: string | null; limit?: number } = {},
  ): Promise<{ deliveries: AdminWebhookDelivery[]; next: string | null }> {
    const params = new URLSearchParams();
    if (query.status) params.set("status", query.status);
    if (query.before) params.set("before", query.before);
    if (query.limit) params.set("limit", String(query.limit));
    const qs = params.toString();
    return this.call(
      "GET",
      `/api/admin/webhooks/${encodeURIComponent(id)}/deliveries${qs ? `?${qs}` : ""}`,
    );
  }

  /** One delivery with the body that was (and will be) sent. */
  getWebhookDelivery(
    id: string,
    deliveryId: string,
  ): Promise<{ delivery: AdminWebhookDelivery; body: string }> {
    return this.call(
      "GET",
      `/api/admin/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}`,
    );
  }

  /** «Send again»: `409 already_pending`, `test_delivery`, `webhook_paused`. */
  async redeliverWebhook(id: string, deliveryId: string): Promise<AdminWebhookDelivery> {
    const res = await this.call<{ delivery: AdminWebhookDelivery }>(
      "POST",
      `/api/admin/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/redeliver`,
    );
    return res.delivery;
  }

  /** «Send the failed again»: how many went back to waiting; `409 webhook_paused`. */
  async redeliverFailedWebhooks(id: string): Promise<number> {
    const res = await this.call<{ n: number }>(
      "POST",
      `/api/admin/webhooks/${encodeURIComponent(id)}/redeliver-failed`,
    );
    return res.n;
  }
}

/** What an administrator writes into a webhook (contracts §116.9). */
export interface WebhookInput {
  name: string;
  url: string;
  kinds: WebhookEventKind[];
  /** Null = every site. */
  site_id: string | null;
  format: WebhookFormat;
  /** Null = the language of the event's site. */
  locale: WebhookLocale | null;
}

/** A webhook as `GET /api/admin/webhooks` lists it: never the secret, only a hint (contracts §116.13). */
export interface AdminWebhook extends WebhookInput {
  id: string;
  active: boolean;
  paused_reason: WebhookPauseReason | null;
  paused_at: number | null;
  /** Failed events in a row. */
  failures: number;
  last_success_at: number | null;
  last_failure_at: number | null;
  secret_rotated_at: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  /** `whsec_…` and the last four characters. */
  secret_hint: string;
  /** Deliveries waiting to be sent. */
  pending: number;
  /** Deliveries that ended `failed`. */
  failed_30d: number;
}

/** One delivery without its body. */
export interface AdminWebhookDelivery {
  id: string;
  webhook_id: string;
  event_id: string;
  /** An event kind, or `webhook.test`. */
  kind: string;
  epoch: string | null;
  seq: number | null;
  site_id: string | null;
  status: WebhookDeliveryStatus;
  attempts: number;
  next_at: number | null;
  last_attempt_at: number | null;
  response_code: number | null;
  duration_ms: number | null;
  /** `http_500`, `redirect_302`, `timeout`, `tls: …`, `connect: …`, `too_large`. */
  error: string | null;
  test: boolean;
  created_at: number;
  delivered_at: number | null;
}

/** The event reader's state: where it is in the log, why it is stuck, its last jump forward. */
export interface WebhookReader {
  epoch: string;
  seq: number;
  seq_high: number;
  lag: number;
  last_error: string | null;
  last_error_at: number | null;
  gap: {
    reason: "pruned" | "restore" | "cursor_ahead" | "epoch_unknown";
    at: number;
    from_epoch: string | null;
    from_seq: number | null;
    to_epoch: string | null;
    to_seq: number | null;
  } | null;
}

/** What a schedule is made of (contracts §91.3): weekly on a weekday or monthly on a day. */
export interface ReportScheduleInput {
  report_id: string;
  frequency: "weekly" | "monthly";
  /** Weekly: 1 = Monday … 7 = Sunday. */
  weekday?: number | null;
  /** Monthly: 1–28. */
  month_day?: number | null;
  /** Minutes after local midnight. */
  minute: number;
  timezone: string;
  recipients: string[];
}

/** One schedule as `GET /api/report-schedules` lists it. */
export interface ReportSchedule {
  id: string;
  report_id: string;
  report_name: string;
  report_deleted: boolean;
  site_id: string | null;
  frequency: "weekly" | "monthly";
  weekday: number | null;
  month_day: number | null;
  minute: number;
  timezone: string;
  recipients: Array<{ person_id: string; name: string; has_email: boolean; allowed: boolean }>;
  created_by: string;
  created_by_name: string;
  created_at: number;
  updated_at: number;
  next_run: number | null;
  last_due_at: number | null;
  last_sent_at: number | null;
}

export interface ReportScheduleList {
  /** Whether the server's email channel is on: nothing is sent while it is off. */
  email: "on" | "off";
  schedules: ReportSchedule[];
}

/** Contracts §92: `POST /api/admin/mail-templates/preview` — the sample message under a template. */
export interface MailPreview {
  subject: string;
  /** The plain text body (the HTML alternative is built from it). */
  text: string;
  /** The kind's placeholders. */
  placeholders: string[];
}

/** Contracts §115.1: what a token may do. */
export type ApiTokenScope = "read" | "write";

/** Contracts §115.2: computed by the server at every use; `person_inactive` shows as «No role». */
export type ApiTokenState = "active" | "expired" | "revoked" | "person_inactive";

/** One token as `GET /api/admin/api-tokens` lists it (contracts §115.4): never the secret or a hash. */
/** `GET /api/admin/people/:id/minted` (contracts §127.7). */
export interface MintedBy {
  api_tokens: Array<{ id: string; name: string }>;
  webhooks: Array<{ id: string; name: string }>;
  contractor_links: number;
  /** Unused, unexpired invites the person made for other people; they stop working (review2 N3). */
  invites_for_others: number;
}

export interface ApiTokenInfo {
  /** The token node's id. */
  id: string;
  name: string;
  person_id: string;
  person_name: string;
  scope: ApiTokenScope;
  /** Contracts §123.12 (4): an AI assistant connected through MCP may make changes with this `write` token. */
  assistant_writes: boolean;
  /** The first four characters after `lkup_`. */
  hint: string;
  created_by: string;
  created_at: number;
  /** Null = never. */
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
  state: ApiTokenState;
}

/** `POST /api/admin/api-tokens`; `expires_days` 30, 90 or 365, or null for «Never». */
export interface NewApiToken {
  name: string;
  person_id: string;
  scope: ApiTokenScope;
  /** Only with `write` (a `read` token has nothing to switch); the server's default is off. */
  assistant_writes?: boolean;
  expires_days: 30 | 90 | 365 | null;
}

/** The answer of making a token: `token` is the secret, shown once and never stored. */
export interface MadeApiToken {
  id: string;
  token: string;
  hint: string;
  name: string;
  person_id: string;
  scope: ApiTokenScope;
  assistant_writes: boolean;
  expires_at: number | null;
}

// ----- LineKeeper On devices (contracts §146.1) -----

/** One link as `GET /api/admin/lk-devices` lists it: never the secret or its hash. */
export interface LkDeviceInfo {
  id: string;
  name: string;
  asset_id: string;
  asset_code: string | null;
  asset_name: string | null;
  site_id: string | null;
  /** The first four characters after `lkdev_`. */
  hint: string;
  /** Null until the device's first hello. */
  device_id: string | null;
  device_name: string | null;
  software: string | null;
  created_by: string;
  created_at: number;
  bound_at: number | null;
  last_seen_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

/** `POST /api/admin/lk-devices`: `name` is 1–80 characters. */
export interface NewLkDevice {
  asset_id: string;
  name: string;
}

/** The answer of making a link: `secret` and `connect` are shown once and never stored. */
export interface MadeLkDevice {
  device: LkDeviceInfo;
  secret: string;
  /** `lkup://device?url=…&fp=…&id=…&key=…`, what the device takes. */
  connect: string;
}

// ----- wall boards (contracts §160.2) -----

/** One board as `GET /api/admin/boards` lists it: never the secret or its hash. */
export interface BoardInfo {
  id: string;
  name: string;
  site_id: string;
  site_name: string | null;
  /** The first four characters after `lkboard_`. */
  hint: string;
  created_by: string;
  created_at: number;
  /** Null until a screen has asked for the first time. */
  last_seen_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

/** `POST /api/admin/boards`: `name` is 1–80 characters. */
export interface NewBoard {
  site_id: string;
  name: string;
}

/** The answer of making a board: `url` holds the token and is shown once, never stored. */
export interface MadeBoard {
  board: BoardInfo;
  /** `<origin>/board#t=<secret>`: the token is in the fragment, which a browser never sends. */
  url: string;
}

// ----- single sign-on (contracts §120.3, §120.8, §120.11) -----

/** `prompt` of the provider's authorize request: null lets the provider decide. */
export type SsoPrompt = "select_account" | "login";

/** How a link came to be (contracts §120.7, §120.8): by the card's email, by the person, or with a new person. */
export type SsoLinkedBy = "email" | "self" | "created";

/** `ProviderView` of contracts §120.11: every column but the secret and the fetched documents. */
export interface SsoProviderView {
  id: string;
  kind: string;
  name: string;
  issuer: string;
  client_id: string;
  ca_pem: string | null;
  redirect_base: string;
  prompt: SsoPrompt | null;
  allowed_domains: string[];
  link_by_email: boolean;
  auto_create: boolean;
  auto_create_site_id: string | null;
  /** 7 | 30 | 90, or null: sliding like every session. */
  session_days: number | null;
  app_enabled: boolean;
  enabled: boolean;
  required: boolean;
  last_test_at: number | null;
  last_test_error: string | null;
  /** The secret's last four characters: all the page ever shows of it. */
  secret_hint: string;
  redirect_uri: string;
  app_redirect_uri: string;
  /** The redirect address's host is among the server certificate's names. */
  redirect_base_in_certificate: boolean;
}

/** One link of a person to the provider's account (`GET /api/admin/sso`). */
export interface SsoIdentityInfo {
  id: string;
  person_id: string;
  person_name: string;
  email: string | null;
  name: string | null;
  linked_by: SsoLinkedBy;
  linked_at: number;
  last_sign_in_at: number | null;
}

export interface AdminSso {
  provider: SsoProviderView | null;
  identities: SsoIdentityInfo[];
  /** The server's own address for sign-in, the form's default; null where it knows none. */
  default_redirect_base: string | null;
  /** «Required» turns on only while a live administrator has a password (contracts §120.9). */
  admin_has_password: boolean;
}

/** The body of `PUT /api/admin/sso/provider`: only what changes (contracts §120.3). */
export interface SsoProviderInput {
  name?: string;
  issuer?: string;
  client_id?: string;
  /** Only when typed: omitted keeps the saved one, an empty string is refused. */
  client_secret?: string;
  ca_pem?: string | null;
  redirect_base?: string;
  prompt?: SsoPrompt | null;
  allowed_domains?: string[];
  link_by_email?: boolean;
  auto_create?: boolean;
  auto_create_site_id?: string | null;
  session_days?: 7 | 30 | 90 | null;
  /** Contracts §120.14: lets the iPhone app sign in through the system sheet. */
  app_enabled?: boolean;
  enabled?: boolean;
  required?: boolean;
}

/** The answer of `POST /api/admin/sso/provider/test` (contracts §120.4): a code and a status, never a body. */
export type SsoTestResult =
  | {
      ok: true;
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      keys: number;
      algs: string[];
      auth_method: string;
    }
  | {
      ok: false;
      error: string;
      http_status?: number;
      detail?: string;
      discovered?: string;
      which?: string;
    };

/** `GET /api/session/sso` (contracts §120.8): the provider's name and this person's link. */
export interface OwnSso {
  provider: { name: string } | null;
  identity: { email: string | null; linked_by: SsoLinkedBy; linked_at: number } | null;
}

/** The pages take the client from context so tests can hand in one over a fake `fetch`. */
export const AdminApiContext = createContext<AdminApi>(new AdminApi());

export function useAdminApi(): AdminApi {
  return useContext(AdminApiContext);
}

/** An open invite: not used and not expired at `now`. */
export function isOpenInvite(invite: AdminInvite, now: number): boolean {
  return invite.used_at === null && invite.expires_at > now;
}
