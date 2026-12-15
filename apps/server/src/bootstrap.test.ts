import "reflect-metadata";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "@peculiar/x509";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap, FILES, readConfig } from "./bootstrap.ts";
import { buildSanEntries, isIssuedBy, readSan, sameSan } from "./certs.ts";
import { isUlid } from "./ulid.ts";

const FINGERPRINT = /^sha256:[A-Za-z0-9+/]{43}=$/;

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lkup-boot-"));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

async function independentFingerprint(caPem: string): Promise<string> {
  const spki = new X509Certificate(caPem).publicKey.rawData;
  const digest = await crypto.subtle.digest("SHA-256", spki);
  return `sha256:${Buffer.from(digest).toString("base64")}`;
}

describe("bootstrap", () => {
  it("creates the data dir layout, identity, keys and certificates on first run", async () => {
    const result = await bootstrap(dataDir, { hostname: "plant-pc", lanIps: ["10.0.0.5"] });

    expect(result.firstRun).toBe(true);
    expect(result.leafReissued).toBe(true);
    expect(isUlid(result.instanceId)).toBe(true);
    expect(result.legacyEpoch).toBeUndefined();
    expect(result.fingerprint).toMatch(FINGERPRINT);

    for (const sub of [
      "blobs",
      "backups/snapshots",
      "backups/journal",
      "backups/blobs",
      "models",
      "logs",
    ]) {
      expect(statSync(join(dataDir, sub)).isDirectory(), sub).toBe(true);
    }
    for (const file of Object.values(FILES)) {
      if (file !== FILES.database) {
        expect(statSync(join(dataDir, file)).isFile(), file).toBe(true);
      }
    }
    if (process.platform !== "win32") {
      for (const file of [FILES.instanceKey, FILES.caKey, FILES.serverKey, FILES.config]) {
        expect((statSync(join(dataDir, file)).mode & 0o777).toString(8), file).toBe("600");
      }
    }

    const config = readConfig(join(dataDir, FILES.config));
    expect(config.instance_id).toBe(result.instanceId);
    expect(config.epoch).toBeUndefined();

    const key = JSON.parse(readFileSync(join(dataDir, FILES.instanceKey), "utf8"));
    expect(key.alg).toBe("Ed25519");
    expect(key.private_jwk).toMatchObject({ kty: "OKP", crv: "Ed25519" });
    expect(key.private_jwk.d).toBeTypeOf("string");
    expect(key.public_jwk.d).toBeUndefined();
  });

  it("issues a leaf with the expected SANs, signed by the CA, and reports the CA SPKI fingerprint", async () => {
    const result = await bootstrap(dataDir, { hostname: "plant-pc", lanIps: ["10.0.0.5"] });
    const caPem = readFileSync(join(dataDir, FILES.caCert), "utf8");
    const leafPem = readFileSync(join(dataDir, FILES.serverCert), "utf8");

    const san = readSan(leafPem);
    expect(san).toEqual([
      { type: "dns", value: "plant-pc" },
      { type: "dns", value: "plant-pc.local" },
      { type: "dns", value: `${result.instanceId}.local` },
      { type: "ip", value: "127.0.0.1" },
      { type: "ip", value: "10.0.0.5" },
    ]);
    expect(sameSan(san, buildSanEntries("plant-pc", result.instanceId, ["10.0.0.5"]))).toBe(true);
    expect(await isIssuedBy(leafPem, caPem)).toBe(true);
    expect(await isIssuedBy(caPem, leafPem)).toBe(false);

    const leaf = new X509Certificate(leafPem);
    const ca = new X509Certificate(caPem);
    expect(leaf.issuer).toBe(ca.subject);
    expect(ca.subject).toContain(`LineKeeper Up Local CA ${result.instanceId}`);
    expect(result.fingerprint).toBe(await independentFingerprint(caPem));

    expect(result.tls.certChainPem.startsWith(leafPem.trim())).toBe(true);
    expect(result.tls.certChainPem.trim().endsWith(caPem.trim())).toBe(true);
    expect(result.tls.certChainPem.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
  });

  it("keeps identity, CA and leaf across restarts with the same addresses", async () => {
    const first = await bootstrap(dataDir, { hostname: "plant-pc", lanIps: ["10.0.0.5"] });
    const leafBefore = readFileSync(join(dataDir, FILES.serverCert), "utf8");
    const second = await bootstrap(dataDir, { hostname: "plant-pc", lanIps: ["10.0.0.5"] });

    expect(second.firstRun).toBe(false);
    expect(second.leafReissued).toBe(false);
    expect(second.instanceId).toBe(first.instanceId);
    expect(second.legacyEpoch).toBeUndefined();
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(readFileSync(join(dataDir, FILES.serverCert), "utf8")).toBe(leafBefore);
  });

  it("reissues only the leaf when the LAN addresses change", async () => {
    const before = await bootstrap(dataDir, { hostname: "plant-pc", lanIps: ["10.0.0.5"] });
    const caBefore = readFileSync(join(dataDir, FILES.caCert), "utf8");
    const leafBefore = readFileSync(join(dataDir, FILES.serverCert), "utf8");

    const after = await bootstrap(dataDir, {
      hostname: "plant-pc",
      lanIps: ["10.0.0.5", "192.168.1.20"],
    });
    expect(after.leafReissued).toBe(true);
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(readFileSync(join(dataDir, FILES.caCert), "utf8")).toBe(caBefore);
    const leafAfter = readFileSync(join(dataDir, FILES.serverCert), "utf8");
    expect(leafAfter).not.toBe(leafBefore);
    expect(readSan(leafAfter)).toContainEqual({ type: "ip", value: "192.168.1.20" });
    expect(await isIssuedBy(leafAfter, caBefore)).toBe(true);
  });

  it("reissues the leaf when it is about to expire", async () => {
    await bootstrap(dataDir, { hostname: "plant-pc", lanIps: ["10.0.0.5"] });
    const leafBefore = readFileSync(join(dataDir, FILES.serverCert), "utf8");
    const notAfter = new X509Certificate(leafBefore).notAfter;
    const nearExpiry = new Date(notAfter.getTime() - 10 * 86_400_000);
    const result = await bootstrap(dataDir, {
      hostname: "plant-pc",
      lanIps: ["10.0.0.5"],
      now: nearExpiry,
    });
    expect(result.leafReissued).toBe(true);
    expect(readFileSync(join(dataDir, FILES.serverCert), "utf8")).not.toBe(leafBefore);
  });

  it("refuses to run with ca.crt but no ca.key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lkup-boot-noca-"));
    try {
      await bootstrap(dir, { hostname: "h", lanIps: [] });
      rmSync(join(dir, FILES.caKey));
      await expect(bootstrap(dir, { hostname: "h", lanIps: [] })).rejects.toThrow(
        /ca\.key is missing/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
