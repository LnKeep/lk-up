// The theme of the server's PDF documents (contracts §135.1, §135.4), pure and shared with the
// web app's settings page: a preset, a primary and a secondary colour, a font — and
// `resolveDocStyle`, the concrete knobs the layout reads (fills, the colour of coloured text, what
// reads on the band, tints for table headers and zebra rows). Colours are `#rrggbb`; contrast
// follows WCAG 2 relative luminance, so a theme never puts white text on a pale band or pale text
// on white paper. `org.settings.document_theme` holds the organization's choice; a preset gives
// the colours and the font it does not name (`docThemeOf`).

export const DOC_THEME_PRESETS = ["classic", "modern", "andon", "formal"] as const;
export type DocThemePreset = (typeof DOC_THEME_PRESETS)[number];

/**
 * Helvetica is pdf-lib's standard font (WinAnsi; DejaVu Sans steps in for the rest, §66.9);
 * Source Sans 3 and Source Serif 4 (SIL OFL 1.1, Adobe) ship with the server and cover Latin,
 * Greek and Cyrillic (§135.4).
 */
export const DOC_THEME_FONTS = ["helvetica", "source_sans", "source_serif"] as const;
export type DocThemeFont = (typeof DOC_THEME_FONTS)[number];

export interface DocTheme {
  preset: DocThemePreset;
  /** Fills and coloured text: `#rrggbb`. */
  primary: string;
  /** Labels, rules and the tints of table rows: `#rrggbb`. */
  secondary: string;
  font: DocThemeFont;
}

/** What `org.settings.document_theme` may hold: the preset, and only what differs from it. */
export interface DocThemeSetting {
  preset: DocThemePreset;
  primary?: string;
  secondary?: string;
  font?: DocThemeFont;
}

/**
 * Each preset's own colours and font (contracts §135.4): `classic` is §66's black on white in
 * Helvetica; `modern` the site's accent green and second ink; `andon` the same colours on a dark
 * band, as the andon boards; `formal` a navy and a warm grey in Source Serif, for the papers that
 * go to management.
 */
export const DOC_THEME_PRESET_DEFAULTS: Readonly<
  Record<DocThemePreset, Readonly<Omit<DocTheme, "preset">>>
> = {
  classic: { primary: "#000000", secondary: "#595959", font: "helvetica" },
  modern: { primary: "#15804d", secondary: "#45474d", font: "helvetica" },
  andon: { primary: "#15804d", secondary: "#45474d", font: "source_sans" },
  formal: { primary: "#1f3a5f", secondary: "#6b6460", font: "source_serif" },
};

/** The theme of an organization that chose none: `modern` as it comes. */
export const DOC_THEME_DEFAULT: Readonly<DocTheme> = {
  preset: "modern",
  ...DOC_THEME_PRESET_DEFAULTS.modern,
};

/** The paper and the ink every preset prints on. */
export const DOC_PAPER = "#ffffff";
export const DOC_INK = "#121317";

/** A colour as pdf-lib and CSS take it: each channel 0…1. */
export interface Rgb {
  r: number;
  g: number;
  b: number;
}

const HEX = /^#?([0-9a-f]{6})$/i;

/** `#rrggbb` (the `#` optional) → channels 0…1; null for anything else. */
export function parseHex(hex: string): Rgb | null {
  const m = HEX.exec(hex.trim());
  if (!m) return null;
  const n = Number.parseInt(m[1] ?? "0", 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

/** Whether `value` is a `#rrggbb` colour. */
export function isHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value.trim());
}

export function toHex(c: Rgb): string {
  const h = (v: number) =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

/** `a` moved towards `b` by `t` (0 = a, 1 = b). */
export function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.min(1, Math.max(0, t));
  return { r: a.r + (b.r - a.r) * k, g: a.g + (b.g - a.g) * k, b: a.b + (b.b - a.b) * k };
}

/** WCAG 2 relative luminance of an sRGB colour. */
export function luminance(c: Rgb): number {
  const lin = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/** WCAG 2 contrast ratio, 1…21. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const WHITE = parseHex(DOC_PAPER) as Rgb;
const INK = parseHex(DOC_INK) as Rgb;

/** White or the ink, whichever contrasts more with `background`. */
export function onColor(background: Rgb): Rgb {
  return contrastRatio(WHITE, background) >= contrastRatio(INK, background) ? WHITE : INK;
}

/** Coloured text on white needs at least this (WCAG AA for large text; the numbers are 20 pt +). */
export const DOC_ACCENT_MIN_CONTRAST = 3;

/**
 * The organization's theme from its settings (contracts §135.4): the preset's colours and font
 * where the setting names none; the default theme when there is no setting or it is not one.
 */
export function docThemeOf(settings: unknown): DocTheme {
  if (typeof settings !== "object" || settings === null) return { ...DOC_THEME_DEFAULT };
  const raw = (settings as { document_theme?: unknown }).document_theme;
  if (typeof raw !== "object" || raw === null) return { ...DOC_THEME_DEFAULT };
  const t = raw as Partial<DocThemeSetting>;
  const preset = (DOC_THEME_PRESETS as readonly string[]).includes(t.preset as string)
    ? (t.preset as DocThemePreset)
    : DOC_THEME_DEFAULT.preset;
  const base = DOC_THEME_PRESET_DEFAULTS[preset];
  return {
    preset,
    primary: isHexColor(t.primary) ? t.primary.trim().toLowerCase() : base.primary,
    secondary: isHexColor(t.secondary) ? t.secondary.trim().toLowerCase() : base.secondary,
    font: (DOC_THEME_FONTS as readonly string[]).includes(t.font as string)
      ? (t.font as DocThemeFont)
      : base.font,
  };
}

/** What the layout reads (contracts §135.1): the theme resolved to colours and switches. */
export interface DocStyle {
  preset: DocThemePreset;
  /** Fills: the strip of the next pages, the rule over the total, the header rule. */
  primary: Rgb;
  /** Coloured text on white: the primary when it reads there, else the ink. */
  accent: Rgb;
  /** Text on the primary. */
  onPrimary: Rgb;
  ink: Rgb;
  /** Labels and small print. */
  muted: Rgb;
  /** Hairlines. */
  rule: Rgb;
  /** The table header row's background; null = none. */
  headerFill: Rgb | null;
  /** Every other table row's background; null = none. */
  zebra: Rgb | null;
  /** A filled band across the top edge of the first page (and a strip on the next ones). */
  band: boolean;
  /** The band's fill and the text on it (the primary, or the ink in `andon`). */
  bandFill: Rgb;
  bandText: Rgb;
  /** A thin accent line under the band (`andon`). */
  bandAccent: boolean;
}

/**
 * The style of a theme. `classic` is the look of contracts §66: black on white, grey labels, no
 * fills — the ink saver. `modern` and `formal` tint and band in the theme's colours; `andon` puts
 * the band in the ink with an accent line under it, like the boards on the floor.
 */
export function resolveDocStyle(theme: DocTheme): DocStyle {
  if (theme.preset === "classic") {
    const grey = { r: 0.35, g: 0.35, b: 0.35 };
    const black = { r: 0, g: 0, b: 0 };
    return {
      preset: theme.preset,
      primary: black,
      accent: black,
      onPrimary: WHITE,
      ink: black,
      muted: grey,
      rule: { r: 0.6, g: 0.6, b: 0.6 },
      headerFill: null,
      zebra: null,
      band: false,
      bandFill: black,
      bandText: WHITE,
      bandAccent: false,
    };
  }
  const base = DOC_THEME_PRESET_DEFAULTS[theme.preset];
  const primary = parseHex(theme.primary) ?? (parseHex(base.primary) as Rgb);
  const secondary = parseHex(theme.secondary) ?? (parseHex(base.secondary) as Rgb);
  const andon = theme.preset === "andon";
  const bandFill = andon ? INK : primary;
  return {
    preset: theme.preset,
    primary,
    accent: contrastRatio(primary, WHITE) >= DOC_ACCENT_MIN_CONTRAST ? primary : INK,
    onPrimary: onColor(primary),
    ink: INK,
    // A label must still read on white: a pale secondary is darkened towards the ink.
    muted: contrastRatio(secondary, WHITE) >= 4.5 ? secondary : mix(secondary, INK, 0.6),
    rule: mix(secondary, WHITE, 0.65),
    headerFill: mix(andon ? primary : secondary, WHITE, andon ? 0.88 : 0.9),
    zebra: mix(secondary, WHITE, 0.95),
    band: true,
    bandFill,
    bandText: onColor(bandFill),
    bandAccent: andon,
  };
}

/**
 * The colours of a chart's series (contracts §135.7): the primary and the secondary, then lighter
 * and darker shades of both; `classic` greys that still print apart on a black-and-white printer.
 */
export function chartColors(style: DocStyle, count: number): Rgb[] {
  const grey = (v: number): Rgb => ({ r: v, g: v, b: v });
  const secondary = style.muted;
  const palette =
    style.preset === "classic"
      ? [grey(0.15), grey(0.55), grey(0.35), grey(0.75), grey(0.25), grey(0.65)]
      : [
          style.primary,
          secondary,
          mix(style.primary, WHITE, 0.5),
          mix(secondary, WHITE, 0.5),
          mix(style.primary, INK, 0.45),
          mix(secondary, WHITE, 0.75),
        ];
  return Array.from({ length: count }, (_, i) => palette[i % palette.length] as Rgb);
}
