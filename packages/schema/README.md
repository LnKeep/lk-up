# @lkup/schema

Single source of truth for the LineKeeper Up data model: Drizzle tables, Zod payload schemas, embedded
migrations and the permission matrix (write and read). Pure TypeScript; the only runtime
dependencies are `drizzle-orm`, `zod` and `ulidx`. The better-sqlite3 driver is a separate entry
point so web bundles never pull a native module.

```ts
import { TABLES, migrate, canRead, canWrite, parsePayload, nextNumber } from "@lkup/schema";
import { createBetterSqlite3Driver } from "@lkup/schema/drivers/better-sqlite3"; // Node / tests
```

## Tables (phase 1 core, plan 4.4)

| Table | Class | Synced | Notes |
|---|---|---|---|
| `org` | editable | yes | name, currency, `settings` JSON (number formats) |
| `site` | editable | yes | org_id, name, code, timezone, locale, currency |
| `location` | editable | yes | site_id, parent_id (tree), name, code (unique per site) |
| `asset` | editable | yes | site_id, location_id, parent_id, name, code `A-0042` (nullable until numbered), kind, manufacturer, model, serial, status, criticality, photo_blob_sha, completeness, category_id (migration `0009_downtime_categories`), `check_procedure_id` (the machine's operator check: a live procedure with `operator_check` of the asset's site or org-wide, no FK, one per machine: `check_procedure_out_of_scope`; migration `0076_operator_check`, contracts §170), `washdown_procedure_id` (the machine's washdown checklist: a live procedure with `operator_check` and `check_kind = 'washdown'` of the asset's site or org-wide, no FK, one per machine beside its check: `washdown_procedure_out_of_scope`; a list is never the machine's check; migration `0078_washdown_list`, contracts §172) |
| `work_order` | editable | yes | number `WO-1042` (nullable until numbered), type, site_id, asset_id, title, description, status, hold_reason, priority, due_at, assignee_id, source_request_id, source_pm_id (the PM schedule that generated it, no FK, migration `0008_pm`), source_work_order_id (the work order it was created from — the out-of-limits corrective, no FK, migration `0011_checklist_meters`, contracts §38), cause, action, closed_at, closed_by, `checklist_snapshot` JSON (a generated PM work order: the schedule's `{ version, items }`), category_id (migration `0009_downtime_categories`), `helper_ids` JSON (person ids helping the assignee, never the assignee: `helper_is_assignee`, every id a person: `fk_missing: helper_ids`; one LWW field; a helper moves the work order like the assignee and reads it; migration `0014_labor_cost`, contracts §40), `quick_fix` (boolean, default false: a finished repair a mechanic records in one tap on a remark, born `done` with its `open → done` transition and one labour entry, assigned to the person who made it; set at the create, never by an update; migration `0075_quick_fix`, contracts §166) |
| `category` | editable | yes | name (1–80), applies_to (`asset \| work_order`); org-wide (no site_id): read by everyone, written by managers and up; a soft-deleted one stays readable (migration `0009_downtime_categories`, contracts §28) |
| `work_order` | editable | yes | number `WO-1042` (nullable until numbered), type, site_id, asset_id, title, description, status, hold_reason, priority, due_at, assignee_id, source_request_id, source_pm_id (the PM schedule that generated it, no FK, migration `0008_pm`), cause, action, closed_at, closed_by, `checklist_snapshot` JSON (a generated PM work order: the schedule's `{ version, items }`), category_id (migration `0009_downtime_categories`) |
| `category` | editable | yes | name (1–80), applies_to (`asset \| work_order \| part`); org-wide (no site_id): read by everyone, written by managers and up; a soft-deleted one stays readable (migration `0009_downtime_categories`, contracts §28) |
| `downtime_event` | editable | yes | site_id, asset_id (required), started_at, ended_at (null = ongoing; never before the start: `downtime_end_before_start`), reason (`breakdown \| planned \| changeover \| no_operator \| no_material \| other`, default `breakdown`), note (≤ 2 000), request_id, work_order_id, reported_by (null from `/report`); separate from `asset.status` (migration `0009_downtime_categories`, contracts §29) |
| `pm_schedule` | editable | yes | site_id, asset_id, title, description, priority, assignee_id, interval_count (1–365), interval_unit (`day \| week \| month \| year`), mode (`fixed \| floating`), start_at (the first due date), lead_days (0–60, default 3), `checklist` JSON `{ version, items: [{ id, label, kind: pass_fail \| text \| number \| photo, required?, unit?, min?, max? }] }` (≤ 50 items, distinct ids; `min ≤ max` is the authority's `checklist_limits`, contracts §38), active (default true), next_due_at and last_work_order_id (the generator's bookkeeping; a manager may move next_due_at to postpone) (migration `0008_pm`, contracts §24) |
| `request` | editable | yes | number `REQ-12` (counter `request_number`, nullable until numbered), site_id, asset_id, location_id, title, description, priority, status (`new \| accepted \| merged \| rejected`), reporter_id (null = anonymous `/report`), reporter_name, reporter_contact, work_order_id, merged_into_id (another request), reject_reason, triaged_by, triaged_at, kind (`request \| remark`, default `request`) and floor_only (default false; set once at the create, only on a remark) (migration `0006_requests`, contracts §22; `0073_request_remark`, contracts §165) |
| `document` | editable | yes | site_id, title, description (≤ 5 000), kind (`manual \| drawing \| procedure \| datasheet \| certificate \| other`, default `manual`), access_class (`general \| restricted`, default `general`; the authority refuses `restricted` in 2a), current_revision_id (FK `document_revision`, null until the first revision) (migration `0010_documents`, contracts §27) |
| `document_link` | editable | yes | site_id (the document's), document_id, entity (`asset \| location \| work_order`), entity_id, pinned (default false: keep the current revision offline on every device that reads the record); unlink = delete, linking again revives the row (`deleted_at: null` in an update) (migration `0010_documents`, contracts §27) |
| `component_instance` | editable | yes | site_id, serial (1–80, unique per site among live rows: `duplicate_serial`), name, part_id (the catalog part of contracts §35; no FK in this migration), manufacturer, model, status (`installed \| removed \| spare \| at_repair`, default `spare`; `at_repair` added without a migration, contracts §164), position_id (FK asset of `kind: position`; only while installed: `position_invalid`, one installed instance per position: `position_occupied`), installed_at, note (≤ 2 000); read by technicians and up, written by technicians and up, deleted by managers (migration `0011_components`, contracts §37) |
| `part` | editable | yes | site_id, code `P-0042` (counter `part_code`, nullable until numbered or imported as-is; unique per site among live rows, `duplicate_code`), name, description (≤ 5 000), manufacturer, manufacturer_part_no, unit (default `pc`, ≤ 16), unit_cost (≥ 0, the org's currency), min_qty (≥ 0, null = no minimum), max_qty (≥ 0, null = no maximum; never below min_qty: `part_max_below_min`, migration `0025_parts_max`, contracts §72.1), bin (≤ 40, the shelf in the storeroom), category_id (scope `part`), photo_blob_sha; stock is never stored — `stock.ts` sums the live movements (migration `0013_parts`, contracts §35) |
| `part_compatibility` | editable | yes | site_id (the part's), part_id, asset_id, note (≤ 500); one live row per pair (`duplicate_compatibility`), the machine on the part's site (`compatibility_site_mismatch`); parent `part` (migration `0013_parts`, contracts §35) |
| `storeroom` | editable | yes | site_id, name (default `Storeroom`), code (default `MAIN`), location_id (§100); the server creates a site's first one (an instance-signed op, id derived from the site id); managers add more with ids below the default — **the default is the site's live storeroom with the greatest id** (`storeroom_above_default`), code unique in the site, the site fixed, the default and one with stock never deleted (migration `0013_parts`, contracts §35; `00NN_storerooms`, §100) |
| `part_storeroom_limits` | editable | yes | site_id, part_id, storeroom_id, min_qty, max_qty — a part's levels in one storeroom; one live row per part and storeroom (contracts §100.5) |
| `part_reservation` | editable | yes | site_id (the work order's), work_order_id, part_id, storeroom_id (of that site; the part of it or org-wide: `reservation_scope`; the four never change: `reservation_fixed`), qty (the total the work order needs from the storeroom; > 0, whole for a count unit: `reservation_qty_invalid`), note (≤ 500); what it still holds is a projection (`reservations.ts`: reserved − issued while the work order is open, in progress or on hold, nothing once done, closed or removed); read by viewers and technicians and up at the site, written by technicians and up (migration `00NN_part_reservations`, contracts §105) |
| `custom_field_def` | editable | yes | entity (`asset \| work_order`), key (a slug `[a-z0-9_]{1,40}`, unique per entity among live rows: `duplicate_key`), label (1–80), kind (`text \| number \| date \| boolean \| select`), options (JSON string[], a `select` needs 1–50: `custom_field_options`), required_on_close (work orders only: `custom_field_required_scope`; mirrored in `org.settings.required_close_fields` as `cf:<id>`), position; org-wide (no site_id): read by everyone, written by administrators (migration `0013_custom_fields`, contracts §41) |
| `custom_field_value` | editable | yes | site_id (the parent's: `custom_value_site_mismatch`), entity, entity_id (the parent: read with it, written by whoever may update it), def_id (FK; its entity: `custom_value_entity`), value (JSON string \| number \| boolean \| null, a date as unix ms; fits the definition's kind and options: `custom_value_kind`); one live row per (entity_id, def_id): `duplicate_value` (migration `0013_custom_fields`, contracts §41) |
| `person` | editable | yes | name, email, hourly_rate, locale. No secrets. |
| `membership` | editable | yes | person_id x site_id x role (unique pair) |
| `notification` | editable | yes | person_id (the recipient), kind (`wo_assigned \| wo_done \| wo_overdue \| wo_comment \| request_new \| remark_new \| remark_seen \| remark_fixed \| request_accepted \| request_rejected \| pm_generated`), entity (`work_order \| request`), entity_id, params (flat JSON: numbers, titles, names), read_at. Created by the server only; the text is rendered from kind + params, never stored (migration `0007_notifications`, contracts §25) |
| `wo_status_transition` | append-only | yes | work_order_id, from_status, to_status, reason |
| `comment` | append-only | yes | entity, entity_id, body, kind (`seen` \| `fixed` \| `washdown` \| absent; contracts §166: a mechanic's «Seen» or the quick fix that closed a remark, only there and only by someone who may change the remark's status, never its writer; migrations `0074_remark_answer`, `0075_quick_fix`. Contracts §171: `washdown` is «Washdown done» on a machine, by any role but a viewer as themselves, the moment a check may be asked after; no migration, the column is free text), by_name (the author's name then, a display snapshot) |
| `procedure` | editable | yes | site_id (null = org-wide), title (1–200), description, `checklist` JSON `{ version, items }`, active (default true), `operator_check` (boolean, default false: the manager's switch **Operator check** — the site's operators, and an org-wide one's everywhere, read the procedure and answer its Yes / No and number items from the scan; migration `0076_operator_check`, contracts §170), `check_when` JSON (when the check is asked besides by hand: `{ moments: shift_start \| shift_end \| washdown_done \| after_stop (1–4 distinct), since (unix ms of the last change of the set), missed_min? (5–480, absent = 60) }`, null = by hand only; migration `0077_check_when`, contracts §171), `check_kind` (`washdown` marks the procedure a washdown checklist — with the switch **Operator check** the crew answers it on Washdown done; null = the machine's check; migration `0078_washdown_list`, contracts §172), created_by (migration `0017_procedures`, contracts §53) |
| `inspection` | append-only | yes | site_id (the machine's: `inspection_site_mismatch`), asset_id (FK; a deleted machine refuses it: `parent_deleted: asset`), procedure_id (no FK: a procedure deleted meanwhile refuses nothing), title and version (the procedure's then), `answers` JSON (≤ 50 × `{ item_id, label, kind: pass_fail \| number, pass, value?, unit?, min?, max?, remark_id? }`, one per shown item; a No is `pass: false`, a number out of its limits is one), by_name (the runner's own name then), `kind` (`washdown` for a run of a washdown checklist, set once in the row; null or absent = a check, which every check reader asks for; migration `0078_washdown_list`, contracts §172); born complete, never updated, retracted by managers and up; read by every role at the site, appended as oneself by operators and up, never by a viewer (migration `0076_operator_check`, contracts §170) |
| `inventory_movement` | append-only | yes | site_id, part_id, storeroom_id (both checked by the authority against `part` / `storeroom` since `0013_parts`, no SQL constraint on the old columns), delta, reason, work_order_id, note, unit_cost_at, transfer_id (§100.4: the two halves of a `transfer` share it) |
| `attachment_link` | append-only | yes | blob_sha, entity, entity_id, kind (no FK to `blobs`: ops arrive before bytes) |
| `checklist_result` | append-only | yes | work_order_id, item_id (an item of the work order's `checklist_snapshot`), pass (boolean, null for a text item), text, value (a `number` item's reading), blob_sha (a `photo` item's picture, the same hash as the `attachment_link`); the item's kind says which is required (`checklist_answer_kind`); the newest row per item wins, a correction is a new row or a retract (migrations `0008_pm`, `0011_checklist_meters`, contracts §24, §38) |
| `meter` | editable | yes | site_id, asset_id, name, unit (≤ 20), kind (`counter \| gauge`, default counter), note (≤ 2 000); read technician and up, written manager and up (migration `0011_checklist_meters`, contracts §38) |
| `meter_reading` | append-only | yes | site_id, meter_id (parent `meter`), value (finite), read_at (the moment of the reading), work_order_id (no FK), note, reset (default false); a counter never goes down unless the reading resets (`meter_reading_decreasing`); appended by technicians and up, retracted by managers and up (migration `0011_checklist_meters`, contracts §38) |
| `labor_entry` | append-only | yes | site_id, work_order_id (parent `work_order`: read with it), person_id (FK person), minutes (1–1440), rate_at (the person's hourly rate when written, null = none: the total reads "incomplete"), worked_on (the start of the day worked), note (≤ 2 000); appended by whoever may update the work order (below manager for oneself, the assignee or a helper), retracted by managers and up — a retract cancels the entry (its copy is a tombstone, never a line) (migration `0014_labor_cost`, contracts §40) |
| `additional_cost` | append-only | yes | site_id, work_order_id (parent `work_order`), amount (≥ 0, the org's currency), label (1–80: "Crane hire", "Contractor"), note (≤ 2 000); appended by whoever may update the work order, retracted by managers and up (a cancellation, as above) (migration `0014_labor_cost`, contracts §40) |
| `document_revision` | append-only | yes | document_id, blob_sha, file_name (1–255), mime, size (≤ 25 MB), label (≤ 40, "Rev B"), note (≤ 2 000); ordered by `at`, no numbers from the authority (migration `0010_documents`, contracts §27) |
| `installation_record` | append-only | yes | site_id, instance_id (FK `component_instance`, the parent: read with it), position_id (FK asset), action (`installed \| removed`), work_order_id (no FK), note (≤ 2 000); appended by technicians and up, retracted by managers and up (migration `0011_components`, contracts §37) |
| `person_secret` | server-only | no | pin_hash, password_hash |
| `session` | server-only | no | token_hash, person, role, node, station, timestamps |
| `invite` | server-only | no | one-time pairing invites: code_hash (sha256 of the normalised code), person_id, created_at, expires_at, used_at, used_by_node (migration `0002_invites`) |
| `pair_request` | server-only | no | requests for access without an invite (plan 5.8 path b): node_id, public_key, kind, label, the typed name and note, ip, created_at, expires_at (24 h), status `pending \| approved \| rejected \| expired \| claimed`, person_id / decided_by / decided_at of the decision, poll_hash (sha256 of the device's poll token) (migration `0005_pair_requests`) |
| `telegram_link` | server-only | no | person_id PK, chat_id, linked_at, locale (the app language when the person asked for the link) (contracts §25) |
| `notify_pref` | server-only | no | person_id x kind x channel (`telegram`) → enabled; no row = the default (contracts §25) |
| `push_device` | server-only | no | device_node_id PK, person_id, session_id (the registering session), platform `ios \| android`, environment (iOS), token (unique), registered_at, last_ok_at, failures, last_error: a phone's push token, kept as the app gave it (migration `0082_push_device`, contracts §179) |
| `server_secret` | server-only | no | name PK, value: the server's own secrets (the Telegram bot token, `smtp.*`, `push_relay.url` / `push_relay.key`) (contracts §25) |
| `node` | server-only | no | device registry: person_id, kind, public_key, label, last_seen_at, revoked_at, forgotten_at and last_unsynced (migration `0003_node_contact`, "forget device" and the `X-Lkup-Unsynced` contact report) |
| `blobs` | server-only | no | sha256 PK, size, mime, created_at, created_by |
| `ops` | server-only | no | the operation log; unique `(epoch_id, server_seq)` |
| `epochs` | server-only | no | id, restored_from_epoch, restored_seq |
| `counters` | server-only | no | name, value (numbering) |
| `log_floor` | server-only | no | the authority's state when the `ops` log was pruned by retention: epoch_id PK, seq (highest pruned server_seq), states (JSON of every record), counters (JSON), created_at (migration `0003_node_contact`) |

All ids are ULIDs (text, 26 chars); all `*_at` columns are unix milliseconds. `part_id` and
`storeroom_id` of a movement name the 2b tables `part` and `storeroom` (checked as an invariant,
`EXTRA_FOREIGN_KEYS` in `@lkup/sync`, not as a SQL constraint: the columns predate the tables);
`work_order.source_request_id` names the request a work order came from, deliberately without an
FK; `source_pm_id` the PM schedule likewise. Meters and typed checklist items are 2b. `org.settings.anonymous_reports: false` turns off
reports without sign-in (`reportsEnabled(settings)`; on by default); `org.settings.link_url`
(`https://host[:port]`, `isLinkUrl` / `linkUrlSetting`) is the address links in messages point at
(absent = the server's automatic choice); `org.settings.required_close_fields` (`string[]` of
`cause`, `action`, `category_id`, `asset_id`, `assignee_id` and `cf:<def id>`;
`requiredCloseFieldsOf`, `missingCloseFields` in `src/custom-fields.ts`) names what a work order
needs before `status: done` (the authority's `close_fields_missing: <names>`, contracts §41).

### Entity classes (plan 5.2)

- **editable** — `created_at`, `updated_at`, `deleted_at`, `deleted_by`, `_clocks` (JSON,
  column -> `{ hlc, op_id }`: the op that last wrote the column, the same JSON as
  `EditableState._clocks` in `@lkup/sync`; `FieldClocks` / `ClocksSchema`), `_extra` (JSON,
  forward-compatible fields). Ops: `create`, `update`, `delete` (soft, via the LWW fields).
- **append-only** — immutable facts with `by`, `at`, `retracts`, `_extra`. Ops: `append`,
  `retract` (a new row whose `retracts` names the corrected row).
- **server-only** — never travels through sync; `canRead`/`canWrite` always deny it. The server
  manages these tables directly (see `canAdminister`).

`TABLES` in `src/registry.ts` lists every table with `{ name, kind, table, syncable, lwwFields?,
siteColumn, parent? }`. `SYNCED_ENTITIES`, `EDITABLE_ENTITIES`, `APPEND_ONLY_ENTITIES` and
`SERVER_ONLY_ENTITIES` are derived from it. `lwwFields` is every column except `id`,
`created_at` and `_clocks`. `foreignKeysOf(entity)` lists the table's foreign keys from the
Drizzle metadata (`{ column, entity, refColumn }`); the sync authority checks them as an
invariant so its state never accepts what the SQLite projection (`foreign_keys=ON`) would refuse.

`OpResult` (`ops.result`) is `{ status: "accepted" | "rejected", reason?, assigned? }` with
`assigned: Record<string, unknown>` — the same type as in `@lkup/sync`: keys not starting with `_`
(`number`, `code`) are merged into the entity, `_counter` is the authority's bookkeeping.

## Zod payload schemas (`src/zod`)

Hand-written in Zod 4 (`zod@4.6.5`, imported as `zod`). drizzle-zod does support Zod 4, but the
payloads are not table rows: create payloads omit `_clocks`, `deleted_*` and authority-assigned
columns (`work_order.number`), update payloads are partial patches with `updated_at`, and
append/retract pairs differ only in `retracts`. Compile-time assertions in each file
(`Assert<Extends<...>>`, `Assert<SameKeys<...>>`) fail the typecheck when a table column and its
schema drift apart, so the hand-written schemas cannot silently fall behind the tables.

- Enums: `RoleSchema`, `WoStatusSchema`, `WoTypeSchema`, `HoldReasonSchema`, `PrioritySchema`,
  `AssetKindSchema`, `AssetStatusSchema`, `CriticalitySchema`, `MovementReasonSchema`,
  `OpKindSchema`, `NodeKindSchema`, `CommentableEntitySchema`, `AttachmentKindSchema`.
- Per entity: `<Entity>InsertSchema` / `<Entity>UpdateSchema` (editable),
  `<Entity>AppendSchema` / `<Entity>RetractSchema` (append-only), `DeletePayloadSchema`.
- `PAYLOAD_SCHEMAS[entity][opKind]` and `parsePayload(entity, kind, payload)` give the sync
  engine one call per op; the rejection reason is ready for `result = rejected: <reason>`.
- All payload objects are `.strict()`: unknown top-level keys are rejected, forward-compatible
  fields go in `_extra`.
- `WO_TRANSITIONS`, `canTransition(from, to, { hold_reason })`, `transitionError`, `isReopen`:
  `open -> in_progress -> on_hold(reason) | done -> closed`, reopen = any later state -> `open`.
- `ChecklistSchema` (`{ version, items }`, ≤ 50 items of `pass_fail | text`, distinct ids);
  a `checklist_result` answer carries `pass` or `text`.
- `REQUEST_TRANSITIONS`, `canTransitionRequest`, `requestTransitionError`: `new -> accepted
  (work_order_id) | merged (merged_into_id) | rejected (reject_reason)`, `rejected -> new`
  (reopen); the decision's field travels in the same payload as the status (Zod refines it too).

## Migrations

`migrations/*.sql` are generated by drizzle-kit and embedded as strings in
`src/migrations.gen.ts` (excluded from Biome), so `migrate()` needs no filesystem: the server
binary, the browser replica and the tests all run the same SQL.

To add a migration:

```sh
cd packages/schema
# 1. edit src/tables/*.ts
bunx drizzle-kit generate --name <what_changed>   # writes migrations/000N_<what_changed>.sql + meta
bun run db:bundle                                 # rewrites src/migrations.gen.ts
# 2. bump SCHEMA_VERSION in src/version.ts if clients must understand the change
bun run test                                      # the migrate tests compare PRAGMA table_info with src/tables
git add migrations src/migrations.gen.ts src/version.ts
```

`bunx drizzle-kit generate` with no schema change prints "No schema changes" and writes nothing,
so a stale checkout is caught by `bun run db:check`. Never edit a committed `.sql` file; add a
new one. `migrate(driver)` records ids in `schema_migrations(id, applied_at)`, runs each pending
migration in its own transaction and returns `{ applied: string[] }`; a second call applies
nothing.

## Driver

`SqliteDriver` (`src/driver.ts`) is the exact shape shared with `apps/server`:
`exec`, `run`, `all`, `get`, `transaction` (nested calls use SAVEPOINT), `close`.
`createBetterSqlite3Driver(path)` opens with `journal_mode=WAL` (skipped for `:memory:`),
`synchronous=FULL`, `foreign_keys=ON`, converts booleans to 0/1 and `Uint8Array` to `Buffer`.

## Numbering (plan 5.2)

`nextNumber(driver, counterName, format, { start })` increments `counters[name]` inside
`driver.transaction` and formats it: `WO-{n}` -> `WO-1042`, `A-{n:4}` -> `A-0042`. Called by the
authority while applying a create op, inside the same transaction as the data and the `ops`
row, so numbers are dense and a rejected op hands its number back. Until then a row shows
`Draft · <ulidTail(id)>`.

The format comes from the organization's settings (contracts §44): `numberFormatOf(settings,
key)` returns `wo_number_format`, `request_number_format`, `asset_code_format` or
`part_code_format` when it passes `numberFormatValid` (1–32 characters, exactly one `{n}` or
`{n:<1–9>}`), else the default (`NUMBER_FORMAT_DEFAULTS`); `OrgSettingsSchema` refuses an
invalid one (`format_invalid`). A change applies to creates accepted after it; a number once
given never changes and the counter keeps counting.

## Permission matrix (plan 4.1, 5.11)

`src/permissions.ts` is the one file both the server and the UI use.

```ts
type Actor = { person_id: string; role: Role; site_ids: readonly string[] };
canWrite(actor, entity, action, row, patch?, ctx?) => { ok: true } | { ok: false; reason }
canRead(actor, entity, row, ctx?) => boolean
visibleEntityIds(actor, entity, rows, ctx?) => string[]
readFilter(actor, entity, alias?) => { kind: "none" | "all" | "where" | "via-parent", ... }
canReadBlob(actor, attachmentLinks, ctx?) => boolean
canAdminister(actor, serverOnlyEntity) => boolean
```

`ctx.parent(entity, id)` resolves the parent of a dependent row (comment, transition,
attachment inherit the parent's visibility); `ctx.personSites(person_id)` lets technicians and
managers see colleagues of their sites. Without a resolver, dependent rows are denied.

**Server, write path.** When applying an op: validate the payload with `parsePayload`, load the
current row, then `canWrite(actor, op.entity, op.kind, row, op.payload, ctx)`. A denial becomes
`result = rejected: <reason>` in `ops` and a receipt to the client. For `create`/`append` the
row is the payload; for `update` the current row plus the patch; for `retract` the row being
corrected plus the correcting row. This is exactly what `@lkup/sync`'s `src/schema/` adapter does
(`schemaRegistry`, `schemaWriteCheck`, `schemaReadPredicate`); the server uses the adapter, not
this file directly. An op payload never carries `id` (the adapter injects `op.entity_id`), so
`canWrite` always sees `row.id`.

**Server, read path.** `pull`, `/sync/ws` and `/sync/bootstrap` filter per node: for each op or
row, `canRead(actor, entity, row, ctx)`; a row that turns invisible yields `forget(entity_id)`.
`readFilter` gives the SQL fragment for bulk queries (bootstrap, FTS, AI corpus): `where`
fragments cover site-scoped tables directly; `via-parent` marks the dependent tables the server
must join to their parent (TODO in track A). `GET /blobs/:sha` uses `canReadBlob` over the
attachment links and the document revisions of the blob.

**Rules, in plan words.** Operator: assets and locations of their sites; only work orders
assigned to them (and only status, hold_reason, checklist, close fields on those); comments,
transitions and attachments only on rows they can read; no inventory; only themselves among
persons; only their own memberships; requests they reported (reporting one only as
themselves, and editing title, description, asset, location and priority while it is `new`).
Everyone, whatever the role: only their own notifications, and only `read_at` on them; no client
creates or deletes a notification (the server does, with instance-signed ops).
Technician: everything in their sites (every request included); may report requests and create and
update work orders, append consumption/return movements, retract their own rows; no reference
data, no deletes. Manager: reference data (assets, locations), triage of requests (status and
the decision fields) and deletes, stock
adjustments and receipts, retract any row, update site settings. Admin: everything a manager
can do in their sites, plus org (created once by the first-run seed, then updated, never
deleted), sites, persons and memberships across sites. PM (contracts §24): schedules are read
by technicians and up of their sites (never by operators) and written by managers and up; a
checklist answer is appended by whoever may update its work order (an operator only on one
assigned to them) and read with the work order. Documents (contracts §27): everyone of a site
reads its general documents with their revisions and links; technicians and up create and edit
documents, append revisions (and retract their own), link, pin and unlink; managers and up
delete documents and retract any revision; restricted documents are read by nobody in 2a.
Server-only tables are never readable or
writable through sync by anyone.

## PM calendar (contracts §24)

`src/pm.ts` is the date arithmetic the server's generator and the web preview share, on the
site's wall clock through `Intl` (no dependency): `occurrenceAt(start, n, count, unit, zone)`
(the n-th fixed date, `start + n × interval`, months clamped to their last day without drift),
`occurrenceAfter` (the first fixed date after an instant), `leadStart(due, leadDays, zone)` (the
start of the day `leadDays` calendar days before the due date: when its work order appears),
`floatingNext(doneAt, start, after, count, unit, zone)` (the day of completion plus the
interval, at the start's time of day, after the occurrence just done), `pmPlanOf(fields)` (a
schedule's fields with the table defaults), `pmCurrentDue`, `pmFixedNext` (after a long stop:
the first future date) and `pmUpcoming` (the preview of the next five dates).

`test/permissions.test.ts` is the matrix as a table (role x entity x action, and role x entity x
row for reads) plus fast-check invariants.

## Scripts

```sh
bun run --filter @lkup/schema typecheck
bun run --filter @lkup/schema test
bun run --filter @lkup/schema db:generate   # drizzle-kit generate
bun run --filter @lkup/schema db:bundle     # rebuild src/migrations.gen.ts
bun run --filter @lkup/schema db:check      # fail if migrations are out of date
```
