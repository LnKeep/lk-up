import { describe, expect, it } from "vitest";
import {
  clearPinned,
  getPendingPrompt,
  getPinned,
  hasNativeTrust,
  LkUpTrust,
  onCertificateChanged,
  onTrustPrompt,
  setPinned,
} from "./trust-plugin";

const FINGERPRINT = "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=";

// Outside a Capacitor shell the plugin resolves to its web stub: nothing is pinned, nothing is
// pending, listeners never fire. The native behaviour is covered by the phone probe (README).
describe("trust plugin facade on the web", () => {
  it("reports no native trust and no pin", async () => {
    expect(hasNativeTrust()).toBe(false);
    await expect(getPinned()).resolves.toBeNull();
    await expect(getPendingPrompt()).resolves.toBeNull();
  });

  it("validates the fingerprint before touching the plugin", async () => {
    await expect(setPinned("sha1:abc")).rejects.toThrow(/Invalid SPKI fingerprint/);
    await expect(setPinned(FINGERPRINT)).resolves.toBeUndefined();
    await expect(clearPinned()).resolves.toBeUndefined();
  });

  it("returns unsubscribe functions that are safe to call", () => {
    const offPrompt = onTrustPrompt(() => {});
    const offChanged = onCertificateChanged(() => {});
    expect(() => {
      offPrompt();
      offChanged();
    }).not.toThrow();
  });

  it("exposes the web stub with the plugin API", async () => {
    await expect(LkUpTrust.getPinned()).resolves.toEqual({ fingerprint: null });
    await expect(LkUpTrust.getPending()).resolves.toEqual({ prompt: null });
    await expect(LkUpTrust.setPinned({ fingerprint: FINGERPRINT })).resolves.toBeUndefined();
    await expect(LkUpTrust.clearPinned()).resolves.toBeUndefined();
  });
});
