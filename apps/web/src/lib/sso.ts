// What the browser keeps of a single sign-on flow, and for how long (contracts §120.2, §120.12,
// §120.16). Three secrets pass through here and none is ever logged, shown or put in the address:
//   - `tab_secret`: made by `getRandomValues` at the start, held in memory until the server has
//     answered, then in `sessionStorage["lkup.sso_flow"]` (this tab and origin only) until the
//     return page takes and deletes it. The server sees only its SHA-256 (`tab_binding`).
//   - the ticket: arrives in the fragment of `/sign-in/sso`, which the page drops at once
//     (`history.replaceState`); held in memory for the one finish request, never stored.
//   - the fragment itself: read once by `takeFragment`, gone from the address bar and the history.

import { sha256Hex } from "@lkup/sync";

export const SSO_FLOW_KEY = "lkup.sso_flow";

export type SsoPurpose = "sign_in" | "link";

/** What the start leaves for the return page (contracts §120.2 step 1; `name` serves the error texts). */
export interface SsoFlowRecord {
  flow_id: string;
  tab_secret: string;
  purpose: SsoPurpose;
  /** One of two literals the code picks (`/` or the own person page), never read from a URL. */
  return_to: string;
  /** The provider's name for «{name} refused the sign-in…» (not secret). */
  name: string;
}

/** The person closed the iPhone app's system sheet (contracts §120.14): not an error, the page just stays. */
export class SsoCancelled extends Error {
  constructor() {
    super("cancelled");
    this.name = "SsoCancelled";
  }
}

/** A random value of 32 bytes, base64url (contracts §120: random values are 32 bytes base64url). */
export function newTabSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** `sha256Hex("sso-tab:" + tab_secret)`: the binding the server keeps instead of the secret. */
export function tabBinding(tabSecret: string): Promise<string> {
  return sha256Hex(`sso-tab:${tabSecret}`);
}

const PERSON_PAGE = /^\/settings\/people\/[A-Za-z0-9_-]{1,100}$/;

/** The two places a finished flow may land: home, or one person's page (never anything from a URL). */
export function isSsoReturnTo(value: unknown): value is string {
  return typeof value === "string" && (value === "/" || PERSON_PAGE.test(value));
}

/** Keeps the flow for the return page. False when this tab cannot keep it: then no flow may start. */
export function writeSsoFlow(flow: SsoFlowRecord): boolean {
  try {
    globalThis.sessionStorage.setItem(SSO_FLOW_KEY, JSON.stringify(flow));
    return true;
  } catch {
    return false;
  }
}

/** Reads and deletes the stored flow in one step (a flow is taken once); null when none or malformed. */
export function takeSsoFlow(): SsoFlowRecord | null {
  let raw: string | null = null;
  try {
    raw = globalThis.sessionStorage.getItem(SSO_FLOW_KEY);
    globalThis.sessionStorage.removeItem(SSO_FLOW_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<SsoFlowRecord> | null;
    if (
      v === null ||
      typeof v !== "object" ||
      typeof v.flow_id !== "string" ||
      v.flow_id === "" ||
      typeof v.tab_secret !== "string" ||
      v.tab_secret === "" ||
      (v.purpose !== "sign_in" && v.purpose !== "link")
    ) {
      return null;
    }
    return {
      flow_id: v.flow_id,
      tab_secret: v.tab_secret,
      purpose: v.purpose,
      return_to: isSsoReturnTo(v.return_to) ? v.return_to : "/",
      name: typeof v.name === "string" ? v.name : "",
    };
  } catch {
    return null;
  }
}

export interface SsoFragment {
  /** The one-time ticket of a good return. */
  ticket: string | null;
  /** The fragment code of a refused one (`cancelled`, `not_linked`, …). */
  error: string | null;
}

/**
 * Reads `#ticket=…` or `#error=…` and drops the fragment from the address and the history at once
 * (`history.replaceState`), before anything else runs with it (contracts §120.2 step 5, §120.16 (1)).
 */
export function takeFragment(): SsoFragment {
  const hash = globalThis.location.hash;
  try {
    globalThis.history.replaceState(
      globalThis.history.state,
      "",
      `${globalThis.location.pathname}${globalThis.location.search}`,
    );
  } catch {
    // A browser that refuses still gets the page without the value rendered anywhere.
  }
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const ticket = params.get("ticket");
  const error = params.get("error");
  return {
    ticket: ticket !== null && ticket !== "" ? ticket : null,
    error: error !== null && /^[a-z_]{1,64}$/.test(error) ? error : null,
  };
}
