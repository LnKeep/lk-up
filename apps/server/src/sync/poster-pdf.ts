// The «Report a problem» poster (contracts §66.4; parity A6 "poster"): one page to hang by a line
// or in a hall — the logo and the organization's name, «Report a problem» in English and in
// Spanish, the site (and the location), a large QR code to the public `/report` page with the site
// and the location chosen (`<link>/report?s=<site>&l=<location>`), and the three steps in both
// languages side by side, so one poster serves the whole floor. A4 or Letter by the site's locale.
// A site or location name Helvetica cannot draw puts the whole poster in DejaVu Sans (§66.9). The
// organization's document theme (§135) gives the band and the title's colour.

import { DOC_THEME_DEFAULT, type DocTheme } from "@lkup/schema";
import { type Color, PDFDocument } from "pdf-lib";
import { type NotifyLocale, pdfWord } from "./notify-texts.ts";
import { renderInTheme, type UnicodeFonts } from "./pdf-fonts.ts";
import {
  drawQr,
  embedImage,
  fit,
  lineHeight,
  type Paper,
  type PdfImageBytes,
  Sheet,
} from "./pdf-layout.ts";

export interface PosterInput {
  orgName: string;
  siteName: string;
  /** The location's path ("Plant / Hall A"), or null for the whole site. */
  locationName: string | null;
  /** What the QR opens: `<link>/report?s=…&l=…`. */
  url: string;
  logo: PdfImageBytes | null;
  paper: Paper;
  now: number;
  /** The organization's document theme (contracts §135.1); the default when absent. */
  theme?: DocTheme;
}

const LANGS: readonly NotifyLocale[] = ["en", "es"];

/** Lines centred on the page at the cursor. */
function centred(sheet: Sheet, text: string, size: number, bold = false, color?: Color): void {
  for (const line of sheet.wrap(text, size, sheet.width, bold)) {
    const x = sheet.left + (sheet.width - sheet.measure(line, size, bold)) / 2;
    sheet.draw(line, x, sheet.y - size, { size, bold, color });
    sheet.y -= lineHeight(size);
  }
}

export async function posterPdf(input: PosterInput): Promise<Uint8Array> {
  return renderInTheme(input.theme ?? DOC_THEME_DEFAULT, (fonts) => renderPoster(input, fonts));
}

async function renderPoster(
  input: PosterInput,
  fonts: UnicodeFonts | undefined,
): Promise<{ bytes: Uint8Array; needsUnicode: boolean }> {
  const doc = await PDFDocument.create();
  const title = LANGS.map((l) => pdfWord(l, "poster_title")).join(" / ");
  doc.setTitle(`${title} — ${input.siteName}`);
  doc.setAuthor(input.orgName);
  doc.setCreator("LineKeeper Up");
  doc.setProducer("LineKeeper Up");
  doc.setCreationDate(new Date(input.now));
  doc.setModificationDate(new Date(input.now));
  const sheet = await Sheet.create(doc, input.paper, fonts, false, input.theme);

  // The organization: the band names it (contracts §135.2), the logo centred under it; in
  // `classic` the logo centred and the name under it.
  sheet.band(input.orgName, "");
  if (input.logo) {
    const image = await embedImage(doc, input.logo.bytes, input.logo.mime);
    if (image) {
      const [w, h] = fit(image, 200, 60);
      sheet.image(image, sheet.left + (sheet.width - w) / 2, sheet.y - h, w, h);
      sheet.y -= h + 8;
    }
  }
  if (!sheet.style.band) centred(sheet, input.orgName, 14, true);
  sheet.space(18);
  centred(sheet, pdfWord("en", "poster_title"), 38, true, sheet.accent);
  centred(sheet, pdfWord("es", "poster_title"), 26, true, sheet.muted);
  sheet.space(10);
  const place = input.locationName ? `${input.siteName} — ${input.locationName}` : input.siteName;
  centred(sheet, place, 16, true);
  sheet.space(14);

  // The QR: as large as leaves room for the steps under it.
  const stepsRoom = 150;
  const qr = Math.max(140, Math.min(sheet.width * 0.62, 320, sheet.y - sheet.bottom - stepsRoom));
  drawQr(sheet.page, input.url, sheet.left + (sheet.width - qr) / 2, sheet.y - qr, qr);
  sheet.y -= qr + 14;

  // The steps, English on the left and Spanish on the right.
  const colW = (sheet.width - 24) / 2;
  const top = sheet.y;
  let lowest = top;
  LANGS.forEach((lang, c) => {
    const x = sheet.left + c * (colW + 24);
    sheet.y = top;
    const steps = (["poster_step_scan", "poster_step_say", "poster_step_send"] as const).map(
      (name, i) => `${i + 1}. ${pdfWord(lang, name)}`,
    );
    for (const step of steps) {
      for (const line of sheet.wrap(step, 13, colW)) {
        sheet.draw(line, x, sheet.y - 13, { size: 13, color: c === 1 ? sheet.muted : undefined });
        sheet.y -= lineHeight(13);
      }
      sheet.y -= 4;
    }
    lowest = Math.min(lowest, sheet.y);
  });
  sheet.y = lowest - 8;
  for (const lang of LANGS)
    centred(sheet, pdfWord(lang, "poster_or_open", { url: input.url }), 9, false, sheet.muted);
  return { bytes: await doc.save(), needsUnicode: sheet.needsUnicode };
}
