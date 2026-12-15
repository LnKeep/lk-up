// An emulated node (contracts §5): `ClientNode` from `@lkup/sync` — the same replica, outbox and
// Needs attention the apps use — plus a fetch transport for `/api/pair`, `/api/session`,
// `/sync/*` and `/blobs/*` with the bearer session, and `syncOnce()` mirroring
// packages/sync/src/testkit.ts::syncOnce over HTTPS.

import {
  type BootstrapResult,
  ClientNode,
  exportPrivateKeyB64,
  generateKeyPair,
  importKeyPair,
  type KeyPair,
  type LocalWrite,
  type Op,
  type PullResult,
  type PushResult,
  type RecoverPayload,
  type RecoverReport,
  sha256Hex,
  ulid,
} from "@lkup/sync";
import { clientPolicies } from "./policies.ts";
import { codeOf, type Reply, type SavedNode, type Stand, StandError } from "./stand.ts";
import {
  BLOB_CHUNK_BYTES,
  type BlobCompleteRequest,
  type NodeKind,
  type PairRequest,
  type PairResponse,
  type PushRequest,
  type SessionResponse,
  type SessionRole,
  type SyncConflictResponse,
} from "./types.ts";

export interface SyncOptions {
  /** The server commits, the response is lost (crash between commit and response, scenario 7). */
  dropPushResponse?: boolean;
  skipPush?: boolean;
  skipPull?: boolean;
}

export interface SyncOutcome {
  push?: PushResult;
  pull?: PullResult;
  recovered?: RecoverReport;
  bootstrapped?: boolean;
}

export interface PairOptions {
  kind?: NodeKind;
  label?: string;
  keys?: KeyPair;
  node_id?: string;
}

export class EmulatedNode {
  readonly stand: Stand;
  readonly client: ClientNode;
  readonly keys: KeyPair;
  readonly label: string;
  readonly kind: NodeKind;
  token: string;
  person_id: string;
  role: SessionRole;
  site_ids: string[];

  private constructor(
    stand: Stand,
    keys: KeyPair,
    kind: NodeKind,
    label: string,
    node_id: string,
    session: PairResponse,
  ) {
    this.stand = stand;
    this.keys = keys;
    this.kind = kind;
    this.label = label;
    this.client = new ClientNode({ node_id, keys, policies: clientPolicies() });
    this.token = session.token;
    this.person_id = session.person_id;
    this.role = session.role;
    this.site_ids = session.site_ids;
  }

  get node_id(): string {
    return this.client.node_id;
  }

  // ----- pairing -----

  /** `POST /api/pair` with a fresh Ed25519 key; the person is signed in on the node afterwards. */
  static async pair(stand: Stand, code: string, opts: PairOptions = {}): Promise<EmulatedNode> {
    const keys = opts.keys ?? (await generateKeyPair());
    const kind = opts.kind ?? "phone";
    const label = opts.label ?? `e2e ${kind}`;
    const node_id = opts.node_id ?? ulid(Date.now(), Math.random);
    const body: PairRequest = {
      code,
      node: { node_id, public_key: keys.publicKeyB64, kind, label },
    };
    const session = await stand.expect<PairResponse>("POST", "/api/pair", { body });
    const node = new EmulatedNode(stand, keys, kind, label, node_id, session);
    node.client.signIn(session.person_id);
    return node;
  }

  /** Rebuilds a node from `setup.ts`'s file (same keys, same session); replica starts empty. */
  static async resume(stand: Stand, saved: SavedNode, label = "e2e admin"): Promise<EmulatedNode> {
    const keys = await importKeyPair(saved.public_key, saved.private_key);
    const node = new EmulatedNode(stand, keys, "station", label, saved.node_id, {
      token: saved.token,
      person_id: saved.person_id,
      role: saved.role as SessionRole,
      site_ids: saved.site_ids,
      node_id: saved.node_id,
      instance_id: saved.instance_id,
      epoch: "",
      fingerprint: "",
    });
    node.client.signIn(saved.person_id);
    return node;
  }

  async save(instanceId: string): Promise<SavedNode> {
    return {
      url: this.stand.url,
      instance_id: instanceId,
      person_id: this.person_id,
      role: this.role,
      site_ids: this.site_ids,
      node_id: this.node_id,
      token: this.token,
      public_key: this.keys.publicKeyB64,
      private_key: await exportPrivateKeyB64(this.keys.privateKey),
    };
  }

  // ----- raw transport (status + body, never applied to the client) -----

  private authed<T>(
    method: "GET" | "POST" | "PUT" | "DELETE" | "HEAD",
    path: string,
    body?: unknown,
    contentType?: string,
    headers?: Record<string, string>,
  ): Promise<Reply<T>> {
    return this.stand.call<T>(method, path, { token: this.token, body, contentType, headers });
  }

  /** `X-Lkup-Unsynced` (contracts §10): the pending ops of the device, sent on push and pull. */
  private unsyncedHeader(unsynced?: number): Record<string, string> {
    return { "X-Lkup-Unsynced": String(unsynced ?? this.client.pendingOps().length) };
  }

  pushRaw(ops: readonly Op[], epoch?: string | null, unsynced?: number) {
    const body: PushRequest = { ops: [...ops] };
    if (epoch) body.epoch = epoch;
    return this.authed<PushResult | SyncConflictResponse>(
      "POST",
      "/sync/push",
      body,
      undefined,
      this.unsyncedHeader(unsynced),
    );
  }

  pullRaw(since: number, cursor: number, unsynced?: number) {
    return this.authed<PullResult | SyncConflictResponse>(
      "GET",
      `/sync/pull?since=${since}&cursor=${cursor}`,
      undefined,
      undefined,
      this.unsyncedHeader(unsynced),
    );
  }

  bootstrapRaw() {
    return this.authed<BootstrapResult>("GET", "/sync/bootstrap");
  }

  recoverRaw(payload: RecoverPayload) {
    return this.authed<RecoverReport>("POST", "/sync/recover", payload);
  }

  sessionRaw() {
    return this.authed<SessionResponse>("GET", "/api/session");
  }

  // ----- transport that expects success -----

  /** `POST /sync/push` with the client's epoch; 409 `epoch_changed` and other errors throw. */
  async push(ops: readonly Op[], epoch: string | null | undefined = this.client.epoch) {
    const r = await this.pushRaw(ops, epoch);
    if (r.status !== 200) throw new StandError("POST /sync/push", r.status, r.body);
    return r.body as PushResult;
  }

  async pull(since = this.client.confirmed_seq, cursor = this.client.cursor) {
    const r = await this.pullRaw(since, cursor);
    if (r.status !== 200) throw new StandError("GET /sync/pull", r.status, r.body);
    return r.body as PullResult;
  }

  async bootstrap() {
    const r = await this.bootstrapRaw();
    if (r.status !== 200) throw new StandError("GET /sync/bootstrap", r.status, r.body);
    return r.body as BootstrapResult;
  }

  async recover(payload: RecoverPayload) {
    const r = await this.recoverRaw(payload);
    if (r.status !== 200) throw new StandError("POST /sync/recover", r.status, r.body);
    return r.body as RecoverReport;
  }

  async session() {
    const r = await this.sessionRaw();
    if (r.status !== 200) throw new StandError("GET /api/session", r.status, r.body);
    return r.body as SessionResponse;
  }

  /** `DELETE /api/session`: revokes the bearer token on the server. */
  async endSession(): Promise<void> {
    const r = await this.authed<unknown>("DELETE", "/api/session");
    if (r.status < 200 || r.status >= 300)
      throw new StandError("DELETE /api/session", r.status, r.body);
  }

  // ----- local writes and reads -----

  /** `ClientNode.localWrite`: a signed op for the signed-in person, queued and visible at once. */
  write(input: LocalWrite): Promise<Op> {
    return this.client.localWrite(input);
  }

  get(entity: string, entityId: string) {
    return this.client.get(entity, entityId);
  }

  /** Entity ids of one entity currently in the replica (server-confirmed view). */
  replicaIds(entity: string): string[] {
    return this.client.replica
      .states()
      .filter((s) => s.entity === entity)
      .map((s) => s.entity_id)
      .sort();
  }

  // ----- the sync loop -----

  /**
   * One sync round the way the app's loop does it: push the outbox with the client's epoch, pull
   * since `confirmed_seq` with the client's cursor. 409 `epoch_changed` on push, 409 on pull or an
   * unknown epoch in the bootstrap lead to: build the recover payload, `POST /sync/recover`,
   * bootstrap again (packages/sync/src/testkit.ts::syncOnce, over HTTPS).
   */
  async syncOnce(opts: SyncOptions = {}): Promise<SyncOutcome> {
    const out: SyncOutcome = {};
    const c = this.client;
    let epochChanged = false;
    if (!opts.skipPush) {
      const ops = c.pendingOps();
      if (ops.length > 0) {
        const r = await this.pushRaw(ops, c.epoch);
        if (r.status === 409 && codeOf(r.body) === "epoch_changed") {
          epochChanged = true;
        } else if (r.status !== 200) {
          throw new StandError("POST /sync/push", r.status, r.body);
        } else if (!opts.dropPushResponse) {
          out.push = r.body as PushResult;
          c.applyPushResponse(out.push);
        }
      }
    }
    if (opts.skipPull && !epochChanged) return out;
    if (c.epoch !== null && !epochChanged) {
      const r = await this.pullRaw(c.confirmed_seq, c.cursor);
      if (r.status === 200) {
        out.pull = r.body as PullResult;
        const applied = c.applyPull(out.pull);
        if (!applied.epochChanged) return out;
      } else if (r.status !== 409) {
        throw new StandError("GET /sync/pull", r.status, r.body);
      }
      // 409 cursor_unknown / epoch_changed: bootstrap (and recover when the epoch moved)
    }
    let boot = await this.bootstrap();
    if (c.applyBootstrap(boot).epochChanged) {
      const payload = c.detectEpochChange(boot.epoch, boot.epochs);
      if (payload) {
        out.recovered = await this.recover(payload);
        c.applyRecoverReport(out.recovered);
      }
      c.clearReplica();
      boot = await this.bootstrap();
      c.applyBootstrap(boot);
    }
    out.bootstrapped = true;
    return out;
  }

  // ----- blobs (§2.2) -----

  /** Chunked upload: `PUT /blobs/:sha/chunks/:i` then `POST /blobs/:sha/complete`; returns the sha. */
  async uploadBlob(bytes: Uint8Array, mime = "application/octet-stream"): Promise<string> {
    const sha = await sha256Hex(bytes);
    for (let index = 0, offset = 0; offset < bytes.length || index === 0; index++) {
      const chunk = Buffer.from(bytes.subarray(offset, offset + BLOB_CHUNK_BYTES));
      const r = await this.authed<unknown>(
        "PUT",
        `/blobs/${sha}/chunks/${index}`,
        chunk,
        "application/octet-stream",
      );
      if (r.status < 200 || r.status >= 300) {
        throw new StandError(`PUT /blobs/${sha}/chunks/${index}`, r.status, r.body);
      }
      offset += BLOB_CHUNK_BYTES;
    }
    const complete: BlobCompleteRequest = { size: bytes.length, mime };
    const r = await this.authed<unknown>("POST", `/blobs/${sha}/complete`, complete);
    if (r.status < 200 || r.status >= 300) {
      throw new StandError(`POST /blobs/${sha}/complete`, r.status, r.body);
    }
    return sha;
  }

  /** `GET /blobs/:sha` as this node: the status is the answer (200 readable, 404 not for you). */
  getBlob(sha: string) {
    return this.authed<unknown>("GET", `/blobs/${sha}`);
  }

  headBlob(sha: string) {
    return this.authed<unknown>("HEAD", `/blobs/${sha}`);
  }
}
