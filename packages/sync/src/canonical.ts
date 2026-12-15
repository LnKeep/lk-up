// Canonical JSON: object keys sorted lexicographically at every level, `undefined` members dropped,
// arrays kept in order, no whitespace. Both the content hash and every signature are computed over
// this form, so two nodes serialising the same op in different key orders agree.

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((k) => record[k] !== undefined)
        .sort();
      const members = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
      return `{${members.join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported value of type ${typeof value}`);
  }
}

/** Keys that would reach the prototype when written as plain properties; never accepted in payloads. */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export function isSafeKey(key: string): boolean {
  return !FORBIDDEN_KEYS.has(key);
}

/** Depth-first check that no object in the value uses a forbidden key. */
export function hasOnlySafeKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(hasOnlySafeKeys);
  if (value !== null && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).every(
      (k) => isSafeKey(k) && hasOnlySafeKeys((value as Record<string, unknown>)[k]),
    );
  }
  return true;
}
