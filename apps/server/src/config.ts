import { accessSync, constants, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { splitExtraSans } from "./certs.ts";
import { isSemver, MIN_CLIENT_VERSION } from "./client-version.ts";

export const MODES = ["authority", "replica", "cloud"] as const;
export type Mode = (typeof MODES)[number];

export const DEFAULT_PORT = 8420;
export const DEFAULT_HOST = "0.0.0.0";
export const DEFAULT_MODE: Mode = "authority";
/** Plan 5.10: a signed-in device locks after this long without a successful authenticated call. */
export const DEFAULT_OFFLINE_LIMIT_H = 72;
/** Plan 5.2: journal files and `ops` rows older than this are pruned (contracts §11). */
export const DEFAULT_RETENTION_DAYS = 180;

export interface ServerConfig {
  /** Absolute path of the data directory (plan 5.3). */
  dataDir: string;
  /** HTTPS listen port. */
  port: number;
  /** Listen address. */
  host: string;
  mode: Mode;
  /** Absolute path of a web build directory that overrides the embedded build, or undefined. */
  webDir: string | undefined;
  /** Fixed code of the first admin invite (`XXXX-XXXX`, tests and the e2e stand), or undefined. */
  firstInvite: string | undefined;
  /** Oldest client the server accepts (`LKUP_MIN_CLIENT_VERSION`, default `MIN_CLIENT_VERSION`). */
  minClientVersion: string;
  /** Offline limit in seconds handed to clients (`LKUP_OFFLINE_LIMIT_H`, default 72 h); 0 = no limit. */
  offlineLimitS: number;
  /** Retention window in days (`LKUP_RETENTION_DAYS`, default 180); 0 = never prune. */
  retentionDays: number;
  /** `LKUP_DEMO=1`: fill an empty plant with the demo plant at start (contracts §33). */
  demo: boolean;
  /**
   * `LKUP_EXTRA_SANS`: extra names and addresses for the certificate (contracts §51), comma-separated,
   * as given; validated where they are used (an invalid one is logged and shown, never fatal).
   */
  extraSans: string[];
  /**
   * `LKUP_NEW_ORG_MODULES` (contracts §95.1): which modules the first-run seed turns on for the new
   * organization — `core` (the default: work orders, assets and requests, every optional module
   * off) or `all` (no `modules` key at all, so everything is on, as on a plant made before §95; the
   * e2e servers use it).
   */
  newOrgModules: NewOrgModules;
  /**
   * `LKUP_WAIT_FOR_NETWORK` (contracts §133): whole seconds the server waits at start for a LAN
   * address before it issues the TLS leaf; default 0 = do not wait. Anything invalid counts as 0.
   */
  waitForNetworkSeconds: number;
}

export const NEW_ORG_MODULES = ["core", "all"] as const;
export type NewOrgModules = (typeof NEW_ORG_MODULES)[number];

export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface ConfigOptions {
  cwd?: string;
  platform?: NodeJS.Platform;
  /**
   * Injected in tests. Without `LKUP_APP_GROUP` it is the base of the per-user data dir fallback
   * (default `homedir()`); with it, it replaces the password-database home the group container
   * lives under (default `userInfo().homedir`, never `$HOME`).
   */
  home?: string;
  /** Injected in tests; defaults to a real writability probe. */
  isWritable?: (dir: string) => boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Parses the LKUP_* environment variables. Throws ConfigError on invalid values so the server refuses
 * to start with a clear message instead of silently falling back.
 */
export function loadConfig(env: Env = process.env, options: ConfigOptions = {}): ServerConfig {
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const isWritable = options.isWritable ?? defaultIsWritable;

  // Contracts §111: the Mac App Store helper has no per-user environment, so its data folder and
  // the few settings it needs come from its app group container (explicit LKUP_* still wins).
  const appGroup = nonEmpty(env.LKUP_APP_GROUP);
  const groupDir = appGroup === undefined ? undefined : appGroupDir(appGroup, options.home);
  const file: ServerJson =
    groupDir === undefined ? {} : readServerJson(join(groupDir, SERVER_JSON));

  const webDirRaw = nonEmpty(env.LKUP_WEB_DIR);
  const dataDirRaw = nonEmpty(env.LKUP_DATA_DIR);
  const portRaw = nonEmpty(env.LKUP_PORT);
  const demoRaw = nonEmpty(env.LKUP_DEMO);
  const extraSansRaw = nonEmpty(env.LKUP_EXTRA_SANS);
  return {
    dataDir:
      dataDirRaw === undefined && groupDir !== undefined
        ? ensureDir(join(groupDir, GROUP_DATA_DIR))
        : resolveDataDir(dataDirRaw, { cwd, platform, home, isWritable }),
    port: portRaw === undefined ? (file.port ?? DEFAULT_PORT) : parsePort(portRaw),
    host: nonEmpty(env.LKUP_HOST) ?? file.host ?? DEFAULT_HOST,
    mode: parseMode(nonEmpty(env.LKUP_MODE)),
    webDir: webDirRaw === undefined ? undefined : resolve(cwd, webDirRaw),
    firstInvite: parseFirstInvite(nonEmpty(env.LKUP_FIRST_INVITE)),
    minClientVersion: parseMinClientVersion(nonEmpty(env.LKUP_MIN_CLIENT_VERSION)),
    offlineLimitS: parseOfflineLimit(nonEmpty(env.LKUP_OFFLINE_LIMIT_H)),
    retentionDays: parseRetentionDays(nonEmpty(env.LKUP_RETENTION_DAYS)),
    demo: demoRaw === undefined ? (file.demo ?? false) : parseDemo(demoRaw),
    extraSans: extraSansRaw === undefined ? (file.extraSans ?? []) : splitExtraSans(extraSansRaw),
    newOrgModules: parseNewOrgModules(nonEmpty(env.LKUP_NEW_ORG_MODULES)),
    waitForNetworkSeconds: parseWaitForNetwork(nonEmpty(env.LKUP_WAIT_FOR_NETWORK)),
  };
}

/** The folder under `~/Library/Group Containers` that `LKUP_APP_GROUP` names (contracts §111). */
const GROUP_CONTAINERS = ["Library", "Group Containers"] as const;
/** The default data directory inside the group container. */
const GROUP_DATA_DIR = "lkup";
/** The settings file in the group container, next to the data directory. */
export const SERVER_JSON = "server.json";

/**
 * `<real home>/Library/Group Containers/<group>`: the real home is the password-database one
 * (`userInfo().homedir`), because a sandboxed process may have `$HOME` pointing at its own
 * container. `home` is injected by tests only.
 */
export function appGroupDir(group: string, home?: string): string {
  let base = home;
  if (base === undefined) {
    try {
      base = realHome(userInfo().homedir);
    } catch (err) {
      throw new ConfigError(
        `LKUP_APP_GROUP is set but the home directory is unknown: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return join(base, ...GROUP_CONTAINERS, group);
}

/**
 * Inside the App Sandbox the password-database home reads as the process's own container
 * (`/Users/x/Library/Containers/<bundle id>/Data`), where `Library/Group Containers/<group>` is a
 * private copy nobody else sees (seen 2026-10-03 on the first sandboxed run). The real group
 * container is under the real home, which is what comes before `/Library/Containers/…/Data`.
 */
export function realHome(home: string): string {
  const match = /^(.*)\/Library\/Containers\/[^/]+\/Data\/?$/.exec(home);
  return match?.[1] ? match[1] : home;
}

/** The keys of `server.json` this server reads; each is absent when the file does not set it. */
interface ServerJson {
  port?: number;
  host?: string;
  demo?: boolean;
  extraSans?: string[];
}

/**
 * Reads `server.json` from the app group container (contracts §111). A missing file is fine; a file
 * that is not a JSON object or has a wrongly typed or out-of-range known key throws ConfigError
 * naming the file and the key. Unknown keys are ignored.
 */
export function readServerJson(path: string): ServerJson {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ConfigError(
      `${path} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(
      `${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(`${path} must be a JSON object`);
  }
  const raw = parsed as Record<string, unknown>;
  const out: ServerJson = {};
  if (raw.port !== undefined) {
    const port = raw.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ConfigError(
        `${path}: "port" must be an integer between 1 and 65535, got ${JSON.stringify(port)}`,
      );
    }
    out.port = port;
  }
  if (raw.host !== undefined) {
    const host = typeof raw.host === "string" ? raw.host.trim() : "";
    if (host.length === 0) {
      throw new ConfigError(
        `${path}: "host" must be a non-empty string, got ${JSON.stringify(raw.host)}`,
      );
    }
    out.host = host;
  }
  if (raw.demo !== undefined) {
    if (typeof raw.demo !== "boolean") {
      throw new ConfigError(
        `${path}: "demo" must be true or false, got ${JSON.stringify(raw.demo)}`,
      );
    }
    out.demo = raw.demo;
  }
  if (raw.extraSans !== undefined) {
    const sans = raw.extraSans;
    if (!Array.isArray(sans) || !sans.every((entry) => typeof entry === "string")) {
      throw new ConfigError(
        `${path}: "extraSans" must be an array of strings, got ${JSON.stringify(sans)}`,
      );
    }
    out.extraSans = (sans as string[]).map((s) => s.trim()).filter((s) => s.length > 0);
  }
  return out;
}

function ensureDir(dir: string): string {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new ConfigError(
      `cannot create the data directory ${dir}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return dir;
}

const TRUE_WORDS = ["1", "true", "yes", "on"];
const FALSE_WORDS = ["0", "false", "no", "off"];

/** `LKUP_DEMO`: `1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off` (any case); unset = off. */
export function parseDemo(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  const word = raw.toLowerCase();
  if (TRUE_WORDS.includes(word)) return true;
  if (FALSE_WORDS.includes(word)) return false;
  throw new ConfigError(`LKUP_DEMO must be 1 or 0 (true/false, yes/no, on/off), got "${raw}"`);
}

/** `LKUP_NEW_ORG_MODULES`: `core` or `all` (any case); unset = `core` (contracts §95.1). */
export function parseNewOrgModules(raw: string | undefined): NewOrgModules {
  if (raw === undefined) return "core";
  const word = raw.toLowerCase();
  if ((NEW_ORG_MODULES as readonly string[]).includes(word)) return word as NewOrgModules;
  throw new ConfigError(`LKUP_NEW_ORG_MODULES must be core or all, got "${raw}"`);
}

/** The longest `LKUP_WAIT_FOR_NETWORK` the server accepts, in seconds. */
export const MAX_WAIT_FOR_NETWORK_S = 300;

/**
 * `LKUP_WAIT_FOR_NETWORK`: whole seconds, 0..300; unset = 0 (do not wait). Unlike the other numbers
 * a bad value does not stop the server (a typo here must not keep a service from starting after a
 * reboot): non-numbers, negatives, fractions and anything above 300 count as 0.
 */
export function parseWaitForNetwork(raw: string | undefined): number {
  if (raw === undefined || !/^\d{1,4}$/.test(raw)) {
    return 0;
  }
  const seconds = Number(raw);
  return seconds <= MAX_WAIT_FOR_NETWORK_S ? seconds : 0;
}

/** Days, `0` = never prune. */
export function parseRetentionDays(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_RETENTION_DAYS;
  }
  if (!NON_NEGATIVE_NUMBER.test(raw)) {
    throw new ConfigError(
      `LKUP_RETENTION_DAYS must be a non-negative number of days, got "${raw}"`,
    );
  }
  return Number(raw);
}

const NON_NEGATIVE_NUMBER = /^\d+(\.\d+)?$/;

/** Hours, fractional allowed (`0.01` = 36 s for a stand), `0` = no limit; returned as whole seconds. */
export function parseOfflineLimit(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_OFFLINE_LIMIT_H * 3600;
  }
  if (!NON_NEGATIVE_NUMBER.test(raw)) {
    throw new ConfigError(
      `LKUP_OFFLINE_LIMIT_H must be a non-negative number of hours, got "${raw}"`,
    );
  }
  return Math.round(Number(raw) * 3600);
}

/** SemVer `major.minor.patch` (a pre-release suffix is allowed and ignored in comparisons). */
export function parseMinClientVersion(raw: string | undefined): string {
  if (raw === undefined) {
    return MIN_CLIENT_VERSION;
  }
  if (!isSemver(raw)) {
    throw new ConfigError(
      `LKUP_MIN_CLIENT_VERSION must be a SemVer version (major.minor.patch), got "${raw}"`,
    );
  }
  return raw;
}

/** Eight upper-case base32 characters, optionally grouped `XXXX-XXXX`; compared without the dash. */
const INVITE_CODE = /^[A-Z2-7]{4}-?[A-Z2-7]{4}$/;

export function parseFirstInvite(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const code = raw.toUpperCase();
  if (!INVITE_CODE.test(code)) {
    throw new ConfigError(
      `LKUP_FIRST_INVITE must be 8 base32 characters (A-Z, 2-7) as XXXX-XXXX, got "${raw}"`,
    );
  }
  return code.replace("-", "");
}

export function parsePort(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_PORT;
  }
  if (!/^\d{1,5}$/.test(raw)) {
    throw new ConfigError(`LKUP_PORT must be an integer between 1 and 65535, got "${raw}"`);
  }
  const port = Number(raw);
  if (port < 1 || port > 65535) {
    throw new ConfigError(`LKUP_PORT must be between 1 and 65535, got ${port}`);
  }
  return port;
}

export function parseMode(raw: string | undefined): Mode {
  if (raw === undefined) {
    return DEFAULT_MODE;
  }
  const mode = raw.toLowerCase();
  if (!isMode(mode)) {
    throw new ConfigError(`LKUP_MODE must be one of ${MODES.join(" | ")}, got "${raw}"`);
  }
  return mode;
}

function isMode(value: string): value is Mode {
  return (MODES as readonly string[]).includes(value);
}

interface DataDirContext {
  cwd: string;
  platform: NodeJS.Platform;
  home: string;
  isWritable: (dir: string) => boolean;
}

/**
 * LKUP_DATA_DIR wins. Otherwise `./data` next to the current working directory when that is writable,
 * else the platform's per-user data directory (contract in phase0 rules).
 */
export function resolveDataDir(raw: string | undefined, ctx: DataDirContext): string {
  if (raw !== undefined) {
    return resolve(ctx.cwd, raw);
  }
  const local = resolve(ctx.cwd, "data");
  const probe = existsSync(local) ? local : ctx.cwd;
  if (ctx.isWritable(probe)) {
    return local;
  }
  return platformDataDir(ctx.platform, ctx.home, process.env);
}

export function platformDataDir(platform: NodeJS.Platform, home: string, env: Env): string {
  switch (platform) {
    case "win32": {
      const base =
        nonEmpty(env.LOCALAPPDATA) ?? nonEmpty(env.APPDATA) ?? join(home, "AppData", "Local");
      return join(base, "lkup");
    }
    case "darwin":
      return join(home, "Library", "Application Support", "lkup");
    default: {
      const base = nonEmpty(env.XDG_DATA_HOME) ?? join(home, ".local", "share");
      return join(base, "lkup");
    }
  }
}

function defaultIsWritable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}
