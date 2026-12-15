# @lkup/web

The LineKeeper Up web app: React 19 + Vite 7 + React Router 7 (data router), installable as a PWA and
served by `apps/server` from `apps/web/dist`. The same bundle is loaded by the Capacitor apps.
Phase 0 ships the shell and the 2a screen list as placeholders (plan 4.2, 5.8).

## Scripts

| Script | What it does |
|---|---|
| `bun run dev` | Vite dev server on http://127.0.0.1:5173; `/api` is proxied to `https://127.0.0.1:8420` with `secure: false` (the server's own CA) |
| `bun run build` | production build to `dist/` — `index.html` at the root, hashed files under `dist/assets/` (fonts, CSS, JS, one chunk per locale) |
| `bun run preview` | serves `dist/` on http://127.0.0.1:4173 (used by `E2E_TARGET=preview`) |
| `bun run typecheck` | `tsc --noEmit -p tsconfig.json` |
| `bun run test` | vitest in jsdom |
| `bun run i18n:extract` | updates `src/locales/{en,es}/messages.po` from the macros in `src/` |
| `bun run icons` | rasterises `public/icons/icon.svg` to the 192 / 512 px PNGs (macOS `qlmanage`; the PNGs are committed) |

## i18n (lingui, EN + ES)

- Strings are written with the macros: `<Trans>` and `useLingui().t` from `@lingui/react/macro`,
  `msg` from `@lingui/core/macro`. Never hardcode user-facing text.
- `bun run i18n:extract` writes the catalogs; translate the Spanish `msgstr` entries in
  `src/locales/es/messages.po` (keep `<0>…</0>` tags and `{placeholders}` as they are).
  `scripts/fill-es.py` holds the phase 0 translations as a table and can re-fill the catalog after an
  extract; translators edit the `.po` directly.
- No `lingui compile` step: `@lingui/vite-plugin` compiles a `.po` file when it is imported, so the
  catalogs are compiled at build time (`import("./locales/${locale}/messages.po")` in `src/i18n.ts`).
- Macro transform: `@lingui/babel-plugin-lingui-macro` through `@vitejs/plugin-react` (Babel). The
  SWC plugin was not chosen because it is pinned to specific `swc_core` versions and breaks on
  `@vitejs/plugin-react-swc` upgrades; Babel costs a little build time and nothing else. The plugin
  is passed as a module and the lingui config by path (`vite.config.ts`), so the same config works
  when vitest runs from the repository root.
- Locale choice: `localStorage["lkup.locale"]`, else the browser language, else `en`
  (`src/i18n.ts`). The switch is in the top rail; `<html lang>` follows it.

## Sync (phase 1, plan 5.2, 5.10, 5.11)

`src/sync/` is the client side of the sync protocol (`packages/sync/README.md`, contracts §3):

- `transport.ts` — `SyncTransport` (`push`, `pull`, `bootstrap`, `recover`) is the small interface
  the loop needs; `SessionTransport` adds `pair`, `session`, `signOut`. `HttpSyncTransport`
  implements both over `fetch` with `apiUrl()` and the bearer token from `lib/session.ts`; HTTP
  401/403/409 become `SyncError { status, code }` with the server's `code`
  (`epoch_changed`, `cursor_unknown`, `invite_used`, …). `in-process.ts` is the same interface over
  an in-process `Authority` for tests and the e2e stand.
- `loop.ts` — `SyncLoop`: one round = push the whole outbox, then pull since `confirmed_seq` with
  the cursor; `epoch_changed` / `cursor_unknown` / an unknown epoch in the bootstrap →
  `detectEpochChange` → `POST /sync/recover` → bootstrap again. Concurrent `syncNow()` calls share
  one queued round. Live hint: a WebSocket on `/sync/ws?token=`, then `EventSource` on
  `/sync/sse?token=` with the same frames, then a 30 s timer as the last resort; the loop runs while
  the page is visible and again on `online`. `state` exposes `lastSyncAt`, `pending`, `live`
  (`ws` / `sse` / `polling` / `off`), `lastError`, `epoch`, `lastRecovery`. The loop takes any
  `SyncNode` (`ClientNode` or `PersistentClientNode`) and needs no browser globals.
- `context.tsx` — `SyncProvider` opens the client database (`@lkup/db-client`, OPFS in a worker,
  memory fallback) with the outbox cipher, loads the `PersistentClientNode`, confirms an existing
  token with `GET /api/session`, and runs the loop; `useSync()` gives pages the state, the node and
  the actions (`signIn(code)`, `signOut(mode)`, `syncNow`, `write`, `retry`, `discard`,
  `checkConnection`) plus the tails below (`updateRequired`, `locked`, `offlineLimitS`,
  `clockOffsetMs`, `forgottenNotice` / `dismissForgottenNotice`, `pendingCount()`).

### Phase-1 tails (docs/PHASE1_CONTRACTS.md part II)

- **Client version gate (§7)** — `src/lib/version.ts` exports `CLIENT_VERSION`, the repo `VERSION`
  injected by the Vite `define` `__LKUP_VERSION__` (`vite.config.ts`; vitest merges the same
  config). `authHeaders()` adds `X-Lkup-Client` to every request (pair, session, sync, blobs), the
  live channels append `&v=`. A `426 client_too_old` stops the loop (`onClientTooOld(min)`,
  `lastError = "client_too_old"`), `fetchHealth()` compares `min_client_version` with the app and
  tells `onUpdateRequired` listeners; the provider exposes `updateRequired` and the shell gate
  (`RequireSession`) shows **Update required** (`shell/UpdateRequired.tsx`: reload on the web,
  the stores on the phones) instead of the content — `/connect`, `/trust`, `/probe` stay reachable.
- **Clock correction (§8)** — `src/sync/clock.ts` `CorrectedClock`: `now() = Date.now() + offset`,
  the offset of the lowest-RTT sample among the last eight `X-Server-Time` responses
  (`HttpSyncTransport` option `onServerTime(serverMs, sentAt, receivedAt)`), persisted in
  `localStorage["lkup.clock_offset_ms"]`. The provider gives it to the node, the loop and
  `last_contact_at` unless a test injects `runtime.clock`. `/sync` says "Device clock is N min
  off" past five minutes.
- **Offline limit (§9)** — `PairResult` / `SessionInfo.offline_limit_s` goes to
  `meta.offline_limit_s`; every successful authenticated response (pair, session, push, pull,
  bootstrap, recover — the provider wraps whatever transport it has) stamps `meta.last_contact_at`
  with the corrected time. `locked` = signed in, a limit > 0 and no contact for longer than it;
  the gate shows **Sign in online to continue** (`shell/OfflineLocked.tsx`) with "Check
  connection" (`GET /api/session`; a 401 signs out), `write()` / `retry()` throw
  `OfflineLockedError` (`offline_locked`), the queue is kept, the loop keeps running and the first
  contact unlocks. A database without `last_contact_at` (from 0.2.0) is not locked.
- **Forget device (§10)** — push and pull carry `X-Lkup-Unsynced` (`node.unsyncedCount()`: the
  active queue plus sealed ones). A `403 node_forgotten` from any call makes the provider stop
  the loop, `node.wipe()`, `keyStore.removeAll()`, clear the session token, set
  `localStorage["lkup.forgotten_notice"]` and reopen the runtime on the same database (a new node
  id and key pair); `/sign-in` shows "This device was removed by an administrator. Its local data
  was erased." until the next sign-in.
- **Retention (§11)** — `node.prune()` runs at open and once a day from the provider
  (`RETENTION_MS` = 180 days from `@lkup/db-client`); a `409 log_pruned` on pull bootstraps like
  `cursor_unknown`.
- **Outbox encryption (§12)** — `src/sync/keys.ts`: `PersonKeyStore { getOrCreate, remove,
  removeAll }` as `IndexedDbKeyStore` (web: non-extractable AES-GCM `CryptoKey`s in IndexedDB
  `lkup-keys`, store `keys`), `SecureStorageKeyStore` (native: 32 raw key bytes in
  `@aparajita/capacitor-secure-storage` under `lkup.person_key.<person_id>`, imported
  non-extractable on use; the plugin is loaded lazily so the web chunk never carries it) and
  `MemoryKeyStore` (no IndexedDB: jsdom, old WebViews). `outboxCipher(keyStore, hasSealedRows)` is
  what `openClientDb({ cipher })` gets; a person's key is created on their first sign-in on the
  device. A key is never replaced: reading uses `get` (never makes one), and a write makes a key
  only while the database holds nothing sealed for that person — a locked iPhone's Keychain answers
  "no such item", and replacing the key then orphaned the queue (30.09). New native keys are stored
  "after first unlock" so background sync can seal its receipts. `/sync` shows how many unsent rows
  another key holds (`storage.unreadable`; confirmed ops the server holds are not counted).
- **Background sync (§13)** is the mobile track's `src/sync/background.ts`; the provider offers it
  `syncNow()` and `pendingCount()`.

Screens: `/sign-in` pairs this browser's node key with `POST /api/pair` (invite code) and signs the
person in on the node; the shell shows `/sign-in` for every route but `/sign-in`, `/trust`,
`/connect`, `/probe` and `/report` until a session exists. The top rail has **Sign out** with the
"N unsynced" badge: with a non-empty queue it opens the plan 5.11 dialog — *Sync now*, *Keep for
later* (the queue stays sealed on this device until the same person returns) or *Discard* (asked
twice). `/sync` shows the status board (last sync, pending, live channel, epoch, whether the local
replica is persistent) and **Needs attention**: the ops the server refused, with View, Retry (the
payload as editable JSON; the stale `updated_at` / `at` are dropped and re-stamped) and Discard.

`src/sync/test-hooks.tsx` — `<TestHooks />` (mounted in `main.tsx`) publishes the sync context as
`window.__lkup` (`write`, `retry`, `discard`, `syncNow`, `signOut`, `state`, `node`, and since 2a
`attach`, `uploadBlobs`) **only when
`localStorage["lkup.test_hooks"] === "1"`**, which the Playwright stand sets before the app loads
(`e2e/tests/sync/browser.ts`). Phase 1 has no work order form, so the browser scenarios queue
their changes through it; it exposes nothing the signed-in person cannot already do, and the
server validates every op. Remove the key (or never set it) and the hook does not exist.

Checked by hand in Chromium (Playwright against `vite preview`): the database file lives in OPFS,
the sign-in survives a reload with `/api/session` unavailable (the active person comes from the
persisted meta), and a fresh browser context starts signed out.

### Blob queue (phase 2a, contracts §23)

Photos and documents go through `src/lib/blobs.ts` only (`useAttach`, `useBlobSrc`):

- `attach` (and `useAttach`) hashes the file — a `kind: "photo"` passes through `preparePhoto`
  first: an image over 2 MB becomes a JPEG 0.85 with at most 2048 px on the long side
  (`createImageBitmap` + canvas; unchanged where the browser cannot, e.g. jsdom) — then calls
  `useSync().write(linkOp, { blob: { sha, mime, bytes } })`: the `attachment_link` append and the
  `pending_blob` row (bytes sealed with the person's queue key, §12) in one transaction. It works
  offline and returns `pending: true`; over 25 MB it throws `BlobTooLargeError`.
- The loop (`SyncLoop.uploadBlobs`, `src/sync/loop.ts`) uploads the signed-in person's queued blobs
  after every successful round: `HEAD /blobs/:sha` (present → the row goes), otherwise
  `PUT /blobs/:sha/chunks/:i` (4 MiB) and `POST /blobs/:sha/complete`, then the row goes. A blob
  whose link op is still in the outbox waits (ops first). Passes run beside the rounds, never
  inside them, so a slow photo never holds back an op. A failure is counted on the row
  (`attempts`, `last_error`) and backs off for that blob only: 5 s doubling to 10 min, in memory;
  the `online` event and an explicit Sync now clear it. Background sync (§13) runs a pass after
  its round, and the count it reports to the OS includes queued photos.
- `useBlobSrc(sha)` returns a local object URL while the bytes are queued for the signed-in person
  (one per hash, shared by every component showing it, revoked when the last lets go), then the
  server URL with `?token=`; null without a hash or a session (and for a moment while the queued
  bytes are read). Screens show "Photo will appear when the device is online" for null.
- `/sync` shows **Photos waiting: N** (and the last upload error). The sign-out dialog counts
  queued photos with the unsynced changes: *Sync now* waits for their upload, *Keep for later*
  keeps them sealed with the person's queue (nobody else uploads them), *Discard* deletes them;
  `node_forgotten` wipes them with everything else. The "N unsynced" badge still counts ops.
- Test hook: `window.__lkup.attach({ entity, entity_id, kind, mime, bytes: number[] })` and
  `uploadBlobs()`; `e2e/tests/sync/blob-queue.spec.ts` attaches offline and checks the server
  after `setOffline(false)`.

## Admin screens (plan 4.2, 5.5, 5.8, 5.11)

Organisation, sites, people, invites and devices are managed inside the app, under `/settings`
(reachable from "More" on the phone and the sidebar on the desktop; the navigation design is still
open, see `docs/DESIGN_NAV.md`). Admin only: everyone else sees "Admins only" on these screens and
the plain hub with the Sync (and, on the phone, Connect) links.

- `/settings` — the hub (`pages/SettingsPage.tsx`): Organization · People · Devices cards.
- `/settings/organization` — the org's name and currency; sites (name, code, time zone, locale,
  currency), "Add site". Ordinary sync ops through `useSync().write`; the row shows *Pending*
  until the server confirms it.
- `/settings/people` — everyone from the replica with their role per site, search, "Show
  removed"; "Add person" writes `person.create` then `membership.create` (the id is minted with
  `node.newId()` so the membership can name the person).
- `/settings/people/:id` — profile (`person.update`), memberships (role select →
  `membership.update`, "Remove from site" → delete, "Add to site"), **invites** (`POST/GET/DELETE
  /api/admin/invites`; the code is shown once, large, with Copy; open invites list with Revoke;
  "Create invite" waits until the person is synced), "Remove person" (a dialog, then the soft
  delete of the person and their memberships; never for yourself).
- `/settings/devices` — `GET /api/admin/nodes` (contracts §10): label, kind, person, last contact,
  unsynced ops, state; Revoke and Forget behind dialogs (Forget quotes what the device will lose).
  This browser's own node is marked and cannot be forgotten from itself.

Building blocks: `src/sync/replica.ts` (`useReplica`, `useLive`, `useRecord`, `useRole`,
`usePendingKeys` — the node's *view*, i.e. the replica plus this person's pending ops, recomputed
on the provider's `version`), `src/lib/admin.ts` (`AdminApi` over `fetch` with the bearer token,
`AdminApiContext` so tests inject a fake), `src/pages/settings/shared.tsx` (`AdminGate`,
`AdminTable` — stacks into cards below 600 px — and the sync-state badge), `Dialog` from `@lkup/ui`.
Tests: `src/__tests__/SettingsPages.test.tsx`, `DevicesPage.test.tsx`, `src/sync/replica.test.tsx`,
`src/lib/admin.test.ts` over `src/__tests__/admin-rig.tsx` (an admin on the in-process authority
plus a scripted `fetch`); `e2e/tests/admin.spec.ts` drives the real screens and pairs an emulated
phone with the invite.

## Notifications (contracts §25)

`notification` rows are created by the server only and synced to their recipient alone, so the
screens are plain reads of the replica (`src/lib/notifications.tsx`): `useNotifications` (newest
first), `useUnreadCount`, `useNotificationText` (one line per `kind` from `params`, through lingui —
the text is never stored; the server's texts for Telegram and email in `apps/server/src/sync/notify-texts.ts`
says the same), `notificationHref` (the work order or the request) and `useMarkRead` (a `read_at`
update through `useSync().write`, offline too).

- The shell: the unread count on **More** (`AppShell` `moreBadge`) and a **Notifications** entry at
  the top of the More sheet and of the sidebar's secondary links, with the same count.
- `/notifications` — the list, unread marked; a tap opens the record and marks it read; **Mark all
  read**.
- `/settings/notifications` (admin) — the Telegram bot: paste the token from @BotFather
  (`POST /api/admin/telegram`, checked with `getMe`), its state, turn it off.
- `/settings/my-notifications` (everyone) — **Connect Telegram** (a one-time `t.me` link and its QR,
  polled until the server reports the chat linked), Disconnect, and the per-kind switches of what
  also goes to Telegram.

Tests: `Notifications.test.tsx` (badge, list, tap = read, Mark all read, Spanish),
`NotificationSettings.test.tsx` (both settings screens over a scripted `fetch`).

## Categories, downtime and the asset history (contracts §28, §29)

- `/settings/categories` (manager and up) — the org-wide asset and work-order lists: add, rename,
  delete (the dialog counts the records that use it). `src/lib/categories.tsx`: `useCategories`,
  `CategorySelect` (live categories of a scope; a removed one stays as an option on a record that
  carries it), `useCategoryName` ("Packaging (removed)"). The asset and work-order forms, the
  `/assets` and `/work-orders` filters and the CSV import (`category` / `categoría`, unknown names
  created first) use them.
- Downtime: `src/lib/downtime.ts` (pure: `durationMs`, `overlapMs`, `formatDuration`, `ongoing`,
  `stopPlan` for a stop reported now, `endPatches` / `acceptPatches` — what "running again" and
  Accept write, checked against `canWrite`), `src/lib/downtime-hooks.ts` (the events from the
  replica, a ticking `useNow`, the reasons' wording, the writes). The asset page's Downtime block is
  `src/components/DowntimeBlock.tsx`; the Done sheet's "Machine is running again" is
  `src/components/DoneDowntime.tsx`; `/requests/new` and Accept write through the same functions.
- History: `src/lib/asset-history.ts` — `historySources` is a list of `{ id, build(input) }`; each
  item carries its chip (`group`) and its wording (`label`, a lingui message descriptor), so a new
  source is one more entry. The section is `src/components/AssetHistory.tsx`.

Tests: `lib/downtime.test.ts` (property tests: overlap within the range, never negative, the sum
over a split range = the whole), `lib/asset-history.test.ts`, `__tests__/Downtime.test.tsx`,
`__tests__/Categories.test.tsx`; `e2e/tests/downtime.spec.ts`.

## Routes (phase 2a placeholders)

`/` dashboard, `/assets`, `/assets/:id`, `/work-orders`, `/work-orders/:id`, `/requests`, `/pm`,
`/parts`, `/settings`, `/trust`, `/sign-in`, `/sync`, a 404 page — all inside the shell
(`src/shell/Shell.tsx`);
`/report` is the public anonymous problem report with its own minimal layout and no navigation.

`/trust` (plan 5.3) shows the CA fingerprint from `GET /api/health`, links
`GET /api/trust/ca.crt` (served by `apps/server`) and has collapsible install steps for Windows,
macOS, Linux, iOS and Android.

The footer health widget polls `/api/health` every 30 s and shows version, mode and the short
instance id with a run lamp; when the fetch fails it shows "Server unreachable" with a stop lamp.

## PWA

`public/manifest.webmanifest` (name "LineKeeper Up", `short_name` "LK Up", standalone,
theme `#0e0f11`, background `#ebeae6`), icons in `public/icons/`. There is no service worker yet:
the offline contract (plan 5.10) arrives with phase 1 and the client replica.

## Tests

- `bun run test` — `src/__tests__/LanguageSwitch.test.tsx` renders a page with the switch and
  checks the heading flips to Spanish and back (uses the real compiled catalogs);
  `src/sync/loop.test.ts` runs `SyncLoop` with the in-process transport through scenarios 1, 3, 5
  and 7 of plan 6, the 426 stop and the `log_pruned` bootstrap; `src/__tests__/SyncPage.test.tsx`
  and `SignOutAction.test.tsx` render the Needs attention list and the sign-out dialog over a
  real node on the memory database; `Gates.test.tsx` (Update required, the 72 h lock: locked
  after 72 h, writes refused, queue intact, unlocked by Check connection, a 401 signs out) and
  `ForgetDevice.test.tsx` (a `403 node_forgotten` wipes, clears the session, shows the notice,
  reopens with a new node id) run over the same rig with the test's manual clock;
  `src/sync/clock.test.ts` covers the RTT filter, the persisted offset and a device two hours
  fast whose ops the in-process authority accepts (uncorrected they earn `hlc_drift`);
  `transport.test.ts`, `live.test.ts`, `lib/version.test.ts`, `lib/health.test.ts` and
  `keys.test.ts` cover the headers, `&v=`, the 426 body, the version compare and the key stores
  (the IndexedDB store has no jsdom counterpart and is checked in Chromium by hand).
- End-to-end tests live in `../../e2e` (Playwright): `bun run build:web` first, then
  `bun run e2e` against the real server or `E2E_TARGET=preview bun run e2e` against `vite preview`.
  The shell needs a session: against the server the smoke tests sign in through the real
  `/sign-in` page with a fresh invite each (`tests/helpers.ts` `signIn`); against `vite preview`,
  which has no `/api/pair`, they fall back to a mocked `GET /api/session`. Scenario 9 (sign-out keeps the queue)
  and the Needs attention screen run in real browser contexts on the sync stand
  (`e2e/tests/sync/s09-signout-queue.spec.ts`, `ui-needs-attention.spec.ts`).
