# @lkup/server

Bun + Hono server of LineKeeper Up (plan 5.2, 5.3, 5.5, 5.8, 5.11). One binary per platform, HTTPS
only, serves the web build, `/api/*`, the sync protocol of `@lkup/sync` over SQLite and the blob
store. Phase 1 scope: bootstrap, health, pairing and sessions, `/sync/*`, WebSocket/SSE hints, blobs,
admin endpoints, journal export, snapshot and restore.

## Environment

| Variable            | Default | Meaning |
|---------------------|---------|---------|
| `LKUP_DATA_DIR`     | `./data` under the working directory when writable, else the per-user data dir (`~/Library/Application Support/lkup`, `%LOCALAPPDATA%\lkup`, `$XDG_DATA_HOME/lkup`) | Data directory (see layout). |
| `LKUP_PORT`         | `8420`  | HTTPS port. |
| `LKUP_HOST`         | `0.0.0.0` | Listen address. |
| `LKUP_MODE`         | `authority` | `authority` \| `replica` \| `cloud` (reported in `/api/health`). |
| `LKUP_WEB_DIR`      | unset   | Directory with a web build (`index.html`, `assets/`). Unset: the build embedded in the binary; when neither exists a "Web build not found" page is served. |
| `LKUP_FIRST_INVITE` | unset   | Fixes the first admin invite code on the first run (`XXXX-XXXX`, base32 `A-Z2-7`, case-insensitive). Tests and the e2e stand set it; ignored after the first run. |
| `LKUP_MIN_CLIENT_VERSION` | `MIN_CLIENT_VERSION` (`0.2.0`, `src/client-version.ts`) | Oldest client the server accepts (SemVer `major.minor.patch`; a pre-release suffix is ignored when comparing). See "Client version gate". |
| `LKUP_RETENTION_DAYS` | `180`   | Journal files and `ops` rows older than this are pruned by the daily retention task (plan 5.2); `0` = never prune. See "Retention". |
| `LKUP_DEMO` | unset (off) | `1` (or `true`/`yes`/`on`): fill an empty plant with the demo plant at start, after the first-run seed, and log one invite per demo person (contracts §33; `src/demo/`). A demo plant is left as it is; a plant with records of its own gets a warning and is left alone. `lkup demo --data-dir <dir>` does the same against a stopped server. |
| `LKUP_OFFLINE_LIMIT_H` | `72`    | Hours a signed-in device may stay without a successful authenticated call before it locks (plan 5.10); fractional allowed (`0.01` = 36 s for a stand), `0` = no limit. Handed to clients as `offline_limit_s` by `POST /api/pair` and `GET /api/session`; the lock itself is enforced on the device. |
| `LKUP_APP_GROUP` | unset (off) | The Mac App Store build (contracts §111): a sandboxed helper started by launchd from a static plist has no per-user environment, so with this set (e.g. `VZ69PZ34B9.net.linekeeper.up`) the server uses `~/Library/Group Containers/<group>` (the password-database home, never `$HOME`): the default data dir becomes `<group dir>/lkup` (`LKUP_DATA_DIR` still wins), `<group dir>/server.json` may set `port`, `host`, `demo` and `extraSans` (an explicit `LKUP_*` variable wins over the file, the file over the built-in default), and `lkup serve` writes `<group dir>/logs/server.log` and `server.err.log` instead of the terminal. |

Invalid values stop the server with a `ConfigError` message.

## Data directory

```
lkup.db              SQLite (WAL, synchronous=FULL, foreign_keys=ON): @lkup/schema tables, `meta`
audit.db             the audit log (its own SQLite file, so a restore of lkup.db never rolls it back)
first-invite.txt     the first admin invite code (0600); deleted once that invite is used
blobs/<aa>/<sha>     finished content-addressed attachments; blobs/tmp/<sha>/<index> = chunks in flight
config.json          { instance_id, created_at, extra_sans? } — the epoch lives in the `epochs` table (a phase-0 file
                     with `epoch` is imported into the table once, then ignored); `extra_sans` = Settings →
                     Server → Addresses (contracts §51), this server's own, never synced
instance.key         Ed25519 key pair (JWK) that signs receipts and the server's own ops; 0600
ca.crt / ca.key      local CA (ECDSA P-256, 20 years); the CA public key is what phones pin
server.crt/.key      leaf certificate (397 days) with SANs: hostname, <instance_id>.local, 127.0.0.1, all LAN IPv4,
                     plus `LKUP_EXTRA_SANS` and `config.json`'s `extra_sans` (contracts §51)
backups/journal/<epoch_id>/<YYYY-MM-DD>.jsonl   journal export (UTC date), one {"op", "receipt"} per line; files older than the retention are deleted
backups/snapshots/<iso>.db                     VACUUM INTO snapshots (`:` replaced by `-` in the name): Backup now, the macOS app
backups/snapshots/auto-<iso>.db + .json        the nightly snapshot and its manifest (contracts §31; the newest 14 kept)
backups/snapshots/pre-restore-<iso>.db         the database a restore moved aside
backups/state.json   the folder of the backup copies, the night handled last, the last copy and its error
backups/.copy.lock   one copy at a time (flock; shared with the macOS app and `lkup backup`)
backups/blobs/  models/  logs/
server.pid           the pid of `lkup serve` while it runs (`lkup restore-keys` refuses while it names a live process)
keys-replaced-<iso>/ keys `lkup restore-keys --force` moved aside
```

On every start the leaf's SAN set is compared with the current addresses; the leaf is reissued when they
differ or it expires within 30 days. The CA never changes on its own (`ca.crt` without `ca.key` is a hard
error, not a silent new CA). The TLS chain served is leaf + CA. `fingerprint` in `/api/health` is
`sha256:<base64>` over the CA certificate's SubjectPublicKeyInfo DER. `PATCH /api/admin/server`
(contracts §51) changes `extra_sans` while the server runs: the leaf is reissued and the listener is
stopped and bound again on the same port with the new chain (`Bun.serve().reload()` keeps the old TLS
context), a few milliseconds during which open connections reconnect; the CA and the fingerprint stay.
Extra entries are host names per RFC 1123 or IP literals, at most 20; an invalid one from
`LKUP_EXTRA_SANS` is logged and reported in the readout, one from the API is refused.

## First run

The server seeds, through ops signed with `instance.key` (the server is a node of kind `server`
whose id is the instance id, acting as the system actor `00000000000000000000000000`): org
"LineKeeper Up", site "Main site" (`timezone` from the host, `en-US`, `USD`), person "Admin" and an
admin membership. It creates a 30-day invite for that person, logs `first admin invite: XXXX-XXXX`
and writes the code to `first-invite.txt` (deleted when the invite is used). `LKUP_FIRST_INVITE`
fixes the code. Pair a browser or phone with `POST /api/pair`, then create people and invites through
`/api/admin/*`.

## Sync runtime (`src/sync/`)

`runtime.ts` builds the `Authority` of `@lkup/sync` from lkup.db at start: the epoch chain from
`epochs`, nodes from `node`, then every `ops` row in `(epoch order, server_seq)` order through
`Authority.loadLog` (receipts are re-signed with the instance key; Ed25519 is deterministic), then
every actor from memberships. **One SQLite transaction per commit**: the authority's `commit` hook
runs `db.transaction(() => { ops row; apply(); entity projection; counters })`. If that transaction
fails the process logs and exits with code 1; memory is always rebuilt from the durable log, so the
two cannot diverge. The entity tables are the projection: editable rows carry every field written plus
`_clocks` (`{ "<field>": { "hlc", "op_id" } }` JSON), append-only rows are inserted once, soft deletes
keep the row. Policies come from `@lkup/sync`'s adapter over `@lkup/schema` (`policies.ts`); the
server's own instance-signed ops bypass the write matrix.

Actors: `role` = highest role among a person's live memberships, `site_ids` = their sites, re-derived
after every accepted `membership` op, after `/sync/recover` and after a journal replay. A person
with no membership left keeps the last role with no sites.

## API

Every response carries `X-Server-Time: <unix ms>`. CORS allows `capacitor://localhost`,
`ionic://localhost`, `https://localhost[:port]`, `http://localhost:*`, `http://127.0.0.1:*` with
`Authorization, Content-Type` and `GET, POST, PUT, DELETE`. Sessions are bearer tokens
(`Authorization: Bearer <token>`), never cookies. `/api/*`, `/sync/*`, `/blobs/*` never fall through
to the SPA (JSON 404). While a restore swaps the database every sync/admin/blob request gets
`503 { error: "restoring" }`.

| Endpoint | What it does |
|---|---|
| `GET /api/health` | `{ version, schema_v, instance_id, epoch, fingerprint, mode, seq_high, journal_exported_seq, journal_exported_at, log_floor_seq, min_client_version }` (key order is the contract; `min_client_version` is always the last key). Never gated by the client version. |
| `GET /api/trust/ca.crt` | The CA certificate as a download. |
| `GET /api/trust/ca.pem` | The same PEM under a `.pem` name (Firefox, Linux; contracts §51). |
| `GET /api/trust/lkup-ca.mobileconfig` | An unsigned Apple configuration profile with the CA (`com.apple.security.root`, identifier `net.linekeeper.up.ca.<instance_id>`, UUIDs derived from the instance id, display name "LineKeeper Up — <plant name or hostname>") for iPhone, iPad and Mac (contracts §51). |
| `GET /health` | Server-rendered HTML for a plant's IT: product and version, mode, instance id, CA fingerprint, the addresses the certificate carries and its expiry, `seq_high`, the journal export lag, uptime, the last snapshot, `min_client_version`. No session, no personal data, no SPA; `Cache-Control: no-store` (contracts §51). |
| `GET /api/report/context[?a=<asset id>]` | No session, no client version gate (contracts §22): `{ org_name, sites: [{ id, name }], asset?: { id, code, name, site_id } }` — the least the public `/report` page needs; `asset` only when `a` names a live asset. `403 reports_disabled` when `org.settings.anonymous_reports` is `false`. |
| `POST /api/report` | No session (contracts §22): a problem report from the public page, `multipart/form-data` or JSON (no photos): `title` (1–200 trimmed), `description?` (≤ 5 000), `site_id?` (default: the asset's, else the oldest live site), `asset_id?`, `priority?` (`low \| medium \| high \| critical`, default `medium`), `name?`, `contact?` (≤ 200 each), `stopped?` (`true` / `false`, a form sends `"true"`), up to 3 `photo` files (JPEG, PNG, GIF, WebP, HEIC/HEIF, AVIF — never SVG — ≤ 10 MB each). The photos become blobs of the system actor, then the `request` create (`reporter_id: null`) and one `attachment_link` append per photo are committed as instance-signed ops → `201 { request_id, number }`. `stopped` with an asset also records the stop (contracts §29): a `downtime_event` create (`breakdown`, `started_at` = now, `request_id`, `reported_by: null`) in the same batch, or, when the asset already has an ongoing event without a request, an update that links this request to it; a refused downtime op leaves the report sent. `400 invalid`, `413 too_large`, `429 too_many_reports { retry_after_s }` (+ `Retry-After`; 10 attempts per 10 minutes per peer address), `403 reports_disabled`, `409 rejected { reason }`. Audit `request_reported { request_id, number, ip, photos, downtime_id? }`. |
| `POST /api/pair` | `{ code, node: { node_id, public_key, kind: phone\|browser\|station, label? } }` → `{ token, person_id, role, site_ids, node_id, instance_id, epoch, fingerprint, offline_limit_s }`. Registers the node (or re-binds a node of the same key), marks the invite used, opens a 30-day sliding session. `400 invalid`; `403 invite_invalid \| invite_used \| invite_expired \| node_key_mismatch \| node_revoked \| node_forgotten \| actor_unknown`. |
| `POST /api/sign-in` | `{ login, password, node: { node_id, public_key, kind, label? } }` → the same body as `/api/pair` (plan 5.5). `login` is the person's email or, failing that, name (trimmed, case-insensitive; an ambiguous name is refused); passwords are for technician and up. `403 bad_credentials` for any refusal of the credentials, the node codes of `/api/pair`, `429 too_many_attempts { retry_after_s }` (+ `Retry-After`) after 5 failures in 5 minutes per login and per peer address. See "Passwords, PINs, audit". |
| `POST /api/pair/request` | "Ask for access" without an invite (plan 5.8 path b, contracts §26): `{ node: { node_id, public_key, kind, label? }, name, note? }` (`name` 1–100 trimmed, `note` ≤ 200, `label` ≤ 200) → `202 { request_id, poll_token, expires_at }` (24 h). No session; the client version gate applies; 5 requests per 10 minutes per peer address, then `429 too_many_attempts { retry_after_s }` (+ `Retry-After`). A key the server already knows is refused: `403 node_forgotten \| node_key_mismatch \| node_revoked`, or `403 node_known` for a live registered node (it signs in with a password or an invite). A new request from the same key replaces the one still open. See "Pending devices". |
| `GET /api/pair/request/:id` | `Authorization: Bearer <poll_token>` → `{ status: "pending" \| "rejected" \| "expired" \| "claimed" }`, or, on the first poll after the approval, `{ status: "approved", ...the body of POST /api/pair }` (node registered, session opened, the request becomes `claimed`). `401 unauthorized` without a token, `404 request_not_found` for an unknown id or another request's token; the node codes of `/api/pair` when the key was revoked or forgotten meanwhile (the approval stays). |
| `GET /api/session` | `{ person_id, role, site_ids, node_id, epoch, offline_limit_s, has_password }` (role and sites are live, from memberships; `offline_limit_s` from `LKUP_OFFLINE_LIMIT_H`, 0 = no limit). |
| `DELETE /api/session` | Revokes the session (204). |
| `POST /api/session/password` | `{ current_password?, new_password }` → 204: the signed-in person's own password (technician and up, else `403 role_not_eligible`); `current_password` is required once one exists (`403 bad_credentials`); `400 password_too_short { min_length } \| password_too_long`. |
| `GET /api/session/notifications` | Contracts §25: the person's own Telegram readout — `{ telegram: { state: "off" \| "ok" \| "error", bot_username, linked, linked_at, needs_reconnect }, prefs: { <kind>: boolean } }` (every notification kind, defaults filled in: `wo_assigned`, `request_new`, `wo_overdue`, `remark_new`, `remark_seen`, `remark_fixed` on, the rest off). `linked` is a working private-chat link; `needs_reconnect` (contracts §162) marks a link made earlier from a group, which is no longer sent to (`linked` false). Any role. Contracts §174.5: `streams: [{ node_id, label, via: "app" \| "service", since }]` — this person's own devices connected to the notification stream now (empty when none); an older web ignores it. Contracts §179.2: `push: { relay: "off" \| "on" \| "error", device: { platform, registered_at, last_ok_at, failures } \| null }` — the push relay's state and this device's registration (this node only; `device` is null unless the registration still holds). |
| `POST /api/session/notifications/telegram` | `{ locale? }` (the app's language, used for Telegram when the person has no `locale`) → `201 { code, url, expires_at }`: a one-time code for `/start <code>` and `https://t.me/<bot>?start=<code>`, valid 15 minutes; a new code replaces the person's previous one. `409 telegram_off` while no bot is set up. See "Notifications". |
| `DELETE /api/session/notifications/telegram` | Unlinks the person's chat (204). Audit `telegram_unlinked`. |
| `PUT /api/session/notifications/prefs` | `{ prefs: { <kind>: boolean } }` → 200 with the `GET` body; `400 invalid` for an unknown kind or a non-boolean. |
| `GET /api/notify/stream` | Contracts §174 (SSE, `text/event-stream`, `Cache-Control: no-store`): the signed-in person's notifications as they are written, for the phones. Two credentials: the app's session as `/sync/sse` reads it (bearer, or `?token=`; version gate `X-Lkup-Client` / `?v=`), and a phone token — a bearer of the form `lkup_…`, scope `notify`, in the `Authorization` header only (`?token=lkup_…` is a session lookup and fails `401`): `401 invalid_token` when it is missing, unknown or another scope (a `read`, `write` or `calendar` token; refused tokens count against the address, 20 per 10 minutes, then `429 too_many_attempts`), `410 token_gone` when it worked once and no longer does (replaced, revoked, its device signed out, revoked or forgotten, its person removed or without a membership); its requests share the 600 a minute of REST and MCP. `403 { error: "forbidden", reason: "no_membership" }` while the person has no live membership, `429 rate_limited` + `Retry-After` past 30 connects a minute per device, `503 restoring`. First `retry: 5000`; each frame is `id: <notification id>`, `event: notification`, `data: { id, kind, title, text, link, created_at, site_id }` — `text` the in-app line in the person's language (`person.locale`, else `Accept-Language`, else English), `link` a path to join to the server's address, `title` the record's site name (else the organization's, else "LineKeeper Up"); nothing else of the record. `Last-Event-ID` resumes: the person's unread rows after that one (ordered by `created_at`, last 7 days, at most 50, oldest first); an unknown id gives the newest unread rows, no header none; then `event: ready` `data: { backlog }`, then live frames and `: keep-alive` every 25 s. The credential is checked before each frame and at each keep-alive (sign-out, a removed device, a lost membership end the stream; the client reconnects). Per device one `service` stream and up to four `app` streams, ten per person; the server ends a stream on shutdown, a restore, more than 200 unsent frames. |
| `POST /api/notify/ack` | Contracts §174.5: `{ ids: string[] }` (1–50, else `400 invalid`) → `204` always, with the session or the phone token in the header only: the frames this device received, shown or not, so the server knows who has seen what (not `read_at`). Ids of other people's notifications are ignored; a device with no stream open records nothing in the stream's presence, but the ids still reach the push relay's waiting jobs (contracts §179.1 (b)), so a `keepalive` ack that lands after the stream closed still cancels the push. |
| `POST /api/session/notifications/phone-token` | Contracts §174.1: the app mints the token its device's background service reads the stream with (any role, the app's own session) → `201 { token }` once, `Cache-Control: no-store`: an API token of scope `notify`, name `Phone notifications`, no expiry of its own, bound to this device. It works only while the device is signed in as the person; sign-out, the admin's session revoke, Revoke / Forget device, removal and a lost last membership end it (`410`). One per device: a new one revokes the older. A station's PIN session `403 forbidden`, no membership `409 person_not_eligible`, 5 mints per person in 10 minutes then `429 rate_limited`. Not listed in Settings → API and not one of its 50. Audit `api_token_created` / `api_token_revoked` with `scope: "notify"`. |
| `DELETE /api/session/notifications/phone-token` | Revokes this device's phone token (204; the app calls it on sign-out, before it drops the session). |
| `POST /api/session/push-device` | Contracts §179.2: the app registers its push token so that the server can hand a notification to the push relay when the phone is away from the plant. `{ platform: "ios" \| "android", token, environment? }` (an iOS token `^[0-9a-f]{64,200}$`, Android `^[A-Za-z0-9_:.-]{32,4096}$`, `environment` `production` (default) or `sandbox`, iOS only; else `400 invalid`) from the app's own session → `204`, `Cache-Control: no-store`. An upsert on this device's node (table `push_device`); an unchanged token and session is a no-op, and the token is taken from any other row (a token belongs to one person). The registration lives with the session that made it: sign-out, the admin's session revoke, Revoke / Forget device, removal and a lost last membership stop it with no hook. A station's PIN session `403 forbidden`, no membership `409 person_not_eligible`, 10 registrations per person in 10 minutes then `429 rate_limited`. The token is never returned, logged or audited. |
| `DELETE /api/session/push-device` | Removes this device's registration (204, also when there is none; the app calls it on sign-out, before it drops the session). |
| `GET /api/session/calendar-link` | Contracts §158: whether the person's calendar link works — `{ active, created_at, last_used_at }`, never the address. Any role. |
| `POST /api/session/calendar-link` | Makes the person's calendar link (an API token of scope `calendar`, no expiry) and stops their older ones → `201 { url, created_at }`; the `url` (`<link address>/api/calendar/<secret>.ics`) is the only time the secret leaves the server. `403 forbidden` from a station's PIN session, `409 person_not_eligible` without a membership, `429 rate_limited` after 5 in ten minutes. Audit `api_token_created` (`detail.scope: "calendar"`). |
| `DELETE /api/session/calendar-link` | Turns the person's link off (204, also when there is none). Audit `api_token_revoked`. |
| `GET /api/calendar/<token>.ics` | Public, no header, no session: the iCalendar feed of the token's person — assigned open work orders and planned PM, all-day events from 7 days back to 90 days ahead, `Cache-Control: private, max-age=300`. Only a `calendar` token opens it; every refusal is `404 not_found`; the API's address limit and per-token limit apply (`429`). A calendar token is refused (`401 invalid_token`) on `/api/v1` and `/api/mcp`. |
| `GET /api/admin/boards`, `POST /api/admin/boards`, `DELETE /api/admin/boards/:id` | Contracts §160 (admins): the wall boards. `POST { name, site_id }` → `201 { board, url }`; the `url` (`<link address>/board#t=<secret>`) holds the token in its fragment and is the only time the secret leaves the server; `404 site_not_found`. The list never carries the secret or its hash. `DELETE` → 204 (also for one already revoked). Audit `board_created`, `board_revoked`. |
| `GET /api/board/data` | Public, `Authorization: Bearer lkboard_…` (header only), no session: what the `/board` screen shows for the board's site — machines down, open work orders, new requests, capped at 12 / 12 / 8 with "+N more"; no descriptions, costs or people. Only a board secret opens it and it opens nothing else; every refusal is `401 unauthorized` (`429` after 30 requests a minute per board or 20 refused tries per address in ten minutes); `Cache-Control: no-store`. |
| `POST /sync/push` | `{ epoch?, ops }` → `PushResult` of `@lkup/sync` (receipts for every logged op, duplicates included). |
| `GET /sync/pull?since=&cursor=` | `PullResult` filtered by the node's read predicate. |
| `GET /sync/bootstrap` | `BootstrapResult`: the node's filtered snapshot and its own receipts. |
| `POST /sync/recover` | `{ node_id, held, outbox }` (node_id must be the session's) → `RecoverReport`. |
| `GET /sync/ws` | WebSocket (Bun): frames `{ "type": "seq", epoch, seq_high }` on every commit and `{ "type": "epoch", epoch }` after a restore; the first frame is the current position; a `{ "type": "hello" }` message is answered with the position. |
| `GET /sync/sse` | The same frames as `text/event-stream` (`data: <json>`), keep-alive comment every 25 s. |
| `PUT /blobs/:sha/chunks/:index` | Raw chunk ≤ 4 MiB → `blobs/tmp/<sha>/<index>`; `413 chunk_too_large`. |
| `POST /blobs/:sha/complete` | `{ size, mime }`: concatenates, verifies SHA-256 and size, files the blob, records the `blobs` row (`created_by` = the session's person). `409 hash_mismatch`, `400 chunk_missing { index } \| no_chunks \| size_mismatch`, `413 too_large` (25 MB). Idempotent for an existing blob. |
| `GET\|HEAD /blobs/:sha` | Streams the file with the row's `Content-Type` when the session's person uploaded it (`created_by`) or `canReadBlob` holds over the `attachment_link` rows in state that reference it; `404` otherwise. |
| `GET /api/admin/people` | `{ people: [{ person_id, name, email, role, site_ids, created_at, has_password, has_pin, nodes: [<node as in GET /api/admin/nodes>] }] }` — every live person (oldest first) with the role and sites of their actor, whether a password / PIN hash exists (never the hash) and the nodes bound to them; the server node belongs to nobody and is not listed. What the macOS app shows under "People & invites". |
| `POST /api/admin/people/:id/password` | `{ new_password }` → 204: sets or resets another person's password (technician and up: `400 role_not_eligible`; `404 person_not_found`; the policy codes above). `DELETE` clears it (204). |
| `POST /api/admin/people/:id/pin` | `{ pin }` (4–6 digits) → 204: operators and technicians only (`400 role_not_eligible`, `400 invalid`). `DELETE` clears it (204). PIN sign-in itself is phase 3 (stations). |
| `GET /api/admin/sessions[?person_id=]` | `{ sessions: [{ id, person_id, node_id, kind, label, created_at, last_seen_at, expires_at, current }] }` — live sessions (not revoked, not expired), newest contact first; `current` marks the caller's own. |
| `DELETE /api/admin/sessions/:id` | Revokes the session (204); its next request is `401 unauthorized`. `404 session_not_found`. |
| `GET /api/admin/audit[?limit=]` | `{ events: [{ id, at, who, what, node, ip, detail }] }`, newest first (default 200, max 1000). See "Passwords, PINs, audit". |
| `GET /api/admin/policy` | `{ min_password_length, max_password_length, pin_digits, session_ttl_s, invite_ttl_s, invite_max_ttl_s, sign_in_attempts, sign_in_window_s, offline_limit_s, audit_limit }` — what Settings → Security shows. |
| `GET /api/admin/server` | `{ version, instance_id, epoch, fingerprint, mode, host, port, addresses, san, data_dir, snapshot_dir, journal, seq_high, retention_days, min_client_version, offline_limit_s, telegram, …, platform, backups }` — Settings → Server; `telegram` is `off`, `ok` or `error: <reason>` (`unreachable`, `unauthorized`, `conflict`, `http_<status>`; contracts §25); `addresses` are `https://<san>:<port>/`, LAN IPv4 first; `platform` is the server's `process.platform`; `backups` = `{ last_snapshot_at, next_snapshot_at, last_snapshot_error, target, last_copy_at, last_copy_error, keys_saved_at }` (contracts §31, "Backups"). `404` when the app runs without `serverInfo` (unit tests). |
| `POST /api/admin/people` | `{ name, role, site_id?, email? }` → `201 { person_id }` (person + membership via instance-signed ops; default site = the oldest live site). `email` is the login of `POST /api/sign-in`: trimmed, ≤ 200 characters, one `@`, no whitespace (`400 invalid`; the person schema's `z.email()` then decides on the authority). `409 rejected { reason }`. |
| `PATCH /api/admin/people/:id` | `{ name?, email? }` → 204 (contracts §18): renames the person and sets or, with `email: null`, clears the login. Only the given fields change; `404 person_not_found`, `400 invalid`, `409 rejected { reason }`. Audit `person_updated { target, fields }`. |
| `GET /api/admin/plant` | `{ org: { id, name, currency, setup_completed_at }, sites: [{ id, name, code, timezone, locale, currency }] }` — the live org and the live sites, oldest first (contracts §18; the macOS setup assistant). |
| `PATCH /api/admin/plant` | `{ org_name?, site_id?, site_name?, timezone?, setup_completed_at? }` → 200 with the `GET` body. Names 1–200 trimmed, `timezone` an IANA name (1–64), `setup_completed_at` unix ms or `null`; `site_id` defaults to the oldest live site (`404 site_not_found`). Only the given fields change, through `org` / `site` update ops of the system actor; `409 rejected { reason }`. Audit `plant_updated` with the changed fields and values. |
| `POST /api/admin/work-orders` | `{ title, description?, assignee_id?, site_id?, priority? }` → `201 { work_order_id, number }` (contracts §18). `title` 1–200 trimmed, `description` ≤ 20 000, `priority` `low` / `medium` (default) / `high` / `critical`, `assignee_id` a live person (`404 person_not_found`). Site: `site_id` (`404 site_not_found`), else the assignee's lowest site, else the oldest live site (`409 no_site`). Created `open`, type `corrective`; `number` is the authority's `WO-{n}`. Audit `work_order_created { work_order_id, number, assignee_id }`. |
| `GET /api/admin/work-orders[?assignee_id=]` | `{ work_orders: [{ work_order_id, number, title, description, status, priority, type, site_id, assignee_id, created_at, updated_at, closed_at }] }` — live work orders, newest first; the assistant polls it to watch the first task move on the technician's phone. |
| `POST /api/admin/invites` | `{ person_id, expires_in_s? }` → `201 { code, expires_at }` (default 24 h, max 30 days). `404 person_not_found`. |
| `GET /api/admin/invites[?person_id=]` | `{ invites: [{ id, person_id, created_at, expires_at, used_at, used_by_node }] }`, newest first; `id` is the opaque code hash. Expired and used invites are included (the UI hides them). |
| `DELETE /api/admin/invites/:id` | Revokes the invite (204); a used one may go too, pairing already happened. `404 invite_not_found`. |
| `GET /api/admin/pair-requests` | `{ requests: [{ id, name, note, kind, label, ip, created_at, expires_at, status, person_id, decided_at }] }` — pending requests first (newest first), then the last 20 decided ones (newest decision first). Settings → Devices, "Pending devices". |
| `POST /api/admin/pair-requests/:id/approve` | `{ person_id }` (a live person with a membership: `404 person_not_found`, `409 no_membership`) or `{ person: { name, role, site_id?, email? } }` (a new person as by `POST /api/admin/people`, same validation and errors) → `200 { person_id }`. The device then has 24 hours to come back and claim it. `404 request_not_found`, `409 request_closed` (not pending any more). Audit `pair_approved { request_id, person_id, created }` (and `person_created` for a new person). |
| `POST /api/admin/pair-requests/:id/reject` | → 204; the device's next poll says `rejected`. `404 request_not_found`, `409 request_closed`. Audit `pair_rejected`. |
| `POST /api/admin/nodes/:node_id/revoke` | Revokes the node and its sessions → `{ node_id, revoked_at }`; `404 node_not_found`. |
| `GET /api/admin/nodes` | `{ nodes: [{ node_id, person_id, kind, label, created_at, last_seen_at, last_unsynced, revoked_at, forgotten_at }] }` — every node, the server's own included (kind `server`). |
| `POST /api/admin/nodes/:node_id/forget` | "Forget device" (plan 5.5, contracts §10): sets `forgotten_at` and `revoked_at`, revokes the sessions → `{ node_id, forgotten_at }`. Idempotent. `404 node_not_found`; `400 invalid` for the server's own node. From then on every authenticated request of that node is `403 { error: "node_forgotten" }` (checked before `node_revoked`), and so is `POST /api/pair` with its `node_id` or its public key: the device wipes and pairs again with a fresh identity and a new invite. |
| `GET /api/admin/journal` | `{ exported_seq, exported_at, seq_high, lag_ops, log_floor_seq }`. |
| `POST /api/admin/snapshot` | `VACUUM INTO backups/snapshots/<iso>.db` → `201 { file, seq_high, epoch }`. |
| `PUT /api/admin/backup/target` | `{ path }` (an absolute folder: another disk, a NAS, a USB drive) or `{ path: null }` → 200 with the `backups` object of `GET /api/admin/server`. The server creates and removes a file there first: `400 path_not_writable { reason: not_absolute \| not_found \| not_a_directory \| inside_data_dir \| not_writable, detail? }` (`detail` = the system error code); `400 invalid`. A new folder starts a copy at once. Honoured on every platform (on macOS the page hides it: the app makes the copies). Audit `backup_target_set { path }` / `backup_target_cleared`. |
| `POST /api/admin/backup/keys` | `{ passphrase }` (12–1024 characters after NFKC) → the keys file `lkup-keys-<instance_id>.lkupkeys` as `application/octet-stream` with `Content-Disposition` (see "Backups"); records `keys_saved_at` in `server_secret`; audit `keys_exported { file }`. `400 invalid \| passphrase_too_short { min_length } \| passphrase_too_long`, `409 keys_missing { missing }` (a data directory without `instance.key`, `ca.key`, `ca.crt` or `config.json`). |
| `GET /api/admin/snapshots` | `{ dir, snapshots: [{ name, file, size, created_at }] }` — every `*.db` in `backups/snapshots`, newest first; `name` is what `restore` takes as `file`. |
| `GET /api/admin/telegram` | Contracts §25, Settings → Notifications: `{ state: "off" \| "ok" \| "error", reason, bot_username, linked }` (`linked` = people with a chat). The token itself is never returned. |
| `POST /api/admin/telegram` | `{ token }` (the bot token from @BotFather, `<digits>:<secret>`) → checked with `getMe`, kept in `server_secret`, long-polling starts → 200 with the `GET` body. `400 invalid` (not a token), `400 telegram_token_rejected` (Telegram refused it), `502 telegram_unreachable` (no answer from api.telegram.org). Audit `telegram_token_set { bot_username }`. |
| `DELETE /api/admin/telegram` | Removes the token and stops polling (204); links and switches stay for the next bot. Audit `telegram_token_cleared`. |
| `GET /api/admin/push-relay` | Contracts §179.3, admin: `{ state: "off" \| "ok" \| "error", url, key_id, error: "relay_key_rejected" \| null, last_ok_at, devices }` — `devices` is the number of registered phones; the key is never returned (only its id). |
| `POST /api/admin/push-relay` | `{ url, key }` — `url` `https://…` (`http://` only to a loopback host), `key` the relay's `lkrelay_<kid>.<sig>` (else `400 invalid`). The key is checked with `GET <url>/v1/check` (10 s) before anything is kept: `401` is `400 relay_key_rejected`, anything else `502 relay_unreachable`. Kept as the `server_secret` rows `push_relay.url` and `push_relay.key` (carried by the keys file, never in `org.settings`) → `200` + the view. Audit `push_relay_set { host, key_id }`. |
| `POST /api/admin/push-relay/test` | Contracts §179.3 (7c), admin, no body: the card's «Test» of the relay that is set. Asks `GET <url>/health` (no key) and `GET <url>/v1/check` (the key) together, 10 s → `200 { ok: true, platforms }` (the platforms the relay offers). `409 relay_off` (none set), `400 relay_key_rejected` (the relay's `401` to the key; it also sets `error: relay_key_rejected` in the view, as a push's `401` does, until the relay accepts the key again), `502 relay_unreachable`. A passing test clears that error. Nothing is kept or audited; the key is in no answer. |
| `DELETE /api/admin/push-relay` | Turns the relay off (204): pending pushes are dropped, the registrations stay. Audit `push_relay_cleared`. |
| `POST /api/admin/restore` | `{ file, journal }` (a name in `backups/snapshots`, or the absolute path of a file directly inside it; nothing else) → `{ epoch, restored_from_epoch, restored_seq, replayed }`. `400 snapshot_path` (any other name or place), `404 snapshot_not_found` (also a link, a directory), `409 instance_mismatch`, `400 snapshot_invalid`. |

**Contact report.** A client sends `X-Lkup-Unsynced: <n>` (pending ops on the device) with
`POST /sync/push` and `GET /sync/pull`; the server records `node.last_seen_at` on every
authenticated request and `node.last_unsynced` from the header, writing the row at most once a
minute per node unless the count changed. `GET /api/admin/nodes` shows both.

`/api/admin/*` needs a session whose live role is `admin` (`403 forbidden`). `AuthorityError` codes
map to `401 { error: "node_unknown" }`, `403 { error: "node_revoked" | "actor_unknown" }`,
`409 { code: "cursor_unknown" | "epoch_changed" | "log_pruned" }` (the client bootstraps; see
"Retention" for `log_pruned`); malformed bodies are `400 { error: "invalid" }`.

**Query token.** `GET`/`HEAD /blobs/:sha`, `GET /sync/ws`, `GET /sync/sse` and `GET /api/notify/stream` also accept
`?token=<session token>` because an `<iframe>`, `window.open` and `EventSource` cannot set headers.
Everywhere else the header is required.

## Passwords, PINs, audit

Plan 5.5, contracts part III. Hashes live in the server-only `person_secret` table (`password_hash`,
`pin_hash`) and are **scrypt** from `node:crypto` — the same code runs in the Bun binary and under
vitest on Node — stored as `scrypt$N$r$p$<salt>$<hash>` with `N=16384, r=8, p=1`, a 16-byte
base64url salt and a 32-byte base64url hash (`src/sync/password.ts`; the parameters travel with the
value, so they can be raised later without a migration; passwords are NFKC-normalised first). The
table is not syncable: `readFilter` answers `none`, `/sync/bootstrap` and `/sync/pull` never carry
it, and the API only ever reports `has_password` / `has_pin`. Policy: 8–200 characters; PINs 4–6
digits; passwords for technician and up, PINs for operator and technician.

`POST /api/sign-in` finds the person by email first (exact, case-insensitive), then by name; two
people with the same name cannot sign in by name (an email still works). Every refusal of the
credentials is `403 bad_credentials` — the caller never learns whether the login exists; the reason
(`unknown_login`, `ambiguous_login`, `role_not_eligible`, `wrong_password`) goes to the audit. The
in-memory limiter (`src/sync/ratelimit.ts`) counts failures per login and per peer address:
5 in 5 minutes, then `429 too_many_attempts { retry_after_s }`; a success clears the login's count.

The **audit log** (never synced) records
`sign_in`, `sign_in_failed`, `sign_in_rate_limited`, `pair`, `pair_failed`, `pair_requested`,
`pair_approved`, `pair_rejected`, `sign_out`,
`session_revoked`, `password_set`, `password_cleared`, `pin_set`, `pin_cleared`, `person_created`,
`person_updated`, `plant_updated`, `work_order_created`, `request_reported` (an anonymous report,
`who` null), `invite_created`, `invite_deleted`,
`node_revoked`, `node_forgotten`, `snapshot`, `restore`, `restore_failed`, `backup_target_set`,
`backup_target_cleared`, `keys_exported` (also by `lkup backup --profile keys`, `via: "cli"`), `telegram_token_set`,
`telegram_token_cleared`, `telegram_linked`, `telegram_unlinked`, `telegram_group_link_stopped` (contracts §162), `telegram_intake` and `telegram_intake_refused` (contracts §159) with `who` (the acting person), `node`, `ip` (Bun's `getConnInfo`; null under
`app.request()`) and a small `detail` object that never holds a secret. The log lives in its own
file, `audit.db` (table `audit`), so a restore of `lkup.db` from a snapshot keeps everything that was
recorded before it, the restore included. Snapshots (`VACUUM INTO`) copy `lkup.db` only; a copy of the
whole data directory (NAS, USB) carries `audit.db` along. The `audit` table of migration
`0004_audit_setup` inside `lkup.db` is read once, when `audit.db` is first created (an install from
before the move keeps its history), and never written again.

## Pending devices

Plan 5.8 path b, contracts §26. The plant QR gives a phone the address and the certificate, never
access. Without an invite the app asks: `POST /api/pair/request` with its node key and the name the
person typed stores a server-only `pair_request` row (the poll token only as its SHA-256) and hands
the device a poll token. The device polls `GET /api/pair/request/:id` every few seconds; an
administrator sees the request under Settings → Devices and approves it for an existing person or
a new one (person + membership through instance-signed ops, like `POST /api/admin/people`), or
rejects it. The first poll after the approval registers the node for that person and opens the
same 30-day session `POST /api/pair` would, exactly once: the claim is taken before the session is
opened, so a second poll in flight answers `claimed`. A pending request expires 24 hours after it
was made, an approved one 24 hours after the approval; expiry is applied whenever the table is
read. The audit log records `pair_requested`, `pair_approved`, `pair_rejected`, the claim as
`pair { method: "request" }` and refusals as `pair_failed { method: "request" }`.

## Notifications

Contracts §25, plan 3.3 item 11. `notification` is a synced entity the server alone creates:
`runtime.ts` hands every accepted op to `Notifier` (`src/sync/notify.ts`), which compares the record
before and after the op and applies the rules of `src/sync/notify-rules.ts`; the drafts are committed
as instance-signed creates queued behind the push that caused them. The actor is never told about
their own action. Rules: an assignee set or changed on a work order → the new assignee
(`wo_assigned`; `pm_generated` for a create that carries `source_pm_id`); a work order reaching `done`
→ its creator (the actor of its create op, from the `ops` table) and, with `source_request_id`, the
request's reporter (their notification opens the request); a comment on a work order → its assignee
(`wo_comment`, with the commenter's name); a new request → the managers and admins of its site
(`request_new`); an operator's remark (contracts §165) → the technicians, managers and admins of its site who may read it (`remark_new`; a floor-only one: technicians and admins only); a mechanic's «Seen» on it (contracts §166) → the remark's writer, once per mechanic (`remark_seen`); a mechanic's quick fix on it → the writer (`remark_fixed`, with what the mechanic wrote or said; the quick fix's own work order tells nobody); a request accepted or rejected → its reporter. Every few minutes the overdue sweep
looks at each site whose local time has reached 07:00 and was not swept that day: every open work
order (`open`, `in_progress`, `on_hold`) due before now → its assignee and the site's managers and
admins (`wo_overdue`). Its notification ids are fixed per work order, person and site date, so a
second sweep after a restart finds them and writes nothing. Replays (`loadLog`, recovery, a journal
replay after a restore) never notify. The matrix lets only the recipient read a notification and set
`read_at`; the text is rendered on the device from `kind` + `params`.

**Telegram** (`src/sync/telegram.ts`, optional; the server must reach `api.telegram.org`). The bot
token is kept in the server-only `server_secret` table (inside `lkup.db`, so a restore brings back
the token of the snapshot). With a token the server long-polls `getUpdates` (no webhook: a LAN server
has no public URL); a person's `/start <code>` binds their chat in `telegram_link` and gets
"Linked to LineKeeper Up as <name>" back. Only a **private** chat binds (contracts §162): from a group,
supergroup or channel the code is left unused and the bot asks, once a minute, for a private chat; a link
that already names a group (a negative `chat_id`) is kept but never sent to, shows as `needs_reconnect` and
is audited once (`telegram_group_link_stopped`). Link codes live in memory for 15 minutes (a restart
forgets them: tap Connect again). Every accepted notification create is also queued for the
recipient's chat when they linked one and left its kind on (`notify_pref`): one line in the person's
language (their `locale`, else the app language they linked from; EN/ES, `notify-texts.ts`) with
the number, the title and a link to the record on the first LAN address. At most one message per
second per chat; a network error, a 5xx or a 429 is retried with back-off (2 s doubling to 5 minutes,
or Telegram's `retry_after`), at most 8 attempts; any other refusal drops the message. Nothing ever
waits for Telegram. The client takes an injected `fetch`; unit tests run against a fake
api.telegram.org and the test server's default `fetch` fails as if there were no network.

**Writing to the bot** (`src/sync/telegram-intake.ts`, contracts §159). A linked *private* chat may write
back: a machine code with text and a photo makes a request, a reply to a notification makes a comment
(on a work order or request) or, on a machine's notice, a request, «done» / ✅ in reply to one's own work
order finishes it, and a message without a machine gets «which machine?» with up to five buttons. The
server acts **as the person** — `signerOps`, the same authority push as a phone's (matrix, invariants,
numbering), never `instanceOps`; the signer node's `nodeActor` link (`TelegramIntake.actorFor`) gives it the
ordinary actor of a live person who has a `telegram_link`, and nothing else. The photo is fetched with
`getFile` (capped by the org's file limit and Telegram's 20 MB) and its type is read from its bytes. Ids derive
from the update, so a re-polled update writes nothing twice; the «which machine?» state is in memory (a restart
drops it). The change log marks these writes with node kind `telegram`. Groups are ignored.

## Client version gate

Contracts §7. Every client request to `/api/pair` (and `/api/pair/request`), `/api/session`, `/sync/*`, `/blobs/*` and
`/api/admin/*` carries `X-Lkup-Client: <semver>`; the routes that take `?token=` (`/sync/ws`,
`/sync/sse`, `/api/notify/stream`, `GET|HEAD /blobs/:sha`) also read `?v=<semver>` instead. A missing header or
parameter is read as `0.2.0` (the last release that sent none); a malformed one is
`400 { error: "invalid" }`. The server compares `major.minor.patch` numerically (pre-release and
build metadata ignored) with `MIN_CLIENT_VERSION` (`src/client-version.ts`, raised by hand when
the sync protocol or the client database contract changes incompatibly; `LKUP_MIN_CLIENT_VERSION`
overrides it) and answers an older client with
`426 { error: "client_too_old", min_client_version, client_version }` before any session check.
`GET /api/health` is never gated and reports `min_client_version` as its last key, so a client can
show "update required" before its first sync call.

## Journal export

A background task (every 2 s) appends the current epoch's log entries past the last exported
sequence to `backups/journal/<epoch_id>/<YYYY-MM-DD>.jsonl` as `{"op": AcceptedOp, "receipt": Receipt}`
lines (accepted and rejected ops alike). On start it scans the epoch's files for the highest sequence
(a torn last line is truncated), so it never rewrites and never skips. `/api/health` and
`/api/admin/journal` show `exported_seq` and `exported_at` (the last confirmed export); `lag_ops`
= `seq_high - exported_seq`. A last export runs on shutdown.

## Retention

Contracts §11, plan 5.2. `LKUP_RETENTION_DAYS` (default 180, `0` = never prune). A daily task
(`src/sync/retention.ts`; first run 60 s after start, then every 24 h; tests call
`runtime.retention.runNow()` with a manual clock) does two things:

1. **Journal files**: deletes `backups/journal/<epoch>/<YYYY-MM-DD>.jsonl` whose UTC day ended
   before `now - retention` — never today's file, never the only file of the current epoch's
   directory (the exporter resumes from it); an emptied directory of an earlier epoch is removed.
   Snapshots are not touched (their policy is plan 5.3).
2. **`ops` rows**: the *floor* is the highest `server_seq` of the current epoch received before
   `now - retention`, capped by the journal's `exported_seq` — nothing unexported is ever pruned.
   When the floor rises, one transaction writes the `log_floor` row (`epoch_id`, `seq`, `states` =
   every record as `EntityStore.states()` JSON, `counters`, `created_at`; the authority is
   single-threaded, so this is exactly the state after the last op in the log) and deletes the
   `ops` rows of the current epoch up to the floor plus every row of earlier epochs (their only
   job, idempotency and state, is now the floor's). Memory drops the same entries
   (`Authority.pruneLog`).

At start `runtime.build()` loads the floor (`Authority.loadFloor`) before replaying the remaining
tail, which must be dense from `floor + 1`; a floor of an earlier epoch (inside a restored
snapshot) contributes its states with `seq` 0, the new epoch's log starts at 1. `/api/health` and
`/api/admin/journal` report `log_floor_seq`. A pull with `since` below the floor is
`409 { code: "log_pruned" }` and the client bootstraps, the same branch as `cursor_unknown`.
Snapshot and restore work unchanged: a snapshot carries its own `log_floor` row.

**Idempotency of pruned ops is gone by design.** A client re-pushing an op that was confirmed more
than the retention ago would be applied again (a `create` is refused as `already_exists`, an
`update` with an old clock loses LWW, but the op gets a new sequence number and a new receipt).
Clients prune the same window on their side, and a device offline longer than the offline limit
(`LKUP_OFFLINE_LIMIT_H`) re-bootstraps, so this does not happen in normal operation.

**Notifications** (contracts §31): after the pass above, the same daily run soft-deletes every
notification read more than 90 days ago and every one older than 180 days (read or not), as
instance-signed `delete` ops (`deleted_at`, LWW like every soft delete) in pushes of 200
(`src/sync/notification-retention.ts`; tests call `runtime.retention.pruneNotifications()`).
The windows are fixed, independent of `LKUP_RETENTION_DAYS`. Devices receive the deletes through
sync and stop showing the rows.

## Preventive maintenance generator

`src/sync/pm.ts` (plan 3.3 item 7, contracts §24) turns `pm_schedule` rows into work orders. It
runs at start, every 10 minutes, and right after any accepted `pm_schedule` op or a work order's
status change or delete (`runtime.pm.trigger()` from the commit hook; a burst shares one run);
tests set `pmIntervalMs: 0` and call `runtime.pm.runNow()` / `runtime.pm.settled()`. A run
plans from the authority's state and commits through `instanceOps`, so a generated work order is
an ordinary instance-signed commit that every after-commit rule sees; `runtime.pm.onGenerated(fn)`
also hands listeners `{ schedule_id, work_order_id, site_id, asset_id, assignee_id, title, due_at,
overdue }` after each committed generation (a `pm_generated` notification, contracts §25).

- **When.** A schedule waits for `next_due_at`, or before its first generation `start_at`; the work
  order appears at the start of the day `lead_days` calendar days before (site timezone; lead 0 =
  the morning of the due day). Paused (`active: false`) and
  deleted schedules are skipped.
- **What.** One `work_order` create (`type: preventive`, `status: open`, title, description, asset,
  site, priority, assignee, `due_at`, `source_pm_id`, `checklist_snapshot` = the schedule's
  checklist) and one `pm_schedule` update (`last_work_order_id`; a fixed schedule also moves
  `next_due_at` to the first calendar date after both the due date and now — after a long stop
  one overdue work order, not a backlog). A floating schedule waits while its last work order is
  open and moves `next_due_at` to the day it was done plus the interval once it is done, closed or
  deleted.
- **Idempotent.** The work order id is derived from `(schedule id, due date)`, the op ids from the
  same plus the clocks of `next_due_at` and `start_at` (a manager's postpone is a new decision).
  A second runner, a second tick or a restart proposes the very same ops, and the authority
  answers a repeated op id without logging it (`op_id_reused`). A refusal for any other reason is
  logged once per schedule.
- Instance ops are stamped after every field clock of the record they update, so the generator's
  bookkeeping is causally after the manager's edit it reacts to (a phone clock that runs ahead
  cannot win LWW over it).

## Out-of-limits correctives

`src/sync/out-of-limits.ts` (contracts §38) reacts to an accepted `checklist_result` whose `value`
lies outside the `[min, max]` of its item (read from the work order's `checklist_snapshot`): it
commits, as instance-signed ops, a corrective work order (`type: corrective`, `priority: high`,
the PM work order's site and asset, unassigned, `source_work_order_id` = the PM work order, the
title `"<label>: <value> <unit> (limits <min>–<max>)"`) and a comment on the PM work order
("Out of limits → WO-m …"), then tells the site's managers and admins and the PM work order's
assignee (`checklist_out_of_limits`; never the person who answered). Every id derives from
`(work_order_id, item_id, the answer's op id)`, the notifications' too, so a replay, a restart or a
second runner writes nothing twice (`op_id_reused`, never logged). It runs from the authority's
`onAccepted` hook and as a sweep at start, after a restore and after `holdSideEffects`
(`runtime.outOfLimits.runNow()` / `idle()` in tests); a sweep over cases that are complete tells
nobody again. A corrected answer inside the limits creates nothing; a second reading outside them
is a new case with its own corrective.

## Snapshot and restore

`POST /api/admin/snapshot` writes a consistent copy with `VACUUM INTO`. `POST /api/admin/restore`
swaps the database in process: stop the exporter → close → move the live `lkup.db` aside as
`backups/snapshots/pre-restore-<iso>.db` (drop `-wal`/`-shm`; a fresh inode, so a lock the old
connection is still releasing cannot touch the restored file) → copy the snapshot to `lkup.db` → open →
migrate → insert the new epoch `{ restored_from_epoch: <snapshot epoch>,
restored_seq: <snapshot seq_high> }` → rebuild the authority from the log → with `journal: true`
replay the old epoch's journal entries past `restored_seq` through the recovery path (original
results, numbers unchanged, no side effects; they become the first entries of the new epoch) →
restart the exporter → broadcast `{ "type": "epoch" }`. Clients that were ahead of the snapshot see
`409 epoch_changed` on push and go through `/sync/recover`, which reports `already_present` for what
the journal brought back and restores the rest from what they hold (`journal: false`). Sessions,
nodes and invites are inside the snapshot: anything created after it must pair again. If the
restored file cannot be opened or loaded, the response is `500 { error: "restore_failed" }`, the
pre-restore file is moved back and reopened, and nothing has changed; the `pre-restore-*.db` files of
successful restores stay in `backups/snapshots` until an operator deletes them.

## Backups

Contracts §31, plan 5.3 (`src/backup/`). The backup profiles on the server itself: `journal` (the
export above), `snapshot`, `full` and `keys`.

- **Nightly snapshot.** A task that ticks every 5 minutes (the first tick 45 s after start, which
  is also the catch-up of a night the server was down for) takes one snapshot a night at 02:00 on
  the wall clock of the oldest live site's timezone (the server's own without a site). A night is
  its site date: a 02:00 that happens twice when clocks go back is taken once (its first instant),
  a 02:00 that does not exist when clocks go forward runs at the first instant after the gap
  (`schedule.ts`). It is skipped when any snapshot (Backup now, the macOS app's, a nightly one) is
  newer than 20 hours. `VACUUM INTO backups/snapshots/.auto-<iso>.db.partial`, renamed to
  `auto-<iso>.db` (every snapshot, manual ones too, is written under a temporary name), then
  `auto-<iso>.json` = `{ file, created_at (ISO), instance_id, epoch, seq_high, schema_version,
  server_version, sha256, size }`, then only the newest 14 `auto-*` stay (with their manifests);
  manual and `pre-restore-*` snapshots are never pruned. A failure is logged, shown in Settings →
  Server (`last_snapshot_error`) and retried an hour later. Nothing runs while a restore swaps
  the database. The night handled last is kept in `backups/state.json`, so a restart does not take
  a second one.
- **Copies (`full`).** With a folder set (`PUT /api/admin/backup/target`), right after the nightly
  snapshot and at most hourly, `copier.ts` mirrors into `<folder>/LineKeeper Up Backups/<instance
  id>/` the macOS app's layout: `snapshots/` (the newest 14 by time with the nightly manifests;
  older ones there are deleted; `pre-restore-*` not copied), `journal/<epoch>/<day>.jsonl` (copied
  again when the size differs; days deleted at home stay), `blobs/` (content-addressed, only what
  is missing, never `tmp/`), `audit/audit.db` (`VACUUM INTO` through the live connection, only when
  `audit.db` or its WAL changed since the copy), `manifest.json` (`{ attachments, audit_log,
  copied_at, instance_id, keys_included: false, newest_snapshot, snapshots }`) and `README.txt`.
  Every file goes to `.<name>.partial` beside its target first and is renamed. One copy at a time:
  `backups/.copy.lock` is a `flock` (bun:ffi into libc) on macOS and Linux — the very lock of the
  macOS app's copier, released by the kernel however the process ends — and an exclusive-create
  file holding the owner's pid on Windows (a file whose pid no longer runs is stale and taken
  over). A busy lock skips the round. The result goes to `backups/state.json` and the log.
- **Keys file.** `POST /api/admin/backup/keys` and `lkup backup --profile keys`: `LKUPKEYS1\n` +
  JSON `{ kdf: { name: "scrypt", N: 32768, r: 8, p: 1, salt }, cipher: { name: "aes-256-gcm", iv,
  tag }, data }` (base64; the passphrase NFKC-normalised; `node:crypto`), `data` decrypting to
  `{ instance_id, created_at, files: { "instance.key", "ca.key", "ca.crt", "config.json" } (base64),
  server_secrets: [{ name, value }] }` (every `server_secret` row but `keys_saved_at`). Decryption
  reads the KDF parameters from the file within bounds (N ≤ 2^20, r ≤ 16, p ≤ 4); a wrong
  passphrase or a changed byte is `bad_passphrase` (GCM), anything else `invalid_keys_file`.
- **CLI** (the server binary). `lkup backup --profile snapshot [--data-dir]` takes the nightly
  snapshot by hand; `--profile full [--to <folder>] [--data-dir]` takes one when none is newer than
  20 hours, then copies (to `--to` or the folder of Settings) under the same lock; `--profile keys
  [--to <file>]` asks for the passphrase twice on a terminal (or `LKUP_KEYS_PASSPHRASE`) and writes
  the file (default `./lkup-keys-<instance>.lkupkeys`), recording `keys_saved_at` and the audit
  event. `lkup restore-keys <file> [--data-dir] [--force]` decrypts and writes the four files
  (each under a temporary name, `0600`, `ca.crt` `0644`); it refuses while `server.pid` names a live
  process, refuses a data directory whose `config.json` is another instance's unless `--force`
  (the replaced files move to `keys-replaced-<iso>/`, never deleted), and upserts the server
  secrets into `lkup.db` when that database belongs to the same instance. The data directory is
  `--data-dir`, else `LKUP_DATA_DIR`, else the installed server's (`%ProgramData%\LineKeeper Up`,
  `/var/lib/lkup`, `~/Library/Application Support/lkup`) when it holds a `config.json`, else what
  `lkup serve` would pick. Run as root on Linux, the commands give what they create in the data
  directory to its owner (the `lkup` user), so the service can still open its files.

## Run

The binary is the `lkup` CLI of `@lkup/cli` with `serve` wired to this server (plan 5.1,
contracts §14): `src/index.ts` is a thin `main()` calling `runCli(argv, io, { serve: startServer,
version })`; `src/serve.ts` holds `startServer(io)`, which resolves when the server stops.
`lkup-server-<target> serve|status|version|--help` all work; no subcommand means `serve`.
`backup --profile snapshot|full|keys` and `restore-keys` run here too (`CliOptions.backup` /
`restoreKeys`, `src/backup/cli.ts`; see "Backups"); `backup --profile journal`, `restore`,
`migrate` and `pair` are still the phase-0 stubs (exit 2); `trust export` and `trust install` are real
(contracts §51; `tools/cli/README.md`).

```sh
bun run --filter @lkup/server dev        # bun --watch src/index.ts (= lkup serve)
bun run --filter @lkup/server start      # bun src/index.ts
bun apps/server/src/index.ts status      # the health readout of a running server
curl -k https://127.0.0.1:8420/api/health
```

Point `LKUP_WEB_DIR` at `apps/web/dist` to serve a local web build from source. For a stand with a
known invite: `LKUP_DATA_DIR=/tmp/lkup LKUP_FIRST_INVITE=AAAA-BBBB bun run --cwd apps/server start`.

## Build

```sh
bun run build:web                                            # apps/web/dist (embedded into the binaries)
bun run build:server                                         # all five targets
bun run build:server -- --target bun-darwin-arm64            # one target
```

Output: `apps/server/dist/lkup-server-<target>[.exe]` for `bun-linux-x64`, `bun-linux-arm64`,
`bun-windows-x64`, `bun-darwin-arm64`, `bun-darwin-x64`. The build injects `VERSION` via `--define`,
minifies, disables sourcemaps and embeds `apps/web/dist` through the generated
`src/embedded-web.gen.ts` (restored to its empty stub after the build). On macOS the darwin binaries are
re-signed ad hoc because Bun's rewritten Mach-O signature does not validate on Apple Silicon.

## Smoke

```sh
bash apps/server/scripts/smoke.sh apps/server/dist/lkup-server-bun-darwin-arm64
pwsh apps/server/scripts/smoke.ps1 -Binary apps/server/dist/lkup-server-bun-windows-x64.exe
```

Runs `<binary> --version` (must equal `VERSION`), starts the binary with a temporary `LKUP_DATA_DIR`
and `LKUP_FIRST_INVITE`, polls `/api/health` (TLS verification off), checks the contract fields,
that `version` equals `VERSION` and that `min_client_version` is the last key, runs
`<binary> status --url ...` against it (exit 0, the health readout), checks that an old client gets
`426`, pairs with the invite, and when `bun` is on the PATH runs `scripts/smoke-sync.ts` (pair a
node with real keys, push one work order, pull it back, open the WebSocket), then stops the process.
`LKUP_PORT` overrides the port. `bun apps/server/scripts/smoke-sync.ts <url> <invite>` also works
against a running server.

## Tests

`bun run test` (vitest on Node; `bun:sqlite` is unavailable there, so the better-sqlite3 driver is
exercised; `src/sync/*.test.ts` drive the runtime through `app.request()` with `ClientNode`s of
`@lkup/sync`). `bun run typecheck`, `bun run lint`. The WebSocket route exists only under Bun and is
covered by the smoke script.
