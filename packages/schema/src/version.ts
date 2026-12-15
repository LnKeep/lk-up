/**
 * Schema version carried in every op (`ops.schema_v`) and returned by `GET /api/health` as
 * `schema_v`. Bump when a migration changes what a client must understand; additive changes
 * inside a MAJOR go through `_extra` (plan 5.2, "schema evolution").
 */
export const SCHEMA_VERSION = 1;
