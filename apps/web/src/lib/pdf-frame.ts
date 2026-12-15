// How a PDF behaves in the in-app frame on each platform (contracts §27, §50, §60.4).
//
// - iOS WebKit (Safari and the app's WKWebView) has no PDF viewer for a frame: a PDF in an
//   `<iframe>` is drawn as an image at its natural size, one CSS pixel per PDF point (a Letter
//   page is 612 px wide), so on a phone it was cut on the right of a 360 px column. There the
//   frame is laid out as wide as the page and scaled down to the column (`fitScale`).
// - The phone app (Capacitor) hands a link with `target=_blank` to Safari (Capacitor's
//   `createWebViewWith` → `UIApplication.open`): a `blob:` URL goes nowhere there, and a restricted
//   file's `?token=` URL would carry the session out of the app into Safari's history. So the app
//   shows no "Open in a new tab"; Full screen is the way to read a document there.

import { isNativeShell } from "./server.ts";

/** A PDF page's width when the file does not say (US Letter, in points = CSS px). */
export const DEFAULT_PAGE_WIDTH = 612;
/** Room around the page in the frame's image document (its body margin on both sides). */
export const PAGE_MARGIN = 16;

interface NavigatorLike {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
}

/**
 * True on iOS and iPadOS WebKit, where a PDF in a frame is an image at its natural size (an iPad
 * in desktop mode says "MacIntel" but has touch points).
 */
export function subframePdfIsImage(nav: NavigatorLike | undefined = globalThis.navigator): boolean {
  if (!nav) return false;
  if (/\b(iPhone|iPad|iPod)\b/.test(nav.userAgent ?? "")) return true;
  return nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1;
}

/** Whether the viewer offers "Open in a new tab": on the web only, never in the phone app. */
export function opensInNewTab(): boolean {
  return !isNativeShell();
}

const MEDIA_BOX =
  /\/(?:MediaBox|CropBox)\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/;

/**
 * The width of the file's first page box (`/MediaBox` or `/CropBox`, the first one in the file,
 * in points), or null when the file does not show one in plain text (a compressed object stream).
 */
export function pdfPageWidth(bytes: Uint8Array): number | null {
  // Latin-1 keeps one character per byte; only the first megabytes are searched.
  const text = new TextDecoder("latin1").decode(bytes.subarray(0, 4 * 1024 * 1024));
  const m = MEDIA_BOX.exec(text);
  if (!m) return null;
  const width = Math.abs(Number(m[3]) - Number(m[1]));
  return Number.isFinite(width) && width >= 50 && width <= 20_000 ? width : null;
}

/** The scale that fits a page `pageWidth` wide (plus its margin) into `boxWidth`; never above 1. */
export function fitScale(boxWidth: number, pageWidth: number): number {
  if (!(boxWidth > 0) || !(pageWidth > 0)) return 1;
  return Math.min(1, boxWidth / (pageWidth + PAGE_MARGIN));
}
