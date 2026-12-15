// Contracts §121.13 after the review of pass 1 (H1, L1, L6): what a restore does with the second
// factor. The same-machine cases are in `second-factor-account.test.ts`; here are the cases that
// test could not see — a fresh install of the same instance, a request in flight across the swap,
// and `restore-keys` rolling the policy back.

import { copyFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installServerSecrets, type KeysPayload } from "../backup/keys.ts";
import {
  adminCall,
  auditAll,
  call,
  codeAt,
  enrolDirect,
  factorToken,
  freshCode,
  newDevice,
  own,
  rehost,
  releaseServers,
  type SfWorld,
  sessionFor,
  settleMail,
  sfWorld,
  signIn,
} from "./second-factor-testkit.ts";
import { createTestServer, type TestServer } from "./testkit.ts";

const extra: TestServer[] = [];
afterEach(() => {
  releaseServers();
  for (const s of extra.splice(0)) s.destroy();
});

/** A fresh install of the same instance (the keys put back), holding a copy of the world's snapshot. */
async function newPc(w: SfWorld): Promise<{ w2: SfWorld; file: string }> {
  const snap = w.s.runtime.snapshot();
  const fresh = await createTestServer({
    instanceId: w.s.instanceId,
    instanceKey: w.s.instanceKey,
  });
  extra.push(fresh);
  mkdirSync(fresh.runtime.snapshotDir, { recursive: true });
  copyFileSync(snap.file, join(fresh.runtime.snapshotDir, basename(snap.file)));
  return { w2: rehost(w, fresh), file: basename(snap.file) };
}

describe("restoring on a new PC (contracts §121.13, review H1)", () => {
  it("a fresh install of the same instance keeps the snapshot's factors, recovery codes and policy, and sign-in asks for the factor", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("managers");
    const mona = enrolDirect(w, w.mona.person_id);
    enrolDirect(w, w.tom.person_id);
    const { w2, file } = await newPc(w);

    const res = await w2.s.runtime.restore({ file, journal: false });
    expect("ok" in res).toBe(false);
    // The result and the log line say where the factors came from: none live, two from the snapshot.
    expect((res as { second_factors?: unknown }).second_factors).toEqual({ carried: 0, kept: 2 });
    expect(
      w2.s.logs.some((l) =>
        /second factors: 0 from the live database, 2 from the snapshot/.test(l),
      ),
    ).toBe(true);

    const store = w2.s.runtime.secondFactor;
    expect(w2.s.runtime.db.all("SELECT person_id FROM second_factor")).toHaveLength(2);
    expect(w2.s.runtime.db.all("SELECT person_id FROM recovery_code")).toHaveLength(20);
    expect(store.policy()).toBe("managers");
    // Mona signs in with the password: she is asked for the factor, and her recovery code works.
    const step = await signIn(w2, w.mona, await newDevice());
    expect(step.status).toBe(200);
    expect(step.body.step).toBe("second_factor");
    expect("token" in step.body).toBe(false);
    const ok = await call(w2, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(step),
      recovery_code: mona.codes[0],
    });
    expect(ok.status).toBe(200);
  });

  it("per person: where the live database has the person its rows win (a reset after the snapshot stays); where it has not, the file's rows stay", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    enrolDirect(w, w.tom.person_id);
    const { w2, file } = await newPc(w);
    expect("ok" in (await w2.s.runtime.restore({ file, journal: false }))).toBe(false);
    const store = w2.s.runtime.secondFactor;
    expect(store.has(w.mona.person_id)).toBe(true);
    expect(store.has(w.tom.person_id)).toBe(true);
    // Now both people are live here: Mona is reset after the snapshot, then the same file is restored again.
    expect(store.removeAll(w.mona.person_id)).toBe(true);
    const again = await w2.s.runtime.restore({ file, journal: false });
    expect("ok" in again).toBe(false);
    expect(store.has(w.mona.person_id)).toBe(false);
    expect(store.recoveryLeft(w.mona.person_id)).toBe(0);
    expect(store.has(w.tom.person_id)).toBe(true);
    expect((again as { second_factors?: unknown }).second_factors).toEqual({ carried: 1, kept: 0 });
  });
});

// biome-ignore lint/suspicious/noExplicitAny: patching private methods of the runtime under test
type Any = any;

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}

/** `build()` finishes, then holds: the restored file is open and the carry has not been applied. */
function holdBuild(rt: Any): { entered: Promise<void>; release: () => void } {
  const entered = gate();
  const release = gate();
  const orig = rt.build.bind(rt);
  rt.build = async () => {
    await orig();
    entered.open();
    await release.wait;
  };
  return { entered: entered.wait, release: release.open };
}

describe("a factor change in flight across a restore (contracts §121.13, review L1)", () => {
  it("an administrator's reset that overlaps a restore is answered 503 restoring: not audited, not mailed, nothing written", async () => {
    const w = await sfWorld();
    const adminTok = await sessionFor(w, w.adminWho);
    const mona = enrolDirect(w, w.mona.person_id);
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    const rt = w.s.runtime as Any;

    // The reset request is inside `authenticate` (it passed the restoring guard) when the restore starts.
    const authIn = gate();
    const authGo = gate();
    const origAuth = rt.authenticate.bind(rt);
    rt.authenticate = async (token: string, unsynced: number | null) => {
      const res = await origAuth(token, unsynced);
      if (token === adminTok) {
        authIn.open();
        await authGo.wait;
      }
      return res;
    };
    const resetP = call(
      w,
      "POST",
      `/api/admin/people/${w.mona.person_id}/second-factor/reset`,
      { password: w.adminWho.password },
      { token: adminTok },
    );
    await authIn.wait;
    const b = holdBuild(rt);
    const restoreP = w.s.runtime.restore({ file: snap.file, journal: false });
    await b.entered;
    authGo.open();
    const reset = await resetP;
    b.release();
    await restoreP;
    await settleMail(w);

    expect(reset.status).toBe(503);
    expect(reset.body.error).toBe("restoring");
    expect(auditAll(w, "second_factor_reset")).toHaveLength(0);
    expect(w.sent.some((m) => m.to === w.mona.email)).toBe(false);
    // Nothing was written, so the factor is as the snapshot and the live database had it.
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    expect(w.s.runtime.secondFactor.row(w.mona.person_id)?.totp_secret).toBe(mona.secret);
  });

  it("new recovery codes asked during a restore are answered 503 restoring; the old set works and the code the request held is not spent", async () => {
    const w = await sfWorld();
    const monaTok = await sessionFor(w, w.mona);
    const mona = enrolDirect(w, w.mona.person_id);
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    const rt = w.s.runtime as Any;
    const lastStepBefore = w.s.runtime.secondFactor.row(w.mona.person_id)?.last_step;

    const pwIn = gate();
    const pwGo = gate();
    const origPw = rt.verifyPersonPassword.bind(rt);
    rt.verifyPersonPassword = async (id: string, pw: string) => {
      const ok = await origPw(id, pw);
      pwIn.open();
      await pwGo.wait;
      return ok;
    };
    const code = freshCode(w, mona.secret);
    const madeP = own(w, monaTok, "POST", "/recovery-codes", { password: w.mona.password, code });
    await pwIn.wait;
    const b = holdBuild(rt);
    const restoreP = w.s.runtime.restore({ file: snap.file, journal: false });
    await b.entered;
    pwGo.open();
    const made = await madeP;
    b.release();
    await restoreP;
    rt.verifyPersonPassword = origPw;

    expect(made.status).toBe(503);
    expect(made.body.error).toBe("restoring");
    expect(made.body.recovery_codes).toBeUndefined();
    const store = w.s.runtime.secondFactor;
    expect(store.row(w.mona.person_id)?.last_step).toBe(lastStepBefore);
    expect(store.recoveryLeft(w.mona.person_id)).toBe(10);
    expect(store.useRecoveryCode(w.mona.person_id, mona.codes[0] ?? "")).toBe(true);
    // The TOTP code the request held was never consumed: it signs in once.
    const step = await signIn(w, w.mona, await newDevice());
    const ok = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: factorToken(step),
      code,
    });
    expect(ok.status).toBe(200);
    expect(codeAt(w, mona.secret)).toBe(code);
  });

  it("a password change during a restore is refused (contracts §128.1: no write of an access fact lands during a restore), and the password stays as it was", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    const rt = w.s.runtime as Any;
    rt.restoring = true;
    try {
      await expect(w.s.runtime.setPassword(w.mona.person_id, "another password 1")).rejects.toThrow(
        "restoring",
      );
    } finally {
      rt.restoring = false;
    }
    expect(await w.s.runtime.verifyPersonPassword(w.mona.person_id, w.mona.password)).toBe(true);
    // Every write of the store refuses while the flag is up.
    rt.restoring = true;
    try {
      expect(() => w.s.runtime.secondFactor.removeAll(w.mona.person_id)).toThrow("restoring");
      expect(() => w.s.runtime.secondFactor.setPolicy("admins")).toThrow("restoring");
      expect(() => w.s.runtime.secondFactor.startSetup(w.mona.person_id, "account")).toThrow(
        "restoring",
      );
      expect(() => w.s.runtime.secondFactor.makeRecoveryCodes(w.mona.person_id)).toThrow(
        "restoring",
      );
    } finally {
      rt.restoring = false;
    }
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
  });

  it("an administrator's reset is a 204 outside a restore", async () => {
    const w = await sfWorld();
    const adminTok = await sessionFor(w, w.adminWho);
    enrolDirect(w, w.mona.person_id);
    const r = await adminCall(
      w,
      adminTok,
      "POST",
      `/api/admin/people/${w.mona.person_id}/second-factor/reset`,
      { password: w.adminWho.password },
    );
    expect(r.status).toBe(204);
  });
});

describe("restore-keys and the policy (contracts §121.13, review L6)", () => {
  const payload = (rows: Array<{ name: string; value: string }>): KeysPayload => ({
    instance_id: "x",
    created_at: "2026-10-04T00:00:00.000Z",
    files: { "instance.key": "", "ca.key": "", "ca.crt": "", "config.json": "" },
    server_secrets: rows,
  });

  it("does not roll back a policy the database already has; fills it in when the database has none; other secrets are written as before", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    // The keys file was saved when the policy was «everyone»; the database holds «admins» now.
    store.setPolicy("admins");
    const n = installServerSecrets(
      w.s.runtime.db,
      payload([
        { name: "second_factor.policy", value: "everyone" },
        { name: "some_other_secret", value: "kept-by-the-keys" },
      ]),
    );
    expect(store.policy()).toBe("admins");
    expect(n).toBe(1);
    expect(
      w.s.runtime.db.get<{ value: string }>(
        "SELECT value FROM server_secret WHERE name = 'some_other_secret'",
      )?.value,
    ).toBe("kept-by-the-keys");
    // A database that has no policy row takes the one of the keys file.
    w.s.runtime.db.run("DELETE FROM server_secret WHERE name = 'second_factor.policy'");
    expect(store.policy()).toBe("optional");
    installServerSecrets(
      w.s.runtime.db,
      payload([{ name: "second_factor.policy", value: "everyone" }]),
    );
    expect(store.policy()).toBe("everyone");
  });
});

describe("a password sign-in across a restore decides against the live file (contracts §121.13, review2 N3)", () => {
  const sessionsOf = (w: SfWorld, personId: string): number =>
    w.s.runtime.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM session WHERE person_id = $p", {
      p: personId,
    })?.n ?? 0;

  it("a sign-in held inside scrypt while the restore swaps is 503 restoring: no token, no session in the restored file", async () => {
    const w = await sfWorld();
    const snap = w.s.runtime.snapshot(); // Mona has no factor in the snapshot
    w.s.clock.advance(1000);
    enrolDirect(w, w.mona.person_id); // she sets it up afterwards
    const before = await signIn(w, w.mona, await newDevice());
    expect(before.body.step).toBe("second_factor");

    const rt = w.s.runtime as Any;
    const pwIn = gate();
    const pwGo = gate();
    const orig = rt.verifyPasswordSignIn.bind(rt);
    rt.verifyPasswordSignIn = async (input: unknown) => {
      const res = await orig(input);
      pwIn.open();
      await pwGo.wait;
      return res;
    };
    // The caller knows Mona's password; the request is inside scrypt when the restore starts.
    const signP = signIn(w, w.mona, await newDevice(), { ip: "203.0.113.7" });
    await pwIn.wait;
    const b = holdBuild(rt);
    const restoreP = w.s.runtime.restore({ file: snap.file, journal: false });
    await b.entered; // the restored file is open, the carry has not been applied
    pwGo.open();
    const res = await signP;
    b.release();
    const restored = await restoreP;
    rt.verifyPasswordSignIn = orig;

    expect("ok" in restored).toBe(false);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "restoring" });
    // the factor is back after the restore, and no session was written for the held sign-in
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    expect(sessionsOf(w, w.mona.person_id)).toBe(0);
    const after = await signIn(w, w.mona, await newDevice());
    expect(after.body.step).toBe("second_factor");
  });

  it("openSession itself refuses once a restore has begun while it awaited: 503 restoring, nothing written", async () => {
    const w = await sfWorld();
    const rt = w.s.runtime as Any;
    const device = await newDevice();
    const node = {
      node_id: device.node_id,
      public_key: device.public_key,
      kind: device.kind,
      label: device.label,
    };
    // The restore starts while the node is being registered (the await inside openSession).
    const origRegister = rt.auth.registerNode.bind(rt.auth);
    rt.auth.registerNode = async (input: unknown) => {
      const res = await origRegister(input);
      rt.restoring = true;
      return res;
    };
    const res = await rt.openSession(node, undefined, w.tom.person_id);
    rt.restoring = false;
    rt.auth.registerNode = origRegister;
    expect(res).toMatchObject({ ok: false, status: 503, error: "restoring" });
    expect(sessionsOf(w, w.tom.person_id)).toBe(0);
    expect(w.s.runtime.listNodes().some((n) => n.node_id === device.node_id)).toBe(false);
  });
});

describe("the passkey address across a restore (contracts §121.13, §121.10; review pass 2: M1)", () => {
  it("M1a: «off» set after the snapshot is a live setting and wins over the snapshot's address", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    store.setPasskeyRpId("plant.lan");
    const snap = w.s.runtime.snapshot();
    w.s.clock.advance(1000);
    // the administrator sets Passkey address → Off
    store.setPasskeyRpId(null);
    expect(store.passkeyRpId()).toBeNull();
    const res = await w.s.runtime.restore({ file: snap.file, journal: false });
    expect("ok" in res).toBe(false);
    expect(store.passkeyRpId()).toBeNull();
  });

  it("M1b: `restore-keys` on the live database leaves a switched-off address off", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    store.setPasskeyRpId("plant.lan");
    store.setPasskeyRpId(null);
    // the keys file was saved while passkeys were on
    const payload: KeysPayload = {
      instance_id: "x",
      created_at: "2026-10-05T00:00:00.000Z",
      files: { "instance.key": "", "ca.key": "", "ca.crt": "", "config.json": "" },
      server_secrets: [{ name: "second_factor.passkey_rp_id", value: "plant.lan" }],
    };
    installServerSecrets(w.s.runtime.db, payload);
    expect(store.passkeyRpId()).toBeNull();
  });

  it("a server that never set the address (no row at all) takes the snapshot's, and a set address is not rolled back", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    const payload: KeysPayload = {
      instance_id: "x",
      created_at: "2026-10-05T00:00:00.000Z",
      files: { "instance.key": "", "ca.key": "", "ca.crt": "", "config.json": "" },
      server_secrets: [{ name: "second_factor.passkey_rp_id", value: "plant.lan" }],
    };
    expect(store.passkeyRpId()).toBeNull();
    installServerSecrets(w.s.runtime.db, payload);
    expect(store.passkeyRpId()).toBe("plant.lan");
    store.setPasskeyRpId("line2.plant.lan");
    installServerSecrets(w.s.runtime.db, payload);
    expect(store.passkeyRpId()).toBe("line2.plant.lan");
  });
});
