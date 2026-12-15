# e2e — Playwright smoke tests, the sync stand and the pilot scenarios

Plan 5.9 and 6 (phase 1), contracts §5 and §34. Three kinds of tests against the real server from
`apps/server`:

- **Smoke** (`tests/*.spec.ts`, project `chromium`): the web shell, i18n, `/trust`, `/api/health`.
- **Asset import** (`tests/assets-import.spec.ts`, project `assets-import`, after `chromium`): 150
  assets from a generated CSV and the label sheets on the smoke server, once the smoke tests are done.
- **Sync stand** (`tests/sync/`, projects `sync-setup` + `sync`): the ten phase-1 scenarios with
  *emulated nodes* — `ClientNode` from `@lkup/sync` (the same replica / outbox / Needs attention
  the apps use) driven over HTTPS through a small fetch transport. No browser UI is involved until
  track C's `/sign-in` and `/sync` screens exist.
- **Pilot scenarios** (`tests/pilot/`, projects `pilot-setup` + `pilot`): the exit test of phase
  2a (plan 4.3, 6; contracts §34) — eight scenarios, one file each, in real browser contexts beside
  emulated nodes, on a server of their own with `LKUP_DEMO=1`. See "Pilot scenarios" below.

## Running

```sh
bun run build:web                       # once; both projects serve apps/web/dist
bun run e2e                             # smoke + stand (the stand skips itself without /api/pair)
bun run --filter @lkup/e2e test:sync    # the stand alone (its setup project runs first)
cd e2e && npx playwright test --project=sync --reporter=line   # same, with skip reasons
cd e2e && ./node_modules/.bin/playwright test --project=pilot --workers=2   # the eight pilot scenarios
```

Never `bunx playwright` from the repository root (a second copy of `@playwright/test`); run the
binary of `e2e/` from `e2e/`.

Environment:

| Variable | Effect |
|---|---|
| `E2E_TARGET=preview` | `vite preview` instead of the server; `/api/*` tests and the stand skip |
| `LKUP_E2E_SYNC_URL` | use a server you started yourself for the stand (`https://host:8421`) |
| `LKUP_E2E_FIRST_INVITE` | the invite code that server was started with (default `E2EA-ADMN`) |
| `LKUP_E2E_PILOT_PORT` | the pilot server's port (default `8422`) |
| `LKUP_E2E_PILOT_RESTORE_PORT` | scenario 5's own server (default: the pilot port + 1) |
| `LKUP_E2E_PILOT_INVITE`, `LKUP_E2E_PILOT_RESTORE_INVITE` | their first invites (`PILT-ADMN`, `RSTR-ADMN`) |
| `LKUP_E2E_SF_PORT`, `LKUP_E2E_SF_INVITE` | the two-step sign-in server's port and first invite (`9336`, `SFAC-ADMN`; contracts §121) |
| `LKUP_E2E_SSO_PORT`, `LKUP_E2E_SSO_INVITE` | the single sign-on server's port and first invite (`9450`, `SSOA-ADMN`; contracts §120) |

The `second-factor` project (`tests/second-factor.spec.ts`, contracts §121) has a server of its own, because the
policy for two-step sign-in is the whole organization's: a manager, a technician and a second manager sign in
with a password and an authenticator's codes (computed in `tests/totp.ts` from the key the page shows; the code of
the next step is good at once, so nothing waits 30 seconds). Its flows are serial and spend the per-session budget of
5 wrong proofs in 5 minutes on purpose (a wrong first code of a set-up counts in it too) — see the comment at the top
of the spec before adding a wrong password or a wrong code to an earlier flow.

The `sso` project (`tests/sso.spec.ts`, contracts §120) has a server of its own too, because the provider and
«required» are the whole plant's. `beforeAll` spawns `bun apps/server/scripts/fake-idp.ts` — a fake OpenID
provider over TLS on an ephemeral port (a CA and a leaf for 127.0.0.1 made with `certs.ts`, the unit tests'
`createFakeIdp` for the protocol; nothing on disk). It prints one line of JSON (`issuer`, `ca_pem`, the client id
and secret); the administrator pastes the CA into Settings → Sign-in, and each scenario queues the next identity
with `POST /_test/next`. The process ends with the spec (SIGTERM; it also stops when its stdin closes, so a
crashed run leaves nothing behind). Run: `tools/lock.sh sso ./node_modules/.bin/playwright test --project=sso`
from `e2e/`.

Servers are started by `playwright.config.ts`, each with a fresh temporary data dir:
`https://127.0.0.1:8420` for the smoke project, `https://127.0.0.1:8421` with
`LKUP_FIRST_INVITE=E2EA-ADMN` for the stand, and for the pilot scenarios `https://127.0.0.1:8422`
(`PILT-ADMN`, `LKUP_DEMO=1`) plus `https://127.0.0.1:8423` (`RSTR-ADMN`, no demo plant) for pilot
scenario 5.
Separate on purpose: scenarios 4, 5 and 8 of the stand and pilot scenario 5 restore the database in
process, which would break tests running at the same time on that server. The stand runs in one
worker (`fullyParallel: false`, `workers: 1` on the `sync` project) because every scenario file shares
that server; each file builds its own people (`Manager s01`, ...) so their work orders never mix.

Temp files: a run keeps everything in one directory of its own, `$TMPDIR/lkup-runs/<pid>-…`
(`tools/run-tmp.ts`): the servers' data under one `lkup-e2e-*` directory (a folder per port),
Chromium's profiles, the specs' own temp directories. The runner removes it when the run ends,
passed or failed; what a killed run leaves is swept by the next `tools/lock.sh` or gate.

The `sync-setup` project pairs the first admin with the one-time invite and saves the node (keys +
session) to `test-results/sync-stand/admin.json`; the scenario files resume it. Playwright wipes
`test-results/` at the start of every run, so a stale token never survives. While the server answers
`404` on `POST /api/pair` (the phase-0 stub), setup and every scenario skip with the reason
`server without /api/pair yet (track A not merged)`.

`tools/ci-local.sh` picks four free ports in a row from 8420 (smoke, stand, pilot, restore); on
a shared Mac pick your own set, e.g. `LKUP_E2E_PORT=8580 LKUP_E2E_SYNC_PORT=8581
LKUP_E2E_PILOT_PORT=8582` (the restore server then takes 8583).

## Pilot scenarios (contracts §34)

The exit test of phase 2a: each file names its criterion of plan 4.3 in its `test.describe` title.
The `pilot` project runs two workers side by side (`workers: 2`, 40–60 s on this
Mac with the demo plant, most of it p1); every scenario makes its own people through the admin API (`POST /api/admin/people`, an
invite each) and its own data through sync nodes of those people, tags names and codes with its
run (`P4-<time>`), and never reads "the first" of anything — so it neither breaks its neighbour
nor depends on the demo plant of contracts §33, which `LKUP_DEMO=1` seeds once track S has merged.
`pilot-setup` pairs the seeded admin of both servers (`test-results/pilot/*.json`); the scenarios
use that admin only for admin API calls, never for sync writes (two workers share it).

| # | Criterion | Spec | What |
|---|---|---|---|
| 1 | 4.3 item 1 | `p1-assets-import` | a manager imports 150 assets from a CSV with English headers (locations made on the way), the labels page prints all 150 as one document: `window.print` once (stubbed), five Letter pages in the PDF |
| 2 | 4.3 item 2a | `p2-offline-report` | an operator's phone browser in Spanish, offline: Scan with a typed code → the asset from the replica → "Reportar un problema": "La línea está parada", machine stopped, a photo; online: the request (critical, numbered), its photo (bytes too) and an ongoing downtime on the server, the manager's triage lists it with the photo |
| 3 | 4.3 item 2b | `p3-new-phone` | the plant QR read from Settings → Server; a fresh phone browser opens its query on `/connect`, signs in with an invite and shows its first work order in under 60 s; another asks for access and is approved as a technician under Settings → Devices |
| 4 | 4.3 item 3 | `p4-mechanic-offline` | the manual pinned to a machine is kept on the technician's phone; offline: Scan → a new work order on the machine ("Number pending") → the pinned manual opens from the device (same bytes) → Start, Done with cause and action; online: the manager's list shows it done and numbered within a minute, one work order and each op once on the server |
| 5 | 4.3 item 7 | `p5-restore` | on its own server (`RESTORE_URL`): the journal lag on Settings → Server, Restore… with the journal loses nothing and keeps the numbers; without it the page's "After the restore" names the known gap until the device that holds it returns |
| 6 | 4.3 item 9 | `p6-server-health` | Settings → Server: version and health, the journal, the nightly snapshot, the copy folder (set through the page, or the API on a Mac) and its first copy, "Recovery keys have never been saved"; the keys file saved and decrypted here (§31 format), its CA = the fingerprint of `/api/health` |
| 7 | 4.3 item 10 | `p7-desktop-web` | `/trust` downloads the CA (the pinned key) and has the instructions for five systems; a work order edited and commented offline goes out on reconnect; `/scan` without `BarcodeDetector` offers only the code field, which opens the asset |
| 8 | 4.3 item 11 | `p8-operator-isolation` | an operator gets no other request, work order or site-2 document through bootstrap, pull (real and forged cursor), `/blobs` (a site-2 revision, another person's photo, also `?token=`), export (every dataset, `everything.json`) and every admin endpoint; positive controls for their own photo, their site's manual and a manager's export |

Gotchas of the pilot:
- **Offline steps stay inside the SPA** (`page.goto` fails offline): the tab bar, the asset page's
  links and the forms' own navigation. The operator and the mechanic use a phone viewport so the
  tab bar with Scan is there.
- **Headless Chromium on macOS has `BarcodeDetector`**: `/scan` then opens the camera dialog by
  itself; the scenarios close it before typing the code (p7 removes the detector on purpose).
- **Scenario 5 restores in process**, so it has a server of its own; its two tests are serial.
  That server has no demo plant: the demo's overdue sweep runs 30 s after start and commits
  notifications (and PM runs work orders) on their own clock — between the numbered operations the
  scenario loses and gets back, they would be extra gaps. The admin's browser brings back what it
  holds by itself after a restore, so the known gap is an operation of a site the admin is not a
  member of.
- **The demo plant slows the web client's sync rounds** (p1): about 0.6 s a round with a
  1,500-record replica, a few ops each, so the import's 281 ops take 35–70 s to be confirmed
  (8 s on an empty plant); the scenario gives it three minutes.
- **`restore` notice**: the page keeps it because the settings gate holds the admin's role while
  the replica is emptied for the new epoch (`RoleGate`, apps/web).

## Smoke tests and the session

The shell shows `/sign-in` for every route but `/sign-in`, `/trust`, `/connect`, `/probe` and
`/report` until a session exists (plan 5.8). The smoke project therefore has its own setup:
`tests/smoke.setup.ts` pairs the seeded admin of the 8420 server with its fixed first invite
(`SMOKE_INVITE` in `tests/smoke-env.ts`, `SMOK-ADMN`, env `LKUP_E2E_SMOKE_INVITE`) and saves the
node under `test-results/smoke/admin.json`; `signIn(page)` in `tests/helpers.ts` mints a fresh
invite for that person (`POST /api/admin/invites`) and signs the page in through the real
`/sign-in`, which pairs the browser's own node key with `POST /api/pair`. In preview mode
(`E2E_TARGET=preview`) there is no server and `signIn` falls back to `fakeSession` (a token in
localStorage and a mocked `GET /api/session`). `LKUP_E2E_PORT` moves the smoke server when 8420 is
taken and `LKUP_E2E_SYNC_PORT` moves the stand's own server off 8421 (two checkouts running e2e at
once each pick a pair); `LKUP_E2E_SYNC_URL` points the stand at a server you started yourself.

## Files

| File | What |
|---|---|
| `playwright.config.ts` | projects `chromium`, `assets-import`, `sync-setup`, `sync`, `pilot-setup`, `pilot`, `webhooks`, `automations` and the specs' own; the servers |
| `tests/webhooks.spec.ts`, `tests/webhook-sink.ts` | contracts §116: the webhook form, a test event, a delivery with its signature, a retry, Send again, Pause / Resume, Rotate, Slack; the sink is a `node:http` receiver on an ephemeral port that records requests and can answer a failure (`failWith`) |
| `tests/helpers.ts` | `serverOnly()` for the smoke tests in preview mode |
| `tests/sync/env.ts` | port 8421, `SYNC_URL`, `FIRST_INVITE`, the admin file path |
| `tests/sync/types.ts` | request/response shapes from contracts §2 and the sync README |
| `tests/sync/policies.ts` | the client's `PolicyRegistry` = `schemaRegistry()` from `@lkup/sync` |
| `tests/sync/stand.ts` | request context (`ignoreHTTPSErrors`), typed calls (every call sends `X-Lkup-Client` = the repo `VERSION`, contracts §7), `standOrSkip()` |
| `tests/sync/node.ts` | `EmulatedNode`: `ClientNode` + transport (`pair`, `push`, `pull`, `bootstrap`, `recover`, `session`, blobs; push and pull carry `X-Lkup-Unsynced`, contracts §10) + `syncOnce()` |
| `tests/sync/admin.ts` | first admin, people, invites, node pairing per role, nodes list and forget device, journal, snapshot, restore |
| `tests/sync/world.ts` | the phase-1 world (seeded org/site + manager, technician, operator), payload builders for the real shapes, `syncAll`, `expectConverged`, `useWorld()` |
| `tests/sync/setup.ts` | the `sync-setup` project |
| `tests/sync/helpers.spec.ts` | the stand's own checks (builders vs Zod, registry, WebCrypto); no server needed |
| `tests/sync/s01..s08-*.spec.ts` | scenarios 1–8 |
| `tests/sync/s11-forget-device.spec.ts` | phase-1 tail (contracts §10): forget device, `X-Lkup-Unsynced` on `GET /api/admin/nodes` |
| `tests/sync/operator-endpoints.spec.ts` | "an operator gets nothing that is not theirs on any endpoint" (every release) |
| `tests/sync/browser.ts` | browser contexts on the stand's server signed in through `/sign-in`, typed wrappers for the app's test hook (`window.__lkup`) |
| `tests/sync/s09-signout-queue.spec.ts`, `ui-needs-attention.spec.ts` | scenario 9 and the UI parts of 2 and 3 in real browser contexts |
| `tests/pending-devices.spec.ts` | pending devices (contracts §26): a fresh browser context asks for access from `/sign-in` without an invite, keeps waiting across a reload, the smoke admin approves it as a new technician under Settings → Devices, and the asking browser lands signed in with that role (one `POST /api/pair/request` from 127.0.0.1: the limit is 5 per 10 minutes per address) |
| `tests/downtime.spec.ts` | categories and downtime (contracts §28, §29): an asset category from Settings on a new asset; a request with the machine stopped puts the asset down, Accept and Done with "Machine is running again" end the stop, and the asset's History shows it with its duration after a reload |
| `tests/custom-roles.spec.ts` | custom roles (contracts §118) on the pilot server, project `custom-roles`: an admin makes «Technician without parts» in Settings → Roles and gives it to Tom on his Person page; Tom's browser loses Use a part… after its sync, an old-style client's direct consumption is refused `role_switch_off: use_parts`, ticking the switch gives both back, Remove role names Tom; a station: the technician who holds the role finds no Use a part…, a plain one does |
| `tests/automations.spec.ts` | automations (contracts §119) on the pilot server, project `automations` (a site of its own): the admin adds Route requests from the preset (a line with a child machine, the category Electrical, notify its responsible technician); an operator's phone files a request on the child and the request gets the category within seconds, the technician's bell says «…: new request REQ-…», the request's History says «Server · rule …», the rule's run log has one Done run; Line is down with a template makes a work order on the child, linked to the stop, which a rule on new work orders leaves alone; Request waits (5 min) says «Watching 1» for a new request and «Watching 0» once the manager accepts it (firing is the unit tests') |
| `tests/pilot/env.ts` | the pilot server and scenario 5's (ports, first invites, the admin files) |
| `tests/pilot/setup.ts` | the `pilot-setup` project: pairs both seeded admins |
| `tests/pilot/pilot.ts` | the rig: `usePilot(tag)`, people and invites through the admin API, `nodeFor` / `pairPerson` (emulated phones), `browserFor` (a signed-in profile, `PHONE` viewport), `pinManual`, `pngBytes`, `asset` |
| `tests/pilot/p1..p8-*.spec.ts` | the eight scenarios (table above) |
| `tests/work-orders.spec.ts` | the technician's first task (contracts §19): a work order pushed as the smoke admin's node, Mine on `/work-orders`, Start and Done from the sticky bar, `done` + two transitions on the server; a 390 px variant for the bar above the tab bar (serial: both tests push as one node) |

## Scenarios (plan 6, row "1 Sync prototype")

State on 2026-09-25: every scenario below marked "written" was run end to end through this stand
against the real engine — `Authority` + `ClientNode` from `@lkup/sync` with track B's adapter
(`schemaRegistry`, `schemaWriteCheck`, `schemaReadPredicate`, `membershipActorHook`) — behind a
throwaway in-memory HTTP shim of contracts §2 (kept out of the repo): 16 passed. Against the
phase-0 server they skip; when track A lands they run for real.

| # | Spec | State |
|---|---|---|
| 1 | `s01-offline-edits` — both orders, one conflict note on `title` | written, skips until `/api/pair` |
| 2 | `s02-permission-revoked` — (2a) reassign → operator forgets; (2b) membership deleted → forget + Needs attention | written, skips |
| 3 | `s03-stale-transition` — rejected by `transitionError`, retry with `on_hold` + `hold_reason`, discard path | written, skips |
| 4 | `s04-restore-with-journal` — snapshot, wait for the export, restore in process, nothing lost | written, skips |
| 5 | `s05-restore-without-journal` — the tail returns from the nodes, numbers and order, `known_gaps` 2 → 0 | written, skips |
| 6 | `s06-operator-isolation` — pull, bootstrap, blob 404/200, assign/unassign with comment + photo | written, skips |
| 7 | `s07-crash-between-commit-and-response` — same receipt, one log entry, confirmed once | written, skips |
| 8 | `s08-recover-mixed` — accepted + rejected + unsent through recover | written, skips |
| — | `operator-endpoints` — bootstrap, pull, forged cursor, blobs, admin API, no session, cannot create a WO | written, skips |
| 9 | `s09-signout-queue` — A queues a change offline, signs out with Keep for later; B on the same profile sees neither; A returns, the op goes | written, browser |
| 2/3 UI | `ui-needs-attention` — the refused transition on `/sync` with its reason, View, Retry with on_hold, membership deleted → forget + Discard | written, browser |
| 10 | two real phones over HTTPS (`/probe`, contracts §4) | the owner's; nothing here |
| 11 | `s11-forget-device` — admin forgets a paired phone: its next pull is `403 node_forgotten`, pairing again with the same key (or id) is refused, a fresh identity with a new invite works, `GET /api/admin/nodes` shows `last_unsynced` from the header | written |

## Assumptions beyond the contract (for the integrator to reconcile with track A / B)

Endpoints and codes are taken verbatim from `docs/PHASE1_CONTRACTS.md` §2 and
`packages/sync/README.md`. Where they are silent, the stand assumes:

- [ ] **`POST /api/pair` on a body without `code`/`node` answers `400`**, not `404` — that is how
      `Stand.unavailableReason()` tells a real server from the phase-0 stub.
- [ ] **`POST /sync/push` without `epoch`** is accepted from a node that never bootstrapped (the
      transport omits the field when `client.epoch` is null; all scenario nodes bootstrap first).
- [ ] **`GET /sync/pull` 409 bodies** carry `{ code }`; on any 409 the node bootstraps (and recovers
      when the epoch moved). A pull `since=0` with a valid cursor returns the current epoch's log.
- [ ] **Admin endpoints answer `403`** to a non-admin session (`operator-endpoints`), `401` without one.
- [ ] **`POST /api/admin/restore { journal: true }`** returns `replayed` = every journal entry past
      the snapshot's `seq_high` (accepted and rejected), and `restored_seq >= snapshot.seq_high`.
      After a restore the admin session (paired in setup) and every node paired *before* the
      snapshot keep working — `node` and `session` are server-only tables restored from the
      snapshot, so the scenarios pair all nodes before taking one.
- [ ] **A replayed op is a duplicate for the log**: re-pushing it after a journal restore answers
      with the receipt the replay gave it in the new epoch (same hash and result), `seq_high` unchanged (s04's "every op present").
- [ ] **`POST /api/admin/people`** takes the seeded site's id in `site_id`; the seeded org and site
      are read from the admin's bootstrap (`org`, first non-deleted `site`).
- [ ] **Membership deleted → the person has no site**: s02b expects the next pull to still answer
      (with `forget`) rather than `403 actor_unknown`, and the queued edit to be rejected with the
      matrix's reason (`work_order row is outside the actor's sites`, possibly prefixed). If track A
      answers 403 for a person without memberships, the scenario should move the membership to a
      second site instead (like scenarios.test.ts).
- [ ] **Reasons** are the matrix's own strings, matched with `toContain` so a server prefix would
      not break them: `transitionError(...)` from `@lkup/schema`, `work_order row is outside the
      actor's sites`, `operator may only update work orders assigned to them`,
      `operator may not create work orders`.
- [ ] **Blob upload**: `PUT /blobs/:sha/chunks/:index` with `Content-Type: application/octet-stream`
      answers 2xx, `POST /blobs/:sha/complete { size, mime }` answers 2xx; `GET` returns the bytes
      with the recorded `Content-Type`; `HEAD` follows `GET`'s status. `GET /blobs/:sha?token=`
      (§4 amendment) obeys the same visibility; a bogus token is `401`.
- [ ] **Journal export** catches up within 15 s (`Admin.waitForJournal`); `lag_ops` is 0 afterwards.
- [ ] **`GET /api/health`** carries `epoch` (it does since phase 0) — s04 checks it moved.
- [x] `clientPolicies()` returns track B's `schemaRegistry()` from `@lkup/sync` (merged 2026-09-25);
      the merge never notes conflicts on `created_at`/`updated_at`, and `ClientNode.localWrite`
      fills the timestamps the builders also set.
- [ ] **A person without memberships** keeps their role and loses every site
      (`membershipActorHook` in `@lkup/sync`); the server must derive actors the same way for s02b.
- [ ] `e2e/package.json` gained `@lkup/schema` and `@lkup/sync` as workspace devDependencies;
      `bun.lock` was not committed — run `bun install` after the merge and commit the lockfile
      (CI installs with `--frozen-lockfile`).

## Gotchas

- **Browser scenarios write through `window.__lkup`** (`apps/web/src/sync/test-hooks.tsx`): phase 1
  has no work order form, so `tests/sync/browser.ts` enables the hook with
  `localStorage["lkup.test_hooks"] = "1"` before the app loads and calls the provider's own
  `write`; everything else (badge, sign-out dialog, `/sync`, Needs attention) is the real UI. Each
  person gets a browser context of their own (own OPFS, own node key); scenario 9 deliberately
  reuses one context for two people. `context.setOffline(true)` blocks fetch and the live channel,
  so navigate in-app (`goToSyncPage`) while offline — `page.goto` would fail.

- **Self-signed TLS**: the stand uses Playwright's `request.newContext({ ignoreHTTPSErrors: true })`
  (an `APIRequestContext`), not Node's `fetch`, so no `NODE_TLS_REJECT_UNAUTHORIZED` hack is needed
  and the same context works for HTTP when `LKUP_E2E_SYNC_URL` points at a plain server.
- **Node WebCrypto**: `generateKeyPair()` from `@lkup/sync` needs Ed25519 in `crypto.subtle` —
  Node 24 has it; Playwright runs the tests under Node, not Bun.
- **Workspace imports**: `@lkup/sync` and `@lkup/schema` are symlinked into `e2e/node_modules`
  (isolated linker); Playwright transpiles them because the real path is outside `node_modules`.
- **One worker, fixed order**: scenario files run alphabetically in one worker on one server.
  Restores (s04, s05, s08) create new epochs for everybody; every later file starts with a fresh
  admin object and freshly paired nodes, so that is harmless — but a file must never keep a node
  from another file.
- **The admin node holds everything**: after a restore without journal, an admin `syncOnce()` would
  bring the whole tail back by itself. s05 keeps the admin off the sync loop until the three
  person nodes have recovered (`admin.states()` is a raw bootstrap and does not count).
- **`updated_at` is required on every update payload** (`WorkOrderUpdateSchema`); `localWrite`
  fills it and the builders (`patch()`) set it too. Payloads never carry `id`: the row id is
  `op.entity_id` (contracts §1). Admins see work orders only on their own sites, like everyone
  else (`canRead`), so s05 gives the admin a membership on site 2 before comparing projections.
- **Real clocks**: the in-process scenarios advance a manual clock; here a `sleep(5)` between two
  writes makes the second HLC strictly later, which scenarios 1, 3 and 8 rely on.
