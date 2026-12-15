// ULID (https://github.com/ulid/spec): 48-bit millisecond timestamp + 80 random bits, Crockford base32.
// Track D's @lkup/schema may bring a shared implementation; this local copy keeps the server free of
// an extra dependency until then.

const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MAX_TIME = 2 ** 48 - 1;

export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function ulid(now: number = Date.now()): string {
  if (!Number.isInteger(now) || now < 0 || now > MAX_TIME) {
    throw new RangeError(`ulid: timestamp out of range: ${now}`);
  }
  let time = now;
  let timePart = "";
  for (let i = 0; i < 10; i++) {
    timePart = ENCODING.charAt(time % 32) + timePart;
    time = Math.floor(time / 32);
  }
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let acc = 0n;
  for (const byte of bytes) {
    acc = (acc << 8n) | BigInt(byte);
  }
  let randomPart = "";
  for (let i = 0; i < 16; i++) {
    randomPart = ENCODING.charAt(Number(acc & 31n)) + randomPart;
    acc >>= 5n;
  }
  return timePart + randomPart;
}

export function isUlid(value: string): boolean {
  return ULID_PATTERN.test(value);
}
