// Contracts §193: the back path of the LK On bridge. `GET /api/lk/v1/machine` answers what LK Up holds
// about the link's machine — open work, the repairs, the parts used, the component swaps and the planned
// maintenance of the last three years — so the device can show it to the mechanic at the machine. Read
// only: nothing is written, no receipt is kept, no answer is an instruction. No person's name, no cost,
// no request, comment, photo or voice note leaves here (§193 decision 4). The device matches `replaced`
// to its drawing by `codeKey` of the number only (§193 decision 2); this module never guesses a match.

import { createHash } from "node:crypto";
import {
  LK_MACHINE_DEPTH_MAX,
  LK_MACHINE_DONE_MAX,
  LK_MACHINE_NAME_MAX,
  LK_MACHINE_NUMBER_MAX,
  LK_MACHINE_OPEN_MAX,
  LK_MACHINE_PART_NO_MAX,
  LK_MACHINE_PARTS_MAX,
  LK_MACHINE_PM_MAX,
  LK_MACHINE_REPLACED_MAX,
  LK_MACHINE_RULE_MAX,
  LK_MACHINE_SCOPE_MAX,
  LK_MACHINE_SWAPS_MAX,
  LK_MACHINE_TEXT_MAX,
  LK_MACHINE_TITLE_MAX,
  LK_MACHINE_WINDOW_DAYS,
  type LkMachineAnswer,
} from "@lkup/lk-contract";
import { isPartsUse } from "@lkup/schema";
import type { EditableState, EntityState } from "@lkup/sync";
import { clip, oneLine } from "./lk-devices.ts";

const DAY_MS = 86_400_000;
/** A label of a failure code (`BRD Breakdown`) as a cause or an action, at most this long. */
const CODE_LABEL_MAX = 80;
/** Steps along `merged_into_id` before a part counts as missing (a loop, a missing record). */
const MERGE_STEPS_MAX = 5;
const OPEN_STATUSES = new Set(["open", "in_progress", "on_hold"]);
const DONE_STATUSES = new Set(["done", "closed"]);
const WO_TYPES = new Set(["corrective", "preventive", "inspection", "other"]);
const PRIORITIES = new Set(["low", "medium", "high", "critical"]);

/** What the module reads of the authority's store: one entity at a time, and a record by id. */
export interface MachineStore {
  get(entity: string, entityId: string): EntityState | undefined;
  scan(entity: string): Iterable<EntityState>;
}

type Fields = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One line, clipped; null for nothing left. */
function line(v: unknown, max: number): string | null {
  const s = clip(oneLine(str(v)), max).trim();
  return s === "" ? null : s;
}

/** A part number compared as LK Up and the device both compare it (contracts §139.1, §189). */
export function codeKey(number: string): string {
  return number.trim().toUpperCase();
}

function liveEditable(s: EntityState | undefined): s is EditableState {
  return s?.cls === "editable" && s.fields.deleted_at == null;
}

function liveRow(s: EntityState): boolean {
  return s.cls === "row" && s.retracted_by === null && !s.fields.retracts;
}

/** «Every week», «Every 3 months». */
function calendarRule(count: number, unit: string): string {
  const n = Math.max(1, Math.round(count));
  return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
}

function amount(v: number): string {
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
}

/** The ETag of an answer body: a quoted 32-hex prefix of its sha256 (contracts §193.1). */
export function machineEtag(body: string): string {
  return `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
}

/**
 * The answer of `GET /api/lk/v1/machine` for the link's asset `assetId` (a live asset: the device guard
 * answered `410` otherwise). `linkUrl` is the address people open LK Up at (§146.1's connect).
 */
export function machineAnswer(
  store: MachineStore,
  assetId: string,
  linkUrl: string,
  now: number,
): LkMachineAnswer {
  const from = now - LK_MACHINE_WINDOW_DAYS * DAY_MS;
  const machine = store.get("asset", assetId);
  const mf: Fields = machine?.fields ?? {};

  // ----- scope: the machine and its live descendants, nearest first ---------------------------
  const children = new Map<string, EditableState[]>();
  for (const s of store.scan("asset")) {
    if (!liveEditable(s)) continue;
    const parent = str(s.fields.parent_id);
    if (parent === "") continue;
    let list = children.get(parent);
    if (!list) {
      list = [];
      children.set(parent, list);
    }
    list.push(s);
  }
  const label = (f: Fields): string => {
    const name = line(f.name, LK_MACHINE_NAME_MAX) ?? "";
    const code = line(f.code, LK_MACHINE_NAME_MAX);
    return clip(code && name ? `${code} ${name}` : (code ?? name), LK_MACHINE_NAME_MAX) || "—";
  };
  /** asset id → its label; the machine maps to null (no `on`). */
  const scope = new Map<string, string | null>([[assetId, null]]);
  let layer = [assetId];
  for (let depth = 1; depth <= LK_MACHINE_DEPTH_MAX && layer.length > 0; depth++) {
    const next: string[] = [];
    for (const id of layer) {
      const kids = [...(children.get(id) ?? [])].sort(
        (a, b) =>
          str(a.fields.name).localeCompare(str(b.fields.name)) ||
          a.entity_id.localeCompare(b.entity_id),
      );
      for (const kid of kids) {
        if (scope.has(kid.entity_id) || scope.size > LK_MACHINE_SCOPE_MAX) continue;
        scope.set(kid.entity_id, label(kid.fields));
        next.push(kid.entity_id);
      }
    }
    layer = next;
  }
  const onOf = (id: string): { on?: string } => {
    const name = scope.get(id);
    return name ? { on: name } : {};
  };

  // ----- work orders in scope -------------------------------------------------------------------
  /** work order id → the in-scope asset it is listed under (its own, else its first extra machine). */
  const extra = new Map<string, { asset: string; position: number }>();
  for (const s of store.scan("work_order_asset")) {
    if (!liveEditable(s)) continue;
    const asset = str(s.fields.asset_id);
    if (!scope.has(asset)) continue;
    const wo = str(s.fields.work_order_id);
    const position = num(s.fields.position) ?? 0;
    const had = extra.get(wo);
    if (!had || position < had.position) extra.set(wo, { asset, position });
  }
  interface Wo {
    id: string;
    f: Fields;
    asset: string;
  }
  const wos = new Map<string, Wo>();
  for (const s of store.scan("work_order")) {
    if (!liveEditable(s)) continue;
    const own = str(s.fields.asset_id);
    const asset = scope.has(own) ? own : extra.get(s.entity_id)?.asset;
    if (asset !== undefined) wos.set(s.entity_id, { id: s.entity_id, f: s.fields, asset });
  }
  const numberOf = (f: Fields): { number?: string } => {
    const n = line(f.number, LK_MACHINE_NUMBER_MAX);
    return n ? { number: n } : {};
  };
  const titleOf = (f: Fields): string =>
    line(f.title, LK_MACHINE_TITLE_MAX) ?? line(f.number, LK_MACHINE_TITLE_MAX) ?? "Work order";
  const typeOf = (f: Fields) =>
    (WO_TYPES.has(str(f.type)) ? str(f.type) : "other") as LkMachineAnswer["open"][number]["type"];
  const codeLabel = (id: unknown): string | null => {
    const code = typeof id === "string" ? store.get("failure_code", id) : undefined;
    if (!liveEditable(code)) return null;
    return line(
      [str(code.fields.code), str(code.fields.name)].filter((x) => x.trim() !== "").join(" "),
      CODE_LABEL_MAX,
    );
  };

  const openAll = [...wos.values()]
    .filter((w) => OPEN_STATUSES.has(str(w.f.status)))
    .sort(
      (a, b) => (num(b.f.created_at) ?? 0) - (num(a.f.created_at) ?? 0) || b.id.localeCompare(a.id),
    );
  const open: LkMachineAnswer["open"] = openAll.slice(0, LK_MACHINE_OPEN_MAX).map((w) => {
    const due = num(w.f.due_at);
    return {
      id: w.id,
      ...numberOf(w.f),
      title: titleOf(w.f),
      type: typeOf(w.f),
      status: str(w.f.status) as "open" | "in_progress" | "on_hold",
      priority: (PRIORITIES.has(str(w.f.priority))
        ? str(w.f.priority)
        : "medium") as LkMachineAnswer["open"][number]["priority"],
      ...(due !== null && due >= 0 ? { due_at: due } : {}),
      ...onOf(w.asset),
    };
  });

  const closedAt = (w: Wo): number | null =>
    DONE_STATUSES.has(str(w.f.status)) ? num(w.f.closed_at) : null;
  const doneAll = [...wos.values()]
    .filter((w) => {
      const at = closedAt(w);
      return at !== null && at >= from && at >= 0;
    })
    .sort((a, b) => (closedAt(b) ?? 0) - (closedAt(a) ?? 0) || b.id.localeCompare(a.id));
  const done: LkMachineAnswer["done"] = doneAll.slice(0, LK_MACHINE_DONE_MAX).map((w) => {
    const cause = line(w.f.cause, LK_MACHINE_TEXT_MAX) ?? codeLabel(w.f.cause_code_id);
    const action = line(w.f.action, LK_MACHINE_TEXT_MAX) ?? codeLabel(w.f.action_code_id);
    return {
      id: w.id,
      ...numberOf(w.f),
      title: titleOf(w.f),
      type: typeOf(w.f),
      closed_at: closedAt(w) ?? 0,
      ...(cause ? { cause } : {}),
      ...(action ? { action } : {}),
      quick_fix: w.f.quick_fix === true,
      ...onOf(w.asset),
    };
  });

  // ----- parts used: consumption and return rows of the scope's work orders --------------------
  /** A part as it answers: a merged part answers as the part it was merged into. */
  const partOf = (id: unknown): EditableState | null => {
    let cursor = typeof id === "string" ? store.get("part", id) : undefined;
    for (let step = 0; step <= MERGE_STEPS_MAX; step++) {
      if (cursor?.cls !== "editable") return null;
      const into = str(cursor.fields.merged_into_id);
      // A removed part still answers: the history keeps what was fitted.
      if (into === "") return cursor;
      cursor = store.get("part", into);
    }
    return null;
  };
  interface Use {
    wo: Wo;
    part: EditableState;
    delta: number;
    at: number;
  }
  const uses = new Map<string, Use>();
  for (const s of store.scan("inventory_movement")) {
    if (!liveRow(s) || !isPartsUse(s.fields.reason)) continue;
    const wo = wos.get(str(s.fields.work_order_id));
    const delta = num(s.fields.delta);
    const at = num(s.fields.at);
    if (!wo || delta === null || at === null || at < from) continue;
    const part = partOf(s.fields.part_id);
    if (!part) continue;
    const key = `${wo.id}|${part.entity_id}`;
    const had = uses.get(key);
    if (had) {
      had.delta += delta;
      had.at = Math.max(had.at, at);
    } else {
      uses.set(key, { wo, part, delta, at });
    }
  }
  const partNumber = (p: Fields): string | null =>
    line(p.manufacturer_part_no, LK_MACHINE_PART_NO_MAX);
  const unitOf = (p: Fields): string => line(p.unit, 20) ?? "pc";
  const used = [...uses.values()]
    .filter((u) => -u.delta > 0)
    .sort(
      (a, b) =>
        b.at - a.at ||
        b.wo.id.localeCompare(a.wo.id) ||
        a.part.entity_id.localeCompare(b.part.entity_id),
    );
  const parts: LkMachineAnswer["parts"] = used.slice(0, LK_MACHINE_PARTS_MAX).map((u) => {
    const p = u.part.fields;
    const code = line(p.code, LK_MACHINE_NUMBER_MAX);
    const number = partNumber(p);
    const maker = line(p.manufacturer, LK_MACHINE_NAME_MAX);
    const woNumber = line(u.wo.f.number, LK_MACHINE_NUMBER_MAX);
    return {
      work_order_id: u.wo.id,
      ...(woNumber ? { wo_number: woNumber } : {}),
      at: u.at,
      part: {
        ...(code ? { code } : {}),
        name: line(p.name, LK_MACHINE_NAME_MAX) ?? number ?? code ?? "Part",
        ...(number ? { number } : {}),
        ...(maker ? { maker } : {}),
      },
      qty: -u.delta,
      unit: unitOf(p),
      ...onOf(u.wo.asset),
    };
  });

  // ----- replaced: the same uses by number, over the whole window ------------------------------
  interface Replaced {
    latest: Use;
    wos: Set<string>;
    qty: number;
  }
  const byNumber = new Map<string, Replaced>();
  for (const u of used) {
    const number = partNumber(u.part.fields);
    if (!number) continue;
    const key = codeKey(number);
    const had = byNumber.get(key);
    if (had) {
      had.wos.add(u.wo.id);
      had.qty += -u.delta;
    } else {
      // `used` is newest first: the first use of a number is its latest.
      byNumber.set(key, { latest: u, wos: new Set([u.wo.id]), qty: -u.delta });
    }
  }
  const replaced: LkMachineAnswer["replaced"] = [...byNumber.values()]
    .slice(0, LK_MACHINE_REPLACED_MAX)
    .map((r) => {
      const woNumber = line(r.latest.wo.f.number, LK_MACHINE_NUMBER_MAX);
      return {
        number: partNumber(r.latest.part.fields) ?? "",
        last_at: r.latest.at,
        last_wo_id: r.latest.wo.id,
        ...(woNumber ? { last_wo_number: woNumber } : {}),
        times: r.wos.size,
        qty: Math.round(r.qty * 1000) / 1000,
        unit: unitOf(r.latest.part.fields),
      };
    });

  // ----- swaps: installation records on the scope's positions ----------------------------------
  const swapsAll: Array<LkMachineAnswer["swaps"][number] & { id: string }> = [];
  for (const s of store.scan("installation_record")) {
    if (!liveRow(s)) continue;
    const position = str(s.fields.position_id);
    const at = num(s.fields.at);
    const action = str(s.fields.action);
    if (!scope.has(position) || at === null || at < from) continue;
    if (action !== "installed" && action !== "removed") continue;
    const instance = store.get("component_instance", str(s.fields.instance_id));
    if (instance?.cls !== "editable") continue;
    const serial = line(instance.fields.serial, 80);
    if (!serial) continue;
    const part = instance.fields.part_id ? partOf(instance.fields.part_id) : null;
    const number = part ? partNumber(part.fields) : null;
    const wo = store.get("work_order", str(s.fields.work_order_id));
    const woNumber = wo?.cls === "editable" ? line(wo.fields.number, LK_MACHINE_NUMBER_MAX) : null;
    const positionState = store.get("asset", position);
    swapsAll.push({
      id: s.entity_id,
      at,
      action,
      position: label(positionState?.fields ?? {}),
      serial,
      name: line(instance.fields.name, LK_MACHINE_NAME_MAX) ?? serial,
      ...(number ? { number } : {}),
      ...(woNumber ? { wo_number: woNumber } : {}),
    });
  }
  swapsAll.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  const swaps: LkMachineAnswer["swaps"] = swapsAll
    .slice(0, LK_MACHINE_SWAPS_MAX)
    .map(({ id: _id, ...rest }) => rest);

  // ----- planned maintenance ------------------------------------------------------------------
  const pmAll: Array<LkMachineAnswer["pm"][number] & { sortDue: number }> = [];
  for (const s of store.scan("pm_schedule")) {
    if (!liveEditable(s) || s.fields.active === false) continue;
    const asset = str(s.fields.asset_id);
    if (!scope.has(asset)) continue;
    const f = s.fields;
    let rule: string | null = null;
    const meter = typeof f.meter_id === "string" ? store.get("meter", f.meter_id) : undefined;
    const every = num(f.meter_interval);
    if (liveEditable(meter) && every !== null && every > 0) {
      const unit = line(meter.fields.unit, 20);
      const name = line(meter.fields.name, LK_MACHINE_NAME_MAX) ?? "the meter";
      rule = `Every ${amount(every)}${unit ? ` ${unit}` : ""} of ${name}`;
    } else {
      const count = num(f.interval_count);
      const unit = str(f.interval_unit);
      if (count !== null && ["day", "week", "month", "year"].includes(unit)) {
        rule = calendarRule(count, unit);
      }
    }
    const due = num(f.next_due_at);
    const last = store.get("work_order", str(f.last_work_order_id));
    const lastDone =
      last?.cls === "editable" && DONE_STATUSES.has(str(last.fields.status))
        ? num(last.fields.closed_at)
        : null;
    pmAll.push({
      id: s.entity_id,
      title: line(f.title, LK_MACHINE_TITLE_MAX) ?? "Planned maintenance",
      rule: clip(rule ?? "Planned", LK_MACHINE_RULE_MAX),
      ...(due !== null && due >= 0 ? { next_due_at: due } : {}),
      ...(lastDone !== null && lastDone >= 0 ? { last_done_at: lastDone } : {}),
      ...onOf(asset),
      sortDue: due ?? Number.POSITIVE_INFINITY,
    });
  }
  pmAll.sort(
    (a, b) => a.sortDue - b.sortDue || a.title.localeCompare(b.title) || a.id.localeCompare(b.id),
  );
  const pm: LkMachineAnswer["pm"] = pmAll
    .slice(0, LK_MACHINE_PM_MAX)
    .map(({ sortDue: _due, ...rest }) => rest);

  const code = line(mf.code, LK_MACHINE_NUMBER_MAX);
  return {
    server_time: now,
    asset: {
      id: assetId,
      ...(code ? { code } : {}),
      name: line(mf.name, LK_MACHINE_NAME_MAX) ?? code ?? "Machine",
    },
    link_url: clip(linkUrl, 500),
    window_days: LK_MACHINE_WINDOW_DAYS,
    open,
    done,
    parts,
    replaced,
    swaps,
    pm,
    more: {
      open: Math.max(0, openAll.length - LK_MACHINE_OPEN_MAX),
      done: Math.max(0, doneAll.length - LK_MACHINE_DONE_MAX),
      parts: Math.max(0, used.length - LK_MACHINE_PARTS_MAX),
      swaps: Math.max(0, swapsAll.length - LK_MACHINE_SWAPS_MAX),
      pm: Math.max(0, pmAll.length - LK_MACHINE_PM_MAX),
    },
  };
}
