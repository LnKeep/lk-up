// Contracts §128.3 (track TLS5-c): a sign-in re-binds a device to another person only with proof of
// the device's key. Case 1 is the attack: someone with a password of their own and a phone's
// `node_id` and public key (neither is secret) signs in on it. The cases follow the section's list;
// 7 walks the other four ways a session is opened (`/api/pair`, the factor step, the enrolment
// step, SSO's finish).

import { generateKeyPair, testkit } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditAll,
  call,
  codeAt,
  type Device,
  enrolDirect,
  factorToken,
  freshCode,
  newDevice,
  proofOf,
  releaseServers,
  type SfWorld,
  sfWorld,
  signIn,
} from "./second-factor-testkit.ts";
import { ssoHash } from "./sso.ts";
import { randomToken } from "./sso-oidc.ts";
import { createFakeIdp, type FakeIdentity } from "./sso-testkit.ts";
import {
  clientFor,
  inviteFor,
  mainSiteId,
  nodeProofFor,
  pairClient,
  type TestClient,
  woPayload,
} from "./testkit.ts";

afterEach(() => {
  releaseServers();
});

const WINDOW = 600_000;
const TOO_OLD = { error: "client_too_old", min_client_version: "0.18.0" };

/** A phone paired for a person the way the app does (a `ClientNode` with keys of its own). */
async function holder(w: SfWorld, name = "Hana Holder"): Promise<TestClient> {
  const invite = await inviteFor(w.admin, name, "technician");
  const phone = await pairClient(w.s, invite.code, "phone");
  await w.s.runtime.setPassword(phone.person_id, `${name} password 1`);
  return phone;
}

const nodeOf = (phone: TestClient) => ({
  node_id: phone.node.node_id,
  public_key: phone.node.keys.publicKeyB64,
  kind: "phone",
  label: "Hana's phone",
});

const signInOn = (
  w: SfWorld,
  who: { email: string; password: string },
  phone: TestClient,
  proof?: unknown,
) =>
  call(w, "POST", "/api/sign-in", {
    login: who.email,
    password: who.password,
    node: nodeOf(phone),
    second_factor: 1,
    ...(proof === undefined ? {} : { node_proof: proof }),
  });

/** The proof the phone's own app would send now. */
const proofOfPhone = (w: SfWorld, phone: TestClient, over: { at?: number } = {}) =>
  nodeProofFor(w.s, phone.node.keys, phone.node.node_id, over);

const boundTo = (w: SfWorld, nodeId: string): string | null =>
  w.s.runtime.db.get<{ person_id: string | null }>("SELECT person_id FROM node WHERE id = $id", {
    id: nodeId,
  })?.person_id ?? null;

const liveSessions = (w: SfWorld, nodeId: string): number =>
  w.s.runtime.db.get<{ n: number }>(
    "SELECT count(*) AS n FROM session WHERE node_id = $id AND revoked_at IS NULL",
    { id: nodeId },
  )?.n ?? 0;

describe("a sign-in re-binds a device only with proof of its key (contracts §128.3)", () => {
  it("1. the attack: no proof is 426, a proof by another key is 403, and the owner's phone is untouched", async () => {
    const w = await sfWorld();
    const phone = await holder(w);
    const owner = phone.person_id;
    const wo = await phone.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(w.s), w.s.clock.now()),
    });

    // Mona has a password of her own and the phone's id and public key.
    const without = await signInOn(w, w.mona, phone);
    expect(without.status).toBe(426);
    expect(without.body).toMatchObject(TOO_OLD);

    const stranger = await generateKeyPair();
    const forged = await signInOn(
      w,
      w.mona,
      phone,
      await nodeProofFor(w.s, stranger, phone.node.node_id),
    );
    expect(forged.status).toBe(403);
    expect(forged.body).toEqual({ error: "node_proof_invalid" });

    // Nothing moved: the node is the owner's, her session is live, her queued work is accepted.
    const nodes = (await (await w.admin.fetch("/api/admin/nodes")).json()) as {
      nodes: Array<{ node_id: string; person_id: string | null }>;
    };
    expect(nodes.nodes.find((n) => n.node_id === phone.node.node_id)?.person_id).toBe(owner);
    expect((await phone.fetch("/sync/pull?since=0&cursor=0")).status).toBe(200);
    const out = await phone.sync();
    expect(out.push?.accepted).toEqual([wo.op_id]);
    expect(out.push?.rejected).toEqual([]);
    expect(liveSessions(w, phone.node.node_id)).toBe(1);

    // Both refusals are audited as sign-in refusals, with a reason and never the signature.
    const failed = auditAll(w, "sign_in_failed").filter((e) =>
      (e.detail as { reason?: string }).reason?.startsWith("node_proof"),
    );
    expect(failed.map((e) => e.detail)).toEqual(
      expect.arrayContaining([
        { login: w.mona.email, reason: "node_proof_missing" },
        { login: w.mona.email, reason: "node_proof_invalid" },
      ]),
    );
    expect(failed.every((e) => e.who === w.mona.person_id && e.node === phone.node.node_id)).toBe(
      true,
    );
    // The signature is nowhere in the log.
    const sig = (await nodeProofFor(w.s, stranger, phone.node.node_id)).sig;
    expect(JSON.stringify(auditAll(w))).not.toContain(sig);
  });

  it("2. the holder switches: a proof by the node's key binds it to the new person and ends the old sessions", async () => {
    const w = await sfWorld();
    const phone = await holder(w);
    const oldToken = phone.token;
    const second = await phone.server.app.request("/api/session", {
      headers: { Authorization: `Bearer ${oldToken}` },
    });
    expect(second.status).toBe(200);

    const res = await signInOn(w, w.mona, phone, await proofOfPhone(w, phone));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ person_id: w.mona.person_id, node_id: phone.node.node_id });
    expect(boundTo(w, phone.node.node_id)).toBe(w.mona.person_id);
    expect(w.s.runtime.authority.getNode(phone.node.node_id)?.actor_id).toBe(w.mona.person_id);

    // The previous person's token ends, the new one lives (one session on the device).
    expect((await phone.fetch("/api/session")).status).toBe(401);
    expect(liveSessions(w, phone.node.node_id)).toBe(1);

    // Mona's phone pushes as Mona: signed by the node, accepted.
    phone.node.signIn(w.mona.person_id);
    const mona = clientFor(w.s, phone.node, {
      token: String(res.body.token),
      person_id: w.mona.person_id,
      role: "manager",
      site_ids: [mainSiteId(w.s)],
    });
    const wo = await mona.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: woPayload(mainSiteId(w.s), w.s.clock.now(), { title: "Mona's job" }),
    });
    const out = await mona.sync();
    expect(out.push?.accepted).toEqual([wo.op_id]);
  });

  it("3. the same person again needs no proof, and the proof is ignored", async () => {
    const w = await sfWorld();
    const phone = await holder(w);
    const owner = { email: "Hana Holder", password: "Hana Holder password 1" };
    const again = await signInOn(w, owner, phone);
    expect(again.status).toBe(200);
    // …and with a proof that is garbage: not a re-bind, never refused.
    const garbage = await signInOn(w, owner, phone, { at: "now", sig: 7 });
    expect(garbage.status).toBe(200);
    // A sign-in back to the same person keeps their other sessions.
    expect((await phone.fetch("/api/session")).status).toBe(200);
  });

  it("4. a new node needs no proof", async () => {
    const w = await sfWorld();
    const device = await newDevice();
    const res = await signIn(w, w.mona, device, { nodeProof: false });
    expect(res.status).toBe(200);
    expect(boundTo(w, device.node_id)).toBe(w.mona.person_id);
  });

  it("5. the window is 600 000 ms either way, and no more", async () => {
    const w = await sfWorld();
    const phone = await holder(w);
    const now = w.s.clock.now();
    for (const at of [now + WINDOW + 1, now - WINDOW - 1]) {
      const res = await signInOn(w, w.mona, phone, await proofOfPhone(w, phone, { at }));
      expect(res.status, String(at)).toBe(403);
      expect(res.body).toEqual({ error: "node_proof_invalid" });
    }
    expect(boundTo(w, phone.node.node_id)).toBe(phone.person_id);
    // the edge is inside
    const edge = await signInOn(
      w,
      w.mona,
      phone,
      await proofOfPhone(w, phone, { at: now - WINDOW }),
    );
    expect(edge.status).toBe(200);
    const upper = await signInOn(
      w,
      { email: "Hana Holder", password: "Hana Holder password 1" },
      phone,
      await proofOfPhone(w, phone, { at: now + WINDOW }),
    );
    expect(upper.status).toBe(200);
  });

  it("5b. a proof that is not { at: integer, sig: string } is 403, and a null one too", async () => {
    const w = await sfWorld();
    const phone = await holder(w);
    const good = await proofOfPhone(w, phone);
    for (const bad of [
      null,
      "proof",
      [],
      {},
      { at: good.at },
      { sig: good.sig },
      { at: String(good.at), sig: good.sig },
      { at: good.at + 0.5, sig: good.sig },
      { at: good.at, sig: 12 },
      { at: good.at, sig: "not base64 !!" },
      { at: good.at, sig: "" },
    ]) {
      const res = await signInOn(w, w.mona, phone, bad);
      expect(res.status, JSON.stringify(bad)).toBe(403);
      expect(res.body).toEqual({ error: "node_proof_invalid" });
    }
    expect(boundTo(w, phone.node.node_id)).toBe(phone.person_id);
  });

  it("6. a proof by the node's key over another node id is 403", async () => {
    const w = await sfWorld();
    const phone = await holder(w);
    const other = await holder(w, "Otto Other");
    const over = await nodeProofFor(w.s, phone.node.keys, other.node.node_id);
    const res = await signInOn(w, w.mona, phone, over);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "node_proof_invalid" });
    // and the other node's own proof does not carry over to this one
    const theirs = await proofOfPhone(w, other);
    expect((await signInOn(w, w.mona, phone, theirs)).status).toBe(403);
    expect(boundTo(w, phone.node.node_id)).toBe(phone.person_id);
  });

  it("6b. a proof by the node's key made for another server (its instance id) is 403", async () => {
    const w = await sfWorld();
    const phone = await holder(w);
    const elsewhere = await nodeProofFor(w.s, phone.node.keys, phone.node.node_id, {
      instanceId: "01J0OTHERSERVER00000000000",
    });
    const res = await signInOn(w, w.mona, phone, elsewhere);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "node_proof_invalid" });
    expect(boundTo(w, phone.node.node_id)).toBe(phone.person_id);
    // The same proof made for this server holds.
    expect((await signInOn(w, w.mona, phone, await proofOfPhone(w, phone))).status).toBe(200);
  });

  it("a node of a person who was removed from it (null) counts as another person", async () => {
    const w = await sfWorld();
    const device = await newDevice();
    expect((await signIn(w, w.tom, device)).status).toBe(200);
    w.s.runtime.db.run("UPDATE node SET person_id = NULL WHERE id = $id", { id: device.node_id });
    const without = await signIn(w, w.mona, device, { nodeProof: false });
    expect(without.status).toBe(426);
    expect((await signIn(w, w.mona, device)).status).toBe(200);
  });

  it("the old app (no proof) still signs in on a new node and back to its own person; switching asks it to update", async () => {
    const w = await sfWorld();
    const device = await newDevice();
    expect((await signIn(w, w.tom, device, { nodeProof: false })).status).toBe(200);
    expect((await signIn(w, w.tom, device, { nodeProof: false })).status).toBe(200);
    const res = await signIn(w, w.mona, device, { nodeProof: false });
    expect(res.status).toBe(426);
    expect(res.body).toMatchObject(TOO_OLD);
    expect(boundTo(w, device.node_id)).toBe(w.tom.person_id);
  });
});

describe("7. the other ways a session is opened (contracts §128.3)", () => {
  it("/api/pair: no proof 426 (the invite stays unused), another key's 403, the holder's 200", async () => {
    const w = await sfWorld();
    const phone = await holder(w);
    const invite = await w.s.runtime.createInvite(w.mona.person_id, 3_600_000);
    const pair = (proof?: unknown) =>
      call(w, "POST", "/api/pair", {
        code: invite.code,
        node: nodeOf(phone),
        ...(proof === undefined ? {} : { node_proof: proof }),
      });

    const none = await pair();
    expect(none.status).toBe(426);
    expect(none.body).toMatchObject(TOO_OLD);
    const forged = await pair(await nodeProofFor(w.s, await generateKeyPair(), phone.node.node_id));
    expect(forged.status).toBe(403);
    expect(forged.body).toEqual({ error: "node_proof_invalid" });
    expect(boundTo(w, phone.node.node_id)).toBe(phone.person_id);
    const pairFailed = auditAll(w, "pair_failed").map((e) => e.detail);
    expect(pairFailed).toEqual(
      expect.arrayContaining([
        { error: "client_too_old", reason: "node_proof_missing" },
        { error: "node_proof_invalid", reason: "node_proof_invalid" },
      ]),
    );

    // The invite was not spent by the refusals.
    const ok = await pair(await proofOfPhone(w, phone));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ person_id: w.mona.person_id });
    expect(boundTo(w, phone.node.node_id)).toBe(w.mona.person_id);
    expect((await phone.fetch("/api/session")).status).toBe(401);
  });

  it("/api/sign-in/factor: the step carries the proof; a refusal spends no code", async () => {
    const w = await sfWorld();
    const phone = await holder(w);
    const { secret } = enrolDirect(w, w.mona.person_id);
    const step = await signInOn(w, w.mona, phone, await proofOfPhone(w, phone));
    expect(step.body.step).toBe("second_factor");
    const token = factorToken(step);
    const factor = async (proof?: unknown) =>
      call(w, "POST", "/api/sign-in/factor", {
        factor_token: token,
        code: freshCode(w, secret),
        ...(proof === undefined ? {} : { node_proof: proof }),
      });

    const none = await factor();
    expect(none.status).toBe(426);
    expect(none.body).toMatchObject(TOO_OLD);
    const forged = await factor(
      await nodeProofFor(w.s, await generateKeyPair(), phone.node.node_id),
    );
    expect(forged.status).toBe(403);
    expect(forged.body).toEqual({ error: "node_proof_invalid" });
    expect(boundTo(w, phone.node.node_id)).toBe(phone.person_id);
    // the same half session still works: nothing was spent
    const ok = await factor(await proofOfPhone(w, phone));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ person_id: w.mona.person_id });
    expect(boundTo(w, phone.node.node_id)).toBe(w.mona.person_id);
    expect((await phone.fetch("/api/session")).status).toBe(401);
    const reasons = auditAll(w, "sign_in_failed").map(
      (e) => (e.detail as { reason?: string }).reason,
    );
    expect(reasons).toEqual(expect.arrayContaining(["node_proof_missing", "node_proof_invalid"]));
  });

  it("/api/sign-in/enroll/confirm: the same, and a refusal does not finish the set-up", async () => {
    const w = await sfWorld();
    w.s.runtime.secondFactor.setPolicy("everyone");
    const phone = await holder(w);
    // the holder herself has a factor, so only Mona is made to enrol
    enrolDirect(w, phone.person_id);
    const step = await signInOn(w, w.mona, phone, await proofOfPhone(w, phone));
    expect(step.body.step).toBe("enroll");
    const token = factorToken(step);
    const set = await call(w, "POST", "/api/sign-in/enroll", { factor_token: token });
    const secret = String(set.body.secret);
    const confirm = async (proof?: unknown) =>
      call(w, "POST", "/api/sign-in/enroll/confirm", {
        factor_token: token,
        code: codeAt(w, secret),
        ...(proof === undefined ? {} : { node_proof: proof }),
      });

    const none = await confirm();
    expect(none.status).toBe(426);
    expect(none.body).toMatchObject(TOO_OLD);
    const forged = await confirm(
      await nodeProofFor(w.s, await generateKeyPair(), phone.node.node_id),
    );
    expect(forged.status).toBe(403);
    expect(forged.body).toEqual({ error: "node_proof_invalid" });
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(false);
    expect(boundTo(w, phone.node.node_id)).toBe(phone.person_id);

    const ok = await confirm(await proofOfPhone(w, phone));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ person_id: w.mona.person_id });
    expect(w.s.runtime.secondFactor.has(w.mona.person_id)).toBe(true);
    expect(boundTo(w, phone.node.node_id)).toBe(w.mona.person_id);
  });

  it("/api/sso/finish: a flow without proof is 426, with another key's 403 (both fail the flow), with the holder's 200", async () => {
    const issuer = "https://idp.plant.example/realms/plant";
    const clock = new testkit.ManualClock(Date.UTC(2026, 9, 4, 12, 0, 0));
    const idp = createFakeIdp({
      issuer,
      alg: "RS256",
      clientId: "lkup-client",
      clientSecret: "s3cr3t",
      now: () => clock.now(),
    });
    const w = await sfWorld({
      server: { clock, sso: { fetch: (input, init) => idp.fetch(input, init) } },
    });
    const actor = { person_id: w.admin.person_id, node_id: w.admin.node.node_id, ip: "10.0.0.5" };
    const saved = await w.s.runtime.sso.saveProvider(
      {
        name: "Plant SSO",
        issuer,
        client_id: "lkup-client",
        client_secret: "s3cr3t",
        redirect_base: "https://cmms.plant.example:8434",
        enabled: true,
      },
      actor,
    );
    expect(saved.ok).toBe(true);

    const device: Device = await newDevice();
    expect((await signIn(w, w.tom, device)).status).toBe(200);
    const identity: FakeIdentity = {
      sub: "sub-mona",
      email: w.mona.email,
      email_verified: true,
      name: w.mona.name,
    };
    /** A whole flow up to the ticket; the finish is the test's. */
    const flow = async () => {
      const tab_secret = randomToken();
      const started = await w.s.runtime.sso.start({
        node: device,
        tab_binding: ssoHash("tab", tab_secret),
        client: "web",
        origin: "https://cmms.plant.example:8434",
        ip: "10.0.0.5",
      });
      if (!started.ok) throw new Error(JSON.stringify(started));
      idp.queue(identity);
      const loc = new URL((await idp.fetch(started.authorize_url)).headers.get("location") ?? "");
      const cb = await w.s.runtime.sso.callback(
        {
          code: loc.searchParams.get("code") ?? undefined,
          state: loc.searchParams.get("state") ?? undefined,
          iss: loc.searchParams.get("iss") ?? undefined,
        },
        "10.0.0.5",
      );
      if (!cb.ok) throw new Error(`no ticket: ${cb.error}`);
      return (proof?: unknown) =>
        call(
          w,
          "POST",
          "/api/sso/finish",
          {
            flow_id: started.flow_id,
            ticket: cb.ticket,
            tab_secret,
            ...(proof === undefined ? {} : { node_proof: proof }),
          },
          { ip: "10.0.0.5" },
        );
    };

    const none = await (await flow())();
    expect(none.status).toBe(426);
    expect(none.body).toMatchObject(TOO_OLD);
    const forged = await (await flow())(
      await nodeProofFor(w.s, await generateKeyPair(), device.node_id),
    );
    expect(forged.status).toBe(403);
    expect(forged.body).toEqual({ error: "node_proof_invalid" });
    expect(boundTo(w, device.node_id)).toBe(w.tom.person_id);
    const failures = auditAll(w, "sso_sign_in_failed").map(
      (e) => (e.detail as { reason?: string }).reason,
    );
    expect(failures).toEqual(expect.arrayContaining(["node_proof_missing", "node_proof_invalid"]));

    const ok = await (await flow())(await proofOf(w, device));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ person_id: w.mona.person_id, node_id: device.node_id });
    expect(boundTo(w, device.node_id)).toBe(w.mona.person_id);
    expect(liveSessions(w, device.node_id)).toBe(1);
  });
});

describe("the callers of openSession that carry no proof cannot re-bind (contracts §128.3)", () => {
  it("a pair-request claim for a node another person holds by then re-binds nothing", async () => {
    const w = await sfWorld();
    const device = await newDevice("phone", "New phone");
    // The request is made while the node is unknown…
    const asked = await call(w, "POST", "/api/pair/request", { node: device, name: "Mona" });
    expect(asked.status).toBe(202);
    const ticket = { id: String(asked.body.request_id), token: String(asked.body.poll_token) };
    // …the node is paired by Tom meanwhile…
    expect((await signIn(w, w.tom, device, { nodeProof: false })).status).toBe(200);
    // …and an administrator approves the request for Mona: the claim would be a re-bind without proof.
    const approved = await w.admin.fetch(`/api/admin/pair-requests/${ticket.id}/approve`, {
      method: "POST",
      body: JSON.stringify({ person_id: w.mona.person_id }),
    });
    expect(approved.status).toBe(200);
    const claim = await call(w, "GET", `/api/pair/request/${ticket.id}`, undefined, {
      token: ticket.token,
    });
    expect(claim.status).toBe(403);
    expect(claim.body).toEqual({ error: "node_known" });
    expect(boundTo(w, device.node_id)).toBe(w.tom.person_id);
    expect(liveSessions(w, device.node_id)).toBe(1);
  });
});
