// `GET /api/history/:entity/:id?before=<id>&limit=<n>` (contracts §117.9–117.12): the history of
// one record from the durable `change_log` — who changed what and when, newest first. Online and
// session-only (the phone's own replica holds no history). A caller sees a record's history only
// when they can read the record now, and each line only when they can read the line's own record,
// both by pull's predicate (`canRead` over the authority's state); fields the caller's role does
// not read in the row (money, contracts §40) are left out. One answer — 404 — for a record that
// does not exist and one the caller may not read, so an operator never learns that another
// person's request exists.

import {
  type Actor,
  canRead,
  isEntityName,
  isUlid,
  readsLikeTechnician,
  roleAt,
  siteRoleGroups,
} from "@lkup/schema";
import { schemaPolicies } from "@lkup/sync";
import { Hono, type MiddlewareHandler } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import { type ChangeLogRow, HISTORY_ROOTS, isHistoryRoot } from "./change-log.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";

/** Lines per answer by default and at most (117.9). */
export const HISTORY_LIMIT = 50;
export const HISTORY_LIMIT_MAX = 200;
/** Rows read from the table per step while hidden lines are skipped (117.12). */
export const HISTORY_SCAN_BATCH = 200;

/**
 * The money columns, by entity (contracts §117.11, §40): shown only to whoever reads like a
 * technician at the record's site — never to operators, though the engine filters rows, not
 * fields (an operator's replica holds their work order's `rate_at`).
 */
export const HISTORY_MONEY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  asset: ["purchase_cost"],
  labor_entry: ["rate_at"],
  additional_cost: ["amount"],
  approval: ["amount"],
  person: ["hourly_rate"],
  part: ["unit_cost"],
  inventory_movement: ["unit_cost_at"],
  purchase_order: ["invoice_amount"],
  purchase_order_line: ["unit_price"],
  po_approval: ["amount"],
  vendor_part: ["unit_price"],
  // Contracts §122.7: a site's budget (its lines are in `change_log`; no history page names it yet).
  budget: ["amount"],
};

/**
 * Whether the caller sees money in the history of a record at `siteId` (contracts §117.11): they
 * read like a technician at that site (a null site: at some site of theirs). One function — the
 * custom roles of §118 route their «see costs» switch through it.
 */
export function historyShowsMoney(me: Actor, siteId: unknown): boolean {
  if (typeof siteId === "string") return readsLikeTechnician(roleAt(me, siteId));
  return siteRoleGroups(me).some((g) => readsLikeTechnician(g.role));
}

/**
 * Whether the caller sees the name of the rule behind a line at `siteId` (contracts §119.16): they
 * read like a technician at that site (a null site: at some site of theirs). Below that a line
 * made by a rule says only that a rule did it.
 */
export function historyShowsRule(me: Actor, siteId: unknown): boolean {
  if (typeof siteId === "string") return readsLikeTechnician(roleAt(me, siteId));
  return siteRoleGroups(me).some((g) => readsLikeTechnician(g.role));
}

/**
 * Whether the caller sees the name of the LineKeeper On device behind a line (contracts §147.6): the
 * same readers as a rule's name, technicians and up at the record's site; below that a line the
 * bridge made says only that a device did it.
 */
export const historyShowsDevice = historyShowsRule;

/** One line of the answer (contracts §117.12): raw values and `$long` markers, no names. */
export interface HistoryLine {
  id: number;
  at: number;
  received_at: number;
  actor_id: string;
  /** The kind of node that sent the op, as 117.6 words it. */
  node: string;
  entity: string;
  entity_id: string;
  kind: string;
  fields: Array<{ field: string; before: unknown; after: unknown }>;
  reason: string | null;
  /**
   * Contracts §119.16: the automation rule that made the change (an op of the system actor with a
   * `_rule` marker); `name` is null for a reader who does not read like a technician at the
   * record's site. Null for every other line, and for lines written before the migration.
   */
  rule: { id: string; name: string | null } | null;
  /**
   * Contracts §147.6: the LineKeeper On device that made the change (an op of the bridge with an
   * `_lk` marker); `name` is null for a reader who does not read like a technician at the record's
   * site. Null for every other line, and for lines written before the migration.
   */
  device: { id: string; name: string | null } | null;
}

export interface HistoryAnswer {
  entity: string;
  id: string;
  lines: HistoryLine[];
  /** The `before` of the next page; null at the end. */
  next: number | null;
  /** The record's own `create` line is in the history. */
  complete: boolean;
  /** From when the history is complete (ms), or null when it holds everything. */
  since: number | null;
}

export interface HistoryRouteOptions {
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
}

function parseFields(raw: string | null): Array<[string, [unknown, unknown]]> {
  if (raw === null) return [];
  const parsed = JSON.parse(raw) as Record<string, [unknown, unknown]>;
  return Object.entries(parsed);
}

/** The positive integer in a query value, or null when it is not one. */
function positiveInt(raw: string): number | null {
  if (!/^[1-9]\d{0,15}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export function registerHistoryRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: HistoryRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const notRestoring: MiddlewareHandler<SyncEnv> = async (c, next) => {
    if (runtime.restoring) return c.json({ error: "restoring" }, 503);
    await next();
  };
  const gate = clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION);
  const auth = requireSession(runtime);

  r.get("/api/history/:entity/:id", notRestoring, gate, auth, (c) => {
    const entity = c.req.param("entity");
    const id = c.req.param("id");
    if (!isHistoryRoot(entity)) {
      return c.json(
        { error: "invalid", detail: `entity: one of ${HISTORY_ROOTS.join(", ")}` },
        400,
      );
    }
    if (!isUlid(id)) return c.json({ error: "invalid", detail: "id: a 26-character ULID" }, 400);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? HISTORY_LIMIT : positiveInt(rawLimit);
    if (limit === null || limit > HISTORY_LIMIT_MAX) {
      return c.json({ error: "invalid", detail: `limit: 1–${HISTORY_LIMIT_MAX}` }, 400);
    }
    const rawBefore = c.req.query("before");
    const before = rawBefore === undefined ? null : positiveInt(rawBefore);
    if (rawBefore !== undefined && before === null) {
      return c.json({ error: "invalid", detail: "before: a positive integer" }, 400);
    }
    const me = sessionActor(c.get("session"));
    if (!me) return c.json({ error: "forbidden" }, 403);

    // Readable now, by pull's predicate: one answer for missing and unreadable (117.10).
    const store = runtime.authority.store;
    const ctx = schemaPolicies.readContext(store.lookup, store.scan);
    const root = store.get(entity, id);
    if (root?.cls !== "editable" || !canRead(me, entity, schemaPolicies.rowOf(root), ctx)) {
      return c.json({ error: "not_found" }, 404);
    }
    const money = historyShowsMoney(me, root.fields.site_id);

    // A line is shown when its own record is readable; the scan goes on past hidden lines until
    // `limit` lines or the end (117.12).
    const lineOf = (row: ChangeLogRow): HistoryLine | null => {
      if (!isEntityName(row.entity)) return null;
      const own = store.get(row.entity, row.entity_id);
      if (!own || !canRead(me, row.entity, schemaPolicies.rowOf(own), ctx)) return null;
      const hidden = money ? [] : (HISTORY_MONEY_FIELDS[row.entity] ?? []);
      const fields = parseFields(row.fields)
        .filter(([field]) => !hidden.includes(field))
        .map(([field, [was, now]]) => ({ field, before: was, after: now }));
      if (row.kind === "update" && fields.length === 0) return null;
      return {
        id: row.id,
        at: row.at,
        received_at: row.received_at,
        actor_id: row.actor_id,
        node: row.node_kind,
        entity: row.entity,
        entity_id: row.entity_id,
        kind: row.kind,
        fields,
        reason: row.reason,
        rule:
          row.rule_id === null
            ? null
            : {
                id: row.rule_id,
                name:
                  row.rule_name !== null && historyShowsRule(me, row.site_id ?? root.fields.site_id)
                    ? row.rule_name
                    : null,
              },
        device:
          row.device_link_id === null
            ? null
            : {
                id: row.device_link_id,
                name:
                  row.device_name !== null &&
                  historyShowsDevice(me, row.site_id ?? root.fields.site_id)
                    ? row.device_name
                    : null,
              },
      };
    };

    const lines: HistoryLine[] = [];
    let cursor = before;
    let next: number | null = null;
    scan: for (;;) {
      const batch = runtime.changeLog.page({ entity, id }, cursor, HISTORY_SCAN_BATCH);
      for (const row of batch) {
        cursor = row.id;
        const line = lineOf(row);
        if (!line) continue;
        lines.push(line);
        if (lines.length === limit) {
          next = line.id;
          break scan;
        }
      }
      if (batch.length < HISTORY_SCAN_BATCH) break;
    }
    const answer: HistoryAnswer = {
      entity,
      id,
      lines,
      next,
      complete: runtime.changeLog.hasCreate({ entity, id }),
      since: runtime.changeLog.since(),
    };
    c.header("Cache-Control", "no-store");
    return c.json(answer);
  });

  app.route("/", r);
}
