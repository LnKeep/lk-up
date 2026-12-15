// The photo markup editor (contracts §83.1): a full-screen plain `<canvas>` over the photo —
// arrow, circle, rectangle, pen and text label in four ink colours and two widths, Undo / Redo,
// one finger (or the mouse) draws, two fingers pan and pinch-zoom, the wheel zooms on the web.
// Save flattens the photo and the drawing to a JPEG (0.85, the photo's own size) and writes a
// new blob + `attachment_link { kind: photo, source_sha }` in one `writeMany`; Cancel writes
// nothing. No dependency: the shapes, the render list and the gesture maths live in
// `lib/markup.ts`.

import "./photo-markup.css";
import { Trans, useLingui } from "@lingui/react/macro";
import type { CommentableEntity } from "@lkup/schema";
import { Button, Input } from "@lkup/ui";
import {
  type PointerEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type WheelEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  BlobTooLargeError,
  PHOTO_JPEG_QUALITY,
  useAttachMarkup,
  usePhotoBytes,
} from "../lib/blobs.ts";
import {
  addShape,
  canRedo,
  canUndo,
  clampToPhoto,
  drawCommands,
  EMPTY_MARKUP,
  fitView,
  isMeaningful,
  MARKUP_COLORS,
  MARKUP_INK,
  MARKUP_TEXT_MAX,
  type MarkupColor,
  type MarkupState,
  type MarkupTool,
  type MarkupWidth,
  type Point,
  pinchView,
  redo,
  renderList,
  type Shape,
  type Size,
  toPhoto,
  undo,
  type View,
  zoomAt,
} from "../lib/markup.ts";

interface Decoded {
  source: CanvasImageSource;
  size: Size;
  close(): void;
}

/** The photo's pixels, orientation applied; null where the browser cannot decode it. */
async function decode(blob: Blob): Promise<Decoded | null> {
  if (typeof globalThis.createImageBitmap === "function") {
    try {
      const bitmap = await globalThis.createImageBitmap(blob, { imageOrientation: "from-image" });
      return {
        source: bitmap,
        size: { width: bitmap.width, height: bitmap.height },
        close: () => bitmap.close?.(),
      };
    } catch {
      // fall through to an <img>
    }
  }
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") return null;
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    if (img.naturalWidth === 0 || img.naturalHeight === 0) return null;
    return {
      source: img,
      size: { width: img.naturalWidth, height: img.naturalHeight },
      close: () => undefined,
    };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The photo with the drawing burnt in, at the photo's own size, as a JPEG. */
async function flatten(image: Decoded, shapes: readonly Shape[]): Promise<Blob | null> {
  const { width, height } = image.size;
  const paint = (ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D) => {
    ctx.fillStyle = MARKUP_INK.white; // a JPEG has no alpha
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image.source, 0, 0, width, height);
    drawCommands(ctx, renderList(shapes, image.size));
  };
  if (typeof globalThis.OffscreenCanvas === "function") {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (ctx) {
      paint(ctx);
      return canvas.convertToBlob({ type: "image/jpeg", quality: PHOTO_JPEG_QUALITY });
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  paint(ctx);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", PHOTO_JPEG_QUALITY));
}

/** What the fingers are doing: nothing, drawing one shape, or a two-finger pan / zoom. */
interface Gesture {
  pointers: Map<number, Point>;
  mode: "idle" | "draw" | "pinch";
  /** After a pinch, the finger left behind draws nothing until every finger is up. */
  blocked: boolean;
  startView: View | null;
  startPoints: [Point, Point] | null;
}

export interface PhotoMarkupProps {
  /** The picture to draw on (an original or a marked-up copy). */
  sha: string;
  /** The original it goes back to: what the new link names in `source_sha`. */
  sourceSha: string;
  entity: CommentableEntity;
  entityId: string;
  /** `saved`: a marked-up copy was written. */
  onClose: (saved: boolean) => void;
}

export function PhotoMarkup({ sha, sourceSha, entity, entityId, onClose }: PhotoMarkupProps) {
  const { t } = useLingui();
  const titleId = useId();
  const labelId = useId();
  const attachMarkup = useAttachMarkup();
  const photo = usePhotoBytes(sha);
  const [image, setImage] = useState<Decoded | null>(null);
  const [broken, setBroken] = useState(false);
  const [tool, setTool] = useState<MarkupTool>("arrow");
  const [color, setColor] = useState<MarkupColor>("red");
  const [width, setWidth] = useState<MarkupWidth>("thick");
  const [label, setLabel] = useState("");
  const [markup, setMarkup] = useState<MarkupState>(EMPTY_MARKUP);
  const [box, setBox] = useState<Size | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const draft = useRef<Shape | null>(null);
  const gesture = useRef<Gesture>({
    pointers: new Map(),
    mode: "idle",
    blocked: false,
    startView: null,
    startPoints: null,
  });

  // Decode the photo once its bytes are here.
  useEffect(() => {
    if (!photo.blob) return;
    let live = true;
    let decoded: Decoded | null = null;
    void decode(photo.blob).then((d) => {
      decoded = d;
      if (!live) {
        d?.close();
        return;
      }
      if (d) setImage(d);
      else setBroken(true);
    });
    return () => {
      live = false;
      decoded?.close();
    };
  }, [photo.blob]);

  // The stage's size in CSS pixels, followed on rotate and resize.
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const next = { width: Math.max(1, rect.width), height: Math.max(1, rect.height) };
      setBox((prev) =>
        prev && prev.width === next.width && prev.height === next.height ? prev : next,
      );
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const fit = image && box ? fitView(image.size, box) : null;

  // A new photo or a new stage size starts from the whole photo.
  useEffect(() => {
    if (image && box) setView(fitView(image.size, box));
  }, [image, box]);

  // Nothing scrolls under the editor; focus moves into it.
  useEffect(() => {
    const body = document.body;
    const before = body.style.overflow;
    body.style.overflow = "hidden";
    root.current?.focus();
    return () => {
      body.style.overflow = before;
    };
  }, []);

  const paint = useCallback(() => {
    const el = canvas.current;
    if (!el || !image || !view || !box) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = el.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;
    const ratio = Math.max(1, Math.min(3, globalThis.devicePixelRatio || 1));
    const w = Math.round(box.width * ratio);
    const h = Math.round(box.height * ratio);
    if (el.width !== w) el.width = w;
    if (el.height !== h) el.height = h;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.setTransform(
      ratio * view.scale,
      0,
      0,
      ratio * view.scale,
      ratio * view.offsetX,
      ratio * view.offsetY,
    );
    ctx.drawImage(image.source, 0, 0, image.size.width, image.size.height);
    const shapes = draft.current ? [...markup.shapes, draft.current] : markup.shapes;
    drawCommands(ctx, renderList(shapes, image.size));
  }, [image, view, box, markup]);

  useEffect(() => {
    paint();
  }, [paint]);

  function screenPoint(e: PointerEvent<HTMLCanvasElement> | WheelEvent<HTMLCanvasElement>): Point {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function photoPoint(screen: Point): Point | null {
    if (!image || !view) return null;
    return clampToPhoto(toPhoto(view, screen), image.size);
  }

  function startShape(at: Point): Shape | null {
    switch (tool) {
      case "pen":
        return { tool, color, width, points: [at] };
      case "text":
        return null; // placed when the finger lifts
      default:
        return { tool, color, width, from: at, to: at };
    }
  }

  function onDown(e: PointerEvent<HTMLCanvasElement>): void {
    if (busy || !image || !view) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // a synthetic event without a live pointer
    }
    const g = gesture.current;
    const p = screenPoint(e);
    g.pointers.set(e.pointerId, p);
    if (g.pointers.size === 1 && !g.blocked) {
      g.mode = "draw";
      const at = photoPoint(p);
      draft.current = at ? startShape(at) : null;
      setError(null);
      paint();
    } else if (g.pointers.size >= 2) {
      // a second finger: whatever the first one started is not a shape, it is a pan / zoom
      draft.current = null;
      const [a, b] = [...g.pointers.values()];
      if (a && b) {
        g.mode = "pinch";
        g.blocked = true;
        g.startView = view;
        g.startPoints = [a, b];
      }
      paint();
    }
  }

  function onMove(e: PointerEvent<HTMLCanvasElement>): void {
    const g = gesture.current;
    if (!g.pointers.has(e.pointerId)) return;
    e.preventDefault();
    const p = screenPoint(e);
    g.pointers.set(e.pointerId, p);
    if (g.mode === "pinch" && g.startView && g.startPoints && fit && image && box) {
      const [a, b] = [...g.pointers.values()];
      if (!a || !b) return;
      const next = pinchView(g.startView, g.startPoints, [a, b], fit.scale);
      setView(next.scale <= fit.scale * 1.001 ? fit : next);
      return;
    }
    if (g.mode !== "draw" || !draft.current) return;
    const at = photoPoint(p);
    if (!at) return;
    const shape = draft.current;
    if (shape.tool === "pen") {
      const last = shape.points.at(-1);
      const minStep = view ? 1 / view.scale : 1; // one screen pixel
      if (last && Math.hypot(at.x - last.x, at.y - last.y) < minStep) return;
      draft.current = { ...shape, points: [...shape.points, at] };
    } else if (shape.tool !== "text") {
      draft.current = { ...shape, to: at };
    }
    paint();
  }

  function onUp(e: PointerEvent<HTMLCanvasElement>): void {
    const g = gesture.current;
    if (!g.pointers.has(e.pointerId)) return;
    const p = screenPoint(e);
    g.pointers.delete(e.pointerId);
    if (g.mode === "draw" && e.type === "pointerup" && image) {
      const at = photoPoint(p);
      let shape = draft.current;
      if (tool === "text" && at) {
        const text = label.trim();
        if (text === "") setError(t`Type the label first, then tap the photo where it goes.`);
        shape = text === "" ? null : { tool: "text", color, width, at, text };
      }
      if (shape && isMeaningful(shape, image.size)) {
        const done = shape;
        setMarkup((m) => addShape(m, done));
      }
    }
    draft.current = null;
    if (g.pointers.size === 0) {
      g.mode = "idle";
      g.blocked = false;
      g.startView = null;
      g.startPoints = null;
    } else if (g.mode === "draw") {
      g.mode = "idle";
    }
    paint();
  }

  function onWheel(e: WheelEvent<HTMLCanvasElement>): void {
    if (!view || !fit) return;
    const next = zoomAt(view, screenPoint(e), e.deltaY < 0 ? 1.15 : 1 / 1.15, fit.scale);
    setView(next.scale <= fit.scale * 1.001 ? fit : next);
  }

  async function save(): Promise<void> {
    if (!image || markup.shapes.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const jpeg = await flatten(image, markup.shapes);
      if (!jpeg || jpeg.size === 0) throw new Error(t`this device could not make the picture`);
      await attachMarkup({ entity, entity_id: entityId, source_sha: sourceSha, file: jpeg });
      onClose(true);
    } catch (e) {
      if (e instanceof BlobTooLargeError) {
        const maxMb = e.maxMb;
        setError(t`The marked-up photo is larger than ${maxMb} MB.`);
      } else {
        const message = e instanceof Error ? e.message : String(e);
        setError(t`The marked-up photo could not be saved: ${message}`);
      }
      setBusy(false);
    }
  }

  const toolLabels: Record<MarkupTool, string> = {
    arrow: t`Arrow`,
    ellipse: t`Circle`,
    rect: t`Rectangle`,
    pen: t`Pen`,
    text: t`Text`,
  };
  const colorLabels: Record<MarkupColor, string> = {
    red: t`Red`,
    yellow: t`Yellow`,
    white: t`White`,
    black: t`Black`,
  };
  const widthLabels: Record<MarkupWidth, string> = { thin: t`Thin`, thick: t`Thick` };

  const status =
    photo.state === "missing" || broken
      ? t`The photo is not on this device. Mark it up when the device is online.`
      : !image
        ? t`Opening the photo…`
        : null;

  return createPortal(
    <div
      ref={root}
      className="markup on-board"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-testid="photo-markup"
    >
      <div className="markup__bar">
        <h2 id={titleId} className="markup__title">
          <Trans>Mark up</Trans>
        </h2>
        <div className="markup__actions">
          <Button size="sm" disabled={busy} onClick={() => onClose(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !image || markup.shapes.length === 0}
            onClick={() => void save()}
          >
            {busy ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
          </Button>
        </div>
      </div>

      <div ref={stage} className="markup__stage">
        {status ? <p className="markup__status ui-muted">{status}</p> : null}
        <canvas
          ref={canvas}
          className="markup__canvas"
          data-testid="markup-canvas"
          aria-label={t`The photo. Draw with one finger; pinch with two to zoom and move.`}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onWheel={onWheel}
        />
      </div>

      <div className="markup__tools">
        <fieldset className="markup__group" aria-label={t`Tool`}>
          {(["arrow", "ellipse", "rect", "pen", "text"] as const).map((name) => (
            <button
              key={name}
              type="button"
              className="markup__tool"
              aria-pressed={tool === name}
              onClick={() => {
                setTool(name);
                setError(null);
              }}
            >
              {toolLabels[name]}
            </button>
          ))}
        </fieldset>
        <fieldset className="markup__group" aria-label={t`Color`}>
          {MARKUP_COLORS.map((name) => (
            <button
              key={name}
              type="button"
              className="markup__swatch"
              data-color={name}
              aria-pressed={color === name}
              aria-label={colorLabels[name]}
              title={colorLabels[name]}
              onClick={() => setColor(name)}
            />
          ))}
        </fieldset>
        <fieldset className="markup__group" aria-label={t`Width`}>
          {(["thin", "thick"] as const).map((name) => (
            <button
              key={name}
              type="button"
              className="markup__tool"
              aria-pressed={width === name}
              onClick={() => setWidth(name)}
            >
              {widthLabels[name]}
            </button>
          ))}
        </fieldset>
        <div className="markup__group">
          <button
            type="button"
            className="markup__tool"
            disabled={!canUndo(markup) || busy}
            onClick={() => setMarkup(undo)}
          >
            <Trans>Undo</Trans>
          </button>
          <button
            type="button"
            className="markup__tool"
            disabled={!canRedo(markup) || busy}
            onClick={() => setMarkup(redo)}
          >
            <Trans>Redo</Trans>
          </button>
        </div>
        {tool === "text" ? (
          <div className="markup__label">
            <label htmlFor={labelId} className="ui-visually-hidden">
              {t`Label text`}
            </label>
            <Input
              id={labelId}
              className="markup__label-input"
              placeholder={t`Label text, then tap the photo`}
              maxLength={MARKUP_TEXT_MAX}
              value={label}
              onChange={(e) => {
                setLabel(e.target.value);
                setError(null);
              }}
            />
          </div>
        ) : null}
        {error ? (
          <p className="ui-field__error markup__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
