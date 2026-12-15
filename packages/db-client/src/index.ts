// @lkup/db-client — the client database and the persistent client node (plan 5.10, 5.11;
// phase 1 contracts §3). Backends: wa-sqlite on OPFS in a worker (web), @capacitor-community/sqlite
// (native), an explicit in-memory fallback. The Node backend (better-sqlite3) is the separate entry
// `@lkup/db-client/node` so the web bundle never sees it.

export {
  aesGcmOutboxCipher,
  b64ToBytes,
  bytesToB64,
  CipherError,
  ENC_IV_BYTES,
  ENC_PREFIX,
  generateOutboxKey,
  importOutboxKey,
  isEncrypted,
  type KeyProvider,
  KeyUnavailableError,
  type KeyUse,
} from "./cipher.ts";
export { MemoryClientDb } from "./memory-db.ts";
export {
  DEFAULT_DB_NAME,
  isNativePlatform,
  type OpenClientDbOptions,
  type OpenWaiting,
  openClientDb,
} from "./open.ts";
export {
  type LocalWriteManyOptions,
  type LocalWriteOptions,
  META,
  PersistentClientNode,
  type PersistentClientNodeOptions,
  type QueuedBlob,
  RETENTION_MS,
} from "./persistent-node.ts";
export { META_SCHEMA_KEY, MIGRATIONS, migrate, SCHEMA_VERSION } from "./schema.ts";
export { SqlClientDb, type SqlClientDbOptions } from "./sql-db.ts";
export type {
  AsyncSqlite,
  AttentionRow,
  ClientDb,
  ClientDbBackend,
  ClientDbWrite,
  OutboxCipher,
  OutboxRow,
  OutboxStatus,
  PendingBlobInfo,
  PendingBlobRow,
  SqlParams,
  SqlValue,
} from "./types.ts";
