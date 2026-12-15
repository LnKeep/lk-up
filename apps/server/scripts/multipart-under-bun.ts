// A multipart upload on the Bun runtime (contracts §130). The server test gate runs on Node, where
// `File.type` of a multipart part is the part's `Content-Type` header; production runs on Bun, whose
// `Response.formData()` ignores that header and guesses from the file name and a few signatures
// (`IMG_0001.HEIC` and `MANUAL.PDF` arrive as `""`). This script builds a multipart body with those two
// files, parses it back the way the routes do, prints what the runtime reports for each part and
// checks that `photoType` / `documentType` still name them from their bytes and names.
// `sync/multipart-under-bun.test.ts` runs it from vitest (`bun` must be on the PATH) and asserts the
// runtime's own answer, so a Bun that starts honouring the header is noticed.
//
//   bun apps/server/scripts/multipart-under-bun.ts
//
// Exit code is non-zero on any failure; the line `report: {...}` is the runtime's answer as JSON.

import assert from "node:assert/strict";
import { documentType, photoType } from "../src/sync/file-type.ts";

if (typeof Bun === "undefined") {
  console.error("multipart-under-bun.ts must run under bun");
  process.exit(2);
}

// A camera file: an ISO-BMFF `ftyp` box (major brand `heic`, compatible `mif1` `heic`) and filler.
const heic = new Uint8Array(256);
heic.set([0, 0, 0, 24, ...new TextEncoder().encode("ftypheic"), 0, 0, 0, 0]);
heic.set(new TextEncoder().encode("mif1heic"), 16);
const pdf = new TextEncoder().encode("%PDF-1.4\n% a wiring diagram\n%%EOF\n");

const form = new FormData();
form.append("photo", new File([heic], "IMG_0001.HEIC", { type: "image/heic" }));
form.append("file", new File([pdf], "MANUAL.PDF", { type: "application/pdf" }));

// The wire format, then the parse of the server: `new Response(bytes, { headers }).formData()`.
const wire = new Response(form);
const contentType = wire.headers.get("content-type") ?? "";
assert.ok(contentType.startsWith("multipart/form-data; boundary="), contentType);
const body = new Uint8Array(await wire.arrayBuffer());
const parsed = await new Response(body, { headers: { "content-type": contentType } }).formData();

const part = (key: string): File => {
  const value = parsed.get(key);
  assert.ok(value instanceof File, `the part "${key}" is not a file`);
  return value;
};
const photo = part("photo");
const file = part("file");
const photoBytes = new Uint8Array(await photo.arrayBuffer());
const fileBytes = new Uint8Array(await file.arrayBuffer());
assert.deepEqual(photoBytes, heic, "the photo's bytes changed on the way");
assert.deepEqual(fileBytes, pdf, "the document's bytes changed on the way");

const report = {
  bun: Bun.version,
  photo: { name: photo.name, runtimeType: photo.type, photoType: photoType(photoBytes) },
  file: {
    name: file.name,
    runtimeType: file.type,
    documentType: documentType(file.type, file.name, fileBytes),
  },
};
console.log(`report: ${JSON.stringify(report)}`);

assert.equal(report.photo.photoType, "image/heic", "IMG_0001.HEIC is not read as HEIC");
assert.equal(report.file.documentType, "application/pdf", "MANUAL.PDF is not read as a PDF");
console.log("OK: multipart under bun");
