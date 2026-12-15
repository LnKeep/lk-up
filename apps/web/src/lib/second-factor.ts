// Small helpers of the two-step sign-in pages (contracts §121.12).

import type { SyncError } from "../sync/transport.ts";

/** The warning about a clock that is off shows from this many seconds of difference (§121.3). */
export const CLOCK_WARNING_S = 60;

/** The secret in groups of four, easier to read and type: `JBSW Y3DP EHPK 3PXP …`. */
export function groupSecret(secret: string): string {
  return secret
    .replace(/\s+/g, "")
    .replace(/(.{4})/g, "$1 ")
    .trim();
}

/** The text of `lkup-recovery-codes.txt`: a line of what they are, then one code per line. */
export function recoveryCodesText(codes: readonly string[], header: string): string {
  return `${header}\n\n${codes.join("\n")}\n`;
}

/** The attempts a half session has left, from the server's `403` body, or null. */
export function attemptsLeft(body: Record<string, unknown> | null): number | null {
  const n = body?.attempts_left;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/** Minutes to wait from a `429 too_many_attempts` body, at least one. */
export function retryMinutes(e: SyncError): number {
  const s = Number(e.body?.retry_after_s);
  return Number.isFinite(s) && s > 0 ? Math.max(1, Math.ceil(s / 60)) : 5;
}
