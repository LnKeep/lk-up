import { z } from "zod";

/** Crockford base32, 26 chars (ulidx output). */
export const UlidSchema = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "expected a 26-character ULID");

export const UnixMsSchema = z.number().int().nonnegative();

export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, "expected sha256 hex");

export const JsonObjectSchema = z.record(z.string(), z.unknown());

/** One entry of `_clocks`: the HLC of the op that last wrote the column (opaque here) and its id. */
export const FieldClockSchema = z.object({ hlc: z.string().min(1), op_id: UlidSchema }).strict();

/** `_clocks`: column name → `{ hlc, op_id }`, the shape `@lkup/sync` keeps in `EditableState`. */
export const ClocksSchema = z.record(z.string(), FieldClockSchema);

export const ShortText = z.string().trim().min(1).max(200);
export const LongText = z.string().max(20_000);
export const Code = z.string().trim().min(1).max(64);

/** Columns every create payload of an editable entity carries. `_clocks` is derived by the engine. */
export const editableCreateBase = {
  id: UlidSchema,
  created_at: UnixMsSchema,
  updated_at: UnixMsSchema,
  _extra: JsonObjectSchema.nullable().optional(),
};

/** Columns every append payload carries. `retracts` is set only by retract payloads. */
export const appendBase = {
  id: UlidSchema,
  by: UlidSchema,
  at: UnixMsSchema,
  _extra: JsonObjectSchema.nullable().optional(),
};

/** Payload of a `delete` op on an editable entity: soft delete via LWW fields. */
export const DeletePayloadSchema = z.object({ deleted_at: UnixMsSchema }).strict();
export type DeletePayload = z.infer<typeof DeletePayloadSchema>;

/** The same shape with every top-level `.default()` removed (the field keeps its type). */
function withoutDefaults<T extends z.ZodRawShape>(shape: T): T {
  const out: Record<string, z.core.$ZodType> = {};
  for (const [key, field] of Object.entries(shape)) {
    out[key] = field instanceof z.ZodDefault ? field.removeDefault() : field;
  }
  return out as T;
}

/**
 * Builds the update schema from a create schema: business fields become optional,
 * `id` and `created_at` are dropped (immutable), `updated_at` stays required. Defaults are
 * create-only: an update that leaves a field out must parse without it (Zod keeps a default
 * under `.partial()`, which would put `status: "open"` into every parsed work order patch).
 */
export function updateOf<S extends z.ZodObject<z.ZodRawShape>>(create: S) {
  const base = create.omit({ id: true, created_at: true });
  return base.extend(withoutDefaults(base.shape)).partial().extend({ updated_at: UnixMsSchema });
}

/**
 * Builds the append and retract schemas of an append-only entity from its unrefined fields:
 * an append payload must not carry `retracts`; a retract payload must (the id of the row it
 * corrects). Apply refinements to both results (Zod 4 forbids `.omit()` after `.refine()`,
 * hence the base-first shape).
 */
export function appendPair<S extends z.ZodRawShape>(fields: z.ZodObject<S>) {
  return {
    append: fields.extend({ retracts: z.null().optional() }).strict(),
    retract: fields.extend({ retracts: UlidSchema }).strict(),
  };
}
