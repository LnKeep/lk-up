import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Where the web bundle comes from, in order of preference:
 *  1. `CAP_WEB_DIR` (absolute or relative to this directory) — CI and release builds set it;
 *  2. `../web/dist` when track B's build exists (`bun run build:web` at the repo root);
 *  3. `./www-placeholder` — a static page so `cap sync` works in a bare checkout.
 *
 * The Capacitor CLI transpiles this file to CommonJS and runs it with the app directory as cwd.
 */
function resolveWebDir(): string {
  const fromEnv = process.env.CAP_WEB_DIR;
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  const webDist = "../web/dist";
  if (existsSync(resolve(process.cwd(), webDist, "index.html"))) {
    return webDist;
  }
  return "./www-placeholder";
}

const config: CapacitorConfig = {
  appId: "net.linekeeper.up",
  appName: "LineKeeper Up",
  webDir: resolveWebDir(),
  loggingBehavior: "debug",
  server: {
    // The app bundle is served from https://localhost so that the PWA origin is a secure context
    // on Android and matches iOS (capacitor://localhost is the iOS scheme).
    androidScheme: "https",
    // Mixed content stays off: the LAN server is HTTPS only (plan 5.3).
    cleartext: false,
  },
  android: {
    allowMixedContent: false,
    // MainActivity keeps the WebView between the system bars and above the keyboard on every Android
    // (contracts §196.3); Capacitor's own handler would replace that and knows no keyboard. The window
    // background (styles.xml) is the shell's board colour, so the bars look like the header and the tabs.
    adjustMarginsForEdgeToEdge: "disable",
    // Remote WebView debugging (chrome://inspect) stays off; flip it locally when debugging.
    webContentsDebuggingEnabled: false,
  },
  ios: {
    // Content should reach under the status bar; the web app handles safe-area insets itself.
    contentInset: "never",
    // Keep the default cookie behaviour; sessions are token-based (plan 5.5).
    limitsNavigationsToAppBoundDomains: false,
  },
  plugins: {
    /*
     * IMPORTANT: CapacitorHttp must stay disabled. When it is enabled, Capacitor patches `fetch`
     * and `XMLHttpRequest` to go through native URLSession / HttpURLConnection, which bypasses the
     * WebView trust hooks (iOS `didReceive challenge`, Android `onReceivedSslError`) that implement
     * TOFU certificate pinning (plan 5.3). All API traffic goes through the WebView on purpose.
     */
    CapacitorHttp: {
      enabled: false,
    },
    CapacitorCookies: {
      enabled: false,
    },
    Preferences: {
      // Default store. Native trust code reads `lkup.pinned_spki` from this group:
      // Android SharedPreferences "CapacitorStorage", iOS UserDefaults key "CapacitorStorage.<key>".
      group: "CapacitorStorage",
    },
    CapacitorSQLite: {
      // The client database `lkup-client` (replica + per-person outbox, plan 5.11). Whole-database
      // encryption stays off by decision (phase 1 contracts §12): the replica is disposable and the
      // outbox rows are encrypted per person by @lkup/db-client with the Keychain/Keystore key, so
      // these flags must agree with `openCapacitorSqlite` (`createConnection(..., "no-encryption")`).
      iosDatabaseLocation: "Library/CapacitorDatabase",
      iosIsEncryption: false,
      iosKeychainPrefix: "lkup",
      androidIsEncryption: false,
      electronIsEncryption: false,
    },
  },
};

export default config;
