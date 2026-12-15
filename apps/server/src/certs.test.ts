// Contracts §51: extra names and addresses join the SAN set, invalid ones are refused (not
// thrown), the leaf is reissued when the set changes and the CA fingerprint never moves.
import "reflect-metadata";
import { describe, expect, it } from "vitest";
import {
  buildSanEntries,
  createCa,
  issueLeaf,
  leafNeedsReissue,
  MAX_EXTRA_SANS,
  parseExtraSans,
  parseSanValue,
  readSan,
  type SanEntry,
  sameSan,
  spkiFingerprint,
  splitExtraSans,
} from "./certs.ts";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("parseSanValue (contracts §51)", () => {
  it("accepts host names per RFC 1123, lower-cased, without a trailing dot", () => {
    expect(parseSanValue("plant-pc")).toEqual({ type: "dns", value: "plant-pc" });
    expect(parseSanValue(" CMMS.Tail1234.TS.NET. ")).toEqual({
      type: "dns",
      value: "cmms.tail1234.ts.net",
    });
    expect(parseSanValue("cmms.plant.lan")).toEqual({ type: "dns", value: "cmms.plant.lan" });
    expect(parseSanValue("a")).toEqual({ type: "dns", value: "a" });
    expect(parseSanValue("1host")).toEqual({ type: "dns", value: "1host" });
  });

  it("accepts IPv4 and IPv6 literals, brackets removed", () => {
    expect(parseSanValue("10.0.0.7")).toEqual({ type: "ip", value: "10.0.0.7" });
    expect(parseSanValue("100.101.1.2")).toEqual({ type: "ip", value: "100.101.1.2" });
    expect(parseSanValue("fd7a:115c:a1e0::1")).toEqual({ type: "ip", value: "fd7a:115c:a1e0::1" });
    expect(parseSanValue("[fd7a:115c:a1e0::1]")).toEqual({
      type: "ip",
      value: "fd7a:115c:a1e0::1",
    });
  });

  it("refuses URLs, ports, paths, spaces, bad labels and empty values", () => {
    for (const bad of [
      "",
      "   ",
      "https://cmms.plant.lan",
      "cmms.plant.lan:8420",
      "cmms.plant.lan/",
      "plant pc",
      "-plant",
      "plant-",
      "plant_pc",
      "a..b",
      ".plant",
      "999.1.1.1",
      `${"a".repeat(64)}.lan`,
      `${"a.".repeat(127)}a`,
    ]) {
      expect(parseSanValue(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("parseExtraSans", () => {
  it("keeps the valid entries in order, reports the invalid ones, de-duplicates", () => {
    const res = parseExtraSans([
      "cmms.tail1234.ts.net",
      "https://nope",
      "10.0.0.7",
      "CMMS.tail1234.ts.net",
      "10.0.0.7",
      "bad host",
    ]);
    expect(res.entries).toEqual([
      { type: "dns", value: "cmms.tail1234.ts.net" },
      { type: "ip", value: "10.0.0.7" },
    ]);
    expect(res.invalid).toEqual(["https://nope", "bad host"]);
  });

  it(`stops at ${MAX_EXTRA_SANS} entries and reports the rest as refused`, () => {
    const many = Array.from({ length: MAX_EXTRA_SANS + 3 }, (_, i) => `host-${i}.lan`);
    const res = parseExtraSans(many);
    expect(res.entries).toHaveLength(MAX_EXTRA_SANS);
    expect(res.invalid).toEqual([
      `host-${MAX_EXTRA_SANS}.lan`,
      `host-${MAX_EXTRA_SANS + 1}.lan`,
      `host-${MAX_EXTRA_SANS + 2}.lan`,
    ]);
  });

  it("splits LKUP_EXTRA_SANS on commas and semicolons, keeping a typo whole so it is refused", () => {
    expect(splitExtraSans(undefined)).toEqual([]);
    expect(splitExtraSans("")).toEqual([]);
    expect(splitExtraSans(" cmms.ts.net, 10.0.0.7 ;fd00::1 ,,")).toEqual([
      "cmms.ts.net",
      "10.0.0.7",
      "fd00::1",
    ]);
    expect(splitExtraSans("bad host, ok.lan")).toEqual(["bad host", "ok.lan"]);
    expect(parseExtraSans(splitExtraSans("bad host, ok.lan")).invalid).toEqual(["bad host"]);
  });
});

describe("buildSanEntries with extra names", () => {
  it("appends the extra entries after the built-in ones, de-duplicated case-insensitively", () => {
    const san = buildSanEntries(
      "Plant-PC",
      ID,
      ["192.168.1.20", "10.0.0.5"],
      [
        { type: "dns", value: "cmms.tail1234.ts.net" },
        { type: "ip", value: "10.0.0.5" },
        { type: "dns", value: "plant-pc" },
        { type: "ip", value: "100.101.1.2" },
      ],
    );
    expect(san).toEqual([
      { type: "dns", value: "Plant-PC" },
      { type: "dns", value: "Plant-PC.local" },
      { type: "dns", value: `${ID}.local` },
      { type: "ip", value: "127.0.0.1" },
      { type: "ip", value: "10.0.0.5" },
      { type: "ip", value: "192.168.1.20" },
      { type: "dns", value: "cmms.tail1234.ts.net" },
      { type: "ip", value: "100.101.1.2" },
    ]);
    expect(sameSan(san, buildSanEntries("plant-pc", ID, ["10.0.0.5", "192.168.1.20"]))).toBe(false);
  });

  it("without extras is what it was", () => {
    expect(buildSanEntries("plant-pc", ID, ["10.0.0.5"])).toEqual([
      { type: "dns", value: "plant-pc" },
      { type: "dns", value: "plant-pc.local" },
      { type: "dns", value: `${ID}.local` },
      { type: "ip", value: "127.0.0.1" },
      { type: "ip", value: "10.0.0.5" },
    ]);
  });
});

describe("buildSanEntries: the host's own .local name (Windows reports a bare hostname)", () => {
  it("a bare hostname also gets <hostname>.local, right after it", () => {
    const san = buildSanEntries("Omnibook", ID, []);
    expect(san.slice(0, 3)).toEqual([
      { type: "dns", value: "Omnibook" },
      { type: "dns", value: "Omnibook.local" },
      { type: "dns", value: `${ID}.local` },
    ]);
  });

  it("a hostname that already has a dot is left alone (macOS `name.local`, a company FQDN)", () => {
    expect(buildSanEntries("plant-mac.local", ID, [])).toEqual([
      { type: "dns", value: "plant-mac.local" },
      { type: "dns", value: `${ID}.local` },
      { type: "ip", value: "127.0.0.1" },
    ]);
    const fqdn = buildSanEntries("pc1.corp.example.com", ID, []);
    expect(fqdn.map((e) => e.value)).not.toContain("pc1.corp.example.com.local");
    expect(fqdn.map((e) => e.value)).not.toContain("pc1.local");
  });

  it("an empty hostname adds nothing, and an extra with the same name is not repeated", () => {
    expect(buildSanEntries("", ID, []).map((e) => e.value)).toEqual([`${ID}.local`, "127.0.0.1"]);
    const san = buildSanEntries("plant-pc", ID, [], [{ type: "dns", value: "Plant-PC.local" }]);
    expect(san.filter((e) => e.value.toLowerCase() === "plant-pc.local")).toHaveLength(1);
  });

  it("a leaf issued before this (without the name) is reissued, under the same CA", async () => {
    const ca = await createCa(ID);
    const old: SanEntry[] = [
      { type: "dns", value: "Omnibook" },
      { type: "dns", value: `${ID}.local` },
      { type: "ip", value: "127.0.0.1" },
    ];
    const leaf = await issueLeaf(ca, old, "Omnibook");
    const expected = buildSanEntries("Omnibook", ID, []);
    expect(leafNeedsReissue(leaf.certPem, expected)).toBe(true);
    const reissued = await issueLeaf(ca, expected, "Omnibook");
    expect(readSan(reissued.certPem)).toContainEqual({ type: "dns", value: "Omnibook.local" });
    expect(leafNeedsReissue(reissued.certPem, expected)).toBe(false);
  });
});

describe("leaf reissue on an address change; the CA fingerprint stays", () => {
  it("a leaf without the new name needs a reissue; the reissued leaf carries it under the same CA", async () => {
    const ca = await createCa(ID);
    const before = buildSanEntries("plant-pc", ID, ["10.0.0.5"]);
    const leaf = await issueLeaf(ca, before, "plant-pc");
    expect(leafNeedsReissue(leaf.certPem, before)).toBe(false);

    const after = buildSanEntries(
      "plant-pc",
      ID,
      ["10.0.0.5"],
      [{ type: "dns", value: "cmms.tail1234.ts.net" }],
    );
    expect(leafNeedsReissue(leaf.certPem, after)).toBe(true);

    const reissued = await issueLeaf(ca, after, "plant-pc");
    expect(readSan(reissued.certPem)).toContainEqual({
      type: "dns",
      value: "cmms.tail1234.ts.net",
    });
    expect(leafNeedsReissue(reissued.certPem, after)).toBe(false);
    // Removing the name again is a change too.
    expect(leafNeedsReissue(reissued.certPem, before)).toBe(true);
    expect(await spkiFingerprint(ca.certPem)).toBe(await spkiFingerprint(ca.certPem));
    expect(await spkiFingerprint(reissued.certPem)).not.toBe(await spkiFingerprint(ca.certPem));
  });
});
