// The Mac App Store helper (contracts §111) is started by launchd from a static plist: there is no
// shell redirect, so with `LKUP_APP_GROUP` set `lkup serve` writes its own log files in the app group
// container: `logs/server.log` (log, info, debug, the server's `[lkup]` lines) and
// `logs/server.err.log` (warn, error). Append-only; if they cannot be created the normal console stays.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { appGroupDir } from "./config.ts";

export const LOG_DIR = "logs";
export const OUT_LOG = "server.log";
export const ERR_LOG = "server.err.log";

type ConsoleMethod = (...args: unknown[]) => void;

/** The part of `console` that is rerouted; the real `console` fits it. */
export interface ConsoleLike {
  log: ConsoleMethod;
  info: ConsoleMethod;
  debug: ConsoleMethod;
  warn: ConsoleMethod;
  error: ConsoleMethod;
}

export interface FileLogging {
  logDir: string;
  /** For `CliIo`: the same files for what the server writes to `io.stdout` / `io.stderr`. */
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
  /** Puts the original console methods back (tests). */
  restore(): void;
}

export interface FileLoggingOptions {
  /** Injected in tests; see `appGroupDir`. */
  home?: string;
  /** Defaults to the global `console`. */
  console?: ConsoleLike;
}

/** `lkup`, `lkup serve` and a bare option mean `serve` (as in `runCli`); `--help` and `--version` do not. */
export function isServeInvocation(argv: readonly string[]): boolean {
  const first = argv[0];
  if (first === undefined || first === "serve") return true;
  return first.startsWith("-") && !["--help", "-h", "--version", "-V"].includes(first);
}

/**
 * With `LKUP_APP_GROUP` set (non-blank), routes `console.log/info/debug` to `server.log` and
 * `console.warn/error` to `server.err.log` (`util.format` semantics, one line per call) and nothing
 * else to the terminal. Returns undefined when the variable is unset or the log directory or files
 * cannot be created; a later write error is dropped, logging never stops the server.
 */
export function installFileLogging(
  env: Readonly<Record<string, string | undefined>>,
  options: FileLoggingOptions = {},
): FileLogging | undefined {
  const group = env.LKUP_APP_GROUP?.trim();
  if (!group) return undefined;
  const con = options.console ?? console;

  let logDir: string;
  let outFile: string;
  let errFile: string;
  try {
    logDir = join(appGroupDir(group, options.home), LOG_DIR);
    mkdirSync(logDir, { recursive: true });
    outFile = join(logDir, OUT_LOG);
    errFile = join(logDir, ERR_LOG);
    appendFileSync(outFile, "");
    appendFileSync(errFile, "");
  } catch {
    return undefined;
  }

  const sink = (file: string) => (chunk: string) => {
    try {
      appendFileSync(file, chunk);
    } catch {
      // Dropped: a full disk must not take the server down.
    }
  };
  const toOut = sink(outFile);
  const toErr = sink(errFile);
  const line =
    (write: (chunk: string) => void): ConsoleMethod =>
    (...args) =>
      write(`${format(...args)}\n`);

  const original = {
    log: con.log,
    info: con.info,
    debug: con.debug,
    warn: con.warn,
    error: con.error,
  };
  con.log = line(toOut);
  con.info = line(toOut);
  con.debug = line(toOut);
  con.warn = line(toErr);
  con.error = line(toErr);

  return {
    logDir,
    stdout: { write: toOut },
    stderr: { write: toErr },
    restore() {
      Object.assign(con, original);
    },
  };
}
