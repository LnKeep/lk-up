// Messages between the main thread and the SQLite worker (web backend).

import type { SqlParams } from "../../types.ts";

export type WorkerRequest =
  | { id: number; kind: "open"; name: string }
  | { id: number; kind: "exec"; sql: string }
  | { id: number; kind: "run"; sql: string; params: SqlParams }
  | { id: number; kind: "all"; sql: string; params: SqlParams }
  | { id: number; kind: "batch"; statements: ReadonlyArray<{ sql: string; params?: SqlParams }> }
  | { id: number; kind: "close" };

/** A request before the client assigns its id (distributes over the union). */
export type WorkerCall = WorkerRequest extends infer R
  ? R extends { id: number }
    ? Omit<R, "id">
    : never
  : never;

export type WorkerResponse =
  | { id: number; ok: true; result?: unknown }
  | { id: number; ok: false; error: string; code?: string };

/** `open` fails with this code when the origin private file system is not usable. */
export const NO_OPFS = "no_opfs";
