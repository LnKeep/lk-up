// Contracts §121.16 test 2 as a property: random secrets, a phone with the true time, a server clock
// that is off, corrected or drifting, and sequences of attempts against a model that knows only the
// rules of §121.3 and §121.6 — a step is accepted at most once, a code is accepted exactly when it is
// the code of a step in `T + d − 1 .. T + d + 1` or `T − 1 .. T + 1` above `last_step` (T is the
// server's step, d the stored drift), the drift stored is `s − T` within ±10, `failures` counts the
// wrong ones of a seven-day window that opens with the first of them (a TOTP success does not reset
// it; a release by a recovery code does), and TOTP is locked exactly when the tenth of them came
// inside the window (until a release).
//
// The phone has the true time. The server's clock is that time plus a skew; the skew starts anywhere
// in ±10 steps (a LAN PC without NTP at set-up), is corrected to zero by a `correct` action (the
// administrator sets the clock, review M1) and keeps drifting by 3 s a day over sign-ins up to 60
// days apart. Besides the model's verdict two properties are checked that do not restate the
// window: after a correction the phone's right code of its own step is accepted whatever the drift
// was, and a drift stored is never beyond ±10.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  base32Encode,
  checkTotp,
  SETUP_WINDOW_STEPS,
  stepOf,
  TOTP_LOCK_AFTER,
  TOTP_STEP_MS,
  type TotpState,
  totpCode,
} from "./second-factor.ts";

type Action =
  | { t: "code"; offset: number }
  | { t: "garbage"; digits: number }
  | { t: "malformed" }
  | { t: "advance"; ms: number }
  | { t: "correct" }
  | { t: "drift"; days: number; dir: 1 | -1 }
  | { t: "release" }
  | { t: "burst"; n: number; seed: number };

const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      t: fc.constant("code" as const),
      offset: fc.integer({ min: -3, max: 4 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant("garbage" as const),
      digits: fc.integer({ min: 0, max: 999_999 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("malformed" as const) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant("advance" as const),
      ms: fc.integer({ min: 0, max: 400_000 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("correct" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("drift" as const),
      days: fc.integer({ min: 1, max: 60 }),
      dir: fc.constantFrom(1 as const, -1 as const),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("release" as const) }) },
  // a run of wrong codes at once (a guesser): long enough to reach the lock
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("burst" as const),
      n: fc.integer({ min: 2, max: 12 }),
      seed: fc.integer({ min: 0, max: 999_999 }),
    }),
  },
);

interface Model {
  accepted: number[];
  lastStep: number;
  drift: number;
  failures: number;
  /** The time the current count's first wrong code came, or null. */
  since: number | null;
  /** Every wrong code of the current count. */
  wrongs: number[];
  locked: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 7 * DAY_MS;

describe("TOTP against a model (contracts §121.16 test 2)", () => {
  it("acceptance <=> in the window and above last_step; a step at most once; a corrected clock re-centres; failures and the lock follow the rules", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 20, maxLength: 20 }),
        fc.integer({ min: 1_000_000_000_000, max: 2_500_000_000_000 }),
        fc.integer({ min: -SETUP_WINDOW_STEPS, max: SETUP_WINDOW_STEPS }),
        fc.array(action, { minLength: 1, maxLength: 60 }),
        (secretBytes, start, skewSteps, planned) => {
          // a burst is n garbage codes in a row
          const actions: Action[] = planned.flatMap((a): Action[] =>
            a.t === "burst"
              ? Array.from({ length: a.n }, (_, i) => ({
                  t: "garbage" as const,
                  digits: (a.seed + i * 7919) % 1_000_000,
                }))
              : [a],
          );
          const secret = base32Encode(secretBytes);
          const codeOf = (step: number): string => totpCode(secret, Math.max(0, step)) ?? "";
          // The phone's time; the server's clock is `phone + skew`.
          let phone = start;
          let skew = skewSteps * TOTP_STEP_MS;
          const serverNow = (): number => phone + skew;
          // The set-up stored `s − T` = minus the skew, as the phone saw it.
          const drift0 = stepOf(phone) - stepOf(serverNow());
          let state: TotpState & { totp_secret: string } = {
            totp_secret: secret,
            last_step: 0,
            drift_steps: drift0,
            failures: 0,
            failures_since: null,
            locked_at: null,
          };
          const model: Model = {
            accepted: [],
            lastStep: 0,
            drift: drift0,
            failures: 0,
            since: null,
            wrongs: [],
            locked: false,
          };
          let justCorrected = false;
          for (const a of actions) {
            if (a.t === "advance") {
              phone += a.ms;
              continue;
            }
            if (a.t === "drift") {
              // Sign-ins up to 60 days apart; the server's clock gains or loses 3 s a day on the phone.
              phone += a.days * DAY_MS;
              skew += a.dir * a.days * 3000;
              justCorrected = false;
              continue;
            }
            if (a.t === "correct") {
              skew = 0;
              justCorrected = true;
              continue;
            }
            if (a.t === "release") {
              // a recovery code: the count, its window and the lock go
              state = { ...state, failures: 0, failures_since: null, locked_at: null };
              model.failures = 0;
              model.since = null;
              model.wrongs = [];
              model.locked = false;
              continue;
            }
            const now = serverNow();
            const t = stepOf(now);
            const phoneStep = stepOf(phone);
            const typed =
              a.t === "code"
                ? codeOf(phoneStep + a.offset)
                : a.t === "garbage"
                  ? String(a.digits).padStart(6, "0")
                  : "12ab";
            const res = checkTotp(state, typed, now);
            if (a.t === "malformed") {
              expect(res.outcome).toBe("invalid");
              continue;
            }
            // the model: which steps would this code be right for?
            const window = new Set([
              t + model.drift - 1,
              t + model.drift,
              t + model.drift + 1,
              t - 1,
              t,
              t + 1,
            ]);
            const hits = [...window].filter(
              (s) => s >= 0 && s > model.lastStep && codeOf(s) === typed,
            );
            if (model.locked) {
              expect(res.outcome).toBe("locked");
              continue;
            }
            // Independent of the window: right after the clock was corrected the phone's own step is
            // accepted, whatever the stored drift was (unless that very step was already used).
            if (justCorrected && a.t === "code" && a.offset === 0 && phoneStep > model.lastStep) {
              expect(res.outcome, "the first right code after a correction").toBe("accepted");
            }
            if (a.t === "code") justCorrected = false;
            if (hits.length > 0) {
              expect(res.outcome).toBe("accepted");
              if (res.outcome !== "accepted") return;
              const s = Math.max(...hits);
              expect(res.step).toBe(s);
              // a step is accepted at most once, in strictly increasing order
              expect(model.accepted.includes(s)).toBe(false);
              model.accepted.push(s);
              model.lastStep = s;
              model.drift = Math.max(-SETUP_WINDOW_STEPS, Math.min(SETUP_WINDOW_STEPS, s - t));
              // a TOTP success does not touch the count (review M3)
              state = { ...state, ...res.next };
              expect(state.failures).toBe(model.failures);
              expect(state.failures_since).toBe(model.since);
              expect(state.last_step).toBe(s);
              expect(state.drift_steps).toBe(model.drift);
              expect(Math.abs(state.drift_steps)).toBeLessThanOrEqual(SETUP_WINDOW_STEPS);
            } else {
              // Independent of the window: a right code of the phone's step within one step of the
              // stored offset is never refused (only a replay is).
              if (a.t === "code" && a.offset === 0 && phoneStep > model.lastStep) {
                expect(
                  Math.abs(phoneStep - t - model.drift),
                  "an offset within one step",
                ).toBeGreaterThan(1);
                expect(Math.abs(phoneStep - t), "not around the server's own step").toBeGreaterThan(
                  1,
                );
              }
              expect(res.outcome).toBe("wrong");
              if (res.outcome !== "wrong") return;
              if (model.since === null || now - model.since > WINDOW_MS) {
                model.failures = 1;
                model.since = now;
                model.wrongs = [now];
              } else {
                model.failures += 1;
                model.wrongs.push(now);
              }
              model.locked = model.failures >= TOTP_LOCK_AFTER;
              state = { ...state, ...res.next };
              expect(state.failures).toBe(model.failures);
              expect(state.failures_since).toBe(model.since);
              expect(state.locked_at !== null).toBe(model.locked);
              expect(res.locked_now).toBe(model.locked);
              if (model.locked) {
                // independent of the bookkeeping: a lock needs ten wrong codes inside seven days
                expect(model.wrongs.length).toBeGreaterThanOrEqual(TOTP_LOCK_AFTER);
                const first = model.wrongs[0] ?? 0;
                const last = model.wrongs[model.wrongs.length - 1] ?? 0;
                expect(last - first).toBeLessThanOrEqual(WINDOW_MS);
              }
            }
          }
          // accepted steps strictly increase
          for (let i = 1; i < model.accepted.length; i++) {
            expect(model.accepted[i] ?? 0).toBeGreaterThan(model.accepted[i - 1] ?? 0);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
