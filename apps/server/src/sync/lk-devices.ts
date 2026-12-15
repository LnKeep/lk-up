// Contracts §146: the LK On bridge, first slice. A LineKeeper On device connected to ONE asset pushes
// its stops (`run_state`) to `/api/lk/v1/*`; LK Up records them as downtime — a stop of the asset
// with the reason `unspecified` (§144) and its end — through `instanceOps`, the way `/api/report`
// does, with `_lk: { link }` on the op (146.6). The alarm that opened a stop (`stop_cause`, §148)
// becomes one line of that stop's note; «Call maintenance» (`help_request`, §149) becomes a request
// on the asset, and the device may ask for the state of its own requests; the device's running
// totals (`counter`, §150) become readings of a meter of the asset, so PM by meter fires; a finding
// the device sees (`finding_opened`, §151) keeps one open request per asset and key, and the device
// no longer seeing it (`finding_closed`) is a comment, never a closed request; the PLC program and
// the HMI export it keeps (`POST /api/lk/v1/files`, §152) become documents of the asset, a new
// revision only when the file changes; its recovery readiness and control cabinet (`readiness`,
// §181.1) and the state of its mechanisms (`map_status`, §181.2) are kept on the link, the newest
// snapshot of each only, and read by the asset page; the finding behind a stop (§181.3) is kept
// once per stop, from the first of three events. LK Up never calls the device and holds no
// credential for it. This file is the link (secret, hash, rows), the
// events' receipts and what an event does; the routes are `lk-device-routes.ts`.
//
// The secret (`lkdev_` + 43 url-safe characters) is shown once to the admin who made the link and
// never stored: the table keeps sha256 (hex) of `"lk-device:" + secret` and a 4-character hint, like
// API tokens (§115) keep theirs. The device's events are idempotent by (link, `event_id`): a receipt
// is written with the result, so a retry gets the same answer; a crash between the push and the
// receipt is closed by the derived id of the stop (a retried create writes nothing twice).

import { createHash, randomBytes } from "node:crypto";
import {
  LK_ADOPT_WINDOW_MS,
  LK_EVENT_ID_RE,
  LK_EVENT_KINDS,
  LK_FUTURE_SLACK_MS,
  LK_STOP_CONTEXT_GRACE_MS,
  type LkCabinetRole,
  type LkCounter,
  type LkCounterEvent,
  LkCounterEventSchema,
  type LkDrawingPartsEvent,
  LkDrawingPartsEventSchema,
  type LkEventResult,
  type LkEventsEnvelope,
  type LkFileAnswer,
  type LkFileMeta,
  type LkFileSlot,
  LkFindingClosedEventSchema,
  type LkFindingOpenedEvent,
  LkFindingOpenedEventSchema,
  type LkHelpRequestEvent,
  LkHelpRequestEventSchema,
  type LkIgnoreReason,
  type LkMapState,
  type LkMapStatusEvent,
  LkMapStatusEventSchema,
  type LkReadinessEvent,
  LkReadinessEventSchema,
  type LkReadinessStatus,
  type LkRequestState,
  type LkRequestsAnswer,
  type LkRunStateEvent,
  LkRunStateEventSchema,
  LkStopCauseEventSchema,
} from "@lkup/lk-contract";
import {
  DEFAULT_DOWNTIME_REASON,
  type DowntimeSource,
  downtimeSourceOf,
  lkReadingNote,
  pmZone,
  type SqliteDriver,
  SYSTEM_ACTOR_ID,
  ulid,
  wallOf,
} from "@lkup/schema";
import { canonicalJson, type EditableState } from "@lkup/sync";
import { insertBlobRow } from "./blobs.ts";
import { lkFileType } from "./lk-device-files.ts";
import { derivedUlid } from "./pm.ts";
import { ongoingDowntime, REPORT_DESCRIPTION_MAX, REPORT_TITLE_MAX } from "./report.ts";
import type { InstanceWrite, SyncRuntime } from "./runtime.ts";

/** The prefix of every device secret. */
export const LK_DEVICE_PREFIX = "lkdev_";
/** A link's name, trimmed. */
export const LK_DEVICE_NAME_MAX = 80;
/** A second press this soon after the link's previous one, whose request is still open, is the same call (§149.2). */
export const LK_HELP_SAME_CALL_MS = 15 * 60 * 1000;
/** The part of what the person typed that goes into a request's title (§149.2). */
export const LK_HELP_TITLE_TEXT_MAX = 120;
/** The part of a finding's message that goes into a request's title (§151.2). */
export const LK_FINDING_TITLE_MESSAGE_MAX = 120;
/** The stops a work order shows what the machine saw for (§181.3): the newest few. */
export const LK_STOP_CONTEXT_WORK_ORDER_MAX = 3;

/** One row of the server-only `lk_device_link` table (migration `0067_lk_devices`). */
export interface LkLinkRow {
  id: string;
  name: string;
  asset_id: string;
  token_hash: string;
  hint: string;
  device_id: string | null;
  device_name: string | null;
  software: string | null;
  open_downtime_id: string | null;
  created_by: string;
  created_at: number;
  bound_at: number | null;
  last_seen_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
  /** The newest `readiness` snapshot as JSON (`LkReadinessSnapshot`) and its `at` (§181.1); null until one came. */
  readiness_json: string | null;
  readiness_at: number | null;
  /** The newest `map_status` snapshot as JSON (`LkMapSnapshot`) and its `at` (§181.2); null until one came. */
  map_json: string | null;
  map_at: number | null;
  /** The newest `drawing_parts` snapshot as JSON (`LkDrawingPartsSnapshot`) and its `at` (§189.2); null until one came. */
  drawing_parts_json: string | null;
  drawing_parts_at: number | null;
}

/** One row of the server-only `lk_device_event` table: the receipt of an event. */
export interface LkEventRow {
  link_id: string;
  event_id: string;
  kind: string;
  at: number;
  content_hash: string;
  status: "accepted" | "ignored";
  reason: string | null;
  downtime_id: string | null;
  /** The record the event made or answered: the request of a `help_request` (§149) or a finding (§151). */
  record_id: string | null;
  /** What the event is about besides a record: the key of a finding (§151). */
  subject: string | null;
  received_at: number;
}

/** One link as `GET /api/admin/lk-devices` lists it: never the secret or the hash. */
export interface LkDeviceSummary {
  id: string;
  name: string;
  asset_id: string;
  asset_code: string | null;
  asset_name: string | null;
  site_id: string | null;
  hint: string;
  device_id: string | null;
  device_name: string | null;
  software: string | null;
  created_by: string;
  created_at: number;
  bound_at: number | null;
  last_seen_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

// ----- the secret ------------------------------------------------------------------------------

/** sha256 (hex) of `"lk-device:" + secret` — another hash domain than sessions, invites and API tokens. */
export function deviceSecretHash(secret: string): string {
  return createHash("sha256").update(`lk-device:${secret}`, "utf8").digest("hex");
}

/** The first 4 characters after the prefix (shown `lkdev_AbCd…`). */
export function deviceSecretHint(secret: string): string {
  return secret.slice(LK_DEVICE_PREFIX.length, LK_DEVICE_PREFIX.length + 4);
}

/** A new secret (`lkdev_` + 32 random bytes, base64url: 43 characters), its hash and its hint. */
export function newDeviceSecret(): { secret: string; hash: string; hint: string } {
  const secret = `${LK_DEVICE_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { secret, hash: deviceSecretHash(secret), hint: deviceSecretHint(secret) };
}

// ----- rows ------------------------------------------------------------------------------------

export function linkById(db: SqliteDriver, id: string): LkLinkRow | undefined {
  return db.get<LkLinkRow>("SELECT * FROM lk_device_link WHERE id = $id", { id });
}

/** By the hash, through the unique index (the caller controls the preimage, not the hash). */
export function linkByHash(db: SqliteDriver, hash: string): LkLinkRow | undefined {
  return db.get<LkLinkRow>("SELECT * FROM lk_device_link WHERE token_hash = $hash", { hash });
}

/** Every link, newest first. */
export function allLinks(db: SqliteDriver): LkLinkRow[] {
  return db.all<LkLinkRow>("SELECT * FROM lk_device_link ORDER BY created_at DESC, id DESC");
}

function receiptOf(db: SqliteDriver, linkId: string, eventId: string): LkEventRow | undefined {
  return db.get<LkEventRow>(
    "SELECT * FROM lk_device_event WHERE link_id = $link AND event_id = $event",
    { link: linkId, event: eventId },
  );
}

// ----- the service -----------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A live record of the store (not removed), or null. */
function liveState(runtime: SyncRuntime, entity: string, id: string): EditableState | null {
  const state = runtime.authority.store.get(entity, id);
  return state?.cls === "editable" && !state.fields.deleted_at ? state : null;
}

function text(fields: Record<string, unknown>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" ? v : null;
}

/** One line of text: control characters and runs of white space become one space, ends trimmed (contracts §148.2). */
export function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

/** The line a cause adds to a stop's note (contracts §148.2): `Alarm <code>: <text>`, or `Alarm <code>` for no text. */
function causeLine(code: string, alarmText: string): string {
  return alarmText === "" ? `Alarm ${code}` : `Alarm ${code}: ${alarmText}`;
}

/** Whether a note already has a line for this alarm code, whatever its text (contracts §148.2). */
function noteHasCause(note: string, code: string): boolean {
  const head = `Alarm ${code}`;
  return note.split(/\r?\n/).some((l) => l === head || l.startsWith(`${head}: `));
}

/** At most `max` UTF-16 units, never ending inside a surrogate pair. */
export function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** `YYYY-MM-DD HH:MM`, `HH:MM:SS` and `HH:MM` of an instant on the site's wall clock (§149.3). */
function wallText(ms: number, zone: string): { date: string; hm: string; hms: string } {
  const w = wallOf(ms, zone);
  const hm = `${pad2(w.h)}:${pad2(w.mi)}`;
  return { date: `${w.y}-${pad2(w.mo)}-${pad2(w.d)} ${hm}`, hm, hms: `${hm}:${pad2(w.s)}` };
}

/** What a `help_request` says, every string made one line (§149.1); a string of nothing is left out. */
export interface HelpCall {
  at: number;
  person: string | null;
  text: string;
  finding: {
    message: string;
    upstream: string | null;
    downstream: string | null;
    candidates: string[];
    checkFirst: string | null;
  } | null;
  /** One line of the device's finding graph (§181.3), printed as `Graph: …` after `Check first`. */
  graph: string | null;
  recent: Array<{ at: number; line: string }>;
}

/** The event's strings, one line each (control characters and runs of white space become one space). */
export function helpCallOf(ev: LkHelpRequestEvent): HelpCall {
  const some = (value: string | undefined): string | null => {
    const line = oneLine(value ?? "");
    return line === "" ? null : line;
  };
  const message = ev.finding ? some(ev.finding.message) : null;
  return {
    at: ev.at,
    person: some(ev.person),
    text: oneLine(ev.text),
    finding:
      ev.finding && message
        ? {
            message,
            upstream: some(ev.finding.upstream),
            downstream: some(ev.finding.downstream),
            candidates: ev.finding.candidates.map(oneLine).filter((c) => c !== ""),
            checkFirst: some(ev.finding.check_first),
          }
        : null,
    graph: some(ev.graph_summary),
    recent: ev.recent
      .map((r) => ({ at: r.at, line: oneLine(r.line) }))
      .filter((r) => r.line !== "")
      .sort((a, b) => a.at - b.at),
  };
}

/**
 * The description of a request made by a press (contracts §149.3): plain text, blocks apart by one
 * empty line (the call with what was typed; the stop with its alarm lines; what the device sees;
 * the last events). Past `REPORT_DESCRIPTION_MAX` the oldest `recent` lines go first, then the text
 * is cut and ends with `…`. `stop` is the stop of the call: when it started and its note.
 */
export function helpDescription(
  call: HelpCall,
  stop: { started_at: number; note: string } | null,
  zone: string,
): string {
  const when = wallText(call.at, zone);
  const head = [
    call.person
      ? `Called from the machine by ${call.person} on ${when.date}.`
      : `Called from the machine on ${when.date}.`,
  ];
  if (call.text !== "") head.push(call.text);
  const blocks: string[][] = [head];
  if (stop) {
    const alarms = stop.note
      .split(/\r?\n/)
      .filter((l) => l.startsWith("Alarm "))
      .map(oneLine);
    blocks.push([`The machine is stopped since ${wallText(stop.started_at, zone).hm}.`, ...alarms]);
  }
  const f = call.finding;
  if (f || call.graph) {
    const lines: string[] = [];
    if (f) {
      lines.push(`What LineKeeper sees: ${f.message}`);
      if (f.upstream && f.downstream) lines.push(`Between: ${f.upstream} → ${f.downstream}`);
      if (f.candidates.length > 0) lines.push(`Look at: ${f.candidates.join("; ")}`);
      if (f.checkFirst) lines.push(`Check first: ${f.checkFirst}`);
    }
    // Contracts §181.3: the device's one line about its finding graph, after `Check first`.
    if (call.graph) lines.push(`Graph: ${call.graph}`);
    blocks.push(lines);
  }
  const assemble = (recent: HelpCall["recent"]): string =>
    [
      ...blocks,
      ...(recent.length > 0
        ? [
            [
              "Last events on the device:",
              ...recent.map((r) => `${wallText(r.at, zone).hms} ${r.line}`),
            ],
          ]
        : []),
    ]
      .map((b) => b.join("\n"))
      .join("\n\n");
  let recent = call.recent;
  let out = assemble(recent);
  while (out.length > REPORT_DESCRIPTION_MAX && recent.length > 0) {
    recent = recent.slice(1);
    out = assemble(recent);
  }
  return out.length > REPORT_DESCRIPTION_MAX ? `${clip(out, REPORT_DESCRIPTION_MAX - 1)}…` : out;
}

/** The id of the request a press makes: from the link and the event, so a retry writes nothing twice (§149.2). */
export function helpRequestId(linkId: string, eventId: string, at: number): string {
  return derivedUlid(at, `lk-help|${linkId}|${eventId}`);
}

/** What a `finding_opened` says, every string made one line (§151.1); a string of nothing is left out. */
export interface FindingCall {
  at: number;
  severity: LkFindingOpenedEvent["severity"];
  code: string;
  message: string;
  subject: string | null;
  upstream: string | null;
  downstream: string | null;
  candidates: string[];
  checkFirst: string | null;
  /** One line of the device's finding graph (§181.3), printed as `Graph: …` after `Check first`. */
  graph: string | null;
}

/**
 * The event's strings, one line each (control characters and runs of white space become one space).
 * Null when the code or the message is nothing but white space: that finding says nothing.
 */
export function findingCallOf(ev: LkFindingOpenedEvent): FindingCall | null {
  const some = (value: string | undefined): string | null => {
    const line = oneLine(value ?? "");
    return line === "" ? null : line;
  };
  const code = some(ev.code);
  const message = some(ev.message);
  if (code === null || message === null) return null;
  return {
    at: ev.at,
    severity: ev.severity,
    code,
    message,
    subject: some(ev.subject),
    upstream: some(ev.upstream),
    downstream: some(ev.downstream),
    candidates: ev.candidates.map(oneLine).filter((c) => c !== ""),
    checkFirst: some(ev.check_first),
    graph: some(ev.graph_summary),
  };
}

/** The title of a finding's request (§151.2): the message up to its first ". ", clipped to 120 characters. */
export function findingTitle(message: string): string {
  const cut = message.indexOf(". ");
  const first = cut > 0 ? message.slice(0, cut) : message;
  return `Device finding: ${clip(first, LK_FINDING_TITLE_MESSAGE_MAX).trimEnd()}`;
}

/**
 * The description of a finding's request (contracts §151.2): plain text, one line per fact, a line
 * without data left out, and the last line saying who closes the request. `name` is the device's.
 */
export function findingDescription(call: FindingCall, name: string, zone: string): string {
  const lines = [
    `Found by LineKeeper device ${name} on ${wallText(call.at, zone).date} (${call.severity}, ${call.code}).`,
    call.message,
  ];
  if (call.subject) lines.push(`Point: ${call.subject}`);
  if (call.upstream && call.downstream)
    lines.push(`Between: ${call.upstream} → ${call.downstream}`);
  if (call.candidates.length > 0) lines.push(`Look at: ${call.candidates.join("; ")}`);
  if (call.checkFirst) lines.push(`Check first: ${call.checkFirst}`);
  if (call.graph) lines.push(`Graph: ${call.graph}`);
  lines.push(
    "The device opened this request and adds a comment when it no longer sees the finding. Close it when the cause is fixed.",
  );
  const out = lines.join("\n");
  return out.length > REPORT_DESCRIPTION_MAX ? `${clip(out, REPORT_DESCRIPTION_MAX - 1)}…` : out;
}

/** The id of the request a `finding_opened` makes: from the link and the event, so a retry writes nothing twice (§151.2). */
export function findingRequestId(linkId: string, eventId: string, at: number): string {
  return derivedUlid(at, `lk-finding|${linkId}|${eventId}`);
}

/** One row of a readiness snapshot as it is kept (contracts §181.1): strings made one line. */
export interface LkReadinessRow {
  key: string;
  label: string;
  status: LkReadinessStatus;
  at?: number;
  detail: string;
}

/** One module of the control cabinet as it is kept (contracts §181.1). */
export interface LkCabinetModule {
  name: string;
  catalog: string;
  revision?: string;
  slot?: string;
  role: LkCabinetRole;
}

/** The snapshot as it is kept on the link: the event without its `event_id`, `kind` and `at` (§181.1). */
export interface LkReadinessSnapshot {
  rows: LkReadinessRow[];
  cabinet?: {
    counts: Record<LkCabinetRole, number>;
    modules: LkCabinetModule[];
    more: number;
  };
}

/** What `GET /api/assets/:id/device` answers for the readiness part: the snapshot and its `at` (§181.1). */
export interface LkReadinessAnswer extends LkReadinessSnapshot {
  at: number;
}

/** One mechanism of a machine map as it is kept (contracts §181.2): strings made one line. */
export interface LkMapGroup {
  group: string;
  state: LkMapState;
  signals: number;
  /** The most severe finding's code; only with state `finding`. */
  finding_code?: string;
}

/** The map as it is kept on the link: the event without its `event_id`, `kind` and `at` (§181.2). */
export interface LkMapSnapshot {
  groups: LkMapGroup[];
  /** Groups the device did not list. */
  more: number;
}

/** What `GET /api/assets/:id/device` answers for the map part: the snapshot and its `at` (§181.2). */
export interface LkMapAnswer extends LkMapSnapshot {
  at: number;
}

/** One document of a drawing as it is kept (contracts §189.1): strings made one line. */
export interface LkDrawingDocument {
  key: string;
  title: string;
  revision?: string;
  date?: string;
}

/** One part number of a drawing as it is kept (contracts §189.1): strings made one line. */
export interface LkDrawingPart {
  catalog: string;
  maker?: string;
  words?: string;
  for: { ref: string; kind?: string }[];
  more_for: number;
  sheets: { doc?: string; sheet: number }[];
  by: "person" | "text" | "ai";
  checked: boolean;
  uncertain: boolean;
}

/** The drawing's parts as they are kept on the link: the event without `event_id`, `kind` and `at` (§189.2). `documents` is `[]` for a snapshot with no drawing. */
export interface LkDrawingPartsSnapshot {
  documents: LkDrawingDocument[];
  parts: LkDrawingPart[];
  more: number;
  without_number: number;
}

/** What `GET /api/assets/:id/device` answers for the drawing part: the snapshot, its `at` and the asset's hidden numbers (§189.2). */
export interface LkDrawingPartsAnswer extends LkDrawingPartsSnapshot {
  at: number;
  hidden: string[];
}

/** `GET /api/assets/:id/device` (contracts §181): the asset's live device and what it pushed last. */
export interface AssetDeviceAnswer {
  device: { name: string; software: string | null; last_seen_at: number | null } | null;
  readiness: LkReadinessAnswer | null;
  map: LkMapAnswer | null;
  /** The drawing's part numbers (§189.2); null without a snapshot. */
  drawing_parts: LkDrawingPartsAnswer | null;
  /** Only when the request asked for stops (`?stops=` or `?work_order=`, §181.3): by stop id. */
  stops?: Record<string, LkStopContext>;
}

/**
 * A `readiness` event's snapshot, every string made one line (contracts §181.1); an optional string
 * of nothing is left out. Null when a row's label or a module's name is nothing but white space:
 * that snapshot says nothing about it, so the event is `invalid_event`.
 */
export function readinessSnapshotOf(ev: LkReadinessEvent): LkReadinessSnapshot | null {
  const rows: LkReadinessRow[] = [];
  for (const r of ev.rows) {
    const label = oneLine(r.label);
    if (label === "") return null;
    const row: LkReadinessRow = { key: r.key, label, status: r.status, detail: oneLine(r.detail) };
    if (r.at !== undefined) row.at = r.at;
    rows.push(row);
  }
  const snapshot: LkReadinessSnapshot = { rows };
  if (ev.cabinet) {
    const modules: LkCabinetModule[] = [];
    for (const m of ev.cabinet.modules) {
      const name = oneLine(m.name);
      if (name === "") return null;
      const module: LkCabinetModule = { name, catalog: oneLine(m.catalog), role: m.role };
      const revision = oneLine(m.revision ?? "");
      if (revision !== "") module.revision = revision;
      const slot = oneLine(m.slot ?? "");
      if (slot !== "") module.slot = slot;
      modules.push(module);
    }
    const { counts } = ev.cabinet;
    snapshot.cabinet = {
      counts: {
        controller: counts.controller,
        io: counts.io,
        drive: counts.drive,
        comm: counts.comm,
        other: counts.other,
      },
      modules,
      more: ev.cabinet.more,
    };
  }
  return snapshot;
}

/**
 * A `map_status` event's snapshot, every string made one line (contracts §181.2); a finding code
 * travels only with state `finding`, and an optional string of nothing is left out. Null when a
 * group's name is nothing but white space, or two names become one once they are one line: the
 * name is the group's identity, so that snapshot says nothing about it and the event is
 * `invalid_event`.
 */
export function mapSnapshotOf(ev: LkMapStatusEvent): LkMapSnapshot | null {
  const groups: LkMapGroup[] = [];
  const names = new Set<string>();
  for (const g of ev.groups) {
    const name = oneLine(g.group);
    if (name === "" || names.has(name)) return null;
    names.add(name);
    const group: LkMapGroup = { group: name, state: g.state, signals: g.signals };
    const code = oneLine(g.finding_code ?? "");
    if (g.state === "finding" && code !== "") group.finding_code = code;
    groups.push(group);
  }
  return { groups, more: ev.more };
}

/** How two part numbers compare (contracts §139.1's `codeKey`): trimmed, upper case. Null for a blank one. */
export function partKeyOf(catalog: string): string | null {
  const key = catalog.trim().toUpperCase();
  return key === "" ? null : key;
}

/**
 * A `drawing_parts` event's snapshot, every string made one line (contracts §189.1); an optional
 * string of nothing is left out. Null when a required string (a document's key or title, a number,
 * a ref) is nothing but white space, or when making strings one line breaks a rule the schema
 * checked on the raw text: two documents with one key, two items with one `codeKey`, a sheet whose
 * `doc` is no document: the event is `invalid_event`.
 */
export function drawingPartsSnapshotOf(ev: LkDrawingPartsEvent): LkDrawingPartsSnapshot | null {
  const opt = (v: string | undefined): string | undefined => {
    const line = oneLine(v ?? "");
    return line === "" ? undefined : line;
  };
  const documents: LkDrawingDocument[] = [];
  const keys = new Set<string>();
  for (const d of ev.drawing?.documents ?? []) {
    const key = oneLine(d.key);
    const title = oneLine(d.title);
    if (key === "" || title === "" || keys.has(key)) return null;
    keys.add(key);
    const doc: LkDrawingDocument = { key, title };
    const revision = opt(d.revision);
    const date = opt(d.date);
    if (revision !== undefined) doc.revision = revision;
    if (date !== undefined) doc.date = date;
    documents.push(doc);
  }
  const parts: LkDrawingPart[] = [];
  const numbers = new Set<string>();
  for (const p of ev.parts) {
    const catalog = oneLine(p.catalog);
    const number = partKeyOf(catalog);
    if (number === null || numbers.has(number)) return null;
    numbers.add(number);
    const refs: LkDrawingPart["for"] = [];
    for (const f of p.for) {
      const ref = oneLine(f.ref);
      if (ref === "") return null;
      const item: { ref: string; kind?: string } = { ref };
      const kind = opt(f.kind);
      if (kind !== undefined) item.kind = kind;
      refs.push(item);
    }
    const sheets: LkDrawingPart["sheets"] = [];
    for (const sh of p.sheets) {
      const doc = opt(sh.doc);
      if (sh.doc !== undefined && (doc === undefined || !keys.has(doc))) return null;
      sheets.push(doc === undefined ? { sheet: sh.sheet } : { doc, sheet: sh.sheet });
    }
    const part: LkDrawingPart = {
      catalog,
      for: refs,
      more_for: p.more_for,
      sheets,
      by: p.by,
      checked: p.checked,
      uncertain: p.uncertain,
    };
    const maker = opt(p.maker);
    const words = opt(p.words);
    if (maker !== undefined) part.maker = maker;
    if (words !== undefined) part.words = words;
    parts.push(part);
  }
  return { documents, parts, more: ev.more, without_number: ev.without_number };
}

/** The part numbers a manager hid on an asset (contracts §189.2), in the order they were hidden. */
export function hiddenPartsOf(db: SqliteDriver, assetId: string): string[] {
  return db
    .all<{ part_key: string }>(
      "SELECT part_key FROM lk_drawing_part_hidden WHERE asset_id = $asset ORDER BY hidden_at, part_key",
      { asset: assetId },
    )
    .map((r) => r.part_key);
}

/** The drawing's parts a link holds, or null when it holds none (or a stored text that is no snapshot). */
export function drawingPartsOf(
  db: SqliteDriver,
  link: Pick<LkLinkRow, "drawing_parts_json" | "drawing_parts_at" | "asset_id">,
): LkDrawingPartsAnswer | null {
  if (link.drawing_parts_json === null || link.drawing_parts_at === null) return null;
  try {
    const parsed: unknown = JSON.parse(link.drawing_parts_json);
    if (!isRecord(parsed) || !Array.isArray(parsed.parts) || !Array.isArray(parsed.documents)) {
      return null;
    }
    return {
      at: link.drawing_parts_at,
      ...(parsed as unknown as LkDrawingPartsSnapshot),
      hidden: hiddenPartsOf(db, link.asset_id),
    };
  } catch {
    return null;
  }
}

/** The live link of an asset that has said hello, or undefined (contracts §181): the one a page may show. */
export function boundLinkOf(db: SqliteDriver, assetId: string): LkLinkRow | undefined {
  return db.get<LkLinkRow>(
    `SELECT * FROM lk_device_link
       WHERE asset_id = $asset AND revoked_at IS NULL AND device_id IS NOT NULL
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    { asset: assetId },
  );
}

/** The readiness a link holds, or null when it holds none (or a stored text that is no snapshot). */
export function readinessOf(
  link: Pick<LkLinkRow, "readiness_json" | "readiness_at">,
): LkReadinessAnswer | null {
  if (link.readiness_json === null || link.readiness_at === null) return null;
  try {
    const parsed: unknown = JSON.parse(link.readiness_json);
    if (!isRecord(parsed) || !Array.isArray(parsed.rows)) return null;
    return { at: link.readiness_at, ...(parsed as unknown as LkReadinessSnapshot) };
  } catch {
    return null;
  }
}

/** The map a link holds, or null when it holds none (or a stored text that is no snapshot). */
export function mapOf(link: Pick<LkLinkRow, "map_json" | "map_at">): LkMapAnswer | null {
  if (link.map_json === null || link.map_at === null) return null;
  try {
    const parsed: unknown = JSON.parse(link.map_json);
    if (!isRecord(parsed) || !Array.isArray(parsed.groups)) return null;
    return { at: link.map_at, ...(parsed as unknown as LkMapSnapshot) };
  } catch {
    return null;
  }
}

/** The answer of `GET /api/assets/:id/device` (contracts §181): nothing is written. */
export function assetDeviceOf(db: SqliteDriver, assetId: string): AssetDeviceAnswer {
  const link = boundLinkOf(db, assetId);
  if (!link) return { device: null, readiness: null, map: null, drawing_parts: null };
  return {
    device: {
      name: link.device_name ?? link.name,
      software: link.software,
      last_seen_at: link.last_seen_at,
    },
    readiness: readinessOf(link),
    map: mapOf(link),
    drawing_parts: drawingPartsOf(db, link),
  };
}

/** The snapshot of an asset counted by status, for the Case PDF's line (contracts §181.1). */
export interface LkReadinessCounts {
  at: number;
  total: number;
  saved: number;
  stale: number;
  missing: number;
  unknown: number;
}

/** The asset's snapshot counted by status, or null when its live device sent none. */
export function readinessCountsOf(db: SqliteDriver, assetId: string): LkReadinessCounts | null {
  const link = boundLinkOf(db, assetId);
  const readiness = link ? readinessOf(link) : null;
  if (!readiness) return null;
  const counts: LkReadinessCounts = {
    at: readiness.at,
    total: readiness.rows.length,
    saved: 0,
    stale: 0,
    missing: 0,
    unknown: 0,
  };
  for (const row of readiness.rows) counts[row.status] += 1;
  return counts;
}

// ----- what the machine saw at a stop (contracts §181.3) -----------------------------------------

/** The events that may write a stop's context: its own `stopped` (a), a `finding_opened` (b), a `help_request` (c). */
export const LK_STOP_CONTEXT_KINDS = ["run_state", "finding_opened", "help_request"] as const;
export type LkStopContextKind = (typeof LK_STOP_CONTEXT_KINDS)[number];

/** One row of the server-only `lk_device_stop_context` table (migration `0085_lk_device_stop_context`). */
export interface LkStopContextRow {
  downtime_id: string;
  link_id: string;
  event_id: string;
  kind: LkStopContextKind;
  at: number;
  request_id: string | null;
  code: string;
  message: string;
  upstream: string | null;
  downstream: string | null;
  candidates_json: string;
  check_first: string | null;
  summary: string | null;
  received_at: number;
}

/** The finding behind a stop as an event words it, every string made one line (contracts §181.3). */
export interface StopFinding {
  code: string;
  message: string;
  upstream: string | null;
  downstream: string | null;
  candidates: string[];
  checkFirst: string | null;
  /** The device's one line about its finding graph. */
  summary: string | null;
}

/**
 * The finding a `stopped` or a `help_request` carries, with the event's `graph_summary`, strings
 * made one line; a string of nothing is left out. Null when there is no finding, or its code or
 * message is nothing but white space: that finding says nothing, and the stop gets no context.
 */
export function stopFindingOf(
  finding:
    | {
        code: string;
        message: string;
        upstream?: string;
        downstream?: string;
        candidates: readonly string[];
        check_first?: string;
      }
    | undefined,
  graph: string | undefined,
): StopFinding | null {
  if (!finding) return null;
  const some = (value: string | undefined): string | null => {
    const line = oneLine(value ?? "");
    return line === "" ? null : line;
  };
  const code = some(finding.code);
  const message = some(finding.message);
  if (code === null || message === null) return null;
  return {
    code,
    message,
    upstream: some(finding.upstream),
    downstream: some(finding.downstream),
    candidates: finding.candidates.map(oneLine).filter((c) => c !== ""),
    checkFirst: some(finding.check_first),
    summary: some(graph),
  };
}

/** A `finding_opened`'s finding as a stop's context (the call is already one line each). */
export function stopFindingOfCall(call: FindingCall): StopFinding {
  return {
    code: call.code,
    message: call.message,
    upstream: call.upstream,
    downstream: call.downstream,
    candidates: call.candidates,
    checkFirst: call.checkFirst,
    summary: call.graph,
  };
}

/** One stop's context as `GET /api/assets/:id/device` answers it (contracts §181.3); an optional property is left out. */
export interface LkStopContext {
  /** The event that wrote it: «at the stop» for `run_state`, else «n min after the stop began» (from `at`). */
  kind: LkStopContextKind;
  at: number;
  code: string;
  message: string;
  upstream?: string;
  downstream?: string;
  candidates: string[];
  check_first?: string;
  summary?: string;
  /** The link's `device_name ?? name`, a revoked link too. */
  device: string;
}

/** The row as the route answers it. A stored `candidates_json` that is no list of strings is no candidates. */
export function stopContextOf(row: LkStopContextRow, device: string): LkStopContext {
  let candidates: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.candidates_json);
    if (Array.isArray(parsed))
      candidates = parsed.filter((c): c is string => typeof c === "string");
  } catch {
    candidates = [];
  }
  const out: LkStopContext = {
    kind: row.kind,
    at: row.at,
    code: row.code,
    message: row.message,
    candidates,
    device,
  };
  if (row.upstream !== null) out.upstream = row.upstream;
  if (row.downstream !== null) out.downstream = row.downstream;
  if (row.check_first !== null) out.check_first = row.check_first;
  if (row.summary !== null) out.summary = row.summary;
  return out;
}

/** The contexts of these stops, by stop id, each with the name of the device that saw it; no query for no ids. */
export function stopContextRowsOf(
  db: SqliteDriver,
  downtimeIds: readonly string[],
): Array<{ row: LkStopContextRow; device: string }> {
  if (downtimeIds.length === 0) return [];
  const params: Record<string, string> = {};
  const marks = downtimeIds.map((id, i) => {
    params[`d${i}`] = id;
    return `$d${i}`;
  });
  return db
    .all<LkStopContextRow & { device_name: string | null; link_name: string }>(
      `SELECT c.*, l.device_name AS device_name, l.name AS link_name
         FROM lk_device_stop_context c JOIN lk_device_link l ON l.id = c.link_id
         WHERE c.downtime_id IN (${marks.join(", ")})`,
      params,
    )
    .map(({ device_name: deviceName, link_name: linkName, ...row }) => ({
      row,
      device: deviceName ?? linkName,
    }));
}

/** A live stop of this asset in the store, or null (another asset's, removed, or none). */
function liveStopOf(
  runtime: Pick<SyncRuntime, "authority">,
  assetId: string,
  id: string,
): EditableState | null {
  const state = runtime.authority.store.get("downtime_event", id);
  return state?.cls === "editable" && !state.fields.deleted_at && state.fields.asset_id === assetId
    ? state
    : null;
}

/**
 * The stops a work order is about (contracts §181.3), by the server's own lookup: the live stops of
 * the asset whose `work_order_id` is the order or whose `request_id` names a request accepted into
 * it (or the one the order says it came from), and the stops whose context's `request_id` names
 * such a request — a finding's request is not on the stop. Only stops with a context count: the
 * newest three by the stop's start. Nothing for an order that is removed or of another asset.
 */
function stopsOfWorkOrder(
  runtime: Pick<SyncRuntime, "db" | "authority">,
  assetId: string,
  workOrderId: string,
): string[] {
  const store = runtime.authority.store;
  const wo = store.get("work_order", workOrderId);
  if (wo?.cls !== "editable" || wo.fields.deleted_at || wo.fields.asset_id !== assetId) return [];
  const requests = new Set<string>();
  const source = text(wo.fields, "source_request_id");
  if (source) requests.add(source);
  for (const r of store.scan("request")) {
    if (r.cls === "editable" && !r.fields.deleted_at && r.fields.work_order_id === workOrderId) {
      requests.add(r.entity_id);
    }
  }
  const stops = new Set<string>();
  for (const state of store.scan("downtime_event")) {
    if (state.cls !== "editable" || state.fields.deleted_at || state.fields.asset_id !== assetId) {
      continue;
    }
    const requestId = text(state.fields, "request_id");
    if (state.fields.work_order_id === workOrderId || (requestId && requests.has(requestId))) {
      stops.add(state.entity_id);
    }
  }
  if (requests.size > 0) {
    const params: Record<string, string> = {};
    const marks = [...requests].map((id, i) => {
      params[`r${i}`] = id;
      return `$r${i}`;
    });
    for (const row of runtime.db.all<{ downtime_id: string }>(
      `SELECT downtime_id FROM lk_device_stop_context WHERE request_id IN (${marks.join(", ")})`,
      params,
    )) {
      if (liveStopOf(runtime, assetId, row.downtime_id)) stops.add(row.downtime_id);
    }
  }
  const started = (id: string): number =>
    Number(liveStopOf(runtime, assetId, id)?.fields.started_at ?? 0);
  return stopContextRowsOf(runtime.db, [...stops])
    .map(({ row }) => row.downtime_id)
    .sort((a, b) => started(b) - started(a) || (a < b ? 1 : -1))
    .slice(0, LK_STOP_CONTEXT_WORK_ORDER_MAX);
}

/**
 * What the machine saw at the asset's live stops (contracts §181.3): the contexts of the asked
 * stops and, for a work order, of the stops it is about (`stopsOfWorkOrder`). A stop is left out
 * when it is not a live stop of this asset or has no context.
 */
export function stopContextsOf(
  runtime: Pick<SyncRuntime, "db" | "authority">,
  assetId: string,
  asked: { stops: readonly string[]; workOrder: string | null },
): Record<string, LkStopContext> {
  const wanted = new Set(asked.stops.filter((id) => liveStopOf(runtime, assetId, id)));
  if (asked.workOrder !== null) {
    for (const id of stopsOfWorkOrder(runtime, assetId, asked.workOrder)) wanted.add(id);
  }
  const out: Record<string, LkStopContext> = {};
  for (const { row, device } of stopContextRowsOf(runtime.db, [...wanted])) {
    out[row.downtime_id] = stopContextOf(row, device);
  }
  return out;
}

/** The meter a counter is kept on, as it is made (contracts §150.2). */
export const LK_COUNTER_METERS: Record<LkCounter, { name: string; unit: string }> = {
  run_seconds: { name: "Run hours (LineKeeper)", unit: "h" },
  cycles: { name: "Cycles (LineKeeper)", unit: "cycles" },
};
/** The note of a meter the bridge made (contracts §150.2). */
export const LK_COUNTER_METER_NOTE =
  "Readings come from the LineKeeper On device connected to this machine. A reading typed here by hand mixes with its count.";

/**
 * The id of the meter of an asset and counter (contracts §150.2): from the asset and its creation
 * time, so a device connected again, or the next device on the asset, writes to the same meter.
 */
export function counterMeterId(
  assetId: string,
  assetCreatedAt: number,
  counter: LkCounter,
): string {
  return derivedUlid(assetCreatedAt, `lk-meter|${assetId}|${counter}`);
}

/** The id of the reading a `counter` event makes: from the link and the event, so a retry writes nothing twice (§150.3). */
export function counterReadingId(linkId: string, eventId: string, at: number): string {
  return derivedUlid(at, `lk-reading|${linkId}|${eventId}`);
}

/** The reading of a total (contracts §150.3): hours to 0.001 for `run_seconds`, the cycles as they are. */
export function counterValue(counter: LkCounter, total: number): number {
  return counter === "run_seconds" ? Math.round((total * 1000) / 3600) / 1000 : total;
}

/** The document a file is kept in, as it is made (contracts §152.2). */
export const LK_FILE_DOCUMENTS: Record<LkFileSlot, { title: string }> = {
  program: { title: "PLC program (LineKeeper)" },
  hmi: { title: "HMI project (LineKeeper)" },
};
/** The description of a document the bridge made (contracts §152.2). */
export const LK_FILE_DOCUMENT_DESCRIPTION =
  "Kept by the LineKeeper On device connected to this machine. A new revision arrives when the file on the device changes.";

/**
 * The id of the document of an asset and slot (contracts §152.2): from the asset and its creation
 * time, so a device connected again, or the next device on the asset, keeps writing to the same one.
 */
export function fileDocumentId(assetId: string, assetCreatedAt: number, slot: LkFileSlot): string {
  return derivedUlid(assetCreatedAt, `lk-doc|${assetId}|${slot}`);
}

/** The id of the link that shows that document on its asset (contracts §152.2). */
export function fileLinkId(assetId: string, assetCreatedAt: number, slot: LkFileSlot): string {
  return derivedUlid(assetCreatedAt, `lk-doc-link|${assetId}|${slot}`);
}

/** The states a request may be in while a call about it is still the same call (§149.2). */
const OPEN_REQUEST_STATES: readonly LkRequestState[] = ["new", "accepted", "in_progress"];
/** Merges followed to the request that answers for a merged one (§149.4). */
const MERGE_STEPS_MAX = 5;

export type CreateLinkResult =
  | { ok: true; row: LkLinkRow; secret: string }
  | { ok: false; status: 404 | 409; error: "asset_not_found" | "asset_has_device" };

/** What an event came to, before its receipt is written. */
interface Outcome {
  status: "accepted" | "ignored";
  reason?: LkIgnoreReason;
  downtime_id?: string;
  /** A `help_request` or a `finding_*`: the request it made, joined or commented; stored as the receipt's `record_id` (§149, §151). */
  request_id?: string;
  /** A `help_request` that was the same call as an open request, or a `finding_opened` its key's open request stood for. */
  repeat?: true;
  /** A `counter`: the reading it made; stored as the receipt's `record_id`, never answered (§150.3). */
  record_id?: string;
  /** The authority's own reason for a `rejected` event (on the first answer only). */
  detail?: string;
  /** The link's `open_downtime_id` after this event: a record id, null to clear it, undefined to leave it. */
  open?: string | null;
  /** A `readiness` snapshot that replaces the link's: written with the receipt, in one transaction (§181.1). */
  readiness?: { json: string; at: number };
  /** A `map_status` snapshot that replaces the link's: written with the receipt, in one transaction (§181.2). */
  map?: { json: string; at: number };
  /** A `drawing_parts` snapshot that replaces the link's: written with the receipt, in one transaction (§189.1). */
  drawing_parts?: { json: string; at: number };
}

/** The context an accepted event writes for a stop, if it is the first (contracts §181.3). */
interface StopContextWrite {
  downtime_id: string;
  kind: LkStopContextKind;
  /** The request the event made or joined, else null. */
  request_id: string | null;
  finding: StopFinding;
}

/** The refusals a whole request can end in (the routes turn them into statuses). */
export type LkIngestRefusal =
  | { ok: false; status: 401; error: "unauthorized" }
  | { ok: false; status: 410; error: "asset_gone" }
  | { ok: false; status: 409; error: "hello_first" | "device_mismatch" };

/** What a file came to: the answer, or the authority's refusal of the write (contracts §152.2). */
export type LkFileResult =
  | { ok: true; answer: LkFileAnswer }
  | LkIngestRefusal
  | { ok: false; status: 409; error: "rejected"; reason?: string };

export class LkDevices {
  private readonly runtime: SyncRuntime;
  /** Per link: the tail of its queue, so that two requests of one device never interleave. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(runtime: SyncRuntime) {
    this.runtime = runtime;
  }

  /** The asset of a link as an admin sees it, from the authority's state (a removed asset keeps its name). */
  summaryOf(row: LkLinkRow): LkDeviceSummary {
    const asset = this.runtime.authority.store.get("asset", row.asset_id);
    const fields = asset?.cls === "editable" ? asset.fields : null;
    return {
      id: row.id,
      name: row.name,
      asset_id: row.asset_id,
      asset_code: fields ? text(fields, "code") : null,
      asset_name: fields ? text(fields, "name") : null,
      site_id: fields ? text(fields, "site_id") : null,
      hint: row.hint,
      device_id: row.device_id,
      device_name: row.device_name,
      software: row.software,
      created_by: row.created_by,
      created_at: row.created_at,
      bound_at: row.bound_at,
      last_seen_at: row.last_seen_at,
      revoked_at: row.revoked_at,
      revoked_by: row.revoked_by,
    };
  }

  summaries(): LkDeviceSummary[] {
    return allLinks(this.runtime.db).map((row) => this.summaryOf(row));
  }

  /** The live asset a link is for, or null (removed, or never was). */
  assetOf(row: Pick<LkLinkRow, "asset_id">): EditableState | null {
    return liveState(this.runtime, "asset", row.asset_id);
  }

  /**
   * Makes a link (contracts §146.1): a live asset, at most one live link per asset. Synchronous from
   * the check to the insert, so two requests cannot both take the asset. The secret is in the
   * result and nowhere else.
   */
  create(input: { name: string; assetId: string; by: string }): CreateLinkResult {
    const { runtime } = this;
    if (!liveState(runtime, "asset", input.assetId)) {
      return { ok: false, status: 404, error: "asset_not_found" };
    }
    const taken = runtime.db.get(
      "SELECT 1 AS x FROM lk_device_link WHERE asset_id = $asset AND revoked_at IS NULL",
      { asset: input.assetId },
    );
    if (taken !== undefined) return { ok: false, status: 409, error: "asset_has_device" };
    const { secret, hash, hint } = newDeviceSecret();
    const now = runtime.now();
    const row: LkLinkRow = {
      id: ulid(now),
      name: input.name,
      asset_id: input.assetId,
      token_hash: hash,
      hint,
      device_id: null,
      device_name: null,
      software: null,
      open_downtime_id: null,
      created_by: input.by,
      created_at: now,
      bound_at: null,
      last_seen_at: null,
      revoked_at: null,
      revoked_by: null,
      readiness_json: null,
      readiness_at: null,
      map_json: null,
      map_at: null,
      drawing_parts_json: null,
      drawing_parts_at: null,
    };
    runtime.db.run(
      `INSERT INTO lk_device_link (id, name, asset_id, token_hash, hint, device_id, device_name,
         software, open_downtime_id, created_by, created_at, bound_at, last_seen_at, revoked_at,
         revoked_by, readiness_json, readiness_at, map_json, map_at, drawing_parts_json,
         drawing_parts_at)
       VALUES ($id, $name, $asset_id, $token_hash, $hint, $device_id, $device_name, $software,
         $open_downtime_id, $created_by, $created_at, $bound_at, $last_seen_at, $revoked_at,
         $revoked_by, $readiness_json, $readiness_at, $map_json, $map_at, $drawing_parts_json,
         $drawing_parts_at)`,
      { ...row },
    );
    return { ok: true, row, secret };
  }

  /** Revokes a link (contracts §146.1). False when it was revoked already (or is none). */
  revoke(id: string, by: string): boolean {
    return (
      this.runtime.db.run(
        "UPDATE lk_device_link SET revoked_at = $now, revoked_by = $by WHERE id = $id AND revoked_at IS NULL",
        { id, by, now: this.runtime.now() },
      ).changes > 0
    );
  }

  /** `last_seen_at`: every authenticated request (contracts §146.2). */
  touch(id: string, now: number): void {
    this.runtime.db.run("UPDATE lk_device_link SET last_seen_at = $now WHERE id = $id", {
      id,
      now,
    });
  }

  /**
   * The first hello binds the link to the device; a later one from the same device refreshes its name
   * and software; another device id is a mismatch (contracts §146.3). Synchronous, so two hellos of
   * one link cannot both bind it.
   */
  bind(
    link: LkLinkRow,
    hello: { device_id: string; device_name: string; software: string },
  ): "bound" | "refreshed" | "mismatch" {
    const db = this.runtime.db;
    if (link.device_id === null) {
      db.run(
        `UPDATE lk_device_link SET device_id = $device_id, device_name = $device_name,
           software = $software, bound_at = $now WHERE id = $id AND device_id IS NULL`,
        { id: link.id, ...hello, now: this.runtime.now() },
      );
      return "bound";
    }
    if (link.device_id !== hello.device_id) return "mismatch";
    db.run(
      "UPDATE lk_device_link SET device_name = $device_name, software = $software WHERE id = $id",
      { id: link.id, device_name: hello.device_name, software: hello.software },
    );
    return "refreshed";
  }

  // ----- events --------------------------------------------------------------------------------

  /** Runs `job` after every earlier job of `key` has finished; a failed job does not stop the queue. */
  private enqueue<T>(key: string, job: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.then(job);
    const tail = next.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return next;
  }

  /**
   * The events of one request, in order (contracts §146.4), one request per link at a time. The link
   * is read again once the request's turn comes: it may have been revoked, bound to another device or
   * lost its asset while it waited.
   */
  ingest(
    linkId: string,
    envelope: LkEventsEnvelope,
  ): Promise<{ ok: true; results: LkEventResult[] } | LkIngestRefusal> {
    return this.enqueue(linkId, async () => {
      const link = linkById(this.runtime.db, linkId);
      if (!link || link.revoked_at !== null) {
        return { ok: false, status: 401, error: "unauthorized" } as const;
      }
      if (!this.assetOf(link)) return { ok: false, status: 410, error: "asset_gone" } as const;
      if (link.device_id === null) return { ok: false, status: 409, error: "hello_first" } as const;
      if (link.device_id !== envelope.device_id) {
        return { ok: false, status: 409, error: "device_mismatch" } as const;
      }
      const results: LkEventResult[] = [];
      for (const raw of envelope.events) {
        results.push(await this.one(linkId, envelope.sent_at, raw));
      }
      return { ok: true, results } as const;
    });
  }

  /**
   * A file of the device (contracts §152): one request per link at a time, like the events, and the
   * link read again once its turn comes. The bytes have been checked by the route (length, sha256,
   * L5X) and are at most `maxBytes`.
   */
  file(
    linkId: string,
    meta: LkFileMeta,
    bytes: Uint8Array,
    maxBytes: number,
  ): Promise<LkFileResult> {
    return this.enqueue(linkId, async () => {
      const link = linkById(this.runtime.db, linkId);
      if (!link || link.revoked_at !== null) {
        return { ok: false, status: 401, error: "unauthorized" } as const;
      }
      const asset = this.assetOf(link);
      if (!asset) return { ok: false, status: 410, error: "asset_gone" } as const;
      if (link.device_id === null) return { ok: false, status: 409, error: "hello_first" } as const;
      if (link.device_id !== meta.device_id) {
        return { ok: false, status: 409, error: "device_mismatch" } as const;
      }
      return this.keepFile(link, asset, meta, bytes, maxBytes);
    });
  }

  /**
   * What a file does (contracts §152.2): one document per asset and slot, made on the first file
   * with its link to the asset and its first revision; later a revision only when the sha256 differs
   * from the blob of the current one. Everything is the system actor's, with `_lk`. A document
   * removed in LK Up is not made again. The bytes are stored once, as every blob (`/api/report`).
   */
  private async keepFile(
    link: LkLinkRow,
    asset: EditableState,
    meta: LkFileMeta,
    bytes: Uint8Array,
    maxBytes: number,
  ): Promise<LkFileResult> {
    const { runtime } = this;
    const store = runtime.authority.store;
    const assetCreatedAt = Number(asset.fields.created_at) || 0;
    const documentId = fileDocumentId(link.asset_id, assetCreatedAt, meta.slot);
    const doc = store.get("document", documentId);
    if (doc?.cls === "editable" && doc.fields.deleted_at) {
      return {
        ok: true,
        answer: { status: "ignored", reason: "document_gone", document_id: documentId },
      };
    }
    const live = doc?.cls === "editable" ? doc : null;
    const currentId = live ? text(live.fields, "current_revision_id") : null;
    if (currentId !== null) {
      const current = store.get("document_revision", currentId);
      if (
        current?.cls === "row" &&
        current.retracted_by === null &&
        current.fields.blob_sha === meta.sha256
      ) {
        return {
          ok: true,
          answer: { status: "unchanged", document_id: documentId, revision_id: currentId },
        };
      }
    }

    const sha = meta.sha256;
    const mime = lkFileType(meta.slot, bytes);
    const now = runtime.now();
    if (!runtime.blobs.has(sha)) {
      runtime.blobs.writeChunk(sha, 0, bytes);
      const filed = await runtime.blobs.complete(sha, bytes.byteLength, maxBytes);
      if (!filed.ok) throw new Error(`the file of lk_device_link ${link.id} could not be stored`);
    }
    insertBlobRow(runtime.db, {
      sha256: sha,
      size: bytes.byteLength,
      mime,
      created_at: now,
      created_by: SYSTEM_ACTOR_ID,
    });

    const lk = { _lk: { link: link.id } };
    const siteId = text(asset.fields, "site_id") ?? "";
    const name = oneLine(link.device_name ?? "") || oneLine(link.name);
    const revisionId = ulid(now);
    const writes: InstanceWrite[] = [];
    if (live === null) {
      writes.push(
        {
          entity: "document",
          entity_id: documentId,
          kind: "create",
          payload: {
            site_id: siteId,
            title: LK_FILE_DOCUMENTS[meta.slot].title,
            description: LK_FILE_DOCUMENT_DESCRIPTION,
            kind: "other",
            access_class: "general",
            created_at: now,
            updated_at: now,
            ...lk,
          },
        },
        {
          entity: "document_link",
          entity_id: fileLinkId(link.asset_id, assetCreatedAt, meta.slot),
          kind: "create",
          payload: {
            site_id: siteId,
            document_id: documentId,
            entity: "asset",
            entity_id: link.asset_id,
            pinned: false,
            created_at: now,
            updated_at: now,
            ...lk,
          },
        },
      );
    }
    writes.push(
      {
        entity: "document_revision",
        entity_id: revisionId,
        kind: "append",
        payload: {
          document_id: documentId,
          blob_sha: sha,
          file_name: oneLine(meta.file_name),
          mime,
          size: bytes.byteLength,
          label: this.siteWall(asset, meta.taken_at).date,
          note: `From LineKeeper device ${name}`,
          by: SYSTEM_ACTOR_ID,
          at: now,
          ...lk,
        },
      },
      {
        entity: "document",
        entity_id: documentId,
        kind: "update",
        payload: { current_revision_id: revisionId, updated_at: now, ...lk },
      },
    );
    const res = await runtime.instanceOps(writes);
    const refused = res.rejected[0];
    if (refused) return { ok: false, status: 409, error: "rejected", reason: refused.reason };
    return {
      ok: true,
      answer: { status: "accepted", document_id: documentId, revision_id: revisionId },
    };
  }

  /** One event: the receipt if there is one, else its schema, else what it does (contracts §146.4–146.5). */
  private async one(linkId: string, sentAt: number, raw: unknown): Promise<LkEventResult> {
    const { runtime } = this;
    const rec = isRecord(raw) ? raw : null;
    const eventId = typeof rec?.event_id === "string" ? rec.event_id : null;
    const echo = eventId === null ? null : eventId.slice(0, 64);
    const ignored = (reason: LkIgnoreReason): LkEventResult => ({
      event_id: echo,
      status: "ignored",
      reason,
    });
    if (rec === null || eventId === null || !LK_EVENT_ID_RE.test(eventId)) {
      return ignored("invalid_event");
    }
    let hash: string;
    try {
      hash = sha256Hex(canonicalJson(rec));
    } catch {
      return ignored("invalid_event");
    }
    const prior = receiptOf(runtime.db, linkId, eventId);
    if (prior) {
      if (prior.content_hash !== hash) return ignored("event_id_reused");
      const again: LkEventResult = { event_id: eventId, status: "duplicate" };
      if (prior.reason !== null) again.reason = prior.reason as LkIgnoreReason;
      if (prior.downtime_id !== null) again.downtime_id = prior.downtime_id;
      if (prior.kind === "help_request" && prior.record_id !== null) {
        again.request_id = prior.record_id;
        // A new request has the id its event derives (§149.2); any other is one a repeat joined.
        if (prior.record_id !== helpRequestId(linkId, eventId, prior.at)) again.repeat = true;
      }
      if (prior.kind === "finding_opened" && prior.record_id !== null) {
        again.request_id = prior.record_id;
        // The same for a finding (§151.2): a request the event did not make was joined.
        if (prior.record_id !== findingRequestId(linkId, eventId, prior.at)) again.repeat = true;
      }
      if (prior.kind === "finding_closed" && prior.record_id !== null) {
        again.request_id = prior.record_id;
      }
      return again;
    }
    if (typeof rec.kind !== "string") return ignored("invalid_event");
    if (!(LK_EVENT_KINDS as readonly string[]).includes(rec.kind)) return ignored("unknown_kind");
    // Each kind: its schema, the future check, and what it does (the outcome).
    let kind: (typeof LK_EVENT_KINDS)[number];
    let at: number;
    let outcome: Outcome;
    // A finding's receipt names its key (§151), whatever the event came to.
    let subject: string | null = null;
    // What the machine saw at a stop (§181.3), when this event is the first to say it.
    let context: StopContextWrite | null = null;
    if (rec.kind === "stop_cause") {
      const parsed = LkStopCauseEventSchema.safeParse(rec);
      if (!parsed.success) return ignored("invalid_event");
      const code = oneLine(parsed.data.code);
      if (code === "") return ignored("invalid_event");
      if (parsed.data.at > sentAt + LK_FUTURE_SLACK_MS) return ignored("in_future");
      kind = "stop_cause";
      at = parsed.data.at;
      outcome = await this.stopCause(linkId, at, code, oneLine(parsed.data.text));
    } else if (rec.kind === "help_request") {
      const parsed = LkHelpRequestEventSchema.safeParse(rec);
      if (!parsed.success) return ignored("invalid_event");
      if (parsed.data.at > sentAt + LK_FUTURE_SLACK_MS) return ignored("in_future");
      kind = "help_request";
      at = parsed.data.at;
      outcome = await this.helpRequest(linkId, eventId, parsed.data);
      if (outcome.status === "accepted") {
        const finding = stopFindingOf(parsed.data.finding, parsed.data.graph_summary);
        const stop = finding ? this.stopOfCall(this.linkOf(linkId), at) : null;
        if (finding && stop) {
          context = {
            downtime_id: stop.entity_id,
            kind,
            request_id: outcome.request_id ?? null,
            finding,
          };
        }
      }
    } else if (rec.kind === "counter") {
      const parsed = LkCounterEventSchema.safeParse(rec);
      if (!parsed.success) return ignored("invalid_event");
      if (parsed.data.at > sentAt + LK_FUTURE_SLACK_MS) return ignored("in_future");
      kind = "counter";
      at = parsed.data.at;
      outcome = await this.counter(linkId, eventId, parsed.data);
    } else if (rec.kind === "finding_opened") {
      const parsed = LkFindingOpenedEventSchema.safeParse(rec);
      if (!parsed.success) return ignored("invalid_event");
      const call = findingCallOf(parsed.data);
      if (call === null) return ignored("invalid_event");
      if (parsed.data.at > sentAt + LK_FUTURE_SLACK_MS) return ignored("in_future");
      kind = "finding_opened";
      at = parsed.data.at;
      subject = parsed.data.key;
      outcome = await this.findingOpened(linkId, eventId, parsed.data.key, call);
      if (outcome.status === "accepted") {
        const stop = this.stopForFinding(this.linkOf(linkId), at);
        if (stop) {
          context = {
            downtime_id: stop.entity_id,
            kind,
            request_id: outcome.request_id ?? null,
            finding: stopFindingOfCall(call),
          };
        }
      }
    } else if (rec.kind === "readiness") {
      const parsed = LkReadinessEventSchema.safeParse(rec);
      if (!parsed.success) return ignored("invalid_event");
      const snapshot = readinessSnapshotOf(parsed.data);
      if (snapshot === null) return ignored("invalid_event");
      if (parsed.data.at > sentAt + LK_FUTURE_SLACK_MS) return ignored("in_future");
      kind = "readiness";
      at = parsed.data.at;
      outcome = this.readiness(linkId, at, snapshot);
    } else if (rec.kind === "map_status") {
      const parsed = LkMapStatusEventSchema.safeParse(rec);
      if (!parsed.success) return ignored("invalid_event");
      const snapshot = mapSnapshotOf(parsed.data);
      if (snapshot === null) return ignored("invalid_event");
      if (parsed.data.at > sentAt + LK_FUTURE_SLACK_MS) return ignored("in_future");
      kind = "map_status";
      at = parsed.data.at;
      outcome = this.mapStatus(linkId, at, snapshot);
    } else if (rec.kind === "drawing_parts") {
      const parsed = LkDrawingPartsEventSchema.safeParse(rec);
      if (!parsed.success) return ignored("invalid_event");
      const snapshot = drawingPartsSnapshotOf(parsed.data);
      if (snapshot === null) return ignored("invalid_event");
      if (parsed.data.at > sentAt + LK_FUTURE_SLACK_MS) return ignored("in_future");
      kind = "drawing_parts";
      at = parsed.data.at;
      outcome = this.drawingParts(linkId, at, snapshot);
    } else if (rec.kind === "finding_closed") {
      const parsed = LkFindingClosedEventSchema.safeParse(rec);
      if (!parsed.success) return ignored("invalid_event");
      if (parsed.data.at > sentAt + LK_FUTURE_SLACK_MS) return ignored("in_future");
      kind = "finding_closed";
      at = parsed.data.at;
      subject = parsed.data.key;
      outcome = await this.findingClosed(linkId, eventId, parsed.data.key, at);
    } else {
      const parsed = LkRunStateEventSchema.safeParse(rec);
      if (!parsed.success) return ignored("invalid_event");
      if (parsed.data.at > sentAt + LK_FUTURE_SLACK_MS) return ignored("in_future");
      kind = "run_state";
      at = parsed.data.at;
      outcome = await this.runState(linkId, parsed.data);
      if (parsed.data.state === "stopped" && outcome.status === "accepted" && outcome.downtime_id) {
        const finding = stopFindingOf(parsed.data.finding, parsed.data.graph_summary);
        if (finding) {
          context = { downtime_id: outcome.downtime_id, kind, request_id: null, finding };
        }
      }
    }
    const db = runtime.db;
    db.transaction(() => {
      if (outcome.open !== undefined) {
        db.run("UPDATE lk_device_link SET open_downtime_id = $open WHERE id = $id", {
          id: linkId,
          open: outcome.open,
        });
      }
      if (outcome.readiness !== undefined) {
        db.run(
          "UPDATE lk_device_link SET readiness_json = $json, readiness_at = $at WHERE id = $id",
          { id: linkId, json: outcome.readiness.json, at: outcome.readiness.at },
        );
      }
      if (outcome.map !== undefined) {
        db.run("UPDATE lk_device_link SET map_json = $json, map_at = $at WHERE id = $id", {
          id: linkId,
          json: outcome.map.json,
          at: outcome.map.at,
        });
      }
      if (outcome.drawing_parts !== undefined) {
        db.run(
          "UPDATE lk_device_link SET drawing_parts_json = $json, drawing_parts_at = $at WHERE id = $id",
          { id: linkId, json: outcome.drawing_parts.json, at: outcome.drawing_parts.at },
        );
      }
      // Contracts §181.3: one row per stop, the first event's; a later one finds the row and leaves it.
      if (context !== null) {
        db.run(
          `INSERT OR IGNORE INTO lk_device_stop_context (downtime_id, link_id, event_id, kind, at,
             request_id, code, message, upstream, downstream, candidates_json, check_first, summary,
             received_at)
           VALUES ($stop, $link, $event, $kind, $at, $request, $code, $message, $upstream,
             $downstream, $candidates, $check, $summary, $received)`,
          {
            stop: context.downtime_id,
            link: linkId,
            event: eventId,
            kind: context.kind,
            at,
            request: context.request_id,
            code: context.finding.code,
            message: context.finding.message,
            upstream: context.finding.upstream,
            downstream: context.finding.downstream,
            candidates: JSON.stringify(context.finding.candidates),
            check: context.finding.checkFirst,
            summary: context.finding.summary,
            received: runtime.now(),
          },
        );
      }
      db.run(
        `INSERT INTO lk_device_event (link_id, event_id, kind, at, content_hash, status, reason,
           downtime_id, record_id, subject, received_at)
         VALUES ($link, $event, $kind, $at, $hash, $status, $reason, $downtime, $record, $subject,
           $received)`,
        {
          link: linkId,
          event: eventId,
          kind,
          at,
          hash,
          status: outcome.status,
          reason: outcome.reason ?? null,
          downtime: outcome.downtime_id ?? null,
          record: outcome.record_id ?? outcome.request_id ?? null,
          subject,
          received: runtime.now(),
        },
      );
    });
    const result: LkEventResult = { event_id: eventId, status: outcome.status };
    if (outcome.reason) result.reason = outcome.reason;
    if (outcome.downtime_id) result.downtime_id = outcome.downtime_id;
    if (outcome.request_id) result.request_id = outcome.request_id;
    if (outcome.repeat) result.repeat = true;
    if (outcome.detail) result.detail = outcome.detail;
    return result;
  }

  /**
   * What a `readiness` does (contracts §181.1): the newest snapshot is kept on the link, replacing
   * the one before it; an `at` that is not later than the kept one is `stale_snapshot` (an equal
   * one too: a resend under another event id is not news). No op and no change log row; the write
   * and the receipt are one transaction (`one`). It runs in the link's queue, so the check is exact.
   */
  private readiness(linkId: string, at: number, snapshot: LkReadinessSnapshot): Outcome {
    const link = linkById(this.runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    if (link.readiness_at !== null && at <= link.readiness_at) {
      return { status: "ignored", reason: "stale_snapshot" };
    }
    return { status: "accepted", readiness: { json: JSON.stringify(snapshot), at } };
  }

  /**
   * What a `map_status` does (contracts §181.2), with `readiness`'s rule: the newest snapshot is
   * kept on the link; an `at` that is not later than the kept one (an equal one too) is
   * `stale_snapshot`. No op and no change log row; the write and the receipt are one transaction.
   */
  private mapStatus(linkId: string, at: number, snapshot: LkMapSnapshot): Outcome {
    const link = linkById(this.runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    if (link.map_at !== null && at <= link.map_at) {
      return { status: "ignored", reason: "stale_snapshot" };
    }
    return { status: "accepted", map: { json: JSON.stringify(snapshot), at } };
  }

  /**
   * What a `drawing_parts` does (contracts §189.1), with `readiness`'s rule: the newest snapshot is
   * kept on the link; an `at` that is not later than the kept one (an equal one too) is
   * `stale_snapshot`. No op, no change log row, no notice; the write and the receipt are one
   * transaction. A hidden number (§189.2) is the asset's, not the snapshot's, so it is not touched.
   */
  private drawingParts(linkId: string, at: number, snapshot: LkDrawingPartsSnapshot): Outcome {
    const link = linkById(this.runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    if (link.drawing_parts_at !== null && at <= link.drawing_parts_at) {
      return { status: "ignored", reason: "stale_snapshot" };
    }
    return { status: "accepted", drawing_parts: { json: JSON.stringify(snapshot), at } };
  }

  /**
   * The stop of this link that covers `at` (contracts §148.1): a live stop of the link's asset with
   * `source = device` that this link answered (a receipt of a `run_state` names it), started at or
   * before `at` and still open or ended at or after it. Several: the latest started.
   */
  private stopCovering(link: LkLinkRow, at: number): EditableState | null {
    const { runtime } = this;
    let best: EditableState | null = null;
    for (const state of runtime.authority.store.scan("downtime_event")) {
      if (state.cls !== "editable" || state.fields.deleted_at) continue;
      const f = state.fields;
      if (f.asset_id !== link.asset_id || downtimeSourceOf(f.source) !== "device") continue;
      const started = Number(f.started_at ?? 0);
      if (started > at || (f.ended_at != null && Number(f.ended_at) < at)) continue;
      const answered = runtime.db.get(
        `SELECT 1 AS x FROM lk_device_event WHERE link_id = $link AND downtime_id = $stop
           AND kind = 'run_state' AND status = 'accepted' LIMIT 1`,
        { link: link.id, stop: state.entity_id },
      );
      if (answered === undefined) continue;
      const later =
        best === null ||
        started > Number(best.fields.started_at ?? 0) ||
        (started === Number(best.fields.started_at ?? 0) && state.entity_id > best.entity_id);
      if (later) best = state;
    }
    return best;
  }

  /**
   * What a `stop_cause` does (contracts §148.2): one line `Alarm <code>: <text>` appended to the
   * note of the link's stop that covers `at`; the same code on the same stop is not added twice.
   * An update through `instanceOps` with `_lk`, so History names the device (§147.5).
   */
  private async stopCause(
    linkId: string,
    at: number,
    code: string,
    alarmText: string,
  ): Promise<Outcome> {
    const { runtime } = this;
    const link = linkById(runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    const stop = this.stopCovering(link, at);
    if (!stop) return { status: "ignored", reason: "no_stop" };
    const note = text(stop.fields, "note") ?? "";
    if (noteHasCause(note, code)) return { status: "accepted", downtime_id: stop.entity_id };
    const kept = note.trimEnd();
    const line = causeLine(code, alarmText);
    const res = await runtime.instanceOps([
      {
        entity: "downtime_event",
        entity_id: stop.entity_id,
        kind: "update",
        payload: {
          note: kept === "" ? line : `${kept}\n${line}`,
          updated_at: runtime.now(),
          _lk: { link: link.id },
        },
      },
    ]);
    const refused = res.rejected[0];
    if (refused) return { status: "ignored", reason: "rejected", detail: refused.reason };
    return { status: "accepted", downtime_id: stop.entity_id };
  }

  // ----- help requests (contracts §149) ---------------------------------------------------------

  /**
   * The stop of a call (contracts §149.2): the link's open stop while it is live, not ended and
   * started at or before `at` (a device stop, or a person's stop the device adopted), else the stop
   * that covers `at` (§148.2).
   */
  private stopOfCall(link: LkLinkRow, at: number): EditableState | null {
    if (link.open_downtime_id !== null) {
      const open = liveState(this.runtime, "downtime_event", link.open_downtime_id);
      if (open && open.fields.ended_at == null && Number(open.fields.started_at ?? 0) <= at) {
        return open;
      }
    }
    return this.stopCovering(link, at);
  }

  /** The link of a queued event, read when its turn comes (the queue re-reads it, so it is there). */
  private linkOf(linkId: string): LkLinkRow {
    const link = linkById(this.runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    return link;
  }

  /**
   * The stop a `finding_opened` at `at` belongs to (contracts §181.3, path b): the latest started
   * live stop that an accepted `run_state` receipt of this link names — a device's own, or a
   * person's it adopted — with `started_at ≤ at ≤ (ended_at ?? ∞) + LK_STOP_CONTEXT_GRACE_MS`. A
   * finding opens one to two minutes after the stop it explains, so the window runs on after the
   * stop's end.
   */
  private stopForFinding(link: LkLinkRow, at: number): EditableState | null {
    const named = this.runtime.db.all<{ downtime_id: string }>(
      `SELECT DISTINCT downtime_id FROM lk_device_event
         WHERE link_id = $link AND kind = 'run_state' AND status = 'accepted'
           AND downtime_id IS NOT NULL`,
      { link: link.id },
    );
    let best: EditableState | null = null;
    for (const { downtime_id: id } of named) {
      const stop = liveState(this.runtime, "downtime_event", id);
      if (!stop) continue;
      const started = Number(stop.fields.started_at ?? 0);
      if (started > at) continue;
      if (
        stop.fields.ended_at != null &&
        at > Number(stop.fields.ended_at) + LK_STOP_CONTEXT_GRACE_MS
      ) {
        continue;
      }
      const later =
        best === null ||
        started > Number(best.fields.started_at ?? 0) ||
        (started === Number(best.fields.started_at ?? 0) && stop.entity_id > best.entity_id);
      if (later) best = stop;
    }
    return best;
  }

  /**
   * The state of a request as the device is told it (contracts §149.4), the number of the asked
   * request and the later `updated_at` of the request that answers (after its merges) and of that
   * one's work order. `receivedAt` stands in for `updated_at` when the record is not in the store.
   */
  requestState(
    requestId: string,
    receivedAt: number,
  ): { number: string | null; state: LkRequestState; updated_at: number } {
    const store = this.runtime.authority.store;
    const stamp = (state: EditableState): number =>
      Math.max(Number(state.fields.updated_at ?? 0), Number(state.fields.deleted_at ?? 0));
    const asked = store.get("request", requestId);
    if (asked?.cls !== "editable") {
      return { number: null, state: "gone", updated_at: receivedAt };
    }
    const number = text(asked.fields, "number") || null;
    let updated = stamp(asked);
    const answer = (state: LkRequestState) => ({ number, state, updated_at: updated });
    const seen = new Set<string>([requestId]);
    let current: EditableState = asked;
    for (let steps = 0; ; steps++) {
      if (current.fields.deleted_at) return answer("gone");
      if (current.fields.status !== "merged") break;
      const next = text(current.fields, "merged_into_id");
      if (steps >= MERGE_STEPS_MAX || !next || seen.has(next)) return answer("gone");
      const target = store.get("request", next);
      if (target?.cls !== "editable") return answer("gone");
      seen.add(next);
      current = target;
      updated = Math.max(updated, stamp(target));
    }
    if (current.fields.status === "rejected") return answer("rejected");
    if (current.fields.status !== "accepted") return answer("new");
    const woId = text(current.fields, "work_order_id");
    const wo = woId ? store.get("work_order", woId) : undefined;
    // A work order that is not in the store yet leaves the request accepted.
    if (wo?.cls !== "editable") return answer("accepted");
    updated = Math.max(updated, stamp(wo));
    if (wo.fields.deleted_at) return answer("gone");
    const status = wo.fields.status;
    if (status === "in_progress") return answer("in_progress");
    return answer(status === "done" || status === "closed" ? "done" : "accepted");
  }

  /**
   * The answer of `GET /api/lk/v1/requests` (contracts §149.4): for each asked id that an accepted
   * `help_request` receipt of this link names, its state. Any other id is left out. Nothing is written.
   */
  requestsOf(link: LkLinkRow, ids: readonly string[]): LkRequestsAnswer {
    const requests: LkRequestsAnswer["requests"] = [];
    for (const id of new Set(ids)) {
      const receipt = this.runtime.db.get<{ received_at: number }>(
        `SELECT received_at FROM lk_device_event
           WHERE link_id = $link AND record_id = $id AND kind = 'help_request' AND status = 'accepted'
           ORDER BY received_at DESC LIMIT 1`,
        { link: link.id, id },
      );
      if (receipt === undefined) continue;
      const { number, state, updated_at } = this.requestState(id, receipt.received_at);
      requests.push({ id, number, state, updated_at });
    }
    return { server_time: this.runtime.now(), requests };
  }

  /**
   * The open request this press is a second call about (contracts §149.2): the request of the stop of
   * the call, or the request of the link's latest accepted press within 15 minutes before `at`. Null
   * when there is none, or it is not open (`new`, `accepted`, `in_progress`).
   */
  private openCall(link: LkLinkRow, stop: EditableState | null, at: number): string | null {
    const isOpen = (requestId: string): boolean =>
      OPEN_REQUEST_STATES.includes(this.requestState(requestId, 0).state);
    const onStop = stop ? text(stop.fields, "request_id") : null;
    if (onStop && isOpen(onStop)) return onStop;
    const last = this.runtime.db.get<{ record_id: string }>(
      `SELECT record_id FROM lk_device_event
         WHERE link_id = $link AND kind = 'help_request' AND status = 'accepted'
           AND record_id IS NOT NULL AND at <= $at AND at >= $since
         ORDER BY at DESC, received_at DESC, rowid DESC LIMIT 1`,
      { link: link.id, at, since: at - LK_HELP_SAME_CALL_MS },
    );
    return last && isOpen(last.record_id) ? last.record_id : null;
  }

  /**
   * What a `help_request` does (contracts §149.2): a request on the asset made by the system actor
   * with `_lk` (critical and linked to the stop of the call when the machine is stopped, else high),
   * or a comment on the open request this press is a second call about.
   */
  private async helpRequest(
    linkId: string,
    eventId: string,
    ev: LkHelpRequestEvent,
  ): Promise<Outcome> {
    const { runtime } = this;
    const link = linkById(runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    const asset = this.assetOf(link);
    if (!asset) throw new Error(`asset ${link.asset_id} of lk_device_link ${link.id} is gone`);
    const store = runtime.authority.store;
    // A press made but not answered (a crash between the push and the receipt) is not made twice,
    // and is never taken for a second call about its own request.
    const requestId = helpRequestId(link.id, eventId, ev.at);
    if (store.get("request", requestId)) return { status: "accepted", request_id: requestId };

    const call = helpCallOf(ev);
    const siteId = text(asset.fields, "site_id") ?? "";
    const site = store.get("site", siteId);
    const zone = pmZone(site?.cls === "editable" ? site.fields.timezone : null);
    const stop = this.stopOfCall(link, ev.at);
    const description = helpDescription(
      call,
      stop
        ? { started_at: Number(stop.fields.started_at ?? 0), note: text(stop.fields, "note") ?? "" }
        : null,
      zone,
    );
    const meta = { _lk: { link: link.id } };

    const joined = this.openCall(link, stop, ev.at);
    if (joined !== null) {
      // The comment's id comes from the link and the event too: a resend after a crash adds none.
      const commentId = derivedUlid(ev.at, `lk-help-again|${link.id}|${eventId}`);
      if (!store.get("comment", commentId)) {
        const named = runtime.db.get(
          `SELECT 1 AS x FROM lk_device_event
             WHERE link_id = $link AND record_id = $id AND kind = 'help_request' AND status = 'accepted'
             LIMIT 1`,
          { link: link.id, id: joined },
        );
        const again =
          `Called again from the machine at ${wallText(ev.at, zone).hm}` +
          `${call.person ? ` by ${call.person}` : ""}${call.text === "" ? "" : `: ${call.text}`}`;
        const res = await runtime.instanceOps([
          {
            entity: "comment",
            entity_id: commentId,
            kind: "append",
            payload: {
              entity: "request",
              entity_id: joined,
              // A request nobody on this link made yet (a person's, on the stop): the whole call.
              body: named === undefined ? description : again,
              by: SYSTEM_ACTOR_ID,
              at: runtime.now(),
              ...meta,
            },
          },
        ]);
        const refused = res.rejected[0];
        if (refused) return { status: "ignored", reason: "rejected", detail: refused.reason };
      }
      return { status: "accepted", request_id: joined, repeat: true };
    }

    const now = runtime.now();
    const name = oneLine(link.device_name ?? "") || oneLine(link.name);
    const writes: InstanceWrite[] = [
      {
        entity: "request",
        entity_id: requestId,
        kind: "create",
        payload: {
          site_id: siteId,
          asset_id: link.asset_id,
          title: clip(
            call.text === ""
              ? "Help requested at the machine"
              : `Help requested: ${clip(call.text, LK_HELP_TITLE_TEXT_MAX).trimEnd()}`,
            REPORT_TITLE_MAX,
          ),
          description,
          priority: stop ? "critical" : "high",
          status: "new",
          reporter_id: null,
          reporter_name: call.person
            ? `${call.person} (LineKeeper device ${name})`
            : `LineKeeper device ${name}`,
          created_at: now,
          updated_at: now,
          ...meta,
        },
      },
    ];
    // The stop of the call that has no request yet gets this one, as `/api/report` does; a refused
    // link leaves the request standing.
    const linkOp = ulid(now);
    if (stop && (text(stop.fields, "request_id") ?? "") === "") {
      writes.push({
        entity: "downtime_event",
        entity_id: stop.entity_id,
        kind: "update",
        op_id: linkOp,
        payload: { request_id: requestId, updated_at: now, ...meta },
      });
    }
    const res = await runtime.instanceOps(writes);
    const refused = res.rejected.find((r) => r.op_id !== linkOp);
    if (refused) return { status: "ignored", reason: "rejected", detail: refused.reason };
    return { status: "accepted", request_id: requestId };
  }

  // ----- counters (contracts §150) --------------------------------------------------------------

  /**
   * The value of the meter's latest live reading with `read_at` at or before `at` (the highest of
   * several at the same instant), or null when there is none (contracts §150.3).
   */
  private latestReadingBefore(meterId: string, at: number): number | null {
    let latest: { at: number; value: number } | null = null;
    for (const row of this.runtime.authority.store.scan("meter_reading")) {
      if (row.cls !== "row" || row.retracted_by !== null || row.fields.meter_id !== meterId) {
        continue;
      }
      const { read_at: readAt, value } = row.fields;
      if (typeof readAt !== "number" || typeof value !== "number" || readAt > at) continue;
      if (latest === null || readAt > latest.at || (readAt === latest.at && value > latest.value)) {
        latest = { at: readAt, value };
      }
    }
    return latest === null ? null : latest.value;
  }

  /**
   * What a `counter` does (contracts §150): the device's total becomes one reading of the asset's
   * meter for that counter, made on the first event; the system actor writes with `_lk`. A total
   * lower than the meter's reading before it is a `reset` (the device began again), so the meter's
   * total goes on from where it stood and PM by meter keeps counting.
   */
  private async counter(linkId: string, eventId: string, ev: LkCounterEvent): Promise<Outcome> {
    const { runtime } = this;
    const link = linkById(runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    const asset = this.assetOf(link);
    if (!asset) throw new Error(`asset ${link.asset_id} of lk_device_link ${link.id} is gone`);
    const store = runtime.authority.store;
    // A reading made but not answered (a crash between the push and the receipt) is not made twice,
    // whatever became of the meter since.
    const readingId = counterReadingId(link.id, eventId, ev.at);
    if (store.get("meter_reading", readingId)) return { status: "accepted", record_id: readingId };

    const meta = { _lk: { link: link.id } };
    const meterId = counterMeterId(link.asset_id, Number(asset.fields.created_at) || 0, ev.counter);
    let siteId = text(asset.fields, "site_id") ?? "";
    const meter = store.get("meter", meterId);
    if (meter === undefined) {
      const now = runtime.now();
      const made = LK_COUNTER_METERS[ev.counter];
      const res = await runtime.instanceOps([
        {
          entity: "meter",
          entity_id: meterId,
          kind: "create",
          payload: {
            site_id: siteId,
            asset_id: link.asset_id,
            name: made.name,
            unit: made.unit,
            kind: "counter",
            note: LK_COUNTER_METER_NOTE,
            created_at: now,
            updated_at: now,
            ...meta,
          },
        },
      ]);
      const refused = res.rejected[0];
      if (refused) return { status: "ignored", reason: "rejected", detail: refused.reason };
    } else {
      // People may rename the meter or edit its note; a meter that is gone, moved or no counter is not ours.
      if (
        meter.cls !== "editable" ||
        meter.fields.deleted_at ||
        meter.fields.asset_id !== link.asset_id ||
        (meter.fields.kind ?? "counter") !== "counter"
      ) {
        return { status: "ignored", reason: "meter_gone" };
      }
      siteId = text(meter.fields, "site_id") ?? siteId;
    }

    const value = counterValue(ev.counter, ev.total);
    const before = this.latestReadingBefore(meterId, ev.at);
    const res = await runtime.instanceOps([
      {
        entity: "meter_reading",
        entity_id: readingId,
        kind: "append",
        payload: {
          site_id: siteId,
          meter_id: meterId,
          value,
          read_at: ev.at,
          reset: before !== null && before > value,
          // The reading names its device (contracts §195): `_lk` stays on the op, so the note is
          // what every reader, the export and an old phone see.
          note: lkReadingNote(oneLine(link.device_name ?? "") || oneLine(link.name)),
          by: SYSTEM_ACTOR_ID,
          at: runtime.now(),
          ...meta,
        },
      },
    ]);
    const refused = res.rejected[0];
    if (refused) return { status: "ignored", reason: "rejected", detail: refused.reason };
    return { status: "accepted", record_id: readingId };
  }

  // ----- findings (contracts §151) --------------------------------------------------------------

  /**
   * The accepted finding receipts of a key on an asset, any link of it, newest first (contracts
   * §151.2): by `at`, then by arrival. A device connected again finds the request of its old link.
   */
  private findingReceipts(
    assetId: string,
    key: string,
  ): Array<{ kind: string; record_id: string }> {
    return this.runtime.db.all<{ kind: string; record_id: string }>(
      `SELECT e.kind AS kind, e.record_id AS record_id
         FROM lk_device_event e JOIN lk_device_link l ON l.id = e.link_id
         WHERE l.asset_id = $asset AND e.subject = $key
           AND e.kind IN ('finding_opened', 'finding_closed')
           AND e.status = 'accepted' AND e.record_id IS NOT NULL
         ORDER BY e.at DESC, e.received_at DESC, e.rowid DESC`,
      { asset: assetId, key },
    );
  }

  /** Whether a request is open (`new`, `accepted`, `in_progress`: §149.4), so a finding's request is still the one to use. */
  private isOpenRequest(requestId: string): boolean {
    return OPEN_REQUEST_STATES.includes(this.requestState(requestId, 0).state);
  }

  /** The site's wall-clock text of an instant, for the asset's site (§151.2). */
  private siteWall(asset: EditableState, ms: number): ReturnType<typeof wallText> {
    const site = this.runtime.authority.store.get("site", text(asset.fields, "site_id") ?? "");
    return wallText(ms, pmZone(site?.cls === "editable" ? site.fields.timezone : null));
  }

  /**
   * One comment of the system actor with `_lk` on a request (contracts §151.2–151.3). Its id comes
   * from the link and the event, so a resend after a crash adds none. A refusal is the authority's reason.
   */
  private async findingComment(
    linkId: string,
    requestId: string,
    commentId: string,
    body: string,
  ): Promise<{ refused: string } | null> {
    const { runtime } = this;
    if (runtime.authority.store.get("comment", commentId)) return null;
    const res = await runtime.instanceOps([
      {
        entity: "comment",
        entity_id: commentId,
        kind: "append",
        payload: {
          entity: "request",
          entity_id: requestId,
          body,
          by: SYSTEM_ACTOR_ID,
          at: runtime.now(),
          _lk: { link: linkId },
        },
      },
    ]);
    const refused = res.rejected[0];
    return refused ? { refused: refused.reason } : null;
  }

  /**
   * What a `finding_opened` does (contracts §151.2): one open request per asset and key. The asset's
   * last finding receipt for the key names the request; if it is open nothing is written (the
   * device sees it again after a `finding_closed`: one comment). Otherwise a new request, made by
   * the system actor with `_lk`, or — if another receipt of the key names a request a person
   * reopened — that one.
   */
  private async findingOpened(
    linkId: string,
    eventId: string,
    key: string,
    call: FindingCall,
  ): Promise<Outcome> {
    const { runtime } = this;
    const link = linkById(runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    const asset = this.assetOf(link);
    if (!asset) throw new Error(`asset ${link.asset_id} of lk_device_link ${link.id} is gone`);
    // A request made but not answered (a crash between the push and the receipt) is not made twice.
    const requestId = findingRequestId(link.id, eventId, call.at);
    if (runtime.authority.store.get("request", requestId)) {
      return { status: "accepted", request_id: requestId };
    }

    const receipts = this.findingReceipts(link.asset_id, key);
    const last = receipts[0];
    let joined: string | null = null;
    let again = false;
    if (last && this.isOpenRequest(last.record_id)) {
      joined = last.record_id;
      again = last.kind === "finding_closed";
    } else {
      // The last receipt's request is not open; a person may have reopened an earlier one.
      joined = receipts.find((r) => this.isOpenRequest(r.record_id))?.record_id ?? null;
    }
    if (joined !== null) {
      if (again) {
        const since = this.siteWall(asset, call.at).date;
        const refused = await this.findingComment(
          link.id,
          joined,
          derivedUlid(call.at, `lk-finding-again|${link.id}|${eventId}`),
          `LineKeeper sees this again since ${since}.`,
        );
        if (refused) return { status: "ignored", reason: "rejected", detail: refused.refused };
      }
      return { status: "accepted", request_id: joined, repeat: true };
    }

    const siteId = text(asset.fields, "site_id") ?? "";
    const site = runtime.authority.store.get("site", siteId);
    const zone = pmZone(site?.cls === "editable" ? site.fields.timezone : null);
    const name = oneLine(link.device_name ?? "") || oneLine(link.name);
    const now = runtime.now();
    const res = await runtime.instanceOps([
      {
        entity: "request",
        entity_id: requestId,
        kind: "create",
        payload: {
          site_id: siteId,
          asset_id: link.asset_id,
          title: clip(findingTitle(call.message), REPORT_TITLE_MAX),
          description: findingDescription(call, name, zone),
          priority: call.severity === "critical" ? "high" : "medium",
          status: "new",
          reporter_id: null,
          reporter_name: `LineKeeper device ${name}`,
          created_at: now,
          updated_at: now,
          _lk: { link: link.id },
        },
      },
    ]);
    const refused = res.rejected[0];
    if (refused) return { status: "ignored", reason: "rejected", detail: refused.reason };
    return { status: "accepted", request_id: requestId };
  }

  /**
   * What a `finding_closed` does (contracts §151.3): when the asset's last finding receipt for the
   * key is a `finding_opened` whose request is still in the store, one comment — the device no longer
   * sees it, a person closes the request. Otherwise `no_finding`. Never closes, rejects or removes.
   */
  private async findingClosed(
    linkId: string,
    eventId: string,
    key: string,
    at: number,
  ): Promise<Outcome> {
    const { runtime } = this;
    const link = linkById(runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    const asset = this.assetOf(link);
    if (!asset) throw new Error(`asset ${link.asset_id} of lk_device_link ${link.id} is gone`);
    const last = this.findingReceipts(link.asset_id, key)[0];
    if (last?.kind !== "finding_opened" || !liveState(runtime, "request", last.record_id)) {
      return { status: "ignored", reason: "no_finding" };
    }
    const since = this.siteWall(asset, at).date;
    const refused = await this.findingComment(
      link.id,
      last.record_id,
      derivedUlid(at, `lk-finding-closed|${link.id}|${eventId}`),
      `LineKeeper no longer sees this since ${since}. Close the request when the cause is fixed.`,
    );
    if (refused) return { status: "ignored", reason: "rejected", detail: refused.refused };
    return { status: "accepted", request_id: last.record_id };
  }

  /**
   * What a `run_state` does (contracts §146.5). The link's open stop is `open_downtime_id` while that
   * record is live without `ended_at`; the column is cleared when it is not.
   */
  private async runState(linkId: string, ev: LkRunStateEvent): Promise<Outcome> {
    const { runtime } = this;
    const link = linkById(runtime.db, linkId);
    if (!link) throw new Error(`lk_device_link ${linkId} vanished while its events were handled`);
    const store = runtime.authority.store;
    const meta = { _lk: { link: link.id } };

    // The link's stop: none, open (the record), ended by someone, or removed.
    let stop: "none" | "ended" | "gone" | EditableState = "none";
    if (link.open_downtime_id !== null) {
      const state = store.get("downtime_event", link.open_downtime_id);
      if (state?.cls !== "editable" || state.fields.deleted_at) stop = "gone";
      else if (state.fields.ended_at != null) stop = "ended";
      else stop = state;
    }
    // A column that names no open stop is cleared by whatever this event answers.
    const stale: Pick<Outcome, "open"> =
      stop === "none" || typeof stop === "object" ? {} : { open: null };

    if (ev.state === "running") {
      if (stop === "none") return { status: "ignored", reason: "not_stopped" };
      if (stop === "gone") return { status: "ignored", reason: "stop_gone", ...stale };
      if (stop === "ended") return { status: "ignored", reason: "already_ended", ...stale };
      if (ev.at < Number(stop.fields.started_at ?? 0)) {
        return { status: "ignored", reason: "before_start" };
      }
      const res = await runtime.instanceOps([
        {
          entity: "downtime_event",
          entity_id: stop.entity_id,
          kind: "update",
          payload: { ended_at: ev.at, updated_at: runtime.now(), ...meta },
        },
      ]);
      const refused = res.rejected[0];
      if (refused) return { status: "ignored", reason: "rejected", detail: refused.reason };
      return { status: "accepted", downtime_id: stop.entity_id, open: null };
    }

    // stopped
    if (typeof stop === "object") return { status: "ignored", reason: "already_stopped" };
    // A stop of the asset that started near this one is the same stop: adopted, not duplicated.
    const near = ongoingDowntime(runtime, link.asset_id)
      .map((state) => ({ state, gap: Math.abs(Number(state.fields.started_at ?? 0) - ev.at) }))
      .filter((c) => c.gap <= LK_ADOPT_WINDOW_MS)
      .sort((a, b) => a.gap - b.gap)[0];
    if (near) {
      return { status: "accepted", downtime_id: near.state.entity_id, open: near.state.entity_id };
    }
    const asset = this.assetOf(link);
    if (!asset) throw new Error(`asset ${link.asset_id} of lk_device_link ${link.id} is gone`);
    // The id comes from the link and the event, so a create made but not answered (a crash between
    // the push and the receipt) is not made twice: the record is there already.
    const stopId = derivedUlid(ev.at, `lk-stop|${link.id}|${ev.event_id}`);
    const existing = store.get("downtime_event", stopId);
    if (existing) {
      const open =
        existing.cls === "editable" &&
        !existing.fields.deleted_at &&
        existing.fields.ended_at == null;
      return { status: "accepted", downtime_id: stopId, ...(open ? { open: stopId } : stale) };
    }
    const now = runtime.now();
    const write: InstanceWrite = {
      entity: "downtime_event",
      entity_id: stopId,
      kind: "create",
      payload: {
        site_id: text(asset.fields, "site_id") ?? "",
        asset_id: link.asset_id,
        started_at: ev.at,
        reason: DEFAULT_DOWNTIME_REASON,
        reported_by: null,
        // Contracts §147: the one place the column is set; an adopted stop (a person's) keeps null.
        source: "device" satisfies DowntimeSource,
        created_at: now,
        updated_at: now,
        ...meta,
      },
    };
    const res = await runtime.instanceOps([write]);
    const refused = res.rejected[0];
    if (refused) return { status: "ignored", reason: "rejected", detail: refused.reason, ...stale };
    return { status: "accepted", downtime_id: stopId, open: stopId };
  }
}
