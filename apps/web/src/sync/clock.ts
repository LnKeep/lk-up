// Clock correction from `X-Server-Time` (plan 5.2; phase 1 tails §8). A phone with a wrong wall
// clock would stamp its ops hours off and earn `hlc_drift` rejections; instead the node, the loop
// and `last_contact_at` all read a `CorrectedClock`: local time plus the offset to the server,
// estimated NTP-style from the last eight responses and persisted for offline starts.

import type { ClockSource } from "@lkup/sync";

export const CLOCK_OFFSET_KEY = "lkup.clock_offset_ms";
/** Samples kept; the one with the smallest round trip decides the offset. */
export const CLOCK_SAMPLES = 8;
/** `/sync` says "Device clock is N min off" from this offset on (informational). */
export const CLOCK_OFF_THRESHOLD_MS = 5 * 60 * 1000;

export interface ClockSample {
  /** `serverMs - (sentAt + receivedAt) / 2`. */
  offset: number;
  /** `receivedAt - sentAt`. */
  rtt: number;
}

type OffsetStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface CorrectedClockOptions {
  /** The device's wall clock; default `Date.now`. */
  local?: () => number;
  /** Where the offset is persisted; default `localStorage`, `null` for none. */
  storage?: OffsetStore | null;
}

function defaultStorage(): OffsetStore | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export class CorrectedClock implements ClockSource {
  private readonly local: () => number;
  private readonly storage: OffsetStore | null;
  private readonly recent: ClockSample[] = [];
  private offset = 0;

  constructor(opts: CorrectedClockOptions = {}) {
    this.local = opts.local ?? (() => Date.now());
    this.storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this.offset = this.loadOffset();
  }

  /** Local time plus the offset to the server. */
  now(): number {
    return this.local() + this.offset;
  }

  /** Milliseconds the server is ahead of this device (negative when the device runs fast). */
  get offsetMs(): number {
    return this.offset;
  }

  /** The samples still in the window, oldest first. */
  get samples(): readonly ClockSample[] {
    return this.recent;
  }

  /** True when the device clock is off by more than `thresholdMs` (5 minutes by default). */
  isOff(thresholdMs: number = CLOCK_OFF_THRESHOLD_MS): boolean {
    return Math.abs(this.offset) > thresholdMs;
  }

  /**
   * One response: `serverMs` from `X-Server-Time`, `sentAt` / `receivedAt` from the local clock
   * around the request. Keeps the last `CLOCK_SAMPLES` and takes the offset of the sample with the
   * smallest round trip, which is the one least distorted by the network.
   */
  sample(serverMs: number, sentAt: number, receivedAt: number): void {
    if (!Number.isFinite(serverMs) || !Number.isFinite(sentAt) || !Number.isFinite(receivedAt)) {
      return;
    }
    const rtt = Math.max(0, receivedAt - sentAt);
    this.recent.push({ offset: serverMs - (sentAt + receivedAt) / 2, rtt });
    if (this.recent.length > CLOCK_SAMPLES)
      this.recent.splice(0, this.recent.length - CLOCK_SAMPLES);
    let best = this.recent[0];
    for (const s of this.recent) if (best === undefined || s.rtt < best.rtt) best = s;
    if (best === undefined) return;
    this.offset = Math.round(best.offset);
    this.storeOffset();
  }

  /** Drops the samples and the persisted offset (a new server, a wipe). */
  reset(): void {
    this.recent.length = 0;
    this.offset = 0;
    try {
      this.storage?.removeItem(CLOCK_OFFSET_KEY);
    } catch {
      // storage blocked
    }
  }

  private loadOffset(): number {
    try {
      const stored = Number(this.storage?.getItem(CLOCK_OFFSET_KEY));
      return Number.isFinite(stored) ? stored : 0;
    } catch {
      return 0;
    }
  }

  private storeOffset(): void {
    try {
      this.storage?.setItem(CLOCK_OFFSET_KEY, String(this.offset));
    } catch {
      // storage blocked: the offset still applies for this session
    }
  }
}
