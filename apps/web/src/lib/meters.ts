// Meters and their readings (contracts §38) as pure functions over the replica's states: a meter
// row, the readings of a meter (newest first, retracted ones marked), the latest live reading, the
// points of a sparkline over the last 30 readings (an SVG polyline, no library; the meter page's
// chart is `meter-chart.ts`), the matrix repeated in the UI (technicians read and take readings,
// managers keep the meters and retract), and the payloads the forms write — patches, never whole
// forms.

import {
  type Actor,
  canWrite,
  METER_KINDS,
  type MeterKind,
  type Row,
  UNIT_MAX,
} from "@lkup/schema";
import type { EditableState, EntityState, LocalWrite, Payload } from "@lkup/sync";

export interface MeterRow {
  id: string;
  site_id: string;
  asset_id: string;
  name: string;
  unit: string;
  kind: MeterKind;
  note: string | null;
}

export interface MeterReading {
  id: string;
  meter_id: string;
  value: number;
  read_at: number;
  work_order_id: string | null;
  note: string | null;
  reset: boolean;
  by: string | null;
  at: number;
  /** Corrected by a retract: shown struck through. */
  retracted: boolean;
}

export function isMeterKind(value: unknown): value is MeterKind {
  return typeof value === "string" && (METER_KINDS as readonly string[]).includes(value);
}

function str(fields: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

/** A live `meter` state as a row; null for a soft-deleted or unreadable one. */
export function toMeter(state: EditableState): MeterRow | null {
  const f = state.fields;
  if (f.deleted_at != null) return null;
  const site_id = str(f, "site_id");
  const asset_id = str(f, "asset_id");
  if (!site_id || !asset_id) return null;
  return {
    id: state.entity_id,
    site_id,
    asset_id,
    name: str(f, "name") ?? "",
    unit: str(f, "unit") ?? "",
    kind: isMeterKind(f.kind) ? f.kind : "counter",
    note: str(f, "note"),
  };
}

/** The live meters of one asset, by name. */
export function metersOf(states: Iterable<EditableState>, assetId: string): MeterRow[] {
  const out: MeterRow[] = [];
  for (const s of states) {
    const m = toMeter(s);
    if (m && m.asset_id === assetId) out.push(m);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** The readings of one meter, newest `read_at` first; retracted rows included and marked. */
export function readingsOf(rows: Iterable<EntityState>, meterId: string): MeterReading[] {
  const out: MeterReading[] = [];
  for (const row of rows) {
    if (row.cls !== "row") continue;
    const f = row.fields;
    if (f.meter_id !== meterId) continue;
    const value = f.value;
    const readAt = f.read_at;
    if (typeof value !== "number" || !Number.isFinite(value) || typeof readAt !== "number")
      continue;
    out.push({
      id: row.entity_id,
      meter_id: meterId,
      value,
      read_at: readAt,
      work_order_id: str(f, "work_order_id"),
      note: str(f, "note"),
      reset: f.reset === true,
      by: str(f, "by"),
      at: typeof f.at === "number" ? f.at : readAt,
      retracted: row.retracted_by !== null,
    });
  }
  return out.sort((a, b) => b.read_at - a.read_at || b.at - a.at || b.id.localeCompare(a.id));
}

/** The latest live reading (by `read_at`), or undefined. */
export function latestReading(readings: readonly MeterReading[]): MeterReading | undefined {
  let best: MeterReading | undefined;
  for (const r of readings) {
    if (r.retracted) continue;
    if (!best || r.read_at > best.read_at) best = r;
  }
  return best;
}

/** Latest live reading per meter id. */
export function latestReadings(rows: Iterable<EntityState>): Map<string, MeterReading> {
  const out = new Map<string, MeterReading>();
  for (const row of rows) {
    if (row.cls !== "row" || row.retracted_by !== null) continue;
    const f = row.fields;
    const meterId = str(f, "meter_id");
    if (!meterId || typeof f.value !== "number" || typeof f.read_at !== "number") continue;
    const current = out.get(meterId);
    if (current && current.read_at >= f.read_at) continue;
    out.set(meterId, {
      id: row.entity_id,
      meter_id: meterId,
      value: f.value,
      read_at: f.read_at,
      work_order_id: str(f, "work_order_id"),
      note: str(f, "note"),
      reset: f.reset === true,
      by: str(f, "by"),
      at: typeof f.at === "number" ? f.at : f.read_at,
      retracted: false,
    });
  }
  return out;
}

/** A reading as a person typed it: up to three decimals, no trailing zeros. */
export function formatMeterValue(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
}

export interface Sparkline {
  /** `x,y x,y …` for an SVG `<polyline points>`; empty for fewer than two readings. */
  points: string;
  min: number;
  max: number;
  count: number;
}

/**
 * The last `n` live readings, oldest to newest by `read_at`, scaled into a `width` × `height`
 * box with a one-pixel margin (a flat line sits in the middle). Time is not to scale: one step
 * per reading, so a gap in the readings does not stretch the line.
 */
export function sparkline(
  readings: readonly MeterReading[],
  width: number,
  height: number,
  n = 30,
): Sparkline {
  const live = readings
    .filter((r) => !r.retracted)
    .sort((a, b) => a.read_at - b.read_at || a.at - b.at || a.id.localeCompare(b.id))
    .slice(-n);
  if (live.length === 0) return { points: "", min: 0, max: 0, count: 0 };
  const values = live.map((r) => r.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (live.length < 2) return { points: "", min, max, count: live.length };
  const span = max - min;
  const pad = 1;
  const points = live.map((r, i) => {
    const x = pad + ((width - 2 * pad) * i) / (live.length - 1);
    const y =
      span === 0 ? height / 2 : height - pad - ((height - 2 * pad) * (r.value - min)) / span;
    return `${round1(x)},${round1(y)}`;
  });
  return { points: points.join(" "), min, max, count: live.length };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// ----- the matrix in the UI -----

/** May this person add or edit meters on `siteId` (manager and up)? */
export function mayWriteMeters(actor: Actor | null, siteId: string | null): boolean {
  if (!actor || !siteId) return false;
  return canWrite(actor, "meter", "create", { site_id: siteId }).ok;
}

/** May this person take a reading on the meter (technician and up who read it)? */
export function mayAddReading(actor: Actor | null, meter: MeterRow): boolean {
  if (!actor) return false;
  return canWrite(
    actor,
    "meter_reading",
    "append",
    { site_id: meter.site_id, meter_id: meter.id, by: actor.person_id },
    undefined,
    { parent: () => meter as unknown as Row },
  ).ok;
}

/** May this person retract a reading (manager and up)? */
export function mayRetractReading(actor: Actor | null, meter: MeterRow): boolean {
  if (!actor) return false;
  return canWrite(
    actor,
    "meter_reading",
    "retract",
    { site_id: meter.site_id, meter_id: meter.id },
    undefined,
    { parent: () => meter as unknown as Row },
  ).ok;
}

// ----- forms -----

export interface MeterFormValues {
  name: string;
  unit: string;
  kind: MeterKind;
  note: string;
}

export type MeterFormProblem = "name_required" | "unit_required" | "unit_too_long";

export function emptyMeterForm(): MeterFormValues {
  return { name: "", unit: "", kind: "counter", note: "" };
}

export function meterFormOf(meter: MeterRow): MeterFormValues {
  return { name: meter.name, unit: meter.unit, kind: meter.kind, note: meter.note ?? "" };
}

export function checkMeterForm(values: MeterFormValues): MeterFormProblem | null {
  if (values.name.trim() === "") return "name_required";
  if (values.unit.trim() === "") return "unit_required";
  if (values.unit.trim().length > UNIT_MAX) return "unit_too_long";
  return null;
}

/** The `meter` create payload. */
export function meterCreatePayload(
  values: MeterFormValues,
  siteId: string,
  assetId: string,
): Payload {
  const payload: Payload = {
    site_id: siteId,
    asset_id: assetId,
    name: values.name.trim(),
    unit: values.unit.trim(),
    kind: values.kind,
  };
  if (values.note.trim() !== "") payload.note = values.note.trim();
  return payload;
}

/** The patch an edit sends: only what changed; an emptied note is `null`. Empty = nothing. */
export function meterPatchFor(before: MeterFormValues, after: MeterFormValues): Payload {
  const patch: Payload = {};
  if (before.name.trim() !== after.name.trim()) patch.name = after.name.trim();
  if (before.unit.trim() !== after.unit.trim()) patch.unit = after.unit.trim();
  if (before.kind !== after.kind) patch.kind = after.kind;
  if (before.note.trim() !== after.note.trim()) {
    patch.note = after.note.trim() === "" ? null : after.note.trim();
  }
  return patch;
}

export interface ReadingFormValues {
  /** As typed; a comma decimal is accepted. */
  value: string;
  /** `YYYY-MM-DDTHH:mm` of the reading, device time. */
  read_at: string;
  note: string;
  reset: boolean;
}

export type ReadingFormProblem = "value_required" | "read_at_invalid";

/** The number typed for a reading, or null. */
export function parseMeterValue(text: string): number | null {
  const trimmed = text.replace(/\s+/g, "").replace(",", ".");
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

export function checkReadingForm(
  values: ReadingFormValues,
  readAt: number | null,
): ReadingFormProblem | null {
  if (parseMeterValue(values.value) === null) return "value_required";
  if (readAt === null) return "read_at_invalid";
  return null;
}

/** The `meter_reading` append payload (`by` and `at` come from the node). */
export function readingPayload(
  values: ReadingFormValues,
  meter: MeterRow,
  readAt: number,
  workOrderId: string | null = null,
): Payload {
  const payload: Payload = {
    site_id: meter.site_id,
    meter_id: meter.id,
    value: parseMeterValue(values.value) ?? 0,
    read_at: readAt,
  };
  if (values.reset && meter.kind === "counter") payload.reset = true;
  if (values.note.trim() !== "") payload.note = values.note.trim();
  if (workOrderId) payload.work_order_id = workOrderId;
  return payload;
}

/** "New meter…" in the PM form (phone test 0.13.0, finding 8c): a counter and its first reading. */
export interface NewCounterValues {
  name: string;
  unit: string;
  /** Optional, as typed: the counter's reading now. */
  reading: string;
}

export type NewCounterProblem = MeterFormProblem | "asset_required" | "reading_invalid";

export function checkNewCounter(
  values: NewCounterValues,
  assetId: string,
): NewCounterProblem | null {
  if (assetId === "") return "asset_required";
  const found = checkMeterForm({ name: values.name, unit: values.unit, kind: "counter", note: "" });
  if (found) return found;
  if (values.reading.trim() !== "" && parseMeterValue(values.reading) === null) {
    return "reading_invalid";
  }
  return null;
}

/**
 * The writes of a new counter on an asset — the `meter` create under `meterId` and, when a reading
 * was typed, its first `meter_reading` taken `now` — for one `writeMany` (one queue transaction,
 * one sync round), so the schedule's form never sees the meter without its reading.
 */
export function newCounterWrites(
  values: NewCounterValues,
  siteId: string,
  assetId: string,
  meterId: string,
  now: number,
): LocalWrite[] {
  const form: MeterFormValues = { name: values.name, unit: values.unit, kind: "counter", note: "" };
  const writes: LocalWrite[] = [
    {
      entity: "meter",
      entity_id: meterId,
      kind: "create",
      payload: meterCreatePayload(form, siteId, assetId),
    },
  ];
  if (parseMeterValue(values.reading) !== null) {
    const meter: MeterRow = {
      id: meterId,
      site_id: siteId,
      asset_id: assetId,
      name: form.name.trim(),
      unit: form.unit.trim(),
      kind: "counter",
      note: null,
    };
    writes.push({
      entity: "meter_reading",
      kind: "append",
      payload: readingPayload(
        { value: values.reading, read_at: "", note: "", reset: false },
        meter,
        now,
      ),
    });
  }
  return writes;
}

/**
 * Whether a counter reading would be refused as decreasing (`meter_reading_decreasing`): lower
 * than the live reading just before it, or higher than the one just after, unless it resets.
 * The screen warns before the write; the authority decides.
 */
export function wouldDecrease(
  meter: MeterRow,
  readings: readonly MeterReading[],
  value: number,
  readAt: number,
  reset: boolean,
): boolean {
  if (meter.kind !== "counter") return false;
  let before: MeterReading | undefined;
  let after: MeterReading | undefined;
  for (const r of readings) {
    if (r.retracted) continue;
    if (r.read_at <= readAt) {
      if (!before || r.read_at > before.read_at) before = r;
    } else if (!after || r.read_at < after.read_at) after = r;
  }
  if (!reset && before && before.value > value) return true;
  return after !== undefined && !after.reset && after.value < value;
}
