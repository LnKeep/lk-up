import type { SqliteDriver } from "./driver.ts";

/**
 * Number formats: `WO-{n}` → `WO-1042`, `A-{n:4}` → `A-0042` (zero-padded to 4 digits).
 * Only `{n}` and `{n:<width>}` are interpreted; everything else is literal.
 */
const PLACEHOLDER = /\{n(?::(\d+))?\}/g;

/** Longest number format accepted (contracts §44). */
export const NUMBER_FORMAT_MAX = 32;

/**
 * Whether `format` is a number format a setting may hold (contracts §44): a string of 1–32
 * characters with exactly one placeholder, `{n}` or `{n:<width>}` with a width of 1–9. The
 * settings form and `OrgSettingsSchema` use it; the numbering rules fall back to the default
 * when a stored format fails it, so `formatNumber` never throws inside the authority.
 */
export function numberFormatValid(format: unknown): format is string {
  if (typeof format !== "string") return false;
  if (format.length < 1 || format.length > NUMBER_FORMAT_MAX) return false;
  const matches = format.match(PLACEHOLDER);
  if (matches?.length !== 1) return false;
  const width = /^\{n(?::(\d+))?\}$/.exec(matches[0] as string)?.[1];
  return width === undefined || /^[1-9]$/.test(width);
}

export function formatNumber(format: string, n: number): string {
  if (!Number.isInteger(n) || n < 0)
    throw new RangeError(`counter value must be a non-negative integer, got ${n}`);
  if (!PLACEHOLDER.test(format))
    throw new Error(`number format "${format}" has no {n} placeholder`);
  PLACEHOLDER.lastIndex = 0;
  return format.replace(PLACEHOLDER, (_m, width?: string) =>
    width ? String(n).padStart(Number(width), "0") : String(n),
  );
}

export interface NumberingOptions {
  /** First value handed out when the counter does not exist yet (default 1). */
  start?: number;
}

/**
 * Increments `counters[name]` and returns the new value. Runs inside `driver.transaction`,
 * so within an outer transaction the numbers are dense and released together with the data
 * (plan 5.2: numbering happens on the authority when the create op is applied).
 */
export function nextCounterValue(
  driver: SqliteDriver,
  counterName: string,
  opts: NumberingOptions = {},
): number {
  const start = opts.start ?? 1;
  return driver.transaction(() => {
    const row = driver.get<{ value: number }>("SELECT value FROM counters WHERE name = ?", [
      counterName,
    ]);
    const next = row ? row.value + 1 : start;
    if (row) driver.run("UPDATE counters SET value = ? WHERE name = ?", [next, counterName]);
    else driver.run("INSERT INTO counters (name, value) VALUES (?, ?)", [counterName, next]);
    return next;
  });
}

/** `nextNumber(driver, "work_order", "WO-{n}")` → `"WO-1"`, `"WO-2"`, ... */
export function nextNumber(
  driver: SqliteDriver,
  counterName: string,
  format: string,
  opts: NumberingOptions = {},
): string {
  return formatNumber(format, nextCounterValue(driver, counterName, opts));
}

/** Current counter value without incrementing; undefined when never used. */
export function peekCounter(driver: SqliteDriver, counterName: string): number | undefined {
  return driver.get<{ value: number }>("SELECT value FROM counters WHERE name = ?", [counterName])
    ?.value;
}

/** Counter names used by numbering (phase 1, requests in 2a, parts in 2b). */
export const COUNTERS = {
  work_order: "work_order_number",
  asset: "asset_code",
  request: "request_number",
  part: "part_code",
  /** Contracts §103.2: purchase order numbers, the organization's one counter. */
  purchase_order: "po_number",
} as const;

export const DEFAULT_WO_NUMBER_FORMAT = "WO-{n}";
export const DEFAULT_ASSET_CODE_FORMAT = "A-{n:4}";
/** `REQ-12` (contracts §22). */
export const DEFAULT_REQUEST_NUMBER_FORMAT = "REQ-{n}";
/** `P-0042` (contracts §35): a part code when the create payload brings none. */
export const DEFAULT_PART_CODE_FORMAT = "P-{n:4}";
/** `PO-12` (contracts §103.2): a purchase order's number. */
export const DEFAULT_PO_NUMBER_FORMAT = "PO-{n}";

/** The keys of `org.settings` that hold a number format (contracts §44). */
export type NumberFormatKey =
  | "wo_number_format"
  | "request_number_format"
  | "asset_code_format"
  | "part_code_format"
  | "po_number_format";

/** The default format per settings key: what the authority uses when the key is absent or invalid. */
export const NUMBER_FORMAT_DEFAULTS: Readonly<Record<NumberFormatKey, string>> = {
  wo_number_format: DEFAULT_WO_NUMBER_FORMAT,
  request_number_format: DEFAULT_REQUEST_NUMBER_FORMAT,
  asset_code_format: DEFAULT_ASSET_CODE_FORMAT,
  part_code_format: DEFAULT_PART_CODE_FORMAT,
  po_number_format: DEFAULT_PO_NUMBER_FORMAT,
};

/**
 * The format the org's settings hold under `key` when it passes `numberFormatValid`, else the
 * default (contracts §44). `settings` is `org.settings` as stored: null, a JSON object, or
 * anything an old client managed to save.
 */
export function numberFormatOf(settings: unknown, key: NumberFormatKey): string {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    return NUMBER_FORMAT_DEFAULTS[key];
  }
  const value = (settings as Record<string, unknown>)[key];
  return numberFormatValid(value) ? value : NUMBER_FORMAT_DEFAULTS[key];
}
