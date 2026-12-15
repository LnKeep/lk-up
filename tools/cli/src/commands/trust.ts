// `lkup trust export --to <file>` and `lkup trust install` (contracts §51, plan 5.3): the CA
// certificate of the local server, copied to a file for another PC or a browser, or added to this
// machine's OS trust store (Windows `certutil`, macOS `security add-trusted-cert` through sudo,
// Linux `update-ca-certificates` / `update-ca-trust` / `trust anchor`). The commands run through
// `io.run`, so tests never touch a real trust store.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import type { CliIo, CommandRunner, RunResult } from "../io.ts";
import { printHelp, usageError } from "../util.ts";

const NAME = "trust";
const SUMMARY = "Export or install the local server's CA certificate.";
const USAGE = "lkup trust <export --to <file> | install> [--data-dir <dir>]";
const CA_FILE = "ca.crt";
/** Where the certificate lands on Debian/Ubuntu (`update-ca-certificates` reads `*.crt` there). */
const DEBIAN_ANCHOR = "/usr/local/share/ca-certificates/lkup-ca.crt";
/** Where it lands on Fedora/RHEL (`update-ca-trust`). */
const RHEL_ANCHOR = "/etc/pki/ca-trust/source/anchors/lkup-ca.crt";
const MAC_KEYCHAIN = "/Library/Keychains/System.keychain";

function exportBody(dataDir: string, to?: string): string {
  return [
    `export: copies the local CA certificate (${join(dataDir, CA_FILE)}) to the given file in PEM`,
    "  format, for importing into another PC's trust store or a browser (the /trust page of the",
    "  running server has the steps per OS, and an Apple profile for iPhone, iPad and Mac).",
    "",
    `Destination: ${to ?? "<required, see --to>"}`,
  ].join("\n");
}

function installBody(dataDir: string): string {
  const ca = join(dataDir, CA_FILE);
  return [
    `install: adds ${ca} to this machine's OS trust store, so browsers and API clients on this`,
    "  PC stop warning about the self-signed certificate. Runs, for the platform it detects:",
    `    Windows:        certutil -addstore Root ${ca}   (an administrator prompt)`,
    `    macOS:          sudo security add-trusted-cert -d -r trustRoot -k ${MAC_KEYCHAIN} ${ca}`,
    `    Debian/Ubuntu:  cp ${ca} ${DEBIAN_ANCHOR} && update-ca-certificates   (through sudo)`,
    `    Fedora/RHEL:    cp ${ca} ${RHEL_ANCHOR} && update-ca-trust`,
    `    other Linux:    trust anchor --store ${ca}   (p11-kit)`,
    "  Firefox keeps its own store: set security.enterprise_roots.enabled in about:config on",
    "  Windows and macOS, or import the file under Settings → Privacy & Security → Certificates.",
    "  The Windows installer and the macOS app do this step by themselves.",
  ].join("\n");
}

function homeOf(io: CliIo): string {
  return io.env.HOME ?? io.env.USERPROFILE ?? homedir();
}

/**
 * Where the CA certificate is looked for, in order: `--data-dir`, `LKUP_DATA_DIR`, the installed
 * server's directory for the platform, the per-user directory, `./data` next to the working
 * directory. The first one holding `ca.crt` wins; an explicit directory without one is an error.
 */
export function candidateDataDirs(io: CliIo, dataDirFlag?: string): string[] {
  const platform = io.platform ?? process.platform;
  const home = homeOf(io);
  const explicit = dataDirFlag ?? io.env.LKUP_DATA_DIR;
  if (explicit !== undefined && explicit.trim().length > 0) return [resolve(io.cwd, explicit)];
  const out: string[] = [];
  if (platform === "win32") {
    out.push(join(io.env.ProgramData ?? "C:\\ProgramData", "LineKeeper Up"));
    out.push(join(io.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "lkup"));
  } else if (platform === "darwin") {
    out.push("/Library/Application Support/LineKeeper Up");
    out.push(join(home, "Library", "Application Support", "lkup"));
  } else {
    out.push("/var/lib/lkup");
    out.push(join(io.env.XDG_DATA_HOME ?? join(home, ".local", "share"), "lkup"));
  }
  out.push(resolve(io.cwd, "data"));
  return out;
}

type CaLookup = { ok: true; dataDir: string; path: string } | { ok: false; message: string };

function findCa(io: CliIo, dataDirFlag?: string): CaLookup {
  const candidates = candidateDataDirs(io, dataDirFlag);
  for (const dir of candidates) {
    const path = join(dir, CA_FILE);
    if (existsSync(path)) return { ok: true, dataDir: dir, path };
  }
  const explicit = dataDirFlag ?? io.env.LKUP_DATA_DIR;
  if (explicit !== undefined && explicit.trim().length > 0) {
    return {
      ok: false,
      message: `no ${CA_FILE} in ${candidates[0]} (has the server run once there?)`,
    };
  }
  return {
    ok: false,
    message: `no ${CA_FILE} found in ${candidates.join(", ")}: pass --data-dir or set LKUP_DATA_DIR`,
  };
}

/** The real runner: stdin from the terminal (sudo asks there), output captured. */
export const defaultRunner: CommandRunner = async (command, args) => {
  const res = spawnSync(command, args, { stdio: ["inherit", "pipe", "pipe"], encoding: "utf8" });
  return {
    code: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error ? res.error.message : undefined,
  };
};

function failed(res: RunResult): string {
  if (res.error !== undefined) return res.error;
  return res.stderr.trim() || res.stdout.trim() || `exit code ${res.code ?? "?"}`;
}

async function exists(run: CommandRunner, tool: string): Promise<boolean> {
  const res = await run("sh", ["-c", `command -v ${tool}`]);
  return res.code === 0;
}

async function runInstall(
  io: CliIo,
  ca: string,
): Promise<{ code: number; store: string; message?: string }> {
  const platform = io.platform ?? process.platform;
  const run = io.run ?? defaultRunner;
  const uid = io.uid ?? process.getuid?.();
  const root = uid === 0;
  // A step that needs root goes through sudo unless we already are root.
  const asRoot = (command: string, args: string[]): Promise<RunResult> =>
    root ? run(command, args) : run("sudo", [command, ...args]);

  if (platform === "win32") {
    const res = await run("certutil", ["-addstore", "Root", ca]);
    if (res.code !== 0) {
      return {
        code: 1,
        store: "",
        message: `certutil failed (${failed(res)}). Run this from an administrator prompt.`,
      };
    }
    return { code: 0, store: "Trusted Root Certification Authorities" };
  }

  if (platform === "darwin") {
    const res = await asRoot("security", [
      "add-trusted-cert",
      "-d",
      "-r",
      "trustRoot",
      "-k",
      MAC_KEYCHAIN,
      ca,
    ]);
    if (res.code !== 0) {
      return { code: 1, store: "", message: `security add-trusted-cert failed (${failed(res)}).` };
    }
    return { code: 0, store: `the System keychain (${MAC_KEYCHAIN})` };
  }

  if (platform === "linux") {
    if (await exists(run, "update-ca-certificates")) {
      const copy = await asRoot("cp", [ca, DEBIAN_ANCHOR]);
      if (copy.code !== 0) {
        return { code: 1, store: "", message: `cp to ${DEBIAN_ANCHOR} failed (${failed(copy)}).` };
      }
      const update = await asRoot("update-ca-certificates", []);
      if (update.code !== 0) {
        return {
          code: 1,
          store: "",
          message: `update-ca-certificates failed (${failed(update)}).`,
        };
      }
      return { code: 0, store: `${DEBIAN_ANCHOR} (update-ca-certificates)` };
    }
    if (await exists(run, "update-ca-trust")) {
      const copy = await asRoot("cp", [ca, RHEL_ANCHOR]);
      if (copy.code !== 0) {
        return { code: 1, store: "", message: `cp to ${RHEL_ANCHOR} failed (${failed(copy)}).` };
      }
      const update = await asRoot("update-ca-trust", []);
      if (update.code !== 0) {
        return { code: 1, store: "", message: `update-ca-trust failed (${failed(update)}).` };
      }
      return { code: 0, store: `${RHEL_ANCHOR} (update-ca-trust)` };
    }
    if (await exists(run, "trust")) {
      const res = await asRoot("trust", ["anchor", "--store", ca]);
      if (res.code !== 0) {
        return { code: 1, store: "", message: `trust anchor failed (${failed(res)}).` };
      }
      return { code: 0, store: "the system trust store (p11-kit trust anchor)" };
    }
    return {
      code: 1,
      store: "",
      message: [
        "no known trust tool found (update-ca-certificates, update-ca-trust or trust).",
        `Copy ${ca} into your distribution's CA directory by hand, or import it into the browser.`,
      ].join("\n"),
    };
  }

  return { code: 1, store: "", message: `unsupported platform '${platform}'.` };
}

export const trustCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  async run(args, io) {
    const [action, ...rest] = args;

    if (action === undefined) {
      return usageError(io, USAGE, "trust requires a sub-action: 'export' or 'install'");
    }
    if (action === "--help" || action === "-h") {
      const dataDir = candidateDataDirs(io)[0] ?? "<data dir>";
      return printHelp(
        io,
        NAME,
        SUMMARY,
        USAGE,
        [
          exportBody(dataDir),
          "",
          installBody(dataDir),
          "",
          "The data directory: --data-dir, else LKUP_DATA_DIR, else the installed server's, else",
          "./data next to the working directory — the first that holds ca.crt.",
        ].join("\n"),
      );
    }

    if (action === "export") {
      const parsed = parseArgs(rest, { valueFlags: ["--to", "--data-dir"] });
      const usage = "lkup trust export --to <file> [--data-dir <dir>]";
      const dataDirFlag = parsed.flags.get("--data-dir");
      const flagDir = typeof dataDirFlag === "string" ? dataDirFlag : undefined;
      if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
        return printHelp(
          io,
          "trust export",
          "Export the local CA certificate.",
          usage,
          exportBody(candidateDataDirs(io, flagDir)[0] ?? "<data dir>"),
        );
      }
      if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
        const bad = parsed.unknown[0] ?? parsed.positionals[0];
        return usageError(io, usage, `unexpected argument '${bad}'`);
      }
      const to = parsed.flags.get("--to");
      if (typeof to !== "string") {
        return usageError(io, usage, "--to is required");
      }
      const ca = findCa(io, flagDir);
      if (!ca.ok) {
        io.stderr.write(`lkup ${NAME} export: ${ca.message}\n`);
        return 1;
      }
      const destination = resolve(io.cwd, to);
      try {
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, readFileSync(ca.path, "utf8"));
      } catch (err) {
        io.stderr.write(
          `lkup ${NAME} export: cannot write ${destination}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return 1;
      }
      io.stdout.write(
        `Exported ${ca.path} to ${destination}.\nThe file is the root certificate only (no private key). Import it into the browser or the OS trust store; the server's /trust page has the steps.\n`,
      );
      return 0;
    }

    if (action === "install") {
      const parsed = parseArgs(rest, { valueFlags: ["--data-dir"] });
      const usage = "lkup trust install [--data-dir <dir>]";
      const dataDirFlag = parsed.flags.get("--data-dir");
      const flagDir = typeof dataDirFlag === "string" ? dataDirFlag : undefined;
      if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
        return printHelp(
          io,
          "trust install",
          "Install the local CA certificate into this OS's trust store.",
          usage,
          installBody(candidateDataDirs(io, flagDir)[0] ?? "<data dir>"),
        );
      }
      if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
        const bad = parsed.unknown[0] ?? parsed.positionals[0];
        return usageError(io, usage, `unexpected argument '${bad}'`);
      }
      const ca = findCa(io, flagDir);
      if (!ca.ok) {
        io.stderr.write(`lkup ${NAME} install: ${ca.message}\n`);
        return 1;
      }
      const res = await runInstall(io, ca.path);
      if (res.code !== 0) {
        io.stderr.write(`lkup ${NAME} install: ${res.message ?? "failed"}\n`);
        return res.code;
      }
      io.stdout.write(
        `Trusted: ${ca.path} added to ${res.store}.\nRestart the browser. Firefox keeps its own store: set security.enterprise_roots.enabled in about:config (Windows, macOS) or import the file under Settings → Privacy & Security → Certificates.\n`,
      );
      return 0;
    }

    return usageError(io, USAGE, `unknown trust sub-action '${action}'`);
  },
};
