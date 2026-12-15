// Contracts §90, the acceptance rule as a property: whatever happens on a station — PIN sign-ins
// of members and of a stranger to the site, sign-outs, touches, time passing (minutes to past the
// 12-hour end) — an op its key signs for a person is accepted exactly when the oracle says that
// person's station session is live at that moment. The oracle knows only the contract: one person
// at a time, 12 hours from the sign-in, the idle time after the last touch (a touch = the sign-in,
// `POST /api/station/touch` or a push that carried ops, at most one per 15 s).

import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  api,
  MIN,
  pinSignIn,
  push,
  reportAs,
  stationServers,
  stationWorld,
} from "./station-testkit.ts";
import { STATION_SESSION_MAX_MS, STATION_TOUCH_MS } from "./stations.ts";

afterEach(async () => {
  for (const s of stationServers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

type Who = "ann" | "bob" | "eve";
type Step =
  | { t: "signIn"; who: Who }
  | { t: "signOut" }
  | { t: "advance"; ms: number }
  | { t: "touch" }
  | { t: "push"; who: Who };

const who = fc.constantFrom<Who>("ann", "bob", "eve");
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ t: fc.constant("signIn" as const), who }),
  fc.record({ t: fc.constant("signOut" as const) }),
  fc.record({
    t: fc.constant("advance" as const),
    ms: fc.constantFrom(10_000, MIN, 6 * MIN, 9 * MIN, 11 * MIN, 13 * 60 * MIN),
  }),
  fc.record({ t: fc.constant("touch" as const) }),
  fc.record({ t: fc.constant("push" as const), who }),
);

const PINS: Record<Who, string> = { ann: "1234", bob: "5678", eve: "1111" };
const IDLE_MS = 10 * MIN;

describe("station acceptance oracle (contracts §90)", () => {
  it("an op is accepted iff the person's station session is live", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 12 }), async (tail) => {
        // most runs start signed in, so time and touches have a session to act on
        const steps: Step[] = [{ t: "signIn", who: "ann" }, ...tail];
        const w = await stationWorld();
        const ids: Record<Who, string> = { ann: w.ann, bob: w.bob, eve: w.eve };
        let token: string | null = null;
        let cur: { who: Who; at: number; seen: number } | null = null;
        const live = (now: number) =>
          cur !== null && now < cur.at + STATION_SESSION_MAX_MS && cur.seen > now - IDLE_MS;
        const touch = (now: number) => {
          if (cur && live(now) && now - cur.seen >= STATION_TOUCH_MS) cur.seen = now;
        };
        try {
          for (const st of steps) {
            const now = w.s.clock.now();
            switch (st.t) {
              case "advance":
                w.s.clock.advance(st.ms);
                break;
              case "signIn": {
                const res = await pinSignIn(w, ids[st.who], PINS[st.who]);
                // Eve belongs to the other site: never a session here
                if (st.who === "eve") {
                  expect([403, 429]).toContain(res.status);
                } else {
                  expect(res.status).toBe(200);
                  token = res.body.token as string;
                  cur = { who: st.who, at: now, seen: now };
                }
                break;
              }
              case "signOut": {
                if (token === null) break;
                const res = await api(w.s, "POST", "/api/station/sign-out", {}, token);
                expect(res.status).toBe(live(now) ? 204 : 401);
                if (live(now)) cur = null;
                break;
              }
              case "touch": {
                if (token === null) break;
                const res = await api(w.s, "POST", "/api/station/touch", {}, token);
                expect(res.status).toBe(live(now) ? 204 : 401);
                touch(now);
                break;
              }
              case "push": {
                if (token === null) break;
                const op = await reportAs(w, ids[st.who]);
                const res = await push(w, token, [op]);
                const expected = live(now) && cur?.who === st.who;
                if (!live(now)) expect(res.status).toBe(401);
                else expect(res.body.accepted.includes(op.op_id)).toBe(expected);
                touch(now);
                break;
              }
            }
            // and the authority's own answer agrees for every person at every step
            const at = w.s.clock.now();
            for (const p of ["ann", "bob", "eve"] as const) {
              const answer = w.s.runtime.stations.actorFor(w.tab.node.node_id, ids[p]);
              const ok = live(at) && cur?.who === p;
              expect(typeof answer === "object", `${p} at step ${st.t}`).toBe(ok);
            }
          }
        } finally {
          const s = stationServers.pop();
          await s?.runtime.pm.settled();
          s?.destroy();
        }
      }),
      { numRuns: 30 },
    );
  }, 120_000);
});
