// A plain-text PDF for the demo plant's manuals (contracts §33): US Letter pages, Helvetica 11 pt,
// one line of text per array entry. Enough for a real PDF viewer (the in-app viewer, a phone's
// WebView) to show; no fonts embedded, no compression, no dependency.

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN_LEFT = 72;
const MARGIN_TOP = 72;
const FONT_SIZE = 11;
const LEADING = 15;

/** Text in a PDF literal string: backslash, parentheses escaped; outside Latin-1 → `?`. */
function pdfString(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 63;
    if (ch === "\\" || ch === "(" || ch === ")") out += `\\${ch}`;
    else if (code === 0x2013 || code === 0x2014) out += "-";
    else if (code < 32 || code > 255) out += "?";
    else if (code > 126) out += `\\${code.toString(8).padStart(3, "0")}`;
    else out += ch;
  }
  return `(${out})`;
}

function pageContent(lines: readonly string[]): string {
  const ops = ["BT", `/F1 ${FONT_SIZE} Tf`, `${LEADING} TL`];
  ops.push(`${MARGIN_LEFT} ${PAGE_HEIGHT - MARGIN_TOP} Td`);
  lines.forEach((line, i) => {
    ops.push(i === 0 ? `${pdfString(line)} Tj` : `T* ${pdfString(line)} Tj`);
  });
  ops.push("ET");
  return ops.join("\n");
}

/**
 * The PDF bytes of `pages` (each an array of lines) with `title` in the document information.
 * Lines longer than the page are not wrapped: keep them under ~85 characters.
 */
export function textPdf(title: string, pages: readonly (readonly string[])[]): Uint8Array {
  const objects: string[] = [];
  const pageCount = Math.max(1, pages.length);
  // 1 catalog, 2 pages, 3 font, 4 info, then a page and its content stream per page.
  const pageIds = Array.from({ length: pageCount }, (_, i) => 5 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[4] = `<< /Title ${pdfString(title)} /Producer (LineKeeper Up demo) >>`;
  for (let i = 0; i < pageCount; i++) {
    const pageId = pageIds[i] as number;
    const stream = pageContent(pages[i] ?? []);
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] =
      `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`;
  }

  let body = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(body, "latin1");
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) {
    body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, "latin1"));
}
