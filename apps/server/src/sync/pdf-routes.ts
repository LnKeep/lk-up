// The PDF routes (contracts §66; plan 6.1 П1), with the session header like the exports (§30):
// - `GET /api/work-orders/:id/pdf?lang=en|es` — the work order sheet (`wo-pdf.ts`) for a
//   technician or up who reads the work order (an operator 403 for now; a work order the person
//   does not read, or none, 404);
// - `POST /api/work-orders/pdf.zip?lang=` `{ ids: [...] }` — up to 100 sheets in one zip, each
//   `<number>.pdf`; ids the person does not read are skipped and listed in `skipped.txt`;
// - `GET /api/report/poster.pdf?site=<id>&location=<id>` — the «Report a problem» poster
//   (`poster-pdf.ts`) for a manager or up of that site; 409 `reports_disabled` while the public
//   page is off;
// - `GET /api/assets/:id/case.pdf?from=<ms>&to=<ms>&lang=` — the machine Case PDF (`case-pdf.ts`,
//   contracts §155) for a technician or up, or a viewer, at the machine's site: the stops, costs,
//   causes and repeats of a period (≤ 732 days); the money only where the person sees costs.
// - `POST /api/print/table.pdf?lang=` and `POST /api/print/table.xlsx` — a list as the client
//   shows it, as a table PDF (`table-pdf.ts`) or an Excel sheet (`xlsx.ts`) (contracts §70.2–70.3):
//   any role with a session, since the body carries only what the person's screen already shows
//   and nothing is read from the plant's data; `400 too_large` beyond 5 000 rows × 16 columns.
//   Exception (contracts §156.3): the per-person Reports lists (`PEOPLE_REPORT_LISTS`) are
//   `403 module_off` while the People reports module is off, whoever asks.
// The language is `?lang=` (`es…` → Spanish, anything else English), else the person's own. Every
// file is audited as an export (`work_order_pdf`, `work_order_pdf_zip`, `report_poster`) and sent
// `no-store` with its name in `Content-Disposition`.

import { readFileSync } from "node:fs";
import {
  type Actor,
  CASE_PERIOD_MAX_DAYS,
  DOC_THEME_DEFAULT,
  DocThemeSettingSchema,
  docThemeOf,
  downtimeHourCostOf,
  isUlid,
  logoShaOf,
  PEOPLE_REPORT_LISTS,
  parseWoPdfOptions,
  peopleReportsOn,
  readsLikeTechnician,
  reportsEnabled,
  roleAt,
  roleAtLeast,
  seesCosts,
  siteRoleGroups,
} from "@lkup/schema";
import { hasLiveLabour } from "@lkup/schema/report-data";
import type { EditableState } from "@lkup/sync";
import { strToU8, zipSync } from "fflate";
import { type Context, Hono } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { getBlobRow } from "./blobs.ts";
import { casePdf, caseSawOf, caseSheetOf } from "./case-pdf.ts";
import { dateInZone, ExportView, locationPath, zoneOf } from "./export.ts";
import { readinessCountsOf } from "./lk-devices.ts";
import { type NotifyLocale, notifyLocale, pdfWord } from "./notify-texts.ts";
import { paperFor } from "./pdf-layout.ts";
import { purchaseOrderCsv, purchaseOrderPdf, readablePo } from "./po-export.ts";
import { posterPdf } from "./poster-pdf.ts";
import { requireSession, restrictedBlobShas, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { sessionActor } from "./session-actor.ts";
import {
  parseTableRequest,
  TABLE_BODY_MAX_BYTES,
  type TableRequest,
  tablePdf,
} from "./table-pdf.ts";
import { themePreviewPdf } from "./theme-preview.ts";
import {
  Formats,
  type PdfEnv,
  type PdfImageBytes,
  type PhotoBudget,
  readableWorkOrder,
  workOrderPdf,
  ZIP_PHOTO_BUDGET,
} from "./wo-pdf.ts";
import { XLSX_TYPE, xlsxBytes } from "./xlsx.ts";

/** Contracts §66.3: at most this many work orders in one zip. */
export const PDF_ZIP_MAX = 100;

export interface PdfRouteOptions {
  /** Oldest client accepted (contracts §7); default `MIN_CLIENT_VERSION`. */
  minClientVersion?: string;
  clientIp?: ClientIp;
}

const atLeast = roleAtLeast;

/** A file name without the characters file systems refuse. */
export function safeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\p{Cc}+/gu, "")
    .trim();
  return cleaned === "" ? "work-order" : cleaned.slice(0, 120);
}

function liveOrg(runtime: SyncRuntime): EditableState | null {
  let org: EditableState | null = null;
  for (const state of runtime.authority.store.editable.values()) {
    if (state.entity !== "org" || state.fields.deleted_at) continue;
    if (!org || state.entity_id < org.entity_id) org = state;
  }
  return org;
}

/**
 * A stored blob's bytes and type, or null when the server does not hold the bytes or they are
 * larger than `limit` (not read at all then).
 */
function blobBytes(runtime: SyncRuntime, sha: string, limit = Infinity): PdfImageBytes | null {
  const row = getBlobRow(runtime.db, sha);
  if (!row || row.size > limit || !runtime.blobs.has(sha)) return null;
  try {
    return { bytes: new Uint8Array(readFileSync(runtime.blobs.finalPath(sha))), mime: row.mime };
  } catch {
    return null;
  }
}

export function registerPdfRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: PdfRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const gate = clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION);
  for (const path of [
    "/api/work-orders/*",
    "/api/purchase-orders/*",
    "/api/report/poster.pdf",
    "/api/assets/:id/case.pdf",
    "/api/print/*",
  ]) {
    r.use(path, async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    });
    r.use(path, gate);
    r.use(path, requireSession(runtime));
  }
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;

  /** The session's role, sites and role per site, live; null without a role. */
  const actorOf = (c: Context<SyncEnv>) => sessionActor(c.get("session"));
  /**
   * Contracts §68.2: the sheet is a read — a technician-or-better or a viewer at the work order's
   * site (an operator never, as before); `somewhere` is the gate before any lookup.
   */
  const sheetReader = (actor: Actor | null): actor is Actor =>
    actor !== null && siteRoleGroups(actor).some((g) => readsLikeTechnician(g.role));
  const mayPrint = (actor: Actor, wo: EditableState): boolean =>
    readsLikeTechnician(roleAt(actor, wo.fields.site_id));

  const viewFor = (c: Context<SyncEnv>): ExportView => {
    const actor = runtime.authority.getActor(c.get("session").person_id);
    return new ExportView(actor ? runtime.authority.projectionFor(actor) : []);
  };

  const langOf = (c: Context<SyncEnv>, view: ExportView): NotifyLocale => {
    const asked = c.req.query("lang");
    if (asked !== undefined && asked !== "") return notifyLocale(asked);
    const me = view.get("person", c.get("session").person_id);
    return notifyLocale(typeof me?.fields.locale === "string" ? me.fields.locale : null);
  };

  /** The org's link address (contracts §32), else the address this request came to. */
  const linkBaseOf = (c: Context): string => {
    const configured = runtime.linkUrl();
    if (configured) return configured.replace(/\/+$/, "");
    return new URL(c.req.url).origin;
  };

  const envFor = (c: Context<SyncEnv>, view: ExportView): PdfEnv => {
    const org = liveOrg(runtime);
    const logoSha = logoShaOf(org?.fields.settings);
    const currency = org?.fields.currency;
    // Contracts §66.8: a file of a restricted document is never embedded, as `/blobs` never
    // serves it (the PDF reads the blob store directly).
    let restricted: Set<string> | null = null;
    const blob = (sha: string, limit?: number): PdfImageBytes | null => {
      restricted ??= restrictedBlobShas(runtime.authority.store);
      return restricted.has(sha) ? null : blobBytes(runtime, sha, limit);
    };
    return {
      view,
      lang: langOf(c, view),
      now: runtime.now(),
      printedBy: view.field("person", c.get("session").person_id, "name"),
      linkBase: linkBaseOf(c),
      orgName: typeof org?.fields.name === "string" ? org.fields.name : "",
      orgCurrency: typeof currency === "string" && currency.length === 3 ? currency : null,
      logo: logoSha ? blob(logoSha) : null,
      theme: docThemeOf(org?.fields.settings),
      blob,
    };
  };

  const send = (
    c: Context<SyncEnv>,
    body: Uint8Array,
    type: string,
    name: string,
    detail: Record<string, unknown>,
  ): Response => {
    const s = c.get("session");
    runtime.audit({ who: s.person_id, what: "export", node: s.node_id, ip: ipOf(c), detail });
    return new Response(body as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: {
        "Content-Type": type,
        "Content-Disposition": `attachment; filename="${name}"`,
        "Cache-Control": "no-store",
      },
    });
  };

  // Contracts §103.9: a purchase order as a PDF and as the CSV of its lines, for whoever reads it
  // (a viewer or a technician and up at its site; the projection holds nothing else).
  r.get("/api/purchase-orders/:id/pdf", async (c) => {
    const actor = actorOf(c);
    if (!sheetReader(actor)) return c.json({ error: "forbidden" }, 403);
    const id = c.req.param("id");
    const view = viewFor(c);
    const po = isUlid(id) ? readablePo(view, id) : null;
    if (!po) return c.json({ error: "not_found" }, 404);
    if (!mayPrint(actor, po)) return c.json({ error: "forbidden" }, 403);
    const pdf = await purchaseOrderPdf(envFor(c, view), id);
    if (!pdf) return c.json({ error: "not_found" }, 404);
    const number = typeof po.fields.number === "string" ? po.fields.number : id;
    return send(c, pdf, "application/pdf", `${safeFileName(number)}.pdf`, {
      dataset: "purchase_order_pdf",
      format: "pdf",
      id,
    });
  });
  r.get("/api/purchase-orders/:id/csv", (c) => {
    const actor = actorOf(c);
    if (!sheetReader(actor)) return c.json({ error: "forbidden" }, 403);
    const id = c.req.param("id");
    const view = viewFor(c);
    const po = isUlid(id) ? readablePo(view, id) : null;
    if (!po) return c.json({ error: "not_found" }, 404);
    if (!mayPrint(actor, po)) return c.json({ error: "forbidden" }, 403);
    const csv = purchaseOrderCsv(view, id);
    if (csv === null) return c.json({ error: "not_found" }, 404);
    const number = typeof po.fields.number === "string" ? po.fields.number : id;
    return send(c, strToU8(csv), "text/csv; charset=utf-8", `${safeFileName(number)}.csv`, {
      dataset: "purchase_order_csv",
      format: "csv",
      id,
    });
  });

  // Contracts §66.2: one work order's sheet.
  r.get("/api/work-orders/:id/pdf", async (c) => {
    const actor = actorOf(c);
    if (!sheetReader(actor)) return c.json({ error: "forbidden" }, 403);
    const id = c.req.param("id");
    const view = viewFor(c);
    const wo = isUlid(id) ? readableWorkOrder(view, id) : null;
    if (!wo) return c.json({ error: "not_found" }, 404);
    if (!mayPrint(actor, wo)) return c.json({ error: "forbidden" }, 403);
    // Contracts §135.6: what the sheet includes, from the query.
    const pdf = await workOrderPdf(
      { ...envFor(c, view), options: parseWoPdfOptions(c.req.query()) },
      id,
    );
    if (!pdf) return c.json({ error: "not_found" }, 404);
    const number = typeof wo.fields.number === "string" ? wo.fields.number : id;
    return send(c, pdf, "application/pdf", `${safeFileName(number)}.pdf`, {
      dataset: "work_order_pdf",
      format: "pdf",
      rows: 1,
      work_order_id: id,
    });
  });

  // Contracts §66.3: up to 100 sheets in one zip; the ones not read are listed in skipped.txt.
  r.post("/api/work-orders/pdf.zip", async (c) => {
    const actor = actorOf(c);
    if (!sheetReader(actor)) return c.json({ error: "forbidden" }, 403);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid" }, 400);
    }
    const raw = (body as { ids?: unknown } | null)?.ids;
    if (!Array.isArray(raw) || raw.length === 0 || !raw.every((x) => typeof x === "string")) {
      return c.json({ error: "invalid" }, 400);
    }
    const ids = [...new Set(raw as string[])];
    if (ids.length > PDF_ZIP_MAX) {
      return c.json({ error: "too_many", max: PDF_ZIP_MAX }, 400);
    }
    const view = viewFor(c);
    const env = { ...envFor(c, view), options: parseWoPdfOptions(c.req.query()) };
    const files: Record<string, Uint8Array> = {};
    const skipped: string[] = [];
    // Contracts §66.8: the photos of all the sheets share one budget, spent in order.
    const photos: PhotoBudget = { left: ZIP_PHOTO_BUDGET };
    for (const id of ids) {
      const read = isUlid(id) ? readableWorkOrder(view, id) : null;
      // Contracts §68.2: a work order of a site where the person is an operator is skipped.
      const wo = read && mayPrint(actor, read) ? read : null;
      const pdf = wo ? await workOrderPdf(env, id, photos) : null;
      if (!wo || !pdf) {
        skipped.push(id);
        continue;
      }
      const number = typeof wo.fields.number === "string" ? wo.fields.number : id;
      let name = `${safeFileName(number)}.pdf`;
      if (files[name]) name = `${safeFileName(number)}-${id}.pdf`;
      files[name] = pdf;
    }
    if (skipped.length > 0) {
      const text = [pdfWord(env.lang, "zip_skipped"), "", ...skipped, ""].join("\r\n");
      files["skipped.txt"] = strToU8(text);
    }
    // The sheets are compressed already: stored, not deflated again.
    const zip = zipSync(files, { level: 0 });
    const zone = zoneOf(view, actor.site_ids[0]);
    return send(c, zip, "application/zip", `lkup-work-orders-${dateInZone(env.now, zone)}.zip`, {
      dataset: "work_order_pdf_zip",
      format: "zip",
      rows: ids.length - skipped.length,
      skipped: skipped.length,
    });
  });

  // Contracts §66.4: the «Report a problem» poster of a site (and a location).
  r.get("/api/report/poster.pdf", async (c) => {
    const actor = actorOf(c);
    if (!actor || !atLeast(actor.role, "manager")) return c.json({ error: "forbidden" }, 403);
    const siteId = c.req.query("site") ?? "";
    if (!actor.site_ids.includes(siteId))
      return c.json({ error: "forbidden", detail: "site" }, 403);
    // Contracts §68.2: the manager of that site (an admin is admin at every site of theirs).
    if (!atLeast(roleAt(actor, siteId), "manager")) return c.json({ error: "forbidden" }, 403);
    const view = viewFor(c);
    const site = view.get("site", siteId);
    if (site?.cls !== "editable" || site.fields.deleted_at) {
      return c.json({ error: "not_found" }, 404);
    }
    const locationId = c.req.query("location") ?? "";
    let location: EditableState | null = null;
    if (locationId !== "") {
      const loc = view.get("location", locationId);
      if (loc?.cls !== "editable" || loc.fields.deleted_at || loc.fields.site_id !== siteId) {
        return c.json({ error: "invalid", detail: "location" }, 400);
      }
      location = loc;
    }
    const org = liveOrg(runtime);
    if (!org || !reportsEnabled(org.fields.settings)) {
      return c.json({ error: "reports_disabled" }, 409);
    }
    const env = envFor(c, view);
    const query = new URLSearchParams({ s: siteId });
    if (location) query.set("l", location.entity_id);
    const url = `${env.linkBase}/report?${query.toString()}`;
    const siteName = typeof site.fields.name === "string" ? site.fields.name : "";
    const pdf = await posterPdf({
      orgName: env.orgName,
      siteName,
      locationName: location ? locationPath(view, location.entity_id) : null,
      url,
      logo: env.logo,
      paper: paperFor(typeof site.fields.locale === "string" ? site.fields.locale : null),
      now: env.now,
      theme: env.theme,
    });
    const zone = zoneOf(view, siteId);
    return send(c, pdf, "application/pdf", `lkup-report-poster-${dateInZone(env.now, zone)}.pdf`, {
      dataset: "report_poster",
      format: "pdf",
      rows: 1,
      site_id: siteId,
      location_id: location?.entity_id ?? null,
    });
  });

  // Contracts §155.1: the machine Case PDF for a period.
  r.get("/api/assets/:id/case.pdf", async (c) => {
    const actor = actorOf(c);
    if (!sheetReader(actor)) return c.json({ error: "forbidden" }, 403);
    const id = c.req.param("id");
    const view = viewFor(c);
    const asset = isUlid(id) ? view.get("asset", id) : undefined;
    if (asset?.cls !== "editable" || asset.fields.deleted_at != null) {
      return c.json({ error: "not_found" }, 404);
    }
    const siteId = typeof asset.fields.site_id === "string" ? asset.fields.site_id : "";
    if (!readsLikeTechnician(roleAt(actor, siteId))) return c.json({ error: "forbidden" }, 403);
    const time = (raw: string | undefined): number | null =>
      raw !== undefined && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
    const from = time(c.req.query("from"));
    const to = time(c.req.query("to"));
    if (
      from === null ||
      to === null ||
      to <= from ||
      to - from > CASE_PERIOD_MAX_DAYS * 86_400_000
    ) {
      return c.json({ error: "invalid", detail: "period" }, 400);
    }
    const env = envFor(c, view);
    const data = caseSheetOf(view, id, { from, to }, env.now, {
      seesMoney: seesCosts(actor, siteId),
      downtimeHourCost: downtimeHourCostOf(liveOrg(runtime)?.fields.settings),
    });
    if (data === "not_found") return c.json({ error: "not_found" }, 404);
    if (data === "not_a_machine") return c.json({ error: "invalid", detail: "machine" }, 400);
    // Contracts §181.1: what the machine's LineKeeper device says it has saved, when it said.
    // Contracts §181.3: the stops of the period with what the device saw behind them.
    const saw = caseSawOf(runtime.db, view, id, { from, to }, env.now);
    const pdf = await casePdf({ env, data, readiness: readinessCountsOf(runtime.db, id), saw });
    const first = dateInZone(data.sheet.period.from, data.zone);
    const last = dateInZone(Math.max(data.sheet.period.from, data.sheet.period.to - 1), data.zone);
    const name = safeFileName(data.code || data.name || "machine");
    return send(c, pdf, "application/pdf", `lkup-case-${name}-${first}-${last}.pdf`, {
      dataset: "case_pdf",
      format: "pdf",
      rows: data.sheet.stops.count,
      asset_id: id,
      from,
      to,
    });
  });

  // ----- contracts §70: a list as a table PDF or an Excel sheet -----

  /** The body of a table route, checked; a refusal is the response to send. */
  const readTable = async (
    c: Context<SyncEnv>,
  ): Promise<{ table: TableRequest } | { refusal: Response }> => {
    const length = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(length) && length > TABLE_BODY_MAX_BYTES) {
      return { refusal: c.json({ error: "too_large", detail: "body" }, 400) };
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return { refusal: c.json({ error: "invalid" }, 400) };
    }
    const parsed = parseTableRequest(body);
    if (!parsed.ok) return { refusal: c.json({ error: parsed.error, detail: parsed.detail }, 400) };
    return { table: parsed.table };
  };

  /**
   * What a table's page needs and nothing more (no projection: the route reads no plant data):
   * the org's name and logo, the person's name and language, and their first site's locale,
   * zone and currency for the paper and the date.
   */
  const tableContext = (c: Context<SyncEnv>) => {
    const s = c.get("session");
    const store = runtime.authority.store;
    const me = store.get("person", s.person_id);
    const site = s.site_ids[0] ? store.get("site", s.site_ids[0]) : undefined;
    const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
    const org = liveOrg(runtime);
    const logoSha = logoShaOf(org?.fields.settings);
    const asked = c.req.query("lang");
    const lang = notifyLocale(
      asked !== undefined && asked !== "" ? asked : (text(me?.fields.locale) ?? null),
    );
    const siteLocale = text(site?.fields.locale);
    const zone = text(site?.fields.timezone) ?? "UTC";
    const currency = text(site?.fields.currency) ?? text(org?.fields.currency) ?? "USD";
    let restricted: Set<string> | null = null;
    const logo = (() => {
      if (!logoSha) return null;
      restricted ??= restrictedBlobShas(store);
      return restricted.has(logoSha) ? null : blobBytes(runtime, logoSha);
    })();
    return {
      lang,
      now: runtime.now(),
      orgName: text(org?.fields.name) ?? "",
      logo,
      theme: docThemeOf(org?.fields.settings),
      printedBy: text(me?.fields.name) ?? "",
      siteLocale,
      zone,
      formats: new Formats(lang, siteLocale, zone, currency),
    };
  };

  /**
   * Contracts §156.3: the files of the per-person Reports blocks are refused while People reports
   * is off (`403 module_off`), for every role; any other list is not its business.
   */
  const peopleReportsRefusal = (c: Context<SyncEnv>, list: string): Response | null => {
    if (!PEOPLE_REPORT_LISTS.includes(list)) return null;
    const on = peopleReportsOn(liveOrg(runtime)?.fields.settings, () =>
      hasLiveLabour(runtime.authority.store.scan("labor_entry")),
    );
    return on ? null : c.json({ error: "module_off", detail: "people_reports" }, 403);
  };

  const listFile = (list: string, date: string, ext: string) =>
    `lkup-${safeFileName(list.replaceAll("_", "-"))}-${date}.${ext}`;

  // Contracts §135.5: the sample page of Settings → Documents in a theme given by the query —
  // nothing of the plant but its name and logo; a manager or an admin.
  r.get("/api/print/theme-preview.pdf", async (c) => {
    const actor = actorOf(c);
    if (!actor || !atLeast(actor.role, "manager")) return c.json({ error: "forbidden" }, 403);
    const q = c.req.query();
    const parsed = DocThemeSettingSchema.safeParse({
      preset: q.preset ?? DOC_THEME_DEFAULT.preset,
      ...(q.primary ? { primary: q.primary } : {}),
      ...(q.secondary ? { secondary: q.secondary } : {}),
      ...(q.font ? { font: q.font } : {}),
    });
    if (!parsed.success) return c.json({ error: "invalid", detail: "theme" }, 400);
    const ctx = tableContext(c);
    const pdf = await themePreviewPdf({
      theme: docThemeOf({ document_theme: parsed.data }),
      lang: ctx.lang,
      orgName: ctx.orgName,
      logo: ctx.logo,
      paper: paperFor(ctx.siteLocale),
      now: ctx.now,
      printedAt: ctx.formats.dateTime(ctx.now),
      printedBy: ctx.printedBy,
    });
    return new Response(pdf as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: { "Content-Type": "application/pdf", "Cache-Control": "no-store" },
    });
  });

  // Contracts §70.2: the table PDF of a list, with its current filters.
  r.post("/api/print/table.pdf", async (c) => {
    if (!actorOf(c)) return c.json({ error: "forbidden" }, 403);
    const read = await readTable(c);
    if ("refusal" in read) return read.refusal;
    const { table } = read;
    const off = peopleReportsRefusal(c, table.list);
    if (off) return off;
    const ctx = tableContext(c);
    const pdf = await tablePdf({
      table,
      lang: ctx.lang,
      orgName: ctx.orgName,
      logo: ctx.logo,
      paper: paperFor(ctx.siteLocale),
      printedAt: ctx.formats.dateTime(ctx.now),
      printedBy: ctx.printedBy,
      now: ctx.now,
      theme: ctx.theme,
    });
    const date = dateInZone(ctx.now, ctx.zone);
    return send(c, pdf, "application/pdf", listFile(table.list, date, "pdf"), {
      dataset: "list_pdf",
      format: "pdf",
      rows: table.rows.length,
      list: table.list,
    });
  });

  // Contracts §70.3: the same table as an Excel sheet.
  r.post("/api/print/table.xlsx", async (c) => {
    if (!actorOf(c)) return c.json({ error: "forbidden" }, 403);
    const read = await readTable(c);
    if ("refusal" in read) return read.refusal;
    const { table } = read;
    const off = peopleReportsRefusal(c, table.list);
    if (off) return off;
    const ctx = tableContext(c);
    const bytes = xlsxBytes(
      { name: table.title || table.list, columns: table.columns, rows: table.rows },
      ctx.now,
    );
    const date = dateInZone(ctx.now, ctx.zone);
    return send(c, bytes, XLSX_TYPE, listFile(table.list, date, "xlsx"), {
      dataset: "list_xlsx",
      format: "xlsx",
      rows: table.rows.length,
      list: table.list,
    });
  });

  app.route("/", r);
}
