import { useMemo } from "react";
import { formatPartQr } from "../lib/part-qr.ts";
import { qrSvg } from "../lib/qr.ts";
import type { QrImageProps } from "./AssetQr.tsx";

/**
 * The part QR (contracts §35) as inline SVG: `https://qr.linekeeper.net/p/<id>?s=<instance>`.
 * Scales with its box, prints crisply, needs no canvas.
 */
export function PartQrImage({ id, instanceId, className, label }: QrImageProps) {
  const text = formatPartQr(id, instanceId);
  const svg = useMemo(() => qrSvg(text, { margin: 0 }), [text]);
  const a11y = label ? { role: "img", "aria-label": label } : { "aria-hidden": true };
  return (
    <div
      className={className}
      data-qr={text}
      {...a11y}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: the SVG comes from qrcode-generator over our own URL, no user content inside
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
