// The iPhone app's system sheet for single sign-on (contracts §120.14). Google refuses sign-in inside
// an embedded WebView, so the native plugin `LkUpAuth` (ASWebAuthenticationSession) hosts the provider
// and hands back the address its redirect went to, intercepted without loading it. This file is only
// the web side of that seam: until the app carries the plugin, every function here says "not available"
// and the sign-in behaves as before.
//
// The returned address holds the provider's code. It goes from here straight into one request to the
// server and is never stored, logged or shown (contracts §120.16).

import { isNativeShell } from "./server.ts";

/** The public address the provider redirects to; the sheet intercepts it (contracts §120.14 item 1). */
export const SSO_APP_HOST = "qr.linekeeper.net";
export const SSO_APP_PATH = "/sso/callback";

export interface LkUpAuthPlugin {
  isAvailable(): Promise<{ available: boolean }>;
  start(options: { url: string; host: string; path: string }): Promise<{ url: string }>;
}

/** `cancelled`: the person closed the sheet. `failed`: anything else. */
export class SsoSheetError extends Error {
  constructor(readonly reason: "cancelled" | "failed") {
    super(reason);
    this.name = "SsoSheetError";
  }
}

let plugin: LkUpAuthPlugin | null | undefined;

/**
 * The plugin through Capacitor's `registerPlugin`, which the native bridge puts on `globalThis.Capacitor`
 * (the web bundle does not depend on `@capacitor/core`); null outside the native shell.
 */
export function lkUpAuth(): LkUpAuthPlugin | null {
  if (!isNativeShell()) return null;
  if (plugin !== undefined && plugin !== null) return plugin;
  const cap = (globalThis as { Capacitor?: { registerPlugin?: (name: string) => unknown } })
    .Capacitor;
  const made = typeof cap?.registerPlugin === "function" ? cap.registerPlugin("LkUpAuth") : null;
  plugin = made === null || typeof made !== "object" ? null : (made as LkUpAuthPlugin);
  return plugin;
}

/** Test seam: forget the cached plugin. */
export function resetLkUpAuth(): void {
  plugin = undefined;
}

/** True only in the native shell with a plugin that says it is available (iOS >= 17.4 and the build has it). */
export async function ssoAppAvailable(): Promise<boolean> {
  const p = lkUpAuth();
  if (p === null) return false;
  try {
    const res = await p.isAvailable();
    return res?.available === true;
  } catch {
    // A build without the plugin rejects "not implemented": the old behaviour stays.
    return false;
  }
}

/** Opens the sheet at the provider and answers the intercepted address; rejects with `SsoSheetError`. */
export async function runSsoSheet(authorizeUrl: string): Promise<string> {
  const p = lkUpAuth();
  if (p === null) throw new SsoSheetError("failed");
  try {
    const res = await p.start({ url: authorizeUrl, host: SSO_APP_HOST, path: SSO_APP_PATH });
    if (typeof res?.url !== "string" || res.url === "") throw new SsoSheetError("failed");
    return res.url;
  } catch (e) {
    if (e instanceof SsoSheetError) throw e;
    const x = e as { code?: unknown; message?: unknown } | null;
    const cancelled = x?.code === "cancelled" || x?.message === "cancelled";
    throw new SsoSheetError(cancelled ? "cancelled" : "failed");
  }
}
