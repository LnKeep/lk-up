import { Capacitor, type PluginListenerHandle, registerPlugin, WebPlugin } from "@capacitor/core";
import { isValidFingerprint } from "./trust";

/**
 * `LkUpTrust` — the Capacitor plugin between the native TOFU hooks and the web app (plan 5.3,
 * phase 1 contracts §4). Native code: `ios/App/App/LkUpTrustPlugin.swift` and
 * `android/app/src/main/java/net/linekeeper/up/LkUpTrustPlugin.java`. Both keep the pin in the same
 * store `@capacitor/preferences` uses (`lkup.pinned_spki`, see `trust.ts`), so `getPinnedFingerprint`
 * and `getPinned` always agree.
 *
 * Events, posted by the hooks while a TLS challenge is being refused:
 *  - `trustPrompt` — no pin yet; `fingerprints` is the presented chain, leaf first, CA last.
 *    The web app shows them, the person confirms, `setPinned`, retry.
 *  - `certificateChanged` — a pin exists and nothing in the chain matches it (`pinned` is the
 *    stored value). Changing the pin is an explicit action: `clearPinned`, then TOFU again.
 */

export interface TrustPrompt {
  host: string;
  port: number;
  /** `sha256:<base64>` SPKI fingerprints of the presented chain, leaf first, CA last. */
  fingerprints: string[];
}

export interface CertificateChanged extends TrustPrompt {
  /** The fingerprint that is pinned and did not match. */
  pinned: string;
}

export interface LkUpTrustPlugin {
  /** The pinned fingerprint, or null before the first TOFU confirmation. */
  getPinned(): Promise<{ fingerprint: string | null }>;
  /** Pins `fingerprint` (validated natively as well) and clears the pending prompt. */
  setPinned(options: { fingerprint: string }): Promise<void>;
  /** Forgets the pin; the next connection triggers a `trustPrompt` again. */
  clearPinned(): Promise<void>;
  /** The last prompt nobody answered yet (the hook may fire before the web listener exists). */
  getPending(): Promise<{ prompt: TrustPrompt | null }>;
  addListener(
    eventName: "trustPrompt",
    listener: (event: TrustPrompt) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: "certificateChanged",
    listener: (event: CertificateChanged) => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}

/** On the web the server is the page origin and the browser decides trust: everything is a no-op. */
class LkUpTrustWeb extends WebPlugin implements LkUpTrustPlugin {
  async getPinned(): Promise<{ fingerprint: string | null }> {
    return { fingerprint: null };
  }

  async setPinned(_options: { fingerprint: string }): Promise<void> {}

  async clearPinned(): Promise<void> {}

  async getPending(): Promise<{ prompt: TrustPrompt | null }> {
    return { prompt: null };
  }
}

export const LkUpTrust = registerPlugin<LkUpTrustPlugin>("LkUpTrust", {
  web: () => new LkUpTrustWeb(),
});

/** True inside the iOS/Android shells, where the native hooks and the plugin exist. */
export function hasNativeTrust(): boolean {
  return Capacitor.isNativePlatform();
}

export async function getPinned(): Promise<string | null> {
  if (!hasNativeTrust()) return null;
  const { fingerprint } = await LkUpTrust.getPinned();
  return fingerprint ?? null;
}

/** Pins a server fingerprint after the person confirmed it. Throws on a malformed value. */
export async function setPinned(fingerprint: string): Promise<void> {
  if (!isValidFingerprint(fingerprint)) {
    throw new Error(
      `Invalid SPKI fingerprint: expected "sha256:<base64>", got ${JSON.stringify(fingerprint)}`,
    );
  }
  if (!hasNativeTrust()) return;
  await LkUpTrust.setPinned({ fingerprint });
}

export async function clearPinned(): Promise<void> {
  if (!hasNativeTrust()) return;
  await LkUpTrust.clearPinned();
}

export async function getPendingPrompt(): Promise<TrustPrompt | null> {
  if (!hasNativeTrust()) return null;
  const { prompt } = await LkUpTrust.getPending();
  return prompt ?? null;
}

/** Subscribes to `trustPrompt`; returns the unsubscribe function. A no-op on the web. */
export function onTrustPrompt(listener: (event: TrustPrompt) => void): () => void {
  return subscribe(() => LkUpTrust.addListener("trustPrompt", listener));
}

/** Subscribes to `certificateChanged`; returns the unsubscribe function. A no-op on the web. */
export function onCertificateChanged(listener: (event: CertificateChanged) => void): () => void {
  return subscribe(() => LkUpTrust.addListener("certificateChanged", listener));
}

function subscribe(add: () => Promise<PluginListenerHandle>): () => void {
  if (!hasNativeTrust()) return () => {};
  let handle: PluginListenerHandle | undefined;
  let removed = false;
  void add().then((h) => {
    if (removed) void h.remove();
    else handle = h;
  });
  return () => {
    removed = true;
    void handle?.remove();
  };
}
