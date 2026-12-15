// Sign-in attempt limiter (plan 5.5): a sliding window per key (the login, the peer address),
// in memory, counting failures. `check` says whether one more attempt is allowed and for how
// long the caller must wait otherwise; `fail` records a failure; `clear` forgets a key after a
// success. The map is pruned on every call, so it never grows past the keys seen in one window.

export interface RateLimitOptions {
  /** Failures allowed per window; the next attempt is refused. */
  attempts?: number;
  windowMs?: number;
}

export const SIGN_IN_ATTEMPTS = 5;
export const SIGN_IN_WINDOW_MS = 5 * 60 * 1000;

export interface RateLimitVerdict {
  allowed: boolean;
  /** Seconds until the oldest failure in the window expires; 0 when allowed. */
  retryAfterS: number;
}

export class RateLimiter {
  readonly attempts: number;
  readonly windowMs: number;
  private readonly failures = new Map<string, number[]>();

  constructor(opts: RateLimitOptions = {}) {
    this.attempts = opts.attempts ?? SIGN_IN_ATTEMPTS;
    this.windowMs = opts.windowMs ?? SIGN_IN_WINDOW_MS;
  }

  private prune(key: string, now: number): number[] {
    const since = now - this.windowMs;
    const kept = (this.failures.get(key) ?? []).filter((t) => t > since);
    if (kept.length === 0) this.failures.delete(key);
    else this.failures.set(key, kept);
    return kept;
  }

  check(key: string, now: number): RateLimitVerdict {
    const recent = this.prune(key, now);
    if (recent.length < this.attempts) return { allowed: true, retryAfterS: 0 };
    const oldest = recent[0] ?? now;
    return {
      allowed: false,
      retryAfterS: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)),
    };
  }

  fail(key: string, now: number): void {
    const recent = this.prune(key, now);
    recent.push(now);
    this.failures.set(key, recent);
  }

  clear(key: string): void {
    this.failures.delete(key);
  }
}
