// Contracts §108.7–108.8: the audit trail export and retention in electronic records mode. A
// work order's trail holds its ops and its children's — the refused edit without a reason, the
// reopen with its reason, the proof and the signature — and the audit events that name it
// (`esign_confirmed`), each op once whether it comes from the journal files or the log's tail;
// the period export holds what was made in it; CSV with the BOM and the header, PDF, the bounds,
// admins only, every export audited; retention keeps the journal and the log while the mode is on.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { unzlibSync } from "fflate";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import { AUDIT_PERIOD_MAX_MS, AUDIT_TRAIL_COLUMNS } from "./audit-trail.ts";
import { askProof, PASSWORD, plant, setMode, signAnswer } from "./esign-testkit.ts";
import { DAY_MS } from "./retention.ts";
import {
  createTestServer,
  FIRST_INVITE,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

/** The status change and its transition, as the device writes them (one push). */
async function move(
  client: TestClient,
  wo: string,
  from: string,
  to: string,
  reason?: string,
): Promise<{ rejected: string[] }> {
  const meta = reason ? { _reason: reason } : {};
  await client.node.localWrite({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { status: to, ...meta },
  });
  await client.node.localWrite({
    entity: "wo_status_transition",
    kind: "append",
    payload: {
      work_order_id: wo,
      from_status: from,
      to_status: to,
      reason: reason && (from === "done" || from === "closed") ? reason : null,
      ...meta,
    },
  });
  const out = await client.sync();
  return { rejected: (out.push?.rejected ?? []).map((r) => r.reason) };
}

/** CSV text → rows of cells (the export's quoting: RFC 4180). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      // CRLF: the \n ends the row
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  return rows;
}

/** The text drawn on every page: pdf-lib's hex `Tj` strings, Helvetica's WinAnsi bytes, in drawing order. */
async function pdfText(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes);
  const out: string[] = [];
  for (const page of doc.getPages()) {
    const fonts = page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
    const unicode = [...(fonts?.entries() ?? [])].some(([, ref]) =>
      doc.context.lookup(ref, PDFDict).has(PDFName.of("ToUnicode")),
    );
    expect(unicode, "the trail is plain English: Helvetica").toBe(false);
    const contents = page.node.Contents();
    const streams = (contents instanceof PDFArray ? contents.asArray() : [contents])
      .map((ref) => (ref instanceof PDFRef ? doc.context.lookup(ref) : ref))
      .filter((x): x is PDFRawStream => x instanceof PDFRawStream);
    for (const stream of streams) {
      const filter = stream.dict.get(PDFName.of("Filter"));
      const data =
        filter === PDFName.of("FlateDecode") ? unzlibSync(stream.contents) : stream.contents;
      const text = new TextDecoder("latin1").decode(data);
      for (const m of text.matchAll(/<([0-9A-Fa-f]*)> Tj/g)) {
        const hex = m[1] ?? "";
        let line = "";
        for (let i = 0; i < hex.length; i += 2)
          line += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
        out.push(line);
      }
    }
  }
  return out.join("\n");
}

async function scenario() {
  const p = await plant(servers);
  const { s, admin, tech, wo } = p;
  await setMode(s, admin, true);
  expect(await move(tech, wo, "open", "in_progress")).toEqual({ rejected: [] });
  const proof = await askProof(tech, { work_order_id: wo, item_id: "sig", password: PASSWORD });
  expect(proof.status).toBe(200);
  expect((await signAnswer(tech, wo, "sig", { proof_id: proof.body.proof_id })).accepted).toBe(
    true,
  );
  expect(await move(tech, wo, "in_progress", "done")).toEqual({ rejected: [] });
  await admin.sync();
  // an edit of the done work order without a reason (refused), then with one
  await admin.node.localWrite({
    entity: "work_order",
    entity_id: wo,
    kind: "update",
    payload: { title: "Press 4 guard (left)" },
  });
  const refused = await admin.sync();
  expect(refused.push?.rejected[0]?.reason).toMatch(/^reason_required: /);
  const reopened = await move(admin, wo, "done", "open", "Wrong machine");
  expect(reopened).toEqual({ rejected: [] });
  return { ...p, proofId: proof.body.proof_id as string };
}

describe("the audit trail export (contracts §108.7)", () => {
  it("a work order's trail: its ops and children's, the refused edit, the reason, the proof, the audit event; once each", async () => {
    const { s, admin, wo, proofId } = await scenario();
    // half of the ops in the journal files, the rest in the log's tail: each still once
    s.runtime.journal.exportNow();
    const res = await admin.fetch(`/api/admin/audit/work-orders/${wo}.csv`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const [header, ...rows] = parseCsv(new TextDecoder().decode(bytes));
    expect(header).toEqual([...AUDIT_TRAIL_COLUMNS]);
    const col = (name: (typeof AUDIT_TRAIL_COLUMNS)[number]) => AUDIT_TRAIL_COLUMNS.indexOf(name);
    const actions = rows.map((r) => r[col("action")]);
    expect(actions).toContain("work_order create");
    expect(actions).toContain("signature_proof append");
    expect(actions).toContain("checklist_result append");
    expect(actions).toContain("esign_confirmed");
    // each op once
    const ids = rows.filter((r) => r[col("source")] === "op").map((r) => r[col("seq")]);
    expect(new Set(ids).size).toBe(ids.length);
    // the refused edit, with the authority's words
    const refused = rows.find((r) => r[col("result")]?.startsWith("refused: reason_required"));
    expect(refused?.[col("action")]).toBe("work_order update");
    // the reopen: the update and the transition carry the reason
    const reasons = rows.filter((r) => r[col("reason")] === "Wrong machine");
    expect(reasons.map((r) => r[col("action")]).sort()).toEqual([
      "wo_status_transition append",
      "work_order update",
    ]);
    // the proof is the server's; the answer names it
    const proofRow = rows.find((r) => r[col("action")] === "signature_proof append");
    expect(proofRow?.[col("who")]).toBe("Server");
    const answer = rows.find((r) => r[col("action")] === "checklist_result append");
    expect(answer?.[col("who")]).toBe("Tom Tech");
    expect(answer?.[col("changes")]).toContain(proofId);
    expect(rows.every((r) => r[col("work_order")] !== "")).toBe(true);
    // in time order
    const times = rows.map((r) => Date.parse(r[col("time")] ?? ""));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    // the PDF of the same: its Changes in words (contracts §135.3), never raw JSON
    const pdf = await admin.fetch(`/api/admin/audit/work-orders/${wo}.pdf`);
    expect(pdf.status).toBe(200);
    const pdfBytes = new Uint8Array(await pdf.arrayBuffer());
    expect(new TextDecoder().decode(pdfBytes.slice(0, 5))).toBe("%PDF-");
    const text = await pdfText(pdfBytes);
    expect(text).toContain("Status: Open");
    expect(text).toContain("Status: In progress");
    expect(text).toContain("Status: Done");
    expect(text).not.toContain('{"');
    expect(text).not.toContain(wo);
    // both exports audited
    const audit = (await (await admin.fetch("/api/admin/audit")).json()) as {
      events: Array<{ what: string; detail: Record<string, unknown> | null }>;
    };
    const exports = audit.events.filter(
      (e) => e.what === "export" && e.detail?.dataset === "audit_trail_record",
    );
    expect(exports.map((e) => e.detail?.format).sort()).toEqual(["csv", "pdf"]);
    expect((await admin.fetch(`/api/admin/audit/work-orders/${admin.person_id}.csv`)).status).toBe(
      404,
    );
    expect((await admin.fetch(`/api/admin/audit/work-orders/${wo}.xls`)).status).toBe(404);
  });

  it("a period: what was made in it; the bounds; admins only", async () => {
    const { s, admin, tech, wo } = await scenario();
    // the devices' clocks run on (the server's test clock stands still): a day either side
    const now = s.clock.now();
    const res = await admin.fetch(
      `/api/admin/audit/export.csv?from=${now - DAY_MS}&to=${now + DAY_MS}`,
    );
    expect(res.status).toBe(200);
    const [, ...rows] = parseCsv(await res.text());
    const col = (name: (typeof AUDIT_TRAIL_COLUMNS)[number]) => AUDIT_TRAIL_COLUMNS.indexOf(name);
    const actions = rows.map((r) => r[col("action")]);
    expect(actions).toContain("org update"); // the mode switched on
    expect(actions).toContain("esign_confirmed");
    expect(rows.some((r) => r[col("record_id")] === wo)).toBe(true);
    // a period before anything happened is empty but well formed
    const empty = await admin.fetch(`/api/admin/audit/export.csv?from=0&to=1000`);
    expect(parseCsv(await empty.text())).toHaveLength(1);
    const pdf = await admin.fetch(`/api/admin/audit/export.pdf?from=${now - DAY_MS}&to=${now}`);
    expect(pdf.status).toBe(200);
    for (const q of [
      "",
      "?from=5&to=1",
      `?from=0&to=${AUDIT_PERIOD_MAX_MS + 1}`,
      "?from=abc&to=1",
    ]) {
      expect((await admin.fetch(`/api/admin/audit/export.csv${q}`)).status, q).toBe(400);
    }
    expect((await tech.fetch(`/api/admin/audit/export.csv?from=0&to=1`)).status).toBe(403);
    expect((await tech.fetch(`/api/admin/audit/work-orders/${wo}.csv`)).status).toBe(403);
  });
});

describe("the PDF's row cap (contracts §108.7, §114.6)", () => {
  it("5 000 rows make a PDF; 5 001 are 400 too_large (use the CSV), and the CSV of the same period carries every row", async () => {
    const s = await createTestServer();
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    // the pairing's own ops are an hour before the period under test: it holds audit events only
    s.clock.advance(60 * 60 * 1000);
    const t1 = s.clock.now();
    for (let i = 0; i < 5000; i++) {
      s.runtime.audit({ who: admin.person_id, what: "export", detail: { dataset: "load", n: i } });
    }
    // the clock moves on, so what the exports below write about themselves falls after the period
    s.clock.advance(10_000);
    const rowsIn = async (path: string) => parseCsv(await (await admin.fetch(path)).text());

    // exactly the cap: a PDF is made (the export itself is audited, 10 s after the period's end)
    const exact = `?from=${t1 - 1000}&to=${t1 + 1000}`;
    const ok = await admin.fetch(`/api/admin/audit/export.pdf${exact}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/pdf");
    expect(new TextDecoder().decode((await ok.arrayBuffer()).slice(0, 5))).toBe("%PDF-");

    // one more row in the period (that audited export): 5 001 — the PDF is refused, naming the cap
    const over = `?from=${t1 - 1000}&to=${t1 + 20_000}`;
    const refused = await admin.fetch(`/api/admin/audit/export.pdf${over}`);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "too_large", max: 5000, rows: 5001 });
    // a refusal is not an export: nothing audited, so the CSV of the same period still has 5 001
    const [header, ...rows] = await rowsIn(`/api/admin/audit/export.csv${over}`);
    expect(header).toEqual([...AUDIT_TRAIL_COLUMNS]);
    expect(rows).toHaveLength(5001);
    const col = AUDIT_TRAIL_COLUMNS.indexOf("action");
    expect(rows.every((r) => r[col] === "export")).toBe(true);
  });
});

describe("retention in electronic records mode (contracts §108.8)", () => {
  it("keeps every journal file and every op while the mode is on; prunes as before once it is off", async () => {
    const s = await createTestServer({ retentionDays: 1 });
    servers.push(s);
    const admin = await pairClient(s, FIRST_INVITE);
    await setMode(s, admin, true);
    expect(s.runtime.journal.exportNow()).toBeGreaterThan(0);
    s.clock.advance(3 * DAY_MS);
    expect((await admin.fetch("/api/session")).status).toBe(200);
    await setMode(s, admin, true); // a write of today
    s.runtime.journal.exportNow();
    const dir = join(s.dir, "backups", "journal", s.runtime.epoch);
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(2);
    const kept = s.runtime.retention.runNow();
    expect(kept).toMatchObject({
      journal_files_deleted: 0,
      ops_pruned: 0,
      kept: "electronic_records",
    });
    expect(readdirSync(dir).sort()).toEqual(files);
    await setMode(s, admin, false);
    s.runtime.journal.exportNow();
    const pruned = s.runtime.retention.runNow();
    expect(pruned.kept).toBeUndefined();
    expect(pruned.journal_files_deleted).toBe(1);
    expect(existsSync(join(dir, files[0] ?? ""))).toBe(false);
  });
});
