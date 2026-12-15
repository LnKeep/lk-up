// Contracts §121.16 test 10 and §121.9: `lkup reset-second-factor <login>` — by email, by name, an
// ambiguous and an unknown login (exit 1), nothing to reset (exit 0); with the runtime open on the
// same file its next factor request sees no factor; the audit row in `audit.db`; the last
// administrator who lost everything gets back in.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { type CliIo, runCli } from "@lkup/cli";
import { afterEach, describe, expect, it } from "vitest";
import { runResetSecondFactor } from "./second-factor-cli.ts";
import {
  adminCall,
  auditAll,
  call,
  codeAt,
  enrolDirect,
  factorToken,
  newDevice,
  own,
  releaseServers,
  type SfWorld,
  sessionFor,
  sfWorld,
  signIn,
} from "./sync/second-factor-testkit.ts";

afterEach(releaseServers);

function makeIo(cwd: string) {
  let out = "";
  let err = "";
  const io: CliIo = {
    stdout: {
      write: (c) => {
        out += c;
      },
    },
    stderr: {
      write: (c) => {
        err += c;
      },
    },
    env: {},
    cwd,
    platform: process.platform,
  };
  return { io, out: () => out, err: () => err };
}

/** Runs the command like the server binary's `main()` does, against the world's data directory. */
async function cli(w: SfWorld, login: string, extra: string[] = ["--data-dir", w.s.dir]) {
  const run = makeIo(w.s.dir);
  const code = await runCli(["reset-second-factor", login, ...extra], run.io, {
    resetSecondFactor: runResetSecondFactor,
  });
  return { code, out: run.out(), err: run.err() };
}

const count = (w: SfWorld, table: string, personId: string): number =>
  w.s.runtime.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE person_id = $p`, {
    p: personId,
  })?.n ?? -1;

describe("lkup reset-second-factor (contracts §121.9)", () => {
  it("finds a person by email (exact, any case) and removes their rows while the server runs", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    w.s.runtime.secondFactor.startSetup(w.mona.person_id, "account");
    const open = factorToken(await signIn(w, w.mona, await newDevice()));
    const tom = enrolDirect(w, w.tom.person_id);
    const res = await cli(w, "MONA@Plant.Example");
    expect(res).toEqual({
      code: 0,
      out: "Two-step sign-in is reset for Mona Manager. They sign in with their password and set it up again.\n",
      err: "",
    });
    // the same runtime, on the same file, sees nothing at its very next request
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
    for (const t of [
      "second_factor",
      "second_factor_setup",
      "recovery_code",
      "sign_in_challenge",
    ]) {
      expect(count(w, t, w.mona.person_id), t).toBe(0);
    }
    const gone = await call(w, "POST", "/api/sign-in/factor", {
      factor_token: open,
      code: "123456",
    });
    expect(gone.status).toBe(401);
    const session = await signIn(w, w.mona, await newDevice());
    expect(typeof session.body.token).toBe("string");
    // another person is untouched
    expect(w.s.runtime.secondFactor.row(w.tom.person_id)?.totp_secret).toBe(tom.secret);
    expect(w.s.runtime.secondFactor.recoveryLeft(w.tom.person_id)).toBe(10);
    // the audit row is in audit.db, by the cli, with no `who`
    const rows = auditAll(w, "second_factor_reset");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ who: null, detail: { target: w.mona.person_id, by: "cli" } });
    expect(existsSync(join(w.s.dir, "audit.db"))).toBe(true);
  });

  it("finds a person by name when no email matches; the page says the factor is off", async () => {
    const w = await sfWorld();
    const admin = await sessionFor(w, w.adminWho);
    const { secret } = enrolDirect(w, w.tom.person_id);
    expect(secret).not.toBe("");
    const res = await cli(w, "tom technician");
    expect(res.code).toBe(0);
    expect(res.out).toContain("reset for Tom Technician");
    const list = await adminCall(w, admin, "GET", "/api/admin/people");
    const rows = list.body.people as Array<{ person_id: string; second_factor: string }>;
    expect(rows.find((p) => p.person_id === w.tom.person_id)?.second_factor).toBe("off");
  });

  it("an unknown login and an ambiguous one are exit 1 and change nothing", async () => {
    const w = await sfWorld();
    enrolDirect(w, w.mona.person_id);
    const unknown = await cli(w, "nobody@plant.example");
    expect(unknown.code).toBe(1);
    expect(unknown.err).toBe(
      "lkup reset-second-factor: no person signs in as nobody@plant.example\n",
    );
    // two people with one name
    for (const email of ["a@plant.example", "b@plant.example"]) {
      const p = await w.s.runtime.createPerson({
        name: "Twin Technician",
        role: "technician",
        email,
      });
      expect("person_id" in p).toBe(true);
    }
    const ambiguous = await cli(w, "Twin Technician");
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.err).toContain("2 people sign in as Twin Technician");
    expect(ambiguous.err).toContain("a@plant.example");
    expect(ambiguous.err).toContain("b@plant.example");
    // the email picks one of them
    expect((await cli(w, "a@plant.example")).code).toBe(0);
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    expect(auditAll(w, "second_factor_reset")).toEqual([]);
  });

  it("a person with no factor: exit 0, a sentence, no audit row; a deleted person is not found", async () => {
    const w = await sfWorld();
    const res = await cli(w, w.tom.email);
    expect(res).toEqual({ code: 0, out: "Tom Technician has no two-step sign-in.\n", err: "" });
    expect(auditAll(w, "second_factor_reset")).toEqual([]);
    const gone = await w.s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: w.vera.person_id,
        kind: "delete",
        payload: { deleted_at: w.s.clock.now() },
      },
    ]);
    expect(gone.rejected).toEqual([]);
    expect((await cli(w, w.vera.email)).code).toBe(1);
  });

  it("a directory without a database is exit 1", async () => {
    const w = await sfWorld();
    const res = await cli(w, "x", ["--data-dir", join(w.s.dir, "nowhere")]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("no LineKeeper Up database");
  });

  it("the last administrator who lost the phone and every recovery code gets back in", async () => {
    const w = await sfWorld();
    const store = w.s.runtime.secondFactor;
    const adminId = w.adminWho.person_id;
    const { secret, codes } = enrolDirect(w, adminId);
    store.setPolicy("everyone");
    // every recovery code spent, TOTP locked by ten wrong codes
    for (const c of codes) expect(store.useRecoveryCode(adminId, c)).toBe(true);
    for (let i = 0; i < 10; i++)
      store.attemptTotp(adminId, "000000".replace("0", i % 2 ? "1" : "2"));
    expect(store.stateOf(adminId)).toBe("locked");
    const stuck = factorToken(await signIn(w, w.adminWho, await newDevice()));
    expect(
      (
        await call(w, "POST", "/api/sign-in/factor", {
          factor_token: stuck,
          code: codeAt(w, secret, 1),
        })
      ).status,
    ).toBe(403);
    // the server PC: one command
    expect((await cli(w, "Admin")).code).toBe(0);
    // policy everyone: the next password sign-in goes through the set-up
    const step = await signIn(w, w.adminWho, await newDevice());
    expect(step.body.step).toBe("enroll");
    const token = factorToken(step);
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
    const done = await call(w, "POST", "/api/sign-in/enroll/confirm", {
      factor_token: token,
      code: codeAt(w, String(set.body.secret)),
    });
    expect(done.status).toBe(200);
    expect(done.body.role).toBe("admin");
    const me = await own(w, String(done.body.token), "GET", "");
    expect(me.body).toMatchObject({ state: "on", recovery_codes_left: 10 });
  });
});
