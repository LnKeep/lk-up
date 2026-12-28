// `lkup trust` on Linux (contracts §197): the three stores through `io.run` — the system anchor
// (`install -m 0644` + `update-ca-certificates`), the Firefox policy file (merged, never overwritten)
// and the person's NSS database (`certutil`, `--user`); `--expect` against the CA's SPKI fingerprint;
// `uninstall`. The policy path and the NSS home come from the environment, so nothing here touches /etc.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addToFirefoxPolicy,
  anchorHoldsCa,
  removeFromFirefoxPolicy,
  spkiFingerprint,
} from "../src/commands/trust.ts";
import { type CommandRunner, type RunResult, runCli } from "../src/index.ts";
import { makeIo } from "./helpers.ts";

/** The throwaway test CA of apps/windows/src-tauri/src/test_ca.rs, and the fingerprint openssl computes. */
const CA_PEM = `-----BEGIN CERTIFICATE-----
MIIBpTCCAUugAwIBAgIUeLA3nkje5Hzp1TwXWuWVLSi7r8YwCgYIKoZIzj0EAwIw
IDEeMBwGA1UEAwwVTGluZUtlZXBlciBVcCB0ZXN0IENBMB4XDTI2MTAwNzAyNTIw
MloXDTM2MTAwNDAyNTIwMlowIDEeMBwGA1UEAwwVTGluZUtlZXBlciBVcCB0ZXN0
IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtLaJ4lAk3+1N1YfgVhUcW/LZ
50qdzvDVUg/nQFQZpJpqck9e2H0uzO/f0Z7BLvPibCnVc0VpplafTycltzs+zaNj
MGEwHQYDVR0OBBYEFEc3umyUwVgKHw15X9BoZip4PYO7MB8GA1UdIwQYMBaAFEc3
umyUwVgKHw15X9BoZip4PYO7MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQD
AgEGMAoGCCqGSM49BAMCA0gAMEUCIQCHVu6/ArTJ8V2xW7/bb1453HBnKExgsKMM
LukpCHJFywIgIyot+IT2LalvpwR/+LW3l72KSkpndYWQL1zd3iNAVkE=
-----END CERTIFICATE-----
`;
const CA_FINGERPRINT = "sha256:PLC+bbkwYqREd6hHWOkPDcmn+Ba7c1F6UKeGPQtFDpE=";
const DEBIAN_ANCHOR = "/usr/local/share/ca-certificates/lkup-ca.crt";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "lkup-trust-linux-"));
  dirs.push(dir);
  return dir;
}

function fakeRunner(
  present: string[],
  extra?: (command: string, args: string[]) => Partial<RunResult> | undefined,
) {
  const calls: string[][] = [];
  const run: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "sh" && args[0] === "-c") {
      const tool = args[1]?.replace("command -v ", "") ?? "";
      return { code: present.includes(tool) ? 0 : 1, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "", ...(extra?.(command, args) ?? {}) };
  };
  return { run, calls };
}

describe("the SPKI fingerprint and the policy edits (pure)", () => {
  it("computes the fingerprint the server and openssl compute", () => {
    expect(spkiFingerprint(CA_PEM)).toBe(CA_FINGERPRINT);
    expect(() => spkiFingerprint("not a certificate")).toThrow();
  });

  it("adds the anchor to Certificates.Install and keeps everything else", () => {
    const fresh = addToFirefoxPolicy(null, DEBIAN_ANCHOR);
    expect(fresh.ok && fresh.changed).toBe(true);
    if (!fresh.ok) throw new Error("unreachable");
    expect(JSON.parse(fresh.text)).toEqual({
      policies: { Certificates: { Install: [DEBIAN_ANCHOR] } },
    });
    const existing = JSON.stringify({
      policies: {
        DisableTelemetry: true,
        Certificates: { ImportEnterpriseRoots: true, Install: ["/etc/other.crt"] },
      },
    });
    const merged = addToFirefoxPolicy(existing, DEBIAN_ANCHOR);
    if (!merged.ok) throw new Error("unreachable");
    expect(JSON.parse(merged.text)).toEqual({
      policies: {
        DisableTelemetry: true,
        Certificates: { ImportEnterpriseRoots: true, Install: ["/etc/other.crt", DEBIAN_ANCHOR] },
      },
    });
    const same = addToFirefoxPolicy(merged.text, DEBIAN_ANCHOR);
    expect(same.ok && !same.changed).toBe(true);
    expect(addToFirefoxPolicy("{ nope", DEBIAN_ANCHOR)).toEqual({
      ok: false,
      reason: "the policy file is not valid JSON",
    });
    expect(addToFirefoxPolicy("[]", DEBIAN_ANCHOR)).toEqual({
      ok: false,
      reason: "the policy file is not a JSON object",
    });
    const removed = removeFromFirefoxPolicy(merged.text, DEBIAN_ANCHOR);
    if (!removed.ok) throw new Error("unreachable");
    expect(removed.changed).toBe(true);
    expect(JSON.parse(removed.text).policies.Certificates.Install).toEqual(["/etc/other.crt"]);
    expect(JSON.parse(removed.text).policies.DisableTelemetry).toBe(true);
    const absent = removeFromFirefoxPolicy(removed.text, DEBIAN_ANCHOR);
    expect(absent.ok && !absent.changed).toBe(true);
    expect(removeFromFirefoxPolicy(null, DEBIAN_ANCHOR)).toEqual({
      ok: true,
      text: "",
      changed: false,
    });
  });

  it("anchorHoldsCa: the anchor file with this very certificate, null off Linux", () => {
    const dir = temp();
    const anchor = join(dir, "anchor.crt");
    const io = makeIo({ platform: "linux", env: { LKUP_TRUST_ANCHOR: anchor } }).io;
    expect(anchorHoldsCa(io, CA_PEM)).toBe(false);
    writeFileSync(anchor, CA_PEM);
    expect(anchorHoldsCa(io, CA_PEM)).toBe(true);
    expect(
      anchorHoldsCa(io, "-----BEGIN CERTIFICATE-----\nother\n-----END CERTIFICATE-----\n"),
    ).toBe(false);
    expect(anchorHoldsCa({ ...io, platform: "darwin" }, CA_PEM)).toBeNull();
  });
});

describe("lkup trust install on Linux (contracts §197)", () => {
  it("as root: the anchor 0644, update-ca-certificates, the Firefox policy written, the Chrome hint", async () => {
    const dir = temp();
    writeFileSync(join(dir, "ca.crt"), CA_PEM);
    const policy = join(dir, "etc", "firefox", "policies", "policies.json");
    const runner = fakeRunner(["update-ca-certificates"]);
    const { io, stdout } = makeIo({
      platform: "linux",
      uid: 0,
      run: runner.run,
      env: { LKUP_FIREFOX_POLICY: policy },
    });
    expect(await runCli(["trust", "install", "--data-dir", dir], io)).toBe(0);
    expect(runner.calls.filter((c) => c[0] !== "sh")).toEqual([
      ["install", "-m", "0644", join(dir, "ca.crt"), DEBIAN_ANCHOR],
      ["update-ca-certificates"],
    ]);
    expect(JSON.parse(readFileSync(policy, "utf8"))).toEqual({
      policies: { Certificates: { Install: [DEBIAN_ANCHOR] } },
    });
    expect(stdout()).toContain(
      `Trusted: ${join(dir, "ca.crt")} added to ${DEBIAN_ANCHOR} (update-ca-certificates).`,
    );
    expect(stdout()).toContain(`Firefox: the certificate is listed in ${policy}`);
    expect(stdout()).toContain("lkup trust install --user");
    // A second run: the policy already lists it; nothing is rewritten.
    const again = makeIo({
      platform: "linux",
      uid: 0,
      run: runner.run,
      env: { LKUP_FIREFOX_POLICY: policy },
    });
    expect(await runCli(["trust", "install", "--data-dir", dir], again.io)).toBe(0);
    expect(again.stdout()).toContain("already lists the certificate");
    // A policy file that is not JSON is left alone, and the install still succeeds.
    writeFileSync(policy, "{ broken");
    const broken = makeIo({
      platform: "linux",
      uid: 0,
      run: runner.run,
      env: { LKUP_FIREFOX_POLICY: policy },
    });
    expect(await runCli(["trust", "install", "--data-dir", dir], broken.io)).toBe(0);
    expect(broken.stdout()).toContain("left alone: the policy file is not valid JSON");
    expect(readFileSync(policy, "utf8")).toBe("{ broken");
  });

  it("not root: every write goes through sudo, the policy through a temporary copy", async () => {
    const dir = temp();
    writeFileSync(join(dir, "ca.crt"), CA_PEM);
    const policy = join(dir, "policies.json");
    const runner = fakeRunner(["update-ca-certificates"]);
    const { io } = makeIo({
      platform: "linux",
      uid: 1000,
      run: runner.run,
      env: { LKUP_FIREFOX_POLICY: policy },
    });
    expect(await runCli(["trust", "install", "--data-dir", dir], io)).toBe(0);
    const calls = runner.calls.filter((c) => c[0] !== "sh");
    expect(calls[0]).toEqual(["sudo", "install", "-m", "0644", join(dir, "ca.crt"), DEBIAN_ANCHOR]);
    expect(calls[1]).toEqual(["sudo", "update-ca-certificates"]);
    expect(calls[2]).toEqual(["sudo", "mkdir", "-p", dir]);
    expect(calls[3]?.slice(0, 2)).toEqual(["sudo", "cp"]);
    expect(calls[3]?.[3]).toBe(policy);
    const tmpCopy = calls[3]?.[2] ?? "";
    expect(JSON.parse(readFileSync(tmpCopy, "utf8")).policies.Certificates.Install).toEqual([
      DEBIAN_ANCHOR,
    ]);
    expect(existsSync(policy)).toBe(false);
  });

  it("--expect refuses another certificate before anything runs", async () => {
    const dir = temp();
    writeFileSync(join(dir, "ca.crt"), CA_PEM);
    const runner = fakeRunner(["update-ca-certificates"]);
    const bad = makeIo({
      platform: "linux",
      uid: 0,
      run: runner.run,
      env: { LKUP_FIREFOX_POLICY: join(dir, "p.json") },
    });
    expect(
      await runCli(["trust", "install", "--data-dir", dir, "--expect", "sha256:other="], bad.io),
    ).toBe(1);
    expect(bad.stderr()).toContain(
      `fingerprint mismatch: ${join(dir, "ca.crt")} is ${CA_FINGERPRINT}, expected sha256:other=`,
    );
    expect(runner.calls).toEqual([]);
    const good = makeIo({
      platform: "linux",
      uid: 0,
      run: runner.run,
      env: { LKUP_FIREFOX_POLICY: join(dir, "p.json") },
    });
    expect(
      await runCli(["trust", "install", "--data-dir", dir, "--expect", CA_FINGERPRINT], good.io),
    ).toBe(0);
    expect(runner.calls.some((c) => c[0] === "install")).toBe(true);
    const malformed = makeIo({ platform: "linux", uid: 0, run: runner.run });
    expect(
      await runCli(["trust", "install", "--data-dir", dir, "--expect", "abc"], malformed.io),
    ).toBe(2);
    writeFileSync(join(dir, "ca.crt"), "garbage");
    const garbage = makeIo({ platform: "linux", uid: 0, run: runner.run });
    expect(
      await runCli(["trust", "install", "--data-dir", dir, "--expect", CA_FINGERPRINT], garbage.io),
    ).toBe(1);
    expect(garbage.stderr()).toContain("is not a certificate");
  });

  it("--user: certutil into ~/.pki/nssdb (made when missing), from --from when the data directory is not readable", async () => {
    const home = temp();
    const anchor = join(home, "lkup-ca.crt");
    writeFileSync(anchor, CA_PEM);
    const db = join(home, ".pki", "nssdb");
    const runner = fakeRunner(["certutil"]);
    const { io, stdout } = makeIo({
      platform: "linux",
      uid: 1000,
      run: runner.run,
      env: { HOME: home },
    });
    expect(await runCli(["trust", "install", "--user", "--from", anchor], io)).toBe(0);
    expect(runner.calls.filter((c) => c[0] !== "sh")).toEqual([
      ["certutil", "-d", `sql:${db}`, "-N", "--empty-password"],
      [
        "certutil",
        "-d",
        `sql:${db}`,
        "-A",
        "-t",
        "C,,",
        "-n",
        "LineKeeper Up Local CA",
        "-i",
        anchor,
      ],
    ]);
    expect(existsSync(db)).toBe(true);
    expect(stdout()).toContain(`added to ${db} as "LineKeeper Up Local CA"`);
    // With a database already there, no -N.
    writeFileSync(join(db, "cert9.db"), "");
    const second = fakeRunner(["certutil"]);
    const again = makeIo({ platform: "linux", uid: 1000, run: second.run, env: { HOME: home } });
    expect(await runCli(["trust", "install", "--user", "--from", anchor], again.io)).toBe(0);
    expect(second.calls.filter((c) => c[0] !== "sh").map((c) => c[3])).toEqual(["-A"]);
    // uninstall --user removes the entry by its nickname.
    const third = fakeRunner(["certutil"]);
    const gone = makeIo({ platform: "linux", uid: 1000, run: third.run, env: { HOME: home } });
    expect(await runCli(["trust", "uninstall", "--user"], gone.io)).toBe(0);
    expect(third.calls.filter((c) => c[0] !== "sh")).toEqual([
      ["certutil", "-d", `sql:${db}`, "-D", "-n", "LineKeeper Up Local CA"],
    ]);
    // Without certutil: exit 1 with the package to install; on another OS: exit 1.
    const none = fakeRunner([]);
    const missing = makeIo({ platform: "linux", uid: 1000, run: none.run, env: { HOME: home } });
    expect(await runCli(["trust", "install", "--user", "--from", anchor], missing.io)).toBe(1);
    expect(missing.stderr()).toContain("libnss3-tools");
    const mac = makeIo({ platform: "darwin", run: none.run });
    expect(await runCli(["trust", "install", "--user", "--from", anchor], mac.io)).toBe(1);
    expect(mac.stderr()).toContain("--user is for Linux");
  });

  it("uninstall: the anchor removed, the store refreshed, the policy entry dropped; nothing of the data directory", async () => {
    const dir = temp();
    const anchor = join(dir, "anchor.crt");
    writeFileSync(anchor, CA_PEM);
    const policy = join(dir, "policies.json");
    writeFileSync(
      policy,
      JSON.stringify({ policies: { Certificates: { Install: [anchor, "/etc/other.crt"] } } }),
    );
    const runner = fakeRunner(["update-ca-certificates"]);
    const { io, stdout } = makeIo({
      platform: "linux",
      uid: 0,
      run: runner.run,
      env: { LKUP_FIREFOX_POLICY: policy, LKUP_TRUST_ANCHOR: anchor },
    });
    expect(await runCli(["trust", "uninstall"], io)).toBe(0);
    expect(runner.calls.filter((c) => c[0] !== "sh")).toEqual([
      ["rm", "-f", anchor],
      ["update-ca-certificates", "--fresh"],
    ]);
    expect(JSON.parse(readFileSync(policy, "utf8")).policies.Certificates.Install).toEqual([
      "/etc/other.crt",
    ]);
    expect(stdout()).toContain(`Removed ${anchor} (update-ca-certificates).`);
    expect(stdout()).toContain("no longer listed");
    // Nothing installed: says so, exit 0.
    const empty = temp();
    const quiet = makeIo({
      platform: "linux",
      uid: 0,
      run: runner.run,
      env: { LKUP_TRUST_ANCHOR: join(empty, "none.crt") },
    });
    expect(await runCli(["trust", "uninstall"], quiet.io)).toBe(0);
    expect(quiet.stdout()).toContain("No anchor of LineKeeper Up in the system store.");
    mkdirSync(join(empty, "x"));
  });
});
