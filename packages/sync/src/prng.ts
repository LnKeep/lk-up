// Seeded PRNG (mulberry32) so simulations and ULIDs replay from a seed. Not cryptographic.

import type { RandomSource } from "./ulid.ts";

export interface Prng {
  /** Float in [0, 1). */
  next: RandomSource;
  /** Integer in [0, n). */
  int(n: number): number;
  /** True with probability p. */
  chance(p: number): boolean;
  pick<T>(items: readonly T[]): T;
}

export function mulberry32(seed: number): Prng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number): number => Math.floor(next() * n);
  return {
    next,
    int,
    chance: (p) => next() < p,
    pick: (items) => {
      if (items.length === 0) throw new RangeError("pick from empty list");
      const item = items[int(items.length)];
      if (item === undefined) throw new RangeError("pick out of range");
      return item;
    },
  };
}
