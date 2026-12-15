// The sample page of Settings → Documents (contracts §135.5): one page that shows a theme on
// what every PDF is made of — the band and the logo, a number in the accent colour, a title, the
// facts grid, a heading, a table with its tinted header and zebra rows, a total, the footer. No
// plant data: the words are the sheet's own (contracts §66.2) and a few sample lines
// (`pdf:sample_*`), so a manager can look before an admin saves.

import { DOC_THEME_DEFAULT, type DocTheme } from "@lkup/schema";
import { PDFDocument } from "pdf-lib";
import type { PdfText } from "./notify-texts.gen.ts";
import { type NotifyLocale, pdfWord } from "./notify-texts.ts";
import { renderInTheme, type UnicodeFonts } from "./pdf-fonts.ts";
import { type Paper, type PdfImageBytes, Sheet } from "./pdf-layout.ts";
import { facts, table, totalLine } from "./wo-pdf.ts";

export interface ThemePreviewInput {
  theme: DocTheme;
  lang: NotifyLocale;
  orgName: string;
  logo: PdfImageBytes | null;
  paper: Paper;
  now: number;
  /** «Printed <date> by <name>». */
  printedAt: string;
  printedBy: string;
}

export async function themePreviewPdf(input: ThemePreviewInput): Promise<Uint8Array> {
  return renderInTheme(input.theme ?? DOC_THEME_DEFAULT, (fonts) => render(input, fonts));
}

async function render(
  input: ThemePreviewInput,
  fonts: UnicodeFonts | undefined,
): Promise<{ bytes: Uint8Array; needsUnicode: boolean }> {
  const { lang } = input;
  const w = (name: PdfText, values?: Record<string, string | null>) => pdfWord(lang, name, values);
  const doc = await PDFDocument.create();
  doc.setTitle(w("sample_title"));
  doc.setAuthor(input.orgName);
  doc.setCreator("LineKeeper Up");
  doc.setProducer("LineKeeper Up");
  doc.setLanguage(lang);
  doc.setCreationDate(new Date(input.now));
  doc.setModificationDate(new Date(input.now));
  const sheet = await Sheet.create(doc, input.paper, fonts, false, input.theme);
  const number = "WO-128";

  await sheet.header({ logo: input.logo, orgName: input.orgName, kind: w("work_order") });
  sheet.titleLine(number, w("work_order"));
  sheet.paragraph(w("sample_task"), { size: 14, bold: true });
  sheet.space(8);
  facts(sheet, [
    [w("label_status"), w("status_in_progress")],
    [w("label_priority"), w("priority_high")],
    [w("label_type"), w("type_preventive")],
    [w("label_site"), input.orgName],
    [w("label_assignee"), input.printedBy],
    [w("label_due"), input.printedAt],
  ]);

  sheet.heading(w("section_description"));
  sheet.paragraph(w("sample_note"));

  sheet.heading(w("section_checklist"));
  table(
    sheet,
    [
      { title: w("col_item"), width: 0.7 },
      { title: w("col_by"), width: 0.3 },
    ],
    [
      [`1. ${w("sample_belt")}`, w("answer_pass")],
      [`2. ${w("sample_tension")}`, w("answer_pass")],
    ],
  );

  sheet.heading(w("section_cost"));
  table(
    sheet,
    [
      { title: w("col_part"), width: 0.55 },
      { title: w("col_quantity"), width: 0.15, right: true },
      { title: w("col_unit_price"), width: 0.15, right: true },
      { title: w("col_cost"), width: 0.15, right: true },
    ],
    [
      [w("sample_part"), "1", "24.00", "24.00"],
      [w("col_time"), "1:30", "40.00", "60.00"],
    ],
  );
  sheet.space(4);
  totalLine(sheet, w("total_parts"), "24.00");
  totalLine(sheet, w("total_labour"), "60.00");
  totalLine(sheet, w("total"), "84.00", true);

  sheet.footerLines(w("printed", { date: input.printedAt, name: input.printedBy }), (page, pages) =>
    w("page_footer", { number, page: String(page), pages: String(pages) }),
  );
  return { bytes: await doc.save(), needsUnicode: sheet.needsUnicode };
}
