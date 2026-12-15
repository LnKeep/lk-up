// Photo markup (contracts §83): the tool model of the editor as plain data, with no canvas in
// sight — shapes in the photo's own pixels, undo / redo, the deterministic list of drawing
// commands a canvas replays, the two-finger pan / zoom maths, and how a record's photos group
// (a marked-up copy first, then its original). `components/PhotoMarkup.tsx` draws; this decides.

/**
 * The four marker colours. Content, not UI: they are burnt into the saved JPEG and stay the same
 * in every theme (the swatches in `photo-markup.css` repeat them, listed in
 * `color-literals.test.ts` as «markup ink»).
 */
export const MARKUP_INK = {
  red: "#e5262a",
  yellow: "#ffd60a",
  white: "#ffffff",
  black: "#111111",
} as const;
export type MarkupColor = keyof typeof MARKUP_INK;
export const MARKUP_COLORS = Object.keys(MARKUP_INK) as MarkupColor[];

/** The outline that keeps a label readable on any photo: dark under light ink, light under dark. */
const OUTLINE: Record<MarkupColor, MarkupColor> = {
  red: "white",
  yellow: "black",
  white: "black",
  black: "white",
};

export const MARKUP_WIDTHS = ["thin", "thick"] as const;
export type MarkupWidth = (typeof MARKUP_WIDTHS)[number];

export const MARKUP_TOOLS = ["arrow", "ellipse", "rect", "pen", "text"] as const;
export type MarkupTool = (typeof MARKUP_TOOLS)[number];

/** A point in the photo's own pixels (0..width, 0..height), so the drawing survives any zoom. */
export interface Point {
  x: number;
  y: number;
}

interface ShapeBase {
  color: MarkupColor;
  width: MarkupWidth;
}

export type Shape =
  | (ShapeBase & { tool: "arrow" | "ellipse" | "rect"; from: Point; to: Point })
  | (ShapeBase & { tool: "pen"; points: readonly Point[] })
  | (ShapeBase & { tool: "text"; at: Point; text: string });

export interface Size {
  width: number;
  height: number;
}

/** Longest label a text shape keeps. */
export const MARKUP_TEXT_MAX = 80;

// ----- undo / redo -----

/** What is drawn (oldest first) and what Undo took back (the next Redo last). */
export interface MarkupState {
  readonly shapes: readonly Shape[];
  readonly undone: readonly Shape[];
}

export const EMPTY_MARKUP: MarkupState = { shapes: [], undone: [] };

/** A new shape; anything undone before it is gone for good (as in every editor). */
export function addShape(state: MarkupState, shape: Shape): MarkupState {
  return { shapes: [...state.shapes, shape], undone: [] };
}

export function canUndo(state: MarkupState): boolean {
  return state.shapes.length > 0;
}

export function canRedo(state: MarkupState): boolean {
  return state.undone.length > 0;
}

export function undo(state: MarkupState): MarkupState {
  const last = state.shapes.at(-1);
  if (!last) return state;
  return { shapes: state.shapes.slice(0, -1), undone: [...state.undone, last] };
}

export function redo(state: MarkupState): MarkupState {
  const next = state.undone.at(-1);
  if (!next) return state;
  return { shapes: [...state.shapes, next], undone: state.undone.slice(0, -1) };
}

// ----- sizes -----

/** Stroke width in photo pixels: thin and thick follow the photo's long side, never a hairline. */
export function strokePx(width: MarkupWidth, size: Size): number {
  const long = Math.max(size.width, size.height);
  return width === "thin"
    ? Math.max(2, Math.round(long * 0.005))
    : Math.max(4, Math.round(long * 0.012));
}

/** Font size of a label in photo pixels. */
export function fontPx(width: MarkupWidth, size: Size): number {
  const long = Math.max(size.width, size.height);
  return width === "thin"
    ? Math.max(14, Math.round(long * 0.035))
    : Math.max(20, Math.round(long * 0.055));
}

/**
 * Whether a finished shape is worth keeping: a tap with the arrow, circle or rectangle (less than
 * 1 % of the long side) draws nothing; an empty label neither. A pen tap is a dot and stays.
 */
export function isMeaningful(shape: Shape, size: Size): boolean {
  switch (shape.tool) {
    case "pen":
      return shape.points.length > 0;
    case "text":
      return shape.text.trim() !== "";
    default: {
      const long = Math.max(size.width, size.height);
      return Math.hypot(shape.to.x - shape.from.x, shape.to.y - shape.from.y) >= long * 0.01;
    }
  }
}

// ----- the render list -----

/** One drawing command; `color` is a hex from `MARKUP_INK`, every length in photo pixels. */
export type DrawCommand =
  | { op: "line"; color: string; lineWidth: number; points: Point[]; closed: boolean }
  | { op: "fill"; color: string; points: Point[] }
  | {
      op: "ellipse";
      color: string;
      lineWidth: number;
      cx: number;
      cy: number;
      rx: number;
      ry: number;
    }
  | { op: "dot"; color: string; x: number; y: number; r: number }
  | {
      op: "text";
      color: string;
      outline: string;
      outlineWidth: number;
      font: number;
      x: number;
      y: number;
      text: string;
    };

const round = (n: number) => Math.round(n * 100) / 100;
const pt = (p: Point): Point => ({ x: round(p.x), y: round(p.y) });

/** The head of an arrow at `to`: a filled triangle, three stroke widths long and more. */
function arrowHead(from: Point, to: Point, lineWidth: number): Point[] {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const length = Math.min(
    Math.max(lineWidth * 4, 12),
    Math.hypot(to.x - from.x, to.y - from.y) * 0.6,
  );
  const spread = Math.PI / 7;
  return [
    pt(to),
    pt({
      x: to.x - length * Math.cos(angle - spread),
      y: to.y - length * Math.sin(angle - spread),
    }),
    pt({
      x: to.x - length * Math.cos(angle + spread),
      y: to.y - length * Math.sin(angle + spread),
    }),
  ];
}

/** What one shape draws, in order. */
function commandsOf(shape: Shape, size: Size): DrawCommand[] {
  const color = MARKUP_INK[shape.color];
  const lineWidth = strokePx(shape.width, size);
  switch (shape.tool) {
    case "arrow": {
      const head = arrowHead(shape.from, shape.to, lineWidth);
      // the shaft stops inside the head, so a thick line never pokes through its tip
      const angle = Math.atan2(shape.to.y - shape.from.y, shape.to.x - shape.from.x);
      const back = Math.min(
        lineWidth * 1.5,
        Math.hypot(shape.to.x - shape.from.x, shape.to.y - shape.from.y) / 2,
      );
      const end = {
        x: shape.to.x - back * Math.cos(angle),
        y: shape.to.y - back * Math.sin(angle),
      };
      return [
        { op: "line", color, lineWidth, points: [pt(shape.from), pt(end)], closed: false },
        { op: "fill", color, points: head },
      ];
    }
    case "rect": {
      const x0 = Math.min(shape.from.x, shape.to.x);
      const x1 = Math.max(shape.from.x, shape.to.x);
      const y0 = Math.min(shape.from.y, shape.to.y);
      const y1 = Math.max(shape.from.y, shape.to.y);
      return [
        {
          op: "line",
          color,
          lineWidth,
          points: [
            pt({ x: x0, y: y0 }),
            pt({ x: x1, y: y0 }),
            pt({ x: x1, y: y1 }),
            pt({ x: x0, y: y1 }),
          ],
          closed: true,
        },
      ];
    }
    case "ellipse":
      return [
        {
          op: "ellipse",
          color,
          lineWidth,
          cx: round((shape.from.x + shape.to.x) / 2),
          cy: round((shape.from.y + shape.to.y) / 2),
          rx: round(Math.abs(shape.to.x - shape.from.x) / 2),
          ry: round(Math.abs(shape.to.y - shape.from.y) / 2),
        },
      ];
    case "pen": {
      const [first] = shape.points;
      if (!first) return [];
      if (shape.points.length === 1) {
        return [
          { op: "dot", color, x: round(first.x), y: round(first.y), r: round(lineWidth / 2) },
        ];
      }
      return [{ op: "line", color, lineWidth, points: shape.points.map(pt), closed: false }];
    }
    case "text": {
      const text = shape.text.trim().slice(0, MARKUP_TEXT_MAX);
      if (text === "") return [];
      const font = fontPx(shape.width, size);
      return [
        {
          op: "text",
          color,
          outline: MARKUP_INK[OUTLINE[shape.color]],
          outlineWidth: Math.max(2, Math.round(font / 7)),
          font,
          x: round(shape.at.x),
          y: round(shape.at.y),
          text,
        },
      ];
    }
  }
}

/**
 * The drawing of `shapes` on a photo of `size`, as commands in paint order (oldest shape first).
 * Pure and deterministic: the same shapes give the same list, which the screen and the saved
 * JPEG both replay (`drawCommands`).
 */
export function renderList(shapes: readonly Shape[], size: Size): DrawCommand[] {
  return shapes.flatMap((shape) => commandsOf(shape, size));
}

/** The 2D context calls `drawCommands` needs (a real canvas, an OffscreenCanvas, a test double). */
export type MarkupContext = Pick<
  CanvasRenderingContext2D,
  | "save"
  | "restore"
  | "beginPath"
  | "closePath"
  | "moveTo"
  | "lineTo"
  | "ellipse"
  | "arc"
  | "stroke"
  | "fill"
  | "fillText"
  | "strokeText"
  | "strokeStyle"
  | "fillStyle"
  | "lineWidth"
  | "lineCap"
  | "lineJoin"
  | "font"
  | "textBaseline"
>;

/** Replays a render list on a context already transformed to photo pixels. */
export function drawCommands(ctx: MarkupContext, commands: readonly DrawCommand[]): void {
  for (const c of commands) {
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    switch (c.op) {
      case "line": {
        const [first, ...rest] = c.points;
        if (!first) break;
        ctx.strokeStyle = c.color;
        ctx.lineWidth = c.lineWidth;
        ctx.beginPath();
        ctx.moveTo(first.x, first.y);
        for (const p of rest) ctx.lineTo(p.x, p.y);
        if (c.closed) ctx.closePath();
        ctx.stroke();
        break;
      }
      case "fill": {
        const [first, ...rest] = c.points;
        if (!first) break;
        ctx.fillStyle = c.color;
        ctx.beginPath();
        ctx.moveTo(first.x, first.y);
        for (const p of rest) ctx.lineTo(p.x, p.y);
        ctx.closePath();
        ctx.fill();
        break;
      }
      case "ellipse":
        ctx.strokeStyle = c.color;
        ctx.lineWidth = c.lineWidth;
        ctx.beginPath();
        ctx.ellipse(c.cx, c.cy, Math.max(c.rx, 0.5), Math.max(c.ry, 0.5), 0, 0, Math.PI * 2);
        ctx.stroke();
        break;
      case "dot":
        ctx.fillStyle = c.color;
        ctx.beginPath();
        ctx.arc(c.x, c.y, c.r, 0, Math.PI * 2);
        ctx.fill();
        break;
      case "text":
        ctx.font = `700 ${c.font}px system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif`;
        ctx.textBaseline = "middle";
        ctx.strokeStyle = c.outline;
        ctx.lineWidth = c.outlineWidth;
        ctx.strokeText(c.text, c.x, c.y);
        ctx.fillStyle = c.color;
        ctx.fillText(c.text, c.x, c.y);
        break;
    }
    ctx.restore();
  }
}

// ----- the view: fit, pan and zoom -----

/**
 * How the photo sits on the screen: a screen point `s` shows photo point `(s - offset) / scale`.
 * `fit` is the scale that shows the whole photo; pinch zoom goes from it up to eight times it.
 */
export interface View {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export const ZOOM_MAX = 8;

/** The whole photo centred in a box of `box` CSS pixels. */
export function fitView(photo: Size, box: Size): View {
  const scale = Math.min(box.width / photo.width, box.height / photo.height);
  return {
    scale,
    offsetX: (box.width - photo.width * scale) / 2,
    offsetY: (box.height - photo.height * scale) / 2,
  };
}

export function toPhoto(view: View, screen: Point): Point {
  return { x: (screen.x - view.offsetX) / view.scale, y: (screen.y - view.offsetY) / view.scale };
}

export function toScreen(view: View, photo: Point): Point {
  return { x: photo.x * view.scale + view.offsetX, y: photo.y * view.scale + view.offsetY };
}

/** A photo point clamped onto the photo, so a stroke that leaves the edge stays on it. */
export function clampToPhoto(p: Point, size: Size): Point {
  return {
    x: Math.min(Math.max(p.x, 0), size.width),
    y: Math.min(Math.max(p.y, 0), size.height),
  };
}

/**
 * Two fingers moved from `start` to `now` (screen points): the view that keeps the photo point
 * under the first midpoint under the new midpoint, zoomed by the change of the fingers' distance
 * (between `fit` and `ZOOM_MAX × fit`).
 */
export function pinchView(
  startView: View,
  start: readonly [Point, Point],
  now: readonly [Point, Point],
  fit: number,
): View {
  const dist = (a: Point, b: Point) => Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  const mid = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const scale = Math.min(
    Math.max(startView.scale * (dist(now[0], now[1]) / dist(start[0], start[1])), fit),
    fit * ZOOM_MAX,
  );
  const anchor = toPhoto(startView, mid(start[0], start[1]));
  const m = mid(now[0], now[1]);
  return { scale, offsetX: m.x - anchor.x * scale, offsetY: m.y - anchor.y * scale };
}

/** Zoom by `factor` about a screen point (the mouse wheel on the web), within the same bounds. */
export function zoomAt(view: View, at: Point, factor: number, fit: number): View {
  const scale = Math.min(Math.max(view.scale * factor, fit), fit * ZOOM_MAX);
  const anchor = toPhoto(view, at);
  return { scale, offsetX: at.x - anchor.x * scale, offsetY: at.y - anchor.y * scale };
}

// ----- how a record's photos group -----

/** One photo link as the gallery needs it. */
export interface PhotoLink {
  id: string;
  sha: string;
  at: number;
  /** The photo it was drawn on (contracts §83), else null. */
  source: string | null;
}

export interface PhotoGroup {
  /** The original as attached here; null when only marked-up copies of it are here. */
  original: PhotoLink | null;
  /** Marked-up copies of it, newest first. */
  markups: PhotoLink[];
}

/**
 * The root a link was drawn on: its `source`, followed while that is itself a marked-up copy
 * here (a client that named a copy as the source); null for an original.
 */
export function rootOf(link: PhotoLink, links: readonly PhotoLink[]): string | null {
  if (link.source === null) return null;
  const bySha = new Map(links.map((l) => [l.sha, l]));
  let root = link.source;
  const seen = new Set([link.sha]);
  for (;;) {
    const next = bySha.get(root);
    if (!next || next.source === null || seen.has(next.sha)) return root;
    seen.add(next.sha);
    root = next.source;
  }
}

/**
 * The photos of one record grouped for the gallery (contracts §83.2): each original with its
 * marked-up copies (newest first), in the order the originals were attached; a copy whose
 * original is not here makes a group of its own. The same bytes attached twice show once.
 */
export function groupPhotos(links: readonly PhotoLink[]): PhotoGroup[] {
  const sorted = [...links].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const groups = new Map<string, PhotoGroup & { at: number }>();
  for (const link of sorted) {
    const root = rootOf(link, sorted);
    const key = root ?? link.sha;
    let group = groups.get(key);
    if (!group) {
      group = { original: null, markups: [], at: link.at };
      groups.set(key, group);
    }
    if (root === null) {
      group.original ??= link;
    } else if (!group.markups.some((m) => m.sha === link.sha)) {
      group.markups.unshift(link);
    }
  }
  return [...groups.values()].map(({ original, markups }) => ({ original, markups }));
}

/** The order a group shows its pictures in: the newest marked-up copy first, the original last. */
export function groupOrder(group: PhotoGroup): PhotoLink[] {
  return group.original ? [...group.markups, group.original] : [...group.markups];
}
