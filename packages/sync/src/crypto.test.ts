import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ClientNode } from "./client.ts";
import {
  base64ToBytes,
  bytesToBase64,
  exportPrivateKeyB64,
  generateKeyPair,
  importKeyPair,
  nodeProofMessage,
  sha256Hex,
  signBytes,
  signOp,
  signReceipt,
  verifyBytes,
  verifyOp,
  verifyReceipt,
} from "./crypto.ts";
import { encodeHlc } from "./hlc.ts";
import type { UnsignedOp, UnsignedReceipt } from "./op.ts";
import { PolicyRegistry } from "./policy.ts";
import { mulberry32 } from "./prng.ts";
import { ulid } from "./ulid.ts";

const rng = mulberry32(11);
const NODE = ulid(1, rng.next);
const SERVER = ulid(2, rng.next);

const arbUnsignedOp: fc.Arbitrary<UnsignedOp> = fc.record({
  op_id: fc.constant(ulid(5, rng.next)),
  hlc: fc
    .integer({ min: 0, max: 10 ** 12 })
    .map((p) => encodeHlc({ physical: p, counter: 0, node_id: NODE })),
  node_id: fc.constant(NODE),
  actor_id: fc.constant(ulid(2, rng.next)),
  entity: fc.constantFrom("asset", "work_order", "comment"),
  entity_id: fc.constant(ulid(3, rng.next)),
  kind: fc.constantFrom("create", "update", "append", "retract", "delete"),
  payload: fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue(), { maxKeys: 6 }),
  schema_v: fc.integer({ min: 1, max: 5 }),
});

describe("Ed25519 signatures over ops and receipts", () => {
  it("sign/verify round-trips and any tampering is detected", async () => {
    const keys = await generateKeyPair();
    const other = await generateKeyPair();
    await fc.assert(
      fc.asyncProperty(arbUnsignedOp, async (unsigned) => {
        const op = await signOp(unsigned, keys.privateKey);
        expect(await verifyOp(op, keys.publicKey)).toBe(true);
        expect(await verifyOp(op, other.publicKey)).toBe(false);
        // tamper with each signed field in turn
        expect(await verifyOp({ ...op, actor_id: ulid(9, rng.next) }, keys.publicKey)).toBe(false);
        expect(await verifyOp({ ...op, schema_v: op.schema_v + 1 }, keys.publicKey)).toBe(false);
        expect(
          await verifyOp({ ...op, payload: { ...op.payload, injected: true } }, keys.publicKey),
        ).toBe(false);
        expect(await verifyOp({ ...op, sig: "not-base64!" }, keys.publicKey)).toBe(false);
      }),
      { numRuns: 60 },
    );
  });

  it("receipts are signed by the instance key and reject tampering with seq or result", async () => {
    const instance = await generateKeyPair();
    const unsigned: UnsignedReceipt = {
      op_id: ulid(5, rng.next),
      epoch_id: ulid(1, rng.next),
      server_seq: 42,
      content_hash: await sha256Hex("x"),
      result: { status: "accepted", assigned: { number: "WO-0001" } },
    };
    const receipt = await signReceipt(unsigned, instance.privateKey);
    expect(await verifyReceipt(receipt, instance.publicKey)).toBe(true);
    expect(await verifyReceipt({ ...receipt, server_seq: 43 }, instance.publicKey)).toBe(false);
    expect(
      await verifyReceipt(
        { ...receipt, result: { status: "accepted", assigned: { number: "WO-0002" } } },
        instance.publicKey,
      ),
    ).toBe(false);
    expect(
      await verifyReceipt({ ...receipt, result: { status: "rejected" } }, instance.publicKey),
    ).toBe(false);
  });

  it("keys export and import as base64 and still verify", async () => {
    const keys = await generateKeyPair();
    const priv = await exportPrivateKeyB64(keys.privateKey);
    const restored = await importKeyPair(keys.publicKeyB64, priv);
    expect(restored.publicKeyB64).toBe(keys.publicKeyB64);
    const op = await signOp(fc.sample(arbUnsignedOp, 1)[0] as UnsignedOp, restored.privateKey);
    expect(await verifyOp(op, keys.publicKey)).toBe(true);
    expect(base64ToBytes(keys.publicKeyB64)).toHaveLength(32);
  });

  it("base64 helpers round-trip arbitrary bytes and sha256 matches a known vector", async () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), (bytes) => {
        expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
      }),
      { numRuns: 200 },
    );
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("node proof (contracts §128.3)", () => {
  it("the message is the exact string over the server's instance id, the node id and the moment", () => {
    expect(
      nodeProofMessage("01J0SERVER0000000000000000", "01JABCDEFGHJKMNPQRSTVWXYZ0", 1234567890123),
    ).toBe(
      "lkup-node-proof/2\n01J0SERVER0000000000000000\n01JABCDEFGHJKMNPQRSTVWXYZ0\n1234567890123",
    );
  });

  it("a proof verifies with the node's public key on its server, and with nothing else", async () => {
    const keys = await generateKeyPair();
    const other = await generateKeyPair();
    const node = new ClientNode({
      node_id: NODE,
      keys,
      policies: new PolicyRegistry([], 1),
      clock: { now: () => 1_700_000_000_000.4 },
    });
    const proof = await node.nodeProof(SERVER);
    expect(proof.at).toBe(1_700_000_000_000);
    const message = nodeProofMessage(SERVER, NODE, proof.at);
    expect(await verifyBytes(keys.publicKey, message, proof.sig)).toBe(true);
    expect(await verifyBytes(other.publicKey, message, proof.sig)).toBe(false);
    expect(
      await verifyBytes(keys.publicKey, nodeProofMessage(SERVER, NODE, proof.at + 1), proof.sig),
    ).toBe(false);
    expect(
      await verifyBytes(
        keys.publicKey,
        nodeProofMessage(SERVER, ulid(9, rng.next), proof.at),
        proof.sig,
      ),
    ).toBe(false);
    // Another server's instance id: the same key, node and moment, and it does not verify.
    expect(
      await verifyBytes(
        keys.publicKey,
        nodeProofMessage(ulid(9, rng.next), NODE, proof.at),
        proof.sig,
      ),
    ).toBe(false);
    expect(await signBytes(keys.privateKey, message)).toBe(proof.sig);
  });
});
