// QR rendering for the plant poster on the web (plan 5.8): the same `lkup://connect?…` text the
// macOS app and the server print, drawn as an inline SVG so it needs no canvas and prints crisply.

import qrcode from "qrcode-generator";

/** An SVG document (`<svg …>`) for `text`; error correction M, size chosen automatically. */
export function qrSvg(text: string, opts: { cellSize?: number; margin?: number } = {}): string {
  const qr = qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  return qr.createSvgTag({
    cellSize: opts.cellSize ?? 4,
    margin: opts.margin ?? 2,
    scalable: true,
  });
}
