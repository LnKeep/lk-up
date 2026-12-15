import { isValid, monotonicFactory } from "ulidx";

/**
 * ULIDs are the only id type in the schema (plan 5.2): 26 chars, Crockford base32,
 * lexicographically sortable by creation time. Monotonic within a process so that ids minted
 * in the same millisecond still sort in creation order.
 */
const mint = monotonicFactory();

export function ulid(seedTime?: number): string {
  return mint(seedTime);
}

export function isUlid(value: unknown): value is string {
  return typeof value === "string" && value.length === 26 && isValid(value);
}

/** Last 6 characters, shown as `Draft · <tail>` until the authority numbers a row (plan 5.2). */
export function ulidTail(id: string): string {
  return id.slice(-6);
}

/**
 * Actor of the instance's own ops (the first-run seed, the admin endpoints, the PM generator): a
 * valid ULID that is no person's. The server signs these ops with its instance key; the authority
 * binds every node to its actor, so no device can sign as it (contracts §18, §50).
 */
export const SYSTEM_ACTOR_ID = "00000000000000000000000000";
