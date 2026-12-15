// apps/web/src/sync — the sync loop, its transport and the React binding (contracts §3).

export {
  type BackgroundSyncOptions,
  type BackgroundSyncPlugin,
  startBackgroundSync,
} from "./background.ts";
export {
  CLOCK_OFF_THRESHOLD_MS,
  CLOCK_OFFSET_KEY,
  CLOCK_SAMPLES,
  type ClockSample,
  CorrectedClock,
  type CorrectedClockOptions,
} from "./clock.ts";
export {
  FORGOTTEN_NOTICE_KEY,
  OfflineLockedError,
  type OpeningState,
  type StorageInfo,
  type SyncContextValue,
  SyncProvider,
  type SyncProviderProps,
  type SyncRuntime,
  useOptionalSync,
  useSync,
  type WriteOptions,
} from "./context.tsx";
export {
  createPersonKeyStore,
  IndexedDbKeyStore,
  KEYS_DB_NAME,
  KEYS_STORE,
  MemoryKeyStore,
  NATIVE_KEY_PREFIX,
  outboxCipher,
  type PersonKeyStore,
  type SecureItemStore,
  SecureStorageKeyStore,
} from "./keys.ts";
export { browserLive, liveQuery } from "./live.ts";
export {
  BLOB_RETRY_MAX_MS,
  BLOB_RETRY_MIN_MS,
  type BlobOutcome,
  blobRetryDelay,
  type LiveChannel,
  type LiveFactory,
  type LiveFrame,
  type LiveHandlers,
  type LiveKind,
  SyncLoop,
  type SyncLoopOptions,
  type SyncNode,
  type SyncOutcome,
  type SyncState,
} from "./loop.ts";
export { type LkUpTestHooks, TEST_HOOKS_KEY, TestHooks, testHooksEnabled } from "./test-hooks.tsx";
export {
  type AccessPoll,
  type AccessRequest,
  type AccessTicket,
  type BlobTransport,
  HttpSyncTransport,
  type HttpSyncTransportOptions,
  isBlobTransport,
  isSyncError,
  minClientVersionOf,
  type NodeKind,
  type PairRequest,
  type PairResult,
  type ServerTimeListener,
  type SessionInfo,
  type SessionTransport,
  type SignInRequest,
  SyncError,
  type SyncTransport,
  UNSYNCED_HEADER,
} from "./transport.ts";
