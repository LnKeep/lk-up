import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical.ts";
import {
  canonicalizeOp,
  canonicalizeReceipt,
  contentHash,
  isOpKind,
  type Op,
  stripServerFields,
} from "./op.ts";
import { mulberry32 } from "./prng.ts";
import { ulid } from "./ulid.ts";

/** Rebuilds objects with keys inserted in reverse order, recursively — same value, different order. */
function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    // Object.fromEntries defines own properties, so a "__proto__" key stays a key.
    return Object.fromEntries(
      Object.keys(record)
        .reverse()
        .map((k) => [k, reverseKeys(record[k])]),
    );
  }
  return value;
}

const rng = mulberry32(7);
const sampleOp: Op = {
  op_id: ulid(1000, rng.next),
  hlc: `0001700000000000-0000-${ulid(1, rng.next)}`.slice(3),
  node_id: ulid(1, rng.next),
  actor_id: ulid(2, rng.next),
  entity: "work_order",
  entity_id: ulid(3, rng.next),
  kind: "update",
  payload: { status: "in_progress", nested: { b: 1, a: [1, { z: 1, y: 2 }] } },
  schema_v: 1,
  sig: "ignored",
};

describe("canonical JSON", () => {
  it("is stable under key order at every level", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        expect(canonicalJson(reverseKeys(v))).toBe(canonicalJson(v));
      }),
      { numRuns: 500 },
    );
  });

  it("parses back to an equal value", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        // JSON has no -0; compare against the JSON round trip of the value
        expect(JSON.parse(canonicalJson(v))).toEqual(JSON.parse(JSON.stringify(v)));
      }),
      { numRuns: 300 },
    );
  });

  it("drops undefined members and rejects non-JSON values", () => {
    expect(canonicalJson({ b: undefined, a: 1 })).toBe('{"a":1}');
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ a: 10n })).toThrow(TypeError);
  });
});

describe("op canonical form and content hash", () => {
  it("never includes sig or server fields", () => {
    const withServer = {
      ...sampleOp,
      epoch_id: "E",
      server_seq: 5,
      content_hash: "h",
      result: { status: "accepted" as const },
    };
    const c = canonicalizeOp(withServer);
    expect(c).not.toContain('"sig"');
    expect(c).not.toContain("server_seq");
    expect(canonicalizeOp({ ...sampleOp, sig: "different" })).toBe(c);
    expect(stripServerFields(withServer)).toEqual(sampleOp);
  });

  it("content hash is a 64-char hex string, stable under payload key order", async () => {
    const h1 = await contentHash(sampleOp);
    const h2 = await contentHash({
      ...sampleOp,
      payload: reverseKeys(sampleOp.payload) as Record<string, unknown>,
    });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h2).toBe(h1);
    const h3 = await contentHash({ ...sampleOp, payload: { status: "on_hold" } });
    expect(h3).not.toBe(h1);
  });

  it("receipt canonical form excludes sig", () => {
    const c = canonicalizeReceipt({
      op_id: "o",
      epoch_id: "e",
      server_seq: 1,
      content_hash: "h",
      result: { status: "rejected", reason: "x" },
      sig: "s",
    });
    expect(c).toBe(
      '{"content_hash":"h","epoch_id":"e","op_id":"o","result":{"reason":"x","status":"rejected"},"server_seq":1}',
    );
  });

  it("recognises op kinds", () => {
    expect(isOpKind("append")).toBe(true);
    expect(isOpKind("upsert")).toBe(false);
  });
});
