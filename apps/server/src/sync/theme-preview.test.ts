// The sample page of Settings → Documents (contracts §135.5): a manager or an admin gets a PDF in
// the theme the query names, an operator is refused, a theme that is not one is a 400; the words
// of the sample come from the catalogs; an embedded font when the theme's font is not Helvetica.

import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

async function plant(): Promise<{ admin: TestClient; manager: TestClient; operator: TestClient }> {
  const s = await createTestServer();
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const mgr = await inviteFor(admin, "Mia Manager", "manager");
  const manager = await pairClient(s, mgr.code, "browser", "manager browser");
  const op = await inviteFor(admin, "Olga Operator", "operator");
  const operator = await pairClient(s, op.code, "phone", "operator phone");
  return { admin, manager, operator };
}

async function embeddedFont(bytes: Uint8Array): Promise<boolean> {
  const doc = await PDFDocument.load(bytes);
  const fonts = doc.getPage(0).node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
  return [...(fonts?.entries() ?? [])].some(([, ref]) =>
    doc.context.lookup(ref, PDFDict).has(PDFName.of("ToUnicode")),
  );
}

describe("the theme preview PDF (contracts §135.5)", () => {
  it("a manager gets the sample in the theme asked for; Helvetica for modern, an embedded font for formal", async () => {
    const p = await plant();
    const modern = await p.manager.fetch("/api/print/theme-preview.pdf?preset=modern&lang=en");
    expect(modern.status).toBe(200);
    expect(modern.headers.get("content-type")).toBe("application/pdf");
    const modernBytes = new Uint8Array(await modern.arrayBuffer());
    expect(new TextDecoder().decode(modernBytes.slice(0, 5))).toBe("%PDF-");
    expect((await PDFDocument.load(modernBytes)).getTitle()).toBe("Sample work order");
    expect(await embeddedFont(modernBytes)).toBe(false);

    const formal = await p.admin.fetch(
      "/api/print/theme-preview.pdf?preset=formal&primary=%231f3a5f&secondary=%236b6460&lang=es",
    );
    expect(formal.status).toBe(200);
    const formalBytes = new Uint8Array(await formal.arrayBuffer());
    expect((await PDFDocument.load(formalBytes)).getTitle()).toBe("Orden de trabajo de muestra");
    expect(await embeddedFont(formalBytes)).toBe(true);

    // the font alone can be changed too
    const sans = await p.admin.fetch(
      "/api/print/theme-preview.pdf?preset=classic&font=source_sans",
    );
    expect(sans.status).toBe(200);
    expect(await embeddedFont(new Uint8Array(await sans.arrayBuffer()))).toBe(true);
  });

  it("an operator is refused; a bad preset, colour or font is 400 invalid", async () => {
    const p = await plant();
    expect((await p.operator.fetch("/api/print/theme-preview.pdf?preset=modern")).status).toBe(403);
    for (const q of ["preset=compact", "preset=modern&primary=red", "preset=modern&font=inter"]) {
      const res = await p.manager.fetch(`/api/print/theme-preview.pdf?${q}`);
      expect(res.status, q).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid", detail: "theme" });
    }
    // no preset at all: the default theme
    expect((await p.manager.fetch("/api/print/theme-preview.pdf")).status).toBe(200);
  });
});
