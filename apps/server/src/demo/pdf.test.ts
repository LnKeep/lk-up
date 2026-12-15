import { describe, expect, it } from "vitest";
import { DEMO_MANUAL } from "./content.ts";
import { textPdf } from "./pdf.ts";

function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("latin1");
}

describe("textPdf (contracts §33)", () => {
  it("writes a PDF whose cross-reference table points at every object", () => {
    const pdf = latin1(textPdf(DEMO_MANUAL.title, DEMO_MANUAL.pages));
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
    const xrefAt = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
    expect(pdf.slice(xrefAt, xrefAt + 4)).toBe("xref");
    const count = Number(/xref\n0 (\d+)/.exec(pdf)?.[1]);
    const entries = pdf
      .slice(xrefAt)
      .split("\n")
      .slice(3, 2 + count);
    entries.forEach((entry, i) => {
      const offset = Number(entry.slice(0, 10));
      expect(pdf.slice(offset).startsWith(`${i + 1} 0 obj`)).toBe(true);
    });
    expect(pdf).toContain(`/Count ${DEMO_MANUAL.pages.length}`);
  });

  it("escapes parentheses and backslashes and keeps Latin-1", () => {
    const pdf = latin1(textPdf("T", [["a (b) c\\d", "zones 1–4, 5 °C"]]));
    expect(pdf).toContain("(a \\(b\\) c\\\\d) Tj");
    expect(pdf).toContain("(zones 1-4, 5 \\260C) Tj");
  });

  it("has stream lengths that match their streams", () => {
    const pdf = latin1(textPdf("T", [["one"], ["two", "three"]]));
    for (const m of pdf.matchAll(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)) {
      expect(Buffer.byteLength(m[2] ?? "", "latin1")).toBe(Number(m[1]));
    }
  });
});
