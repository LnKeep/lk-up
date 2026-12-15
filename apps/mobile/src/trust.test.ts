import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();

vi.mock("@capacitor/preferences", () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => ({ value: store.get(key) ?? null })),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      store.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => {
      store.delete(key);
    }),
  },
}));

import { Preferences } from "@capacitor/preferences";
import {
  clearPinnedFingerprint,
  getPinnedFingerprint,
  isValidFingerprint,
  PINNED_SPKI_KEY,
  setPinnedFingerprint,
} from "./trust";

// SHA-256 of an empty string, base64 — a well-formed 32-byte digest.
const FINGERPRINT = "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";

describe("trust facade", () => {
  beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
  });

  it("uses the key the native hooks read", () => {
    expect(PINNED_SPKI_KEY).toBe("lkup.pinned_spki");
  });

  it("returns null before any server is trusted", async () => {
    await expect(getPinnedFingerprint()).resolves.toBeNull();
    expect(Preferences.get).toHaveBeenCalledWith({ key: PINNED_SPKI_KEY });
  });

  it("round-trips a fingerprint through Preferences", async () => {
    await setPinnedFingerprint(FINGERPRINT);
    expect(Preferences.set).toHaveBeenCalledWith({ key: PINNED_SPKI_KEY, value: FINGERPRINT });
    await expect(getPinnedFingerprint()).resolves.toBe(FINGERPRINT);
  });

  it("clears the pin", async () => {
    await setPinnedFingerprint(FINGERPRINT);
    await clearPinnedFingerprint();
    expect(Preferences.remove).toHaveBeenCalledWith({ key: PINNED_SPKI_KEY });
    await expect(getPinnedFingerprint()).resolves.toBeNull();
  });

  it("rejects values that are not sha256:<base64> and leaves the store untouched", async () => {
    for (const bad of [
      "",
      "sha256:",
      "sha1:abc",
      "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
      "sha256:short=",
    ]) {
      await expect(setPinnedFingerprint(bad)).rejects.toThrow(/Invalid SPKI fingerprint/);
    }
    expect(Preferences.set).not.toHaveBeenCalled();
  });

  it("validates the format", () => {
    expect(isValidFingerprint(FINGERPRINT)).toBe(true);
    expect(isValidFingerprint(`${FINGERPRINT}x`)).toBe(false);
    expect(isValidFingerprint("SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=")).toBe(false);
  });
});
