import qrcode from "qrcode-generator";

// The plant QR (contracts §129, as the Mac app's PlantQR and apps/mobile/src/connect.ts):
// `lkup://connect?url=<https url>&fp=<sha256:…>&id=<instance_id>`, drawn as an inline SVG so it
// prints crisply; the address is printed beside it for typing.

export const CONNECT_QR_SCHEME = "lkup:";
export const CONNECT_QR_HOST = "connect";

/** What the Rust shell hands over (`plant_qr` command): the first address the server lists, the pinned CA, the instance. */
export interface PlantQr {
  url: string;
  fingerprint: string;
  instance_id: string;
}

/** The QR's content from a server readout: its first address, the CA fingerprint and the instance. */
export function plantQrOf(readout: {
  addresses: readonly string[];
  fingerprint: string;
  instance_id: string;
}): PlantQr | null {
  const first = readout.addresses[0]?.trim().replace(/\/+$/, "");
  if (!first) return null;
  return { url: first, fingerprint: readout.fingerprint, instance_id: readout.instance_id };
}

/**
 * The text to encode, byte-for-byte what `formatConnectQr` of the phone writes (URLSearchParams).
 * An invite code (`XXXX-XXXX`) makes it the phone step's QR: `…&invite=` (contracts §19).
 */
export function formatConnectQr(qr: PlantQr, invite?: string): string {
  const params = new URLSearchParams({ url: qr.url });
  if (qr.fingerprint) params.set("fp", qr.fingerprint);
  if (qr.instance_id) params.set("id", qr.instance_id);
  if (invite) params.set("invite", invite);
  return `${CONNECT_QR_SCHEME}//${CONNECT_QR_HOST}?${params.toString()}`;
}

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
