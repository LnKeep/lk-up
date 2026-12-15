// Per-person keys for the outbox cipher (plan 5.11; phase 1 tails §12). One random 256-bit
// AES-GCM key per person per device, created on that person's first sign-in here:
//  - web: a non-extractable `CryptoKey` in IndexedDB `lkup-keys` (object store `keys`, key =
//    person id). The browser never hands the bytes out; only this origin can use the key.
//  - native (Capacitor): 32 raw key bytes in `@aparajita/capacitor-secure-storage` (Keychain /
//    Android Keystore-backed) under `lkup.person_key.<person_id>`, imported as a non-extractable
//    `CryptoKey` on use.
//  - fallback (no IndexedDB, jsdom): keys in memory for the session, like the memory database.
// `wipe()` (§10) calls `removeAll()`. When 2a adds PIN/password the key gets wrapped by a
// PIN-derived key so the app itself cannot open a signed-out queue; not built yet.
//
// A key is never replaced (STATUS → 30.09, the owner's iPhone): reading never makes one, and the
// cipher makes one for a write only while the device holds nothing sealed for that person. The
// iOS Keychain answers "no such item" while the phone is locked (the plugin cannot tell the two
// apart), and a fresh key written then deleted the old one and orphaned every row under it.

import {
  aesGcmOutboxCipher,
  generateOutboxKey,
  importOutboxKey,
  type OutboxCipher,
} from "@lkup/db-client";
import { isNativeShell } from "../lib/server.ts";

export interface PersonKeyStore {
  /** The person's key, or null when the store has none it can hand out now. Never makes one. */
  get(personId: string): Promise<CryptoKey | null>;
  /** The person's key, made when the store has none (sign-in, or the cipher's guarded write). */
  getOrCreate(personId: string): Promise<CryptoKey>;
  remove(personId: string): Promise<void>;
  removeAll(): Promise<void>;
}

export const KEYS_DB_NAME = "lkup-keys";
export const KEYS_STORE = "keys";
export const NATIVE_KEY_PREFIX = "lkup.person_key.";

/** Keys for this session only; used where nothing persistent exists (jsdom, old WebViews). */
export class MemoryKeyStore implements PersonKeyStore {
  private readonly keys = new Map<string, CryptoKey>();

  async get(personId: string): Promise<CryptoKey | null> {
    return this.keys.get(personId) ?? null;
  }

  async getOrCreate(personId: string): Promise<CryptoKey> {
    let key = this.keys.get(personId);
    if (!key) {
      key = await generateOutboxKey();
      this.keys.set(personId, key);
    }
    return key;
  }

  async remove(personId: string): Promise<void> {
    this.keys.delete(personId);
  }

  async removeAll(): Promise<void> {
    this.keys.clear();
  }
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/** Web: non-extractable `CryptoKey`s in IndexedDB (structured-cloneable, never exported). */
export class IndexedDbKeyStore implements PersonKeyStore {
  private readonly factory: IDBFactory;
  private readonly name: string;
  private db: Promise<IDBDatabase> | null = null;

  constructor(factory: IDBFactory = indexedDB, name: string = KEYS_DB_NAME) {
    this.factory = factory;
    this.name = name;
  }

  private open(): Promise<IDBDatabase> {
    if (!this.db) {
      const req = this.factory.open(this.name, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(KEYS_STORE)) {
          req.result.createObjectStore(KEYS_STORE);
        }
      };
      this.db = request(req).then((db) => {
        db.onclose = () => {
          this.db = null;
        };
        return db;
      });
      this.db.catch(() => {
        this.db = null;
      });
    }
    return this.db;
  }

  async get(personId: string): Promise<CryptoKey | null> {
    const db = await this.open();
    const existing = await request(
      db.transaction(KEYS_STORE, "readonly").objectStore(KEYS_STORE).get(personId),
    );
    return existing instanceof CryptoKey ? existing : null;
  }

  async getOrCreate(personId: string): Promise<CryptoKey> {
    const db = await this.open();
    const existing = await request(
      db.transaction(KEYS_STORE, "readonly").objectStore(KEYS_STORE).get(personId),
    );
    if (existing instanceof CryptoKey) return existing;
    const key = await generateOutboxKey();
    const tx = db.transaction(KEYS_STORE, "readwrite");
    // A sign-in on two tabs at once: whoever wrote first wins, the other reads it back.
    const race = await request(tx.objectStore(KEYS_STORE).get(personId));
    if (race instanceof CryptoKey) {
      await done(tx);
      return race;
    }
    tx.objectStore(KEYS_STORE).put(key, personId);
    await done(tx);
    return key;
  }

  async remove(personId: string): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(KEYS_STORE, "readwrite");
    tx.objectStore(KEYS_STORE).delete(personId);
    await done(tx);
  }

  async removeAll(): Promise<void> {
    const db = await this.open();
    const tx = db.transaction(KEYS_STORE, "readwrite");
    tx.objectStore(KEYS_STORE).clear();
    await done(tx);
  }
}

/** The part of `@aparajita/capacitor-secure-storage` the native store uses (tests fake it). */
export interface SecureItemStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Native: raw key bytes (base64) in the Keychain / Keystore-backed secure storage. A key once
 * read is cached for the life of the app; two requests at once share one read (and one write).
 */
export class SecureStorageKeyStore implements PersonKeyStore {
  private readonly store: SecureItemStore;
  private readonly cache = new Map<string, CryptoKey>();
  private readonly inFlight = new Map<string, Promise<CryptoKey | null>>();

  constructor(store: SecureItemStore) {
    this.store = store;
  }

  get(personId: string): Promise<CryptoKey | null> {
    return this.load(personId, false);
  }

  async getOrCreate(personId: string): Promise<CryptoKey> {
    const key = await this.load(personId, true);
    if (!key) throw new Error("the outbox key was not made"); // load(…, true) always gives one
    return key;
  }

  private load(personId: string, create: boolean): Promise<CryptoKey | null> {
    const cached = this.cache.get(personId);
    if (cached) return Promise.resolve(cached);
    const pending = this.inFlight.get(personId);
    // A read in flight that may come back empty does not answer a request that must make the key.
    if (pending && !create) return pending;
    const next = (pending ?? Promise.resolve(null))
      .catch(() => null)
      .then((found) => found ?? this.read(personId, create));
    this.inFlight.set(personId, next);
    const settle = () => {
      if (this.inFlight.get(personId) === next) this.inFlight.delete(personId);
    };
    next.then(settle, settle);
    return next;
  }

  private async read(personId: string, create: boolean): Promise<CryptoKey | null> {
    const cached = this.cache.get(personId);
    if (cached) return cached;
    const name = NATIVE_KEY_PREFIX + personId;
    let raw: Uint8Array;
    const stored = await this.store.getItem(name);
    if (stored) {
      raw = fromBase64(stored);
    } else if (create) {
      raw = crypto.getRandomValues(new Uint8Array(32));
      await this.store.setItem(name, toBase64(raw));
    } else {
      return null;
    }
    const key = await importOutboxKey(raw);
    raw.fill(0);
    this.cache.set(personId, key);
    return key;
  }

  async remove(personId: string): Promise<void> {
    this.cache.delete(personId);
    this.inFlight.delete(personId);
    await this.store.removeItem(NATIVE_KEY_PREFIX + personId);
  }

  async removeAll(): Promise<void> {
    this.cache.clear();
    this.inFlight.clear();
    for (const key of await this.store.keys()) {
      if (key.startsWith(NATIVE_KEY_PREFIX)) await this.store.removeItem(key);
    }
  }
}

/** The plugin, loaded only inside a Capacitor shell so the web chunk never carries it. */
async function nativeSecureStore(): Promise<SecureItemStore> {
  const { KeychainAccess, SecureStorage } = await import("@aparajita/capacitor-secure-storage");
  // New keys stay readable while the phone is locked after its first unlock: a sync round in the
  // background must be able to seal its receipts. Keys made before keep their class ("when
  // unlocked"); the cipher then waits for the unlock instead of making a new key.
  await SecureStorage.setDefaultKeychainAccess(KeychainAccess.afterFirstUnlock);
  return {
    getItem: (key) => SecureStorage.getItem(key),
    setItem: (key, value) => SecureStorage.setItem(key, value),
    removeItem: (key) => SecureStorage.removeItem(key),
    keys: () => SecureStorage.keys(),
  };
}

/** A store that resolves the native plugin on first use (the constructor cannot await). */
class LazyKeyStore implements PersonKeyStore {
  private inner: Promise<PersonKeyStore>;
  constructor(open: () => Promise<PersonKeyStore>) {
    this.inner = open();
  }
  get(personId: string): Promise<CryptoKey | null> {
    return this.inner.then((s) => s.get(personId));
  }
  getOrCreate(personId: string): Promise<CryptoKey> {
    return this.inner.then((s) => s.getOrCreate(personId));
  }
  remove(personId: string): Promise<void> {
    return this.inner.then((s) => s.remove(personId));
  }
  removeAll(): Promise<void> {
    return this.inner.then((s) => s.removeAll());
  }
}

/** Picks the store for the platform: secure storage on the phones, IndexedDB on the web, memory. */
export function createPersonKeyStore(): PersonKeyStore {
  if (isNativeShell()) {
    return new LazyKeyStore(async () => new SecureStorageKeyStore(await nativeSecureStore()));
  }
  if (typeof indexedDB !== "undefined") return new IndexedDbKeyStore();
  return new MemoryKeyStore();
}

/**
 * The `OutboxCipher` for `openClientDb({ cipher })` over a key store. Reading never makes a key. A
 * write makes one only while `hasSealedRows` says the device holds nothing sealed for that person
 * (the database's `hasSealedRows`); otherwise it fails with `KeyUnavailableError` and is tried
 * again, so a key that is only out of reach (a locked iPhone) is never replaced.
 */
export function outboxCipher(
  keyStore: PersonKeyStore,
  hasSealedRows: (personId: string) => Promise<boolean> = async () => false,
): OutboxCipher {
  return aesGcmOutboxCipher(async (personId, use) => {
    const key = await keyStore.get(personId);
    if (key || use === "open") return key;
    if (await hasSealedRows(personId)) return null;
    return keyStore.getOrCreate(personId);
  });
}
