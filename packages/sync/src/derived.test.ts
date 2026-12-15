import fc from "fast-check";
// Derived ids (contracts §38, §48): the same key and moment give the same ULID on every run, the
// time part is the moment, the random part follows the SHA-256 of the key (pinned here, so the
// server's synchronous hash — checked against this in its own tests — and the web's WebCrypto one
// agree), and the corrective's key names the answer.

import { describe, expect, it } from "vitest";
import {
  correctiveWorkOrderId,
  correctiveWorkOrderKey,
  derivedUlid,
  derivedUlidOf,
} from "./derived.ts";
import { isUlid, ulidTime } from "./ulid.ts";

describe("derived ids", () => {
  it("are stable, sort with their moment, and agree between the sync and the async hash", async () => {
    const key = "ool|WO1|item|OP1|work_order";
    const a = await derivedUlid(1_790_000_000_123, key);
    const b = await derivedUlid(1_790_000_000_123, key);
    expect(a).toBe(b);
    expect(a).toBe("01M3250V3VMDHM8HE6Z07TW2B5");
    expect(isUlid(a)).toBe(true);
    expect(ulidTime(a)).toBe(1_790_000_000_123);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    expect(derivedUlidOf(1_790_000_000_123, new Uint8Array(digest))).toBe(a);
    // another key or another moment: another id
    expect(await derivedUlid(1_790_000_000_123, `${key}|x`)).not.toBe(a);
    expect(await derivedUlid(1_790_000_000_124, key)).not.toBe(a);
    // a fractional or negative moment is clamped like the server does
    expect(await derivedUlid(-5.5, key)).toBe(await derivedUlid(0, key));
  });

  it("the corrective work order's id follows its answer", async () => {
    expect(correctiveWorkOrderKey("WO1", "g", "OP1")).toBe("ool|WO1|g|OP1|work_order");
    expect(await correctiveWorkOrderId("WO1", "g", "OP1", 1_790_000_000_000)).toBe(
      await derivedUlid(1_790_000_000_000, "ool|WO1|g|OP1|work_order"),
    );
  });

  it("property: a round's asset extends the corrective's key; the main asset (null) keeps the old one (contracts §62.4)", async () => {
    const part = fc.stringMatching(/^[0-9A-Z]{1,26}$/);
    await fc.assert(
      fc.asyncProperty(part, part, part, part, fc.nat(), async (wo, item, op, asset, at) => {
        const old = correctiveWorkOrderKey(wo, item, op);
        expect(correctiveWorkOrderKey(wo, item, op, null)).toBe(old);
        expect(await correctiveWorkOrderId(wo, item, op, at, null)).toBe(
          await correctiveWorkOrderId(wo, item, op, at),
        );
        const mine = correctiveWorkOrderKey(wo, item, op, asset);
        expect(mine).not.toBe(old);
        expect(mine).toBe(`ool|${wo}|${item}|${op}|${asset}|work_order`);
      }),
      { numRuns: 200 },
    );
  });
});
