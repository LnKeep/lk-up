// The demo plant seeder (contracts §33; plan 6): `seedDemoPlant(runtime, { now, seed })` commits
// the plan of `plan.ts` as instance-signed ops through the runtime — the commit path of the admin
// endpoints (§18) — so the demo is numbered, synced, journaled and restorable like real data.
//
// Idempotent: an org whose `settings.demo` is `true` is left alone (that marker is the last op, so
// it also means "seeded completely"). A plant that already holds records of its own is refused
// (`demo_not_empty`): the demo is for an empty server. Every op must pass the authority; a refusal
// stops the seeding with the op and the reason (`demo_rejected`). While it runs the runtime holds
// its side effects (no PM runs, no notification rules): the history is not news. A few recent
// notifications are written afterwards on purpose, so the bell has something to show.

import type { EditableState, EntityStore } from "@lkup/sync";
import { FIRST_INVITE_TTL_MS } from "../sync/auth.ts";
import { insertBlobRow } from "../sync/blobs.ts";
import { derivedUlid } from "../sync/pm.ts";
import type { SyncRuntime } from "../sync/runtime.ts";
import { DEMO_SEED, type DemoOp, type DemoPlan, planDemoPlant } from "./plan.ts";

/** Ops per push: the authority commits one op per SQLite transaction either way. */
const BATCH = 200;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Records that make a plant "not empty" for the demo: anything a person could have added besides
 * the first-run org, site and administrator (soft-deleted ones count: their codes and numbers
 * stay taken).
 */
export const DEMO_CONTENT_ENTITIES = [
  "location",
  "asset",
  "category",
  "work_order",
  "request",
  "pm_schedule",
  "downtime_event",
  "document",
  "document_link",
  "component_instance",
  "meter",
  "part",
  "custom_field_def",
  "procedure",
  "failure_code",
] as const;

export type DemoErrorCode = "demo_not_empty" | "demo_no_plant" | "demo_rejected";

export class DemoError extends Error {
  override name = "DemoError";
  readonly code: DemoErrorCode;
  constructor(code: DemoErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface DemoSeedOptions {
  /** The seeding time; default the runtime's clock. History ends here. */
  now?: number;
  /** Default `DEMO_SEED`: the same seed gives the same ops. */
  seed?: number;
  log?: (message: string) => void;
}

/** A one-time invite of a demo person (no passwords: each signs in with the code). */
export interface DemoInvite {
  person_id: string;
  name: string;
  role: string;
  email: string | null;
  code: string;
  expires_at: number;
}

export interface DemoCounts {
  assets: number;
  locations: number;
  categories: number;
  people: number;
  work_orders: number;
  requests: number;
  downtime_events: number;
  pm_schedules: number;
  documents: number;
  notifications: number;
  /** Component instances and their live installation records (contracts §37). */
  components: number;
  installations: number;
  /** Contracts §38: the meters and their live readings. */
  meters: number;
  meter_readings: number;
  /** Contracts §35: the catalog and its movements (receipts and consumption). */
  parts: number;
  movements: number;
  /** Contracts §40: live labour entries and additional costs. */
  labor_entries: number;
  additional_costs: number;
  /** Contracts §41: live custom field definitions and values. */
  custom_fields: number;
  custom_values: number;
  /** Ops the seeder committed. */
  ops: number;
}

export type DemoSeedResult =
  | { status: "seeded"; seed: number; counts: DemoCounts; invites: DemoInvite[]; plan: DemoPlan }
  | { status: "already_seeded" };

function live(state: EditableState): boolean {
  return !state.fields.deleted_at;
}

function str(fields: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
}

function num(fields: Readonly<Record<string, unknown>>, key: string): number | null {
  const v = fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function editable(store: EntityStore, entity: string): EditableState[] {
  const out: EditableState[] = [];
  for (const state of store.scan(entity)) if (state.cls === "editable") out.push(state);
  return out;
}

/** Oldest first: by `created_at`, then by id. */
function oldest(states: EditableState[]): EditableState | undefined {
  return [...states].sort(
    (a, b) =>
      (num(a.fields, "created_at") ?? 0) - (num(b.fields, "created_at") ?? 0) ||
      a.entity_id.localeCompare(b.entity_id),
  )[0];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The live org of the plant (the oldest), or undefined. */
function plantOrg(store: EntityStore): EditableState | undefined {
  return oldest(editable(store, "org").filter(live));
}

/** Whether the demo seeder has filled this plant (the marker of its last op). */
export function isDemoPlant(store: EntityStore): boolean {
  const org = plantOrg(store);
  return org !== undefined && isRecord(org.fields.settings) && org.fields.settings.demo === true;
}

/** The oldest live person with a live admin membership on the site. */
function firstAdmin(store: EntityStore, siteId: string): EditableState | undefined {
  const admins = new Set<string>();
  for (const m of editable(store, "membership")) {
    if (!live(m) || m.fields.site_id !== siteId || m.fields.role !== "admin") continue;
    const person = str(m.fields, "person_id");
    if (person) admins.add(person);
  }
  return oldest(editable(store, "person").filter((p) => live(p) && admins.has(p.entity_id)));
}

/** Pushes the ops in batches; the first refusal stops everything, loudly. */
async function commit(runtime: SyncRuntime, ops: readonly DemoOp[]): Promise<void> {
  for (let i = 0; i < ops.length; i += BATCH) {
    const batch = ops.slice(i, i + BATCH);
    const res = await runtime.instanceOps(batch);
    const refused = res.rejected[0];
    if (refused) {
      const op = batch.find((o) => o.op_id === refused.op_id);
      const what = op ? `${op.entity} ${op.entity_id} (${op.kind})` : `op ${refused.op_id}`;
      throw new DemoError(
        "demo_rejected",
        `the authority refused ${what}: ${refused.reason}; the plant is half seeded — start again from an empty data directory`,
      );
    }
  }
}

/**
 * A handful of recent notifications, as the rules would have written them live (contracts §25):
 * the requests waiting for triage to the manager and the administrator, the open work of the last
 * three days to its assignee, and the last week's decisions to the reporter. Older ones are read.
 */
function recentNotifications(
  store: EntityStore,
  plan: DemoPlan,
  now: number,
  seed: number,
): DemoOp[] {
  const leads = plan.people.filter((p) => p.role === "manager" || p.role === "admin");
  const drafts: Array<{
    at: number;
    person_id: string;
    kind: string;
    entity: "work_order" | "request";
    entity_id: string;
    params: Record<string, string | number | null>;
  }> = [];
  const numberOf = (entity: string, id: string | null): string | null => {
    const state = id ? store.get(entity, id) : undefined;
    return state?.cls === "editable" ? str(state.fields, "number") : null;
  };
  for (const r of editable(store, "request")) {
    if (!live(r)) continue;
    const f = r.fields;
    const params = { number: str(f, "number"), title: str(f, "title") ?? "" };
    const created = num(f, "created_at") ?? now;
    if ((f.status ?? "new") === "new") {
      for (const lead of leads) {
        drafts.push({
          at: created,
          person_id: lead.person_id,
          kind: "request_new",
          entity: "request",
          entity_id: r.entity_id,
          params: { ...params, priority: str(f, "priority") },
        });
      }
      continue;
    }
    const triaged = num(f, "triaged_at");
    const reporter = str(f, "reporter_id");
    if (!reporter || triaged === null || triaged < now - 7 * DAY) continue;
    if (f.status === "accepted") {
      drafts.push({
        at: triaged,
        person_id: reporter,
        kind: "request_accepted",
        entity: "request",
        entity_id: r.entity_id,
        params: { ...params, wo_number: numberOf("work_order", str(f, "work_order_id")) },
      });
    } else if (f.status === "rejected") {
      drafts.push({
        at: triaged,
        person_id: reporter,
        kind: "request_rejected",
        entity: "request",
        entity_id: r.entity_id,
        params: { ...params, reason: str(f, "reject_reason") },
      });
    }
  }
  for (const wo of editable(store, "work_order")) {
    if (!live(wo)) continue;
    const f = wo.fields;
    const status = String(f.status ?? "open");
    const assignee = str(f, "assignee_id");
    const created = num(f, "created_at");
    if (!assignee || created === null || created < now - 3 * DAY) continue;
    if (!["open", "in_progress", "on_hold"].includes(status)) continue;
    const params = { number: str(f, "number"), title: str(f, "title") ?? "" };
    const generated = str(f, "source_pm_id") !== null;
    drafts.push({
      at: created,
      person_id: assignee,
      kind: generated ? "pm_generated" : "wo_assigned",
      entity: "work_order",
      entity_id: wo.entity_id,
      params: generated ? { ...params, due_at: num(f, "due_at") } : params,
    });
  }
  drafts.sort((a, b) => a.at - b.at || a.entity_id.localeCompare(b.entity_id));
  // Ids from the person's key in the content, not their id: the administrator's comes from the
  // first-run seed and differs per server, the ops must not.
  const keyOf = new Map(plan.people.map((p) => [p.person_id, p.key]));
  return drafts.map((d) => {
    const who = keyOf.get(d.person_id) ?? d.person_id;
    const key = `demo|${seed}|notification|${d.kind}|${d.entity_id}|${who}`;
    const read = d.at < now - DAY ? d.at + 2 * HOUR : null;
    return {
      entity: "notification",
      entity_id: derivedUlid(d.at, key),
      kind: "create",
      op_id: derivedUlid(d.at, `${key}|op`),
      payload: {
        person_id: d.person_id,
        kind: d.kind,
        entity: d.entity,
        entity_id: d.entity_id,
        params: d.params,
        read_at: read,
        created_at: d.at,
        updated_at: read ?? d.at,
      },
    };
  });
}

function countOf(store: EntityStore, entity: string): number {
  return editable(store, entity).filter(live).length;
}

/**
 * Fills an empty plant with the demo plant. Resolves `already_seeded` for a demo plant; throws a
 * `DemoError` for a plant with records of its own (`demo_not_empty`), a server without an org or
 * site (`demo_no_plant`) or an op the authority refused (`demo_rejected`).
 */
export async function seedDemoPlant(
  runtime: SyncRuntime,
  opts: DemoSeedOptions = {},
): Promise<DemoSeedResult> {
  const now = opts.now ?? runtime.now();
  const seed = opts.seed ?? DEMO_SEED;
  const log = opts.log ?? (() => {});
  const store = runtime.authority.store;
  if (isDemoPlant(store)) return { status: "already_seeded" };
  const org = plantOrg(store);
  const siteId = runtime.defaultSiteId();
  if (!org || !siteId) {
    throw new DemoError("demo_no_plant", "the server has no organization or site to fill");
  }
  const taken = DEMO_CONTENT_ENTITIES.filter((entity) => editable(store, entity).length > 0);
  if (taken.length > 0) {
    throw new DemoError(
      "demo_not_empty",
      `the plant already has records of its own (${taken.join(", ")}); the demo plant needs an empty server`,
    );
  }
  const admin = firstAdmin(store, siteId);
  const adminName = admin ? (str(admin.fields, "name") ?? "") : "";
  // Contracts §35: the server created the site's storeroom at start; the receipts go there.
  const storeroom = editable(store, "storeroom").find(
    (r) => live(r) && r.fields.site_id === siteId,
  );
  if (!storeroom) {
    throw new DemoError("demo_no_plant", "the site has no storeroom yet (the server creates it)");
  }
  const plan = planDemoPlant(
    {
      orgId: org.entity_id,
      orgSettings: isRecord(org.fields.settings) ? org.fields.settings : null,
      siteId,
      storeroomId: storeroom.entity_id,
      // The first-run seed names its administrator "Admin": that one becomes the demo's.
      admin: admin ? { id: admin.entity_id, name: adminName, rename: adminName === "Admin" } : null,
    },
    { now, seed },
  );
  log(`demo plant: seeding (seed ${seed})`);

  const committed = await runtime.holdSideEffects(async () => {
    // The files first: the server holds both, so the revisions never wait for their bytes.
    for (const blob of plan.blobs) {
      if (!runtime.blobs.has(blob.sha256)) {
        runtime.blobs.writeChunk(blob.sha256, 0, blob.bytes);
        const filed = await runtime.blobs.complete(blob.sha256, blob.bytes.byteLength);
        if (!filed.ok) {
          throw new DemoError("demo_rejected", `could not store ${blob.sha256}: ${filed.error}`);
        }
      }
      insertBlobRow(runtime.db, {
        sha256: blob.sha256,
        size: blob.bytes.byteLength,
        mime: blob.mime,
        created_at: blob.created_at,
        created_by: blob.created_by,
      });
    }
    await commit(runtime, plan.ops);
    const notes = recentNotifications(store, plan, now, seed);
    await commit(runtime, notes);
    await commit(runtime, [plan.marker]);
    return plan.ops.length + notes.length + 1;
  });

  const invites: DemoInvite[] = [];
  for (const person of plan.people) {
    const invite = await runtime.createInvite(person.person_id, FIRST_INVITE_TTL_MS);
    invites.push({
      person_id: person.person_id,
      name: person.name,
      role: person.role,
      email: person.email,
      code: invite.code,
      expires_at: invite.expires_at,
    });
  }
  const counts: DemoCounts = {
    assets: countOf(store, "asset"),
    locations: countOf(store, "location"),
    categories: countOf(store, "category"),
    people: countOf(store, "person"),
    work_orders: countOf(store, "work_order"),
    requests: countOf(store, "request"),
    downtime_events: countOf(store, "downtime_event"),
    pm_schedules: countOf(store, "pm_schedule"),
    documents: countOf(store, "document"),
    notifications: countOf(store, "notification"),
    components: countOf(store, "component_instance"),
    installations: [...store.scan("installation_record")].filter(
      (s) => s.cls === "row" && s.retracted_by === null,
    ).length,
    meters: countOf(store, "meter"),
    meter_readings: [...store.scan("meter_reading")].filter(
      (r) => r.cls === "row" && r.retracted_by === null,
    ).length,
    parts: countOf(store, "part"),
    movements: [...store.scan("inventory_movement")].length,
    labor_entries: [...store.scan("labor_entry")].filter(
      (r) => r.cls === "row" && r.retracted_by === null,
    ).length,
    additional_costs: [...store.scan("additional_cost")].filter(
      (r) => r.cls === "row" && r.retracted_by === null,
    ).length,
    custom_fields: countOf(store, "custom_field_def"),
    custom_values: countOf(store, "custom_field_value"),
    ops: committed,
  };
  return { status: "seeded", seed, counts, invites, plan };
}

/** What the log (and `lkup demo`) prints after a seeding: the counts, then one line per invite. */
export function demoSummary(result: Extract<DemoSeedResult, { status: "seeded" }>): string[] {
  const c = result.counts;
  return [
    `demo plant seeded: ${c.assets} assets, ${c.locations} locations, ${c.people} people, ${c.work_orders} work orders, ${c.requests} requests, ${c.downtime_events} downtime events, ${c.pm_schedules} PM schedules, ${c.documents} documents, ${c.components} components, ${c.meters} meters with ${c.meter_readings} readings, ${c.parts} parts with ${c.movements} stock movements, ${c.labor_entries} labour entries, ${c.additional_costs} other costs, ${c.custom_fields} custom fields with ${c.custom_values} values (${c.ops} ops)`,
    ...result.invites.map(
      (i) => `demo invite: ${i.name} (${i.role}${i.email ? `, ${i.email}` : ""}): ${i.code}`,
    ),
    "demo invites are valid for 30 days: open /sign-in on the server and enter one (Invite code)",
  ];
}

/**
 * `LKUP_DEMO=1` at start (contracts §33): seeds after the first-run seed and logs the invites; a
 * demo plant is left alone, a plant with records of its own is left alone with a warning. A
 * refused op stops the start (the plant would be half seeded).
 */
export async function seedDemoAtStart(
  runtime: SyncRuntime,
  log: (message: string) => void,
  seed?: number,
): Promise<void> {
  try {
    const result = await seedDemoPlant(runtime, { log, seed });
    if (result.status === "already_seeded") {
      log("demo plant: already seeded, nothing to do");
      return;
    }
    for (const line of demoSummary(result)) log(line);
  } catch (err) {
    if (err instanceof DemoError && err.code !== "demo_rejected") {
      log(`warning: LKUP_DEMO is set but the demo plant was not seeded: ${err.message}`);
      return;
    }
    throw err;
  }
}
