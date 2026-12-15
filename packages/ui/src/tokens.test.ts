// Every appearance (tokens.css: light wall, dark, auto, high contrast, each with and without the
// color-blind lamps, and the board inside each) keeps its text readable: the WCAG contrast of each
// text token over each surface is computed from the file itself, so a new value that drops below
// the bar fails here instead of on a plant floor.

import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom gives import.meta.url a non-file scheme; the directory is still known.
const CSS = readFileSync(resolvePath(import.meta.dirname, "tokens.css"), "utf8");

type Tokens = Record<string, string>;

/** Declarations of every rule whose selector list is exactly `selector` (inside @media or not). */
function block(selector: string): Tokens {
  const out: Tokens = {};
  const body = CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  let found = false;
  for (let m = rule.exec(body); m; m = rule.exec(body)) {
    const head = (m[1] ?? "")
      .trim()
      .replace(/^@media[^{]*$/, "")
      .trim();
    if (head !== selector) continue;
    found = true;
    for (const decl of (m[2] ?? "").split(";")) {
      const at = decl.indexOf(":");
      if (at < 0) continue;
      const name = decl.slice(0, at).trim();
      if (name.startsWith("--")) out[name] = decl.slice(at + 1).trim();
    }
  }
  if (!found) throw new Error(`no rule for ${selector}`);
  return out;
}

function resolve(tokens: Tokens, name: string, depth = 0): string {
  const value = tokens[name];
  if (value === undefined) throw new Error(`${name} is not defined`);
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  if (ref?.[1] && depth < 8) return resolve(tokens, ref[1], depth + 1);
  return value;
}

function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = Number.parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

const ROOT = block(":root");
const CVD = block(':root[data-lamps="cvd"]');
const DARK = block(':root[data-theme="dark"]');
const AUTO = block(':root[data-theme="auto"]');
const HC = block(':root[data-theme="contrast"]');
const HC_CVD = block(':root[data-theme="contrast"][data-lamps="cvd"]');
const HC_BOARD = block(':root[data-theme="contrast"] .on-board');
const BOARD = block(".on-board");

interface Case {
  name: string;
  wall: Tokens;
  board: Tokens;
  /** The bar for ink and lamp text on the wall. */
  bar: number;
}

function cases(): Case[] {
  const out: Case[] = [];
  for (const cvd of [false, true]) {
    const lamps = cvd ? CVD : {};
    const tag = cvd ? " + color-blind lamps" : "";
    const light = { ...ROOT, ...lamps };
    const dark = { ...ROOT, ...lamps, ...DARK };
    const hc = { ...ROOT, ...lamps, ...HC, ...(cvd ? HC_CVD : {}) };
    out.push({ name: `light${tag}`, wall: light, board: { ...light, ...BOARD }, bar: 4.5 });
    out.push({ name: `dark${tag}`, wall: dark, board: { ...dark, ...BOARD }, bar: 4.5 });
    out.push({
      name: `high contrast${tag}`,
      wall: hc,
      board: { ...hc, ...BOARD, ...HC_BOARD },
      bar: 7,
    });
  }
  return out;
}

const TEXT = ["--ink", "--ink-2", "--muted", "--run-text", "--stop-text", "--warn-text"];
const SURFACES = ["--bg", "--bg-2", "--bg-3"];

describe("tokens.css appearances", () => {
  it("auto uses exactly the dark values", () => {
    expect(AUTO).toEqual(DARK);
  });

  it("themes only move surfaces, ink, hairlines and lamp text — never the lamps", () => {
    for (const theme of [DARK, HC, HC_CVD]) {
      for (const name of Object.keys(theme)) {
        expect(name).not.toMatch(/^--(run|stop|warn)(-lit|-edge|-ink)?$/);
      }
    }
  });

  for (const c of cases()) {
    it(`${c.name}: text on the wall holds ${c.bar}:1`, () => {
      for (const text of TEXT) {
        for (const surface of SURFACES) {
          const ratio = contrast(resolve(c.wall, text), resolve(c.wall, surface));
          expect(ratio, `${text} on ${surface} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
            c.bar,
          );
        }
      }
    });

    it(`${c.name}: text on the board holds 4.5:1`, () => {
      for (const text of TEXT) {
        for (const surface of SURFACES) {
          const ratio = contrast(resolve(c.board, text), resolve(c.board, surface));
          expect(ratio, `${text} on ${surface} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it(`${c.name}: the words on lamp-colored buttons hold 4.5:1`, () => {
      for (const lamp of ["run", "stop", "warn"]) {
        for (const face of [`--${lamp}`, `--${lamp}-lit`]) {
          const ratio = contrast(resolve(c.wall, `--${lamp}-ink`), resolve(c.wall, face));
          expect(ratio, `--${lamp}-ink on ${face} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(
            4.5,
          );
        }
      }
    });
  }
});
