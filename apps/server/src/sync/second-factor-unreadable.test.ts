// Contracts §121.14, decision 7 reversed after the review (SP3): the TOTP secret is encrypted at rest.
// A row that does not open — a snapshot restored where the keys file was not put back, a row copied
// to another person — is «unreadable»: the person is still asked for the factor, recovery codes still
// work, a code is neither judged nor counted, the administrators see «needs a reset», and the CLI
// (which needs no key) and an administrator's reset are the way out.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { generateKeyPair } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { base32Decode } from "./second-factor.ts";
import { SecondFactorStore } from "./second-factor-store.ts";
import {
  adminCall,
  auditAll,
  call,
  enrolDirect,
  factorToken,
  freshCode,
  newDevice,
  own,
  rehost,
  releaseServers,
  type SfWorld,
  sessionFor,
  sfWorld,
  signIn,
} from "./second-factor-testkit.ts";
import { createTestServer, type TestServer } from "./testkit.ts";

const extra: TestServer[] = [];
afterEach(() => {
  releaseServers();
  for (const s of extra.splice(0)) s.destroy();
});

/** The forms a secret could be written down in. */
function forms(secret: string): { text: string[]; bytes: Buffer[] } {
  const raw = Buffer.from(base32Decode(secret) ?? []);
  return {
    text: [
      secret,
      raw.toString("hex"),
      raw.toString("hex").toUpperCase(),
      raw.toString("base64"),
      raw.toString("base64url"),
    ],
    bytes: [raw, Buffer.from(secret)],
  };
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

/** A fresh install of the same instance id with ANOTHER instance key (the keys file was not put back). */
async function otherKeyPc(w: SfWorld): Promise<{ w2: SfWorld; file: string }> {
  const snap = w.s.runtime.snapshot();
  const fresh = await createTestServer({
    instanceId: w.s.instanceId,
    instanceKey: await generateKeyPair(),
  });
  extra.push(fresh);
  mkdirSync(fresh.runtime.snapshotDir, { recursive: true });
  copyFileSync(snap.file, join(fresh.runtime.snapshotDir, basename(snap.file)));
  return { w2: rehost(w, fresh), file: basename(snap.file) };
}

describe("the secret at rest (decision 7, review SP3)", () => {
  it("second_factor and second_factor_setup hold v1: ciphertext; no form of the secret is in any file, the databases included", async () => {
    const w = await sfWorld();
    const mona = enrolDirect(w, w.mona.person_id);
    const pending = w.s.runtime.secondFactor.startSetup(w.tom.person_id, "account");
    w.s.runtime.snapshot();
    for (const table of ["second_factor", "second_factor_setup"]) {
      const rows = w.s.runtime.db.all<{ totp_secret: string }>(`SELECT totp_secret FROM ${table}`);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.totp_secret).toMatch(/^v1:[A-Za-z0-9_-]+$/);
    }
    for (const secret of [mona.secret, pending]) {
      const f = forms(secret);
      for (const file of filesUnder(w.s.dir)) {
        const bytes = readFileSync(file);
        for (const t of f.text)
          expect(bytes.includes(Buffer.from(t)), `${file} holds ${t.slice(0, 6)}…`).toBe(false);
        for (const b of f.bytes)
          expect(bytes.includes(b), `${file} holds the raw secret`).toBe(false);
      }
    }
    // and the store still reads it back
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.totp_secret).toBe(mona.secret);
    expect(w.s.runtime.secondFactor.setupSecret(w.tom.person_id, "account")).toBe(pending);
  });

  it("a row copied to another person does not open for them; the owner's still does", async () => {
    const w = await sfWorld();
    const mona = enrolDirect(w, w.mona.person_id);
    const tom = enrolDirect(w, w.tom.person_id);
    const store = w.s.runtime.secondFactor;
    const monaStored =
      w.s.runtime.db.get<{ totp_secret: string }>(
        "SELECT totp_secret FROM second_factor WHERE person_id = $p",
        { p: w.mona.person_id },
      )?.totp_secret ?? "";
    w.s.runtime.db.run("UPDATE second_factor SET totp_secret = $s WHERE person_id = $p", {
      s: monaStored,
      p: w.tom.person_id,
    });
    expect(store.stateOf(w.tom.person_id)).toBe("unreadable");
    expect(store.row(w.tom.person_id)?.totp_secret).toBeNull();
    expect(store.stateOf(w.mona.person_id)).toBe("on");
    expect(store.row(w.mona.person_id)?.totp_secret).toBe(mona.secret);
    expect(tom.secret).not.toBe(mona.secret);
  });
});

describe("an unreadable secret (a snapshot restored without the keys file)", () => {
  it("keeps the person asking for the factor, leaves TOTP out of the methods, judges no code and counts none; recovery codes still sign in", async () => {
    const w = await sfWorld();
    const mona = enrolDirect(w, w.mona.person_id);
    const { w2, file } = await otherKeyPc(w);
    expect("ok" in (await w2.s.runtime.restore({ file, journal: false }))).toBe(false);
    const store = w2.s.runtime.secondFactor;
    expect(store.has(w.mona.person_id)).toBe(true);
    expect(store.stateOf(w.mona.person_id)).toBe("unreadable");
    expect(store.unreadableCount()).toBe(1);

    const step = await signIn(w2, w.mona, await newDevice());
    expect(step.body.step).toBe("second_factor");
    expect(step.body.methods).toEqual(["recovery_code"]);
    expect(step.body.totp_state).toBe("unreadable");
    // a code sent anyway: refused, not judged, not counted
    const before = store.row(w.mona.person_id);
    const code = freshCode(w2, mona.secret);
    const r = await call(w2, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(step),
      code,
    });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ error: "factor_unreadable", methods: ["recovery_code"] });
    const after = store.row(w.mona.person_id);
    expect(after?.failures).toBe(before?.failures);
    expect(after?.failures_since).toBe(before?.failures_since);
    expect(after?.last_step).toBe(before?.last_step);
    expect(auditAll(w2, "second_factor_failed")).toHaveLength(0);
    // a recovery code still signs in
    const ok = await call(w2, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(step),
      recovery_code: mona.codes[0],
    });
    expect(ok.status).toBe(200);
  });

  it("with no recovery codes left the methods are empty; an administrator's reset is the way out, and the person sets up again", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    w.s.runtime.db.run("DELETE FROM recovery_code WHERE person_id = $p", { p: w.mona.person_id });
    const { w2, file } = await otherKeyPc(w);
    await w2.s.runtime.restore({ file, journal: false });
    const step = await signIn(w2, w.mona, await newDevice());
    expect(step.body.step).toBe("second_factor");
    expect(step.body.methods).toEqual([]);
    const admin = await sessionFor(w2, w2.adminWho);
    const reset = await adminCall(
      w2,
      admin,
      "POST",
      `/api/admin/people/${w.mona.person_id}/second-factor/reset`,
      { password: w2.adminWho.password },
    );
    expect(reset.status).toBe(204);
    expect(w2.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
  });

  it("is told to the administrators («unreadable») and to the person on their own page; the replace by a recovery code makes it readable again", async () => {
    const w = await sfWorld();
    const mona = enrolDirect(w, w.mona.person_id);
    const tokBefore = await sessionFor(w, w.tom);
    void tokBefore;
    const { w2, file } = await otherKeyPc(w);
    await w2.s.runtime.restore({ file, journal: false });
    const admin = await sessionFor(w2, w2.adminWho);
    const table = await adminCall(w2, admin, "GET", "/api/admin/second-factor");
    const people = table.body.people as Array<Record<string, unknown>>;
    expect(people.find((p) => p.person_id === w.mona.person_id)?.state).toBe("unreadable");
    expect(
      w2.s.runtime.listPeople().find((p) => p.person_id === w.mona.person_id)?.second_factor,
    ).toBe("unreadable");

    // The person signs in with a recovery code and the lost-phone path («set up a new phone»)
    const step = await signIn(w2, w.mona, await newDevice());
    const lost = await call(w2, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(step),
      recovery_code: mona.codes[0],
      ...JSON.parse('{"then":"replace"}'),
    });
    expect(lost.status).toBe(200);
    expect(lost.body.step).toBe("enroll");
    const set = await call(w2, "POST", "/api/sign-in/enroll", { factor_token: factorToken(step) });
    const secret = String(set.body.secret);
    const done = await call(w2, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: factorToken(step),
      code: freshCode(w2, secret),
    });
    expect(done.status).toBe(200);
    expect(w2.s.runtime.secondFactor.stateOf(w.mona.person_id)).toBe("on");
    expect(w2.s.runtime.secondFactor.row(w.mona.person_id)?.totp_secret).toBe(secret);
    const monaTok = String(done.body.token);
    const mine = await own(w2, monaTok, "GET", "");
    expect(mine.body.state).toBe("on");
  });

  it("the person's own page says «unreadable», and a code on an account route is refused without counting", async () => {
    const w = await sfWorld();
    const tok = await sessionFor(w, w.mona);
    const mona = enrolDirect(w, w.mona.person_id);
    // the snapshot is restored here, on the same server but with the row damaged as another key would
    w.s.runtime.db.run(
      "UPDATE second_factor SET totp_secret = 'v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' WHERE person_id = $p",
      {
        p: w.mona.person_id,
      },
    );
    const mine = await own(w, tok, "GET", "");
    expect(mine.body.state).toBe("unreadable");
    const r = await own(w, tok, "POST", "/totp", {
      password: w.mona.password,
      code: freshCode(w, mona.secret),
    });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ error: "factor_unreadable" });
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.failures).toBe(0);
    // a recovery code replaces it
    const ok = await own(w, tok, "POST", "/totp", {
      password: w.mona.password,
      recovery_code: mona.codes[0],
    });
    expect(ok.status).toBe(200);
  });

  it("the server says once at start how many are unreadable; the CLI's store (no key) can still delete the row", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    enrolDirect(w, w.tom.person_id);
    w.s.runtime.db.run(
      "UPDATE second_factor SET totp_secret = 'v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' WHERE person_id = $p",
      {
        p: w.mona.person_id,
      },
    );
    const again = await w.s.reopen();
    extra.push(again);
    const lines = again.logs.filter((l) => /second factor/.test(l) && /cannot be read/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/\b1\b/);
    // no key: the CLI's store reads nothing and deletes anyway
    const bare = new SecondFactorStore({ db: () => again.runtime.db, now: () => Date.now() });
    expect(bare.removeAll(w.mona.person_id)).toBe(true);
    expect(again.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
    expect(again.runtime.secondFactor.has(w.tom.person_id)).toBe(true);
  });
});
