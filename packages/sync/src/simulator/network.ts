// A lossy network between client nodes and the authority: messages carry a delivery tick and may
// be delayed, dropped, duplicated, reordered (a consequence of random delays) or held back by a
// partition. Everything is driven by a seeded PRNG so a failing run replays from its seed.

import type { Prng } from "../prng.ts";

export interface NetworkConfig {
  /** Delivery delay in ticks, uniform in [min, max]. */
  delay: { min: number; max: number };
  /** Probability that a message is lost. */
  drop: number;
  /** Probability that a message is delivered twice. */
  duplicate: number;
}

export const RELIABLE: NetworkConfig = { delay: { min: 0, max: 0 }, drop: 0, duplicate: 0 };

export interface Message<T> {
  id: number;
  from: string;
  to: string;
  body: T;
  deliverAt: number;
}

export class Network<T> {
  private readonly queue: Message<T>[] = [];
  private readonly partitioned = new Set<string>();
  private nextId = 1;
  private config: NetworkConfig;
  readonly stats = { sent: 0, dropped: 0, duplicated: 0, delivered: 0 };

  constructor(
    private readonly rng: Prng,
    config: NetworkConfig,
  ) {
    this.config = config;
  }

  configure(config: NetworkConfig): void {
    this.config = config;
  }

  /** A partitioned node neither sends nor receives until healed. */
  partition(nodeId: string): void {
    this.partitioned.add(nodeId);
  }

  heal(nodeId?: string): void {
    if (nodeId === undefined) this.partitioned.clear();
    else this.partitioned.delete(nodeId);
  }

  isPartitioned(nodeId: string): boolean {
    return this.partitioned.has(nodeId);
  }

  send(from: string, to: string, body: T, now: number): void {
    this.stats.sent += 1;
    if (this.partitioned.has(from) || this.partitioned.has(to)) {
      this.stats.dropped += 1;
      return;
    }
    if (this.rng.chance(this.config.drop)) {
      this.stats.dropped += 1;
      return;
    }
    const copies = this.rng.chance(this.config.duplicate) ? 2 : 1;
    if (copies === 2) this.stats.duplicated += 1;
    for (let i = 0; i < copies; i++) {
      const { min, max } = this.config.delay;
      const deliverAt = now + min + this.rng.int(max - min + 1);
      this.queue.push({ id: this.nextId++, from, to, body, deliverAt });
    }
  }

  /** Messages due at `now`, in random order among equals (reordering). */
  deliverable(now: number): Message<T>[] {
    const due: Message<T>[] = [];
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const m = this.queue[i];
      if (m && m.deliverAt <= now && !this.partitioned.has(m.to) && !this.partitioned.has(m.from)) {
        due.push(m);
        this.queue.splice(i, 1);
      }
    }
    for (let i = due.length - 1; i > 0; i--) {
      const j = this.rng.int(i + 1);
      const a = due[i];
      const b = due[j];
      if (a && b) {
        due[i] = b;
        due[j] = a;
      }
    }
    this.stats.delivered += due.length;
    return due;
  }

  pending(): number {
    return this.queue.length;
  }

  /** Drops everything still in flight (used when a partition heals to model expired retries). */
  flush(): void {
    this.queue.length = 0;
  }
}
