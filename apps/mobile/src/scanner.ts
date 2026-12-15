import { Capacitor } from "@capacitor/core";
import { BarcodeFormat, BarcodeScanner } from "@capacitor-mlkit/barcode-scanning";

/**
 * MLKit scanner facade for the plant QR (plan 5.8) — the ready-made full-screen scanner UI
 * (`BarcodeScanner.scan`), which needs no WebView transparency tricks. Native only; on the web
 * `canScan()` is false and the screens hide the button. The plugin's web chunk is loaded lazily by
 * `@capacitor-mlkit/barcode-scanning` itself, so nothing native reaches the web bundle.
 */

export type ScannerFailure = "unsupported" | "permission" | "module_installing" | "cancelled";

export class ScannerError extends Error {
  readonly reason: ScannerFailure;

  constructor(reason: ScannerFailure, message: string) {
    super(message);
    this.name = "ScannerError";
    this.reason = reason;
  }
}

/** True inside the iOS/Android shells. */
export function canScan(): boolean {
  return Capacitor.isNativePlatform();
}

/**
 * What the scanner reads (contracts §139.1): the QR of every LineKeeper Up label, and the 1D and
 * 2D codes vendors print on boxes and parts.
 */
export const SCAN_FORMATS: readonly BarcodeFormat[] = [
  BarcodeFormat.QrCode,
  BarcodeFormat.Code128,
  BarcodeFormat.Code39,
  BarcodeFormat.Ean13,
  BarcodeFormat.Ean8,
  BarcodeFormat.UpcA,
  BarcodeFormat.UpcE,
  BarcodeFormat.Itf,
  BarcodeFormat.DataMatrix,
];

/**
 * Opens the scanner and returns the raw text of the first code read (a QR or a barcode, §139.1),
 * or null when the person closed the scanner without scanning. On Android the Google barcode module may be missing on a
 * fresh phone: its installation is started and `ScannerError("module_installing")` is thrown so
 * the screen can say "try again in a moment".
 */
export async function scanQrText(): Promise<string | null> {
  if (!canScan()) {
    throw new ScannerError("unsupported", "The scanner is only available in the phone app");
  }
  const { supported } = await BarcodeScanner.isSupported();
  if (!supported) {
    throw new ScannerError("unsupported", "This device has no supported camera");
  }
  if (Capacitor.getPlatform() === "android") {
    const { available } = await BarcodeScanner.isGoogleBarcodeScannerModuleAvailable();
    if (!available) {
      await BarcodeScanner.installGoogleBarcodeScannerModule();
      throw new ScannerError(
        "module_installing",
        "The barcode scanner module is being installed; try again in a moment",
      );
    }
  } else {
    const { camera } = await BarcodeScanner.requestPermissions();
    if (camera !== "granted" && camera !== "limited") {
      throw new ScannerError("permission", "Camera permission was not granted");
    }
  }
  try {
    const { barcodes } = await BarcodeScanner.scan({ formats: [...SCAN_FORMATS] });
    const first = barcodes[0];
    return first?.rawValue ?? first?.displayValue ?? null;
  } catch (error) {
    // The plugin rejects with "scan canceled." when the person closes the scanner.
    const message = error instanceof Error ? error.message : String(error);
    if (/cancel/i.test(message)) return null;
    throw error;
  }
}
