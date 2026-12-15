// Contracts §108.4–108.6 on the server: `POST /api/esign/proof` re-checks the signer's password
// with electronic records mode on and writes the `signature_proof` row as an instance-signed op;
// the signature answer that names it is accepted, one without it (an old phone) is refused with
// the readable reason; a wrong password is audited and limited; mode off, no password, not a
// signature item, someone who may not answer — each its own answer; the password never reaches
// the audit; a restart replays the log and keeps the verdicts (recovery judges nothing again).

import { SIGNATURE_PROOF_TTL_MS } from "@lkup/schema";
import { SIGNATURE_PASSWORD_REQUIRED_TEXT } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditEvent } from "./audit.ts";
import { askProof, PASSWORD, plant, setMode, signAnswer } from "./esign-testkit.ts";
import { SYSTEM_ACTOR_ID } from "./policies.ts";
import { RateLimiter } from "./ratelimit.ts";
import { inviteFor, mainSiteId, pairClient, type TestClient, type TestServer } from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

async function audit(admin: TestClient, what: string): Promise<AuditEvent[]> {
  const res = await admin.fetch("/api/admin/audit");
  return ((await res.json()) as { events: AuditEvent[] }).events.filter((e) => e.what === what);
}

describe("POST /api/esign/proof (contracts §108.5)", () => {
  it("mode off: 409 and a signature needs nothing; mode on: the password makes the proof the answer names", async () => {
    const { s, admin, tech, wo } = await plant(servers);
    expect(
      (await askProof(tech, { work_order_id: wo, item_id: "sig", password: PASSWORD })).body,
    ).toEqual({ error: "mode_off" });
    await setMode(s, admin, true);
    // an old phone's signature (no proof) is refused with the readable reason
    const old = await signAnswer(tech, wo, "sig");
    expect(old).toEqual({ accepted: false, reason: SIGNATURE_PASSWORD_REQUIRED_TEXT });
    // a wrong password: 403, audited without the password
    const wrong = await askProof(tech, { work_order_id: wo, item_id: "sig", password: "nope" });
    expect(wrong).toEqual({ status: 403, body: { error: "wrong_password" } });
    const failed = await audit(admin, "esign_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.who).toBe(tech.person_id);
    expect(failed[0]?.detail).toEqual({
      work_order_id: wo,
      item_id: "sig",
      meaning: "performed",
      reason: "wrong_password",
    });
    // the right one
    const ok = await askProof(tech, { work_order_id: wo, item_id: "sig", password: PASSWORD });
    expect(ok.status).toBe(200);
    const proofId = ok.body.proof_id as string;
    expect(ok.body).toEqual({
      proof_id: proofId,
      meaning: "performed",
      expires_at: s.clock.now() + SIGNATURE_PROOF_TTL_MS,
    });
    const proof = s.runtime.authority.store.get("signature_proof", proofId);
    expect(proof?.fields).toMatchObject({
      work_order_id: wo,
      person_id: tech.person_id,
      item_id: "sig",
      meaning: "performed",
      site_id: mainSiteId(s),
      by: SYSTEM_ACTOR_ID,
    });
    const confirmed = await audit(admin, "esign_confirmed");
    expect(confirmed[0]?.detail).toEqual({
      work_order_id: wo,
      item_id: "sig",
      meaning: "performed",
      proof_id: proofId,
    });
    expect(JSON.stringify(await (await admin.fetch("/api/admin/audit")).json())).not.toContain(
      PASSWORD,
    );
    // the answer naming it is accepted; the proof cannot be used twice
    expect(await signAnswer(tech, wo, "sig", { proof_id: proofId })).toEqual({
      accepted: true,
      reason: null,
    });
    expect(
      (await signAnswer(tech, wo, "sig", { proof_id: proofId, _reason: "again" })).reason,
    ).toBe("signature_proof_used");
    // the technician reads the proof with the work order
    await tech.sync();
    expect(tech.node.replica.get("signature_proof", proofId)).toBeDefined();
    // a restart replays the log: the verdicts stay
    const reopened = await s.reopen();
    servers.push(reopened);
    const results = [...reopened.runtime.authority.store.scan("checklist_result")].filter(
      (r) => r.fields.work_order_id === wo,
    );
    expect(results.map((r) => r.fields.proof_id)).toEqual([proofId]);
  });

  it("the meaning comes from the checklist; someone else's proof, a late one and one for another item are refused", async () => {
    const { s, admin, tech, wo } = await plant(servers);
    await setMode(s, admin, true);
    const rev = await askProof(tech, { work_order_id: wo, item_id: "rev", password: PASSWORD });
    expect(rev.body.meaning).toBe("reviewed");
    expect((await signAnswer(tech, wo, "sig", { proof_id: rev.body.proof_id })).reason).toBe(
      SIGNATURE_PASSWORD_REQUIRED_TEXT,
    );
    const late = await askProof(tech, { work_order_id: wo, item_id: "sig", password: PASSWORD });
    s.clock.advance(SIGNATURE_PROOF_TTL_MS + 60_000);
    // keep the session alive across the jump
    expect((await tech.fetch("/api/session")).status).toBe(200);
    expect((await signAnswer(tech, wo, "sig", { proof_id: late.body.proof_id })).reason).toBe(
      "signature_proof_expired",
    );
    // the admin's proof is not the technician's
    const set = await admin.fetch(`/api/admin/people/${admin.person_id}/password`, {
      method: "POST",
      body: JSON.stringify({ new_password: PASSWORD }),
    });
    expect(set.status).toBe(204);
    const theirs = await askProof(admin, { work_order_id: wo, item_id: "sig", password: PASSWORD });
    expect(theirs.status).toBe(200);
    expect((await signAnswer(tech, wo, "sig", { proof_id: theirs.body.proof_id })).reason).toBe(
      SIGNATURE_PASSWORD_REQUIRED_TEXT,
    );
  });

  it("refuses what is not a signature, a person without a password, an unknown work order, bad bodies; limits wrong passwords", async () => {
    const s0 = await plant(servers);
    const { s, admin, tech, wo } = s0;
    await setMode(s, admin, true);
    expect(await askProof(tech, { work_order_id: wo, item_id: "p1", password: PASSWORD })).toEqual({
      status: 400,
      body: { error: "not_signature" },
    });
    expect(
      (await askProof(tech, { work_order_id: tech.person_id, item_id: "sig", password: PASSWORD }))
        .status,
    ).toBe(404);
    expect((await askProof(tech, { work_order_id: wo, item_id: "sig" })).status).toBe(400);
    expect(
      (await askProof(tech, { work_order_id: "x", item_id: "sig", password: "" })).status,
    ).toBe(400);
    // the admin has no password yet
    expect(
      await askProof(admin, { work_order_id: wo, item_id: "sig", password: "whatever" }),
    ).toEqual({ status: 403, body: { error: "no_password" } });
    // an operator who is not on the work order does not see it
    const op = await pairClient(s, (await inviteFor(admin, "Olga", "operator")).code);
    expect(
      (await askProof(op, { work_order_id: wo, item_id: "sig", password: PASSWORD })).status,
    ).toBe(404);
    // five wrong passwords, then 429 until the window passes; the right one clears it
    for (let i = 0; i < new RateLimiter().attempts; i++) {
      expect(
        (await askProof(tech, { work_order_id: wo, item_id: "sig", password: `bad${i}` })).status,
      ).toBe(403);
    }
    const limited = await askProof(tech, { work_order_id: wo, item_id: "sig", password: PASSWORD });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe("too_many_attempts");
  });
});
