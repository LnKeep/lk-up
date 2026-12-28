// Contracts §51: the Addresses setting lives in config.json, the leaf is reissued when the SAN set
// changes (never the CA), the listener is handed the new material, a restart reads the setting.
import "reflect-metadata";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAddressBook, type TlsMaterial } from "./addresses.ts";
import { bootstrap, FILES, readConfig } from "./bootstrap.ts";
import { readSan, spkiFingerprint } from "./certs.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lkup-addr-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HOST = "plant-pc";
const LAN = ["192.168.1.20"];

async function open(dir: string, extraSansEnv: string[] = [], logs: string[] = []) {
  const boot = await bootstrap(dir, {
    hostname: HOST,
    lanIps: LAN,
    extraSans: extraSansEnv,
    log: (m) => logs.push(m),
  });
  return { boot, logs };
}

describe("createAddressBook (contracts §51)", () => {
  it("stores the list, reissues only the leaf, keeps the fingerprint; the same list changes nothing", async () => {
    const dir = tempDir();
    const { boot } = await open(dir);
    const caBefore = readFileSync(join(dir, FILES.caCert), "utf8");
    const leafBefore = readFileSync(join(dir, FILES.serverCert), "utf8");
    const applied: TlsMaterial[] = [];
    const book = createAddressBook({
      dataDir: dir,
      instanceId: boot.instanceId,
      hostname: HOST,
      lanIps: LAN,
      initial: boot,
      applyTls: async (tls) => {
        applied.push(tls);
      },
    });
    expect(book.readout()).toMatchObject({
      extra_sans: [],
      extra_sans_env: [],
      extra_sans_invalid: [],
      certificate_pending: false,
      certificate_not_after: boot.leafNotAfter.getTime(),
    });
    expect(book.readout().san).toEqual(boot.san);

    const res = await book.setExtraSans([" CMMS.tail1234.ts.net ", "100.101.1.2"]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("unreachable");
    expect(res.reissued).toBe(true);
    expect(res.readout.extra_sans).toEqual(["cmms.tail1234.ts.net", "100.101.1.2"]);
    expect(readConfig(join(dir, FILES.config)).extra_sans).toEqual([
      "cmms.tail1234.ts.net",
      "100.101.1.2",
    ]);
    // The listener gets the new leaf; until it says so, the readout is pending with the old SAN.
    expect(res.readout.certificate_pending).toBe(true);
    expect(res.readout.san).toEqual(boot.san);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const after = book.readout();
    expect(after.certificate_pending).toBe(false);
    expect(after.san).toContainEqual({ type: "dns", value: "cmms.tail1234.ts.net" });
    expect(after.san).toContainEqual({ type: "ip", value: "100.101.1.2" });
    expect(applied).toHaveLength(1);
    expect(applied[0]?.certChainPem.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);

    const leafAfter = readFileSync(join(dir, FILES.serverCert), "utf8");
    expect(leafAfter).not.toBe(leafBefore);
    expect(readSan(leafAfter)).toContainEqual({ type: "dns", value: "cmms.tail1234.ts.net" });
    expect(readFileSync(join(dir, FILES.caCert), "utf8")).toBe(caBefore);
    expect(await spkiFingerprint(caBefore)).toBe(boot.fingerprint);
    expect(after.certificate_not_after).toBeGreaterThan(0);

    // The same list again (another order, another case): nothing reissued, nothing applied.
    const again = await book.setExtraSans(["100.101.1.2", "cmms.TAIL1234.ts.net"]);
    expect(again.ok && again.reissued).toBe(false);
    expect(applied).toHaveLength(1);
    expect(readFileSync(join(dir, FILES.serverCert), "utf8")).toBe(leafAfter);

    // Removing everything reissues again, back to the built-in set.
    const cleared = await book.setExtraSans([]);
    expect(cleared.ok && cleared.reissued).toBe(true);
    expect(readConfig(join(dir, FILES.config)).extra_sans).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(book.readout().san).toEqual(boot.san);
  });

  it("refuses an invalid entry or too many, storing nothing", async () => {
    const dir = tempDir();
    const { boot } = await open(dir);
    const leaf = readFileSync(join(dir, FILES.serverCert), "utf8");
    const book = createAddressBook({
      dataDir: dir,
      instanceId: boot.instanceId,
      hostname: HOST,
      lanIps: LAN,
      initial: boot,
    });
    expect(await book.setExtraSans(["ok.lan", "https://not-a-host", "bad host"])).toEqual({
      ok: false,
      error: "invalid_address",
      invalid: ["https://not-a-host", "bad host"],
    });
    const many = Array.from({ length: 21 }, (_, i) => `h${i}.lan`);
    expect(await book.setExtraSans(many)).toEqual({
      ok: false,
      error: "too_many",
      invalid: ["h20.lan"],
    });
    expect(readConfig(join(dir, FILES.config)).extra_sans).toBeUndefined();
    expect(readFileSync(join(dir, FILES.serverCert), "utf8")).toBe(leaf);
    expect(book.readout().extra_sans).toEqual([]);
  });

  it("LKUP_EXTRA_SANS joins the set at start, invalid ones are logged and reported, and a restart keeps the setting", async () => {
    const dir = tempDir();
    const logs: string[] = [];
    const { boot } = await open(dir, ["host.docker.internal", "not a host", "10.0.0.9"], logs);
    expect(boot.extraSansEnv).toEqual(["host.docker.internal", "not a host", "10.0.0.9"]);
    expect(boot.extraSansInvalid).toEqual(["not a host"]);
    expect(logs.some((m) => m.includes('ignoring extra address "not a host"'))).toBe(true);
    expect(boot.san).toContainEqual({ type: "dns", value: "host.docker.internal" });
    expect(boot.san).toContainEqual({ type: "ip", value: "10.0.0.9" });

    const book = createAddressBook({
      dataDir: dir,
      instanceId: boot.instanceId,
      hostname: HOST,
      lanIps: LAN,
      initial: boot,
    });
    expect(book.readout().extra_sans_invalid).toEqual(["not a host"]);
    const res = await book.setExtraSans(["cmms.plant.lan"]);
    expect(res.ok && res.reissued).toBe(true);
    // No listener hook: applied at once, both sources in the served set.
    expect(book.readout().certificate_pending).toBe(false);
    expect(book.readout().san.map((e) => e.value)).toEqual(
      expect.arrayContaining(["host.docker.internal", "10.0.0.9", "cmms.plant.lan"]),
    );

    // A restart with the same environment reads the setting from config.json and reissues nothing.
    const restarted = await open(dir, ["host.docker.internal", "not a host", "10.0.0.9"]);
    expect(restarted.boot.leafReissued).toBe(false);
    expect(restarted.boot.extraSans).toEqual(["cmms.plant.lan"]);
    expect(restarted.boot.san.map((e) => e.value)).toContain("cmms.plant.lan");
    // Without the environment's names the leaf is reissued without them; the setting stays.
    const without = await open(dir);
    expect(without.boot.leafReissued).toBe(true);
    expect(without.boot.san.map((e) => e.value)).not.toContain("host.docker.internal");
    expect(without.boot.san.map((e) => e.value)).toContain("cmms.plant.lan");
    expect(without.boot.fingerprint).toBe(boot.fingerprint);
  });

  it("a listener that fails to swap leaves the new leaf on disk and the readout not pending", async () => {
    const dir = tempDir();
    const logs: string[] = [];
    const { boot } = await open(dir);
    const book = createAddressBook({
      dataDir: dir,
      instanceId: boot.instanceId,
      hostname: HOST,
      lanIps: LAN,
      initial: boot,
      applyTls: async () => {
        throw new Error("port busy");
      },
      log: (m) => logs.push(m),
    });
    const res = await book.setExtraSans(["cmms.plant.lan"]);
    expect(res.ok && res.reissued).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(book.readout().certificate_pending).toBe(false);
    expect(book.readout().san).toEqual(boot.san);
    expect(logs.some((m) => m.includes("not served yet") && m.includes("port busy"))).toBe(true);
    expect(readSan(readFileSync(join(dir, FILES.serverCert), "utf8"))).toContainEqual({
      type: "dns",
      value: "cmms.plant.lan",
    });
  });

  it("follows the computer's new address: the old one leaves, the extra names and the CA stay (contracts §200)", async () => {
    const dir = tempDir();
    const { boot } = await open(dir, ["host.docker.internal"]);
    const caBefore = readFileSync(join(dir, FILES.caCert), "utf8");
    const applied: TlsMaterial[] = [];
    const book = createAddressBook({
      dataDir: dir,
      instanceId: boot.instanceId,
      hostname: HOST,
      lanIps: LAN,
      initial: boot,
      applyTls: async (tls) => {
        applied.push(tls);
      },
    });
    await book.setExtraSans(["cmms.plant.lan"]);

    const moved = await book.setLanIps(["10.0.0.7"]);
    expect(moved.certificate_pending).toBe(false);
    const values = moved.san.map((e) => e.value);
    expect(values).toEqual(
      expect.arrayContaining(["10.0.0.7", "127.0.0.1", HOST, "cmms.plant.lan"]),
    );
    expect(values).toContain("host.docker.internal");
    expect(values).not.toContain("192.168.1.20");
    expect(moved.extra_sans).toEqual(["cmms.plant.lan"]);
    expect(applied).toHaveLength(2);
    expect(readSan(readFileSync(join(dir, FILES.serverCert), "utf8"))).toEqual(moved.san);
    expect(readFileSync(join(dir, FILES.caCert), "utf8")).toBe(caBefore);

    // The same addresses again: nothing reissued. A later setting keeps the new address.
    await book.setLanIps(["10.0.0.7"]);
    expect(applied).toHaveLength(2);
    await book.setExtraSans([]);
    await book.setLanIps(["10.0.0.7"]);
    expect(book.readout().san.map((e) => e.value)).toContain("10.0.0.7");
    expect(book.readout().san.map((e) => e.value)).not.toContain("cmms.plant.lan");
  });

  it("never swaps the listener twice at once", async () => {
    const dir = tempDir();
    const { boot } = await open(dir);
    let running = 0;
    let most = 0;
    const book = createAddressBook({
      dataDir: dir,
      instanceId: boot.instanceId,
      hostname: HOST,
      lanIps: LAN,
      initial: boot,
      applyTls: async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
      },
    });
    await Promise.all([
      book.setExtraSans(["cmms.plant.lan"]),
      book.setLanIps(["10.0.0.7"]),
      book.setLanIps(["10.0.0.8"]),
    ]);
    expect(most).toBe(1);
    expect(book.readout().san.map((e) => e.value)).toEqual(
      expect.arrayContaining(["10.0.0.8", "cmms.plant.lan"]),
    );
  });
});
