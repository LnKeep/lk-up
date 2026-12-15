// The signature pad of a checklist's signature item (contracts §53, decision 3 of part X): a plain
// `<canvas>` drawn on with a finger or the mouse through pointer events (no dependency), Clear,
// the signer's typed name, Sign. The drawing leaves as a PNG through `canvas.toBlob`; who signed
// and when are the answer op's own. No cryptographic e-signature.

import "./procedures.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { type PointerEvent, useEffect, useId, useRef, useState } from "react";

const INK = "#111111";
const PAPER = "#ffffff";
const LINE_WIDTH = 2.5;

/** The canvas's PNG, or null where the browser cannot make one (jsdom without a canvas). */
function pngOf(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== "function") {
      resolve(null);
      return;
    }
    try {
      canvas.toBlob((blob) => resolve(blob), "image/png");
    } catch {
      resolve(null);
    }
  });
}

export function SignaturePad({
  label,
  defaultName,
  busy,
  onSign,
  onCancel,
}: {
  /** The item's label: what is being signed. */
  label: string;
  /** The signer's name as the device knows it; they may type another. */
  defaultName: string;
  busy: boolean;
  onSign: (png: Blob, name: string) => void;
  onCancel?: () => void;
}) {
  const { t } = useLingui();
  const nameId = useId();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const last = useRef<{ x: number; y: number } | null>(null);
  const [inked, setInked] = useState(false);
  const [name, setName] = useState(defaultName);
  const [failed, setFailed] = useState(false);

  /** The 2D context, scaled to CSS pixels; null in a browser without a canvas (jsdom). */
  function context(): CanvasRenderingContext2D | null {
    try {
      return canvasRef.current?.getContext("2d") ?? null;
    } catch {
      return null;
    }
  }

  function paper(): void {
    const canvas = canvasRef.current;
    const ctx = context();
    if (!canvas || !ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  }

  // The bitmap follows the element's size at the screen's pixel ratio, once, on white paper.
  // biome-ignore lint/correctness/useExhaustiveDependencies: size the canvas once, on mount
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ratio = Math.max(1, Math.min(3, globalThis.devicePixelRatio || 1));
    const width = canvas.clientWidth || 400;
    const height = canvas.clientHeight || 160;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = context();
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = LINE_WIDTH;
    ctx.strokeStyle = INK;
    ctx.fillStyle = INK;
    paper();
  }, []);

  function pointOf(e: PointerEvent<HTMLCanvasElement>): { x: number; y: number } {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function down(e: PointerEvent<HTMLCanvasElement>): void {
    if (busy) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // a synthetic event without a live pointer
    }
    const p = pointOf(e);
    last.current = p;
    const ctx = context();
    if (ctx) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, LINE_WIDTH / 2, 0, Math.PI * 2);
      ctx.fill();
    }
    setInked(true);
    setFailed(false);
  }

  function move(e: PointerEvent<HTMLCanvasElement>): void {
    const from = last.current;
    if (!from) return;
    e.preventDefault();
    const p = pointOf(e);
    const ctx = context();
    if (ctx) {
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
    last.current = p;
  }

  function up(): void {
    last.current = null;
  }

  function clear(): void {
    paper();
    last.current = null;
    setInked(false);
  }

  async function sign(): Promise<void> {
    const canvas = canvasRef.current;
    const typed = name.trim();
    if (!canvas || !inked || typed === "") return;
    const png = await pngOf(canvas);
    if (!png || png.size === 0) {
      setFailed(true);
      return;
    }
    onSign(png, typed);
  }

  return (
    <div className="signature-pad" data-testid="signature-pad">
      <canvas
        ref={canvasRef}
        className="signature-pad__canvas"
        role="img"
        aria-label={t`Signature for ${label}: draw with a finger or the mouse`}
        data-inked={inked ? "true" : "false"}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onPointerLeave={up}
      />
      <div className="signature-pad__row">
        <label className="ui-visually-hidden" htmlFor={nameId}>
          {t`Name of the signer`}
        </label>
        <input
          id={nameId}
          className="ui-control ui-input"
          value={name}
          maxLength={200}
          placeholder={t`Your name`}
          disabled={busy}
          autoComplete="name"
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div className="signature-pad__row">
        <Button
          variant="primary"
          size="sm"
          disabled={busy || !inked || name.trim() === ""}
          onClick={() => void sign()}
        >
          {busy ? <Trans>Saving…</Trans> : <Trans>Sign</Trans>}
        </Button>
        <Button size="sm" disabled={busy || !inked} onClick={clear}>
          <Trans>Clear</Trans>
        </Button>
        {onCancel ? (
          <Button size="sm" disabled={busy} onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
        ) : null}
        {!inked ? (
          <span className="ui-muted">
            <Trans>Draw your signature above.</Trans>
          </span>
        ) : null}
      </div>
      {failed ? (
        <p className="wo__error" role="alert">
          <Trans>This browser could not save the drawing. Try again, or use another device.</Trans>
        </p>
      ) : null}
    </div>
  );
}
