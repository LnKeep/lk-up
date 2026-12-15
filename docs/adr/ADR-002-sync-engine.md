# ADR-002: Sync engine — own operation log vs ready-made engines

- **Status:** Accepted — 2026-09-25, on the phase-1 stand results below
- **Date:** 2026-09-24 (proposed), 2026-09-25 (accepted)
- **Plan sections:** 5.1 (sync-engine paragraph), 5.2, 5.11, 3.6 (third review), 6 row "1 Sync prototype"

## Context

The product is a CMMS that runs as **one binary with an embedded SQLite database on a plant PC
(Windows first)**, with phones and browsers that work offline and sync later. The plan (5.2, 5.11)
fixes several requirements that are unusual for off-the-shelf sync engines:

1. **SQLite on the client** — web via wa-sqlite/OPFS, native via `@capacitor-community/sqlite`;
   one replica format on both.
2. **Per-node read filtering on the server** — `pull`, `/sync/ws` and `/sync/bootstrap` apply the
   permission matrix per node; when a record stops being visible the node receives `forget`,
   when it becomes visible the server re-sends its current state.
3. **Epoch-based recovery with signed server receipts** — every accepted op gets a receipt signed
   by the instance key over `(op_id, epoch_id, server_seq, content_hash, result)`; after a restore
   without journal the clients send back everything they hold from the previous epoch and the
   server replays accepted ops **in the original `(epoch, server_seq)` order**, with the original
   numbers, then re-validates unsent ops and reports known gaps.
4. **Single-binary SQLite server on Windows** — no Postgres, no Docker, no second process.
5. Small dependency footprint, a licence compatible with a product that is private now and may
   become AGPL (plan 8.2), and a maintenance status that does not put the core of the product at
   the mercy of one company or one committer.

The plan's preliminary choice is an own engine. This ADR records the spike that checked that choice
against Replicache, Zero (its successor), PowerSync, ElectricSQL and Triplit.

## What was checked (all on 2026-09-24)

| Engine | Sources checked |
|---|---|
| Replicache | replicache.dev (maintenance notice), github.com/rocicorp/mono (LICENSE, README), registry.npmjs.org/replicache |
| Zero | zero.rocicorp.dev/llms.txt, zero.rocicorp.dev/docs/connecting-to-postgres, registry.npmjs.org/@rocicorp/zero |
| PowerSync | docs.powersync.com (self-hosting/installation, architecture-overview), github.com/powersync-ja/powersync-service (LICENSE), registry.npmjs.org/@powersync/web |
| ElectricSQL | electric.ax/docs/intro, github.com/electric-sql/electric (LICENSE, README), registry.npmjs.org/@electric-sql/client |
| Triplit | github.com/aspen-cloud/triplit (README, commits/main), supabase.com/blog/triplit-joins-supabase, registry.npmjs.org/@triplit/client and @triplit/server |

Findings, with the wording that matters:

- **Replicache.** Homepage: "After five years, thousands of developers, and millions of end users,
  Replicache is now in maintenance mode" — "will continue to support Replicache, but won't add new
  features", users are pointed to Zero. Monorepo README: "Replicache is no longer under
  development". Code is Apache-2.0 in the monorepo; the npm package `replicache@15.3.0`
  (published 2025-07-02) still carries `license: https://roci.dev/terms.html`. Client storage is
  IndexedDB ("persistently in the browser"), not SQLite. Backend-agnostic push/pull; the server
  side (diffing per client "cookie", permission filtering, recovery) is ours to write anyway.
- **Zero** (`@rocicorp/zero@1.9.0`, 2026-08-14, Apache-2.0, 49 dependencies, 8.6 MB unpacked).
  "Today only Postgres is supported" (v15+, `wal_level = logical`); `zero-cache` keeps its own
  SQLite replica of Postgres and the client stores in IndexedDB. Mutations go to the developer's
  `ZERO_MUTATE_URL` against Postgres. Incompatible with a single SQLite binary.
- **PowerSync.** Client SDKs Apache-2.0 (`@powersync/web@2.4.1`, 2026-09-23, 10 MB unpacked);
  the service is **FSL-1.1-ALv2** (Functional Source License; source-available, converts to
  Apache-2.0 two years after each release; forbids "Competing Use"). Self-hosting: "runs via
  Docker" (`journeyapps/powersync-service`), plus **bucket storage in Postgres or MongoDB**, plus a
  source database — "Postgres, MongoDB, Azure DocumentDB, MySQL, SQL Server or Convex". SQLite is
  not a supported source. Client side is exactly what we want (SQLite, sync rules = bucket-based
  read filtering, writes through our own API), but the server side needs three processes and a
  second database engine.
- **ElectricSQL.** Apache-2.0, Elixir sync service, 1.0 released 2025-03-17,
  `@electric-sql/client@1.5.28` (2026-09-09). "A read-path sync engine for Postgres"; requires
  Postgres with logical replication; writes are "patterns for writing data back through your
  API". Client consumes HTTP "shapes" into PGlite / TanStack DB, no SQLite replica. Postgres +
  Elixir release = incompatible with the single binary.
- **Triplit.** `@triplit/client@1.0.50` is AGPL-3.0-only, `@triplit/server@1.1.8` has no licence
  field on npm; both last published 2025-07-31. Last commits on `main`: 2025-09-11, all by one
  author (`wernst`); the previous batch 2025-07-31. Supabase announced the acquisition on
  2025-10-08: the co-founder joins Supabase to "expand third-party integrations", "the focus isn't
  to directly integrate Triplit into their platform", and he "will spend time further open-sourcing
  the Triplit codebase, documenting the patterns they used, and sharing lessons learned". Feature
  fit is the best of the five (pluggable SQLite storage on client and server, "authorization
  that's enforced on the server for both read and writes", own Node server that could be embedded),
  but the project has had no release for 14 months and no commits for 12, and its bus factor is 1.
- **Own engine.** Plan 5.2 estimates 2–3 thousand lines: HLC, signed ops, per-field LWW,
  append-only rows with `retracts`, an authority with receipts, read filtering with
  `forget`/re-send, epochs and `recover`. The risk is correctness, which the plan already answers
  with property tests and N-node simulations before the first screen (5.9, 12); this ADR's track
  delivers that baseline in `packages/sync`.

## Comparison

Legend: ✔ meets, ◐ partly / with work, ✘ does not meet.

| Criterion (plan) | Replicache | Zero | PowerSync | ElectricSQL | Triplit | Own engine |
|---|---|---|---|---|---|---|
| SQLite on the client (web OPFS + native) | ✘ IndexedDB | ✘ IndexedDB | ✔ | ✘ PGlite/TanStack | ✔ pluggable | ✔ (via `@lkup/db-client`) |
| Server-side per-node read filter with `forget`/re-send | ◐ ours to write in `pull` | ◐ permissions in query endpoints; no `forget` | ◐ sync rules = buckets; visibility change = bucket change, no receipts | ◐ shapes with `where`; read path only | ◐ server-enforced auth; no `forget` protocol | ✔ by design |
| Epoch recovery, signed receipts, replay in original server order | ✘ | ✘ | ✘ | ✘ | ✘ | ✔ by design |
| Single-binary SQLite server on Windows, no Postgres | ✔ backend-agnostic | ✘ Postgres 15+ | ✘ Docker + Postgres/Mongo + source DB | ✘ Postgres + Elixir | ◐ Node server, SQLite storage; embedding untested | ✔ |
| Dependency size | 198 KB, 4 deps | 8.6 MB, 49 deps | 10 MB client + service image | 2.4 MB client + service | 0.8 MB client + 19 server deps | 0 runtime deps (ULID + WebCrypto) |
| Licence vs private-now / maybe-AGPL | Apache-2.0 repo, npm still points to terms page | Apache-2.0 | Client Apache-2.0, **service FSL-1.1** (source-available) | Apache-2.0 | **AGPL-3.0** — forces the phase-3 licence decision now | our own |
| Maintenance / bus factor | **EOL** ("no longer under development") | active, one company | active, one company | active, one company | **dormant 12 months, 1 committer**, founder left for Supabase | ours; risk = our own time |
| Fit for the recovery layers (5.2) | client must be reset via cookie; no receipts | no | no | no | no | ✔ |

Nothing on the market implements requirements 2–3; they are product-specific. The only engines that
put SQLite on the client (PowerSync, Triplit) fail the server requirement (PowerSync: Postgres or
MongoDB and Docker; Triplit: dormant, AGPL, bus factor 1). The backend-agnostic option (Replicache)
is end-of-life and stores in IndexedDB.

## Decision

**Build our own engine** (`packages/sync`, pure TypeScript, no I/O), as the plan proposed:

- an operation log (`ops`) committed in the same SQLite transaction as the data, with
  `(epoch_id, server_seq)` and a signed receipt per op;
- HLC with a fixed-width sortable encoding and a one-hour drift guard;
- per-field LWW for editable entities and immutable rows with `retracts` for append-only ones;
- an authority state machine with signature, node, actor, schema, write-permission and invariant
  checks, dense numbering, read filtering with `forget`/re-send, epochs and `recover`;
- a client node with replica, per-actor outbox, `confirmed_seq` via pull, Needs attention;
- an N-node network simulator and property tests as the gate for every change in this package.

The spike confirms the plan's preliminary choice; it does not contradict it.

What we consciously borrow from the ready-made engines: PowerSync's shape of "sync rules =
server-side buckets" for the read predicate, Replicache's rule that the client's local state is
always a function of the server log plus pending local mutations, and Zero's rule that permission
is enforced server-side per request, never trusted from the client.

## Consequences

- We own the correctness proof: property tests (fast-check) and simulations are the gate, per
  CLAUDE.md ("a change there without a test is not done"). Phase 1 ends with the ten scenarios on two
  real phones, not with the unit tests.
- Server endpoints (`/sync/push`, `/sync/pull`, `/sync/bootstrap`, `/sync/recover`, `/sync/ws`)
  are implemented in `apps/server` on top of the pure core; the message shapes are fixed in
  `packages/sync/README.md`.
- The client persistence layer (`@lkup/db-client`) stores the replica and the per-person outbox;
  the core does not touch I/O, so the same code runs in the server, in the browser and in Capacitor.
- No third-party sync licence enters the product; the licence decision stays in phase 3 (8.2).
- Cost: 2–3 thousand lines to maintain ourselves; no vendor to blame, no vendor to wait for.
- Re-evaluation trigger: see below.

## What would change our mind

- A maintained, permissively licensed engine that **runs its server inside a single Node/Bun
  process against SQLite** and exposes per-client read filtering with a "record no longer visible"
  signal — today none of the five does.
- PowerSync offering SQLite as a source database and an embeddable (non-Docker, no Mongo/Postgres)
  service under Apache-2.0, or FSL becoming acceptable for our distribution model.
- Triplit resuming development under Supabase with more than one committer and a licence decision
  on our side that makes AGPL a non-issue.
- Our own engine failing the phase-1 gate (simulations do not converge, or the recovery scenarios
  5 and 8 cannot be made deterministic) after a fair attempt — then the fallback is Triplit
  embedded, accepting AGPL, not PowerSync/Electric/Zero, because Postgres is a hard no in v1 (5.4).
- The product dropping the "one exe on a Windows PC" requirement (for example a cloud-only pivot):
  then Postgres-based engines (PowerSync, Zero) re-enter the comparison.

## Outcome — phase 1 (2026-09-25)

The engine was built and put through the phase-1 gate before this record was accepted:

- **`packages/sync`** — pure TypeScript, no runtime dependencies (ULID + WebCrypto): HLC with the
  one-hour drift guard, canonical JSON + SHA-256, Ed25519 ops and receipts, per-field LWW with
  `_base` and `strictFields`, append/retract rows, the authority with signature / node / actor /
  schema / write-matrix / invariant checks, dense numbering, read filtering with `forget` /
  re-send against the cursor the client echoes, epochs, `recover` in the original
  `(epoch, server_seq)` order with known-gap reporting, the client node with replica, per-person
  sealed outboxes and Needs attention, and a three-node network simulator (loss, duplicates,
  reordering, partitions). Policies come from `@lkup/schema` through one adapter, so the matrix
  the server enforces is the one the UI shows.
- **Server** (`apps/server/src/sync/`): memory is a function of the `ops` table — one SQLite
  transaction per commit (log row + projection + counters, a failed write exits the process),
  replay at start, receipts re-signed deterministically; pairing by invite, bearer sessions,
  `/sync/push|pull|bootstrap|recover`, WebSocket and SSE hints, chunked blobs, admin snapshot and
  in-process restore with journal replay, journal export with a visible lag.
- **Client** (`@lkup/db-client` + `apps/web/src/sync/`): the same node persisted on wa-sqlite/OPFS
  (browser) and `@capacitor-community/sqlite` (phones) with one transaction per mutation, the sync
  loop (push → pull → recover/bootstrap; WS → SSE → timer), sign-in/out with the sealed queue.
- **Evidence**: 549 unit tests (fast-check properties: 3-node simulation × 25 runs converges, LWW
  under 300 permutations, HLC, numbering, receipts, recovery order and gaps), Playwright 31/31 —
  plan §6 scenarios **1–9 end-to-end over HTTPS against the real server** (1–8 with emulated
  nodes, 9 and the UI parts of 2/3 in the browser through `/sign-in`, `/sync` and OPFS), the
  "operator gets nothing of someone else's on any endpoint" test, CI green on Ubuntu, release
  0.2.0 (tag `v0.2.0`) on Play internal and TestFlight. Scenario 10 (two real phones over HTTPS:
  API, chunked upload, PDF, WebSocket or SSE) is the owner's check of the *transport trust*
  (plan 5.3), not of the engine; its result is recorded in `docs/STATUS.md`.
- **What the gate changed in the design**: `push` before the first bootstrap omits the epoch;
  pull cursors live in server memory (a restart answers `cursor_unknown` → bootstrap, by design);
  `restore` renames the live database aside instead of copying over the same inode (Linux lock);
  retention (plan 5.2, 180 days) needs a log floor — `Authority.loadFloor` + `log_pruned` —
  which the phase-1 tails add (contracts part II §11).

No fallback was needed: the simulations converge and scenarios 5 and 8 (restore without journal,
mixed recovery) are deterministic on the stand. The re-evaluation triggers above stay as written.
