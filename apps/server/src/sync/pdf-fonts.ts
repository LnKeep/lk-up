// The fonts of the server's PDFs beyond Helvetica (contracts §66.9, §135.4): DejaVu Sans and
// DejaVu Sans Bold (`dejavu-fonts-ttf`, Bitstream Vera licence) for a sheet whose text has
// characters Helvetica's WinAnsi set cannot draw (Łukasz, Олена, Ελληνικά); Source Sans 3 and
// Source Serif 4 (`apps/server/fonts/`, SIL OFL 1.1, Adobe — Latin, Greek and Cyrillic) when the
// organization's document theme names them. The files are imported `with { type: "file" }`, so
// `bun build --compile` embeds them in the binary (the import is then a `/$bunfs/...` path);
// fontkit (`@pdf-lib/fontkit`, what pdf-lib's `registerFontkit` expects) is loaded with them.
// Each pack is read once, on the first sheet that needs it — a server that only prints English
// and Spanish in Helvetica never loads any.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { DocTheme, DocThemeFont } from "@lkup/schema";
import regularPath from "dejavu-fonts-ttf/ttf/DejaVuSans.ttf" with { type: "file" };
import boldPath from "dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf" with { type: "file" };
import type { PDFDocument } from "pdf-lib";
import sansBoldPath from "../../fonts/SourceSans3-Bold.ttf" with { type: "file" };
import sansRegularPath from "../../fonts/SourceSans3-Regular.ttf" with { type: "file" };
import serifBoldPath from "../../fonts/SourceSerif4-Bold.ttf" with { type: "file" };
import serifRegularPath from "../../fonts/SourceSerif4-Regular.ttf" with { type: "file" };

type Fontkit = Parameters<PDFDocument["registerFontkit"]>[0];

export interface UnicodeFonts {
  fontkit: Fontkit;
  regular: Uint8Array;
  bold: Uint8Array;
}

/**
 * The bytes of one font file: the imported path under Bun (the source tree or the compiled
 * binary), else the file resolved from here — a package's by its specifier, the server's own by
 * its path (the unit tests run on Node through vite, where the import is a dev server URL, not a
 * path).
 */
function readFont(imported: string, fallback: () => string): Uint8Array {
  try {
    return new Uint8Array(readFileSync(imported));
  } catch {
    return new Uint8Array(readFileSync(fallback()));
  }
}

const own = (file: string) => () => fileURLToPath(new URL(`../../fonts/${file}`, import.meta.url));
const pkg = (specifier: string) => () => createRequire(import.meta.url).resolve(specifier);

let fontkitLoading: Promise<Fontkit> | null = null;

function fontkit(): Promise<Fontkit> {
  fontkitLoading ??= import("@pdf-lib/fontkit")
    .then((mod) => {
      const m = mod as unknown as { default?: Fontkit } & Fontkit;
      return m.default ?? m;
    })
    .catch((err: unknown) => {
      fontkitLoading = null;
      throw err;
    });
  return fontkitLoading;
}

const packs = new Map<string, Promise<UnicodeFonts>>();

function pack(
  name: string,
  regular: [string, () => string],
  bold: [string, () => string],
): Promise<UnicodeFonts> {
  let loading = packs.get(name);
  if (!loading) {
    loading = (async () => ({
      fontkit: await fontkit(),
      regular: readFont(regular[0], regular[1]),
      bold: readFont(bold[0], bold[1]),
    }))().catch((err: unknown) => {
      packs.delete(name);
      throw err;
    });
    packs.set(name, loading);
  }
  return loading;
}

/** DejaVu Sans, its bold, and fontkit — loaded once. */
export function unicodeFonts(): Promise<UnicodeFonts> {
  return pack(
    "dejavu",
    [regularPath, pkg("dejavu-fonts-ttf/ttf/DejaVuSans.ttf")],
    [boldPath, pkg("dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf")],
  );
}

/** The theme's own font pack (contracts §135.4), or undefined for Helvetica. */
export function themeFonts(font: DocThemeFont): Promise<UnicodeFonts> | undefined {
  switch (font) {
    case "source_sans":
      return pack(
        "source_sans",
        [sansRegularPath, own("SourceSans3-Regular.ttf")],
        [sansBoldPath, own("SourceSans3-Bold.ttf")],
      );
    case "source_serif":
      return pack(
        "source_serif",
        [serifRegularPath, own("SourceSerif4-Regular.ttf")],
        [serifBoldPath, own("SourceSerif4-Bold.ttf")],
      );
    default:
      return undefined;
  }
}

export interface Rendered {
  bytes: Uint8Array;
  /** Helvetica lost a character (`Sheet.needsUnicode`); never on an embedded font. */
  needsUnicode: boolean;
}

/**
 * A document in its theme's font: an embedded font once; Helvetica, then DejaVu Sans again when
 * Helvetica lost a character (contracts §66.9). `render(fonts)` draws the whole document with the
 * pack, or in Helvetica without one.
 */
export async function renderInTheme(
  theme: DocTheme,
  render: (fonts: UnicodeFonts | undefined) => Promise<Rendered>,
): Promise<Uint8Array> {
  const own = themeFonts(theme.font);
  if (own) return (await render(await own)).bytes;
  const standard = await render(undefined);
  if (!standard.needsUnicode) return standard.bytes;
  return (await render(await unicodeFonts())).bytes;
}
