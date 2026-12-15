// Contracts §130: a multipart upload on Bun, the shipped runtime. This file runs on Node like the rest
// of the gate, where a part's `File.type` is its `Content-Type` header; only a process under `bun` sees
// what production sees (`Response.formData()` ignores the header). The script does the work; this runs
// it and asserts the runtime's own answer, so a Bun that starts honouring the header is noticed.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SERVER_ROOT = resolve(__dirname, "..", "..");

interface Report {
  bun: string;
  photo: { name: string; runtimeType: string; photoType: string | null };
  file: { name: string; runtimeType: string; documentType: string };
}

describe("a multipart upload under Bun (contracts §130)", () => {
  it("reports no type for IMG_0001.HEIC and MANUAL.PDF, yet the server names them from their bytes and names", () => {
    const run = spawnSync("bun", ["scripts/multipart-under-bun.ts"], {
      cwd: SERVER_ROOT,
      encoding: "utf8",
      timeout: 60_000,
    });
    const output = `${run.stdout}\n${run.stderr}`;
    expect(output).toContain("OK: multipart under bun");
    expect(run.status).toBe(0);

    const line = run.stdout.split("\n").find((l) => l.startsWith("report: "));
    expect(line, output).toBeDefined();
    const report = JSON.parse((line ?? "").slice("report: ".length)) as Report;
    expect(report.photo.photoType).toBe("image/heic");
    expect(report.file.documentType).toBe("application/pdf");
    // The runtime fact of §130: Bun's formData() drops the part's Content-Type. If this fails, the
    // Bun on this machine (report.bun) honours the header: the sniffing is then redundant here, not wrong.
    expect(report.photo.runtimeType, `Bun ${report.bun} reported the photo's type`).toBe("");
    expect(report.file.runtimeType, `Bun ${report.bun} reported the document's type`).toBe("");
  }, 90_000);
});
