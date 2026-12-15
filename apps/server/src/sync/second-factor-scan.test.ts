// Contracts §121.14, §121.16 tests 4 and 8: the secrets of the second factor stay where they belong.
// The TOTP secret is encrypted at rest (decision 7 after the review, SP3: AES-256-GCM under a key from
// the instance key); recovery codes are hashed; the half session's handle is hashed. After a person
// set up, signed in, was refused and was locked, no recovery code and no handle is in any byte the
// server keeps, and neither is the TOTP secret in any form — base32, its raw bytes, hex, base64 — in
// any table or file, the databases and their snapshots included, nor in the audit file, the journal,
// `everything.json`, the server log, the answer of any GET route of the session and the
// administrators, or a mail.

import { afterEach, describe, expect, it } from "vitest";
import { FACTOR_ATTEMPTS } from "./second-factor.ts";
import {
  call,
  codeAt,
  factorToken,
  newDevice,
  releaseServers,
  scanEverything,
  settleMail,
  sfWorld,
  signIn,
  wrongCodeFor,
} from "./second-factor-testkit.ts";

afterEach(releaseServers);

describe("the secret scan (contracts §121.14)", () => {
  it("after a set-up, sign-ins, refusals and a lock, the codes, the handles and the secret in every form are nowhere", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    const handles: string[] = [];
    const device = await newDevice();
    const first = await signIn(w, w.mona, device);
    handles.push(factorToken(first));
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: handles[0] });
    const secret = String(set.body.secret);
    const done = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: handles[0],
      code: codeAt(w, secret),
    });
    const codes = done.body.recovery_codes as string[];
    expect(codes).toHaveLength(10);
    // a code, a recovery code, refusals, a lock
    const wrong = wrongCodeFor(w, secret);
    for (let k = 0; k < 2; k++) {
      const h = factorToken(await signIn(w, w.mona, await newDevice()));
      handles.push(h);
      for (let i = 0; i < FACTOR_ATTEMPTS; i++) {
        await call(w, "POST", "/api/sign-in/factor", { factor_token: h, code: wrong });
      }
    }
    const h = factorToken(await signIn(w, w.mona, await newDevice()));
    handles.push(h);
    await call(w, "POST", "/api/sign-in/factor", { factor_token: h, recovery_code: codes[0] });
    // a second person set up and left half way: a set-up secret that was never confirmed
    const lost = factorToken(await signIn(w, w.tom, await newDevice()));
    handles.push(lost);
    const unconfirmed = await call(w, "POST", "/api/sign-in/enroll", { factor_token: lost });
    await settleMail(w);

    await scanEverything(
      w,
      {
        codes: [...codes, ...codes.map((c) => c.replace(/-/g, ""))],
        handles,
        secrets: [secret, String(unconfirmed.body.secret)],
        extra: [String(done.body.token), String(unconfirmed.body.otpauth_uri)],
      },
      // the answers that legitimately carry things are not scanned; the others are
      [],
    );
    // the unconfirmed secret is in `second_factor_setup` as ciphertext only
    const rows = JSON.stringify(w.s.runtime.db.all("SELECT * FROM second_factor_setup"));
    expect(rows).not.toContain(String(unconfirmed.body.secret));
    expect(rows).toContain('"totp_secret":"v1:');
  });
});
