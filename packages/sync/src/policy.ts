// Entity policies and the injection points for the permission matrix (plan 4.1, 5.11).
// This module only defines the interfaces and a registry; the real matrix, payload schemas and
// numbering come from @lkup/schema through the adapter in `src/schema/` (kept out of the pure core).

import type { AcceptedOp, Op, Payload } from "./op.ts";
import type { EntityState } from "./state.ts";

export type EntityClass = "editable" | "append-only";

export type Role = "viewer" | "operator" | "technician" | "manager" | "admin";

/** Who is acting: the person signed in on the node and what they may see (plan 5.11). */
export interface ActorCtx {
  actor_id: string;
  /** The highest role among the person's memberships (org-wide decisions). */
  role: Role;
  site_ids: readonly string[];
  /**
   * Contracts §68.2: site id → the role of the person's membership there. Absent (an old
   * snapshot, the system actor) = every site has `role`.
   */
  site_roles?: Readonly<Record<string, Role>>;
  /**
   * Contracts §99.3: the one work order a confined actor (a contractor acting through a link,
   * signed by the server's signer node) may read and write; absent for everyone else.
   */
  confined_to?: string;
  /**
   * Contracts §107.2: the request whose «did it help?» answer a survey actor (an anonymous
   * requester through an emailed link, signed by the signer node) may append; it writes nothing
   * else and reads nothing. Absent for everyone else.
   */
  survey_of?: string;
  /**
   * Contracts §118.3: site id → the capabilities a custom role takes away there (catalog keys of
   * `ROLE_SWITCHES`). Derived from the person's memberships and the custom roles they name
   * (`siteSwitchesOf`); omitted when no site has a key, so an actor without custom roles is the
   * actor of before. The matrix only ever reads it to refuse.
   */
  site_switches?: Readonly<Record<string, readonly string[]>>;
}

/** Read access to current state, for predicates that look at a parent record. */
export type StateLookup = (entity: string, entityId: string) => EntityState | undefined;

/** Every record of one entity, for predicates that must scan (e.g. a person's memberships). */
export type StateScan = (entity: string) => Iterable<EntityState>;

export interface NumberingRule {
  /** Row in the `counters` table. */
  counter: string;
  /** Field that receives the formatted number. */
  field: string;
  /**
   * The number for a counter value. The create op and a scan of current state come along so a
   * rule can read the organization's format (contracts §44: the live `org` row through
   * `scan("org")`); it must never throw — a bad setting falls back to the default.
   */
  format: (value: number, op: Op, scan: StateScan) => string;
  /** When true for a create, no number is assigned (e.g. the payload already carries a code). */
  unless?: (op: Op) => boolean;
  /**
   * When true for a formatted value, the counter moves on to the next one: an imported asset
   * code `A-0042` must not be handed out again on the same site (a unique column).
   */
  taken?: (value: string, op: Op, scan: StateScan) => boolean;
}

export interface InvariantCtx {
  op: Op;
  current: EntityState | undefined;
  lookup: StateLookup;
  scan: StateScan;
  /**
   * The last op the pushing node logged on a record before this one — accepted or rejected, with
   * its result — as the authority remembers it (contracts §60.2: a status transition and the
   * status change it rides with). Undefined when the node logged nothing there that the
   * authority still holds (pruned by retention, or never). Given by the authority only.
   */
  priorOfNode?: (entity: string, entityId: string) => AcceptedOp | undefined;
}

/** Returns a rejection reason, or null when the op is fine. Checked on the authority only. */
export type Invariant = (ctx: InvariantCtx) => string | null;

/**
 * Client side (contracts §60.2): how a refused op of this entity rides with an earlier refused op
 * of the same person in Needs attention — one item, decided together.
 */
export interface AttentionPairing {
  /**
   * The op_id among `earlier` (this person's refused ops not retried, oldest first) that `op`
   * only made sense with, or null when it stands alone.
   */
  partner: (op: Op, earlier: readonly Op[]) => string | null;
  /**
   * The payload to re-send this op with after its partner was retried as `retried` (`before`:
   * the partner's record as the view held it just before the retry), or null to drop it.
   * Without it the op is re-sent unchanged.
   */
  retryPayload?: (op: Op, retried: Op, before: EntityState | undefined) => Payload | null;
}

export interface EntityPolicy {
  entity: string;
  kind: EntityClass;
  /** Needs attention: refused ops of this entity shown and decided with their partner. */
  attentionPairing?: AttentionPairing;
  /** Editable entities: fields that `create`/`update` may write. Undefined = any field. */
  lwwFields?: readonly string[];
  /**
   * Fields whose write must be causally after the current value: an update whose stamp is not
   * greater than the field's current `_clocks` entry is rejected (`stale_write: <field>`) instead of
   * being accepted and then losing LWW silently. Use for fields guarded by invariants (status).
   */
  strictFields?: readonly string[];
  /** Numbered entities get `assigned[field]` on the first accepted `create`. */
  numbering?: NumberingRule;
  /**
   * Payload validation against the entity's schema, run by the authority right after the shape
   * and `lwwFields` checks and before the write check. Returns the rejection reason or null.
   */
  validatePayload?: (op: Op) => string | null;
  invariants?: readonly Invariant[];
  /**
   * A refusal the client drops without asking (it never reaches Needs attention): a side effect
   * the person did not ask for, refused because it no longer applies (contracts §60.1: a refused
   * auto-start). Checked by the client when a receipt rejects one of its ops.
   */
  quietRefusal?: (op: Op, reason: string) => boolean;
}

export interface WriteCheckCtx {
  actor: ActorCtx;
  op: Op;
  current: EntityState | undefined;
  lookup: StateLookup;
  scan: StateScan;
}

/** Returns a rejection reason, or null when the actor may perform the op. */
export type WriteCheck = (ctx: WriteCheckCtx) => string | null;

export interface ReadPredicateCtx {
  actor: ActorCtx;
  state: EntityState;
  lookup: StateLookup;
  scan: StateScan;
}

/** True when the actor may see this record; applied per node on pull, bootstrap and ws. */
export type ReadPredicate = (ctx: ReadPredicateCtx) => boolean;

export class PolicyRegistry {
  private readonly byEntity = new Map<string, EntityPolicy>();
  readonly schema_v: number;

  constructor(policies: readonly EntityPolicy[], schemaV: number) {
    for (const p of policies) {
      if (this.byEntity.has(p.entity)) throw new Error(`duplicate policy for ${p.entity}`);
      this.byEntity.set(p.entity, p);
    }
    this.schema_v = schemaV;
  }

  get(entity: string): EntityPolicy | undefined {
    return this.byEntity.get(entity);
  }

  require(entity: string): EntityPolicy {
    const p = this.byEntity.get(entity);
    if (!p) throw new Error(`no policy for entity ${entity}`);
    return p;
  }

  entities(): string[] {
    return [...this.byEntity.keys()];
  }
}
