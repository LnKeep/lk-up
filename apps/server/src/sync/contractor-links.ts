// The server signer node and the contractor links (contracts §99). The signer is a node the server
// owns (`node.kind = signer`): its Ed25519 private key lives in the server-only `signer_key` table
// and never leaves the server. It signs the ops of a contractor — a person of kind `contractor`
// the server made for one link — and those ops go through the ordinary validation chain: the
// matrix, the invariants, the numbering and `onAccepted` (never `instanceOps`, which bypasses the
// matrix). Whom it may act for is decided here, in the authority's `nodeActor` hook:
//
//  - the signer node always answers (never "the default rule"): a person with a live link gets the
//    confined actor of §99.3 — an operator at the work order's site, confined to that work order —
//    anyone else (the system actor included) is refused `contractor_link_inactive`;
//  - a link is live while it is not revoked, before `expires_at`, and while its work order and its
//    person are live. A revoke takes effect on the next op.
//
// The token of a link is shown once to the manager who made it and never stored: the table keeps
// sha256 (hex) of it, like invites and password resets.

import { createHash, randomBytes } from "node:crypto";
import { type Actor, type SqliteDriver, ulid } from "@lkup/schema";
import {
  type ActorCtx,
  type Authority,
  type EditableState,
  type EntityState,
  exportPrivateKeyB64,
  generateKeyPair,
  importKeyPair,
  type KeyPair,
} from "@lkup/sync";
import { getNodeRow, insertNodeRow } from "./auth.ts";

/** The choices of «Expires in» (contracts §99.4), in days; the default is 7. */
export const CONTRACTOR_LINK_DAYS = [1, 3, 7, 14, 30] as const;
export const CONTRACTOR_LINK_DEFAULT_DAYS = 7;
/** At most this many live links on one work order (`too_many_links`). */
export const CONTRACTOR_LINKS_PER_WO = 5;
/** A free name of a contractor, trimmed (the vendor's name is the vendor's). */
export const CONTRACTOR_NAME_MAX = 120;
/** The node row's label (Settings → Devices shows it without actions). */
export const SIGNER_LABEL = "Contractor links";
/** The refusal of every op the signer signs for someone without a live link. */
export const CONTRACTOR_LINK_INACTIVE = "contractor_link_inactive";
const DAY_MS = 24 * 60 * 60 * 1000;

/** One row of the server-only `contractor_link` table (migration `00NN_contractor_links`). */
export interface ContractorLinkRow {
  id: string;
  token_hash: string;
  work_order_id: string;
  site_id: string;
  person_id: string;
  vendor_id: string | null;
  name: string;
  created_by: string;
  created_at: number;
  expires_at: number;
  revoked_by: string | null;
  revoked_at: number | null;
  last_used_at: number | null;
}

/** Why a link does not work: unknown token, revoked, past its end (or its work order gone). */
export type LinkState = "live" | "revoked" | "expired";

/** A new random token (32 bytes, base64url) and its hash. */
export function newLinkToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: linkTokenHash(token) };
}

/** sha256 (hex) of a token as it appears in the URL. */
export function linkTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Whether a string can be a token at all (base64url, 43 characters): anything else is unknown. */
export function isLinkToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** `expires_days` of the make-a-link request: one of the choices, default 7; null = invalid. */
export function expiresDaysOf(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return CONTRACTOR_LINK_DEFAULT_DAYS;
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && (CONTRACTOR_LINK_DAYS as readonly number[]).includes(n)
    ? n
    : null;
}

export function expiresAt(now: number, days: number): number {
  return now + days * DAY_MS;
}

// ----- the signer node -------------------------------------------------------------------------

/**
 * The signer node (contracts §99.1): the row of `signer_key` and its node, made at the first call
 * — a fresh Ed25519 pair, the node row (`kind: signer`, no person, label «Contractor links»)
 * and the private key, in one transaction. Later calls (start, restore) read them back.
 */
export async function ensureSigner(
  db: SqliteDriver,
  now: number,
): Promise<{ node_id: string; keys: KeyPair }> {
  const row = db.get<{ node_id: string; private_key: string }>(
    "SELECT node_id, private_key FROM signer_key ORDER BY created_at, node_id LIMIT 1",
  );
  const node = row ? getNodeRow(db, row.node_id) : undefined;
  if (row && node) {
    return { node_id: row.node_id, keys: await importKeyPair(node.public_key, row.private_key) };
  }
  const keys = await generateKeyPair();
  const nodeId = ulid(now);
  const privateKey = await exportPrivateKeyB64(keys.privateKey);
  db.transaction(() => {
    insertNodeRow(db, {
      id: nodeId,
      person_id: null,
      kind: "signer",
      public_key: keys.publicKeyB64,
      label: SIGNER_LABEL,
      created_at: now,
    });
    db.run(
      "INSERT INTO signer_key (node_id, private_key, created_at) VALUES ($node_id, $private_key, $created_at)",
      { node_id: nodeId, private_key: privateKey, created_at: now },
    );
  });
  return { node_id: nodeId, keys };
}

// ----- rows ------------------------------------------------------------------------------------

export function linkById(db: SqliteDriver, id: string): ContractorLinkRow | undefined {
  return db.get<ContractorLinkRow>("SELECT * FROM contractor_link WHERE id = $id", { id });
}

export function linkByTokenHash(db: SqliteDriver, hash: string): ContractorLinkRow | undefined {
  return db.get<ContractorLinkRow>("SELECT * FROM contractor_link WHERE token_hash = $hash", {
    hash,
  });
}

/** The links of a work order, newest first. */
export function linksOfWorkOrder(db: SqliteDriver, workOrderId: string): ContractorLinkRow[] {
  return db.all<ContractorLinkRow>(
    "SELECT * FROM contractor_link WHERE work_order_id = $wo ORDER BY created_at DESC, id DESC",
    { wo: workOrderId },
  );
}

function linkOfPerson(db: SqliteDriver, personId: string): ContractorLinkRow | undefined {
  return db.get<ContractorLinkRow>(
    "SELECT * FROM contractor_link WHERE person_id = $person ORDER BY created_at DESC LIMIT 1",
    { person: personId },
  );
}

export function insertLink(db: SqliteDriver, row: ContractorLinkRow): void {
  db.run(
    `INSERT INTO contractor_link (id, token_hash, work_order_id, site_id, person_id, vendor_id, name,
       created_by, created_at, expires_at, revoked_by, revoked_at, last_used_at)
     VALUES ($id, $token_hash, $work_order_id, $site_id, $person_id, $vendor_id, $name,
       $created_by, $created_at, $expires_at, $revoked_by, $revoked_at, $last_used_at)`,
    { ...row },
  );
}

/** Revokes a live link; false when it was revoked already (or is unknown). */
export function revokeLink(db: SqliteDriver, id: string, by: string, now: number): boolean {
  return (
    db.run(
      "UPDATE contractor_link SET revoked_at = $now, revoked_by = $by WHERE id = $id AND revoked_at IS NULL",
      { id, by, now },
    ).changes > 0
  );
}

export function touchLink(db: SqliteDriver, id: string, now: number): void {
  db.run("UPDATE contractor_link SET last_used_at = $now WHERE id = $id", { id, now });
}

// ----- the service -----------------------------------------------------------------------------

export interface ContractorLinksOptions {
  db: () => SqliteDriver;
  authority: () => Authority;
  now: () => number;
}

function live(state: EntityState | undefined): state is EditableState {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

export class ContractorLinks {
  private readonly opts: ContractorLinksOptions;
  /** The signer node's id once `ensureSigner` ran (start, restore). */
  signerId: string | null = null;

  constructor(opts: ContractorLinksOptions) {
    this.opts = opts;
  }

  isSigner(nodeId: string): boolean {
    return this.signerId !== null && nodeId === this.signerId;
  }

  /** The live work order of a link, or undefined. */
  workOrder(link: ContractorLinkRow): EditableState | undefined {
    const state = this.opts.authority().store.get("work_order", link.work_order_id);
    return live(state) ? state : undefined;
  }

  /** Whether the link works now: not revoked, not past its end, its work order and person live. */
  state(link: ContractorLinkRow): LinkState {
    if (link.revoked_at !== null) return "revoked";
    if (link.expires_at <= this.opts.now()) return "expired";
    const person = this.opts.authority().store.get("person", link.person_id);
    if (!this.workOrder(link) || !live(person)) return "expired";
    return "live";
  }

  /** The live links of a work order (for `too_many_links`). */
  liveOn(workOrderId: string): ContractorLinkRow[] {
    return linksOfWorkOrder(this.opts.db(), workOrderId).filter((l) => this.state(l) === "live");
  }

  /** The confined actor of a link (contracts §99.3): an operator at its site, on its work order. */
  actorOf(link: ContractorLinkRow): ActorCtx {
    return {
      actor_id: link.person_id,
      role: "operator",
      site_ids: [link.site_id],
      site_roles: { [link.site_id]: "operator" },
      confined_to: link.work_order_id,
    };
  }

  /** The same as the matrix's `Actor`. */
  matrixActorOf(link: ContractorLinkRow): Actor {
    return {
      person_id: link.person_id,
      role: "operator",
      site_ids: [link.site_id],
      site_roles: { [link.site_id]: "operator" },
      confined_to: link.work_order_id,
    };
  }

  /**
   * The authority's `nodeActor` for the signer (contracts §99.1): undefined for any other node;
   * for the signer the confined actor of the person's live link, else `contractor_link_inactive`
   * — never the default rule, so the signer can act for nobody else (the system actor neither).
   */
  actorFor(nodeId: string, personId: string): ActorCtx | string | undefined {
    if (!this.isSigner(nodeId)) return undefined;
    const link = linkOfPerson(this.opts.db(), personId);
    if (!link || this.state(link) !== "live") return CONTRACTOR_LINK_INACTIVE;
    return this.actorOf(link);
  }
}
