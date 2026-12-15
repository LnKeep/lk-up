// `openClientDb` (phase 1 contracts §3): picks the backend for the platform the bundle runs on.

import type { WebSqliteStart } from "./backends/web/client.ts";
import { MemoryClientDb } from "./memory-db.ts";
import { SqlClientDb } from "./sql-db.ts";
import type { ClientDb, OutboxCipher } from "./types.ts";

/** The code of the error an attempt that hit its limit fails with. */
export const OPEN_TIMEOUT = "open_timeout";
/** Longest one attempt may take, and when `onWaiting` is first told (contracts §125.1). */
export const OPEN_ATTEMPT_TIMEOUT_MS = 5000;
export const OPEN_WAITING_AFTER_MS = 4000;

export interface OpenClientDbOptions {
  /** Database name; one per app install. */
  name?: string;
  /** `auto` (default) picks native inside Capacitor, OPFS in a browser, memory otherwise. */
  platform?: "auto" | "web" | "native" | "memory";
  /** Called when a persistent backend was wanted but the memory fallback had to be used. */
  onFallback?: (reason: string) => void;
  /** Encrypts the per-person queue at rest (§12); the memory fallback ignores it. */
  cipher?: OutboxCipher;
  /**
   * Longest one open attempt on the web backend may take (default `OPEN_ATTEMPT_TIMEOUT_MS`): the
   * VFS waits for the database's Web Lock without a limit, so an attempt that has not answered by
   * then is killed (its worker is terminated) and, as contention, tried again (contracts §125.1).
   */
  attemptTimeoutMs?: number;
  /**
   * Told that the open is taking long: once `OPEN_WAITING_AFTER_MS` after it began and then after
   * each failed attempt (contracts §125.1). Never called for an open that finishes in time.
   */
  onWaiting?: (info: OpenWaiting) => void;
  /** A test seam: starts the web worker backend (default `startWorkerSqlite`). */
  openWeb?: (name: string) => WebSqliteStart;
}

/** What `onWaiting` is told. */
export interface OpenWaiting {
  /** Attempts that have failed so far. */
  attempts: number;
  /** Milliseconds since `openClientDb` began. */
  sinceMs: number;
  /**
   * `slow`: the timer fired and the attempt in flight has not answered; `open_timeout`: the last
   * attempt hit its limit; `busy`: it failed and is tried again (contention, or a failure that may
   * be one in disguise).
   */
  reason: "slow" | typeof OPEN_TIMEOUT | "busy";
}

export const DEFAULT_DB_NAME = "lkup-client";

/** True inside a Capacitor shell (the native bridge defines `Capacitor` before the app loads). */
export function isNativePlatform(): boolean {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return typeof cap?.isNativePlatform === "function" ? cap.isNativePlatform() : false;
}

function hasWorkerAndOpfsApi(): boolean {
  if (typeof Worker === "undefined") return false;
  const storage = (globalThis.navigator as Navigator | undefined)?.storage;
  return storage !== undefined && typeof storage.getDirectory === "function";
}

export async function openClientDb(opts: OpenClientDbOptions = {}): Promise<ClientDb> {
  const name = opts.name ?? DEFAULT_DB_NAME;
  const platform = opts.platform ?? "auto";
  if (platform === "memory") return new MemoryClientDb();

  if (platform === "native" || (platform === "auto" && isNativePlatform())) {
    const { openCapacitorSqlite } = await import("./backends/capacitor.ts");
    return SqlClientDb.open(await openCapacitorSqlite(name), "capacitor", { cipher: opts.cipher });
  }

  if (!opts.openWeb && !hasWorkerAndOpfsApi()) {
    opts.onFallback?.("no_opfs");
    return new MemoryClientDb("no_opfs");
  }
  const began = Date.now();
  const timeoutMs = opts.attemptTimeoutMs ?? OPEN_ATTEMPT_TIMEOUT_MS;
  let failed = 0;
  let others = 0;
  let waiting = false;
  const tell = (reason: OpenWaiting["reason"]) =>
    opts.onWaiting?.({ attempts: failed, sinceMs: Date.now() - began, reason });
  const slowTimer = setTimeout(() => {
    waiting = true;
    tell("slow");
  }, OPEN_WAITING_AFTER_MS);
  // Contention is waited out for as long as the page lives: the fallback to memory would drop
  // the session (§34). The VFS reports it as an SQLite error ("disk I/O error", "unable to open")
  // and only logs the DOMException, so any other failure is still given OPFS_OPEN_ATTEMPTS
  // attempts before it is believed; a missing OPFS is not worth any.
  const worthWaiting = (e: unknown) =>
    !isNoOpfs(e) && (isContention(e) || others < OPFS_OPEN_ATTEMPTS);
  try {
    const start = opts.openWeb ?? (await import("./backends/web/client.ts")).startWorkerSqlite;
    // The access handles are taken lazily (the VFS asks for them at the first read, which may be
    // the migration, not the open), so the whole open is one attempt: a failed one kills its
    // worker before the next.
    return await retryTransient(
      async () => {
        try {
          return await openAttempt(start, name, timeoutMs, opts.cipher);
        } catch (e) {
          failed += 1;
          if (!isContention(e)) others += 1;
          if (waiting && worthWaiting(e)) tell(isOpenTimeout(e) ? OPEN_TIMEOUT : "busy");
          throw e;
        }
      },
      Number.POSITIVE_INFINITY,
      OPFS_OPEN_RETRY_MS,
      undefined,
      worthWaiting,
      OPFS_OPEN_RETRY_MAX_MS,
    );
  } catch (e) {
    const reason =
      e && typeof e === "object" && "code" in e && typeof e.code === "string"
        ? e.code
        : e instanceof Error
          ? e.message
          : String(e);
    opts.onFallback?.(reason);
    return new MemoryClientDb(reason);
  } finally {
    clearTimeout(slowTimer);
  }
}

/** One attempt: the worker, the database and the migration, within `timeoutMs` (contracts §125.1). */
async function openAttempt(
  start: (name: string) => WebSqliteStart,
  name: string,
  timeoutMs: number,
  cipher: OutboxCipher | undefined,
): Promise<ClientDb> {
  const { sqlite, opened } = start(name);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      opened.then(() => SqlClientDb.open(sqlite, "opfs", { cipher })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new OpenTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } catch (e) {
    sqlite.terminate();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

class OpenTimeoutError extends Error {
  readonly code = OPEN_TIMEOUT;
  constructor(timeoutMs: number) {
    super(`opening the local database took longer than ${timeoutMs} ms`);
    this.name = "OpenTimeoutError";
  }
}

function isOpenTimeout(e: unknown): boolean {
  return e instanceof OpenTimeoutError;
}

/** The two failures that mean someone else holds the database: waited out, never a reason to fall back. */
function isContention(e: unknown): boolean {
  return isOpenTimeout(e) || isTransientOpfsError(e);
}

/**
 * Attempts at the OPFS open before the memory fallback for a failure that is not contention, and
 * the base wait between attempts (the k-th pause is `min(250·k, OPFS_OPEN_RETRY_MAX_MS)`).
 */
export const OPFS_OPEN_ATTEMPTS = 5;
export const OPFS_OPEN_RETRY_MS = 250;
export const OPFS_OPEN_RETRY_MAX_MS = 1000;

/**
 * The failure a tab reloaded quickly gets: the previous document's worker still holds the
 * database file's access handle ("Access Handles cannot be created if there is another open
 * Access Handle…", a `NoModificationAllowedError`), which clears within a moment. The VFS only
 * logs that exception and answers SQLite with `SQLITE_CANTOPEN`, so what reaches the caller is
 * "unable to open database file" or, when the connection itself could not be opened, the bare
 * name of the failed call, `sqlite3_open_v2` (wa-sqlite words an error without a database handle
 * with the function's name; measured with the three files held by another tab, contracts §125.1).
 * Falling back to memory at once gave the app a fresh database —
 * and so a new node identity — under the old session token, whose ops the server then refused
 * without a receipt (contracts §34).
 */
export function isTransientOpfsError(e: unknown): boolean {
  const name = e && typeof e === "object" && "name" in e ? String(e.name) : "";
  const message = e instanceof Error ? e.message : String(e);
  return (
    name === "NoModificationAllowedError" ||
    /NoModificationAllowedError|access handle|unable to open database|SQLITE_CANTOPEN|SQLITE_BUSY|database is locked|sqlite3_open_v2/i.test(
      message,
    )
  );
}

/** The worker's `no_opfs`: the origin private file system is not there at all, no use waiting. */
function isNoOpfs(e: unknown): boolean {
  return (
    e !== null &&
    typeof e === "object" &&
    "code" in e &&
    (e as { code?: unknown }).code === "no_opfs"
  );
}

/**
 * Runs `open`, retrying a failure `retriable` accepts (default: `isTransientOpfsError`) up to
 * `attempts` times with a wait growing by `delayMs` each time, at most `maxDelayMs` (250, 500, 750,
 * 1000 ms with the defaults of `openClientDb`). Any other error, or the last attempt's, is thrown
 * as is.
 */
export async function retryTransient<T>(
  open: () => Promise<T>,
  attempts = OPFS_OPEN_ATTEMPTS,
  delayMs = OPFS_OPEN_RETRY_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  retriable: (e: unknown) => boolean = isTransientOpfsError,
  maxDelayMs = Number.POSITIVE_INFINITY,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await open();
    } catch (e) {
      if (attempt >= attempts || !retriable(e)) throw e;
      await sleep(Math.min(delayMs * attempt, maxDelayMs));
    }
  }
}
