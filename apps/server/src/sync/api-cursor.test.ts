// The sealed cursors of the REST lists (contracts §123.5 (e), review of §123 M1): the module alone —
// a round trip, a changed byte, another resource, another filter set, another person, another
// instance key, a plain-JSON cursor of the older format. The lists' use of it is proved in
// `api-v1.cursor.test.ts`.

import { generateKeyPair } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import { CURSOR_KEY_INFO, type CursorBinding, CursorSealer } from "./api-cursor.ts";

const BINDING: CursorBinding = {
  resource: "requests",
  filter: "ac27a853b5be70b3",
  person: "01JA00000000000000000PERS1",
};
const BODY = { m: "all", e: "01JA00000000000000000EPOCH", s: 12, k: "01JA00000000000000000HIDDEN" };

const sealer = () => CursorSealer.fromSecret(Buffer.from("a secret of the instance"));

describe("a sealed cursor", () => {
  it("opens to the body it was made from, with the version, and only with its own binding", () => {
    const s = sealer();
    const cursor = s.seal(BODY, BINDING);
    expect(s.open(cursor, BINDING)).toEqual({ v: 2, ...BODY });
    // base64url, nothing of the body readable in it
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor).not.toContain(BODY.k);
    expect(Buffer.from(cursor, "base64url").toString("latin1")).not.toContain("HIDDEN");
    expect(() => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))).toThrow();
  });

  it("is new each time (a fresh nonce) and opens all the same", () => {
    const s = sealer();
    const a = s.seal(BODY, BINDING);
    const b = s.seal(BODY, BINDING);
    expect(a).not.toBe(b);
    expect(s.open(b, BINDING)).toEqual(s.open(a, BINDING));
  });

  it("does not open when a single byte of it is changed, whichever byte", () => {
    const s = sealer();
    const bytes = Buffer.from(s.seal(BODY, BINDING), "base64url");
    for (let i = 0; i < bytes.length; i++) {
      const copy = Buffer.from(bytes);
      copy[i] = (copy[i] as number) ^ 0x01;
      expect(s.open(copy.toString("base64url"), BINDING), `byte ${i}`).toBeNull();
    }
  });

  it("does not open for another resource, another filter set or another person", () => {
    const s = sealer();
    const cursor = s.seal(BODY, BINDING);
    expect(s.open(cursor, { ...BINDING, resource: "work-orders" })).toBeNull();
    expect(s.open(cursor, { ...BINDING, filter: "ac27a853b5be70b4" })).toBeNull();
    expect(s.open(cursor, { ...BINDING, person: "01JA00000000000000000PERS2" })).toBeNull();
    expect(s.open(cursor, BINDING)).not.toBeNull();
  });

  it("does not open under another instance's key, and does under the same secret again (a restart)", async () => {
    const mine = await CursorSealer.forInstance(await generateKeyPair());
    const theirs = await CursorSealer.forInstance(await generateKeyPair());
    const cursor = mine.seal(BODY, BINDING);
    expect(theirs.open(cursor, BINDING)).toBeNull();
    const key = await generateKeyPair();
    const before = await CursorSealer.forInstance(key);
    const after = await CursorSealer.forInstance(key);
    expect(after.open(before.seal(BODY, BINDING), BINDING)).toEqual({ v: 2, ...BODY });
  });

  it("is derived with the info of the section: another info is another key", () => {
    expect(CURSOR_KEY_INFO).toBe("lkup api cursor v2");
  });

  it("does not open for text that is not one: the plain JSON of the older cursors, a forgery, garbage", () => {
    const s = sealer();
    const plain = Buffer.from(
      JSON.stringify({ v: 1, m: "all", e: BODY.e, s: 12, k: BODY.k, f: BINDING.filter }),
      "utf8",
    ).toString("base64url");
    for (const raw of [
      plain,
      "",
      "%%%",
      "bm90IGpzb24",
      Buffer.from("{}").toString("base64url"),
      "A".repeat(10),
      "A".repeat(5000),
      Buffer.alloc(80, 2).toString("base64url"),
    ]) {
      expect(s.open(raw, BINDING), raw.slice(0, 20)).toBeNull();
    }
  });
});
