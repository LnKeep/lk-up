/** Unix time in milliseconds. Every `*_at` column in the schema stores this. */
export type UnixMs = number;

export function now(): UnixMs {
  return Date.now();
}

/** Converts a unix-ms value to ISO 8601 for logs and exports. */
export function toIso(ms: UnixMs): string {
  return new Date(ms).toISOString();
}
