// The demo plant's custom fields (contracts §41; plan.ts places it): two asset fields — the
// supply voltage of every machine and the day it was commissioned — and two work-order fields —
// the safety permit the plant requires before a corrective job is finished, and a cause code on
// the breakdowns that stopped a machine. The definitions are written with the categories, the
// asset values with the assets, the work-order values a moment before each Done; the org's
// `required_close_fields` names the permit in the marker, after the history (which was written
// before the rule existed, like any plant that turns it on later). Pure, like the rest of the
// plan: values come from a hash of the record's key, never from the shared PRNG, so the history
// around them stays byte for byte what it was.

import { customCloseRef } from "@lkup/schema";
import { DEMO_ASSETS, type DemoAssetCategory } from "./content.ts";
import { create, DEMO_SETUP_DAYS, type PlannedOp, type Planner } from "./plan.ts";

export interface DemoCustomField {
  key: string;
  entity: "asset" | "work_order";
  label: string;
  kind: "text" | "number" | "date" | "boolean" | "select";
  options?: readonly string[];
  required_on_close?: boolean;
  position: number;
}

export const DEMO_VOLTAGES = ["120 V", "208 V", "240 V", "480 V"] as const;
export const DEMO_CAUSE_CODES = ["MECH", "ELEC", "PNEU", "OPER", "MAT", "OTHER"] as const;

/** The four definitions (contracts §41): Voltage, Commissioned; Safety permit, Downtime cause code. */
export const DEMO_CUSTOM_FIELDS: readonly DemoCustomField[] = [
  {
    key: "voltage",
    entity: "asset",
    label: "Voltage",
    kind: "select",
    options: DEMO_VOLTAGES,
    position: 0,
  },
  { key: "commissioned", entity: "asset", label: "Commissioned", kind: "date", position: 1 },
  {
    key: "safety_permit",
    entity: "work_order",
    label: "Safety permit",
    kind: "boolean",
    required_on_close: true,
    position: 0,
  },
  {
    key: "downtime_cause_code",
    entity: "work_order",
    label: "Downtime cause code",
    kind: "select",
    options: DEMO_CAUSE_CODES,
    position: 1,
  },
];

/** The key of the field the demo org requires before a work order is finished. */
export const DEMO_REQUIRED_CLOSE_FIELD = "safety_permit";

const DAY = 24 * 3_600_000;

/** FNV-1a over a string: a stable number for choices that must not touch the shared PRNG. */
export function hashOf(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** The supply voltage of a machine by what it is; none for tools and safety devices. */
export function voltageOf(category: DemoAssetCategory): (typeof DEMO_VOLTAGES)[number] | null {
  switch (category) {
    case "packaging":
    case "conveying":
    case "utilities":
    case "handling":
      return "480 V";
    case "controls":
      return "120 V";
    case "facility":
      return "240 V";
    default:
      return null;
  }
}

/** The cause code of a breakdown by the work-order category (`OTHER` for one the plan made up). */
export function causeCodeOf(category: string): (typeof DEMO_CAUSE_CODES)[number] {
  switch (category) {
    case "mechanical":
      return "MECH";
    case "electrical":
      return "ELEC";
    case "pneumatic":
      return "PNEU";
    case "cleaning":
      return "OPER";
    default:
      return "OTHER";
  }
}

/** The definitions, one op each at `tick()`, ids kept in `p.customFieldIds`. */
export function planCustomFieldDefs(p: Planner, tick: () => number): void {
  for (const f of DEMO_CUSTOM_FIELDS) {
    const at = tick();
    const id = p.id(at, `custom_field|${f.key}`);
    p.customFieldIds.set(f.key, id);
    p.step(
      at,
      create("custom_field_def", id, at, {
        entity: f.entity,
        key: f.key,
        label: f.label,
        kind: f.kind,
        options: f.options ? [...f.options] : undefined,
        required_on_close: f.required_on_close ?? false,
        position: f.position,
      }),
    );
  }
}

/**
 * The asset values: every machine's voltage (by category) and the day it was commissioned —
 * two to fourteen years before the plant was set up in the app, from a hash of the asset's key.
 */
export function planAssetCustomValues(p: Planner, tick: () => number): void {
  const voltage = p.customField("voltage");
  const commissioned = p.customField("commissioned");
  const setup = p.localAt(-DEMO_SETUP_DAYS, 9);
  for (const a of DEMO_ASSETS) {
    if (a.kind !== "machine") continue;
    const assetId = p.asset(a.key);
    const h = hashOf(a.key);
    const ops: PlannedOp[] = [];
    const v = voltageOf(a.category);
    const at = tick();
    if (v) {
      ops.push(
        create("custom_field_value", p.id(at, `custom_value|voltage|${a.key}`), at, {
          site_id: p.base.siteId,
          entity: "asset",
          entity_id: assetId,
          def_id: voltage,
          value: v,
        }),
      );
    }
    const yearsAgo = 2 + (h % 13);
    const dayOffset = (h >>> 8) % 300;
    ops.push(
      create("custom_field_value", p.id(at, `custom_value|commissioned|${a.key}`), at, {
        site_id: p.base.siteId,
        entity: "asset",
        entity_id: assetId,
        def_id: commissioned,
        value: setup - (yearsAgo * 365 + dayOffset) * DAY,
      }),
    );
    p.step(at, ...ops);
  }
}

/**
 * The work-order values written a moment before Done (the client's order, contracts §41): the
 * safety permit — obtained on most jobs, not on every one — and, when the job ended a stop, the
 * cause code of the breakdown.
 */
export function doneCustomValues(
  p: Planner,
  woId: string,
  at: number,
  category: string,
  stopped: boolean,
): PlannedOp[] {
  const value = (key: string, v: string | boolean) =>
    create("custom_field_value", p.id(at, `custom_value|${key}|${woId}`), at, {
      site_id: p.base.siteId,
      entity: "work_order",
      entity_id: woId,
      def_id: p.customField(key),
      value: v,
    });
  const ops = [value("safety_permit", hashOf(woId) % 7 !== 0)];
  if (stopped) ops.push(value("downtime_cause_code", causeCodeOf(category)));
  return ops;
}

/**
 * `org.settings.required_close_fields` of the demo org: whatever the plant already required plus
 * the safety permit (`cf:<id>`), each once.
 */
export function demoRequiredCloseFields(p: Planner, existing: unknown): string[] {
  const out: string[] = [];
  if (Array.isArray(existing)) {
    for (const name of existing)
      if (typeof name === "string" && !out.includes(name)) out.push(name);
  }
  const permit = customCloseRef(p.customField(DEMO_REQUIRED_CLOSE_FIELD));
  if (!out.includes(permit)) out.push(permit);
  return out;
}
