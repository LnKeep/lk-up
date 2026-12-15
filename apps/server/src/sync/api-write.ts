// The writes of the REST API v1 (contracts §115.8–115.10): create, patch and the work order's
// status route, with `Idempotency-Key`. A token's write is the person's own write — the same
// payload schemas, the same matrix, the same invariants, numbering and `onAccepted` as from the
// person's phone (`SyncRuntime.tokenOps`; never `instanceOps`).
//
// The order of a request, fixed by the section: the gate (`api-v1.ts`) → a JSON object body →
// the idempotency lookup → the body schema → the writes built, each filled by `fillOpPayload`,
// checked by the engine's own `parsePayload` and by the matrix (`writeCheckFor`) BEFORE anything is
// signed (a refusal there is a plain 400 / 403 / 404 / 409, nothing is signed, nothing is logged,
// a key stays unused) → the key's row → `tokenOps` → the outcome. Everything from the lookup to
// the row's insert is synchronous, so two requests with one key cannot both pass it.

import {
  isUlid,
  type OpKind,
  parsePayload,
  type SyncedEntityName,
  ulid,
  WO_TRANSITIONS,
  type WoStatus,
  type z,
} from "@lkup/schema";
import {
  type ActorCtx,
  type EntityState,
  entityFields,
  fillOpPayload,
  type Op,
  type Payload,
  woStatusWrites,
} from "@lkup/sync";
import type { Context, Hono } from "hono";
import { createBodySchema, DONE_FIELDS, patchBodySchema, statusBodySchema } from "./api-bodies.ts";
import { API_BODY_MAX, API_ERRORS, type ApiEnv, type ApiErrorCode, apiError } from "./api-http.ts";
import {
  type DerivedIds,
  derivedIds,
  IDEMPOTENCY_BODY_MAX,
  type IdempotencyRow,
  IdempotencyStore,
  isIdempotencyKey,
  loadPlan,
  normalizePlan,
  requestHash,
  type StoredPlan,
  storePlan,
} from "./api-idempotency.ts";
import { getRecord } from "./api-read.ts";
import { API_RESOURCES, type ApiResource, isAppendOnly } from "./api-resources.ts";
import type { ApiTokenRow } from "./api-tokens.ts";
import { readBodyCapped } from "./blobs.ts";
import { rawRow } from "./export.ts";
import type { SyncRuntime } from "./runtime.ts";

type Json = Record<string, unknown>;

/** A refusal found while planning: nothing has been signed yet. */
class Refusal extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly detail?: Record<string, unknown>;

  constructor(status: number, code: ApiErrorCode, detail?: Record<string, unknown>) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

interface Issue {
  path: string;
  message: string;
}

const dotted = (path: readonly PropertyKey[]): string => path.map(String).join(".");

/** `400 invalid` from Zod's issues: `detail.issues`, and `detail.field` for a key outside the list. */
function invalidFrom(
  zodIssues: readonly z.core.$ZodIssue[],
  prefix: readonly PropertyKey[] = [],
  extra: Record<string, unknown> = {},
): Refusal {
  const issues: Issue[] = [];
  let field: string | undefined;
  for (const issue of zodIssues) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        const path = dotted([...prefix, ...issue.path, key]);
        field ??= path;
        issues.push({ path, message: `${path} is not writable through API v1` });
      }
    } else {
      issues.push({ path: dotted([...prefix, ...issue.path]), message: issue.message });
    }
  }
  const detail: Record<string, unknown> = { ...extra, issues };
  if (field !== undefined) {
    detail.field = field;
    detail.message = `${field} is not writable through API v1`;
  }
  return new Refusal(400, "invalid", detail);
}

const invalidAt = (path: string, message: string, extra: Record<string, unknown> = {}): Refusal =>
  new Refusal(400, "invalid", { ...extra, issues: [{ path, message }] });

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One write of a request, ready to sign: filled, checked by the schema and by the matrix. */
interface Planned {
  op_id: string;
  entity: string;
  entity_id: string;
  kind: OpKind;
  payload: Payload;
}

/** The writes of a request and the shape of its answer (what a keyed request stores, `StoredPlan`). */
type Plan = StoredPlan;

/** What planning needs to know about the request. */
interface Ctx {
  runtime: SyncRuntime;
  actor: ActorCtx;
  token: ApiTokenRow;
  now: number;
  /** Derived ids when the request has an `Idempotency-Key`, else fresh ULIDs. */
  ids: DerivedIds | null;
}

const opIdOf = (ctx: Ctx, i: number): string => ctx.ids?.op(i) ?? ulid(ctx.now);
const idOf = (ctx: Ctx, i: number): string => ctx.ids?.id(i) ?? ulid(ctx.now);

/** A write as the request builds it, before the fills and the checks. */
interface Draft {
  entity: string;
  kind: OpKind;
  /** Absent on a create or an append: the derived (or a fresh) id of the i-th write. */
  entity_id?: string;
  payload: Payload;
  /** The path of this write's issues in the body (`lines.2`), and the line's index for 403. */
  at?: readonly PropertyKey[];
  line?: number;
}

/**
 * Fills one write by `fillOpPayload`, checks it with the engine's own `parsePayload` (the subject
 * `validatePayload` builds) and with the matrix (`writeCheckFor`) against the current state.
 */
function prepare(ctx: Ctx, i: number, draft: Draft): Planned {
  const { runtime, token } = ctx;
  const op_id = opIdOf(ctx, i);
  const entity_id =
    draft.kind === "update" ? (draft.entity_id as string) : (draft.entity_id ?? idOf(ctx, i));
  const payload = fillOpPayload(draft.kind, draft.payload, token.person_id, ctx.now);
  const planned: Planned = { op_id, entity: draft.entity, entity_id, kind: draft.kind, payload };
  const fields = entityFields(payload);
  const subject = draft.kind === "update" ? fields : { id: entity_id, ...fields };
  const parsed = parsePayload(draft.entity as SyncedEntityName, draft.kind, subject);
  if (!parsed.ok) {
    if (!parsed.issues) throw new Error(parsed.reason);
    throw invalidFrom(
      parsed.issues,
      draft.at ?? [],
      draft.line === undefined ? {} : { index: draft.line },
    );
  }
  const op: Op = {
    op_id,
    hlc: "",
    node_id: token.node_id,
    actor_id: token.person_id,
    entity: draft.entity,
    entity_id,
    kind: draft.kind,
    payload,
    schema_v: 1,
    sig: "",
  };
  const denied = runtime.writeCheckFor(ctx.actor, op);
  if (denied !== null) {
    throw new Refusal(403, "forbidden", {
      reason: denied,
      ...(draft.line === undefined ? {} : { index: draft.line }),
    });
  }
  return planned;
}

/** The state of a record the actor may read (a soft-deleted one too), else undefined. */
function stateOf(ctx: Ctx, entity: string, id: unknown): EntityState | undefined {
  if (typeof id !== "string") return undefined;
  const state = ctx.runtime.authority.store.get(entity, id);
  return state && ctx.runtime.canReadState(ctx.actor, state) ? state : undefined;
}

const isDeleted = (state: EntityState): boolean =>
  state.cls === "editable" && state.fields.deleted_at != null;

/** A live record the actor may read, else `400 invalid` on `path` (a fill that needs it). */
function liveOrInvalid(
  ctx: Ctx,
  entity: string,
  id: unknown,
  path: string,
  extra: Record<string, unknown> = {},
): EntityState {
  const state = stateOf(ctx, entity, id);
  if (!state || isDeleted(state)) {
    throw invalidAt(path, `unknown ${entity.replace("_", " ")}`, extra);
  }
  return state;
}

// ----- the plans ---------------------------------------------------------------------------------

function planCreate(ctx: Ctx, resource: ApiResource, body: Json): Plan {
  const schema = createBodySchema(resource);
  if (!schema) throw new Error(`${resource.path} has no create body`);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalidFrom(parsed.error.issues);
  const data: Json = { ...(parsed.data as Json) };
  const person = ctx.token.person_id;
  const kind: OpKind = isAppendOnly(resource) ? "append" : "create";

  switch (resource.entity) {
    case "work_order":
      data.status = "open";
      break;
    case "request":
      data.status = "new";
      // A request typed in by a program is the token's person's own unless it says otherwise.
      if (data.reporter_id == null && data.reporter_name == null) data.reporter_id = person;
      break;
    case "inventory_movement": {
      const room = liveOrInvalid(ctx, "storeroom", data.storeroom_id, "storeroom_id");
      data.site_id ??= room.cls === "editable" ? room.fields.site_id : undefined;
      break;
    }
    case "meter_reading": {
      const meter = liveOrInvalid(ctx, "meter", data.meter_id, "meter_id");
      data.site_id ??= meter.cls === "editable" ? meter.fields.site_id : undefined;
      data.read_at ??= ctx.now;
      break;
    }
    default:
      break;
  }

  if (resource.lines) {
    const lines = data.lines as Json[];
    delete data.lines;
    data.status = "draft";
    const seen = new Map<string, number>();
    lines.forEach((line, index) => {
      const pair = `${line.part_id}|${line.storeroom_id}`;
      const first = seen.get(pair);
      if (first !== undefined) {
        throw invalidAt(`lines.${index}`, `the part and storeroom are already on line ${first}`, {
          index,
        });
      }
      seen.set(pair, index);
    });
    // A draft is whole or absent (review of §115, finding 6): the authority refuses a line one by
    // one, after the order and the lines before it were taken, so each line's part and storeroom
    // are checked here the way the movement fill checks them — live, readable, and on the order's
    // site (a part may be org-wide) — before anything is signed.
    lines.forEach((line, index) => {
      const at = { index };
      const part = liveOrInvalid(ctx, "part", line.part_id, `lines.${index}.part_id`, at);
      const room = liveOrInvalid(
        ctx,
        "storeroom",
        line.storeroom_id,
        `lines.${index}.storeroom_id`,
        at,
      );
      const partSite = part.cls === "editable" ? (part.fields.site_id ?? null) : null;
      if (partSite !== null && partSite !== data.site_id) {
        throw invalidAt(`lines.${index}.part_id`, "the part belongs to another site", at);
      }
      if (room.cls === "editable" && room.fields.site_id !== data.site_id) {
        throw invalidAt(`lines.${index}.storeroom_id`, "the storeroom belongs to another site", at);
      }
    });
    const order = prepare(ctx, 0, { entity: resource.entity, kind, payload: data });
    const writes = [order];
    lines.forEach((line, index) => {
      writes.push(
        prepare(ctx, index + 1, {
          entity: resource.lines?.entity ?? "",
          kind: "create",
          payload: {
            ...line,
            site_id: data.site_id,
            [resource.lines?.parent ?? ""]: order.entity_id,
          },
          at: ["lines", index],
          line: index,
        }),
      );
    });
    return { writes, id: order.entity_id, status: 201 };
  }

  const write = prepare(ctx, 0, { entity: resource.entity, kind, payload: data });
  return { writes: [write], id: write.entity_id, status: 201 };
}

function planPatch(ctx: Ctx, resource: ApiResource, id: string, body: Json): Plan {
  const schema = patchBodySchema(resource);
  if (!schema) throw new Error(`${resource.path} has no patch body`);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalidFrom(parsed.error.issues);
  const data = parsed.data as Json;
  const state = stateOf(ctx, resource.entity, id);
  if (!state) throw new Refusal(404, "not_found");
  if (state.cls !== "editable") throw new Refusal(404, "not_found");
  if (isDeleted(state)) throw new Refusal(409, "record_deleted");
  // Only what differs from the record is written (JSON-equal values are dropped; an absent value
  // and `null` are the same).
  for (const key of Object.keys(data)) {
    if (
      JSON.stringify(sortedJson(state.fields[key] ?? null)) ===
      JSON.stringify(sortedJson(data[key] ?? null))
    ) {
      delete data[key];
    }
  }
  if (Object.keys(data).length === 0) return { writes: [], id, status: 200 };
  const write = prepare(ctx, 0, {
    entity: resource.entity,
    kind: "update",
    entity_id: id,
    payload: data,
  });
  return { writes: [write], id, status: 200 };
}

/** A JSON value with its object keys sorted, so equal values stringify equally. */
function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortedJson(value[k])]),
    );
  }
  return value;
}

function planStatus(ctx: Ctx, resource: ApiResource, id: string, body: Json): Plan {
  const parsed = statusBodySchema().safeParse(body);
  if (!parsed.success) throw invalidFrom(parsed.error.issues);
  const b = parsed.data as Json & {
    to: WoStatus;
    hold_reason?: string;
    hold_reason_def_id?: string | null;
  };
  // The rules that tie the fields together (checked before the record is looked at).
  const issues: Issue[] = [];
  if (b.to === "on_hold") {
    if (!b.hold_reason) {
      issues.push({ path: "hold_reason", message: "hold_reason is required when to is on_hold" });
    }
    if (b.hold_reason_def_id != null && b.hold_reason !== "other") {
      issues.push({
        path: "hold_reason_def_id",
        message: "hold_reason_def_id is only allowed with hold_reason other",
      });
    }
  } else {
    for (const key of ["hold_reason", "hold_reason_def_id"] as const) {
      if (key in b)
        issues.push({ path: key, message: `${key} is only allowed when to is on_hold` });
    }
  }
  if (b.to !== "done") {
    for (const key of DONE_FIELDS) {
      if (key in b) issues.push({ path: key, message: `${key} is only allowed when to is done` });
    }
  }
  if (issues.length > 0) throw new Refusal(400, "invalid", { issues });

  const state = stateOf(ctx, resource.entity, id);
  if (state?.cls !== "editable") throw new Refusal(404, "not_found");
  if (isDeleted(state)) throw new Refusal(409, "record_deleted");
  const from = (state.fields.status ?? "open") as WoStatus;
  if (!WO_TRANSITIONS[from]?.includes(b.to)) {
    throw new Refusal(409, "transition_not_allowed", { from, to: b.to });
  }
  const extra: Payload = {};
  for (const key of DONE_FIELDS) if (key in b) extra[key] = b[key];
  const drafts = woStatusWrites({
    workOrderId: id,
    from,
    to: b.to,
    extra,
    reason: b.hold_reason ?? null,
    reasonDefId: b.hold_reason_def_id ?? null,
    clearReasonDef: from === "on_hold" && state.fields.hold_reason_def_id != null,
    personId: ctx.token.person_id,
    now: ctx.now,
  });
  const writes = drafts.map((w, i) =>
    prepare(ctx, i, {
      entity: w.entity,
      kind: w.kind,
      ...(w.entity_id === undefined ? {} : { entity_id: w.entity_id }),
      payload: w.payload,
    }),
  );
  return { writes, id, status: 200 };
}

// ----- the outcome ---------------------------------------------------------------------------------

interface Outcome {
  /** The first refusal's reason, in the order of the writes; null when every write was accepted. */
  refused: string | null;
  /** Every write of the request the authority accepted, in the order of the writes. */
  applied: Array<{ entity: string; id: string }>;
}

/**
 * Signs and pushes ALL the writes of the request in ONE `tokenOps` call, so one `Authority.push`.
 * The authority runs one push at a time and judges the ops of a push in order, each against the
 * state the accepted ones before it left; a refused op does not stop the ones after it. So the
 * two writes of a status move stay adjacent whatever else the token is doing (the §60.2 pairing
 * of a transition with its status change), and a refusal in the middle of a draft leaves the
 * other records as they were judged: `applied` is every accepted write, not only those before the
 * first refusal. An op the authority knows under another content — the re-run of a keyed request,
 * signed again with a new clock — answers `op_id_reused`: its outcome is the receipt of the original.
 */
async function execute(
  runtime: SyncRuntime,
  nodeId: string,
  writes: readonly Planned[],
): Promise<Outcome> {
  const res = await runtime.tokenOps(
    nodeId,
    writes.map((w) => ({
      op_id: w.op_id,
      entity: w.entity,
      entity_id: w.entity_id,
      kind: w.kind,
      payload: w.payload,
    })),
  );
  const applied: Outcome["applied"] = [];
  let refused: string | null = null;
  for (const w of writes) {
    let reason: string | null = null;
    if (!res.accepted.includes(w.op_id)) {
      reason = res.rejected.find((r) => r.op_id === w.op_id)?.reason ?? "rejected";
      if (reason === "op_id_reused") {
        const result = runtime.authority.receiptOf(w.op_id)?.result;
        if (result) reason = result.status === "accepted" ? null : (result.reason ?? "rejected");
      }
    }
    if (reason === null) applied.push({ entity: w.entity, id: w.entity_id });
    else refused ??= reason;
  }
  return { refused, applied };
}

// ----- the routes ---------------------------------------------------------------------------------

type Verb = "create" | "patch" | "status";

/** The body: `application/json`, at most 256 KB, a JSON object. */
async function readJsonObject(c: Context<ApiEnv>): Promise<Json | Response> {
  const type = (c.req.header("content-type") ?? "").trim();
  if (!/^application\/json\s*(;|$)/i.test(type)) return apiError(c, 415, "unsupported_media_type");
  const bytes = await readBodyCapped(c.req.raw.body, API_BODY_MAX);
  if (bytes === null) return apiError(c, 413, "too_large");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return apiError(c, 400, "invalid", { message: "The body is not valid JSON." });
  }
  if (!isRecord(value)) {
    return apiError(c, 400, "invalid", { message: "The body must be a JSON object." });
  }
  return value;
}

/** What the stored row of a refusal holds: its body, at most 4 KB (`applied` goes first). */
function storedBody(error: ApiErrorCode, detail?: Record<string, unknown>): string {
  const message = API_ERRORS[error];
  const full = JSON.stringify(detail ? { error, message, detail } : { error, message });
  if (Buffer.byteLength(full, "utf8") <= IDEMPOTENCY_BODY_MAX || !detail) return full;
  const { applied: _applied, ...rest } = detail;
  const short = JSON.stringify({ error, message, detail: { ...rest, applied_truncated: true } });
  return Buffer.byteLength(short, "utf8") <= IDEMPOTENCY_BODY_MAX
    ? short
    : JSON.stringify({ error, message });
}

/**
 * Mounts the write routes of every resource on the `/api/v1` router (before its catch-all):
 * `POST /<path>`, `PATCH /<path>/:id`, `POST /<path>/:id/status`.
 */
export function registerApiWrites(v1: Hono<ApiEnv>, runtime: SyncRuntime): void {
  const keys = new IdempotencyStore(() => runtime.db);

  /** A stored outcome again: a 2xx with the record as it is now, another status with its body. */
  const replay = (c: Context<ApiEnv>, resource: ApiResource, row: IdempotencyRow): Response => {
    c.header("Idempotent-Replayed", "true");
    const status = row.status_code ?? 200;
    if (status >= 200 && status < 300) {
      const record = row.entity_id
        ? getRecord(runtime, c.get("api").actor, resource, row.entity_id)
        : null;
      if (!record) return apiError(c, 404, "not_found");
      if (status === 201) c.header("Location", `/api/v1/${resource.path}/${row.entity_id}`);
      return c.json({ data: record }, status as 200);
    }
    const body: unknown = row.body
      ? JSON.parse(row.body)
      : { error: "rejected", message: API_ERRORS.rejected };
    return c.json(body as Record<string, unknown>, status as 409);
  };

  const handle = async (
    c: Context<ApiEnv>,
    resource: ApiResource,
    verb: Verb,
  ): Promise<Response> => {
    const { token, actor } = c.get("api");
    const id = verb === "create" ? null : (c.req.param("id") ?? "");
    if (id !== null && !isUlid(id)) return apiError(c, 404, "not_found");

    const body = await readJsonObject(c);
    if (body instanceof Response) return body;
    const header = c.req.header("idempotency-key");
    if (header !== undefined && !isIdempotencyKey(header)) {
      return apiError(c, 400, "invalid", {
        header: "Idempotency-Key",
        message: "The Idempotency-Key must be 1 to 200 visible ASCII characters.",
      });
    }
    const key = header ?? null;

    // ----- from here to the key's row nothing is awaited -----
    const now = runtime.now();
    keys.prune(now);
    let row: IdempotencyRow | undefined;
    let hash = "";
    let stored: StoredPlan | null = null;
    if (key !== null) {
      hash = requestHash(c.req.method, c.req.path.replace(/\/+$/, ""), body);
      row = keys.lookup(token.node_id, key, now);
      if (row) {
        if (row.request_hash !== hash) return apiError(c, 422, "idempotency_key_reused");
        if (row.status_code !== null) return replay(c, resource, row);
        if (keys.isRunning(token.node_id, key)) return apiError(c, 409, "idempotency_in_progress");
        // A run that never fixed its outcome (a crash): it runs again with the writes it planned,
        // stored with the row — nothing is planned again, so nothing the world did since can make
        // it write something else. A row without a plan cannot be run safely: it waits for its
        // 24 hours like a running one.
        stored = loadPlan(row.plan);
        if (!stored) return apiError(c, 409, "idempotency_in_progress");
      }
    }

    let plan: Plan;
    if (stored) {
      plan = stored;
    } else {
      const ctx: Ctx = {
        runtime,
        actor,
        token,
        now,
        // the row is created at `now`: its creation time is the T of the derived ids
        ids: key === null ? null : derivedIds(token.node_id, key, now),
      };
      try {
        plan =
          verb === "create"
            ? planCreate(ctx, resource, body)
            : verb === "patch"
              ? planPatch(ctx, resource, id as string, body)
              : planStatus(ctx, resource, id as string, body);
      } catch (e) {
        if (e instanceof Refusal) return apiError(c, e.status, e.code, e.detail);
        throw e;
      }
      // What a keyed request pushes is what its row will hold (JSON drops `undefined`).
      if (key !== null && plan.writes.length > 0) plan = normalizePlan(plan);
    }

    const read = (): Json => {
      const record = getRecord(runtime, actor, resource, plan.id);
      if (record) return record;
      // just written by this very person: what they wrote is theirs to see
      const state = runtime.authority.store.get(resource.entity, plan.id);
      return state ? rawRow(state) : { id: plan.id };
    };
    // nothing differs from the record: no op, and no key taken
    if (plan.writes.length === 0) return c.json({ data: read() }, plan.status);

    if (key !== null) {
      if (!row && !keys.insert(token.node_id, key, hash, now, storePlan(plan))) {
        return apiError(c, 409, "idempotency_in_progress");
      }
      keys.start(token.node_id, key);
    }
    try {
      const outcome = await execute(runtime, token.node_id, plan.writes);
      if (outcome.refused === null) {
        const data = read();
        if (key !== null) {
          keys.finish(token.node_id, key, {
            status: plan.status,
            entity: resource.entity,
            entityId: plan.id,
          });
        }
        if (plan.status === 201) c.header("Location", `/api/v1/${resource.path}/${plan.id}`);
        return c.json({ data }, plan.status);
      }
      const notFound = outcome.refused === "not_found";
      const error: ApiErrorCode = notFound ? "not_found" : "rejected";
      const detail = notFound ? undefined : { reason: outcome.refused, applied: outcome.applied };
      if (key !== null) {
        keys.finish(token.node_id, key, {
          status: notFound ? 404 : 409,
          body: storedBody(error, detail),
        });
      }
      return apiError(c, notFound ? 404 : 409, error, detail);
    } finally {
      if (key !== null) keys.stop(token.node_id, key);
    }
  };

  for (const resource of API_RESOURCES) {
    if (resource.verbs.includes("create")) {
      v1.post(`/${resource.path}`, (c) => handle(c, resource, "create"));
    }
    if (resource.verbs.includes("patch")) {
      v1.patch(`/${resource.path}/:id`, (c) => handle(c, resource, "patch"));
    }
    if (resource.verbs.includes("status")) {
      v1.post(`/${resource.path}/:id/status`, (c) => handle(c, resource, "status"));
    }
  }
}
