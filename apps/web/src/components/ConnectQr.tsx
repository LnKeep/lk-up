import { Trans } from "@lingui/react/macro";
import { formatConnectQr } from "@lkup/mobile";
import { useMemo } from "react";
import { qrSvg } from "../lib/qr.ts";

export interface ConnectQrProps {
  /** `https://host:port` (no path). */
  url: string;
  fingerprint?: string | null;
  instanceId?: string | null;
  /** Rendered side in CSS pixels. */
  size?: number;
}

/**
 * The plant QR (plan 5.8): address, CA fingerprint and instance id in the `lkup://connect` format
 * the phone app scans. It grants nothing by itself; signing in still needs an invite or a password.
 */
export function ConnectQr({ url, fingerprint, instanceId, size = 240 }: ConnectQrProps) {
  const text = useMemo(
    () =>
      formatConnectQr({
        url: url.replace(/\/+$/, ""),
        fingerprint: fingerprint ?? undefined,
        instanceId: instanceId ?? undefined,
      }),
    [url, fingerprint, instanceId],
  );
  const svg = useMemo(() => qrSvg(text), [text]);
  return (
    <figure className="connect-qr" data-testid="connect-qr" data-text={text}>
      <div
        className="connect-qr__image"
        style={{ width: size, height: size }}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: the SVG comes from qrcode-generator over our own text, no user content inside
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      <figcaption className="connect-qr__caption ui-mono">{text}</figcaption>
      <p className="ui-muted connect-qr__note">
        <Trans>
          Scanning this connects a phone to the server; signing in still needs an invite.
        </Trans>
      </p>
    </figure>
  );
}
