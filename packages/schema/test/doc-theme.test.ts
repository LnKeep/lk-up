import { describe, expect, it } from "vitest";
import {
  contrastRatio,
  DOC_THEME_DEFAULT,
  DOC_THEME_PRESET_DEFAULTS,
  DOC_THEME_PRESETS,
  type DocTheme,
  docThemeOf,
  mix,
  onColor,
  parseHex,
  resolveDocStyle,
  toHex,
} from "../src/doc-theme.ts";
import { OrgSettingsSchema } from "../src/zod/core.ts";

const theme = (over: Partial<DocTheme>): DocTheme => ({ ...DOC_THEME_DEFAULT, ...over });

describe("the document theme (contracts §135.1)", () => {
  it("parses #rrggbb either way and refuses anything else", () => {
    expect(parseHex("#15804d")).toEqual({ r: 0x15 / 255, g: 0x80 / 255, b: 0x4d / 255 });
    expect(toHex(parseHex("15804D") as never)).toBe("#15804d");
    expect(parseHex("#fff")).toBeNull();
    expect(parseHex("green")).toBeNull();
    expect(parseHex("#15804d00")).toBeNull();
  });

  it("contrast follows WCAG: black on white is 21, a colour on itself 1; mix is linear", () => {
    const white = parseHex("#ffffff") as never;
    const black = parseHex("#000000") as never;
    expect(contrastRatio(white, black)).toBeCloseTo(21, 5);
    expect(contrastRatio(white, white)).toBeCloseTo(1, 5);
    expect(toHex(mix(black, white, 0.5))).toBe("#808080");
    expect(toHex(mix(black, white, 2))).toBe("#ffffff");
  });

  it("white text on a dark primary, ink on a pale one", () => {
    expect(toHex(onColor(parseHex("#15804d") as never))).toBe("#ffffff");
    expect(toHex(onColor(parseHex("#f5c518") as never))).toBe("#121317");
  });

  it("the default resolves to the modern style: band, tints, the primary as the accent", () => {
    const s = resolveDocStyle(DOC_THEME_DEFAULT);
    expect(s.band).toBe(true);
    expect(toHex(s.primary)).toBe("#15804d");
    expect(toHex(s.accent)).toBe("#15804d");
    expect(toHex(s.onPrimary)).toBe("#ffffff");
    expect(s.headerFill).not.toBeNull();
    expect(s.zebra).not.toBeNull();
    // The tints stay almost white: a printed page is paper, not a colour field.
    expect(contrastRatio(s.zebra as never, parseHex("#ffffff") as never)).toBeLessThan(1.15);
    expect(toHex(s.muted)).toBe("#45474d");
  });

  it("a primary too pale for text keeps the ink for titles but still fills the band", () => {
    const s = resolveDocStyle(theme({ primary: "#f5c518" }));
    expect(toHex(s.primary)).toBe("#f5c518");
    expect(toHex(s.accent)).toBe("#121317");
    expect(toHex(s.onPrimary)).toBe("#121317");
  });

  it("a pale secondary is darkened so labels still read on white", () => {
    const s = resolveDocStyle(theme({ secondary: "#cccccc" }));
    expect(contrastRatio(s.muted, parseHex("#ffffff") as never)).toBeGreaterThanOrEqual(4.5);
  });

  it("a bad colour falls back to the default's, never to no colour", () => {
    const s = resolveDocStyle(theme({ primary: "teal", secondary: "#zzzzzz" }));
    expect(toHex(s.primary)).toBe("#15804d");
    expect(toHex(s.muted)).toBe("#45474d");
  });

  it("classic is §66: black ink, grey labels, no band and no fills whatever the colours", () => {
    const s = resolveDocStyle(theme({ preset: "classic", primary: "#ff0000" }));
    expect(s.band).toBe(false);
    expect(s.headerFill).toBeNull();
    expect(s.zebra).toBeNull();
    expect(toHex(s.accent)).toBe("#000000");
    expect(toHex(s.ink)).toBe("#000000");
  });

  it("every preset resolves; andon bands in the ink with an accent line, formal is serif navy", () => {
    for (const preset of DOC_THEME_PRESETS) {
      const style = resolveDocStyle({ preset, ...DOC_THEME_PRESET_DEFAULTS[preset] });
      expect(style.preset).toBe(preset);
      expect(contrastRatio(style.bandText, style.bandFill)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(style.muted, parseHex("#ffffff") as never)).toBeGreaterThanOrEqual(4.5);
    }
    const andon = resolveDocStyle({ preset: "andon", ...DOC_THEME_PRESET_DEFAULTS.andon });
    expect(toHex(andon.bandFill)).toBe("#121317");
    expect(toHex(andon.bandText)).toBe("#ffffff");
    expect(andon.bandAccent).toBe(true);
    expect(toHex(andon.primary)).toBe("#15804d");
    const modern = resolveDocStyle(DOC_THEME_DEFAULT);
    expect(toHex(modern.bandFill)).toBe("#15804d");
    expect(modern.bandAccent).toBe(false);
    expect(DOC_THEME_PRESET_DEFAULTS.formal.font).toBe("source_serif");
    expect(DOC_THEME_PRESET_DEFAULTS.modern.font).toBe("helvetica");
  });

  it("docThemeOf: the setting's preset with the preset's colours and font where it names none", () => {
    expect(docThemeOf(null)).toEqual(DOC_THEME_DEFAULT);
    expect(docThemeOf({})).toEqual(DOC_THEME_DEFAULT);
    expect(docThemeOf({ document_theme: "andon" })).toEqual(DOC_THEME_DEFAULT);
    expect(docThemeOf({ document_theme: { preset: "formal" } })).toEqual({
      preset: "formal",
      primary: "#1f3a5f",
      secondary: "#6b6460",
      font: "source_serif",
    });
    expect(
      docThemeOf({ document_theme: { preset: "andon", primary: "#C23A3F", font: "helvetica" } }),
    ).toEqual({ preset: "andon", primary: "#c23a3f", secondary: "#45474d", font: "helvetica" });
    // a bad value falls back to the preset's own, an unknown preset to the default theme
    expect(
      docThemeOf({ document_theme: { preset: "modern", primary: "red", font: "comic" } }),
    ).toEqual(DOC_THEME_DEFAULT);
    expect(docThemeOf({ document_theme: { preset: "compact" } })).toEqual(DOC_THEME_DEFAULT);
  });

  it("org.settings.document_theme (contracts §135.4): the preset required, colours #rrggbb, the font named", () => {
    const ok = (settings: unknown) => OrgSettingsSchema.safeParse(settings).success;
    expect(ok({ document_theme: { preset: "andon" } })).toBe(true);
    expect(
      ok({ document_theme: { preset: "formal", primary: "#1f3a5f", font: "source_sans" } }),
    ).toBe(true);
    expect(ok({ document_theme: {} })).toBe(false);
    expect(ok({ document_theme: { preset: "compact" } })).toBe(false);
    expect(ok({ document_theme: { preset: "modern", primary: "#fff" } })).toBe(false);
    expect(ok({ document_theme: { preset: "modern", font: "inter" } })).toBe(false);
    expect(ok({ document_theme: { preset: "modern", extra: 1 } })).toBe(false);
  });
});
