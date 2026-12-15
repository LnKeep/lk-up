// The demo plant's typed checklist and meters (contracts §38; plan.ts places it): the weekly
// floating "Sealer heaters check" on sealer 1 of RCF-100 with eight items — two numbers with
// limits, one required photo, five pass/fail — replayed for the last 90 days the way the generator
// and the technician would have made it, one reading out of limits with the corrective work order,
// the comment and the notice the server rule writes (the same derived ids, so the live rule finds
// everything in place); and two counters on the filler with 90 days of readings. Pure, like the
// rest of the plan; the photos are tiny PNGs written here (no image library).

import { createHash } from "node:crypto";
import { addToDate, floatingNext, instantOf, leadStart, wallOf } from "@lkup/schema";
import type { AppendRow, EditableState } from "@lkup/sync";
import {
  commentWrite,
  correctiveWrite,
  type OutOfLimitsCase,
  outOfLimitsIds,
} from "../sync/out-of-limits.ts";
import { derivedUlid, pmWorkOrderId } from "../sync/pm.ts";
import { DEMO_PM, DEMO_SITE } from "./content.ts";
import {
  append,
  create,
  DEMO_SETUP_DAYS,
  type DemoBlob,
  type PlannedOp,
  type Planner,
  update,
  woToken,
} from "./plan.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TZ = DEMO_SITE.timezone;

export interface DemoTypedItem {
  id: string;
  label: string;
  kind: "pass_fail" | "number" | "photo";
  required?: boolean;
  unit?: string;
  min?: number;
  max?: number;
}

/** The typed schedule (contracts §38): weekly, floating, on the first sealer head. */
export const DEMO_SEALER_CHECK = {
  key: "pm_sealer_heaters",
  asset: "pl_sealer_1",
  title: "Sealer heaters check",
  description:
    "Weekly, with the line running: read the heater 1 temperature and the sealing air pressure, photograph the sealing plate, check the faces, the cables, the guard and a peel test.",
  interval_count: 1,
  interval_unit: "week",
  mode: "floating",
  lead_days: 2,
  assignee: "tech_tom",
  priority: "high",
  /** The first due date, in days before the seeding day. */
  start_days_ago: 88,
  checklist: [
    { id: "temp", label: "Heater 1 temperature", kind: "number", unit: "°C", min: 150, max: 180 },
    { id: "air", label: "Sealing air pressure", kind: "number", unit: "bar", min: 5.5, max: 7 },
    { id: "plate", label: "Photo of the sealing plate", kind: "photo", required: true },
    { id: "faces", label: "Sealing faces clean and flat", kind: "pass_fail" },
    { id: "cables", label: "Heater cables and plugs undamaged", kind: "pass_fail" },
    { id: "guard", label: "Heat guard in place and closed", kind: "pass_fail" },
    { id: "peel", label: "Peel test on five cups passed", kind: "pass_fail" },
    { id: "alarms", label: "No heater alarm since the last check", kind: "pass_fail" },
  ] satisfies readonly DemoTypedItem[],
  /** The occurrence (0-based) whose heater reading is above the limit, and the reading. */
  out_of_limits: { occurrence: 4, item: "temp", value: 187 },
  /** What the technician wrote when the corrective was done. */
  corrective: {
    cause: "Zone 3 thermocouple drifting; the controller overshot to hold the set point",
    action: "Replaced the zone 3 thermocouple and re-tuned the loop; zones read 168–171 °C",
  },
} as const;

export interface DemoMeter {
  key: string;
  asset: string;
  name: string;
  unit: string;
  kind: "counter" | "gauge";
  note: string;
  /** The reading 90 days ago. */
  start: number;
  /** The daily increase, a whole number in this range. */
  per_day: readonly [number, number];
  decimals: number;
}

/** Two counters on the filler (contracts §38), read on most mornings. */
export const DEMO_METERS: readonly DemoMeter[] = [
  {
    key: "meter_cycles",
    asset: "pl_filling",
    name: "Cycle counter",
    unit: "cycles",
    kind: "counter",
    note: "The machine's cycle counter (HMI, Production screen, top right).",
    start: 1_284_300,
    per_day: [3_200, 5_800],
    decimals: 0,
  },
  {
    key: "meter_hours",
    asset: "pl_filling",
    name: "Run hours",
    unit: "h",
    kind: "counter",
    note: "Run hours from the rotor drive.",
    start: 18_420,
    per_day: [14, 20],
    decimals: 1,
  },
];

/** Who reads the meters on their morning round. */
export const DEMO_METER_READER = "tech_luis";
/** Days of readings before the seeding day. */
export const DEMO_METER_DAYS = 90;

// ----- tiny PNGs -----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const x of bytes) {
    a = (a + x) % 65_521;
    b = (b + a) % 65_521;
  }
  return ((b << 16) | a) >>> 0;
}

function be32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const body = concat([typeBytes, data]);
  return concat([be32(data.byteLength), body, be32(crc32(body))]);
}

/** A zlib stream with one stored (uncompressed) deflate block: deterministic, no library. */
function zlibStored(raw: Uint8Array): Uint8Array {
  if (raw.byteLength > 65_535) throw new Error("zlibStored: one block holds at most 65535 bytes");
  const len = raw.byteLength;
  const header = new Uint8Array([
    0x78,
    0x01,
    0x01,
    len & 0xff,
    len >>> 8,
    ~len & 0xff,
    (~len >>> 8) & 0xff,
  ]);
  return concat([header, raw, be32(adler32(raw))]);
}

/**
 * A `size` × `size` RGB PNG of one colour with a lighter diagonal (a plate with a reflection):
 * the sealing plate photos of the demo. Deterministic bytes for the same arguments.
 */
export function tinyPng(size: number, rgb: readonly [number, number, number]): Uint8Array {
  const stride = 1 + size * 3;
  const raw = new Uint8Array(size * stride);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const light = Math.abs(x - y) <= 1 ? 40 : 0;
      const o = y * stride + 1 + x * 3;
      raw[o] = Math.min(255, (rgb[0] ?? 0) + light);
      raw[o + 1] = Math.min(255, (rgb[1] ?? 0) + light);
      raw[o + 2] = Math.min(255, (rgb[2] ?? 0) + light);
    }
  }
  const ihdr = concat([be32(size), be32(size), new Uint8Array([8, 2, 0, 0, 0])]);
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlibStored(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** The sealing plate as the phone saw it: three shades of steel. */
const PLATE_PHOTOS: readonly (readonly [number, number, number])[] = [
  [96, 100, 104],
  [118, 122, 126],
  [82, 88, 96],
];

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface TypedDemoIds {
  /** The "Sealer heaters check" schedule. */
  sealer_check: string;
  /** The corrective work order of the out-of-limits reading. */
  sealer_corrective: string;
  /** The two meters on the filler, in content order. */
  filler_meters: string[];
}

/**
 * Plans the typed schedule with its work orders and the meters with their readings; the photos
 * go to `blobs` (stored before the ops). Returns the schedule's bookkeeping update (pushed after
 * everything else, like the other schedules') and the ids the tests point at.
 */
export function planChecklistsAndMeters(
  p: Planner,
  blobs: DemoBlob[],
): { bookkeeping: PlannedOp[]; ids: TypedDemoIds; meterTotals: number[] } {
  const sealer = planSealerCheck(p, blobs);
  const meters = planMeters(p);
  return {
    bookkeeping: sealer.bookkeeping,
    ids: {
      sealer_check: sealer.schedule,
      sealer_corrective: sealer.corrective,
      filler_meters: meters.ids,
    },
    meterTotals: meters.totals,
  };
}

function round(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

function planSealerCheck(
  p: Planner,
  blobs: DemoBlob[],
): { schedule: string; corrective: string; bookkeeping: PlannedOp[] } {
  const spec = DEMO_SEALER_CHECK;
  const { base, now } = p;
  const manager = p.person("manager");
  const assignee = p.person(spec.assignee);
  const createdAt = p.localAt(-DEMO_SETUP_DAYS + 3, 9, DEMO_PM.length * 5);
  const scheduleId = p.id(createdAt, `pm_schedule|${spec.key}`);
  const startAt = p.endOfDay(-spec.start_days_ago);
  const assetId = p.asset(spec.asset);
  const checklist = {
    version: 1,
    items: spec.checklist.map((item) => ({ ...item })),
  };
  p.step(
    createdAt,
    create("pm_schedule", scheduleId, createdAt, {
      site_id: base.siteId,
      asset_id: assetId,
      title: spec.title,
      description: spec.description,
      priority: spec.priority,
      assignee_id: assignee,
      interval_count: spec.interval_count,
      interval_unit: spec.interval_unit,
      mode: spec.mode,
      start_at: startAt,
      lead_days: spec.lead_days,
      checklist,
      active: true,
    }),
  );

  // The photos, stored once each.
  const photos = PLATE_PHOTOS.map((rgb) => {
    const bytes = tinyPng(24, rgb);
    return { bytes, sha: sha256Hex(bytes) };
  });
  const stored = new Set<string>();

  let due = startAt;
  let nextDue: number | null = null;
  let last: string | null = null;
  let correctiveId = "";
  for (let occurrence = 0; occurrence < 400; occurrence += 1) {
    const window = leadStart(due, spec.lead_days, TZ);
    if (window > now) break;
    const gen = Math.min(Math.max(window, createdAt + 10 * MIN) + p.between(1, 9) * MIN, now);
    const woId = pmWorkOrderId(scheduleId, due);
    p.step(gen, {
      ...create("work_order", woId, gen, {
        type: "preventive",
        status: "open",
        site_id: base.siteId,
        title: spec.title,
        priority: spec.priority,
        due_at: due,
        source_pm_id: scheduleId,
        asset_id: assetId,
        assignee_id: assignee,
        description: spec.description,
        checklist_snapshot: checklist,
      }),
      op_id: derivedUlid(due, `pm|${scheduleId}|${due}|create`),
    });
    last = woId;

    const dueDate = wallOf(due, TZ);
    // Done on the due day or the day before (a floating schedule counts from the day it was done).
    const day = addToDate(dueDate, -p.rng.int(2), "day");
    let done = instantOf({ ...day, h: p.between(8, 15), mi: p.rng.int(60), s: 0, ms: 0 }, TZ);
    if (done < gen + 2 * HOUR) done = gen + 2 * HOUR + p.rng.int(4 * 60) * MIN;
    const finished = done <= now - 30 * MIN;
    if (finished) {
      const start = Math.max(done - p.between(25, 70) * MIN, gen + 30 * MIN);
      p.step(
        start,
        update("work_order", woId, start, { status: "in_progress" }),
        append("wo_status_transition", p.next(start, "transition"), start, assignee, {
          work_order_id: woId,
          from_status: "open",
          to_status: "in_progress",
        }),
      );
      const gap = Math.max(MIN, Math.floor((done - start) / (checklist.items.length + 1)));
      checklist.items.forEach((item, i) => {
        const at = start + gap * (i + 1);
        const isOut =
          occurrence === spec.out_of_limits.occurrence && item.id === spec.out_of_limits.item;
        if (item.kind === "number") {
          const value = isOut
            ? spec.out_of_limits.value
            : item.id === "temp"
              ? p.between(158, 176)
              : round(5.8 + p.rng.next() * 1.0, 1);
          const answerId = p.next(at, "answer");
          const answerOp: PlannedOp = append("checklist_result", answerId, at, assignee, {
            work_order_id: woId,
            item_id: item.id,
            value,
          });
          if (isOut) {
            // The rule's ids derive from the answer's op id: fix it here.
            answerOp.op_id = p.id(at, `op|answer|${woId}|${item.id}`);
            const ids = outOfLimitsIds(woId, item.id, answerOp.op_id, at);
            correctiveId = ids.work_order;
            const row: AppendRow = {
              cls: "row",
              entity: "checklist_result",
              entity_id: answerId,
              op_id: answerOp.op_id,
              hlc: "",
              actor_id: assignee,
              fields: { ...answerOp.payload },
              retracted_by: null,
            };
            const pmWo: EditableState & { cls: "editable" } = {
              cls: "editable",
              entity: "work_order",
              entity_id: woId,
              fields: {
                number: woToken(woId),
                site_id: base.siteId,
                asset_id: assetId,
                title: spec.title,
                assignee_id: assignee,
              },
              _clocks: {},
            };
            const c: OutOfLimitsCase = {
              row,
              workOrder: pmWo,
              item: {
                id: item.id,
                label: item.label,
                kind: "number",
                required: false,
                unit: item.unit ?? null,
                min: item.min ?? null,
                max: item.max ?? null,
                fail_creates_wo: false,
                show_if: null,
              },
              reason: "limits",
              value,
              asset: null,
              asset_id: assetId,
              ids,
            };
            const ruleAt = at + 5_000;
            const corrective = correctiveWrite(c, ruleAt);
            const comment = commentWrite(c, woToken(ids.work_order), ruleAt);
            p.step(at, answerOp);
            p.step(ruleAt, corrective, comment);
            // The manager is told (read long ago); the technician wrote the answer and is not.
            const noticeKey = `notification|checklist_out_of_limits|${woId}|manager`;
            p.step(ruleAt, {
              entity: "notification",
              entity_id: p.id(ruleAt, noticeKey),
              kind: "create",
              op_id: p.id(ruleAt, `${noticeKey}|op`),
              payload: {
                person_id: manager,
                kind: "checklist_out_of_limits",
                entity: "work_order",
                entity_id: ids.work_order,
                params: {
                  number: woToken(ids.work_order),
                  title: String(corrective.payload.title),
                  item: item.label,
                  value,
                  unit: item.unit ?? null,
                  limits: "150–180 °C",
                  pm_number: woToken(woId),
                },
                read_at: ruleAt + 2 * HOUR,
                created_at: ruleAt,
                updated_at: ruleAt + 2 * HOUR,
              },
            });
            // The manager triages the next morning; Tom fixes it two days on; the manager closes.
            const assign = instantOf(
              {
                ...addToDate(wallOf(ruleAt, TZ), 1, "day"),
                h: 8,
                mi: p.between(5, 40),
                s: 0,
                ms: 0,
              },
              TZ,
            );
            p.step(assign, update("work_order", ids.work_order, assign, { assignee_id: assignee }));
            const fixStart = assign + 2 * DAY + p.between(0, 3) * HOUR;
            const fixDone = fixStart + p.between(60, 150) * MIN;
            if (fixDone <= now - 5 * MIN) {
              p.step(
                fixStart,
                update("work_order", ids.work_order, fixStart, { status: "in_progress" }),
                append("wo_status_transition", p.next(fixStart, "transition"), fixStart, assignee, {
                  work_order_id: ids.work_order,
                  from_status: "open",
                  to_status: "in_progress",
                }),
              );
              p.step(
                fixDone,
                update("work_order", ids.work_order, fixDone, {
                  status: "done",
                  closed_at: fixDone,
                  closed_by: assignee,
                  cause: spec.corrective.cause,
                  action: spec.corrective.action,
                }),
                append("wo_status_transition", p.next(fixDone, "transition"), fixDone, assignee, {
                  work_order_id: ids.work_order,
                  from_status: "in_progress",
                  to_status: "done",
                }),
              );
              const close = fixDone + 3 * DAY;
              if (close <= now - 5 * MIN) {
                p.step(
                  close,
                  update("work_order", ids.work_order, close, { status: "closed" }),
                  append("wo_status_transition", p.next(close, "transition"), close, manager, {
                    work_order_id: ids.work_order,
                    from_status: "done",
                    to_status: "closed",
                  }),
                );
              }
            }
            return;
          }
          p.step(at, answerOp);
          return;
        }
        if (item.kind === "photo") {
          const photo = p.rng.pick(photos);
          if (!stored.has(photo.sha)) {
            stored.add(photo.sha);
            blobs.push({
              sha256: photo.sha,
              bytes: photo.bytes,
              mime: "image/png",
              created_at: at,
              created_by: assignee,
            });
          }
          p.step(
            at,
            append("attachment_link", p.next(at, "attachment"), at, assignee, {
              blob_sha: photo.sha,
              entity: "work_order",
              entity_id: woId,
              kind: "photo",
            }),
            append("checklist_result", p.next(at, "answer"), at, assignee, {
              work_order_id: woId,
              item_id: item.id,
              blob_sha: photo.sha,
            }),
          );
          return;
        }
        p.step(
          at,
          append("checklist_result", p.next(at, "answer"), at, assignee, {
            work_order_id: woId,
            item_id: item.id,
            pass: !p.rng.chance(0.06),
          }),
        );
      });
      p.step(
        done,
        update("work_order", woId, done, { status: "done", closed_at: done, closed_by: assignee }),
        append("wo_status_transition", p.next(done, "transition"), done, assignee, {
          work_order_id: woId,
          from_status: "in_progress",
          to_status: "done",
        }),
      );
      if (done < now - 14 * DAY && p.rng.chance(0.6)) {
        const close = done + p.between(2, 6) * DAY;
        if (close <= now - 5 * MIN) {
          p.step(
            close,
            update("work_order", woId, close, { status: "closed" }),
            append("wo_status_transition", p.next(close, "transition"), close, manager, {
              work_order_id: woId,
              from_status: "done",
              to_status: "closed",
            }),
          );
        }
      }
      nextDue = floatingNext(done, startAt, due, spec.interval_count, spec.interval_unit, TZ);
    }
    if (!finished) {
      // No next one while this one is open (contracts §24); the generator holds this due date.
      nextDue = occurrence === 0 ? null : due;
      break;
    }
    due = nextDue as number;
  }
  const patch: Record<string, unknown> = {};
  if (last) patch.last_work_order_id = last;
  if (nextDue !== null) patch.next_due_at = nextDue;
  const bookkeeping =
    Object.keys(patch).length > 0 ? [update("pm_schedule", scheduleId, now, patch)] : [];
  return { schedule: scheduleId, corrective: correctiveId, bookkeeping };
}

/** The meters' ids and each counter's total at its last planned reading (contracts §54). */
function planMeters(p: Planner): { ids: string[]; totals: number[] } {
  const { base, now } = p;
  const reader = p.person(DEMO_METER_READER);
  const meterAt = p.localAt(-DEMO_SETUP_DAYS + 3, 11);
  const ids: string[] = [];
  const totals: number[] = [];
  DEMO_METERS.forEach((spec, index) => {
    const at = meterAt + index * MIN;
    const meterId = p.id(at, `meter|${spec.key}`);
    ids.push(meterId);
    p.step(
      at,
      create("meter", meterId, at, {
        site_id: base.siteId,
        asset_id: p.asset(spec.asset),
        name: spec.name,
        unit: spec.unit,
        kind: spec.kind,
        note: spec.note,
      }),
    );
    let value = spec.start;
    // never reset, so the total is the last reading's value
    let last = spec.start;
    for (let day = -DEMO_METER_DAYS; day <= 0; day += 1) {
      if (day > -DEMO_METER_DAYS) {
        const [lo, hi] = spec.per_day;
        value = round(value + lo + p.rng.next() * (hi - lo), spec.decimals);
      }
      // Most mornings; the seeding day always, so the latest reading is fresh.
      if (day !== 0 && !p.rng.chance(0.85)) continue;
      const readAt = p.localAt(day, 7, p.between(0, 25));
      if (readAt > now || readAt < at) continue;
      p.step(
        readAt,
        append("meter_reading", p.next(readAt, "reading"), readAt, reader, {
          site_id: base.siteId,
          meter_id: meterId,
          value,
          read_at: readAt,
        }),
      );
      last = value;
    }
    totals.push(last);
  });
  return { ids, totals };
}
