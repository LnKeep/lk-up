// Saving a file the server produced for the signed-in person (contracts §31: the recovery keys
// file; the PDF, CSV and Excel exports take the same path): a Blob from an authenticated `fetch`
// (a plain link cannot carry the bearer token), saved through an `<a download>` in a browser; in
// the native app, whose WebView ignores `download`, handed to the system share sheet:
// `navigator.share({ files })` where the WebView has it (iOS), otherwise through the Capacitor
// plugins (`shareFileNatively`: the Android WebView has no Web Share API; contracts §3 As built
// 2026-10-09).

import { canShareFileNatively, shareFileNatively } from "@lkup/mobile";
import { isNativeShell } from "./server.ts";

export type SaveOutcome = "downloaded" | "shared" | "cancelled" | "unsupported";

type ShareNavigator = Pick<Navigator, "share" | "canShare">;

export interface SaveDeps {
  /** Default: `isNativeShell()`. */
  native?: boolean;
  navigator?: Partial<ShareNavigator>;
  document?: Document;
  urls?: Pick<typeof URL, "createObjectURL" | "revokeObjectURL">;
  /** The Capacitor share path; default: the real plugins when `native`. */
  nativeShare?: {
    can: () => boolean;
    share: (blob: Blob, filename: string) => Promise<"shared" | "cancelled">;
  };
}

function nativeShareOf(deps: SaveDeps, native: boolean) {
  return (
    deps.nativeShare ?? {
      can: () => canShareFileNatively({ native }),
      share: (blob: Blob, filename: string) => shareFileNatively(blob, filename, { native }),
    }
  );
}

function canShareFile(nav: Partial<ShareNavigator>, file: File): boolean {
  try {
    return (
      typeof nav.share === "function" &&
      typeof nav.canShare === "function" &&
      nav.canShare({ files: [file] })
    );
  } catch {
    return false;
  }
}

/** Whether this device can save a file: a browser always, the native app when it can share one. */
export function canSaveFiles(deps: SaveDeps = {}): boolean {
  const native = deps.native ?? isNativeShell();
  if (!native) return true;
  const nav = deps.navigator ?? globalThis.navigator ?? {};
  return (
    canShareFile(nav, new File([""], "check.bin", { type: "application/octet-stream" })) ||
    nativeShareOf(deps, native).can()
  );
}

export async function saveBlob(
  blob: Blob,
  filename: string,
  deps: SaveDeps = {},
): Promise<SaveOutcome> {
  const native = deps.native ?? isNativeShell();
  if (native) {
    const nav = deps.navigator ?? globalThis.navigator ?? {};
    const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
    if (!canShareFile(nav, file) || !nav.share) {
      const plugins = nativeShareOf(deps, native);
      return plugins.can() ? plugins.share(blob, filename) : "unsupported";
    }
    try {
      await nav.share({ files: [file], title: filename });
      return "shared";
    } catch (err) {
      if ((err as { name?: unknown }).name === "AbortError") return "cancelled";
      throw err;
    }
  }
  const doc = deps.document ?? document;
  const urls = deps.urls ?? URL;
  const href = urls.createObjectURL(blob);
  const link = doc.createElement("a");
  link.href = href;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  doc.body.appendChild(link);
  link.click();
  link.remove();
  // Revoked later, not at once: some browsers start the download after the click returns.
  setTimeout(() => urls.revokeObjectURL(href), 60_000);
  return "downloaded";
}
