import { useMemo } from "react";
import { formatLocationQr } from "../lib/label-qr.ts";
import { qrSvg } from "../lib/qr.ts";

export interface LocationQrImageProps {
  id: string;
  instanceId: string;
  className?: string;
  /** Accessible name; without it the QR is decorative (the code is printed next to it). */
  label?: string;
}

/**
 * The line or area label's QR (contracts §39) as inline SVG:
 * `https://qr.linekeeper.net/l/<id>?s=<instance>`. Scales with its box, prints crisply, needs no canvas.
 */
export function LocationQrImage({ id, instanceId, className, label }: LocationQrImageProps) {
  const text = formatLocationQr(id, instanceId);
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
