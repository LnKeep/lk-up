// The audit trail export (contracts §108.7; plan 6.1 П3, 21 CFR Part 11 ready): who changed what,
// when, from which device, with which reason and what the server said — from the op journal of
// every epoch (`backups/journal/<epoch>/<day>.jsonl`) plus the authority's log not yet exported,
// each op once by `op_id`, accepted and refused alike, and the server's own `audit.db` (sign-ins,
// password confirmations for signatures, admin acts, exports). Two admin routes:
//   - `GET /api/admin/audit/work-orders/:id.csv|.pdf` — one record: the work order's ops and its
//     children's (transitions, answers, signature proofs, labour, costs, movements, approvals,
//     scans, round assets, timers, stops, comments and attachments on it, links from or to it),
//     plus the audit events whose detail names it;
//   - `GET /api/admin/audit/export.csv|.pdf?from=<ms>&to=<ms>` — a period (≤ 366 days, inclusive):
//     every op made in it (its HLC time) and every audit event in it.
// Rows by time. CSV: every row (UTF-8 with BOM, the §30 writer); PDF: the table paper of §70, at
// most `TABLE_MAX_ROWS` rows, else `400 too_large`, its «Changes» in words — `Label: before →
// after` from the change log (§117, §135.3) where an accepted op left a line, the fields written
// otherwise. Each export is audited.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { docThemeOf, isUlid, logoShaOf, SYSTEM_ACTOR_ID } from "@lkup/schema";
import {
  CHANGE_REASON_KEY,
  entityFields,
  type HeldOp,
  hlcPhysical,
  type OpResult,
} from "@lkup/sync";
import { type Context, Hono } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import type { AuditEvent } from "./audit.ts";
import { type ChangeDiff, changesText, parseDiff } from "./audit-changes.ts";
import { getBlobRow } from "./blobs.ts";
import { dateInZone, formatExportCsv } from "./export.ts";
import { readJournal } from "./journal.ts";
import { type NotifyLocale, notifyLocale, pdfWord } from "./notify-texts.ts";
import { paperFor } from "./pdf-layout.ts";
import { requireSession, restrictedBlobShas, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { TABLE_CELL_MAX, TABLE_MAX_ROWS, tablePdf } from "./table-pdf.ts";
import { Formats } from "./wo-pdf.ts";

/** The longest period one export covers (contracts §108.7). */
export const AUDIT_PERIOD_MAX_MS = 366 * 24 * 60 * 60 * 1000;

/** The CSV columns, in order; new ones go at the end. */
export const AUDIT_TRAIL_COLUMNS = [
  "time",
  "seq",
  "source",
  "who",
  "who_id",
  "node",
  "action",
  "entity",
  "record_id",
  "work_order",
  "changes",
  "reason",
  "result",
] as const;

/** One line of the trail. */
export interface TrailRow {
  /** Unix ms: the op's HLC time (when it was made on the device), an event's server time. */
  at: number;
  seq: number | null;
  epoch: string | null;
  source: "op" | "audit";
  who: string;
  who_id: string | null;
  node: string | null;
  /** `work_order update`, `checklist_result append`, `sign_in` … */
  action: string;
  entity: string;
  record_id: string;
  /** The work order's number (or id) the line belongs to, when it belongs to one. */
  work_order: string;
  /** The fields written, as JSON, without op metadata (a retract: what it cancels). */
  changes: string;
  reason: string;
  /** `accepted`, `refused: <reason>`, or empty for an audit event. */
  result: string;
}

/** Entities of a work order found by `work_order_id` in their create / append payload. */
const BY_WORK_ORDER_ID: ReadonlySet<string> = new Set([
  "wo_status_transition",
  "checklist_result",
  "signature_proof",
  "labor_entry",
  "additional_cost",
  "inventory_movement",
  "approval",
  "scan_confirmation",
  "work_order_asset",
  "work_timer",
  "downtime_event",
]);
/** Entities that hang on any record by `entity` + `entity_id`. */
const BY_ENTITY_REF: ReadonlySet<string> = new Set(["comment", "attachment_link"]);
/** Row bookkeeping left out of «Changes» (it is the line's own who and time). */
const NOISE: ReadonlySet<string> = new Set(["by", "at", "updated_at", "created_at", "_extra"]);

/**
 * Every op the server holds, each once by `op_id`, in sequence order per epoch: the journal files
 * of every epoch directory, then the authority's log (the tail not exported yet).
 */
export function trailOps(journalDir: string, log: readonly HeldOp[]): HeldOp[] {
  const out: HeldOp[] = [];
  const seen = new Set<string>();
  if (existsSync(journalDir)) {
    for (const epoch of readdirSync(journalDir).sort()) {
      if (!statSync(join(journalDir, epoch)).isDirectory()) continue;
      for (const held of readJournal(journalDir, epoch)) {
        if (seen.has(held.op.op_id)) continue;
        seen.add(held.op.op_id);
        out.push(held);
      }
    }
  }
  for (const held of log) {
    if (seen.has(held.op.op_id)) continue;
    seen.add(held.op.op_id);
    out.push(held);
  }
  return out;
}

/** The op's time: its HLC's physical part (when it was made), or 0 when unreadable. */
function opTime(held: HeldOp): number {
  try {
    return hlcPhysical(held.op.hlc);
  } catch {
    return 0;
  }
}

/** The ids of the work order's children, from the ops that made them (two passes over ops). */
export function childIdsOf(workOrderId: string, ops: readonly HeldOp[]): Set<string> {
  const ids = new Set<string>();
  for (const { op } of ops) {
    if (op.kind !== "create" && op.kind !== "append") continue;
    const p = op.payload;
    if (BY_WORK_ORDER_ID.has(op.entity) && p.work_order_id === workOrderId) ids.add(op.entity_id);
    else if (
      BY_ENTITY_REF.has(op.entity) &&
      p.entity === "work_order" &&
      p.entity_id === workOrderId
    )
      ids.add(op.entity_id);
    else if (op.entity === "wo_link" && (p.from_id === workOrderId || p.to_id === workOrderId))
      ids.add(op.entity_id);
  }
  return ids;
}

/** Whether an op is part of the work order's record. */
function ofWorkOrder(held: HeldOp, workOrderId: string, children: ReadonlySet<string>): boolean {
  const { op } = held;
  if (op.entity === "work_order") return op.entity_id === workOrderId;
  if (children.has(op.entity_id)) return true;
  // A retract row carries the cancelled row's fields (and so its work order).
  const p = op.payload;
  return (
    (BY_WORK_ORDER_ID.has(op.entity) && p.work_order_id === workOrderId) ||
    (BY_ENTITY_REF.has(op.entity) && p.entity === "work_order" && p.entity_id === workOrderId)
  );
}

export interface TrailNames {
  /** A person's name by id; null when unknown. */
  person(id: string): string | null;
  /** A work order's number by id; null when unknown. */
  workOrderNumber(id: string): string | null;
  /** The word for the server itself. */
  server: string;
}

function resultText(result: OpResult | undefined): string {
  if (!result) return "";
  return result.status === "accepted" ? "accepted" : `refused: ${result.reason ?? ""}`;
}

/** The work order an op belongs to, when the op says so. */
function workOrderIdOf(held: HeldOp, owner: ReadonlyMap<string, string>): string | null {
  const { op } = held;
  if (op.entity === "work_order") return op.entity_id;
  const p = op.payload;
  if (typeof p.work_order_id === "string") return p.work_order_id;
  if (p.entity === "work_order" && typeof p.entity_id === "string") return p.entity_id;
  return owner.get(op.entity_id) ?? null;
}

/** One op as a line of the trail. */
export function opRow(held: HeldOp, names: TrailNames, workOrderId: string | null): TrailRow {
  const { op, receipt } = held;
  const fields = entityFields(op.payload);
  let changes: Record<string, unknown>;
  if (op.kind === "retract") changes = { retracts: fields.retracts };
  else {
    changes = {};
    for (const [k, v] of Object.entries(fields)) if (!NOISE.has(k)) changes[k] = v;
  }
  const reasonOf = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const reason =
    reasonOf(op.payload[CHANGE_REASON_KEY]) ||
    (op.entity === "wo_status_transition" ? reasonOf(op.payload.reason) : "");
  const who =
    op.actor_id === SYSTEM_ACTOR_ID ? names.server : (names.person(op.actor_id) ?? op.actor_id);
  return {
    at: opTime(held),
    seq: receipt.server_seq,
    epoch: receipt.epoch_id,
    source: "op",
    who,
    who_id: op.actor_id,
    node: op.node_id,
    action: `${op.entity} ${op.kind}`,
    entity: op.entity,
    record_id: op.entity_id,
    work_order: workOrderId ? (names.workOrderNumber(workOrderId) ?? workOrderId) : "",
    changes: Object.keys(changes).length > 0 ? JSON.stringify(changes) : "",
    reason,
    result: resultText(receipt.result ?? (op as { result?: OpResult }).result),
  };
}

/** One audit event as a line of the trail. */
export function auditRow(e: AuditEvent, names: TrailNames): TrailRow {
  const wo = typeof e.detail?.work_order_id === "string" ? e.detail.work_order_id : null;
  const reason = typeof e.detail?.reason === "string" ? e.detail.reason : "";
  return {
    at: e.at,
    seq: null,
    epoch: null,
    source: "audit",
    who: e.who ? (names.person(e.who) ?? e.who) : "",
    who_id: e.who,
    node: e.node,
    action: e.what,
    entity: "audit",
    record_id: e.id,
    work_order: wo ? (names.workOrderNumber(wo) ?? wo) : "",
    changes: e.detail ? JSON.stringify(e.detail) : "",
    reason,
    result: "",
  };
}

function byTime(a: TrailRow, b: TrailRow): number {
  return (
    a.at - b.at ||
    (a.source === b.source ? 0 : a.source === "op" ? -1 : 1) ||
    (a.seq ?? 0) - (b.seq ?? 0) ||
    a.record_id.localeCompare(b.record_id)
  );
}

/** The trail of one work order (contracts §108.7): its ops, its children's, its audit events. */
export function workOrderTrail(
  workOrderId: string,
  ops: readonly HeldOp[],
  events: readonly AuditEvent[],
  names: TrailNames,
): TrailRow[] {
  const children = childIdsOf(workOrderId, ops);
  const rows: TrailRow[] = [];
  for (const held of ops) {
    if (ofWorkOrder(held, workOrderId, children)) rows.push(opRow(held, names, workOrderId));
  }
  for (const e of events) {
    if (e.detail?.work_order_id === workOrderId) rows.push(auditRow(e, names));
  }
  return rows.sort(byTime);
}

/** The trail of a period (contracts §108.7): every op made and every event in `[from, to]`. */
export function periodTrail(
  from: number,
  to: number,
  ops: readonly HeldOp[],
  events: readonly AuditEvent[],
  names: TrailNames,
): TrailRow[] {
  const owner = new Map<string, string>();
  for (const { op } of ops) {
    if (op.kind !== "create" && op.kind !== "append") continue;
    const p = op.payload;
    if (typeof p.work_order_id === "string") owner.set(op.entity_id, p.work_order_id);
    else if (p.entity === "work_order" && typeof p.entity_id === "string")
      owner.set(op.entity_id, p.entity_id);
  }
  const rows: TrailRow[] = [];
  for (const held of ops) {
    const at = opTime(held);
    if (at < from || at > to) continue;
    rows.push(opRow(held, names, workOrderIdOf(held, owner)));
  }
  for (const e of events) if (e.at >= from && e.at <= to) rows.push(auditRow(e, names));
  return rows.sort(byTime);
}

/** The CSV of a trail (contracts §108.7): the §30 writer, ISO UTC times. */
export function trailCsv(rows: readonly TrailRow[]): string {
  return formatExportCsv(
    AUDIT_TRAIL_COLUMNS,
    rows.map((r) => [
      new Date(r.at).toISOString(),
      r.seq === null ? "" : String(r.seq),
      r.source,
      r.who,
      r.who_id ?? "",
      r.node ?? "",
      r.action,
      r.entity,
      r.record_id,
      r.work_order,
      r.changes,
      r.reason,
      r.result,
    ]),
  );
}

function clip(text: string): string {
  return text.length > TABLE_CELL_MAX ? `${text.slice(0, TABLE_CELL_MAX - 1)}…` : text;
}

export interface AuditTrailRouteOptions {
  minClientVersion?: string;
  clientIp?: ClientIp;
}

export function registerAuditTrailRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: AuditTrailRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const path = "/api/admin/audit/*";
  r.use(path, async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  });
  r.use(path, clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION));
  r.use(path, requireSession(runtime));
  r.use(path, async (c, next) => {
    if (c.get("session").role !== "admin") return c.json({ error: "forbidden" }, 403);
    await next();
  });

  const store = () => runtime.authority.store;
  const names = (lang: NotifyLocale): TrailNames => ({
    person: (id) => {
      const p = store().get("person", id);
      return p?.cls === "editable" && typeof p.fields.name === "string" ? p.fields.name : null;
    },
    workOrderNumber: (id) => {
      const wo = store().get("work_order", id);
      return wo?.cls === "editable" && typeof wo.fields.number === "string"
        ? wo.fields.number
        : null;
    },
    server: pdfWord(lang, "audit_server"),
  });
  const langOf = (c: Context<SyncEnv>): NotifyLocale => {
    const asked = c.req.query("lang");
    if (asked !== undefined && asked !== "") return notifyLocale(asked);
    const me = store().get("person", c.get("session").person_id);
    return notifyLocale(typeof me?.fields.locale === "string" ? me.fields.locale : null);
  };
  const ops = () => trailOps(runtime.journalDir, runtime.authority.log);

  /** The change log's before → after per accepted op, keyed `<epoch>:<seq>` (contracts §135.3). */
  type DiffRow = { epoch_id: string; server_seq: number; fields: string | null };
  const diffMap = (lines: DiffRow[]): Map<string, ChangeDiff> => {
    const out = new Map<string, ChangeDiff>();
    for (const line of lines) {
      const diff = parseDiff(line.fields);
      if (diff) out.set(`${line.epoch_id}:${line.server_seq}`, diff);
    }
    return out;
  };
  const workOrderDiffs = (id: string) =>
    diffMap(
      runtime.db.all<DiffRow>(
        `SELECT epoch_id, server_seq, fields FROM change_log
         WHERE (root_entity = 'work_order' AND root_id = $id) OR (root2_entity = 'work_order' AND root2_id = $id)`,
        { $id: id },
      ),
    );
  const periodDiffs = (from: number, to: number) =>
    diffMap(
      runtime.db.all<DiffRow>(
        "SELECT epoch_id, server_seq, fields FROM change_log WHERE at >= $from AND at <= $to",
        { $from: from, $to: to },
      ),
    );
  const writtenOf = (row: TrailRow): Record<string, unknown> | null => {
    if (row.changes === "") return null;
    try {
      const parsed: unknown = JSON.parse(row.changes);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  /** The org's name and logo, the admin's first site's paper, zone and formats. */
  const paperContext = (c: Context<SyncEnv>, lang: NotifyLocale) => {
    const s = c.get("session");
    const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
    let org: { name: string | null; settings: unknown } = { name: null, settings: null };
    for (const st of store().editable.values()) {
      if (st.entity === "org" && !st.fields.deleted_at) {
        org = { name: text(st.fields.name), settings: st.fields.settings };
        break;
      }
    }
    const site = s.site_ids[0] ? store().get("site", s.site_ids[0]) : undefined;
    const siteLocale = text(site?.fields.locale);
    const zone = text(site?.fields.timezone) ?? "UTC";
    const currency = text(site?.fields.currency) ?? "USD";
    const logoSha = logoShaOf(org.settings);
    let logo = null;
    if (logoSha && !restrictedBlobShas(store()).has(logoSha)) {
      const row = getBlobRow(runtime.db, logoSha);
      if (row && runtime.blobs.has(logoSha)) {
        try {
          logo = {
            bytes: new Uint8Array(readFileSync(runtime.blobs.finalPath(logoSha))),
            mime: row.mime,
          };
        } catch {
          logo = null;
        }
      }
    }
    const me = store().get("person", s.person_id);
    return {
      orgName: org.name ?? "",
      logo,
      theme: docThemeOf(org.settings),
      siteLocale,
      zone,
      formats: new Formats(lang, siteLocale, zone, currency),
      printedBy: text(me?.fields.name) ?? "",
    };
  };

  const send = (
    c: Context<SyncEnv>,
    body: Uint8Array | string,
    type: string,
    name: string,
    detail: Record<string, unknown>,
  ): Response => {
    const s = c.get("session");
    runtime.audit({ who: s.person_id, what: "export", node: s.node_id, ip: ipOf(c), detail });
    return new Response(body as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": type,
        "Content-Disposition": `attachment; filename="${name}"`,
        "Cache-Control": "no-store",
      },
    });
  };

  const respond = async (
    c: Context<SyncEnv>,
    format: string,
    rows: TrailRow[],
    title: string,
    filters: string,
    base: string,
    detail: Record<string, unknown>,
    diffs: ReadonlyMap<string, ChangeDiff>,
  ): Promise<Response> => {
    const lang = langOf(c);
    if (format === "csv") {
      return send(c, trailCsv(rows), "text/csv; charset=utf-8", `${base}.csv`, {
        ...detail,
        format: "csv",
        rows: rows.length,
      });
    }
    if (rows.length > TABLE_MAX_ROWS) {
      return c.json({ error: "too_large", max: TABLE_MAX_ROWS, rows: rows.length }, 400);
    }
    const ctx = paperContext(c, lang);
    const now = runtime.now();
    const w = (k: Parameters<typeof pdfWord>[1]) => pdfWord(lang, k);
    const words = { lang, formats: ctx.formats, store: store() };
    const pdf = await tablePdf({
      table: {
        list: "audit_trail",
        title,
        filters,
        columns: [
          { label: w("audit_col_time") },
          { label: w("audit_col_who") },
          { label: w("audit_col_action") },
          { label: w("audit_col_record") },
          { label: w("audit_col_changes") },
          { label: w("audit_col_reason") },
          { label: w("audit_col_result") },
        ],
        rows: rows.map((r) => [
          ctx.formats.dateTime(r.at),
          clip(r.who),
          clip(r.action),
          clip(r.work_order ? `${r.work_order} · ${r.entity}` : r.entity),
          clip(
            changesText(
              words,
              r.source === "op" && r.epoch !== null && r.seq !== null
                ? (diffs.get(`${r.epoch}:${r.seq}`) ?? null)
                : null,
              writtenOf(r),
            ),
          ),
          clip(r.reason),
          clip(r.result),
        ]),
      },
      lang,
      orgName: ctx.orgName,
      logo: ctx.logo,
      paper: paperFor(ctx.siteLocale),
      printedAt: ctx.formats.dateTime(now),
      printedBy: ctx.printedBy,
      now,
      theme: ctx.theme,
    });
    return send(c, pdf, "application/pdf", `${base}.pdf`, {
      ...detail,
      format: "pdf",
      rows: rows.length,
    });
  };

  // One record: a work order's trail.
  r.get("/api/admin/audit/work-orders/:file", async (c) => {
    const m = /^([0-9A-HJKMNP-TV-Z]{26})\.(csv|pdf)$/.exec(c.req.param("file"));
    if (!m?.[1] || !m[2] || !isUlid(m[1])) return c.json({ error: "not_found" }, 404);
    const id = m[1];
    const wo = store().get("work_order", id);
    if (wo?.cls !== "editable") return c.json({ error: "not_found" }, 404);
    const number = typeof wo.fields.number === "string" ? wo.fields.number : id;
    const lang = langOf(c);
    const rows = workOrderTrail(id, ops(), runtime.auditBetween(null, null), names(lang));
    const title = pdfWord(lang, "audit_title_record", { number });
    const base = `lkup-audit-${number.replace(/[^\w.-]+/g, "-")}`;
    return respond(
      c,
      m[2],
      rows,
      title,
      "",
      base,
      { dataset: "audit_trail_record", work_order_id: id },
      workOrderDiffs(id),
    );
  });

  // A period: everything made in it.
  r.get("/api/admin/audit/:file", async (c) => {
    const m = /^export\.(csv|pdf)$/.exec(c.req.param("file"));
    if (!m?.[1]) return c.json({ error: "not_found" }, 404);
    const from = Number(c.req.query("from"));
    const to = Number(c.req.query("to"));
    if (
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      from < 0 ||
      to < from ||
      to - from > AUDIT_PERIOD_MAX_MS
    ) {
      return c.json({ error: "invalid", detail: "period" }, 400);
    }
    const lang = langOf(c);
    const rows = periodTrail(from, to, ops(), runtime.auditBetween(from, to), names(lang));
    const ctx = paperContext(c, lang);
    const fromDay = dateInZone(from, ctx.zone);
    const toDay = dateInZone(to, ctx.zone);
    const title = pdfWord(lang, "audit_title_period", { from: fromDay, to: toDay });
    return respond(
      c,
      m[1],
      rows,
      title,
      "",
      `lkup-audit-${fromDay}-${toDay}`,
      { dataset: "audit_trail", from, to },
      periodDiffs(from, to),
    );
  });

  app.route("/", r);
}
