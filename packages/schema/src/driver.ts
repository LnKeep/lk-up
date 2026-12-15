/**
 * Canonical SQLite driver interface (phase 0 contract, shared with apps/server).
 *
 * The server keeps an identical copy next to its bun:sqlite implementation; the integrator
 * dedupes after merge. Do not change the shape without updating both.
 */
export type SqlValue = string | number | bigint | boolean | null | Uint8Array;
export type SqlParams = ReadonlyArray<SqlValue> | Readonly<Record<string, SqlValue>>;

export interface SqliteDriver {
  /** Runs one or more statements without parameters (DDL, PRAGMA, migrations). */
  exec(sql: string): void;
  /** Runs a single statement that returns no rows. */
  run(sql: string, params?: SqlParams): { changes: number; lastInsertRowid: number | bigint };
  /** Runs a query and returns every row. */
  all<T = Record<string, unknown>>(sql: string, params?: SqlParams): T[];
  /** Runs a query and returns the first row, or undefined. */
  get<T = Record<string, unknown>>(sql: string, params?: SqlParams): T | undefined;
  /**
   * Runs `fn` inside a transaction. The outermost call opens `BEGIN IMMEDIATE`; nested calls
   * open a `SAVEPOINT`, so an inner failure rolls back only the inner work when caught outside.
   */
  transaction<T>(fn: () => T): T;
  close(): void;
}

/** PRAGMAs every LineKeeper Up database is opened with (plan 5.2: durable commits in WAL mode). */
export const OPEN_PRAGMAS: readonly string[] = [
  "PRAGMA journal_mode=WAL",
  "PRAGMA synchronous=FULL",
  "PRAGMA foreign_keys=ON",
];
