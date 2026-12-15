// Colors come from the tokens (`@lkup/ui` tokens.css), or the themes of Settings → Appearance
// leak. The literals left in stylesheets are the ones that must not follow a theme: white behind
// QR codes and signatures, paper, printouts. A new one fails here; add it below only if it truly
// must stay the same in every theme, and say why.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "../../../..");
const ROOTS = ["apps/web/src", "packages/ui/src"];
const LITERAL = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g;

const ALLOWED: Record<string, number> = {
  "apps/web/src/app.css": 3, // white behind the connect, Telegram and authenticator (§121) QR codes
  "apps/web/src/components/procedures.css": 2, // white paper of a signature and the signature pad
  "apps/web/src/components/list/list.css": 2, // printed lists
  "apps/web/src/components/photo-markup.css": 4, // markup ink: burnt into the saved photo (§83)
  "apps/web/src/pages/documents.css": 1, // white behind a PDF shown full screen
  "apps/web/src/pages/assets.css": 4, // camera black, QR white, the label sheet in black on white
  "apps/web/src/pages/parts.css": 1, // a printed rule
  "packages/ui/src/print.css": 3, // paper
};

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(path);
    return entry.name.endsWith(".css") && entry.name !== "tokens.css" ? [path] : [];
  });
}

describe("color literals outside tokens.css", () => {
  it("stay on the list of colors that must not follow a theme", () => {
    const found: Record<string, number> = {};
    for (const root of ROOTS) {
      for (const file of cssFiles(join(REPO, root))) {
        const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
        const count = text.match(LITERAL)?.length ?? 0;
        // The list is keyed by "/" paths; Windows reports "\".
        if (count > 0) found[relative(REPO, file).split(sep).join("/")] = count;
      }
    }
    expect(found).toEqual(ALLOWED);
  });
});
