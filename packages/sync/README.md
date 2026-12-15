# @lkup/sync

Pure TypeScript sync core for LineKeeper Up (plan 5.2, 5.10, 5.11; ADR-002). No I/O, no framework:
Ed25519 and SHA-256 come from `globalThis.crypto.subtle` (Node 24, Bun, modern browsers). The one
workspace dependency, `@lkup/schema`, is used only by the adapter in `src/schema/`; the core files
(`hlc`, `merge`, `state`, `op`, `authority`, `client`, `canonical`, `crypto`) never import it. The
server (`apps/server`) wraps `Authority` with SQLite and HTTP; the apps wrap `ClientNode` with the
device database (`@lkup/db-client`).

```
src/ulid.ts        ULID with injectable time and randomness
src/hlc.ts         hybrid logical clock, sortable fixed-width encoding, drift guard
src/canonical.ts   canonical JSON (sorted keys), forbidden payload keys
src/op.ts          Op, AcceptedOp, Receipt, canonical forms, content hash
src/crypto.ts      key generation/import/export, signOp/verifyOp, signReceipt/verifyReceipt, sha256
src/policy.ts      EntityPolicy, PolicyRegistry, WriteCheck / ReadPredicate injection points
src/state.ts       EditableState (per-field LWW), AppendRow, ConflictNote
src/merge.ts       EntityStore: order-independent merge used by the authority and every replica
src/authority.ts   the server as a state machine: push, pull, bootstrap, snapshot, restore, recover
src/client.ts      a client node: replica, per-person outbox, Needs attention, epoch detection
src/schema/        the real policies from @lkup/schema: registry, write check, read predicate,
                   payload validation, numbering, FK and status-machine invariants, actor derivation
src/simulator/     N nodes + authority over a lossy network, driven by a seeded PRNG
src/testkit.ts     deterministic nodes, an in-process sync loop, a "stand" (org, sites, first admin)
```

## Identifiers and time

- Every id is a ULID (26 chars, Crockford base32, time-sortable). `ulid(timeMs, random)`.
- **HLC** = physical unix ms + counter + node id, encoded as
  `PPPPPPPPPPPPP-CCCC-NNNNNNNNNNNNNNNNNNNNNNNNNN` (13 decimal digits, 4 hex digits, 26-char node
  ULID; 45 chars). Plain string order equals `compareHlc` order, so SQLite can `ORDER BY hlc`.
  `send()` for a local event, `receive(remote)` when an op arrives (keeps the clock ahead of
  everything seen). A remote HLC more than **one hour ahead** of the local physical clock throws
  `HlcDriftError`; the authority rejects such ops with `hlc_drift`. The counter borrows a
  millisecond after 65 536 events in one ms.

## Operation

```ts
interface Op {
  op_id: string;      // ULID, chosen by the client
  hlc: string;        // 45-char HLC
  node_id: string;    // ULID of the device
  actor_id: string;   // person signed in on that device; must match the node registry
  entity: string;     // "work_order", "comment", ...
  entity_id: string;  // ULID of the record (for append/retract: the new row's id)
  kind: "create" | "update" | "append" | "retract" | "delete";
  payload: Record<string, unknown>;   // create/update: fields; delete: optional deleted_at/by;
                                      // append: row fields; retract: { retracts: <row id>, reason? }
  schema_v: number;
  sig: string;        // base64 Ed25519 over canonicalizeOp(op), by the node key
}
```

Payload keys starting with `_` are op metadata, never entity fields, with one exception: `_extra`
is a real column of every synced table (forward-compatible fields) and is validated and stored like
any other field (`isMetaKey`). The client adds `_base: { "<field>": "<op_id of the value it saw>" |
null }` to every `update`, so a concurrent edit (the writer did not see the current value) can be
told from a sequential one when a field is overwritten; that is what produces a `conflict_note`
(24 h window; never for `created_at`/`updated_at`). Without `_base` only a write that loses LWW is
noted.

**Payload conventions** (docs/PHASE1_CONTRACTS.md §1):

- A payload never carries `id`: the row id is `op.entity_id`. Before Zod the adapter builds
  `{ id: op.entity_id, ...payload }` for `create`/`append`/`retract`; `update` payloads are
  patches (validated with the entity's Update schema); `delete` is `{ deleted_at }`.
- `ClientNode.localWrite` completes what the schema requires from the node clock when the caller
  leaves it out: `created_at`/`updated_at` on `create`, `updated_at` on `update`, `by` (the
  actor) and `at` on `append`/`retract`, `deleted_at` on `delete` (`fillOpPayload`). A `retract`
  whose target row is in the view copies that row's fields (a retract row is a full copy naming
  `retracts`), the caller's keys winning.
- A rejected payload gets the `parsePayload` reason, e.g.
  `invalid update payload for work_order at priority: Invalid option: ...`.

`canonicalizeOp(op)` = canonical JSON (keys sorted at every level, `undefined` dropped) of the nine
fields above, never `sig` or server fields. `content_hash = sha256(canonicalizeOp(op))` in hex. The
node signature proves the **author**, not acceptance. Payload keys `__proto__`, `constructor`,
`prototype` are rejected (`payload_key_forbidden`).

After acceptance the server stores the op with `epoch_id`, `server_seq`, `content_hash`, `result`
(the `ops` table of `@lkup/schema`; unique `(epoch_id, server_seq)`). Rejected-but-authentic ops
are logged too, with `result.status = "rejected"` and a sequence number, so the log is complete and
holes are meaningful.

```ts
interface OpResult {
  status: "accepted" | "rejected";
  reason?: string;
  assigned?: Record<string, unknown>; // e.g. { number: "WO-42", _counter: { name: "work_order_number", value: 42 } }
}
```

`assigned` keys not starting with `_` are merged into the entity as fields stamped with the op's own
clock (so every replica applying the accepted op gets the same number); `_`-keys are bookkeeping
(counters restored on recovery).

## Receipt

```ts
interface Receipt {
  op_id: string;
  epoch_id: string;
  server_seq: number;
  content_hash: string;
  result: OpResult;
  sig: string; // base64 Ed25519 by the INSTANCE key over canonicalizeReceipt(receipt)
}
```

Receipts come back in the push response, with every op in a pull, and for the node's own ops in a
bootstrap. Clients keep them next to the ops; they are the evidence used by `recover`.

## Merge rules (`EntityStore`)

- **Editable** entities: per-field LWW. A field is taken when the incoming `(hlc, op_id)` stamp is
  greater than the stamp recorded in `_clocks[field]`. `create` and `update` are the same operation
  for the merge (a create arriving after an update does not reset fields). `delete` is LWW on
  `deleted_at` / `deleted_by`. Applying an op twice is a no-op. When two writers touch one field
  within 24 h, a `conflict_note` is recorded for the loser.
- **Append-only** entities: immutable rows keyed by `entity_id`; `retract` adds a row whose payload
  has `retracts: <row id>` and marks the target `retracted_by`. Works in either arrival order.
- Property-tested: any permutation with duplicates of a random op set yields the same state.

## Policies and permissions

`EntityPolicy { entity, kind: "editable" | "append-only", lwwFields?, strictFields?, numbering?,
validatePayload?, invariants? }`. `strictFields` (e.g. `status`) must be written causally after the
current value: an older stamp is rejected with `stale_write: <field>` instead of being accepted and
silently losing LWW. `WriteCheck` and `ReadPredicate` are injected; their contexts carry
`ActorCtx { actor_id, role, site_ids }`, `lookup(entity, id)` and `scan(entity)` over current state.

The real matrix is `src/schema/` (`import { schemaRegistry, schemaWriteCheck, schemaReadPredicate }
from "@lkup/sync"`, or the `schemaPolicies` namespace):

- `schemaRegistry()`: one policy per `SYNCED_ENTITIES` of `@lkup/schema`; class and `lwwFields` from
  `TABLES` (plus `created_at`, which a create carries and the Update schema keeps immutable);
  `validatePayload` = `parsePayload` after the conventions above; `schema_v` = `SCHEMA_VERSION`;
  `work_order` has `strictFields: ["status"]`, numbering from `COUNTERS.work_order` in the
  org's `settings.wo_number_format` (`WO-{n}` by default) and the status machine
  (`transitionError` over `WO_TRANSITIONS`, a create must be `open`); `asset` is numbered from
  `COUNTERS.asset` in `settings.asset_code_format` (`A-{n:4}` by default) unless the payload
  brings a `code` (`NumberingRule.unless`); `request` (contracts §22) has
  `strictFields: ["status"]`, numbering from `COUNTERS.request` in
  `settings.request_number_format` (`REQ-{n}` by default), a create must be `new`
  (`create_status_must_be_new`), the
  status machine `requestTransitionError` over `REQUEST_TRANSITIONS` (the decision's field in the
  same payload), and a merge only into another live request of the same site that is `new` or
  `accepted` (`merge_into_self`, `merge_target_missing`, `merge_target_closed`,
  `merge_target_other_site`). `pm_schedule` (contracts §24) is a plain editable entity (the
  server's generator writes `next_due_at` and `last_work_order_id` through instance-signed ops);
  a `checklist_result` answer must name an item of its work order's `checklist_snapshot`
  (`checklist_item_unknown`); a `downtime_event` (contracts §29) never ends before it starts,
  after the op on the record as it will be (`downtime_end_before_start`); a `part`'s `max_qty` is never
  below its `min_qty` when both are set, on the record as it will be (`part_max_below_min`, contracts
  §72.1). A `document` op that names
  `access_class: restricted`, moves a document to or from it, or touches a restricted one is the
  instance's alone (`SYSTEM_ACTOR_ID`; every node gets `restricted_server_only`), a restricted
  document takes no `document_link` (`restricted_no_links`, the instance included; contracts §50),
  and a `document_link` carries its document's site (`document_link_site_mismatch`) (contracts §27). A `component_instance`
  (contracts §37) keeps one serial per site among live rows (`duplicate_serial`, trimmed; a deleted
  component frees its serial), is `installed` only in a live asset of `kind: position` on its own
  site that holds no other installed instance (`position_invalid`, `position_occupied`), and has no
  position while `spare` or `removed` (`position_invalid`). Every entity gets the foreign-key invariant: each FK column of the
  Drizzle table (`foreignKeysOf`) that is present and non-null must name a record in state, else
  `fk_missing: <column>` (the SQLite projection runs with `foreign_keys=ON`).
- `schemaWriteCheck`: `canWrite` with the matrix's row semantics — create/append: the payload row
  with `id`; update: the current row plus the patch; delete: the current row; retract: the row
  being corrected plus the correcting row. `not_found` / `retract_target_not_found` when the
  record is missing; otherwise the deny reason is the matrix's own.
- `schemaReadPredicate`: `canRead` with `ReadContext.parent` = `lookup` and `personSites` =
  the person's non-deleted `membership` rows (`scan`).
- `actorFromMemberships(personId, scan)` derives `ActorCtx` (highest role, all sites);
  `membershipActorHook` is an `onAccepted` hook that calls `setActor` after every accepted
  `membership` op — the server installs it, tests get it through `testkit.authorityOptions`.

## Authority

Validation order on push (plan 5.2): node known and not revoked, `op.node_id` matches the caller,
duplicate `op_id` → original receipt (different content under a known id → `op_id_reused`),
signature, `actor_id` matches the node's person, HLC well-formed and within drift, `schema_v`,
entity/kind/payload shape and `lwwFields`, the payload schema (`validatePayload`), write
permission, generic invariants (`already_exists`, `not_found`, `retract_target_not_found`,
`already_retracted`, `stale_write`), entity invariants (foreign keys, status machine), numbering
on the first accepted `create` of a numbered entity (dense per counter, skipped when the rule's
`unless` holds). `AuthorityHooks.onAccepted(op, authority)` runs after the commit (not while
recovering).
Everything from the signature check on is logged with a receipt; identity failures are not logged.

Commit = log entry + state change in one transaction (one SQLite transaction with
`synchronous=FULL` in the server), then the receipt is signed and returned. If the server dies
between commit and response the client retries: the duplicate `op_id` returns the original receipt.

Retention (plan 5.2, contracts §11): the server prunes `ops` rows older than the retention
window and keeps the state it had at that moment as a *log floor*. At start it calls
`loadFloor({ seq, states, counters })` before `loadLog(tail)`: `seq_high` and `floor_seq` become
`seq`, every record enters with `firstSeq = 0` ("older than everything"), the counters continue,
and the tail must be dense from `seq + 1`. A live prune calls `pruneLog(seq)`, which drops the
same entries from memory. `pull(since < floor_seq)` throws `AuthorityError("log_pruned")` — the
client bootstraps (the same branch as `cursor_unknown`). What is pruned is no longer idempotent:
an op confirmed more than the retention ago and pushed again is applied again; clients prune the
same window and a device offline longer than the offline limit re-bootstraps, so this does not
happen in normal operation. Property-tested: `loadFloor(snapshot at k) + loadLog(tail after k)`
gives the same state, counters, pull and bootstrap responses as a full replay.

Read filtering: `pull`, `bootstrap` (and the ws feed) apply the node's `ReadPredicate` on the
server; ops on invisible records are not sent. Visibility diffs are computed against the visible
set at the **cursor the client echoes**, not against the last response generated — a lost response
is simply recomputed on retry. A record that stopped being visible → `forget`; one that became
visible with history before `since` → `resend` (full state); one whose whole history is in range →
ordinary ops.

Recovery (plan 5.2, layer 2): `restoreFrom(snapshot)` creates a new epoch
`{ id, restored_from_epoch, restored_seq }`; `recover(payload)` verifies receipts with the instance
key, replays accepted ops with `server_seq > restored_seq` in `(epoch, server_seq)` order with the
results recorded in their receipts (numbers unchanged), re-validates unsent / unverifiable /
previously rejected ops in HLC order through the normal push path with side effects suppressed, and
reports restored, revalidated, already_present, rejected, `known_gaps` (holes in the old sequence
across everything recovered so far) and `missing_blobs`.

## Client

`replica` holds only what the server sent; the person's `Outbox` holds pending ops and confirmed
ops with receipts; `view()` = replica + pending ops. **An op leaves the outbox only when a pull or
bootstrap shows its receipt**, never on the push response. Rejected ops move to `needsAttention`
(`retry(op_id, fix)` creates a new op; `discard`). `signOut("keep")` seals the outbox; `signIn` by
another person wipes the replica and sees nothing of it. `detectEpochChange(epoch, epochs)` builds
the recover payload from held receipts past the restore point; after `recover` the client
bootstraps again.

## HTTP message shapes (for `apps/server`, phase 1)

All bodies are JSON; every response carries `X-Server-Time: <unix ms>`. The node is identified by
its session (the `node_id` below must equal the session's node). Error codes map
`AuthorityError.code` → HTTP: `node_unknown`/`node_revoked` → 401/403, `actor_unknown` → 403,
`cursor_unknown`, `epoch_changed` and `log_pruned` → 409 `{ "code": ... }` (client bootstraps; an
unknown epoch in the bootstrap response starts recovery). `log_pruned` answers a pull whose
`since` is below the retention floor (`/api/health` reports it as `log_floor_seq`).

### `POST /sync/push`

```jsonc
// request
{ "epoch": "<epoch ULID the client is in>", "ops": [ Op, ... ] }   // the whole outbox, HLC order
// 409 { "code": "epoch_changed" } when the server was restored since: nothing committed, recover first
// response 200
{
  "accepted": ["<op_id>", ...],
  "rejected": [{ "op_id": "<op_id>", "reason": "status_transition: open -> closed" }, ...],
  "epoch": "<epoch ULID>",
  "seq_high": 1234,
  "receipts": [ Receipt, ... ]                          // one per logged op, duplicates included
}
```

### `GET /sync/pull?since=<confirmed_seq>&cursor=<cursor>`

```jsonc
{
  "epoch": "<epoch ULID>",
  "epochs": [{ "id": "...", "restored_from_epoch": null | "...", "restored_seq": null | 42 }, ...],
  "seq_high": 1240,
  "base_cursor": 17,                                    // the cursor from the query
  "cursor": 18,                                         // send this next time
  "ops": [ AcceptedOp, ... ],                           // accepted, visible, seq > since, server order
  "receipts": [ Receipt, ... ],                         // for every op above + the node's own ops in range
  "forget": [{ "entity": "work_order", "entity_id": "..." }, ...],
  "resend": [ EntityState, ... ]                        // full states that became visible
}
```

The client applies a pull only if `base_cursor` equals the cursor it holds; otherwise it discards
the response and retries. `epoch` different from the client's → do not apply; run recovery.

### `GET /sync/bootstrap`

```jsonc
{ "epoch": "...", "epochs": [...], "seq_high": 1240, "cursor": 19,
  "states": [ EntityState, ... ],                      // filtered by the node's read predicate
  "receipts": [ Receipt, ... ] }                        // the node's own ops in the current epoch
```

`EntityState` is either
`{ "cls": "editable", "entity", "entity_id", "fields": {...}, "_clocks": { "<field>": { "hlc", "op_id" } } }`
or `{ "cls": "row", "entity", "entity_id", "op_id", "hlc", "actor_id", "fields": {...}, "retracted_by": null | "<row id>" }`.

### `POST /sync/recover`

```jsonc
// request
{ "node_id": "...", "held": [{ "op": Op, "receipt": Receipt }, ...], "outbox": [ Op, ... ] }
// response 200
{ "restored": 12, "revalidated": { "accepted": 3, "rejected": 1 }, "already_present": 40,
  "rejected": [{ "op_id": "...", "reason": "..." }],
  "known_gaps": { "count": 2, "ranges": [{ "epoch_id": "...", "from_seq": 51, "to_seq": 52 }] },
  "missing_blobs": ["<sha256>", ...],
  "receipts": [ Receipt, ... ], "epoch": "...", "seq_high": 57 }
```

Idempotent: sending the same payload twice restores nothing new. After a successful recover the
client calls `/sync/bootstrap`.

### `WS /sync/ws`

Server → client frames: `{ "type": "seq", "epoch": "...", "seq_high": 1241 }` whenever the log
grows or visibility changes for that node (a hint to pull; the pull is the source of truth), and
`{ "type": "epoch", "epoch": "..." }` after a restore. Client → server: `{ "type": "hello",
"since": <confirmed_seq>, "cursor": <cursor> }`. Payloads are never pushed over the socket in
phase 1; SSE is the fallback with the same frames.

## Tests

`bun run test` (vitest on Node) runs property tests (fast-check) for HLC, canonical hash,
signatures, merge order-independence and numbering; the adapter tests (`src/schema/schema.test.ts`:
every synced entity and op kind, foreign keys, numbering, visibility through memberships, the
status machine, convergence over real entities and agreement with `canWrite`); the 3-node
simulation property with role-appropriate writes; and the phase-1 scenarios 1-3 and 5-8 of plan 6.
`src/testkit.ts` builds deterministic worlds: `createStand` seeds an org, two sites and the first
admin through ordinary ops, `enrol` / `createClient` add a person with memberships, so every
foreign key a test relies on is in state. Operators cannot create work orders (they get requests
in phase 2), so the scenarios use work orders assigned to them by a manager; "permission revoked"
is a membership op by the admin.
