// Scan (plan 5.8, contracts §21): the native scanner of the phone app (`@lkup/mobile`), the
// browser's `BarcodeDetector` where there is one, and always a field that takes a code such as
// `A-0042`. What a text means is decided in one place, `lib/asset-open.ts` (`resolveScan`) — the
// same resolver the shell uses for a label link the phone's own camera handed to the app: a
// label's QR or a typed code opens the asset, a plant or invite QR (`lkup://connect`) goes to
// Connect. It sits on `/assets` and on `/scan`, the page behind the raised Scan button of the tab
// bar (docs/DESIGN_NAV.md, decided 2026-09-26), which opens the camera at once (`autoStart`).

import { Trans, useLingui } from "@lingui/react/macro";
import { canScan, haptic, ScannerError, scanQrText } from "@lkup/mobile";
import { Button, Dialog, Input } from "@lkup/ui";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router";
import { resolveScan } from "../lib/asset-open.ts";
import type { AssetRow, LocationRow } from "../lib/asset-tree.ts";
import { usePartsEnabled } from "../lib/modules.ts";
import { usePartRefs } from "../lib/parts.tsx";

interface DetectedBarcode {
  rawValue: string;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<DetectedBarcode[]>;
}

type BarcodeDetectorCtor = (new (options: {
  formats: string[];
}) => BarcodeDetectorLike) & {
  getSupportedFormats?: () => Promise<string[]>;
};

/** The formats the browser's reader is asked for (contracts §139.1), when it supports them. */
export const WEB_SCAN_FORMATS: readonly string[] = [
  "qr_code",
  "code_128",
  "code_39",
  "ean_13",
  "ean_8",
  "upc_a",
  "upc_e",
  "itf",
  "data_matrix",
];

/** The wanted formats the browser supports; QR alone when it cannot say. */
export async function supportedScanFormats(ctor: BarcodeDetectorCtor): Promise<string[]> {
  try {
    const supported = ctor.getSupportedFormats ? await ctor.getSupportedFormats() : null;
    if (!supported) return ["qr_code"];
    const picked = WEB_SCAN_FORMATS.filter((f) => supported.includes(f));
    return picked.length > 0 ? picked : ["qr_code"];
  } catch {
    return ["qr_code"];
  }
}

/** The browser's QR reader with a camera, or null (also used by the scan confirmation, §89). */
export function barcodeDetector(): BarcodeDetectorCtor | null {
  const ctor = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  const media = globalThis.navigator?.mediaDevices;
  return ctor && typeof media?.getUserMedia === "function" ? ctor : null;
}

export interface AssetScanProps {
  assets: readonly AssetRow[];
  /** The live locations: a line or area label opens the place (contracts §39). */
  locations?: readonly LocationRow[];
  instanceId: string | null;
  /** Open the camera as soon as the scanner shows (the Scan tab: one tap from anywhere). */
  autoStart?: boolean;
  /**
   * A text to open as soon as the scanner shows, instead of the camera: a label link the phone's
   * camera handed to the app that opened nothing (`shell/NativeConnectGate.tsx`) — its message
   * shows here, worded as for a scan.
   */
  initialText?: string;
}

export function AssetScan({
  assets,
  locations,
  instanceId,
  autoStart = false,
  initialText,
}: AssetScanProps) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const codeId = useId();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [webOpen, setWebOpen] = useState(false);
  const native = canScan();
  const web = !native && barcodeDetector() !== null;
  // Contracts §35: a part label or a typed part code resolves through the replica's parts;
  // contracts §45: unless the Parts module is off for the organization.
  const parts = usePartRefs();
  const partsEnabled = usePartsEnabled();

  const open = useCallback(
    (text: string) => {
      const result = resolveScan(text, { assets, locations, instanceId, parts, partsEnabled });
      if (!("error" in result)) {
        haptic("tap");
        setError(null);
        navigate(result.to, { state: result.state });
        return;
      }
      haptic("warning");
      switch (result.error.code) {
        case "not_label":
          setError(t`That is not a LineKeeper Up asset label.`);
          return;
        case "other_instance":
          setError(t`This label belongs to another LineKeeper Up server.`);
          return;
        case "location_not_found":
          setError(t`That location is not on this device. Sync and try again.`);
          return;
        case "part_not_found":
          setError(t`That part is not on this device. Sync and try again.`);
          return;
        case "parts_off":
          setError(t`Parts are turned off for this organization.`);
          return;
        default: {
          const code = result.error.assetCode;
          setError(
            code
              ? t`No asset with the code ${code} on this device. Sync and try again.`
              : t`That asset is not on this device. Sync and try again.`,
          );
        }
      }
    },
    [assets, locations, instanceId, parts, partsEnabled, navigate, t],
  );

  const scanNative = useCallback(async () => {
    setError(null);
    try {
      const text = await scanQrText();
      if (text !== null) open(text);
    } catch (e) {
      if (e instanceof ScannerError) {
        switch (e.reason) {
          case "permission":
            setError(t`Allow the camera in the phone settings to scan the QR.`);
            return;
          case "module_installing":
            setError(t`The scanner module is being installed. Try again in a moment.`);
            return;
          default:
            setError(t`Scanning is not available on this device.`);
            return;
        }
      }
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [open, t]);

  // The Scan tab opens the camera once per visit (or opens the text it was sent with); Cancel
  // leaves the button and the code field.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    if (initialText !== undefined) {
      started.current = true;
      open(initialText);
      return;
    }
    if (!autoStart) return;
    started.current = true;
    if (native) void scanNative();
    else if (web) setWebOpen(true);
  }, [autoStart, initialText, native, web, scanNative, open]);

  function onSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (code.trim() === "") {
      setError(t`Enter the code from the label, such as A-0042.`);
      return;
    }
    open(code);
  }

  return (
    <section className="asset-scan" aria-label={t`Find an asset`} data-testid="asset-scan">
      {native || web ? (
        <Button
          variant="primary"
          className="asset-scan__button"
          onClick={() => (native ? void scanNative() : setWebOpen(true))}
        >
          <Trans>Scan</Trans>
        </Button>
      ) : null}
      <form className="asset-scan__form" onSubmit={onSubmit} noValidate>
        <label className="ui-visually-hidden" htmlFor={codeId}>
          {t`Asset code`}
        </label>
        <Input
          id={codeId}
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
            setError(null);
          }}
          placeholder={t`Code, e.g. A-0042`}
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          className="ui-mono"
        />
        <Button type="submit">
          <Trans context="verb: open the asset">Open</Trans>
        </Button>
      </form>
      {error ? (
        <p className="asset-scan__error" role="alert">
          {error}
        </p>
      ) : null}
      {webOpen ? (
        <WebScanner
          onText={(text) => {
            setWebOpen(false);
            open(text);
          }}
          onClose={() => setWebOpen(false)}
        />
      ) : null}
    </section>
  );
}

/**
 * The camera in a dialog, read by the browser's `BarcodeDetector` four times a second (also the
 * scan confirmation's, contracts §89, with its own title and its own words when the camera fails:
 * there a code is never typed, so «or type the code» would point at a field that is not there).
 */
export function WebScanner({
  onText,
  onClose,
  title,
  failedText,
}: {
  onText: (text: string) => void;
  onClose: () => void;
  title?: ReactNode;
  failedText?: ReactNode;
}) {
  const { t } = useLingui();
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  useEffect(() => {
    const Detector = barcodeDetector();
    if (!Detector) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let detector: BarcodeDetectorLike | null = null;
    const tick = async (): Promise<void> => {
      if (stopped || !video.current) return;
      try {
        detector ??= new Detector({ formats: await supportedScanFormats(Detector) });
        const found = await detector.detect(video.current);
        const text = found[0]?.rawValue;
        if (text && !stopped) {
          onTextRef.current(text);
          return;
        }
      } catch {
        // The first frames may not be ready yet; keep looking.
      }
      timer = setTimeout(() => void tick(), 250);
    };
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" }, audio: false })
      .then(async (s) => {
        if (stopped) {
          for (const track of s.getTracks()) track.stop();
          return;
        }
        stream = s;
        if (video.current) {
          video.current.srcObject = s;
          await video.current.play().catch(() => undefined);
        }
        void tick();
      })
      .catch(() => setFailed("camera"));
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
    };
  }, []);

  return (
    <Dialog
      title={title ?? <Trans>Scan an asset label</Trans>}
      onClose={onClose}
      closeLabel={t`Close`}
      data-testid="asset-scan-camera"
      actions={
        <Button onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
      }
    >
      {failed ? (
        <p role="alert">
          {failedText ?? (
            <Trans>The camera could not be opened. Allow it for this site, or type the code.</Trans>
          )}
        </p>
      ) : (
        <>
          <video ref={video} className="asset-scan__video" muted playsInline />
          <p className="ui-muted">
            <Trans>Point the camera at the QR on the label.</Trans>
          </p>
        </>
      )}
    </Dialog>
  );
}
