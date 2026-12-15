import { Preferences } from "@capacitor/preferences";

/**
 * Preferences key holding the pinned server fingerprint (plan 5.3, phase 0 contract).
 *
 * The native trust hooks read the same store directly:
 *  - Android: SharedPreferences file "CapacitorStorage", key `lkup.pinned_spki`
 *    (`android/app/src/main/java/net/linekeeper/up/LkUpWebViewClient.java`);
 *  - iOS: `UserDefaults.standard`, key `CapacitorStorage.lkup.pinned_spki`
 *    (`ios/App/App/ServerTrustNavigationDelegate.swift`).
 * Changing the key or the Preferences `group` in `capacitor.config.ts` means changing both.
 */
export const PINNED_SPKI_KEY = "lkup.pinned_spki";

/** `sha256:` + base64 of a 32-byte digest (44 characters, one `=` of padding). */
const FINGERPRINT_PATTERN = /^sha256:[A-Za-z0-9+/]{43}=$/;

/**
 * True when `value` is exactly the server's `fingerprint` format from `GET /api/health`:
 * `sha256:<base64>` of SHA-256 over the DER SubjectPublicKeyInfo of the CA certificate.
 */
export function isValidFingerprint(value: string): boolean {
  return FINGERPRINT_PATTERN.test(value);
}

/** Pins `fingerprint` for the native trust hooks. Rejects anything that is not a valid fingerprint. */
export async function setPinnedFingerprint(fingerprint: string): Promise<void> {
  if (!isValidFingerprint(fingerprint)) {
    throw new Error(
      `Invalid SPKI fingerprint: expected "sha256:<base64>", got ${JSON.stringify(fingerprint)}`,
    );
  }
  await Preferences.set({ key: PINNED_SPKI_KEY, value: fingerprint });
}

/** The pinned fingerprint, or null when no server has been trusted yet (TOFU not done). */
export async function getPinnedFingerprint(): Promise<string | null> {
  const { value } = await Preferences.get({ key: PINNED_SPKI_KEY });
  return value ?? null;
}

/** Forgets the pin; the next connection goes through TOFU again. */
export async function clearPinnedFingerprint(): Promise<void> {
  await Preferences.remove({ key: PINNED_SPKI_KEY });
}
