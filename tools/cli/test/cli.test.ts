import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { candidateDataDirs } from "../src/commands/trust.ts";
import {
  type BackupRequest,
  type CommandRunner,
  type DemoRequest,
  type ResetSecondFactorRequest,
  type RestoreKeysRequest,
  type RunResult,
  registry,
  runCli,
} from "../src/index.ts";
import { makeIo } from "./helpers.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const repoVersion = readFileSync(join(repoRoot, "VERSION"), "utf8").trim();

describe("top-level", () => {
  it("--help lists every registered command and exits 0", async () => {
    const { io, stdout } = makeIo();
    const code = await runCli(["--help"], io);
    expect(code).toBe(0);
    for (const command of registry) {
      expect(stdout()).toContain(command.name);
    }
    expect(stdout()).toContain("With no command, 'lkup' runs 'serve'.");
  });

  it("-h is an alias for --help", async () => {
    const { io, stdout } = makeIo();
    const code = await runCli(["-h"], io);
    expect(code).toBe(0);
    expect(stdout()).toContain("Commands:");
  });

  it("--version and -V print the repo VERSION and exit 0", async () => {
    for (const flag of ["--version", "-V"]) {
      const { io, stdout } = makeIo();
      const code = await runCli([flag], io);
      expect(code).toBe(0);
      expect(stdout().trim()).toBe(repoVersion);
    }
  });

  it("no arguments at all runs 'serve' (exit 2 without an embedded server)", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli([], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("lkup serve: delegates to the server entrypoint");
  });

  it("with a `serve` option (the server binary) 'serve' and no subcommand both run it", async () => {
    for (const argv of [[], ["serve"]]) {
      const calls: string[] = [];
      const { io, stderr } = makeIo({ cwd: "/data/dir" });
      const code = await runCli(argv, io, {
        serve: async (serveIo) => {
          calls.push(serveIo.cwd);
          return 7;
        },
      });
      expect(code, argv.join(" ")).toBe(7);
      expect(calls).toEqual(["/data/dir"]);
      expect(stderr()).toBe("");
    }
    // Usage errors still win over the delegate.
    const { io, stderr } = makeIo();
    let called = false;
    const code = await runCli(["serve", "--bogus"], io, {
      serve: async () => {
        called = true;
        return 0;
      },
    });
    expect(code).toBe(2);
    expect(called).toBe(false);
    expect(stderr()).toContain("Usage");
  });

  it("a `version` option (the embedded VERSION of a binary) overrides the VERSION file", async () => {
    for (const argv of [["--version"], ["-V"], ["version"]]) {
      const { io, stdout } = makeIo();
      const code = await runCli(argv, io, { version: "9.9.9-embedded" });
      expect(code).toBe(0);
      expect(stdout().trim()).toBe("9.9.9-embedded");
    }
  });

  it("an unrecognized command is a usage error that also prints the command table", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["frobnicate"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("unknown command 'frobnicate'");
    expect(stderr()).toContain("Commands:");
  });
});

describe("every registered command", () => {
  for (const command of registry) {
    it(`'${command.name} --help' prints its usage and exits 0`, async () => {
      const { io, stdout } = makeIo();
      const code = await runCli([command.name, "--help"], io);
      expect(code).toBe(0);
      expect(stdout()).toContain(`lkup ${command.name}`);
      expect(stdout()).toContain("Usage:");
    });

    it(`'${command.name} -h' behaves the same as --help`, async () => {
      const { io, stdout } = makeIo();
      const code = await runCli([command.name, "-h"], io);
      expect(code).toBe(0);
      expect(stdout()).toContain("Usage:");
    });

    it(`'${command.name}' rejects a bogus flag with a usage error (exit 2)`, async () => {
      const { io, stderr } = makeIo();
      const code = await runCli([command.name, "--not-a-real-flag"], io);
      expect(code).toBe(2);
      expect(stderr().toLowerCase()).toContain("usage");
    });
  }
});

describe("install-service / uninstall-service", () => {
  it("prints Windows steps and exits 2 (not implemented) on win32", async () => {
    const { io, stderr } = makeIo({ platform: "win32" });
    const code = await runCli(["install-service"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("WinSW");
    expect(stderr()).toContain("certutil -addstore root");
    expect(stderr()).toContain("not implemented in phase 0");
  });

  it("prints macOS steps on darwin", async () => {
    const { io, stderr } = makeIo({ platform: "darwin" });
    const code = await runCli(["install-service"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("launchd");
    expect(stderr()).toContain("launchctl bootstrap system");
  });

  it("prints Linux steps on linux", async () => {
    const { io, stderr } = makeIo({ platform: "linux" });
    const code = await runCli(["install-service"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("systemd");
    expect(stderr()).toContain("systemctl enable --now lkup");
  });

  it("returns exit 1 for an unsupported platform", async () => {
    const { io, stderr } = makeIo({ platform: "aix" });
    const code = await runCli(["install-service"], io);
    expect(code).toBe(1);
    expect(stderr()).toContain("unsupported platform 'aix'");
  });

  it("uninstall-service says data is kept", async () => {
    const { io, stderr } = makeIo({ platform: "linux" });
    const code = await runCli(["uninstall-service"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("never deletes data");
  });
});

describe("backup", () => {
  it("requires --profile", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["backup"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("--profile is required");
  });

  it("rejects an invalid profile", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["backup", "--profile", "bogus"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("--profile must be one of");
  });

  it("prints the journal profile's contract and default destination", async () => {
    const { io, stderr } = makeIo({ env: { LKUP_DATA_DIR: "/data" } });
    const code = await runCli(["backup", "--profile", "journal"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("exports the ops table in batches");
    expect(stderr()).toContain("Destination: /data/backups/journal/");
  });

  it("honors --to as an override", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["backup", "--profile", "full", "--to", "/mnt/usb"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("Destination: /mnt/usb");
  });

  it("snapshot, full and keys need the server binary; --to does not apply to snapshot", async () => {
    for (const profile of ["snapshot", "full", "keys"]) {
      const { io, stderr } = makeIo();
      expect(await runCli(["backup", "--profile", profile], io), profile).toBe(2);
      expect(stderr()).toContain(
        "only the server binary (lkup-server-<target>) carries this profile",
      );
    }
    const { io, stderr } = makeIo();
    const code = await runCli(["backup", "--profile", "snapshot", "--to", "/mnt/usb"], io, {
      backup: async () => 0,
    });
    expect(code).toBe(2);
    expect(stderr()).toContain("--to does not apply to 'snapshot'");
  });

  it("hands the server binary the profile, --to, --data-dir and the passphrase (contracts §31)", async () => {
    const seen: BackupRequest[] = [];
    const backup = async (request: BackupRequest) => {
      seen.push(request);
      return 0;
    };
    const snapshot = makeIo();
    expect(
      await runCli(["backup", "--profile", "snapshot", "--data-dir", "/d"], snapshot.io, {
        backup,
      }),
    ).toBe(0);
    const full = makeIo();
    expect(
      await runCli(["backup", "--profile=full", "--to", "/mnt/nas"], full.io, { backup }),
    ).toBe(0);
    const env = makeIo({ env: { LKUP_KEYS_PASSPHRASE: "from the environment" } });
    expect(
      await runCli(["backup", "--profile", "keys", "--to", "k.lkupkeys"], env.io, { backup }),
    ).toBe(0);
    const prompts: string[] = [];
    const tty = makeIo({
      readSecret: async (prompt) => {
        prompts.push(prompt);
        return "typed on the terminal";
      },
    });
    expect(await runCli(["backup", "--profile", "keys"], tty.io, { backup })).toBe(0);
    expect(seen).toEqual([
      { profile: "snapshot", dataDir: "/d" },
      { profile: "full", to: "/mnt/nas" },
      { profile: "keys", to: "k.lkupkeys", passphrase: "from the environment" },
      { profile: "keys", passphrase: "typed on the terminal" },
    ]);
    expect(prompts).toHaveLength(2);

    const differ = makeIo({ readSecret: async (p) => (p.startsWith("Type") ? "b" : "a") });
    expect(await runCli(["backup", "--profile", "keys"], differ.io, { backup })).toBe(1);
    expect(differ.stderr()).toContain("the two passphrases differ");
    const cancelled = makeIo({ readSecret: async () => null });
    expect(await runCli(["backup", "--profile", "keys"], cancelled.io, { backup })).toBe(1);
    expect(cancelled.stderr()).toContain("cancelled");
    const noTty = makeIo();
    expect(await runCli(["backup", "--profile", "keys"], noTty.io, { backup })).toBe(1);
    expect(noTty.stderr()).toContain("set LKUP_KEYS_PASSPHRASE");
    expect(seen).toHaveLength(4);
  });
});

describe("restore-keys", () => {
  it("requires a file, and the server binary", async () => {
    const missing = makeIo();
    expect(await runCli(["restore-keys"], missing.io)).toBe(2);
    expect(missing.stderr()).toContain("restore-keys requires a <file> argument");
    const plain = makeIo();
    expect(await runCli(["restore-keys", "k.lkupkeys"], plain.io)).toBe(2);
    expect(plain.stderr()).toContain("only the server binary");
    expect(plain.stderr()).toContain("keys-replaced-<time>/");
  });

  it("hands over the file, --data-dir, --force and the passphrase", async () => {
    const seen: RestoreKeysRequest[] = [];
    const restoreKeys = async (request: RestoreKeysRequest) => {
      seen.push(request);
      return 0;
    };
    const env = makeIo({ env: { LKUP_KEYS_PASSPHRASE: "from the environment" } });
    expect(
      await runCli(["restore-keys", "k.lkupkeys", "--data-dir", "/d", "--force"], env.io, {
        restoreKeys,
      }),
    ).toBe(0);
    const tty = makeIo({ readSecret: async () => "typed once" });
    expect(await runCli(["restore-keys", "k.lkupkeys"], tty.io, { restoreKeys })).toBe(0);
    expect(seen).toEqual([
      { file: "k.lkupkeys", dataDir: "/d", force: true, passphrase: "from the environment" },
      { file: "k.lkupkeys", force: false, passphrase: "typed once" },
    ]);
    const noTty = makeIo();
    expect(await runCli(["restore-keys", "k.lkupkeys"], noTty.io, { restoreKeys })).toBe(1);
    const extra = makeIo();
    expect(await runCli(["restore-keys", "a", "b"], extra.io, { restoreKeys })).toBe(2);
  });
});

describe("reset-second-factor", () => {
  it("requires a login, and the server binary", async () => {
    const missing = makeIo();
    expect(await runCli(["reset-second-factor"], missing.io)).toBe(2);
    expect(missing.stderr()).toContain("reset-second-factor requires a <login> argument");
    const plain = makeIo();
    expect(await runCli(["reset-second-factor", "ann@plant.example"], plain.io)).toBe(2);
    expect(plain.stderr()).toContain("only the server binary");
    expect(plain.stderr()).toContain("Contents/Resources/server/lkup-server-bun-darwin-<arch>");
    const extra = makeIo();
    expect(await runCli(["reset-second-factor", "a", "b"], extra.io)).toBe(2);
    const help = makeIo();
    expect(await runCli(["reset-second-factor", "--help"], help.io)).toBe(0);
    expect(help.stdout()).toContain("lkup reset-second-factor <login> [--data-dir <dir>]");
  });

  it("hands over the login and --data-dir", async () => {
    const seen: ResetSecondFactorRequest[] = [];
    const resetSecondFactor = async (request: ResetSecondFactorRequest) => {
      seen.push(request);
      return 0;
    };
    const a = makeIo();
    expect(
      await runCli(["reset-second-factor", "Ann Admin", "--data-dir", "/d"], a.io, {
        resetSecondFactor,
      }),
    ).toBe(0);
    const b = makeIo();
    expect(
      await runCli(["reset-second-factor", "ann@plant.example"], b.io, { resetSecondFactor }),
    ).toBe(0);
    expect(seen).toEqual([{ login: "Ann Admin", dataDir: "/d" }, { login: "ann@plant.example" }]);
  });
});

describe("demo", () => {
  it("needs the server binary", async () => {
    const plain = makeIo();
    expect(await runCli(["demo"], plain.io)).toBe(2);
    expect(plain.stderr()).toContain("only the server binary");
    expect(plain.stderr()).toContain("Riverside Foods (demo)");
  });

  it("hands over --data-dir and --seed, and refuses anything else", async () => {
    const seen: DemoRequest[] = [];
    const demo = async (request: DemoRequest) => {
      seen.push(request);
      return 0;
    };
    expect(await runCli(["demo"], makeIo().io, { demo })).toBe(0);
    expect(await runCli(["demo", "--data-dir", "/d", "--seed", "7"], makeIo().io, { demo })).toBe(
      0,
    );
    expect(seen).toEqual([{}, { dataDir: "/d", seed: 7 }]);
    for (const bad of [["--seed", "x"], ["--seed", "-1"], ["--seed", "4294967296"], ["extra"]]) {
      const io = makeIo();
      expect(await runCli(["demo", ...bad], io.io, { demo }), bad.join(" ")).toBe(2);
    }
    expect(seen).toHaveLength(2);
  });
});

describe("restore", () => {
  it("requires a snapshot argument", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["restore"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("requires a <snapshot> argument");
  });

  it("prints the restore sequence with the given snapshot", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(
      ["restore", "snap-2026-09-24.tar", "--journal", "/j", "--blobs", "/b"],
      io,
    );
    expect(code).toBe(2);
    expect(stderr()).toContain("select the snapshot to restore from");
    expect(stderr()).toContain("Snapshot: snap-2026-09-24.tar");
    expect(stderr()).toContain("Journal to replay after the snapshot: /j");
    expect(stderr()).toContain("Blobs to restore alongside lkup.db: /b");
    expect(stderr()).toContain("brand-new instance");
  });
});

describe("migrate", () => {
  it("reports pending migrations, and --dry-run changes the wording", async () => {
    const plain = makeIo();
    expect(await runCli(["migrate"], plain.io)).toBe(2);
    expect(plain.stderr()).toContain("Pass --dry-run to list the pending migrations");

    const dry = makeIo();
    expect(await runCli(["migrate", "--dry-run"], dry.io)).toBe(2);
    expect(dry.stderr()).toContain(
      "--dry-run: lists the pending migrations without applying them.",
    );
  });
});

describe("trust (contracts §51)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  /** A data directory holding a ca.crt (any PEM: the CLI copies bytes, it does not parse). */
  function dataDir(withCa = true): string {
    const dir = mkdtempSync(join(tmpdir(), "lkup-cli-trust-"));
    dirs.push(dir);
    if (withCa) writeFileSync(join(dir, "ca.crt"), PEM);
    return dir;
  }
  const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  /** A scripted runner: records every call, answers by command. */
  function fakeRunner(script: (command: string, args: string[]) => Partial<RunResult> | undefined) {
    const calls: string[][] = [];
    const run: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      const reply = script(command, args) ?? {};
      return { code: 0, stdout: "", stderr: "", ...reply };
    };
    return { run, calls };
  }
  /** Linux tool probes: `sh -c "command -v <tool>"` answers 0 for the tools listed. */
  const tools =
    (present: string[]) =>
    (command: string, args: string[]): Partial<RunResult> | undefined => {
      if (command === "sh" && args[0] === "-c") {
        const tool = args[1]?.replace("command -v ", "") ?? "";
        return { code: present.includes(tool) ? 0 : 1 };
      }
      return undefined;
    };

  it("requires a sub-action", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["trust"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("sub-action");
    expect(stderr()).toContain("'uninstall'");
  });

  it("rejects an unknown sub-action", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["trust", "revoke"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("unknown trust sub-action 'revoke'");
  });

  it("export requires --to", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["trust", "export"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("--to is required");
  });

  it("export copies ca.crt from --data-dir (or LKUP_DATA_DIR) to the file", async () => {
    const dir = dataDir();
    const out = join(dir, "exports", "plant-ca.pem");
    const flag = makeIo();
    expect(await runCli(["trust", "export", "--to", out, "--data-dir", dir], flag.io)).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(PEM);
    expect(flag.stdout()).toContain(`Exported ${join(dir, "ca.crt")} to ${out}.`);
    expect(flag.stdout()).toContain("no private key");

    const env = makeIo({ env: { LKUP_DATA_DIR: dir }, cwd: dir });
    expect(await runCli(["trust", "export", "--to", "copy.crt"], env.io)).toBe(0);
    expect(readFileSync(join(dir, "copy.crt"), "utf8")).toBe(PEM);
  });

  it("export and install fail with exit 1 when no ca.crt is found, naming where it looked", async () => {
    const empty = dataDir(false);
    const explicit = makeIo();
    expect(
      await runCli(["trust", "export", "--to", "x.pem", "--data-dir", empty], explicit.io),
    ).toBe(1);
    expect(explicit.stderr()).toContain(`no ca.crt in ${empty}`);
    const nowhere = makeIo({ cwd: empty, env: { HOME: empty }, platform: "linux" });
    expect(await runCli(["trust", "install"], nowhere.io)).toBe(1);
    expect(nowhere.stderr()).toContain("/var/lib/lkup");
    expect(nowhere.stderr()).toContain(join(empty, ".local", "share", "lkup"));
    expect(nowhere.stderr()).toContain(join(empty, "data"));
    expect(nowhere.stderr()).toContain("--data-dir");
  });

  it("candidateDataDirs: the installed server's directory per platform, then the user's, then ./data", () => {
    const io = makeIo({ cwd: "/work", env: { HOME: "/home/op" }, platform: "linux" }).io;
    // The code joins with the host's separator and resolves against the host's roots (`C:\work` on
    // Windows), so what is expected is built the same way; the literals are the fixed installer paths.
    expect(candidateDataDirs(io)).toEqual([
      "/var/lib/lkup",
      join("/home/op", ".local", "share", "lkup"),
      resolve("/work", "data"),
    ]);
    expect(candidateDataDirs({ ...io, platform: "darwin" })).toEqual([
      "/Library/Application Support/LineKeeper Up",
      join("/home/op", "Library", "Application Support", "lkup"),
      resolve("/work", "data"),
    ]);
    expect(
      candidateDataDirs({
        ...io,
        platform: "win32",
        env: { ProgramData: "C:\\ProgramData", LOCALAPPDATA: "C:\\Users\\op\\AppData\\Local" },
      }),
    ).toEqual([
      join("C:\\ProgramData", "LineKeeper Up"),
      join("C:\\Users\\op\\AppData\\Local", "lkup"),
      resolve("/work", "data"),
    ]);
    expect(candidateDataDirs({ ...io, env: { LKUP_DATA_DIR: "srv/lkup" } })).toEqual([
      resolve("/work", "srv/lkup"),
    ]);
    expect(candidateDataDirs(io, "/explicit")).toEqual([resolve("/explicit")]);
  });

  it("install on Windows runs certutil; a failure says to use an administrator prompt", async () => {
    const dir = dataDir();
    const ok = fakeRunner(() => undefined);
    const win = makeIo({ platform: "win32", run: ok.run });
    expect(await runCli(["trust", "install", "--data-dir", dir], win.io)).toBe(0);
    expect(ok.calls).toEqual([["certutil", "-addstore", "Root", join(dir, "ca.crt")]]);
    expect(win.stdout()).toContain("Trusted Root Certification Authorities");
    expect(win.stdout()).toContain("Firefox keeps its own store");

    const denied = fakeRunner(() => ({
      code: 1,
      stderr: "CertUtil: -addstore command FAILED: 0x5",
    }));
    const fail = makeIo({ platform: "win32", run: denied.run });
    expect(await runCli(["trust", "install", "--data-dir", dir], fail.io)).toBe(1);
    expect(fail.stderr()).toContain("CertUtil: -addstore command FAILED: 0x5");
    expect(fail.stderr()).toContain("administrator prompt");
  });

  it("install on macOS runs security add-trusted-cert through sudo (not as root)", async () => {
    const dir = dataDir();
    const user = fakeRunner(() => undefined);
    const mac = makeIo({ platform: "darwin", run: user.run, uid: 501 });
    expect(await runCli(["trust", "install", "--data-dir", dir], mac.io)).toBe(0);
    expect(user.calls).toEqual([
      [
        "sudo",
        "security",
        "add-trusted-cert",
        "-d",
        "-r",
        "trustRoot",
        "-k",
        "/Library/Keychains/System.keychain",
        join(dir, "ca.crt"),
      ],
    ]);
    expect(mac.stdout()).toContain("System keychain");

    const root = fakeRunner(() => undefined);
    const asRoot = makeIo({ platform: "darwin", run: root.run, uid: 0 });
    expect(await runCli(["trust", "install", "--data-dir", dir], asRoot.io)).toBe(0);
    expect(root.calls[0]?.[0]).toBe("security");

    const cancelled = fakeRunner(() => ({ code: 1, stderr: "sudo: a password is required" }));
    const fail = makeIo({ platform: "darwin", run: cancelled.run, uid: 501 });
    expect(await runCli(["trust", "install", "--data-dir", dir], fail.io)).toBe(1);
    expect(fail.stderr()).toContain("sudo: a password is required");
  });

  it("install on Linux: update-ca-certificates, else update-ca-trust, else trust anchor, else the manual steps", async () => {
    const dir = dataDir();
    const ca = join(dir, "ca.crt");
    // The Firefox policy (contracts §197) is written under the temporary directory, never /etc.
    const policy = join(dir, "policies.json");
    const env = { LKUP_FIREFOX_POLICY: policy };
    const debian = fakeRunner(tools(["update-ca-certificates"]));
    const deb = makeIo({ platform: "linux", run: debian.run, uid: 1000, env });
    expect(await runCli(["trust", "install", "--data-dir", dir], deb.io)).toBe(0);
    const debCalls = debian.calls.filter((c) => c[0] !== "sh");
    expect(debCalls.slice(0, 2)).toEqual([
      ["sudo", "install", "-m", "0644", ca, "/usr/local/share/ca-certificates/lkup-ca.crt"],
      ["sudo", "update-ca-certificates"],
    ]);
    // Not root: the policy goes through `sudo mkdir -p` and `sudo cp <temporary copy> <policy>`.
    expect(debCalls[2]).toEqual(["sudo", "mkdir", "-p", dir]);
    expect(debCalls[3]?.slice(0, 2)).toEqual(["sudo", "cp"]);
    expect(debCalls[3]?.[3]).toBe(policy);
    expect(deb.stdout()).toContain("update-ca-certificates");

    const rhel = fakeRunner(tools(["update-ca-trust"]));
    const fedora = makeIo({ platform: "linux", run: rhel.run, uid: 0, env });
    expect(await runCli(["trust", "install", "--data-dir", dir], fedora.io)).toBe(0);
    expect(rhel.calls.filter((c) => c[0] !== "sh")).toEqual([
      ["install", "-m", "0644", ca, "/etc/pki/ca-trust/source/anchors/lkup-ca.crt"],
      ["update-ca-trust"],
    ]);
    // Root writes the policy itself.
    expect(JSON.parse(readFileSync(policy, "utf8")).policies.Certificates.Install).toEqual([
      "/etc/pki/ca-trust/source/anchors/lkup-ca.crt",
    ]);

    const p11 = fakeRunner(tools(["trust"]));
    const arch = makeIo({ platform: "linux", run: p11.run, uid: 1000, env });
    expect(await runCli(["trust", "install", "--data-dir", dir], arch.io)).toBe(0);
    expect(p11.calls.filter((c) => c[0] !== "sh")).toEqual([
      ["sudo", "trust", "anchor", "--store", ca],
    ]);

    const bare = fakeRunner(tools([]));
    const none = makeIo({ platform: "linux", run: bare.run, uid: 1000, env });
    expect(await runCli(["trust", "install", "--data-dir", dir], none.io)).toBe(1);
    expect(none.stderr()).toContain("no known trust tool found");
    expect(none.stderr()).toContain(ca);
    expect(bare.calls.every((c) => c[0] === "sh")).toBe(true);

    const broken = fakeRunner((command, args) =>
      command === "sudo" && args[0] === "update-ca-certificates"
        ? { code: 2, stderr: "rehash: failed" }
        : tools(["update-ca-certificates"])(command, args),
    );
    const fail = makeIo({ platform: "linux", run: broken.run, uid: 1000, env });
    expect(await runCli(["trust", "install", "--data-dir", dir], fail.io)).toBe(1);
    expect(fail.stderr()).toContain("update-ca-certificates failed (rehash: failed)");
  });

  it("install refuses an unsupported platform and never runs anything", async () => {
    const dir = dataDir();
    const runner = fakeRunner(() => undefined);
    const bsd = makeIo({ platform: "freebsd", run: runner.run });
    expect(await runCli(["trust", "install", "--data-dir", dir], bsd.io)).toBe(1);
    expect(bsd.stderr()).toContain("unsupported platform 'freebsd'");
    expect(runner.calls).toEqual([]);
  });

  it("install --help names the OS commands without running them", async () => {
    const runner = fakeRunner(() => undefined);
    const { io, stdout } = makeIo({ run: runner.run });
    const code = await runCli(["trust", "install", "--help"], io);
    expect(code).toBe(0);
    expect(stdout()).toContain("certutil -addstore Root");
    expect(stdout()).toContain("security add-trusted-cert");
    expect(stdout()).toContain("update-ca-certificates");
    expect(stdout()).toContain("trust anchor --store");
    expect(stdout()).toContain("--user (Linux)");
    expect(runner.calls).toEqual([]);
  });
});

describe("pair", () => {
  it("rejects a code that is not 8 digits", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["pair", "1234"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("8-digit numeric code");
  });

  it("rejects a code with letters", async () => {
    const { io } = makeIo();
    expect(await runCli(["pair", "1234abcd"], io)).toBe(2);
  });

  it("accepts an 8-digit code and echoes it in the contract", async () => {
    const { io, stderr } = makeIo();
    const code = await runCli(["pair", "12345678"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("Code: 12345678");
    expect(stderr()).toContain("EdDSA-signed JWT");
  });
});

describe("version", () => {
  it("prints the real repo VERSION and exits 0", async () => {
    const { io, stdout } = makeIo();
    const code = await runCli(["version"], io);
    expect(code).toBe(0);
    expect(stdout().trim()).toBe(repoVersion);
  });

  it("rejects extra arguments", async () => {
    const { io } = makeIo();
    expect(await runCli(["version", "extra"], io)).toBe(2);
  });
});

describe("status (mocked fetch)", () => {
  const healthPayload = {
    version: "0.1.0",
    schema_v: 1,
    instance_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    epoch: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
    fingerprint: "sha256:abcd1234",
    mode: "authority",
  };

  function fakeFetch(response: Partial<Response> & { jsonValue?: unknown }): typeof fetch {
    return (async () =>
      ({
        ok: response.ok ?? true,
        status: response.status ?? 200,
        statusText: response.statusText ?? "OK",
        json: async () => response.jsonValue,
      }) as unknown as Response) as unknown as typeof fetch;
  }

  it("prints all six health fields on success", async () => {
    const { io, stdout } = makeIo({ fetch: fakeFetch({ jsonValue: healthPayload }) });
    const code = await runCli(["status"], io);
    expect(code).toBe(0);
    for (const [key, value] of Object.entries(healthPayload)) {
      expect(stdout()).toContain(`${key}`);
      expect(stdout()).toContain(String(value));
    }
  });

  it("uses --url when given", async () => {
    let seenUrl = "";
    const fetchImpl = (async (url: string) => {
      seenUrl = url;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => healthPayload,
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const { io } = makeIo({ fetch: fetchImpl });
    await runCli(["status", "--url", "https://10.0.0.5:8420"], io);
    expect(seenUrl).toBe("https://10.0.0.5:8420/api/health");
  });

  it("returns 1 when the server responds with a non-ok status", async () => {
    const { io, stderr } = makeIo({
      fetch: fakeFetch({ ok: false, status: 503, statusText: "Service Unavailable" }),
    });
    const code = await runCli(["status"], io);
    expect(code).toBe(1);
    expect(stderr()).toContain("503");
  });

  it("returns 1 when the response is missing a required field", async () => {
    const { version, ...incomplete } = healthPayload;
    const { io, stderr } = makeIo({ fetch: fakeFetch({ jsonValue: incomplete }) });
    const code = await runCli(["status"], io);
    expect(code).toBe(1);
    expect(stderr()).toContain("missing one of");
  });

  it("returns 1 when the network request throws", async () => {
    const throwingFetch = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const { io, stderr } = makeIo({ fetch: throwingFetch });
    const code = await runCli(["status"], io);
    expect(code).toBe(1);
    expect(stderr()).toContain("connection refused");
  });

  it("--help still works without touching the network", async () => {
    const { io, stdout } = makeIo({
      fetch: (() => {
        throw new Error("should not be called");
      }) as unknown as typeof fetch,
    });
    const code = await runCli(["status", "--help"], io);
    expect(code).toBe(0);
    expect(stdout()).toContain("TLS verification is disabled");
  });
});
