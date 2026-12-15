// The body schemas of the REST API v1 (contracts §115.7): per resource a create body, a patch body,
// the work order's status body and the lines of a purchase order — all made from the key lists of
// the resource table (`api-resources.ts`) and the `.shape` of the entity's own payload schemas, so
// a type, an enum or a limit is the engine's and exists once. The writer (`api-write.ts`) parses
// requests with them and the OpenAPI builder (`api-openapi.ts`) turns the very same objects into
// JSON Schema, which is why they live in a file of their own.
//
// `.pick()` / `.omit()` throw on a refined object in Zod 4, `.shape` stays readable: every body is
// `z.object(<the listed keys' schemas>).strict()` — a key outside the list is refused.

import {
  HOLD_REASONS,
  payloadSchema,
  type SyncedEntityName,
  TABLES,
  UlidSchema,
  WO_STATUSES,
  z,
} from "@lkup/schema";
import { type ApiResource, isAppendOnly } from "./api-resources.ts";

type Shape = Record<string, z.ZodType>;

/** The fields the Done sheet writes in the same update as the status (contracts §20, §55). */
export const DONE_FIELDS = [
  "cause",
  "action",
  "problem_code_id",
  "cause_code_id",
  "action_code_id",
  "rca",
] as const;

/** A hold reason a token may give: approvals are not in v1 (`waiting_approval` is left out). */
export const API_HOLD_REASONS = HOLD_REASONS.filter((r) => r !== "waiting_approval");

/** The `.shape` of the entity's payload schema of a kind. */
function shapeOf(entity: string, kind: "create" | "append" | "update"): Shape {
  const schema = payloadSchema(entity as SyncedEntityName, kind) as unknown as
    | { shape?: Shape }
    | undefined;
  if (!schema?.shape) throw new Error(`no ${kind} payload shape for ${entity}`);
  return schema.shape;
}

const acceptsAbsent = (field: z.ZodType): boolean => field.safeParse(undefined).success;

/** The field as the body must give it: an optional one or one with a default loses both. */
function mustBePresent(field: z.ZodType): z.ZodType {
  let f = field;
  while (acceptsAbsent(f)) {
    if (f instanceof z.ZodOptional) f = f.unwrap() as z.ZodType;
    else if (f instanceof z.ZodDefault) f = f.removeDefault() as z.ZodType;
    else break;
  }
  return f;
}

const mayBeAbsent = (field: z.ZodType): z.ZodType =>
  acceptsAbsent(field) ? field : field.optional();

function bodyObject(shape: Shape, fields: readonly string[], required: readonly string[]) {
  const out: Shape = {};
  for (const key of fields) {
    const field = shape[key];
    if (!field) throw new Error(`${key} is no column`);
    out[key] = required.includes(key) ? mustBePresent(field) : mayBeAbsent(field);
  }
  return z.object(out).strict();
}

/** The create shape of an entity: an append for the append-only ones. */
const createShape = (resource: ApiResource, entity = resource.entity): Shape =>
  shapeOf(entity, isAppendOnly(resource) ? "append" : "create");

/** One line of a purchase order (`part_id`*, `storeroom_id`*, `qty`*, `unit_price`, …). */
export function lineBodySchema(resource: ApiResource) {
  const lines = resource.lines;
  if (!lines) throw new Error(`${resource.path} has no lines`);
  return memoized(`line:${resource.path}`, () =>
    bodyObject(shapeOf(lines.entity, "create"), lines.fields, lines.required),
  );
}

const memo = new Map<string, z.ZodObject<Shape, z.core.$strict>>();
function memoized(key: string, make: () => z.ZodObject<Shape, z.core.$strict>) {
  let schema = memo.get(key);
  if (!schema) {
    schema = make();
    memo.set(key, schema);
  }
  return schema;
}

/** The body of `POST /<path>`; undefined for a read-only resource. */
export function createBodySchema(resource: ApiResource) {
  const keys = resource.create;
  if (!keys) return undefined;
  return memoized(`create:${resource.path}`, () => {
    const fields = keys.fields.filter((k) => k !== "lines");
    const shape: Shape = { ...bodyObject(createShape(resource), fields, keys.required).shape };
    if (resource.lines) {
      shape.lines = z.array(lineBodySchema(resource)).min(1).max(resource.lines.max);
    }
    return z.object(shape).strict();
  });
}

/** The body of `PATCH /<path>/:id`: every key optional, `null` clears a nullable one. */
export function patchBodySchema(resource: ApiResource) {
  const keys = resource.patch;
  if (!keys) return undefined;
  return memoized(`patch:${resource.path}`, () =>
    bodyObject(shapeOf(resource.entity, "update"), keys.fields, []),
  );
}

/** The body of `POST /work-orders/:id/status` (the cross-field rules are checked by the writer). */
export function statusBodySchema() {
  return memoized("status", makeStatusBodySchema);
}

function makeStatusBodySchema() {
  const update = shapeOf("work_order", "update");
  const field = (key: string): z.ZodType => {
    const f = update[key];
    if (!f) throw new Error(`work_order.${key} is no column`);
    return f;
  };
  const shape: Shape = {
    to: z.enum(WO_STATUSES),
    hold_reason: z.enum(API_HOLD_REASONS as [string, ...string[]]).optional(),
    hold_reason_def_id: mayBeAbsent(field("hold_reason_def_id")),
  };
  for (const key of DONE_FIELDS) shape[key] = mayBeAbsent(field(key));
  return z.object(shape).strict();
}

/** A body schema and the name it has in `components.schemas` (for the OpenAPI builder). */
export interface NamedBody {
  name: string;
  schema: z.ZodType;
}

/** `<Name>Create`; a purchase order's body is its `PurchaseOrderDraft`. */
export const createBodyName = (resource: ApiResource): string =>
  resource.lines ? `${resource.schemaName}Draft` : `${resource.schemaName}Create`;

/** Every body schema of the API, by its component name, in a fixed order. */
export function bodySchemas(resources: readonly ApiResource[]): NamedBody[] {
  const out: NamedBody[] = [];
  for (const resource of resources) {
    const create = createBodySchema(resource);
    // an order is created as a draft with its lines
    if (create) out.push({ name: createBodyName(resource), schema: create });
    const patch = patchBodySchema(resource);
    if (patch) out.push({ name: `${resource.schemaName}Patch`, schema: patch });
  }
  out.push({ name: "WorkOrderStatusChange", schema: statusBodySchema() });
  return out;
}

// ----- list filters (contracts §123.5) -------------------------------------------------------------

/** A filter takes 1–20 comma-separated values, «any of». */
export const FILTER_VALUES_MAX = 20;
/** A value of a free-text filter column is 1–200 characters. */
export const FILTER_TEXT_MAX = 200;

const filterMemo = new Map<string, z.ZodType>();

/**
 * One value of the filter `column` of a resource: a ULID for a column named `*_id`, one of the
 * column's values for an enum column, else 1–200 characters. The one source of the check — the list
 * parser (`parseListQuery`) applies it to each comma-separated value, the OpenAPI builder turns it
 * into the parameter's items, and the MCP list tools build their arguments from it.
 */
export function filterValueSchema(resource: ApiResource, column: string): z.ZodType {
  const key = `${resource.path}.${column}`;
  const kept = filterMemo.get(key);
  if (kept) return kept;
  const table = TABLES[resource.entity].table as unknown as Record<
    string,
    { enumValues?: readonly string[] } | undefined
  >;
  const col = table[column];
  if (!col) throw new Error(`${resource.path}: ${column} is no column`);
  let schema: z.ZodType;
  if (column.endsWith("_id")) schema = UlidSchema;
  else if (col.enumValues && col.enumValues.length > 0) {
    schema = z.enum(col.enumValues as unknown as [string, ...string[]]);
  } else schema = z.string().min(1).max(FILTER_TEXT_MAX);
  filterMemo.set(key, schema);
  return schema;
}
