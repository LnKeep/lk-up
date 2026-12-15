// Hybrid logical clock (plan 5.2).
//
// Encoding: `PPPPPPPPPPPPP-CCCC-NNNNNNNNNNNNNNNNNNNNNNNNNN` = 13 decimal digits of physical unix ms,
// 4 hex digits of counter, 26 characters of node id (a ULID). 45 characters, fixed width, so plain
// string comparison orders HLCs the same way `compareHlc` does; SQLite can sort the TEXT column.
//
// Drift guard: a remote HLC more than one hour ahead of the local physical clock is rejected
// (`HlcDriftError`); the caller (authority) turns that into a rejected op.

import { isUlid } from "./ulid.ts";

export const HLC_MAX_DRIFT_MS = 60 * 60 * 1000;
export const HLC_LENGTH = 13 + 1 + 4 + 1 + 26;
const MAX_COUNTER = 0xffff;
const MAX_PHYSICAL = 10 ** 13 - 1;
const HLC_RE = /^(\d{13})-([0-9a-f]{4})-([0-9A-HJKMNP-TV-Z]{26})$/;

export interface ClockSource {
  /** Current physical time in unix milliseconds. */
  now(): number;
}

export const systemClock: ClockSource = { now: () => Date.now() };

export interface HlcParts {
  physical: number;
  counter: number;
  node_id: string;
}

export class HlcDriftError extends Error {
  readonly remote: string;
  readonly localNow: number;
  constructor(remote: string, localNow: number) {
    super(`HLC ${remote} is more than ${HLC_MAX_DRIFT_MS} ms ahead of local time ${localNow}`);
    this.name = "HlcDriftError";
    this.remote = remote;
    this.localNow = localNow;
  }
}

export class HlcParseError extends Error {
  constructor(value: string) {
    super(`malformed HLC: ${value}`);
    this.name = "HlcParseError";
  }
}

export function encodeHlc(parts: HlcParts): string {
  if (!Number.isInteger(parts.physical) || parts.physical < 0 || parts.physical > MAX_PHYSICAL) {
    throw new RangeError(`HLC physical out of range: ${parts.physical}`);
  }
  if (!Number.isInteger(parts.counter) || parts.counter < 0 || parts.counter > MAX_COUNTER) {
    throw new RangeError(`HLC counter out of range: ${parts.counter}`);
  }
  if (!isUlid(parts.node_id)) throw new RangeError(`HLC node_id must be a ULID: ${parts.node_id}`);
  const physical = String(parts.physical).padStart(13, "0");
  const counter = parts.counter.toString(16).padStart(4, "0");
  return `${physical}-${counter}-${parts.node_id}`;
}

export function parseHlc(value: string): HlcParts {
  const m = HLC_RE.exec(value);
  if (!m || m[1] === undefined || m[2] === undefined || m[3] === undefined) {
    throw new HlcParseError(value);
  }
  return { physical: Number(m[1]), counter: Number.parseInt(m[2], 16), node_id: m[3] };
}

export function isHlc(value: unknown): value is string {
  return typeof value === "string" && HLC_RE.test(value);
}

/** Physical component without a full parse (used by the 24 h conflict window and drift checks). */
export function hlcPhysical(value: string): number {
  return parseHlc(value).physical;
}

/** Orders by physical, then counter, then node id. Equals plain string order for valid HLCs. */
export function compareHlc(a: string, b: string): number {
  const pa = parseHlc(a);
  const pb = parseHlc(b);
  if (pa.physical !== pb.physical) return pa.physical < pb.physical ? -1 : 1;
  if (pa.counter !== pb.counter) return pa.counter < pb.counter ? -1 : 1;
  if (pa.node_id === pb.node_id) return 0;
  return pa.node_id < pb.node_id ? -1 : 1;
}

export class HybridClock {
  private last: HlcParts;
  private readonly clock: ClockSource;

  constructor(nodeId: string, clock: ClockSource = systemClock) {
    if (!isUlid(nodeId)) throw new RangeError(`node id must be a ULID: ${nodeId}`);
    this.clock = clock;
    this.last = { physical: 0, counter: 0, node_id: nodeId };
  }

  get nodeId(): string {
    return this.last.node_id;
  }

  /** Last value issued or observed, without advancing. */
  peek(): string {
    return encodeHlc(this.last);
  }

  /** New local timestamp; strictly greater than every earlier send/receive on this clock. */
  send(): string {
    const now = this.clock.now();
    const next =
      now > this.last.physical
        ? { physical: now, counter: 0 }
        : { physical: this.last.physical, counter: this.last.counter + 1 };
    this.last = { ...this.overflow(next), node_id: this.last.node_id };
    return encodeHlc(this.last);
  }

  /**
   * Merges a remote timestamp; the result is greater than both the remote and the last local value.
   * Throws `HlcDriftError` when the remote physical time is more than an hour ahead of our clock.
   */
  receive(remote: string): string {
    const r = parseHlc(remote);
    const now = this.clock.now();
    if (r.physical > now + HLC_MAX_DRIFT_MS) throw new HlcDriftError(remote, now);
    const physical = Math.max(now, this.last.physical, r.physical);
    let counter: number;
    if (physical === this.last.physical && physical === r.physical) {
      counter = Math.max(this.last.counter, r.counter) + 1;
    } else if (physical === this.last.physical) {
      counter = this.last.counter + 1;
    } else if (physical === r.physical) {
      counter = r.counter + 1;
    } else {
      counter = 0;
    }
    this.last = { ...this.overflow({ physical, counter }), node_id: this.last.node_id };
    return encodeHlc(this.last);
  }

  private overflow(v: { physical: number; counter: number }): {
    physical: number;
    counter: number;
  } {
    // 65 536 events in one millisecond: borrow a millisecond instead of failing.
    return v.counter > MAX_COUNTER ? { physical: v.physical + 1, counter: 0 } : v;
  }
}
