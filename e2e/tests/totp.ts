// TOTP (RFC 6238: HMAC-SHA1, 6 digits, 30-second steps) for the two-step sign-in specs, from the
// secret the page shows. The server accepts a step once and only above the last one it accepted, and
// within one step of its clock (it follows the drift), so the code of the NEXT step is good at once:
// no test waits 30 seconds. Ask `next()` only right before typing the code — a code made and not
// typed would leave a gap the window does not always cover.

import { createHmac } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Decode(text: string): Buffer {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of text.replace(/[\s=]/g, "").toUpperCase()) {
    const index = ALPHABET.indexOf(ch);
    if (index < 0) throw new Error(`not base32: ${ch}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

export const currentStep = (): number => Math.floor(Date.now() / 30_000);

/** The 6-digit code of one step. */
export function totp(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = (mac[19] ?? 0) & 0x0f;
  const binary =
    (((mac[offset] ?? 0) & 0x7f) << 24) |
    (((mac[offset + 1] ?? 0) & 0xff) << 16) |
    (((mac[offset + 2] ?? 0) & 0xff) << 8) |
    ((mac[offset + 3] ?? 0) & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

/** One authenticator: never repeats a step, so every code it hands out is new to the server. */
export class Authenticator {
  private last = 0;
  constructor(readonly secret: string) {}

  /** The code of the next step not used yet (the current one the first time). */
  next(): string {
    const step = Math.max(currentStep(), this.last + 1);
    this.last = step;
    return totp(this.secret, step);
  }

  /** A well-formed code that is the code of no step around now. */
  wrong(): string {
    const around = new Set(
      [-3, -2, -1, 0, 1, 2, 3].map((d) => totp(this.secret, currentStep() + d)),
    );
    for (let n = 0; n < 1000; n++) {
      const candidate = String(n * 997)
        .padStart(6, "0")
        .slice(-6);
      if (!around.has(candidate)) return candidate;
    }
    throw new Error("no wrong code found");
  }
}

/** The secret as the set-up shows it (groups of four) without the spaces. */
export const secretOf = (shown: string | null): string => (shown ?? "").replace(/\s+/g, "");
