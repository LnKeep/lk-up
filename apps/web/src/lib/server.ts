/**
 * Where the server lives (phase 1 contracts §6). On the web the app is served by the server
 * itself, so the base is the page origin and every path is same-origin. Inside Capacitor the bundle
 * is loaded from `capacitor://localhost` / `https://localhost` and the base is the plant server's
 * URL chosen on the `/connect` screen (plan 5.3, 5.8).
 */

const STORAGE_KEY = "lkup.server_base";

let cached: string | null | undefined;

/** True when the bundle runs inside a Capacitor shell (the bridge sets this before the app loads). */
export function isNativeShell(): boolean {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return typeof cap?.isNativePlatform === "function" ? cap.isNativePlatform() : false;
}

/** The shell's platform, `"ios"` or `"android"`, or null on the web (contracts §136.1). */
export function nativePlatform(): "ios" | "android" | null {
  const cap = (
    globalThis as {
      Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
    }
  ).Capacitor;
  if (typeof cap?.isNativePlatform !== "function" || !cap.isNativePlatform()) return null;
  const platform = typeof cap.getPlatform === "function" ? cap.getPlatform() : "";
  return platform === "ios" || platform === "android" ? platform : null;
}

/** Normalises user input: scheme defaults to https, trailing slashes are dropped. */
export function normalizeServerBase(input: string): string {
  let value = input.trim();
  if (value === "") return "";
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  return `${url.protocol}//${url.host}`.replace(/\/+$/, "");
}

/** The configured server base (`https://host:port`), or `""` for same-origin. */
export function getServerBase(): string {
  if (cached !== undefined) return cached ?? "";
  try {
    cached = globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
  } catch {
    cached = null;
  }
  return cached ?? "";
}

export function setServerBase(base: string | null): void {
  const normalized = base === null || base === "" ? null : normalizeServerBase(base);
  cached = normalized;
  try {
    if (normalized === null) globalThis.localStorage?.removeItem(STORAGE_KEY);
    else globalThis.localStorage?.setItem(STORAGE_KEY, normalized);
  } catch {
    // Storage blocked: the choice still applies for this session.
  }
}

/**
 * The server's address as a person reads it (`192.168.1.120:8434`): the configured base's host,
 * or the page's own host on the web.
 */
export function serverAddress(): string {
  const base = getServerBase();
  if (base !== "") {
    try {
      return new URL(base).host;
    } catch {
      return base;
    }
  }
  return globalThis.location?.host ?? "";
}

/** Absolute or same-origin URL for an API path such as `/api/health` or `/sync/pull?since=0`. */
export function apiUrl(path: string): string {
  const base = getServerBase();
  return base === "" ? path : `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

/** `wss://host:port/sync/ws` (or same-origin) for the live channel. */
export function wsUrl(path: string): string {
  const base = getServerBase();
  const origin = base === "" ? (globalThis.location?.origin ?? "http://localhost") : base;
  return `${origin.replace(/^http/, "ws")}${path.startsWith("/") ? path : `/${path}`}`;
}
