// ULID: 10 characters of time (48-bit unix milliseconds) followed by 16 characters of randomness
// (80 bits), Crockford base32, 26 characters, lexicographically sortable by time.
// The random source is injectable so simulations can be replayed from a seed.

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_TIME = 2 ** 48 - 1;

export const ULID_LENGTH = 26;

/** Returns a float in [0, 1). `Math.random` by default; seeded PRNGs in tests. */
export type RandomSource = () => number;

export function ulid(timeMs: number, random: RandomSource = Math.random): string {
  if (!Number.isInteger(timeMs) || timeMs < 0 || timeMs > MAX_TIME) {
    throw new RangeError(`ulid: time out of range: ${timeMs}`);
  }
  let time = timeMs;
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = ALPHABET.charAt(time % 32) + head;
    time = Math.floor(time / 32);
  }
  let tail = "";
  for (let i = 0; i < 16; i++) {
    const idx = Math.min(31, Math.max(0, Math.floor(random() * 32)));
    tail += ALPHABET.charAt(idx);
  }
  return head + tail;
}

export function isUlid(value: unknown): value is string {
  return typeof value === "string" && ULID_RE.test(value);
}

/** Decodes the time component (unix ms) of a ULID. */
export function ulidTime(id: string): number {
  if (!isUlid(id)) throw new RangeError(`ulid: malformed: ${id}`);
  let time = 0;
  for (let i = 0; i < 10; i++) {
    time = time * 32 + ALPHABET.indexOf(id.charAt(i));
  }
  return time;
}
