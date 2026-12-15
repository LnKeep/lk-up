// Contracts §51: the Apple profile parses as a plist (`plutil -lint` when this is a Mac, a
// structural check otherwise), carries the CA DER, the identifiers and deterministic UUIDs.
import "reflect-metadata";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createCa } from "./certs.ts";
import { buildTrustProfile, pemToDer, profileUuid, TRUST_PROFILE_FILE } from "./trust-profile.ts";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

function hasPlutil(): boolean {
  if (process.platform !== "darwin") return false;
  const probe = spawnSync("plutil", ["-help"], { encoding: "utf8" });
  return probe.error === undefined;
}

describe("buildTrustProfile", () => {
  it("is a plist with the root payload, the CA DER, the identifiers and stable UUIDs", async () => {
    const ca = await createCa(ID);
    const profile = buildTrustProfile({
      caPem: ca.certPem,
      instanceId: ID,
      displayName: "LineKeeper Up — Rancho Plant <A&B>",
    });
    expect(profile.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist')).toBe(
      true,
    );
    expect(profile).toContain(
      "<key>PayloadType</key>\n\t\t\t<string>com.apple.security.root</string>",
    );
    expect(profile).toContain("<key>PayloadType</key>\n\t<string>Configuration</string>");
    expect(profile).toContain(`<string>net.linekeeper.up.ca.${ID}</string>`);
    expect(profile).toContain(`<string>net.linekeeper.up.ca.${ID}.root</string>`);
    expect(profile).toContain("<string>LineKeeper Up — Rancho Plant &lt;A&amp;B&gt;</string>");
    expect(profile).toContain("<key>PayloadVersion</key>\n\t<integer>1</integer>");
    expect(profile).not.toContain("PRIVATE KEY");

    // The <data> is the DER of the CA: decoded, it is the certificate's bytes.
    const data = /<data>\n([\s\S]*?)\n\t\t\t<\/data>/.exec(profile)?.[1] ?? "";
    expect(data.length).toBeGreaterThan(0);
    const der = Buffer.from(data.replace(/\s+/g, ""), "base64");
    expect(new Uint8Array(der)).toEqual(pemToDer(ca.certPem));
    expect(der[0]).toBe(0x30); // a DER SEQUENCE
    expect(data.split("\n").every((line) => line.replace(/^\t+/, "").length <= 76)).toBe(true);

    // Deterministic: the same instance gives the same profile; another instance, other UUIDs.
    const again = buildTrustProfile({
      caPem: ca.certPem,
      instanceId: ID,
      displayName: "LineKeeper Up — Rancho Plant <A&B>",
    });
    expect(again).toBe(profile);
    const uuidRe = /^[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/;
    expect(profileUuid(ID, "root")).toMatch(uuidRe);
    expect(profileUuid(ID, "profile")).toMatch(uuidRe);
    expect(profileUuid(ID, "root")).not.toBe(profileUuid(ID, "profile"));
    expect(profileUuid("01ARZ3NDEKTSV4RRFFQ69G5FAW", "root")).not.toBe(profileUuid(ID, "root"));
    expect(profile).toContain(profileUuid(ID, "root"));
    expect(profile).toContain(profileUuid(ID, "profile"));
    expect(TRUST_PROFILE_FILE).toBe("lkup-ca.mobileconfig");
  });

  it("parses with plutil on a Mac (structural check elsewhere)", async () => {
    const ca = await createCa(ID);
    const profile = buildTrustProfile({ caPem: ca.certPem, instanceId: ID, displayName: "x" });
    if (hasPlutil()) {
      const lint = spawnSync("plutil", ["-lint", "-"], { input: profile, encoding: "utf8" });
      expect(lint.status, lint.stdout + lint.stderr).toBe(0);
      expect(lint.stdout).toContain("OK");
      const extract = (keyPath: string): string => {
        const res = spawnSync("plutil", ["-extract", keyPath, "raw", "-o", "-", "-"], {
          input: profile,
          encoding: "utf8",
        });
        expect(res.status, `${keyPath}: ${res.stderr}`).toBe(0);
        return res.stdout.trim();
      };
      expect(extract("PayloadType")).toBe("Configuration");
      expect(extract("PayloadIdentifier")).toBe(`net.linekeeper.up.ca.${ID}`);
      expect(extract("PayloadContent.0.PayloadType")).toBe("com.apple.security.root");
      expect(Buffer.from(extract("PayloadContent.0.PayloadContent"), "base64")).toEqual(
        Buffer.from(pemToDer(ca.certPem)),
      );
    } else {
      // Every opened tag is closed, in order.
      // (`<plist version="1.0">` has an attribute; the pattern must allow it or `</plist>` pops nothing.)
      const tags = [
        ...profile.matchAll(/<(\/?)(dict|array|plist|data|string|key|integer)(?:\s[^>]*)?>/g),
      ];
      const stack: string[] = [];
      for (const [, close, tag] of tags) {
        if (close === "/") expect(stack.pop()).toBe(tag);
        else stack.push(tag ?? "");
      }
      expect(stack).toEqual([]);
    }
  });

  it("pemToDer refuses a PEM without a certificate", () => {
    expect(() => pemToDer("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----")).toThrow(
      /no certificate block/,
    );
  });
});
