import { Capacitor } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";

/**
 * Handing a file the app produced (a PDF, a CSV, an Excel sheet, the recovery keys) to the phone
 * through the system share sheet, for the shells whose WebView has no Web Share API with files:
 * the Android WebView has no `navigator.share` at all (checked on the Android 16 emulator,
 * 2026-10-09), so `apps/web/src/lib/download.ts` falls back to this. The bytes go to the app's cache
 * directory (`share/<name>`, @capacitor/filesystem) and @capacitor/share opens the sheet with the
 * file's content URI (Android: the FileProvider of `AndroidManifest.xml`, `file_paths.xml` lists the
 * cache; iOS: the activity view). The file stays in the cache until the OS clears it.
 */

export type NativeShareOutcome = "shared" | "cancelled";

export interface NativeShareDeps {
  /** Default: `Capacitor.isNativePlatform()`. */
  native?: boolean;
  filesystem?: Pick<typeof Filesystem, "writeFile">;
  share?: Pick<typeof Share, "share">;
  /** Default: a FileReader over the blob. */
  toBase64?: (blob: Blob) => Promise<string>;
}

/** True inside the iOS/Android shells: the share sheet exists there. */
export function canShareFileNatively(deps: NativeShareDeps = {}): boolean {
  return deps.native ?? Capacitor.isNativePlatform();
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("could not read the file"));
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.readAsDataURL(blob);
  });
}

/** A file name safe for the cache directory: the basename only, nothing that walks up. */
export function safeShareName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[^\w.() -]+/g, "_").replace(/^\.+/, "");
  return clean.length > 0 ? clean : "file";
}

/**
 * Writes the blob to the cache and opens the share sheet. Resolves "cancelled" when the person
 * closed the sheet without choosing a target; other failures throw.
 */
export async function shareFileNatively(
  blob: Blob,
  name: string,
  deps: NativeShareDeps = {},
): Promise<NativeShareOutcome> {
  const filesystem = deps.filesystem ?? Filesystem;
  const share = deps.share ?? Share;
  const data = await (deps.toBase64 ?? blobToBase64)(blob);
  const { uri } = await filesystem.writeFile({
    path: `share/${safeShareName(name)}`,
    data,
    directory: Directory.Cache,
    recursive: true,
  });
  try {
    await share.share({ title: name, files: [uri] });
    return "shared";
  } catch (err) {
    // Android and iOS reject with "Share canceled" when the sheet is dismissed.
    if (/cancel/i.test((err as { message?: string }).message ?? "")) return "cancelled";
    throw err;
  }
}
