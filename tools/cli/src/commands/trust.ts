// `lkup trust export --to <file>`, `lkup trust install` and `lkup trust uninstall` (contracts §51,
// §197; plan 5.3): the CA certificate of the local server, copied to a file for another PC or a
// browser, or added to this machine's trust stores (Windows `certutil`, macOS `security
// add-trusted-cert` through sudo, Linux `update-ca-certificates` / `update-ca-trust` / `trust anchor`
// plus the Firefox policy file, and, with `--user`, the signed-in person's NSS database that Chrome,
// Chromium, Brave and Edge read). The commands run through `io.run`, so tests never touch a real
// trust store; the Firefox policy's path and the NSS database's home come from `io.env`, so tests
// write them under a temporary directory.

import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "../args.ts";
import type { Command } from "../command.ts";
import type { CliIo, CommandRunner, RunResult } from "../io.ts";
import { defaultRunner } from "../run.ts";
import { printHelp, usageError } from "../util.ts";

export { defaultRunner } from "../run.ts";

const NAME = "trust";
const SUMMARY = "Export, install or remove the local server's CA certificate.";
const USAGE =
  "lkup trust <export --to <file> | install [--user] [--from <file>] [--expect <fp>] | uninstall [--user]> [--data-dir <dir>]";
const CA_FILE = "ca.crt";
/** Where the certificate lands on Debian/Ubuntu (`update-ca-certificates` reads `*.crt` there). */
export const DEBIAN_ANCHOR = "/usr/local/share/ca-certificates/lkup-ca.crt";
/** Where it lands on Fedora/RHEL (`update-ca-trust`). */
export const RHEL_ANCHOR = "/etc/pki/ca-trust/source/anchors/lkup-ca.crt";
/** Firefox reads this file on Linux (the snap too); `Certificates.Install` lists files to trust. */
export const FIREFOX_POLICY = "/etc/firefox/policies/policies.json";
/** The nickname of the CA in a person's NSS database (`certutil -n`). */
export const NSS_NICKNAME = "LineKeeper Up Local CA";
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
    `install: adds ${ca} to this machine's trust stores, so browsers and API clients on this`,
    "  PC stop warning about the self-signed certificate. Runs, for the platform it detects:",
    `    Windows:        certutil -addstore Root ${ca}   (an administrator prompt)`,
    `    macOS:          sudo security add-trusted-cert -d -r trustRoot -k ${MAC_KEYCHAIN} ${ca}`,
    `    Debian/Ubuntu:  cp ${ca} ${DEBIAN_ANCHOR} && update-ca-certificates   (through sudo)`,
    `    Fedora/RHEL:    cp ${ca} ${RHEL_ANCHOR} && update-ca-trust`,
    `    other Linux:    trust anchor --store ${ca}   (p11-kit)`,
    `    Linux, Firefox: the file is listed in ${FIREFOX_POLICY} (Certificates.Install)`,
    "  --user (Linux): instead, the signed-in person's NSS database (~/.pki/nssdb), which Chrome,",
    "    Chromium, Brave and Edge read; needs certutil (libnss3-tools), no root. --from <file> names",
    "    the certificate when the data directory is not readable (the installed anchor is).",
    "  --expect sha256:<base64>: refuse a certificate whose SPKI fingerprint is another (what",
    "    /api/health reports as fingerprint).",
    "  Firefox on Windows and macOS: set security.enterprise_roots.enabled in about:config, or",
    "  import the file under Settings → Privacy & Security → Certificates.",
    "  The Windows installer, the macOS app and the Linux packages do this step by themselves.",
    "",
    "uninstall: removes what install added (the anchor, the Firefox policy entry; with --user, the",
    "  NSS entry). The server's own data directory is never touched.",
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

function findCa(io: CliIo, dataDirFlag?: string, from?: string): CaLookup {
  if (from !== undefined) {
    const path = resolve(io.cwd, from);
    if (existsSync(path)) return { ok: true, dataDir: dirname(path), path };
    return { ok: false, message: `no certificate at ${path}` };
  }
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

function failed(res: RunResult): string {
  if (res.error !== undefined) return res.error;
  return res.stderr.trim() || res.stdout.trim() || `exit code ${res.code ?? "?"}`;
}

async function exists(run: CommandRunner, tool: string): Promise<boolean> {
  const res = await run("sh", ["-c", `command -v ${tool}`]);
  return res.code === 0;
}

/** `sha256:<base64>` over the DER SubjectPublicKeyInfo of a PEM certificate (the server's `spkiFingerprint`). */
export function spkiFingerprint(pem: string): string {
  const spki = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  return `sha256:${createHash("sha256").update(spki).digest("base64")}`;
}

/** The paths an installed anchor may have on this PC (tests point `LKUP_TRUST_ANCHOR` elsewhere). */
export function anchorPaths(io: CliIo): string[] {
  const override = io.env.LKUP_TRUST_ANCHOR;
  if (override !== undefined && override !== "") return [override];
  return [DEBIAN_ANCHOR, RHEL_ANCHOR];
}

/** Whether one of the anchor files holds this very certificate; null off Linux. */
export function anchorHoldsCa(io: CliIo, caPem: string): boolean | null {
  if ((io.platform ?? process.platform) !== "linux") return null;
  const wanted = caPem.trim();
  for (const path of anchorPaths(io)) {
    try {
      if (readFileSync(path, "utf8").trim() === wanted) return true;
    } catch {
      // not there, or not readable: not this one
    }
  }
  return false;
}

export function firefoxPolicyPath(io: CliIo): string {
  const override = io.env.LKUP_FIREFOX_POLICY;
  return override !== undefined && override !== "" ? override : FIREFOX_POLICY;
}

type PolicyEdit = { ok: true; text: string; changed: boolean } | { ok: false; reason: string };

/** The policy file with the anchor in `Certificates.Install`; nothing else in it is touched. */
export function addToFirefoxPolicy(current: string | null, anchor: string): PolicyEdit {
  let policy: Record<string, unknown> = {};
  if (current !== null && current.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(current);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { ok: false, reason: "the policy file is not a JSON object" };
      }
      policy = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, reason: "the policy file is not valid JSON" };
    }
  }
  const policies = isRecord(policy.policies) ? policy.policies : {};
  const certificates = isRecord(policies.Certificates) ? policies.Certificates : {};
  const install = Array.isArray(certificates.Install) ? certificates.Install.map(String) : [];
  if (install.includes(anchor)) return { ok: true, text: current ?? "", changed: false };
  const next = {
    ...policy,
    policies: { ...policies, Certificates: { ...certificates, Install: [...install, anchor] } },
  };
  return { ok: true, text: `${JSON.stringify(next, null, 2)}\n`, changed: true };
}

export function removeFromFirefoxPolicy(current: string | null, anchor: string): PolicyEdit {
  if (current === null || current.trim() === "") return { ok: true, text: "", changed: false };
  let policy: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(current);
    if (!isRecord(parsed)) return { ok: false, reason: "the policy file is not a JSON object" };
    policy = parsed;
  } catch {
    return { ok: false, reason: "the policy file is not valid JSON" };
  }
  const policies = isRecord(policy.policies) ? policy.policies : null;
  const certificates = policies && isRecord(policies.Certificates) ? policies.Certificates : null;
  const install = certificates && Array.isArray(certificates.Install) ? certificates.Install : null;
  if (!install || !install.includes(anchor)) return { ok: true, text: current, changed: false };
  const next = {
    ...policy,
    policies: {
      ...policies,
      Certificates: { ...certificates, Install: install.filter((entry) => entry !== anchor) },
    },
  };
  return { ok: true, text: `${JSON.stringify(next, null, 2)}\n`, changed: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Context {
  io: CliIo;
  run: CommandRunner;
  root: boolean;
  asRoot: (command: string, args: string[]) => Promise<RunResult>;
}

function contextOf(io: CliIo): Context {
  const run = io.run ?? defaultRunner;
  const uid = io.uid ?? process.getuid?.();
  const root = uid === 0;
  return {
    io,
    run,
    root,
    asRoot: (command, args) => (root ? run(command, args) : run("sudo", [command, ...args])),
  };
}

/** Writes a file as root: directly when root, else through a temporary copy and `sudo cp`. */
async function writeAsRoot(ctx: Context, path: string, text: string): Promise<string | null> {
  if (ctx.root) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, { mode: 0o644 });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  const tmp = join(mkdtempSync(join(tmpdir(), "lkup-trust-")), "policies.json");
  writeFileSync(tmp, text, { mode: 0o644 });
  const made = await ctx.asRoot("mkdir", ["-p", dirname(path)]);
  if (made.code !== 0) return failed(made);
  const copied = await ctx.asRoot("cp", [tmp, path]);
  return copied.code === 0 ? null : failed(copied);
}

/** The Firefox policy step, never fatal: the system store is the thing that matters. */
async function firefoxPolicy(ctx: Context, anchor: string, add: boolean): Promise<string> {
  const path = firefoxPolicyPath(ctx.io);
  let current: string | null = null;
  try {
    current = readFileSync(path, "utf8");
  } catch {
    current = null;
  }
  const edit = add ? addToFirefoxPolicy(current, anchor) : removeFromFirefoxPolicy(current, anchor);
  if (!edit.ok) return `Firefox policy ${path} left alone: ${edit.reason}.`;
  if (!edit.changed) {
    return add
      ? `Firefox policy ${path} already lists the certificate.`
      : `Firefox policy ${path} did not list the certificate.`;
  }
  const error = await writeAsRoot(ctx, path, edit.text);
  if (error !== null) return `Firefox policy ${path} not written (${error}).`;
  return add
    ? `Firefox: the certificate is listed in ${path} (Firefox reads it at its next start).`
    : `Firefox: the certificate is no longer listed in ${path}.`;
}

async function installLinuxSystem(
  ctx: Context,
  ca: string,
): Promise<{ code: number; store: string; message?: string; notes: string[] }> {
  const { run, asRoot } = ctx;
  let anchor: string;
  let update: string;
  if (await exists(run, "update-ca-certificates")) {
    anchor = DEBIAN_ANCHOR;
    update = "update-ca-certificates";
  } else if (await exists(run, "update-ca-trust")) {
    anchor = RHEL_ANCHOR;
    update = "update-ca-trust";
  } else if (await exists(run, "trust")) {
    const res = await asRoot("trust", ["anchor", "--store", ca]);
    if (res.code !== 0) {
      return { code: 1, store: "", message: `trust anchor failed (${failed(res)}).`, notes: [] };
    }
    return { code: 0, store: "the system trust store (p11-kit trust anchor)", notes: [] };
  } else {
    return {
      code: 1,
      store: "",
      message: [
        "no known trust tool found (update-ca-certificates, update-ca-trust or trust).",
        `Copy ${ca} into your distribution's CA directory by hand, or import it into the browser.`,
      ].join("\n"),
      notes: [],
    };
  }
  // `install -m 0644`, not `cp`: the data directory's ca.crt is 0640 lkup:lkup, and the anchor must be
  // readable by everyone (`--user --from <anchor>` runs as the person).
  const copy = await asRoot("install", ["-m", "0644", ca, anchor]);
  if (copy.code !== 0) {
    return {
      code: 1,
      store: "",
      message: `install to ${anchor} failed (${failed(copy)}).`,
      notes: [],
    };
  }
  const updated = await asRoot(update, []);
  if (updated.code !== 0) {
    return { code: 1, store: "", message: `${update} failed (${failed(updated)}).`, notes: [] };
  }
  const notes = [await firefoxPolicy(ctx, anchor, true)];
  return { code: 0, store: `${anchor} (${update})`, notes };
}

async function uninstallLinuxSystem(ctx: Context): Promise<{ code: number; lines: string[] }> {
  const { run, asRoot } = ctx;
  const lines: string[] = [];
  for (const anchor of anchorPaths(ctx.io)) {
    if (!existsSync(anchor)) continue;
    const removed = await asRoot("rm", ["-f", anchor]);
    if (removed.code !== 0)
      return { code: 1, lines: [`rm ${anchor} failed (${failed(removed)}).`] };
    const update = anchor === RHEL_ANCHOR ? "update-ca-trust" : "update-ca-certificates";
    if (await exists(run, update)) {
      const args = update === "update-ca-certificates" ? ["--fresh"] : [];
      const updated = await asRoot(update, args);
      if (updated.code !== 0) return { code: 1, lines: [`${update} failed (${failed(updated)}).`] };
    }
    lines.push(`Removed ${anchor} (${update}).`);
    lines.push(await firefoxPolicy(ctx, anchor, false));
  }
  if (lines.length === 0) lines.push("No anchor of LineKeeper Up in the system store.");
  return { code: 0, lines };
}

/** The NSS database of the signed-in person: `~/.pki/nssdb` (`cert9.db`), made when missing. */
function nssDb(io: CliIo): string {
  return join(homeOf(io), ".pki", "nssdb");
}

async function installLinuxUser(
  ctx: Context,
  ca: string,
): Promise<{ code: number; message: string }> {
  const { io, run } = ctx;
  if (!(await exists(run, "certutil"))) {
    return {
      code: 1,
      message:
        "certutil is not installed (apt install libnss3-tools); Chrome can import the file under Settings → Privacy and security → Security → Manage certificates → Authorities.",
    };
  }
  const db = nssDb(io);
  if (!existsSync(join(db, "cert9.db"))) {
    mkdirSync(db, { recursive: true, mode: 0o700 });
    const made = await run("certutil", ["-d", `sql:${db}`, "-N", "--empty-password"]);
    if (made.code !== 0) return { code: 1, message: `certutil -N failed (${failed(made)}).` };
  }
  const added = await run("certutil", [
    "-d",
    `sql:${db}`,
    "-A",
    "-t",
    "C,,",
    "-n",
    NSS_NICKNAME,
    "-i",
    ca,
  ]);
  if (added.code !== 0) return { code: 1, message: `certutil -A failed (${failed(added)}).` };
  return {
    code: 0,
    message: `Trusted: ${ca} added to ${db} as "${NSS_NICKNAME}" (Chrome, Chromium, Brave, Edge; restart the browser).`,
  };
}

async function uninstallLinuxUser(ctx: Context): Promise<{ code: number; message: string }> {
  const { io, run } = ctx;
  if (!(await exists(run, "certutil"))) {
    return { code: 1, message: "certutil is not installed (apt install libnss3-tools)." };
  }
  const db = nssDb(io);
  if (!existsSync(join(db, "cert9.db"))) return { code: 0, message: `No NSS database at ${db}.` };
  const removed = await run("certutil", ["-d", `sql:${db}`, "-D", "-n", NSS_NICKNAME]);
  if (removed.code !== 0) return { code: 1, message: `certutil -D failed (${failed(removed)}).` };
  return { code: 0, message: `Removed "${NSS_NICKNAME}" from ${db}.` };
}

async function runInstall(
  io: CliIo,
  ca: string,
): Promise<{ code: number; store: string; message?: string; notes: string[] }> {
  const platform = io.platform ?? process.platform;
  const ctx = contextOf(io);
  const { run, asRoot } = ctx;

  if (platform === "win32") {
    const res = await run("certutil", ["-addstore", "Root", ca]);
    if (res.code !== 0) {
      return {
        code: 1,
        store: "",
        message: `certutil failed (${failed(res)}). Run this from an administrator prompt.`,
        notes: [],
      };
    }
    return { code: 0, store: "Trusted Root Certification Authorities", notes: [] };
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
      return {
        code: 1,
        store: "",
        message: `security add-trusted-cert failed (${failed(res)}).`,
        notes: [],
      };
    }
    return { code: 0, store: `the System keychain (${MAC_KEYCHAIN})`, notes: [] };
  }

  if (platform === "linux") return installLinuxSystem(ctx, ca);

  return { code: 1, store: "", message: `unsupported platform '${platform}'.`, notes: [] };
}

async function runUninstall(
  io: CliIo,
  ca: string | null,
): Promise<{ code: number; lines: string[] }> {
  const platform = io.platform ?? process.platform;
  const ctx = contextOf(io);
  if (platform === "linux") return uninstallLinuxSystem(ctx);
  if (ca === null) {
    return {
      code: 1,
      lines: [
        `the certificate is needed to find it in the store on ${platform}: pass --data-dir or --from.`,
      ],
    };
  }
  if (platform === "win32") {
    const thumbprint = new X509Certificate(readFileSync(ca, "utf8")).fingerprint.replace(/:/g, "");
    const res = await ctx.run("certutil", ["-delstore", "Root", thumbprint]);
    if (res.code !== 0)
      return {
        code: 1,
        lines: [
          `certutil -delstore failed (${failed(res)}). Run this from an administrator prompt.`,
        ],
      };
    return { code: 0, lines: ["Removed from Trusted Root Certification Authorities."] };
  }
  if (platform === "darwin") {
    const res = await ctx.asRoot("security", ["remove-trusted-cert", "-d", ca]);
    if (res.code !== 0)
      return { code: 1, lines: [`security remove-trusted-cert failed (${failed(res)}).`] };
    return { code: 0, lines: [`Removed from the System keychain (${MAC_KEYCHAIN}).`] };
  }
  return { code: 1, lines: [`unsupported platform '${platform}'.`] };
}

function flagValue(parsed: ReturnType<typeof parseArgs>, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export const trustCommand: Command = {
  name: NAME,
  summary: SUMMARY,
  usage: USAGE,
  async run(args, io) {
    const [action, ...rest] = args;

    if (action === undefined) {
      return usageError(
        io,
        USAGE,
        "trust requires a sub-action: 'export', 'install' or 'uninstall'",
      );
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
      const flagDir = flagValue(parsed, "--data-dir");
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
      const parsed = parseArgs(rest, {
        valueFlags: ["--data-dir", "--from", "--expect"],
        booleanFlags: ["--user"],
      });
      const usage =
        "lkup trust install [--user] [--from <file>] [--expect <sha256:…>] [--data-dir <dir>]";
      const flagDir = flagValue(parsed, "--data-dir");
      if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
        return printHelp(
          io,
          "trust install",
          "Install the local CA certificate into this OS's trust stores.",
          usage,
          installBody(candidateDataDirs(io, flagDir)[0] ?? "<data dir>"),
        );
      }
      if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
        const bad = parsed.unknown[0] ?? parsed.positionals[0];
        return usageError(io, usage, `unexpected argument '${bad}'`);
      }
      const expect = flagValue(parsed, "--expect");
      if (expect !== undefined && !/^sha256:[A-Za-z0-9+/]+=*$/.test(expect)) {
        return usageError(io, usage, "--expect takes the fingerprint as sha256:<base64>");
      }
      const ca = findCa(io, flagDir, flagValue(parsed, "--from"));
      if (!ca.ok) {
        io.stderr.write(`lkup ${NAME} install: ${ca.message}\n`);
        return 1;
      }
      if (expect !== undefined) {
        let actual: string;
        try {
          actual = spkiFingerprint(readFileSync(ca.path, "utf8"));
        } catch (err) {
          io.stderr.write(
            `lkup ${NAME} install: ${ca.path} is not a certificate (${err instanceof Error ? err.message : String(err)})\n`,
          );
          return 1;
        }
        if (actual !== expect) {
          io.stderr.write(
            `lkup ${NAME} install: fingerprint mismatch: ${ca.path} is ${actual}, expected ${expect}. Nothing was installed.\n`,
          );
          return 1;
        }
      }
      if (parsed.flags.has("--user")) {
        if ((io.platform ?? process.platform) !== "linux") {
          io.stderr.write(
            `lkup ${NAME} install: --user is for Linux (the NSS database of Chrome); on this OS the system store is what browsers read.\n`,
          );
          return 1;
        }
        const res = await installLinuxUser(contextOf(io), ca.path);
        (res.code === 0 ? io.stdout : io.stderr).write(
          `${res.code === 0 ? "" : `lkup ${NAME} install: `}${res.message}\n`,
        );
        return res.code;
      }
      const res = await runInstall(io, ca.path);
      if (res.code !== 0) {
        io.stderr.write(`lkup ${NAME} install: ${res.message ?? "failed"}\n`);
        return res.code;
      }
      const lines = [`Trusted: ${ca.path} added to ${res.store}.`, ...res.notes];
      if ((io.platform ?? process.platform) === "linux") {
        lines.push(
          "Chrome, Chromium, Brave and Edge keep their own database: as the person who uses them, run: lkup trust install --user",
        );
      } else {
        lines.push(
          "Restart the browser. Firefox keeps its own store: set security.enterprise_roots.enabled in about:config (Windows, macOS) or import the file under Settings → Privacy & Security → Certificates.",
        );
      }
      io.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    }

    if (action === "uninstall") {
      const parsed = parseArgs(rest, {
        valueFlags: ["--data-dir", "--from"],
        booleanFlags: ["--user"],
      });
      const usage = "lkup trust uninstall [--user] [--from <file>] [--data-dir <dir>]";
      const flagDir = flagValue(parsed, "--data-dir");
      if (parsed.flags.has("--help") || parsed.flags.has("-h")) {
        return printHelp(
          io,
          "trust uninstall",
          "Remove the local CA certificate from this OS's trust stores.",
          usage,
          installBody(candidateDataDirs(io, flagDir)[0] ?? "<data dir>"),
        );
      }
      if (parsed.unknown.length > 0 || parsed.positionals.length > 0) {
        const bad = parsed.unknown[0] ?? parsed.positionals[0];
        return usageError(io, usage, `unexpected argument '${bad}'`);
      }
      if (parsed.flags.has("--user")) {
        if ((io.platform ?? process.platform) !== "linux") {
          io.stderr.write(`lkup ${NAME} uninstall: --user is for Linux.\n`);
          return 1;
        }
        const res = await uninstallLinuxUser(contextOf(io));
        (res.code === 0 ? io.stdout : io.stderr).write(
          `${res.code === 0 ? "" : `lkup ${NAME} uninstall: `}${res.message}\n`,
        );
        return res.code;
      }
      const ca = findCa(io, flagDir, flagValue(parsed, "--from"));
      const res = await runUninstall(io, ca.ok ? ca.path : null);
      if (res.code !== 0) {
        io.stderr.write(`lkup ${NAME} uninstall: ${res.lines.join("\n")}\n`);
        return res.code;
      }
      io.stdout.write(`${res.lines.join("\n")}\n`);
      return 0;
    }

    return usageError(io, USAGE, `unknown trust sub-action '${action}'`);
  },
};
