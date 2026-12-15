import { describe, expect, it } from "vitest";
import {
  hashPassword,
  isValidPin,
  MIN_PASSWORD_LENGTH,
  passwordProblem,
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
  verifyPassword,
} from "./password.ts";

const STORED_FORMAT = /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/;

describe("password hashing (plan 5.5)", () => {
  it("stores scrypt$N$r$p$salt$hash with N=16384, r=8, p=1, 16-byte salt, 32-byte hash", async () => {
    expect([SCRYPT_N, SCRYPT_R, SCRYPT_P]).toEqual([16384, 8, 1]);
    const stored = await hashPassword("correct horse battery staple");
    expect(stored).toMatch(STORED_FORMAT);
    expect(await verifyPassword("correct horse battery staple", stored)).toBe(true);
    expect(await verifyPassword("correct horse battery stapl", stored)).toBe(false);
    // Two hashes of the same password differ (fresh salt) and both verify.
    const again = await hashPassword("correct horse battery staple");
    expect(again).not.toBe(stored);
    expect(await verifyPassword("correct horse battery staple", again)).toBe(true);
  });

  it("is a fixed function of password and salt (the vector pins the format for every runtime)", async () => {
    const salt = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    expect(await hashPassword("correct horse battery staple", salt)).toBe(
      "scrypt$16384$8$1$AQIDBAUGBwgJCgsMDQ4PEA$GRG7KT87gY3epRYtpKWgrsQx_aKTzU_0gxfVBWXFgWQ",
    );
  });

  it("verifies against the parameters inside the stored string, never against a foreign format", async () => {
    // A weaker hash written earlier stays verifiable: the parameters travel with it.
    const weak = "scrypt$1024$8$1$AQIDBAUGBwgJCgsMDQ4PEA$";
    const salt = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const { scryptSync } = await import("node:crypto");
    const key = scryptSync("pw", salt, 32, { N: 1024, r: 8, p: 1 });
    expect(await verifyPassword("pw", weak + Buffer.from(key).toString("base64url"))).toBe(true);
    for (const bad of [null, "", "plain", "bcrypt$x", "scrypt$0$8$1$AQ$AQ", "scrypt$3$8$1$AQ$AQ"]) {
      expect(await verifyPassword("pw", bad), String(bad)).toBe(false);
    }
  });

  it("applies the policy: at least 8 characters, at most 200; a PIN is 4–6 digits", () => {
    expect(MIN_PASSWORD_LENGTH).toBe(8);
    expect(passwordProblem("short")).toBe("too_short");
    expect(passwordProblem("long enough")).toBeNull();
    expect(passwordProblem("x".repeat(201))).toBe("too_long");
    expect(isValidPin("1234")).toBe(true);
    expect(isValidPin("123456")).toBe(true);
    expect(isValidPin("123")).toBe(false);
    expect(isValidPin("1234567")).toBe(false);
    expect(isValidPin("12a4")).toBe(false);
    expect(isValidPin(1234)).toBe(false);
  });
});
