import { Capacitor, type PluginListenerHandle, registerPlugin, WebPlugin } from "@capacitor/core";

/**
 * `LkUpNotifyService` — the Capacitor plugin between the web app and the Android foreground service
 * that keeps `GET /api/notify/stream` open while the app is closed (contracts §178, Next J.4).
 * Native code: `android/app/src/main/kotlin/net/linekeeper/up/notify/` (`Plugin.kt`, `Service.kt`).
 * On the web every call is a no-op and the service is `off`. The iPhone implements the same plugin
 * (`LkUpNotifyServicePlugin.swift`): `start`/`stop`/`status`/`setForeground` configure the notification
 * extension that holds the stream on the plant's Wi-Fi (local push, contracts §180.3, J.5b; `start` takes the
 * `ssids` to match, and `status().state` may be `unavailable` or `waiting`), and its APNs half
 * (contracts §180.4, J.7d): `registerPush`, `status().push` and a tap on a push as
 * `notifyOpened { link, instance_id }`.
 *
 * The app mints the phone token (`POST /api/session/notifications/phone-token`, §174.1 (c)) and
 * hands it to `start`; the native layer keeps it sealed with a Keystore key. The plant's pin is
 * read natively from the preference the WebView's trust hook writes (§4), so no certificate
 * travels here. Event `notifyOpened { link }`: a tap on a notification of the service opened the
 * app; the shell routes the path. On the iPhone the event also carries the `instance_id` of the server
 * the push came from.
 */

export type NotifyServiceState =
  | "off"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "stopped"
  /** iPhone: this build cannot run local push (the manager could not be saved; every build until switch L). */
  | "unavailable"
  /** iPhone: configured, the extension not started — the phone is not on a network the plant named. */
  | "waiting";

/** Why the service ended for good; `status()` keeps it until the next `start`. */
export type NotifyStopReason =
  | "token_gone"
  | "unsupported"
  | "update_required"
  | "no_token"
  | "time_limit";

/**
 * The iPhone's registration with APNs (`status().push`, contracts §180.4): `pending` (not answered yet),
 * `registered` (a token), `unavailable` (APNs refused: a build without the push capability, every build
 * until switch P) or `denied` (the person switched this app's notifications off in the system).
 */
export type NotifyPushState = "pending" | "registered" | "unavailable" | "denied";

/** What `registerPush()` hands the app: the APNs token (lower-case hex) and which APNs it belongs to. */
export interface PushRegistration {
  token: string;
  environment: "sandbox" | "production";
}

export interface NotifyServiceStatus {
  state: NotifyServiceState;
  stopReason: NotifyStopReason | null;
  /** A phone token is stored (the native layer can restart without minting). */
  hasToken: boolean;
  /** The server the stored token is for, or null. */
  url: string | null;
  /** The person the stored token was minted for, or null. */
  person: string | null;
  /** The phone lets the app run in the background without battery optimisation. */
  batteryExempt: boolean;
  /** The person has not switched this app's notifications off in the system. */
  notificationsAllowed: boolean;
  /** `ios` from the iPhone's plugin; absent on Android. */
  platform?: "ios" | "android";
  /** The iPhone's APNs registration; absent on Android. */
  push?: NotifyPushState;
  /** The APNs token the iPhone holds (hex), when it has one. */
  token?: string;
  /** The Wi-Fi networks the iPhone's local push matches; absent on Android. */
  ssids?: string[];
}

export interface NotifyServiceStart {
  /** The server's address as the app uses it, `https://host:port`. */
  url: string;
  /** Shown in «LK Up connected to <plant>»; at most 80 characters. */
  plantName: string;
  /** Whose token it is; the app starts again with the stored token only for the same person. */
  person: string;
  /** A phone token just minted. Without it the stored one is used. */
  token?: string;
  /**
   * iPhone only (Android ignores it): the Wi-Fi networks of the person's sites (`site.wifi_ssids`, §177),
   * the ones the notification extension is started on. Without any the extension is not started.
   */
  ssids?: readonly string[];
}

export interface LkUpNotifyServicePlugin {
  /**
   * Stores what the service connects with and starts it (or refreshes the running one). On the iPhone it
   * also saves the notification extension's configuration, and resolves with `state: "unavailable"` when this
   * build cannot (no token is stored then); a `start` without a token saves the configuration and nothing
   * else, which is how the app finds out before it mints one.
   */
  start(options: NotifyServiceStart): Promise<NotifyServiceStatus>;
  /** Ends the service and forgets the token, the cursor and the server. */
  stop(): Promise<void>;
  status(): Promise<NotifyServiceStatus>;
  /**
   * The page is visible and shows its own banners (`true`): the service posts nothing. On the iPhone the
   * plugin keeps a 20-second lease in the app group, renewed every 10 s while this is true (§180.1 (e)).
   */
  setForeground(options: { foreground: boolean }): Promise<void>;
  /** Opens the system's request to leave battery optimisation (the list of apps where it is missing). */
  requestBatteryExemption(): Promise<void>;
  /**
   * iPhone only: registers with APNs and resolves with the token. Rejects with code `unavailable` when
   * APNs refuses (a build without `aps-environment`) or does not answer within 15 s.
   */
  registerPush(): Promise<PushRegistration>;
  addListener(
    eventName: "notifyOpened",
    listener: (event: { link: string; instance_id?: string }) => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}

const OFF: NotifyServiceStatus = {
  state: "off",
  stopReason: null,
  hasToken: false,
  url: null,
  person: null,
  batteryExempt: false,
  notificationsAllowed: false,
};

/** A browser tab: there is no such service. */
class LkUpNotifyServiceWeb extends WebPlugin implements LkUpNotifyServicePlugin {
  async start(_options: NotifyServiceStart): Promise<NotifyServiceStatus> {
    return OFF;
  }

  async stop(): Promise<void> {}

  async status(): Promise<NotifyServiceStatus> {
    return OFF;
  }

  async setForeground(_options: { foreground: boolean }): Promise<void> {}

  async requestBatteryExemption(): Promise<void> {}

  async registerPush(): Promise<PushRegistration> {
    throw this.unavailable("Push registration is native only.");
  }
}

export const LkUpNotifyService = registerPlugin<LkUpNotifyServicePlugin>("LkUpNotifyService", {
  web: () => new LkUpNotifyServiceWeb(),
});

/** True in either native shell: Android's foreground service, the iPhone's notification extension. */
export function hasNotifyService(): boolean {
  if (!Capacitor.isNativePlatform()) return false;
  const platform = Capacitor.getPlatform();
  return platform === "android" || platform === "ios";
}

/** True in the iPhone shell, where the plugin also registers with APNs (contracts §180.4). */
export function hasPushRegistration(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
}

/** The longest plant name the native layer keeps (`Plugin.kt`). */
export const PLANT_NAME_MAX = 80;

/** What the service is doing; `off` on the web. */
export async function notifyServiceStatus(): Promise<NotifyServiceStatus> {
  if (!hasNotifyService()) return OFF;
  const status = await LkUpNotifyService.status();
  return { ...OFF, ...status, stopReason: status.stopReason ?? null };
}

/**
 * Starts the service. Throws before touching the plugin on an address that is not `https://…` or a
 * token that is not a phone token (`lkup_…`), the checks the native side makes too.
 */
export async function startNotifyService(
  options: NotifyServiceStart,
): Promise<NotifyServiceStatus> {
  if (!/^https:\/\/[^/\s]+$/.test(options.url.replace(/\/+$/, ""))) {
    throw new Error(
      `The notification service needs the server's https address, got ${JSON.stringify(options.url)}`,
    );
  }
  if (options.token !== undefined && !options.token.startsWith("lkup_")) {
    throw new Error("The notification service needs a phone token (lkup_…)");
  }
  if (!hasNotifyService()) return OFF;
  const status = await LkUpNotifyService.start({
    url: options.url.replace(/\/+$/, ""),
    plantName: options.plantName.trim().slice(0, PLANT_NAME_MAX),
    person: options.person,
    ...(options.token === undefined ? {} : { token: options.token }),
    ...(options.ssids === undefined ? {} : { ssids: [...options.ssids] }),
  });
  return { ...OFF, ...status, stopReason: status.stopReason ?? null };
}

/** Ends the service and forgets its token (sign-out, a forgotten server, a station). */
export async function stopNotifyService(): Promise<void> {
  if (!hasNotifyService()) return;
  await LkUpNotifyService.stop();
}

/** Tells the service whether the page is in front. */
export async function setNotifyForeground(foreground: boolean): Promise<void> {
  if (!hasNotifyService()) return;
  await LkUpNotifyService.setForeground({ foreground });
}

/** Asks the system to let the app run in the background. */
export async function requestNotifyBatteryExemption(): Promise<void> {
  if (!hasNotifyService()) return;
  await LkUpNotifyService.requestBatteryExemption();
}

const PUSH_TOKEN_RE = /^[0-9a-f]{64,200}$/;

/**
 * Registers the iPhone with APNs (contracts §180.4) and resolves with the token and its environment, or
 * `null` when it cannot: the web, Android, a build whose entitlements allow no push (every build until
 * switch P), no answer within 15 s, a token the server would refuse. Never rejects, never shows anything.
 */
export async function registerPush(): Promise<PushRegistration | null> {
  if (!hasPushRegistration()) return null;
  try {
    const reg = await LkUpNotifyService.registerPush();
    const token = (reg as { token?: unknown } | null)?.token;
    const environment = (reg as { environment?: unknown } | null)?.environment;
    if (typeof token !== "string" || !PUSH_TOKEN_RE.test(token)) return null;
    if (environment !== "sandbox" && environment !== "production") return null;
    return { token, environment };
  } catch {
    return null;
  }
}

/** The iPhone's registration state (`status().push`), or `null` off the iPhone or when the plugin says nothing. */
export async function pushRegistrationState(): Promise<NotifyPushState | null> {
  if (!hasPushRegistration()) return null;
  try {
    const push = (await LkUpNotifyService.status()).push;
    return push === "pending" ||
      push === "registered" ||
      push === "unavailable" ||
      push === "denied"
      ? push
      : null;
  } catch {
    return null;
  }
}

const SERVICE_STATES: readonly string[] = [
  "off",
  "connecting",
  "connected",
  "reconnecting",
  "stopped",
  "unavailable",
  "waiting",
];

/**
 * The iPhone's local push state (`status().state`, contracts §180.3), or `null` off the iPhone or when the
 * plugin says nothing. Settings → My notifications reads `unavailable` and `waiting` from it.
 */
export async function localPushState(): Promise<NotifyServiceState | null> {
  if (!hasPushRegistration()) return null;
  try {
    const state = (await LkUpNotifyService.status()).state;
    return SERVICE_STATES.includes(state) ? state : null;
  } catch {
    return null;
  }
}

/**
 * Subscribes to a tap on a notification of the service (Android) or on a push (iPhone, with the
 * `instance_id` of the server it came from); `link` is a path on the server (`/work-orders/…`).
 * Returns the unsubscribe function. A no-op on the web.
 */
export function onNotifyOpened(listener: (link: string, instanceId?: string) => void): () => void {
  if (!hasNotifyService() && !hasPushRegistration()) return () => {};
  let handle: PluginListenerHandle | undefined;
  let removed = false;
  void LkUpNotifyService.addListener("notifyOpened", (event) => {
    if (typeof event.link !== "string" || !/^\/[^/]/.test(event.link)) return;
    const instanceId =
      typeof event.instance_id === "string" && event.instance_id !== ""
        ? event.instance_id
        : undefined;
    listener(event.link, instanceId);
  }).then((h) => {
    if (removed) void h.remove();
    else handle = h;
  });
  return () => {
    removed = true;
    void handle?.remove();
  };
}
