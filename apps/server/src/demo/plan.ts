// The demo plant as a plan (contracts §33; plan 6): every op the seeder commits, computed from the
// content (`content.ts`), a seed and the seeding time alone. Pure — no runtime, no clock, no
// randomness beyond a seeded PRNG — so the same inputs give the same ids, op ids and payloads; the
// seeder (`seed.ts`) checks the plant, stores the two PDFs and pushes the ops in this order.
//
// The plant is set up 100 days before `now` (locations, categories, assets in content order so the
// owner's machine is A-0001, people, the two documents, the PM schedules); then comes about 90 days
// of history, oldest first, so request and work-order numbers follow time. Breakdowns come from
// `DEMO_FAULTS`, the owner's machine weighted first: an operator reports (in Spanish when they read
// Spanish), the machine stops (a downtime event), the manager accepts, merges a duplicate or
// rejects; the technician starts, finishes with cause and action (which ends the stop) and the
// manager closes. Technicians also write work orders for what they find on their rounds;
// `DEMO_TASKS` are the open end (on hold, in progress, overdue). Preventive work orders are the PM
// generator's own (`sync/pm.ts`): the same ids, payloads and calendar as if it had run all along,
// and each schedule ends with the bookkeeping the generator would hold, so the live generator
// carries on from there.

import { createHash } from "node:crypto";
import {
  addToDate,
  DEFAULT_PART_CODE_FORMAT,
  floatingNext,
  formatNumber,
  instantOf,
  leadStart,
  occurrenceAfter,
  wallOf,
} from "@lkup/schema";
import { mulberry32, type OpKind, type Payload, type Prng } from "@lkup/sync";
import { derivedUlid, pmWorkOrderId } from "../sync/pm.ts";
import { DEMO_METERS, planChecklistsAndMeters, type TypedDemoIds } from "./checklists-meters.ts";
import { DEMO_COMPONENTS, DEMO_POSITIONS, DEMO_REPLACEMENT } from "./components.ts";
import {
  DEMO_ANONYMOUS,
  DEMO_ASSET_CATEGORIES,
  DEMO_ASSETS,
  DEMO_FAULTS,
  DEMO_LOCATIONS,
  DEMO_MANUAL,
  DEMO_ORG_NAME,
  DEMO_PEOPLE,
  DEMO_PHRASES,
  DEMO_PM,
  DEMO_PROCEDURE,
  DEMO_REJECT_REASONS,
  DEMO_SITE,
  DEMO_STOPS,
  DEMO_TASKS,
  DEMO_WO_CATEGORIES,
  type DemoAsset,
  type DemoFault,
  type DemoHoldReason,
  type DemoPm,
  type DemoRole,
} from "./content.ts";
import {
  demoRequiredCloseFields,
  doneCustomValues,
  planAssetCustomValues,
  planCustomFieldDefs,
} from "./custom-fields.ts";
import { DEMO_ESTIMATES } from "./estimates.ts";
import { doneCodes, planFailureCodes } from "./failure-codes.ts";
import { DEMO_HOURLY_RATES, type DoneWork, type LaborPlanSummary, planLabor } from "./labor.ts";
import { type PartsPlanSummary, planParts } from "./parts.ts";
import { textPdf } from "./pdf.ts";
import { DEMO_METER_PM, planMeterSchedule } from "./pm-meter.ts";
import { planProcedures } from "./procedures.ts";
import { planRound } from "./rounds.ts";

/** The seed `lkup demo` and `LKUP_DEMO=1` use unless told otherwise. */
export const DEMO_SEED = 408;
/** The plant is set up this many days before the seeding day. */
export const DEMO_SETUP_DAYS = 100;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TZ = DEMO_SITE.timezone;

/** What the plant already holds: the first-run seed's org, site and administrator. */
export interface DemoBase {
  orgId: string;
  /** The org's settings as they are; the marker keeps every key and adds `demo: true`. */
  orgSettings: Record<string, unknown> | null;
  siteId: string;
  /** The site's storeroom (the server created it at start, contracts §35): the receipts go there. */
  storeroomId: string;
  /**
   * The first administrator, when there is one. `rename`: the person still carries the first-run
   * name ("Admin") and becomes the demo's administrator; otherwise the name stays.
   */
  admin: { id: string; name: string; rename: boolean } | null;
}

export interface DemoPlanOptions {
  /** The seeding time: history ends here, nothing is dated after it. */
  now: number;
  seed: number;
}

/** One instance-signed op of the plan. */
export interface DemoOp {
  entity: string;
  entity_id: string;
  kind: OpKind;
  payload: Payload;
  op_id: string;
}

/** A file the documents need, stored before the ops that name it. */
export interface DemoBlob {
  sha256: string;
  bytes: Uint8Array;
  mime: string;
  created_at: number;
  created_by: string;
}

export interface DemoPlanPerson {
  key: string;
  person_id: string;
  name: string;
  role: DemoRole;
  email: string | null;
}

export interface DemoPlan {
  /** Every op but the marker, in commit order (oldest first). */
  ops: DemoOp[];
  /** `org.settings.demo = true`: committed last, after everything else went through. */
  marker: DemoOp;
  blobs: DemoBlob[];
  /** Everyone of the demo plant, the administrator first. */
  people: DemoPlanPerson[];
  /** Records the tests and the log point at. */
  ids: {
    machine: string;
    rotor: string;
    manual: string;
    procedure: string;
    /** The custom field definition the org requires before Done (contracts §41). */
    safety_permit: string;
    /** Contracts §53: the org-wide lockout procedure and the site's guard test on `pm_safety`. */
    procedure_loto: string;
    procedure_guards: string;
    /** Contracts §62: the round over three fillers of line 1 and the corrective of Filler 3. */
    round_procedure: string;
    round_work_order: string;
    round_corrective: string;
  } & TypedDemoIds;
  /** Contracts §40: what the labour planning added. */
  labor: LaborPlanSummary;
  /** Contracts §36: the stock alerts the parts planning wrote for the manager and the admin. */
  parts: PartsPlanSummary;
}

type Lang = "en" | "es";
export type PlannedOp = Omit<DemoOp, "op_id"> & { op_id?: string };

/** A work order the history finished, for the parts it used (contracts §35, `parts.ts`). */
export interface FinishedWork {
  woId: string;
  /** The asset key of the content. */
  asset: string;
  /** The work-order category key; null for a preventive one. */
  category: string | null;
  /** When the technician started (the work order exists from then on). */
  start: number;
  done: number;
  /** The technician's person id. */
  tech: string;
}
type Area = "line1" | "line2" | "line3" | "warehouse" | "plant";

/** Drops `undefined` values: a payload is JSON. */
function clean(fields: Record<string, unknown>): Payload {
  const out: Payload = {};
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) out[key] = value;
  return out;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const ASSETS = new Map<string, DemoAsset>(DEMO_ASSETS.map((a) => [a.key, a]));
const PEOPLE = new Map(DEMO_PEOPLE.map((p) => [p.key, p]));

function areaOf(assetKey: string): Area {
  const location = ASSETS.get(assetKey)?.location;
  switch (location) {
    case "line1":
    case "line2":
    case "line3":
      return location;
    case "warehouse":
    case "docks":
      return "warehouse";
    default:
      return "plant";
  }
}

/** Operators who work where the asset stands (two per area, so a duplicate report has a second). */
function operatorsOf(area: Area): [string, string] {
  switch (area) {
    case "line1":
      return ["op_ana", "op_jose"];
    case "warehouse":
      return ["op_rosa", "op_emily"];
    default:
      return ["op_emily", "op_rosa"];
  }
}

function langOf(personKey: string): Lang {
  return PEOPLE.get(personKey)?.locale ?? "en";
}

export class Planner {
  readonly rng: Prng;
  private readonly steps: Array<{ at: number; n: number; ops: PlannedOp[] }> = [];
  private counter = 0;
  readonly personIds = new Map<string, string>();
  readonly assetIds = new Map<string, string>();
  readonly locationIds = new Map<string, string>();
  readonly assetCategoryIds = new Map<string, string>();
  readonly woCategoryIds = new Map<string, string>();
  readonly documentIds = new Map<string, string>();
  readonly componentIds = new Map<string, string>();
  readonly partCategoryIds = new Map<string, string>();
  readonly partIds = new Map<string, string>();
  /** The work orders the history finished, for the parts they used (contracts §35). */
  readonly finished: FinishedWork[] = [];
  /** Every work order `work()` (and the PM replay) finished, for the labour of contracts §40. */
  readonly doneWork: DoneWork[] = [];
  readonly customFieldIds = new Map<string, string>();
  /** PM schedule id by its `DEMO_PM` key (contracts §53: the procedure planning points one). */
  readonly scheduleIds = new Map<string, string>();

  constructor(
    readonly base: DemoBase,
    readonly now: number,
    readonly seed: number,
  ) {
    this.rng = mulberry32(seed);
  }

  /** A fixed id: the time part is `at`, the rest comes from the seed and `key`. */
  id(at: number, key: string): string {
    return derivedUlid(at, `demo|${this.seed}|${key}`);
  }

  /** A fixed id for one more record of a kind (comments, transitions, answers). */
  next(at: number, kind: string): string {
    this.counter += 1;
    return this.id(at, `${kind}|${this.counter}`);
  }

  step(at: number, ...ops: PlannedOp[]): void {
    this.steps.push({ at, n: this.steps.length, ops });
  }

  person(key: string): string {
    const id = this.personIds.get(key);
    if (!id) throw new Error(`demo plan: unknown person ${key}`);
    return id;
  }

  asset(key: string): string {
    const id = this.assetIds.get(key);
    if (!id) throw new Error(`demo plan: unknown asset ${key}`);
    return id;
  }

  component(key: string): string {
    const id = this.componentIds.get(key);
    if (!id) throw new Error(`demo plan: unknown component ${key}`);
    return id;
  }

  customField(key: string): string {
    const id = this.customFieldIds.get(key);
    if (!id) throw new Error(`demo plan: unknown custom field ${key}`);
    return id;
  }

  /** `hour:minute` of the site's calendar day `dayOffset` days from the seeding day. */
  localAt(dayOffset: number, hour: number, minute = 0): number {
    const date = addToDate(wallOf(this.now, TZ), dayOffset, "day");
    return instantOf({ ...date, h: hour, mi: minute, s: 0, ms: 0 }, TZ);
  }

  /** The end of that day (what a due date picked in the app is). */
  endOfDay(dayOffset: number): number {
    const date = addToDate(wallOf(this.now, TZ), dayOffset, "day");
    return instantOf({ ...date, h: 23, mi: 59, s: 59, ms: 999 }, TZ);
  }

  /** A whole number in [lo, hi]. */
  between(lo: number, hi: number): number {
    return lo + this.rng.int(hi - lo + 1);
  }

  /** Every op in commit order; op ids from the seed and the position, or the generator's own. */
  finish(): DemoOp[] {
    const sorted = [...this.steps].sort((a, b) => a.at - b.at || a.n - b.n);
    const out: DemoOp[] = [];
    for (const step of sorted) {
      for (const op of step.ops) {
        const opId = op.op_id ?? this.id(step.at, `op|${out.length}`);
        out.push({ ...op, op_id: opId });
      }
    }
    return out;
  }
}

export function create(
  entity: string,
  id: string,
  at: number,
  fields: Record<string, unknown>,
): PlannedOp {
  return {
    entity,
    entity_id: id,
    kind: "create",
    payload: clean({ ...fields, created_at: at, updated_at: at }),
  };
}

export function update(
  entity: string,
  id: string,
  at: number,
  fields: Record<string, unknown>,
): PlannedOp {
  return { entity, entity_id: id, kind: "update", payload: clean({ ...fields, updated_at: at }) };
}

export function append(
  entity: string,
  id: string,
  at: number,
  by: string,
  fields: Record<string, unknown>,
): PlannedOp {
  return { entity, entity_id: id, kind: "append", payload: clean({ ...fields, by, at }) };
}

const TOKEN = /\{\{(WO|PART):([0-9A-HJKMNP-TV-Z]{26})\}\}/g;

/**
 * A stand-in for a work order's number in a planned text (contracts §38: the corrective's
 * description and comment name numbers the authority assigns at commit). `planDemoPlant` replaces
 * it once the ops are in commit order: numbers are dense in that order on an empty plant.
 */
export function woToken(workOrderId: string): string {
  return `{{WO:${workOrderId}}}`;
}

/** The same for a part's code (`P-0001…`, contracts §35): the stock alerts of §36 name it. */
export function partToken(partId: string): string {
  return `{{PART:${partId}}}`;
}

function resolveTokens(value: unknown, numbers: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(
      TOKEN,
      (token, kind: string, id: string) => numbers.get(`${kind}:${id}`) ?? token,
    );
  }
  if (Array.isArray(value)) return value.map((v) => resolveTokens(v, numbers));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveTokens(v, numbers);
    return out;
  }
  return value;
}

/**
 * `WO-n` for every work order create and `P-000n` for every part create, in commit order (the
 * counters start at 1 on an empty plant; the demo's parts carry no code of their own).
 */
function resolveNumbers(ops: DemoOp[]): void {
  const numbers = new Map<string, string>();
  let workOrders = 0;
  let parts = 0;
  for (const op of ops) {
    if (op.kind !== "create") continue;
    if (op.entity === "work_order") numbers.set(`WO:${op.entity_id}`, `WO-${++workOrders}`);
    if (op.entity === "part")
      numbers.set(`PART:${op.entity_id}`, formatNumber(DEFAULT_PART_CODE_FORMAT, ++parts));
  }
  for (const op of ops) op.payload = resolveTokens(op.payload, numbers) as Payload;
}

/** Computes the whole plan. Throws only on a content error (a key that points nowhere). */
export function planDemoPlant(base: DemoBase, opts: DemoPlanOptions): DemoPlan {
  const p = new Planner(base, opts.now, opts.seed);
  const blobs: DemoBlob[] = [];
  const people = setUp(p, blobs);
  history(p);
  components(p);
  const pmBookkeeping = preventive(p);
  // Contracts §38: the typed schedule and the meters, in their own file.
  const typed = planChecklistsAndMeters(p, blobs);
  // Contracts §54: the meter schedule on the filler's run hours, in its own file; no randomness,
  // created in the tail below so every op before keeps its id.
  const meterIndex = DEMO_METERS.findIndex((m) => m.key === DEMO_METER_PM.meter);
  const meterPm = planMeterSchedule(
    p,
    typed.ids.filler_meters[meterIndex] as string,
    typed.meterTotals[meterIndex] as number,
  );
  // Contracts §35: the catalog, what fits where, the opening receipts and what the finished
  // work took from the shelf.
  const parts = planParts(p);
  // Contracts §40: labour, helpers and other costs on what was finished, in their own file; last,
  // so every op before keeps its id whatever this adds.
  const labor = planLabor(p);
  const ops = p.finish();
  // Contracts §55: the starter failure codes first (nothing depends on them but the work orders'
  // codes), with op ids of their own, so every other op keeps its id and its position.
  ops.unshift(...planFailureCodes(opts.seed, p.localAt(-DEMO_SETUP_DAYS, 7)));
  // The schedules' last bookkeeping comes after all of their work orders.
  for (const op of [...pmBookkeeping, ...typed.bookkeeping, meterPm])
    ops.push({ ...op, op_id: p.id(opts.now, `op|pm|${op.entity_id}`) });
  // Contracts §53: the procedure library and the schedule that takes one, after everything else
  // (no draw on the plan's stream; every earlier op keeps its id).
  const library = planProcedures(p);
  library.ops.forEach((op, i) => {
    ops.push({ ...op, op_id: p.id(opts.now, `op|procedure|${i}`) });
  });
  // Contracts §62: the round, last of all — RO's own RNG stream and op ids, so every op before
  // keeps its id and its position (its work orders take the next numbers).
  let latestWorkOrderAt = 0;
  for (const op of ops) {
    if (op.entity === "work_order" && op.kind === "create")
      latestWorkOrderAt = Math.max(latestWorkOrderAt, Number(op.payload.created_at) || 0);
  }
  const round = planRound(p, latestWorkOrderAt);
  round.ops.forEach((op, i) => {
    ops.push({ ...op, op_id: op.op_id ?? p.id(opts.now, `op|round|${i}`) });
  });
  resolveNumbers(ops);
  // Contracts §41: the org requires the safety permit before Done — from now on, not over the
  // history, which was written before the rule (the marker is the last op). Contracts §95.1: the
  // demo shows every module, so the new plant's `modules` (the core only) goes — absent = on.
  const { modules: _newPlantModules, ...orgSettings } = base.orgSettings ?? {};
  const marker: DemoOp = {
    entity: "org",
    entity_id: base.orgId,
    kind: "update",
    payload: {
      settings: {
        ...orgSettings,
        demo: true,
        required_close_fields: demoRequiredCloseFields(p, base.orgSettings?.required_close_fields),
      },
      updated_at: opts.now,
    },
    op_id: p.id(opts.now, "op|marker"),
  };
  return {
    ops,
    marker,
    blobs,
    people,
    ids: {
      machine: p.asset("rcf100"),
      rotor: p.asset("pl_rotor"),
      manual: p.documentIds.get("manual") as string,
      procedure: p.documentIds.get("procedure") as string,
      safety_permit: p.customField("safety_permit"),
      procedure_loto: library.ids.loto as string,
      procedure_guards: library.ids.guards as string,
      round_procedure: round.ids.procedure,
      round_work_order: round.ids.work_order,
      round_corrective: round.ids.corrective,
      ...typed.ids,
    },
    labor,
    parts,
  };
}

// ----- the plant -----

function setUp(p: Planner, blobs: DemoBlob[]): DemoPlanPerson[] {
  const { base, now } = p;
  const setupAt = p.localAt(-DEMO_SETUP_DAYS, 8);
  let t = setupAt;
  const tick = (): number => {
    t += 20_000;
    return t;
  };

  // The org and the site keep their ids (the first-run seed's); the settings marker comes last.
  // The plant counts as set up, so the administrator lands on the home, not in the setup wizard.
  const first: PlannedOp[] = [
    update("org", base.orgId, now, {
      name: DEMO_ORG_NAME,
      currency: DEMO_SITE.currency,
      setup_completed_at: now,
    }),
    update("site", base.siteId, now, {
      name: DEMO_SITE.name,
      code: DEMO_SITE.code,
      timezone: DEMO_SITE.timezone,
      locale: DEMO_SITE.locale,
      currency: DEMO_SITE.currency,
    }),
  ];
  const adminSpec = DEMO_PEOPLE.find((person) => person.role === "admin");
  if (!adminSpec) throw new Error("demo plan: the content has no administrator");
  if (base.admin) {
    p.personIds.set(adminSpec.key, base.admin.id);
    if (base.admin.rename) {
      first.push(
        update("person", base.admin.id, now, {
          name: adminSpec.name,
          email: adminSpec.email,
          locale: adminSpec.locale,
        }),
      );
    }
  }
  p.step(setupAt - MIN, ...first);

  for (const c of DEMO_ASSET_CATEGORIES) {
    const at = tick();
    const id = p.id(at, `category|asset|${c.key}`);
    p.assetCategoryIds.set(c.key, id);
    p.step(at, create("category", id, at, { name: c.name, applies_to: "asset" }));
  }
  for (const c of DEMO_WO_CATEGORIES) {
    const at = tick();
    const id = p.id(at, `category|work_order|${c.key}`);
    p.woCategoryIds.set(c.key, id);
    p.step(at, create("category", id, at, { name: c.name, applies_to: "work_order" }));
  }
  // Contracts §41: the custom field definitions, org-wide like the categories.
  planCustomFieldDefs(p, tick);
  for (const l of DEMO_LOCATIONS) {
    const at = tick();
    const id = p.id(at, `location|${l.key}`);
    p.locationIds.set(l.key, id);
    p.step(
      at,
      create("location", id, at, {
        site_id: base.siteId,
        parent_id: l.parent ? p.locationIds.get(l.parent) : undefined,
        name: l.name,
        code: l.code,
      }),
    );
  }
  // In content order, without codes: the authority numbers them, the owner's machine first; the
  // component positions (contracts §37) come last, so A-0001…A-0149 stay what they were.
  for (const a of [...DEMO_ASSETS, ...DEMO_POSITIONS]) {
    const at = tick();
    const id = p.id(at, `asset|${a.key}`);
    p.assetIds.set(a.key, id);
    p.step(
      at,
      create("asset", id, at, {
        site_id: base.siteId,
        location_id: p.locationIds.get(a.location),
        parent_id: a.parent ? p.asset(a.parent) : undefined,
        name: a.name,
        kind: a.kind,
        manufacturer: a.manufacturer,
        model: a.model,
        serial: a.serial,
        status: "operational",
        criticality: a.criticality,
        category_id: p.assetCategoryIds.get(a.category),
      }),
    );
  }

  // Contracts §41: the machines' voltage and commissioning day, right after the assets.
  planAssetCustomValues(p, tick);

  // People the next morning: a person and a membership each (the administrator exists already
  // unless the plant has none).
  t = p.localAt(-DEMO_SETUP_DAYS + 1, 9);
  const people: DemoPlanPerson[] = [];
  for (const person of DEMO_PEOPLE) {
    const existing = p.personIds.get(person.key);
    if (existing && base.admin) {
      people.push({
        key: person.key,
        person_id: existing,
        name: base.admin.rename ? person.name : base.admin.name,
        role: person.role,
        email: base.admin.rename ? person.email : null,
      });
      continue;
    }
    const at = tick();
    const id = p.id(at, `person|${person.key}`);
    p.personIds.set(person.key, id);
    p.step(
      at,
      create("person", id, at, {
        name: person.name,
        email: person.email,
        locale: person.locale,
        // Contracts §40: the technicians' hourly rates, in the org's currency.
        hourly_rate: DEMO_HOURLY_RATES[person.key],
      }),
      create("membership", p.id(at, `membership|${person.key}`), at, {
        person_id: id,
        site_id: base.siteId,
        role: person.role,
      }),
    );
    people.push({
      key: person.key,
      person_id: id,
      name: person.name,
      role: person.role,
      email: person.email,
    });
  }

  // The manual and the procedure, uploaded by the manager and pinned (contracts §27).
  const manager = p.person("manager");
  const documents = [
    {
      key: "manual",
      spec: DEMO_MANUAL,
      kind: "manual",
      at: p.localAt(-DEMO_SETUP_DAYS + 2, 10),
      description: "Operating manual of the rotary cup filler-sealer (a demo copy).",
    },
    {
      key: "procedure",
      spec: DEMO_PROCEDURE,
      kind: "procedure",
      at: p.localAt(-DEMO_SETUP_DAYS + 2, 10, 20),
      description: "Weekly lubrication of the rotor bearings and the index gearbox.",
    },
  ] as const;
  for (const doc of documents) {
    const bytes = textPdf(doc.spec.title, doc.spec.pages);
    const sha = sha256Hex(bytes);
    blobs.push({
      sha256: sha,
      bytes,
      mime: "application/pdf",
      created_at: doc.at,
      created_by: manager,
    });
    const docId = p.id(doc.at, `document|${doc.key}`);
    p.documentIds.set(doc.key, docId);
    const revAt = doc.at + MIN;
    const revId = p.id(revAt, `revision|${doc.key}`);
    const linkAt = doc.at + 2 * MIN;
    p.step(
      doc.at,
      create("document", docId, doc.at, {
        site_id: base.siteId,
        title: doc.spec.title,
        description: doc.description,
        kind: doc.kind,
        access_class: "general",
      }),
    );
    p.step(
      revAt,
      append("document_revision", revId, revAt, manager, {
        document_id: docId,
        blob_sha: sha,
        file_name: doc.spec.file_name,
        mime: "application/pdf",
        size: bytes.byteLength,
        label: "Rev A",
      }),
      update("document", docId, revAt, { current_revision_id: revId }),
    );
    p.step(
      linkAt,
      create("document_link", p.id(linkAt, `link|${doc.key}`), linkAt, {
        site_id: base.siteId,
        document_id: docId,
        entity: "asset",
        entity_id: p.asset(doc.spec.asset),
        pinned: true,
      }),
    );
  }
  return people;
}

// ----- breakdowns, tasks and stops -----

function pickWeighted(p: Planner, faults: readonly DemoFault[], weight: (f: DemoFault) => number) {
  const total = faults.reduce((sum, f) => sum + weight(f), 0);
  let r = p.rng.next() * total;
  for (const f of faults) {
    r -= weight(f);
    if (r < 0) return f;
  }
  return faults[faults.length - 1] as DemoFault;
}

/** The technician for a fault: electrical → Tom, safety and the warehouse → Kim, line 1 → Luis. */
function technicianFor(p: Planner, asset: string, category: string): string {
  const area = areaOf(asset);
  if (category === "safety" || area === "warehouse") return "tech_kim";
  if (category === "electrical") return p.rng.chance(0.75) ? "tech_tom" : "tech_kim";
  if (area === "line1") return p.rng.chance(0.75) ? "tech_luis" : "tech_tom";
  if (area === "plant") return p.rng.chance(0.8) ? "tech_tom" : "tech_luis";
  return p.rng.chance(0.6) ? "tech_kim" : "tech_luis";
}

interface WorkPlan {
  woId: string;
  fault: { asset: string; category: string; cause?: string; action?: string };
  assignee: string;
  /** When the technician starts; null = never before now. */
  start: number | null;
  /** On hold between start and done. */
  hold?: { reason: DemoHoldReason; at: number; resume: number | null; note: string };
  done: number | null;
  /** The stop this work order ends when it is done. */
  downtimeId?: string;
  comments?: boolean;
  /** A name the labour planning recognises (`replacement`, contracts §37). */
  key?: string;
}

/**
 * The life of a work order after its create: start, maybe a hold, done with cause and action
 * (ending the machine's stop), and for older ones the manager's close. Nothing is dated after
 * `now`; whatever falls later simply has not happened yet.
 */
function work(p: Planner, w: WorkPlan): void {
  const tech = p.person(w.assignee);
  const lang = langOf(w.assignee);
  const limit = p.now - 5 * MIN;
  const transition = (at: number, by: string, from: string, to: string, reason?: string) =>
    append("wo_status_transition", p.next(at, "transition"), at, by, {
      work_order_id: w.woId,
      from_status: from,
      to_status: to,
      reason,
    });
  const comment = (at: number, by: string, body: string) =>
    append("comment", p.next(at, "comment"), at, by, {
      entity: "work_order",
      entity_id: w.woId,
      body,
    });

  if (w.start === null || w.start > limit) return;
  const startOps = [
    update("work_order", w.woId, w.start, { status: "in_progress" }),
    transition(w.start, tech, "open", "in_progress"),
  ];
  if (w.comments && p.rng.chance(0.25)) {
    startOps.push(comment(w.start + MIN, tech, p.rng.pick(DEMO_PHRASES.start[lang])));
  }
  p.step(w.start, ...startOps);

  let heldMs = 0;
  if (w.hold && w.hold.at <= limit) {
    const h = w.hold;
    p.step(
      h.at,
      update("work_order", w.woId, h.at, { status: "on_hold", hold_reason: h.reason }),
      transition(h.at, tech, "in_progress", "on_hold", h.reason),
      comment(h.at + MIN, tech, h.note),
    );
    if (h.resume === null || h.resume > limit) return;
    p.step(
      h.resume,
      update("work_order", w.woId, h.resume, { status: "in_progress", hold_reason: null }),
      transition(h.resume, tech, "on_hold", "in_progress"),
    );
    heldMs = h.resume - h.at;
  }

  if (w.done === null || w.done > limit) return;
  const done = w.done;
  p.doneWork.push({
    woId: w.woId,
    assignee: w.assignee,
    start: w.start,
    done,
    heldMs,
    action: w.fault.action,
    key: w.key,
  });
  const doneOps = [
    // Contracts §41: the custom values go first, as the client writes them.
    ...doneCustomValues(p, w.woId, done, w.fault.category, w.downtimeId !== undefined),
    update("work_order", w.woId, done, {
      status: "done",
      cause: w.fault.cause,
      action: w.fault.action,
      closed_at: done,
      closed_by: tech,
      category_id: p.woCategoryIds.get(w.fault.category),
      // Contracts §55: the failure codes, from their own stream (demo/failure-codes.ts).
      ...doneCodes(p.seed, w.woId, w.fault.category),
    }),
    transition(done, tech, "in_progress", "done"),
  ];
  if (w.downtimeId) {
    doneOps.push(update("downtime_event", w.downtimeId, done, { ended_at: done }));
  }
  if (w.comments && p.rng.chance(0.45)) {
    doneOps.push(comment(done + MIN, tech, p.rng.pick(DEMO_PHRASES.done[lang])));
  }
  p.step(done, ...doneOps);
  p.finished.push({
    woId: w.woId,
    asset: w.fault.asset,
    category: w.fault.category,
    start: w.start,
    done,
    tech,
  });

  // The manager closes most of what is more than five days old, one to four days after it.
  if (done < p.now - 5 * DAY && p.rng.chance(0.8)) {
    const manager = p.person("manager");
    const dayOffset = Math.round((done - p.now) / DAY) + p.between(1, 4);
    const close = Math.max(
      p.localAt(Math.min(dayOffset, -1), p.between(8, 16), p.rng.int(60)),
      done + HOUR,
    );
    if (close <= limit) {
      const closeOps = [
        update("work_order", w.woId, close, { status: "closed" }),
        transition(close, manager, "done", "closed"),
      ];
      if (w.comments && p.rng.chance(0.15)) {
        closeOps.push(comment(close + MIN, manager, p.rng.pick(DEMO_PHRASES.manager)));
      }
      p.step(close, ...closeOps);
    }
  }
}

/** A time of day during the shifts (06:00–21:59) on day `dayOffset`. */
function shiftTime(p: Planner, dayOffset: number): number {
  return p.localAt(dayOffset, p.between(6, 21), p.rng.int(60));
}

interface ReportPlan {
  at: number;
  fault: DemoFault;
  /** Operator key; null = an anonymous report through `/report`. */
  reporter: string | null;
  anonymous?: { name: string; contact: string };
  stopped: boolean;
  /** How the manager decided; `recent` accepted ones stop where the story stops today. */
  outcome:
    | { kind: "accepted"; recent?: "in_progress" | "open" }
    | { kind: "rejected"; reason: string; reopen?: { comment: number; at: number } }
    | { kind: "new" };
  /** A second operator reporting the same stop a few minutes later. */
  duplicate?: boolean;
}

function report(p: Planner, r: ReportPlan): void {
  const { base } = p;
  const manager = p.person("manager");
  const lang: Lang = r.reporter ? langOf(r.reporter) : "en";
  const reqId = p.next(r.at, "request");
  const detail = p.rng.chance(0.35) ? p.rng.pick(DEMO_PHRASES.detail[lang]) : undefined;
  const assetId = p.asset(r.fault.asset);
  const ops: PlannedOp[] = [
    create("request", reqId, r.at, {
      site_id: base.siteId,
      asset_id: assetId,
      title: lang === "es" ? r.fault.request_es : r.fault.request_en,
      description: detail,
      // "Is the machine stopped?" = yes → critical (contracts §22).
      priority: r.stopped ? "critical" : r.fault.priority,
      status: "new",
      reporter_id: r.reporter ? p.person(r.reporter) : null,
      reporter_name: r.anonymous?.name,
      reporter_contact: r.anonymous?.contact,
    }),
  ];
  let downtimeId: string | undefined;
  let started = r.at;
  if (r.stopped) {
    started = r.at - p.between(1, 5) * MIN;
    downtimeId = p.next(r.at, "downtime");
    ops.push(
      create("downtime_event", downtimeId, r.at, {
        site_id: base.siteId,
        asset_id: assetId,
        started_at: started,
        reason: "breakdown",
        request_id: reqId,
        reported_by: r.reporter ? p.person(r.reporter) : null,
      }),
    );
  }
  p.step(r.at, ...ops);

  const o = r.outcome;
  if (o.kind === "new") return;
  if (o.kind === "rejected") {
    const at = r.at + p.between(40, 240) * MIN;
    p.step(
      at,
      update("request", reqId, at, {
        status: "rejected",
        reject_reason: o.reason,
        triaged_by: manager,
        triaged_at: at,
      }),
    );
    if (o.reopen && r.reporter) {
      const by = p.person(r.reporter);
      p.step(
        o.reopen.comment,
        append("comment", p.next(o.reopen.comment, "comment"), o.reopen.comment, by, {
          entity: "request",
          entity_id: reqId,
          body: DEMO_PHRASES.again[lang],
        }),
      );
      p.step(
        o.reopen.at,
        update("request", reqId, o.reopen.at, {
          status: "new",
          reject_reason: null,
          triaged_by: null,
          triaged_at: null,
        }),
      );
    }
    return;
  }

  // Accepted: the manager writes the work order and assigns it.
  const priority = r.fault.priority;
  const triage = r.stopped
    ? p.between(2, 6) * MIN
    : priority === "high"
      ? p.between(10, 40) * MIN
      : priority === "medium"
        ? p.between(30, 180) * MIN
        : p.between(2, 20) * HOUR;
  const acceptAt = r.at + triage;
  const woId = p.next(acceptAt, "work_order");
  const assignee = technicianFor(p, r.fault.asset, r.fault.category);
  const dueDays =
    priority === "critical" || priority === "high" ? 0 : priority === "medium" ? 2 : 5;
  const acceptDay = Math.round((acceptAt - p.now) / DAY);
  const due = p.rng.chance(0.6)
    ? Math.max(p.endOfDay(acceptDay + dueDays), acceptAt + HOUR)
    : undefined;
  const acceptOps: PlannedOp[] = [
    create("work_order", woId, acceptAt, {
      type: "corrective",
      site_id: base.siteId,
      asset_id: assetId,
      title: r.fault.wo_title,
      description: detail,
      status: "open",
      priority,
      due_at: due,
      assignee_id: p.person(assignee),
      source_request_id: reqId,
    }),
    update("request", reqId, acceptAt, {
      status: "accepted",
      work_order_id: woId,
      triaged_by: manager,
      triaged_at: acceptAt,
    }),
  ];
  if (downtimeId) {
    acceptOps.push(update("downtime_event", downtimeId, acceptAt, { work_order_id: woId }));
  }
  p.step(acceptAt, ...acceptOps);

  if (r.duplicate && r.reporter) {
    const [a, b] = operatorsOf(areaOf(r.fault.asset));
    const other = r.reporter === a ? b : a;
    const dupAt = r.at + p.between(2, 6) * MIN;
    const dupId = p.next(dupAt, "request");
    const otherLang = langOf(other);
    p.step(
      dupAt,
      create("request", dupId, dupAt, {
        site_id: base.siteId,
        asset_id: assetId,
        title: otherLang === "es" ? r.fault.request_es : r.fault.request_en,
        priority: r.stopped ? "critical" : r.fault.priority,
        status: "new",
        reporter_id: p.person(other),
      }),
    );
    const mergeAt = Math.max(dupAt, acceptAt) + p.between(1, 3) * MIN;
    p.step(
      mergeAt,
      update("request", dupId, mergeAt, {
        status: "merged",
        merged_into_id: reqId,
        triaged_by: manager,
        triaged_at: mergeAt,
      }),
    );
  }

  const start = r.stopped
    ? acceptAt + p.between(3, 10) * MIN
    : acceptAt +
      (priority === "high"
        ? p.between(10, 60) * MIN
        : priority === "medium"
          ? p.between(60, 360) * MIN
          : p.between(24, 60) * HOUR);
  let done: number | null = null;
  if (o.recent === "open") {
    return;
  }
  if (o.recent !== "in_progress") {
    done = r.stopped
      ? Math.max(
          started + Math.round(r.fault.downtime_min * (0.8 + 0.45 * p.rng.next())) * MIN,
          start + p.between(8, 15) * MIN,
        )
      : start + p.between(30, 150) * MIN;
  }
  work(p, {
    woId,
    fault: r.fault,
    assignee,
    start,
    done,
    downtimeId,
    comments: true,
  });
}

function history(p: Planner): void {
  const lineFaults = DEMO_FAULTS.filter((f) => areaOf(f.asset) !== "plant");
  const weightLine = (f: DemoFault) => (f.asset.startsWith("pl") ? 2 : 1);
  const byAsset = (asset: string): DemoFault => {
    const f = DEMO_FAULTS.find((x) => x.asset === asset);
    if (!f) throw new Error(`demo plan: no fault for ${asset}`);
    return f;
  };
  const stops = (f: DemoFault): boolean =>
    f.downtime_min > 0 && (f.priority === "critical" || f.priority === "high" || p.rng.chance(0.5));

  // 25 accepted breakdowns over the history, one of them reported without signing in, four
  // reported twice (merged).
  const accepted = 25;
  const duplicates = new Set([3, 9, 15, 21]);
  for (let i = 0; i < accepted; i += 1) {
    const dayOffset = -88 + Math.floor((i * 84) / accepted) + p.rng.int(3);
    const at = shiftTime(p, dayOffset);
    const fault = pickWeighted(p, lineFaults, weightLine);
    const anonymous = i === 6 ? DEMO_ANONYMOUS[0] : undefined;
    const reporter = anonymous ? null : p.rng.pick(operatorsOf(areaOf(fault.asset)));
    const stopped = stops(fault);
    report(p, {
      at,
      fault,
      reporter,
      anonymous,
      stopped,
      outcome: { kind: "accepted" },
      duplicate: duplicates.has(i) && reporter !== null,
    });
  }

  // Four rejected.
  DEMO_REJECT_REASONS.forEach((reason, i) => {
    const fault = pickWeighted(p, lineFaults, weightLine);
    report(p, {
      at: shiftTime(p, -75 + i * 19 + p.rng.int(3)),
      fault,
      reporter: p.rng.pick(operatorsOf(areaOf(fault.asset))),
      stopped: false,
      outcome: { kind: "rejected", reason },
    });
  });

  // The last two days: a forklift losing oil being repaired right now (the stop goes on), a dock
  // leveler assigned for later, and five requests the manager has not triaged yet — one of them a
  // stop on the owner's machine a few minutes ago, one sent through `/report`, one rejected last
  // week and reopened after it happened again.
  const now = p.now;
  report(p, {
    at: now - 130 * MIN,
    fault: byAsset("wh_forklift_2"),
    reporter: "op_rosa",
    stopped: true,
    outcome: { kind: "accepted", recent: "in_progress" },
  });
  report(p, {
    at: now - 22 * HOUR,
    fault: byAsset("wh_dock_1"),
    reporter: "op_emily",
    stopped: false,
    outcome: { kind: "accepted", recent: "open" },
  });
  report(p, {
    at: p.localAt(-6, 15, 10),
    fault: byAsset("pl_level"),
    reporter: "op_jose",
    stopped: false,
    outcome: {
      kind: "rejected",
      reason: DEMO_REJECT_REASONS[0] as string,
      reopen: { comment: now - 27 * HOUR, at: now - 26 * HOUR },
    },
  });
  report(p, {
    at: now - 14 * HOUR,
    fault: byAsset("ut_chiller"),
    reporter: null,
    anonymous: DEMO_ANONYMOUS[1],
    stopped: false,
    outcome: { kind: "new" },
  });
  report(p, {
    at: now - 5 * HOUR,
    fault: byAsset("l2_labeler_applicator"),
    reporter: "op_emily",
    stopped: false,
    outcome: { kind: "new" },
  });
  report(p, {
    at: now - 170 * MIN,
    fault: byAsset("l2_metal_detector"),
    reporter: "op_rosa",
    stopped: false,
    outcome: { kind: "new" },
  });
  report(p, {
    at: now - 12 * MIN,
    fault: byAsset("pl_sealer_1"),
    reporter: "op_ana",
    stopped: true,
    outcome: { kind: "new" },
  });

  // Twenty work orders technicians wrote for what they found on their rounds.
  const weightRound = (f: DemoFault) => (areaOf(f.asset) === "plant" ? 3 : 1);
  for (let i = 0; i < 20; i += 1) {
    const dayOffset = -86 + Math.floor((i * 82) / 20) + p.rng.int(3);
    const at = p.localAt(dayOffset, p.between(7, 16), p.rng.int(60));
    const fault = pickWeighted(p, DEMO_FAULTS, weightRound);
    const assignee = technicianFor(p, fault.asset, fault.category);
    const woId = p.next(at, "work_order");
    p.step(
      at,
      create("work_order", woId, at, {
        type: "corrective",
        site_id: p.base.siteId,
        asset_id: p.asset(fault.asset),
        title: fault.wo_title,
        status: "open",
        priority: fault.priority,
        assignee_id: p.person(assignee),
        category_id: p.woCategoryIds.get(fault.category),
      }),
    );
    const start = at + p.between(5, 40) * MIN;
    // A contractor's job waits for the contractor; now and then a part is missing.
    const holdReason: DemoHoldReason | null = fault.action.startsWith("Contractor")
      ? "waiting_vendor"
      : p.rng.chance(0.12)
        ? "waiting_parts"
        : null;
    const holdAt = start + p.between(20, 60) * MIN;
    const resume = holdAt + p.between(18, 46) * HOUR;
    const lang = langOf(assignee);
    work(p, {
      woId,
      fault,
      assignee,
      start,
      hold: holdReason
        ? {
            reason: holdReason,
            at: holdAt,
            resume,
            note: DEMO_PHRASES.hold[
              holdReason === "waiting_vendor" ? "waiting_vendor" : "waiting_parts"
            ][lang],
          }
        : undefined,
      done: (holdReason ? resume : start) + p.between(30, 180) * MIN,
      comments: true,
    });
  }

  // The open end: tasks as the content has them.
  for (const task of DEMO_TASKS) {
    const at = p.localAt(-task.created_days_ago, p.between(8, 15), p.rng.int(60));
    const woId = p.next(at, "work_order");
    p.step(
      at,
      create("work_order", woId, at, {
        type: task.type,
        site_id: p.base.siteId,
        asset_id: p.asset(task.asset),
        title: task.title,
        description: task.description,
        status: "open",
        priority: task.priority,
        due_at: task.due_in_days === null ? undefined : p.endOfDay(task.due_in_days),
        assignee_id: p.person(task.assignee),
        category_id: p.woCategoryIds.get(task.category),
      }),
    );
    if (task.state === "open") continue;
    const start = Math.min(at + p.between(2, 20) * HOUR, now - p.between(1, 3) * HOUR);
    const holdAt = start + p.between(30, 120) * MIN;
    work(p, {
      woId,
      fault: { asset: task.asset, category: task.category, cause: task.cause, action: task.action },
      assignee: task.assignee,
      start: Math.max(start, at + 10 * MIN),
      hold: task.hold
        ? { ...task.hold, at: Math.min(holdAt, now - 30 * MIN), resume: null }
        : undefined,
      done: task.state === "done" ? start + p.between(2, 5) * HOUR : null,
    });
  }

  // Stops that are not breakdowns.
  for (const stop of DEMO_STOPS) {
    const started = p.localAt(-stop.days_ago, stop.hour, p.rng.int(30));
    const id = p.next(started, "downtime");
    const ended = started + stop.minutes * MIN;
    p.step(
      started,
      create("downtime_event", id, started, {
        site_id: p.base.siteId,
        asset_id: p.asset(stop.asset),
        started_at: started,
        reason: stop.reason,
        note: stop.note,
        reported_by: p.person(stop.reporter),
      }),
    );
    p.step(ended, update("downtime_event", id, ended, { ended_at: ended }));
  }
}

// ----- preventive maintenance -----

/** A text answer of a PM checklist item, as the technician would type it. */
function answerText(p: Planner, pm: DemoPm, label: string, due: number, lang: Lang): string {
  switch (pm.key) {
    case "pm_rotor_lube":
      return DEMO_PHRASES.checklist.grease[lang].replace("{g}", String(p.between(10, 16)));
    case "pm_heaters": {
      const zones = Array.from({ length: 8 }, () => String(p.between(178, 184)));
      return `Zones 1–8: ${zones.join(", ")} °C`;
    }
    case "pm_compressor":
      return `${21_400 + Math.round((due - (p.now - 120 * DAY)) / HOUR / 1.5)} h`;
    case "pm_fire_pump":
      return `Suction ${(1.8 + p.rng.next() * 0.6).toFixed(1)} bar, discharge ${(8 + p.rng.next()).toFixed(1)} bar`;
    default:
      return label.toLowerCase().includes("remark")
        ? p.rng.pick(DEMO_PHRASES.checklist.remarks[lang])
        : "OK";
  }
}

/**
 * The schedules and what the generator would have made of them. Returns the bookkeeping update of
 * each schedule (`last_work_order_id`, `next_due_at` as the generator holds them), pushed last.
 */
function preventive(p: Planner): PlannedOp[] {
  const { base, now } = p;
  const bookkeeping: PlannedOp[] = [];
  const manager = p.person("manager");
  DEMO_PM.forEach((pm, index) => {
    const createdAt = p.localAt(-DEMO_SETUP_DAYS + 3, 9, index * 5);
    const scheduleId = p.id(createdAt, `pm_schedule|${pm.key}`);
    p.scheduleIds.set(pm.key, scheduleId);
    const startAt = p.endOfDay(-pm.start_days_ago);
    const checklist = {
      version: 1,
      items: pm.checklist.map((item, i) => ({
        id: `i${i + 1}`,
        label: item.label,
        kind: item.kind,
      })),
    };
    const assetId = p.asset(pm.asset);
    const assigneeKey = pm.assignee;
    const assignee = p.person(assigneeKey);
    const lang = langOf(assigneeKey);
    p.step(
      createdAt,
      create("pm_schedule", scheduleId, createdAt, {
        site_id: base.siteId,
        asset_id: assetId,
        title: pm.title,
        description: pm.description,
        priority: pm.priority,
        assignee_id: assignee,
        interval_count: pm.interval_count,
        interval_unit: pm.interval_unit,
        mode: pm.mode,
        start_at: startAt,
        lead_days: pm.lead_days,
        checklist,
        active: true,
        // Contracts §64: two schedules say how long their work takes (no draw; `estimates.ts`).
        estimate_min: DEMO_ESTIMATES[pm.key],
      }),
    );

    let due = startAt;
    // What the generator holds in `next_due_at`: nothing until it writes one.
    let nextDue: number | null = null;
    let last: string | null = null;
    for (let occurrence = 0; occurrence < 400; occurrence += 1) {
      const window = leadStart(due, pm.lead_days, TZ);
      if (window > now) break;
      // The generator's tick after the window opened (every ten minutes), never before the
      // schedule existed.
      const gen = Math.min(Math.max(window, createdAt + 10 * MIN) + p.between(1, 9) * MIN, now);
      const woId = pmWorkOrderId(scheduleId, due);
      p.step(gen, {
        ...create("work_order", woId, gen, {
          type: "preventive",
          status: "open",
          site_id: base.siteId,
          title: pm.title,
          priority: pm.priority,
          due_at: due,
          source_pm_id: scheduleId,
          asset_id: assetId,
          assignee_id: assignee,
          description: pm.description,
          checklist_snapshot: checklist,
          // the generator copies the schedule's estimate (contracts §64)
          estimate_min: DEMO_ESTIMATES[pm.key],
        }),
        op_id: derivedUlid(due, `pm|${scheduleId}|${due}|create`),
      });
      last = woId;
      if (pm.mode === "fixed") {
        nextDue = occurrenceAfter(
          startAt,
          Math.max(due, gen),
          pm.interval_count,
          pm.interval_unit,
          TZ,
        );
      }

      // Done around the due date during the day shift; the compressor service is late.
      const overdue = pm.key === "pm_compressor" && due > now - 15 * DAY;
      const dueDate = wallOf(due, TZ);
      const day = addToDate(dueDate, -p.rng.int(Math.min(pm.lead_days, 2) + 1), "day");
      let done = instantOf({ ...day, h: p.between(8, 15), mi: p.rng.int(60), s: 0, ms: 0 }, TZ);
      if (done < gen + 2 * HOUR) done = gen + 2 * HOUR + p.rng.int(4 * 60) * MIN;
      const finished = !overdue && done <= now - 30 * MIN;
      if (finished) {
        const start = Math.max(done - p.between(20, 70) * MIN, gen + 30 * MIN);
        p.doneWork.push({ woId, assignee: assigneeKey, start, done, heldMs: 0 });
        const ops: PlannedOp[] = [];
        p.step(
          start,
          update("work_order", woId, start, { status: "in_progress" }),
          append("wo_status_transition", p.next(start, "transition"), start, assignee, {
            work_order_id: woId,
            from_status: "open",
            to_status: "in_progress",
          }),
        );
        const gap = Math.max(1, Math.floor((done - start) / (checklist.items.length + 1)));
        checklist.items.forEach((item, i) => {
          const at = start + gap * (i + 1);
          if (item.kind === "text") {
            ops.push(
              append("checklist_result", p.next(at, "answer"), at, assignee, {
                work_order_id: woId,
                item_id: item.id,
                text: answerText(p, pm, item.label, due, lang),
              }),
            );
            return;
          }
          const pass = i === 0 || !p.rng.chance(0.08);
          ops.push(
            append("checklist_result", p.next(at, "answer"), at, assignee, {
              work_order_id: woId,
              item_id: item.id,
              pass,
            }),
          );
          if (!pass) {
            ops.push(
              append("comment", p.next(at, "comment"), at, assignee, {
                entity: "work_order",
                entity_id: woId,
                body: DEMO_PHRASES.pmFail[lang].replace("{item}", item.label),
              }),
            );
          }
        });
        p.step(start + gap, ...ops);
        p.step(
          done,
          update("work_order", woId, done, {
            status: "done",
            closed_at: done,
            closed_by: assignee,
          }),
          append("wo_status_transition", p.next(done, "transition"), done, assignee, {
            work_order_id: woId,
            from_status: "in_progress",
            to_status: "done",
          }),
        );
        p.finished.push({ woId, asset: pm.asset, category: null, start, done, tech: assignee });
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
        if (pm.mode === "floating") {
          nextDue = floatingNext(done, startAt, due, pm.interval_count, pm.interval_unit, TZ);
        }
      }

      if (pm.mode === "floating") {
        // No next one while this one is open (contracts §24); the generator holds this due date.
        if (!finished) {
          nextDue = occurrence === 0 ? null : due;
          break;
        }
        due = nextDue as number;
      } else {
        due = nextDue as number;
      }
    }
    const patch: Record<string, unknown> = {};
    if (last) patch.last_work_order_id = last;
    if (nextDue !== null) patch.next_due_at = nextDue;
    if (Object.keys(patch).length > 0)
      bookkeeping.push(update("pm_schedule", scheduleId, now, patch));
  });
  return bookkeeping;
}

// ----- component instances (contracts §37) -----

/**
 * The serial-numbered components of the owner's machine: the instances created the day after the
 * plant was set up and installed in their positions that afternoon by the line's technician (one
 * `installed` record each), the spares on the workshop shelf, and one replacement in the last 90
 * days under a corrective work order — the records, the old instance's removal and the new one's
 * installation in the contract's order, a quarter of an hour before the work order is done.
 */
function components(p: Planner): void {
  const { base } = p;
  const tech = p.person(DEMO_REPLACEMENT.assignee);
  let t = p.localAt(-DEMO_SETUP_DAYS + 1, 14);
  for (const c of DEMO_COMPONENTS) {
    t += MIN;
    const id = p.id(t, `component|${c.key}`);
    p.componentIds.set(c.key, id);
    const position = c.position ? p.asset(c.position) : null;
    const ops: PlannedOp[] = [
      create("component_instance", id, t, {
        site_id: base.siteId,
        serial: c.serial,
        name: c.name,
        manufacturer: c.manufacturer,
        model: c.model,
        status: position ? "installed" : "spare",
        position_id: position ?? undefined,
        installed_at: position ? t : undefined,
        note: c.note,
      }),
    ];
    if (position) {
      ops.push(
        append("installation_record", p.id(t, `installation|${c.key}`), t, tech, {
          site_id: base.siteId,
          instance_id: id,
          position_id: position,
          action: "installed",
        }),
      );
    }
    p.step(t, ...ops);
  }

  const r = DEMO_REPLACEMENT;
  const at = p.localAt(-r.days_ago, 9, 20);
  const position = p.asset(r.position);
  const woId = p.id(at, "work_order|replacement");
  p.step(
    at,
    create("work_order", woId, at, {
      type: "corrective",
      site_id: base.siteId,
      asset_id: position,
      title: r.title,
      description: r.description,
      status: "open",
      priority: "high",
      assignee_id: tech,
      category_id: p.woCategoryIds.get(r.category),
    }),
  );
  const start = at + 35 * MIN;
  const done = start + 2 * HOUR + 10 * MIN;
  const swap = done - 15 * MIN;
  const oldId = p.component(r.removed);
  const newId = p.component(r.installed);
  p.step(
    swap,
    append("installation_record", p.id(swap, "installation|replacement|removed"), swap, tech, {
      site_id: base.siteId,
      instance_id: oldId,
      position_id: position,
      action: "removed",
      work_order_id: woId,
      note: r.note,
    }),
    update("component_instance", oldId, swap, {
      status: "removed",
      position_id: null,
      installed_at: null,
    }),
    append("installation_record", p.id(swap, "installation|replacement|installed"), swap, tech, {
      site_id: base.siteId,
      instance_id: newId,
      position_id: position,
      action: "installed",
      work_order_id: woId,
    }),
    update("component_instance", newId, swap, {
      status: "installed",
      position_id: position,
      installed_at: swap,
    }),
  );
  work(p, {
    woId,
    fault: { asset: r.position, category: r.category, cause: r.cause, action: r.action },
    assignee: r.assignee,
    start,
    done,
    key: "replacement",
  });
}
