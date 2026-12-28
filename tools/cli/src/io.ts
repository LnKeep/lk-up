// The CLI never touches process.* directly outside bin.ts, so runCli() stays
// unit-testable and so the server binary can embed it later (track A) with
// whatever io it has on hand.

/** Anything with a fire-and-forget write(chunk) — matches process.stdout/stderr. */
export interface CliStream {
  write(chunk: string): void;
}

/** What a command that ran on this machine answered (`trust install`, contracts §51). */
export interface RunResult {
  /** The exit code, or null when the process was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the command could not be started at all (not found, not executable). */
  error?: string;
}

/** Runs a command with arguments (no shell) and captures its output. */
export type CommandRunner = (command: string, args: string[]) => Promise<RunResult>;

export interface CliIo {
  stdout: CliStream;
  stderr: CliStream;
  env: Record<string, string | undefined>;
  cwd: string;
  /** Defaults to process.platform. Overridable so tests can exercise every OS branch. */
  platform?: string;
  /** Defaults to the global fetch. Overridable so `status` can be tested without a network. */
  fetch?: typeof fetch;
  /**
   * Runs the OS commands of `trust install` (contracts §51). Defaults to a real `spawnSync`;
   * tests inject a fake so no trust store is ever touched.
   */
  run?: CommandRunner;
  /** Defaults to `process.getuid()`; `trust install` skips sudo for root. Overridable for tests. */
  uid?: number;
  /**
   * Reads a secret (a passphrase) from the terminal without echoing it; null when the person
   * cancelled. Absent when there is no terminal: commands then take the secret from the
   * environment (`LKUP_KEYS_PASSPHRASE`) or refuse.
   */
  readSecret?: (prompt: string) => Promise<string | null>;
  /**
   * Reads one line from the terminal, echoed (`lkup setup`, contracts §197); null when the person
   * cancelled (Ctrl-C, Ctrl-D). Absent when there is no terminal: the wizard then only reports.
   */
  readLine?: (prompt: string) => Promise<string | null>;
  /**
   * The process's standard input as chunks of bytes, for the commands that speak on it (`lkup mcp`,
   * contracts §123.9). Absent when the host has none; `bin.ts` and the server binary pass `process.stdin`.
   */
  stdin?: AsyncIterable<Uint8Array>;
}
