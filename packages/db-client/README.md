# @lkup/db-client

The client database of the LineKeeper Up apps (plan 5.10, 5.11; phase 1 contracts §3): everything a
`ClientNode` from `@lkup/sync` keeps in memory, written through to SQLite after every mutation and
loaded back at start, so a phone or a browser profile resumes exactly where it was — pending ops,
sealed queues of other people, Needs attention, the replica and the sync position.

```
src/types.ts            ClientDb contract, row types, ClientDbWrite, AsyncSqlite, OutboxCipher
src/schema.ts           the six tables, versioned in meta.schema_version (SCHEMA_VERSION = 2)
src/sql-db.ts           ClientDb over any AsyncSqlite backend (JSON columns, one transaction per write, cipher)
src/cipher.ts           aesGcmOutboxCipher: the enc:v1 envelope over WebCrypto, key helpers (tails §12)
src/memory-db.ts        the explicit non-persistent fallback (plain Maps; ignores the cipher)
src/persistent-node.ts  PersistentClientNode = ClientNode + write-through + load() + wipe() + prune()
src/open.ts             openClientDb(): picks the backend for the platform
src/backends/web/       wa-sqlite + OPFSCoopSyncVFS in a dedicated Worker, postMessage protocol
src/backends/capacitor.ts  @capacitor-community/sqlite (iOS, Android)
src/node.ts             better-sqlite3 through @lkup/schema's driver — entry `@lkup/db-client/node`
```

## Backends

| Platform | Backend | `backend` | Persistent | Chosen when |
|---|---|---|---|---|
| Browser | [wa-sqlite](https://github.com/rhashimoto/wa-sqlite) 1.1 (synchronous build) on `OPFSCoopSyncVFS`, in a module `Worker` | `opfs` | yes | `Worker` and `navigator.storage.getDirectory` exist and a sync access handle can be created |
| Capacitor (iOS, Android) | `@capacitor-community/sqlite` | `capacitor` | yes | `Capacitor.isNativePlatform()` |
| Node (tests, tools, e2e stand) | `better-sqlite3` via `@lkup/schema/drivers/better-sqlite3` | `node` | yes (`:memory:` no) | `openNodeClientDb(path)` from `@lkup/db-client/node` |
| Anything else | plain Maps | `memory` | **no** | OPFS unavailable (Safari private mode, old WebViews, jsdom) or the worker failed to open |

`openClientDb({ name?, platform?, onFallback?, cipher? })` returns the `ClientDb`; `db.persistent` and
`db.backend` are what the UI shows on `/sync` ("Local replica: Persistent / Not persistent") and on
`/sign-in` (a warning that nothing survives the tab). `MemoryClientDb.fallbackReason` says why
(`no_opfs`, or the worker's error). `cipher` is the outbox cipher of the section below; the memory
fallback ignores it.

Why `OPFSCoopSyncVFS`: it is synchronous (no Asyncify, ~600 kB wasm), needs **no cross-origin
isolation** (no SharedArrayBuffer, so the plant server can serve the app as-is and the same bundle
runs inside Capacitor), allows several connections (one per tab, coordinated with Web Locks and a
BroadcastChannel) and stores plain files in OPFS (`lkup-client`, `-journal`, `-wal`, plus a
`.ahp-*` pool directory for temporary files). Its price is a dedicated Worker, which is
`src/backends/web/worker.ts`; the main thread talks to it with a small request/response protocol
(`open`, `exec`, `run`, `all`, `batch`, `close`). `AccessHandlePoolVFS` would be marginally faster
but allows a single connection, so a second tab could not open the database at all.

wa-sqlite is installed from the GitHub tag (`github:rhashimoto/wa-sqlite#v1.1.2`): the npm package
is stuck at 1.0.0 (January 2024) and predates the cooperative OPFS VFS.

## Tables

All values are TEXT; documents are JSON. One row per object the `ClientNode` holds.

| Table | Columns | Holds |
|---|---|---|
| `meta` | `key PK, value` | `schema_version`; `node_id`, `node_public_key`, `node_private_key` (base64 raw / PKCS#8); `epoch`, `epochs` (JSON), `confirmed_seq`, `cursor`, `active_actor`, `hlc_last`; `sealed:<actor_id>` = `1` while that person's queue is sealed; `last_contact_at` (server time of the last authenticated response) and `offline_limit_s` (from pair/session) for the 72 h lock (tails §9) |
| `replica_state` | `entity, entity_id PK, state` | every `EntityState` of the replica (editable with `_clocks`, or an append row) |
| `replica_held` | `op_id PK, entity, entity_id, held` | others' ops received with receipts (`HeldOp`): recovery material, wiped with the replica |
| `outbox` | `op_id PK, actor_id, op, status (pending \| confirmed), receipt` | every person's ops; a pending op becomes confirmed in place (rowid = insertion order); `op` and `receipt` encrypted when a cipher is set |
| `attention` | `op_id PK, actor_id, item` | rejected ops with their receipt, reason and decision (`open`, `retried` + `retried_as`, `discarded`); `item` encrypted when a cipher is set |
| `pending_blob` | `actor_id, sha PK, mime, size, bytes, created_at, attempts, last_error` | the blob queue (contracts §23, schema 2): bytes of a photo or document attached on this device, waiting for the upload; `bytes` is base64, or the `enc:v1:` envelope of the person's key when a cipher is set; one row per person and hash |

`ClientDb.write(writes)` applies a list of `ClientDbWrite`s atomically (one `BEGIN IMMEDIATE …
COMMIT` in the worker, `executeSet(…, true)` on Capacitor, `transaction()` on Node). Reads are
whole-table and happen only in `load()` — except `pendingBlobBytes(actor, sha)`, which reads one
blob's bytes when the loop uploads it or a screen shows it. The write `{ t: "wipe" }` empties every
table but `meta.schema_version` (forget device, tails §10). A database of schema 1 (phase 1) gets
`pending_blob` at the next open; nothing else changes.

## Encryption at rest (tails §12, plan 5.11)

Threat: a lost phone or a shared PC — someone with file access must not read a signed-out person's
queued changes. Not a defence against code running inside the app.

`SqlClientDb.open(sql, backend, { cipher })` (and `openClientDb({ cipher })`) takes an
`OutboxCipher { encrypt(actorId, plaintext), decrypt(actorId, stored) }`. With it, `outbox.op`,
`outbox.receipt` and `attention.item` are stored as `enc:v1:<base64 iv>:<base64 ciphertext>`:
AES-GCM-256, a fresh 12-byte IV per value, the row's `actor_id` as additional authenticated data
(a value cannot be moved to another person's row). `op_id`, `actor_id` and `status` stay plain for
the indexes; the replica is disposable and stays plain too. `aesGcmOutboxCipher(keyFor)` in
`cipher.ts` is the implementation over WebCrypto; the apps supply `keyFor(actorId, "seal" | "open")`
from their person key store (null = no key: `open` then fails with `CipherError`, `seal` with
`KeyUnavailableError`; `ClientDb.hasSealedRows` tells the apps whether a new key would orphan rows) (`apps/web/src/sync/keys.ts`: a non-extractable `CryptoKey` in IndexedDB on the web, raw
bytes in the Keychain / Keystore-backed secure storage on the phones).

A row that fails to decrypt — no key for that person on this device, a tampered value, an
encrypted value read without a cipher — is skipped with a `console.warn` and, unless it is a
confirmed op the server already holds, counted in `db.unreadable` (reset by each read); nothing is
deleted, the owner's key still opens it. A plain
value (a database written before the cipher existed) stays readable, and the next upsert of that
row stores it encrypted. The memory fallback ignores the cipher. `@capacitor-community/sqlite`'s
whole-database encryption stays off: the queue must be per person.

Not built yet: when 2a adds PIN/password, the person key gets wrapped by a PIN-derived key so the
app itself cannot open a signed-out queue.

## Persistence rules (`PersistentClientNode`)

- `open({ db, policies, clock?, random? })` reads the node identity from `meta` or generates it
  once (ULID node id, Ed25519 key pair from `@lkup/sync`) and stores it, then `load()`s: sync
  position, the HLC (`hlc_last` is fed to `HybridClock.receive`, so a restart never issues an older
  stamp), replica states, held ops, every person's outbox (pending and confirmed, sealed flags),
  Needs attention, and runs `prune()`. `view()` and `attention()` after a reload equal what they
  were before it. `clock` should be the app's corrected clock (tails §8): HLCs and the payload
  stamps come from it.
- `meta(key)` reads the in-memory mirror of the `meta` table (synchronous); `setMeta(key, value)`
  writes through (`null` deletes). Every write of the node goes through one private `write()` that
  keeps the mirror in step. `unsyncedCount()` = pending ops of the active queue plus every sealed
  queue (the `X-Lkup-Unsynced` header, tails §10).
- `wipe()` (forget device, tails §10): one transaction deletes the replica, held ops, every outbox
  (sealed ones too), Needs attention, the sync position, the active person and the node key pair;
  only `schema_version` stays. The in-memory node is emptied but keeps its old identity: open the
  database again and the new node has a new id and key pair. The app also removes the person keys
  and the session token; the server base and the TOFU pin are not data and stay.
- `prune(now)` (retention, tails §11): deletes held receipts and confirmed outbox rows whose op's
  HLC physical time is older than `RETENTION_MS` (180 days, exported). Pending ops and Needs
  attention rows are never pruned; the replica is untouched. Runs at `open()`; the app runs it
  once a day while it is open. The server prunes the same window, so a re-push of an op confirmed
  more than 180 days ago cannot happen in normal operation (the device would have re-bootstrapped
  long before, see the offline limit).
- Every mutation writes exactly the rows it touched, in one transaction:
  `localWrite` (pending row + `hlc_last`), `applyPull` (states and held ops of the records in
  `ops`/`resend`/`forget`, receipts → confirmed rows or attention rows, position),
  `applyBootstrap` (replica replaced, receipts, position), `signIn` (active person, unseal; a
  different person than before wipes the replica), `signOut("keep")` (seal + wipe replica),
  `signOut("discard")` (the person's pending rows and queued blobs are deleted, then as `keep`),
  `clearReplica`, `retry` (new pending row + the old item marked `retried`), `discard`.
- The blob queue (contracts §23): `localWrite(input, { blob: { sha, mime, bytes } })` writes the
  op and the `pending_blob` row in the same transaction (a second attach of the same bytes keeps
  the first row). `pendingBlobs()`, `pendingBlob(sha)` and `pendingBlobCount()` read an in-memory
  mirror without the bytes, **for the signed-in person only** — a sealed person's blobs wait with
  their queue and nobody else uploads them. `pendingBlobBytes(actor, sha)` unseals one;
  `blobUploaded(actor, sha)` deletes the row, `blobFailed(actor, sha, error)` counts an attempt.
  With a cipher the bytes use the same envelope as the queue (`encryptBytes` / `decryptBytes` of
  `aesGcmOutboxCipher`: AES-GCM over the raw bytes, AAD = `actor_id`); a row that cannot be
  decrypted throws on read and is never deleted.
- The rule of `@lkup/sync` holds on disk too: **an op leaves `outbox` only when a pull or
  bootstrap shows its receipt**; a push whose response is lost leaves the row pending and the
  next round pushes it again (idempotent by `op_id`).
- A queue is never dropped silently (plan 5.11): `signOut("keep")` seals it — the rows stay,
  `sealedOutboxes()` lists them, the next `signIn` by the same person unseals it and the loop
  pushes it. Only `signOut("discard")`, which the UI asks to confirm twice, deletes pending rows.
- Payloads are completed by `ClientNode.localWrite` (`created_at`, `updated_at`, `by`, `at`,
  `deleted_at`; contracts §1); this package adds nothing to them.

## Not done yet

- Two tabs of the same browser each load their own `ClientNode` over one OPFS database; the VFS
  serialises their writes but their in-memory views are independent (a later BroadcastChannel /
  leader election item).
- The Capacitor backend follows the plugin's documented v5+ API but has not been run on a device
  yet; `cap sync` in `apps/mobile` adds the native module (it is already a dependency there).
- The PIN-wrapped person key (see Encryption at rest) waits for 2a.

## Tests

`bun run test` (vitest, Node): `client-db.test.ts` runs the `ClientDb` contract against the Node
backend and the memory fallback (round trips, order, deletes, wipe, atomic rollback, file reopen)
and the cipher (round trip, the raw column never holds the payload, fresh IVs, tampered or foreign
rows counted as unreadable and kept, plain rows still readable, the memory fallback ignores it);
`persistent-node.test.ts` runs `PersistentClientNode` on both backends against a real-matrix
stand from `@lkup/sync`'s testkit (identity reuse, `load()` reproduces `view()`/`attention()`,
two people with sealed queues, discard, a restart between push and pull, retry/discard after a
restart, replica wipe on a person change, the meta mirror, `unsyncedCount()`, `wipe()` leaves only
`schema_version` and the next open is a new node, `prune()` at 180 days and at `open()`). The web
backend is checked in Chromium by hand (`apps/web/README.md`, "Sync").
