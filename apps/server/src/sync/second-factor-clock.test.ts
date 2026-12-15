// Contracts §121.3 after the review of pass 1 (M1): the server's clock is corrected after a factor
// was set up while it was wrong — exactly what the set-up's own warning asks an administrator to
// do — and the person's right codes still work.

import { afterEach, describe, expect, it } from "vitest";
import { stepOf, totpCode } from "./second-factor.ts";
import {
  call,
  factorToken,
  newDevice,
  own,
  releaseServers,
  sessionFor,
  sfWorld,
  signIn,
} from "./second-factor-testkit.ts";

afterEach(releaseServers);

describe("correcting the server's clock (contracts §121.3, review M1)", () => {
  it("a factor set up while the server ran 5 min fast works at the next sign-in once the clock is fixed; TOTP is not locked", async () => {
    const w = await sfWorld();
    let offsetMs = 300_000; // server − phone
    const phoneCode = (secret: string) =>
      totpCode(secret, stepOf(w.s.clock.now() - offsetMs)) ?? "";

    // Set-up from Sign-in security while the server is 5 minutes fast.
    const tok = await sessionFor(w, w.mona);
    const start = await own(w, tok, "POST", "/totp", { password: w.mona.password });
    const secret = String(start.body.secret);
    const done = await own(w, tok, "POST", "/totp/confirm", { code: phoneCode(secret) });
    expect(done.status).toBe(200);
    expect(done.body.clock_offset_s).toBe(-300); // the page shows the «set the clock» warning
    // While the clock is wrong, sign-ins work (the drift covers it).
    w.s.clock.advance(60_000);
    let step = await signIn(w, w.mona, await newDevice(), { ip: "10.0.0.1" });
    let r = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: factorToken(step), code: phoneCode(secret) },
      { ip: "10.0.0.1" },
    );
    expect(r.status).toBe(200);

    // The administrator follows the advice and fixes the server's clock.
    offsetMs = 0;
    w.s.clock.advance(60_000);
    step = await signIn(w, w.mona, await newDevice(), { ip: "10.0.1.1" });
    r = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: factorToken(step), code: phoneCode(secret) },
      { ip: "10.0.1.1" },
    );
    expect(r.status).toBe(200);
    const row = w.s.runtime.secondFactor.row(w.mona.person_id);
    expect(Math.abs(row?.drift_steps ?? 99)).toBeLessThanOrEqual(1);
    expect(row?.failures).toBe(0);
    expect(w.s.runtime.secondFactor.stateOf(w.mona.person_id)).toBe("on");

    // and the next ones follow like any other
    w.s.clock.advance(30_000);
    step = await signIn(w, w.mona, await newDevice(), { ip: "10.0.1.2" });
    r = await call(
      w,
      "POST",
      "/api/sign-in/factor",
      { factor_token: factorToken(step), code: phoneCode(secret) },
      { ip: "10.0.1.2" },
    );
    expect(r.status).toBe(200);
  });
});
