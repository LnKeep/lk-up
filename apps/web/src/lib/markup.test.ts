// lib/markup.ts (contracts §83): the tool model as data — undo / redo, the deterministic render
// list, the two-finger view maths — and how a record's photos group.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addShape,
  canRedo,
  canUndo,
  type DrawCommand,
  drawCommands,
  EMPTY_MARKUP,
  fitView,
  groupOrder,
  groupPhotos,
  isMeaningful,
  MARKUP_COLORS,
  MARKUP_INK,
  type MarkupContext,
  type MarkupState,
  type PhotoLink,
  pinchView,
  redo,
  renderList,
  rootOf,
  type Shape,
  strokePx,
  toPhoto,
  toScreen,
  undo,
  ZOOM_MAX,
  zoomAt,
} from "./markup.ts";

const SIZE = { width: 2000, height: 1500 };

const point = fc.record({
  x: fc.integer({ min: 0, max: SIZE.width }),
  y: fc.integer({ min: 0, max: SIZE.height }),
});
const color = fc.constantFrom(...MARKUP_COLORS);
const width = fc.constantFrom("thin" as const, "thick" as const);
const shape: fc.Arbitrary<Shape> = fc.oneof(
  fc.record({
    tool: fc.constantFrom("arrow" as const, "ellipse" as const, "rect" as const),
    color,
    width,
    from: point,
    to: point,
  }),
  fc.record({
    tool: fc.constant("pen" as const),
    color,
    width,
    points: fc.array(point, { minLength: 1, maxLength: 8 }),
  }),
  fc.record({
    tool: fc.constant("text" as const),
    color,
    width,
    at: point,
    text: fc.string({ minLength: 1, maxLength: 20 }),
  }),
);

type Action = { kind: "add"; shape: Shape } | { kind: "undo" } | { kind: "redo" };
const action: fc.Arbitrary<Action> = fc.oneof(
  shape.map((s) => ({ kind: "add" as const, shape: s })),
  fc.constant({ kind: "undo" as const }),
  fc.constant({ kind: "redo" as const }),
);

function apply(state: MarkupState, a: Action): MarkupState {
  return a.kind === "add"
    ? addShape(state, a.shape)
    : a.kind === "undo"
      ? undo(state)
      : redo(state);
}

describe("undo / redo (contracts §83.1)", () => {
  it("undo takes the last shape back, redo puts it back, a new shape drops what was undone", () => {
    const a: Shape = {
      tool: "arrow",
      color: "red",
      width: "thick",
      from: { x: 1, y: 1 },
      to: { x: 90, y: 90 },
    };
    const b: Shape = {
      tool: "rect",
      color: "yellow",
      width: "thin",
      from: { x: 5, y: 5 },
      to: { x: 60, y: 40 },
    };
    const c: Shape = {
      tool: "text",
      color: "white",
      width: "thin",
      at: { x: 10, y: 10 },
      text: "Leak",
    };
    let s = addShape(addShape(EMPTY_MARKUP, a), b);
    expect(canUndo(s)).toBe(true);
    expect(canRedo(s)).toBe(false);
    s = undo(s);
    expect(s.shapes).toEqual([a]);
    expect(canRedo(s)).toBe(true);
    s = redo(s);
    expect(s.shapes).toEqual([a, b]);
    s = addShape(undo(s), c);
    expect(s).toEqual({ shapes: [a, c], undone: [] });
    expect(undo(undo(undo(s)))).toEqual({ shapes: [], undone: [c, a] });
    expect(redo(EMPTY_MARKUP)).toBe(EMPTY_MARKUP);
    expect(undo(EMPTY_MARKUP)).toBe(EMPTY_MARKUP);
  });

  it("property: any run of add / undo / redo keeps shapes + undone a stack of the added shapes", () => {
    fc.assert(
      fc.property(fc.array(action, { maxLength: 40 }), (actions) => {
        let state = EMPTY_MARKUP;
        // the model: a timeline of shapes and a cursor into it
        let line: Shape[] = [];
        let cursor = 0;
        for (const a of actions) {
          state = apply(state, a);
          if (a.kind === "add") {
            line = [...line.slice(0, cursor), a.shape];
            cursor = line.length;
          } else if (a.kind === "undo") {
            cursor = Math.max(0, cursor - 1);
          } else {
            cursor = Math.min(line.length, cursor + 1);
          }
          expect(state.shapes).toEqual(line.slice(0, cursor));
          expect([...state.undone].reverse()).toEqual(line.slice(cursor));
        }
      }),
    );
  });

  it("property: undo then redo is the identity; redo then undo too when there is something to redo", () => {
    fc.assert(
      fc.property(fc.array(action, { maxLength: 30 }), (actions) => {
        const state = actions.reduce(apply, EMPTY_MARKUP);
        if (canUndo(state)) expect(redo(undo(state))).toEqual(state);
        if (canRedo(state)) expect(undo(redo(state))).toEqual(state);
      }),
    );
  });
});

describe("the render list", () => {
  it("draws each tool in paint order, in the photo's pixels, with the ink of its colour", () => {
    const shapes: Shape[] = [
      {
        tool: "arrow",
        color: "red",
        width: "thick",
        from: { x: 100, y: 100 },
        to: { x: 600, y: 100 },
      },
      {
        tool: "ellipse",
        color: "yellow",
        width: "thin",
        from: { x: 200, y: 300 },
        to: { x: 400, y: 500 },
      },
      { tool: "rect", color: "black", width: "thin", from: { x: 50, y: 60 }, to: { x: 10, y: 20 } },
      { tool: "pen", color: "white", width: "thin", points: [{ x: 7, y: 7 }] },
      {
        tool: "text",
        color: "yellow",
        width: "thick",
        at: { x: 900, y: 700 },
        text: "  Oil leak  ",
      },
    ];
    const list = renderList(shapes, SIZE);
    expect(list.map((c) => c.op)).toEqual(["line", "fill", "ellipse", "line", "dot", "text"]);
    const thick = strokePx("thick", SIZE);
    const thin = strokePx("thin", SIZE);
    expect(thick).toBe(24);
    expect(thin).toBe(10);
    const [shaft, head, ellipse, rect, dot, text] = list as [
      Extract<DrawCommand, { op: "line" }>,
      Extract<DrawCommand, { op: "fill" }>,
      Extract<DrawCommand, { op: "ellipse" }>,
      Extract<DrawCommand, { op: "line" }>,
      Extract<DrawCommand, { op: "dot" }>,
      Extract<DrawCommand, { op: "text" }>,
    ];
    expect(shaft).toMatchObject({ color: MARKUP_INK.red, lineWidth: thick, closed: false });
    // the shaft stops short of the tip; the head's first point is the tip
    expect(shaft.points[1]?.x).toBeLessThan(600);
    expect(head.points[0]).toEqual({ x: 600, y: 100 });
    expect(head.points).toHaveLength(3);
    expect(ellipse).toEqual({
      op: "ellipse",
      color: MARKUP_INK.yellow,
      lineWidth: thin,
      cx: 300,
      cy: 400,
      rx: 100,
      ry: 100,
    });
    // a rectangle drawn up-left is the same rectangle
    expect(rect.points).toEqual([
      { x: 10, y: 20 },
      { x: 50, y: 20 },
      { x: 50, y: 60 },
      { x: 10, y: 60 },
    ]);
    expect(rect.closed).toBe(true);
    expect(dot).toEqual({ op: "dot", color: MARKUP_INK.white, x: 7, y: 7, r: thin / 2 });
    // a label is trimmed and outlined in the contrasting ink
    expect(text).toMatchObject({
      text: "Oil leak",
      color: MARKUP_INK.yellow,
      outline: MARKUP_INK.black,
    });
  });

  it("property: the same shapes always give the same list, one shape's commands never depend on another", () => {
    fc.assert(
      fc.property(fc.array(shape, { maxLength: 12 }), (shapes) => {
        const list = renderList(shapes, SIZE);
        expect(renderList(structuredClone(shapes), SIZE)).toEqual(list);
        expect(list).toEqual(shapes.flatMap((s) => renderList([s], SIZE)));
        // every point stays a finite number of photo pixels
        for (const c of list) {
          const pts =
            "points" in c ? c.points : "x" in c ? [{ x: c.x, y: c.y }] : [{ x: c.cx, y: c.cy }];
          for (const p of pts) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
        }
      }),
    );
  });

  it("a tap with a shape tool draws nothing; an empty label neither; a pen tap is a dot", () => {
    const tap = { x: 300, y: 300 };
    expect(
      isMeaningful(
        { tool: "arrow", color: "red", width: "thin", from: tap, to: { x: 305, y: 303 } },
        SIZE,
      ),
    ).toBe(false);
    expect(
      isMeaningful(
        { tool: "rect", color: "red", width: "thin", from: tap, to: { x: 340, y: 300 } },
        SIZE,
      ),
    ).toBe(true);
    expect(
      isMeaningful({ tool: "text", color: "red", width: "thin", at: tap, text: "   " }, SIZE),
    ).toBe(false);
    expect(isMeaningful({ tool: "pen", color: "red", width: "thin", points: [tap] }, SIZE)).toBe(
      true,
    );
  });

  it("drawCommands replays the list on a context: stroke, fill, ellipse, dot, outlined text", () => {
    const calls: string[] = [];
    const ctx = new Proxy({} as Record<string, unknown>, {
      get:
        (_t, key: string) =>
        (...args: unknown[]) =>
          calls.push(`${key}(${args.length})`),
      set: (_t, key: string, value: unknown) => {
        calls.push(`${key}=${String(value)}`);
        return true;
      },
    }) as unknown as MarkupContext;
    drawCommands(
      ctx,
      renderList(
        [
          {
            tool: "arrow",
            color: "red",
            width: "thin",
            from: { x: 0, y: 0 },
            to: { x: 500, y: 0 },
          },
          { tool: "text", color: "black", width: "thin", at: { x: 5, y: 5 }, text: "A" },
        ],
        SIZE,
      ),
    );
    expect(calls.filter((c) => /^(stroke|fill|strokeText|fillText)\(/.test(c))).toEqual([
      "stroke(0)",
      "fill(0)",
      "strokeText(3)",
      "fillText(3)",
    ]);
    expect(calls).toContain(`strokeStyle=${MARKUP_INK.red}`);
    expect(calls).toContain(`strokeStyle=${MARKUP_INK.white}`); // the black label's outline
  });
});

describe("the view: fit, two-finger pan and zoom", () => {
  const box = { width: 400, height: 600 };

  it("fits the whole photo centred", () => {
    const v = fitView(SIZE, box);
    expect(v.scale).toBe(0.2);
    expect(toScreen(v, { x: 0, y: 0 })).toEqual({ x: 0, y: 150 });
    expect(toScreen(v, { x: SIZE.width, y: SIZE.height })).toEqual({ x: 400, y: 450 });
  });

  it("property: the photo point under the fingers' midpoint follows the midpoint; zoom stays within fit…8×fit", () => {
    const screen = fc.record({
      x: fc.double({ min: 0, max: 400, noNaN: true }),
      y: fc.double({ min: 0, max: 600, noNaN: true }),
    });
    fc.assert(
      fc.property(screen, screen, screen, screen, (a, b, c, d) => {
        fc.pre(Math.hypot(a.x - b.x, a.y - b.y) > 5 && Math.hypot(c.x - d.x, c.y - d.y) > 5);
        const fit = fitView(SIZE, box);
        const start = { ...fit, scale: fit.scale * 2 };
        const next = pinchView(start, [a, b], [c, d], fit.scale);
        expect(next.scale).toBeGreaterThanOrEqual(fit.scale - 1e-12);
        expect(next.scale).toBeLessThanOrEqual(fit.scale * ZOOM_MAX + 1e-12);
        const anchor = toPhoto(start, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
        const now = toScreen(next, anchor);
        expect(now.x).toBeCloseTo((c.x + d.x) / 2, 6);
        expect(now.y).toBeCloseTo((c.y + d.y) / 2, 6);
      }),
    );
  });

  it("fingers twice as far apart zoom twice; the wheel zooms about the pointer", () => {
    const fit = fitView(SIZE, box);
    const v = pinchView(
      fit,
      [
        { x: 100, y: 300 },
        { x: 200, y: 300 },
      ],
      [
        { x: 50, y: 300 },
        { x: 250, y: 300 },
      ],
      fit.scale,
    );
    expect(v.scale).toBeCloseTo(fit.scale * 2, 10);
    const at = { x: 120, y: 340 };
    const z = zoomAt(fit, at, 1.5, fit.scale);
    const p = toPhoto(fit, at);
    expect(toScreen(z, p).x).toBeCloseTo(at.x, 9);
    expect(zoomAt(fit, at, 0.5, fit.scale).scale).toBe(fit.scale); // never below the whole photo
  });
});

describe("photo groups (contracts §83.2)", () => {
  const sha = (c: string) => c.repeat(64);
  const link = (id: string, s: string, at: number, source: string | null = null): PhotoLink => ({
    id,
    sha: sha(s),
    at,
    source: source === null ? null : sha(source),
  });

  it("a marked-up copy groups with its original, newest copy first; others stand alone", () => {
    const a = link("1", "a", 10);
    const b = link("2", "b", 20);
    const a1 = link("3", "c", 30, "a");
    const a2 = link("4", "d", 40, "a");
    const groups = groupPhotos([a2, b, a1, a]);
    expect(groups).toEqual([
      { original: a, markups: [a2, a1] },
      { original: b, markups: [] },
    ]);
    expect(groupOrder(groups[0] as (typeof groups)[0]).map((l) => l.id)).toEqual(["4", "3", "1"]);
  });

  it("a copy of a copy goes back to the root; a copy without its original here stands alone", () => {
    const a = link("1", "a", 10);
    const a1 = link("2", "b", 20, "a");
    const a11 = link("3", "c", 30, "b");
    expect(rootOf(a11, [a, a1, a11])).toBe(sha("a"));
    expect(groupPhotos([a, a1, a11])).toEqual([{ original: a, markups: [a11, a1] }]);
    const orphan = link("9", "e", 50, "f");
    expect(groupPhotos([orphan])).toEqual([{ original: null, markups: [orphan] }]);
    // a cycle (two clients naming each other) ends instead of looping
    const x = link("5", "x", 1, "y");
    const y = link("6", "y", 2, "x");
    expect(groupPhotos([x, y]).flatMap(groupOrder)).toHaveLength(2);
  });

  it("property: every photo shows exactly once, in some group", () => {
    const shas = ["a", "b", "c", "d", "e"];
    const arb = fc.uniqueArray(
      fc.record({
        s: fc.constantFrom(...shas),
        at: fc.integer({ min: 0, max: 100 }),
        source: fc.option(fc.constantFrom(...shas), { nil: null }),
      }),
      { selector: (r) => r.s, maxLength: 5 },
    );
    fc.assert(
      fc.property(arb, (rows) => {
        const links = rows
          .filter((r) => r.source !== r.s)
          .map((r, i) => link(String(i), r.s, r.at, r.source));
        const shown = groupPhotos(links)
          .flatMap(groupOrder)
          .map((l) => l.id)
          .sort();
        expect(shown).toEqual(links.map((l) => l.id).sort());
      }),
    );
  });
});
