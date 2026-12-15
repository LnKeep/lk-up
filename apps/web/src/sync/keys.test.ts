// @vitest-environment node
// Person key stores (tails §12) and the outbox cipher over them. IndexedDB does not exist here
// (nor in jsdom); the memory store and the native store over a fake secure storage are tested,
// the IndexedDB store is checked by hand in Chromium (apps/web/README.md).

import { ENC_PREFIX, KeyUnavailableError } from "@lkup/db-client";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MemoryKeyStore,
  NATIVE_KEY_PREFIX,
  outboxCipher,
  type SecureItemStore,
  SecureStorageKeyStore,
} from "./keys.ts";

class FakeSecure implements SecureItemStore {
  readonly map = new Map<string, string>();
  async getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  async setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  async removeItem(key: string) {
    this.map.delete(key);
  }
  async keys() {
    return [...this.map.keys()];
  }
}

/**
 * The iOS Keychain through the plugin while the phone is locked (STATUS → 30.09): a read of a
 * "when unlocked" item answers nothing at all (KeychainSwift returns nil on any error), the
 * listing is empty, and a write first deletes the item, then fails to add the new one.
 */
class LockableSecure extends FakeSecure {
  locked = false;
  sets = 0;
  override async getItem(key: string) {
    return this.locked ? null : super.getItem(key);
  }
  override async setItem(key: string, value: string) {
    this.sets += 1;
    if (this.locked) {
      this.map.delete(key);
      throw new Error("errSecInteractionNotAllowed");
    }
    await super.setItem(key, value);
  }
  override async keys() {
    return this.locked ? [] : super.keys();
  }
}

describe("PersonKeyStore + outboxCipher", () => {
  it("memory store: one key per person, remove and removeAll", async () => {
    const store = new MemoryKeyStore();
    const a = await store.getOrCreate("P1");
    expect(a.extractable).toBe(false);
    expect(await store.getOrCreate("P1")).toBe(a);
    expect(await store.getOrCreate("P2")).not.toBe(a);
    const cipher = outboxCipher(store);
    const stored = await cipher.encrypt("P1", '{"x":1}');
    expect(stored.startsWith(ENC_PREFIX)).toBe(true);
    expect(await cipher.decrypt("P1", stored)).toBe('{"x":1}');
    await expect(cipher.decrypt("P2", stored)).rejects.toThrow();
    await store.remove("P1");
    expect(await store.getOrCreate("P1")).not.toBe(a);
    await expect(cipher.decrypt("P1", stored)).rejects.toThrow(); // a new key cannot open it
    await store.removeAll();
  });

  it("native store: raw bytes under lkup.person_key.<person>, reimported non-extractable", async () => {
    const secure = new FakeSecure();
    secure.map.set("lkup.pinned_spki", "sha256:keep-me"); // something else in the same store
    const first = new SecureStorageKeyStore(secure);
    const key = await first.getOrCreate("P1");
    expect(key.extractable).toBe(false);
    expect(key.algorithm).toMatchObject({ name: "AES-GCM", length: 256 });
    const name = `${NATIVE_KEY_PREFIX}P1`;
    expect(secure.map.get(name)).toMatch(/^[A-Za-z0-9+/]{43}=$/); // 32 bytes, base64
    const stored = await outboxCipher(first).encrypt("P1", "queued while offline");
    // the app restarts: a new store over the same secure storage opens the same value
    const second = new SecureStorageKeyStore(secure);
    expect(await outboxCipher(second).decrypt("P1", stored)).toBe("queued while offline");
    expect([...secure.map.keys()].sort()).toEqual([name, "lkup.pinned_spki"]);
    await second.getOrCreate("P2");
    await second.removeAll(); // wipe (§10): every person key goes, the pin stays
    expect([...secure.map.keys()]).toEqual(["lkup.pinned_spki"]);
    await expect(outboxCipher(second).decrypt("P1", stored)).rejects.toThrow();
  });

  it("reading never makes a key: a value under a key that is gone stays unreadable", async () => {
    const secure = new FakeSecure();
    const store = new SecureStorageKeyStore(secure);
    const stored = await outboxCipher(new MemoryKeyStore()).encrypt("P1", "under another key");
    await expect(outboxCipher(store).decrypt("P1", stored)).rejects.toThrow("no key");
    expect(await store.get("P1")).toBeNull();
    expect(secure.map.size).toBe(0);
    const memory = new MemoryKeyStore();
    await expect(outboxCipher(memory).decrypt("P1", stored)).rejects.toThrow();
    expect(await memory.get("P1")).toBeNull();
  });

  it("a locked iPhone never replaces the key of a person with sealed rows (30.09)", async () => {
    const secure = new LockableSecure();
    const sealed = new Set<string>();
    const hasSealed = async (person: string) => sealed.has(person);
    const before = new SecureStorageKeyStore(secure);
    const queued = await outboxCipher(before, hasSealed).encrypt("P1", "queued before the lock");
    sealed.add("P1");
    const bytes = secure.map.get(`${NATIVE_KEY_PREFIX}P1`);
    // the app is woken in the background while the phone is locked: a fresh store, no cache
    secure.locked = true;
    const woken = new SecureStorageKeyStore(secure);
    await expect(outboxCipher(woken, hasSealed).encrypt("P1", "a receipt")).rejects.toBeInstanceOf(
      KeyUnavailableError,
    );
    expect(secure.sets).toBe(1); // only the first key was ever written
    secure.locked = false;
    expect(secure.map.get(`${NATIVE_KEY_PREFIX}P1`)).toBe(bytes);
    // unlocked: the same store reads the old key and the queue opens
    expect(await outboxCipher(woken, hasSealed).decrypt("P1", queued)).toBe(
      "queued before the lock",
    );
    expect(await outboxCipher(woken, hasSealed).encrypt("P1", "a receipt")).toMatch(/^enc:v1:/);
  });

  it("a person with nothing sealed gets a key on the first write", async () => {
    const secure = new FakeSecure();
    const cipher = outboxCipher(new SecureStorageKeyStore(secure), async () => false);
    const stored = await cipher.encrypt("P1", "first change");
    expect(secure.map.has(`${NATIVE_KEY_PREFIX}P1`)).toBe(true);
    expect(await cipher.decrypt("P1", stored)).toBe("first change");
  });

  it("requests at once read once and write one key", async () => {
    const secure = new LockableSecure();
    const store = new SecureStorageKeyStore(secure);
    const keys = await Promise.all([
      store.get("P1"),
      store.getOrCreate("P1"),
      store.getOrCreate("P1"),
      store.get("P1"),
      store.getOrCreate("P1"),
    ]);
    expect(secure.sets).toBe(1);
    const made = keys.filter((k): k is CryptoKey => k !== null);
    expect(new Set(made).size).toBe(1);
    expect(await new SecureStorageKeyStore(secure).getOrCreate("P1")).toBeTruthy();
    expect(secure.sets).toBe(1);
  });

  it("property: locks, restarts and writes in any order never orphan a sealed value", async () => {
    type Step =
      | { t: "lock" }
      | { t: "unlock" }
      | { t: "restart" }
      | { t: "seal"; person: "P1" | "P2" }
      | { t: "signIn"; person: "P1" | "P2" };
    const step = fc.oneof(
      fc.constant<Step>({ t: "lock" }),
      fc.constant<Step>({ t: "unlock" }),
      fc.constant<Step>({ t: "restart" }),
      fc.constantFrom<"P1" | "P2">("P1", "P2").map((person): Step => ({ t: "seal", person })),
      fc.constantFrom<"P1" | "P2">("P1", "P2").map((person): Step => ({ t: "signIn", person })),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
        const secure = new LockableSecure();
        const sealed: { person: string; text: string; value: string }[] = [];
        const hasSealed = async (person: string) => sealed.some((v) => v.person === person);
        let store = new SecureStorageKeyStore(secure);
        let n = 0;
        for (const s of steps) {
          if (s.t === "lock") secure.locked = true;
          else if (s.t === "unlock") secure.locked = false;
          else if (s.t === "restart") store = new SecureStorageKeyStore(secure);
          else if (s.t === "signIn") {
            // a person signs in only on an unlocked phone (they are typing)
            if (!secure.locked) await store.getOrCreate(s.person);
          } else {
            const text = `v${n++}`;
            try {
              const value = await outboxCipher(store, hasSealed).encrypt(s.person, text);
              sealed.push({ person: s.person, text, value });
            } catch (e) {
              if (!(e instanceof KeyUnavailableError) && !String(e).includes("errSec")) throw e;
            }
          }
        }
        secure.locked = false;
        const fresh = outboxCipher(new SecureStorageKeyStore(secure), hasSealed);
        for (const v of sealed) expect(await fresh.decrypt(v.person, v.value)).toBe(v.text);
      }),
      { numRuns: 300 },
    );
  });
});
