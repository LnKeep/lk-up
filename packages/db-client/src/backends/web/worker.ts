// The SQLite worker (web backend): wa-sqlite, synchronous build, on `OPFSCoopSyncVFS`.
//
// Why this VFS: it is synchronous (fast, no Asyncify), needs no cross-origin isolation (no
// SharedArrayBuffer, so the app can be served by the plant server as-is), allows several
// connections (one per tab, coordinated through Web Locks and BroadcastChannel) and its files are
// plain OPFS files. The price: it must run in a dedicated Worker, which is what this file is.

import * as SQLite from "wa-sqlite";
import SQLiteESMFactory from "wa-sqlite/dist/wa-sqlite.mjs";
import wasmUrl from "wa-sqlite/dist/wa-sqlite.wasm?url";
import { OPFSCoopSyncVFS } from "wa-sqlite/src/examples/OPFSCoopSyncVFS.js";
import type { SqlParams } from "../../types.ts";
import { NO_OPFS, type WorkerRequest } from "./protocol.ts";
import { createRequestQueue, createYielder, runBatch } from "./serial.ts";

type Row = Record<string, unknown>;

let sqlite3: SQLiteAPI | undefined;
let db: number | undefined;

class OpenError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Creates and removes a probe file with a sync access handle: the capability the VFS needs. */
async function probeOpfs(): Promise<void> {
  const storage = (globalThis.navigator as Navigator | undefined)?.storage;
  if (!storage || typeof storage.getDirectory !== "function") {
    throw new OpenError(NO_OPFS, "navigator.storage.getDirectory is not available");
  }
  const root = await storage.getDirectory();
  const name = ".lkup-probe";
  const handle = await root.getFileHandle(name, { create: true });
  const withSync = handle as FileSystemFileHandle & {
    createSyncAccessHandle?: () => Promise<{ close(): void }>;
  };
  if (typeof withSync.createSyncAccessHandle !== "function") {
    throw new OpenError(NO_OPFS, "FileSystemSyncAccessHandle is not available");
  }
  const access = await withSync.createSyncAccessHandle();
  access.close();
  await root.removeEntry(name);
}

async function open(name: string): Promise<{ backend: "opfs" }> {
  await probeOpfs();
  const module = await SQLiteESMFactory({ locateFile: () => wasmUrl });
  sqlite3 = SQLite.Factory(module);
  const vfs = await OPFSCoopSyncVFS.create("lkup-opfs", module);
  // The example VFS is plain JavaScript; it implements the SQLiteVFS surface.
  sqlite3.vfs_register(vfs as unknown as SQLiteVFS, true);
  db = await sqlite3.open_v2(name);
  await sqlite3.exec(db, "PRAGMA synchronous=FULL");
  return { backend: "opfs" };
}

function ready(): { api: SQLiteAPI; db: number } {
  if (sqlite3 === undefined || db === undefined) throw new Error("database is not open");
  return { api: sqlite3, db };
}

/** `tick` is awaited after each row: a long result gives the event loop a turn (contracts §125.2). */
async function query(
  sql: string,
  params: SqlParams | undefined,
  tick: () => Promise<void>,
): Promise<Row[]> {
  const { api, db } = ready();
  const rows: Row[] = [];
  for await (const stmt of api.statements(db, sql)) {
    if (params && params.length > 0) api.bind_collection(stmt, [...params]);
    const columns = api.column_names(stmt);
    while ((await api.step(stmt)) === SQLite.SQLITE_ROW) {
      const values = api.row(stmt);
      const row: Row = {};
      columns.forEach((c, i) => {
        row[c] = values[i];
      });
      rows.push(row);
      await tick();
    }
  }
  return rows;
}

async function handle(req: WorkerRequest): Promise<unknown> {
  switch (req.kind) {
    case "open":
      return open(req.name);
    case "exec": {
      const { api, db } = ready();
      await api.exec(db, req.sql);
      return undefined;
    }
    case "run":
      await query(req.sql, req.params, createYielder());
      return undefined;
    case "all":
      return query(req.sql, req.params, createYielder());
    case "batch": {
      const { api, db } = ready();
      const tick = createYielder();
      await runBatch(
        {
          exec: (sql) => api.exec(db, sql),
          run: (sql, params) => query(sql, params, tick),
        },
        req.statements,
        tick,
      );
      return undefined;
    }
    case "close": {
      if (sqlite3 !== undefined && db !== undefined) await sqlite3.close(db);
      db = undefined;
      return undefined;
    }
  }
}

// One request at a time, in arrival order, and a long one yields to the event loop (contracts §125.2).
const enqueue = createRequestQueue(
  handle,
  (res) => globalThis.postMessage(res),
  (error) => (error instanceof OpenError ? error.code : undefined),
);
globalThis.addEventListener("message", (event: MessageEvent<WorkerRequest>) => enqueue(event.data));
