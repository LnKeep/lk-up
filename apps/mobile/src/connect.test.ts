import { describe, expect, it } from "vitest";
import {
  compareFingerprint,
  formatConnectQr,
  normalizeInviteCode,
  parseConnectQr,
  pinnableFingerprint,
} from "./connect";

const CA = "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";
const LEAF = "sha256:uU0nuZNNPgilLlLX2n2r+sSE7+N6U4DukIj3rOLvzek=";

describe("parseConnectQr", () => {
  it("reads url, fp and id from the plant QR", () => {
    const text = `lkup://connect?url=${encodeURIComponent("https://192.168.1.20:8420")}&fp=${encodeURIComponent(CA)}&id=01J9ABCDEF`;
    expect(parseConnectQr(text)).toEqual({
      url: "https://192.168.1.20:8420",
      fingerprint: CA,
      instanceId: "01J9ABCDEF",
    });
  });

  it("accepts a QR with the url only and drops a trailing path", () => {
    expect(parseConnectQr("lkup://connect?url=https://plant.local:8420/")).toEqual({
      url: "https://plant.local:8420",
    });
  });

  it("accepts a bare https URL as a convenience", () => {
    expect(parseConnectQr(" https://10.0.0.5:8420/api/health ")).toEqual({
      url: "https://10.0.0.5:8420",
    });
  });

  it("rejects other schemes, hosts and malformed fingerprints", () => {
    expect(parseConnectQr("")).toBeNull();
    expect(parseConnectQr("hello")).toBeNull();
    expect(parseConnectQr("lkup://asset?url=https://x")).toBeNull();
    expect(parseConnectQr("lkup://connect")).toBeNull();
    expect(parseConnectQr("lkup://connect?url=ftp://x")).toBeNull();
    expect(parseConnectQr("lkup://connect?url=https://x&fp=sha1:abc")).toBeNull();
    expect(parseConnectQr("mailto:someone@example.com")).toBeNull();
  });

  it("reads the invite code of the invite QR, normalised to XXXX-XXXX", () => {
    const base = `lkup://connect?url=${encodeURIComponent("https://192.168.1.20:8420")}&fp=${encodeURIComponent(CA)}&id=01J9ABCDEF`;
    expect(parseConnectQr(`${base}&invite=ABCD-EFGH`)).toMatchObject({ invite: "ABCD-EFGH" });
    expect(parseConnectQr(`${base}&invite=abcdefgh`)).toMatchObject({ invite: "ABCD-EFGH" });
    expect(parseConnectQr(`${base}&invite=${encodeURIComponent(" ab cd - ef gh ")}`)).toMatchObject(
      { invite: "ABCD-EFGH" },
    );
    expect(parseConnectQr("lkup://connect?url=https://plant.local:8420&invite=2345-6723")).toEqual({
      url: "https://plant.local:8420",
      invite: "2345-6723",
    });
  });

  it("ignores an invalid invite rather than rejecting the QR", () => {
    for (const bad of ["", "ABC", "ABCD-EFG", "ABCD-EFGH-IJKL", "ABC1-EFGH", "ABCD_EFGH"]) {
      expect(parseConnectQr(`lkup://connect?url=https://plant.local:8420&invite=${bad}`)).toEqual({
        url: "https://plant.local:8420",
      });
    }
  });

  it("round-trips through formatConnectQr", () => {
    const qr = { url: "https://192.168.1.20:8420", fingerprint: CA, instanceId: "01J9ABCDEF" };
    expect(parseConnectQr(formatConnectQr(qr))).toEqual(qr);
    expect(parseConnectQr(formatConnectQr({ url: "https://plant.local:8420" }))).toEqual({
      url: "https://plant.local:8420",
    });
    const withInvite = { ...qr, invite: "ABCD-EFGH" };
    expect(formatConnectQr(withInvite)).toContain("&invite=ABCD-EFGH");
    expect(parseConnectQr(formatConnectQr(withInvite))).toEqual(withInvite);
  });
});

describe("normalizeInviteCode", () => {
  it("accepts base32 codes with or without the dash, any case, with spaces", () => {
    expect(normalizeInviteCode("ABCD-EFGH")).toBe("ABCD-EFGH");
    expect(normalizeInviteCode("abcdefgh")).toBe("ABCD-EFGH");
    expect(normalizeInviteCode("  smok admn ")).toBe("SMOK-ADMN");
    expect(normalizeInviteCode("2345-6723")).toBe("2345-6723");
  });

  it("is null for anything else", () => {
    expect(normalizeInviteCode(null)).toBeNull();
    expect(normalizeInviteCode(undefined)).toBeNull();
    expect(normalizeInviteCode("")).toBeNull();
    expect(normalizeInviteCode("ABCD-EFG")).toBeNull();
    expect(normalizeInviteCode("ABC1-EFGH")).toBeNull(); // 0, 1, 8, 9 are not base32
    expect(normalizeInviteCode("ABCD-EFGH-IJKL")).toBeNull();
  });
});

describe("compareFingerprint", () => {
  it("is unknown without an expectation", () => {
    expect(compareFingerprint([LEAF, CA], undefined)).toBe("unknown");
    expect(compareFingerprint([LEAF, CA], "")).toBe("unknown");
    expect(compareFingerprint([LEAF, CA], "   ")).toBe("unknown");
  });

  it("matches when the expected fingerprint is anywhere in the chain", () => {
    expect(compareFingerprint([LEAF, CA], CA)).toBe("match");
    expect(compareFingerprint([LEAF, CA], ` ${CA} `)).toBe("match");
    expect(compareFingerprint([CA], CA)).toBe("match");
  });

  it("flags a different fingerprint", () => {
    expect(compareFingerprint([LEAF, CA], LEAF.replace("uU0", "xxx"))).toBe("mismatch");
    expect(compareFingerprint([], CA)).toBe("mismatch");
  });
});

describe("pinnableFingerprint", () => {
  it("is the last (CA) fingerprint of the chain", () => {
    expect(pinnableFingerprint([LEAF, CA])).toBe(CA);
    expect(pinnableFingerprint([CA])).toBe(CA);
  });

  it("is null for an empty or malformed chain", () => {
    expect(pinnableFingerprint([])).toBeNull();
    expect(pinnableFingerprint([LEAF, "garbage"])).toBeNull();
  });
});
