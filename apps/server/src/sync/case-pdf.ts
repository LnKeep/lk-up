// The machine Case PDF (contracts §155; plan F.5): one sheet per machine for a period — the stops
// and their hours by reason, the card's four figures, the maintenance cost (labour, parts, other),
// the top three causes, the repeats and — when the plant set the cost of a downtime hour — the
// cost of the downtime. `caseSheetOf` gathers the machine's records from the actor's projection
// (the same readers as the reliability routes) and hands them to `caseSheet` of @lkup/schema, the
// one place the numbers are made; `casePdf` draws the sheet with the helpers of the work order sheet
// on the organization's document theme (§135), portrait A4 or Letter by the site's locale. The
// money — the cost section, its tiles and the downtime cost — is drawn only when the caller sees
// costs at the machine's site (`seesCosts`, §118.5): `caseSheetOf` is given that verdict and leaves
// the money out of the data itself.

import {
  type CaseSheet,
  caseSheet,
  cutPeriod,
  DOC_THEME_DEFAULT,
  DOWNTIME_REASONS,
  type MaintenanceTotals,
  machineOf,
  maintenanceByAsset,
  NO_MAINTENANCE,
  REPEAT_CODE_DAYS,
  type ReliabilityAsset,
  type ReliabilityPeriod,
  type SqliteDriver,
  stopCounts,
} from "@lkup/schema";
import { PDFDocument } from "pdf-lib";
import { type ExportView, locationPath } from "./export.ts";
import { type LkReadinessCounts, stopContextRowsOf } from "./lk-devices.ts";
import type { PdfText } from "./notify-texts.gen.ts";
import { pdfWord } from "./notify-texts.ts";
import { renderInTheme, type UnicodeFonts } from "./pdf-fonts.ts";
import { drawKpis, paperFor, Sheet } from "./pdf-layout.ts";
import { assetOf, plannedDefsOf, stopOf, workOrderOf } from "./reliability-routes.ts";
import { Formats, facts, type PdfEnv, table, totalLine } from "./wo-pdf.ts";

const HOUR_MS = 3_600_000;

export interface CaseData {
  sheet: CaseSheet;
  /** The machine's asset code and name, its site and the path of its location. */
  code: string;
  name: string;
  siteName: string;
  siteLocale: string | null;
  zone: string;
  currency: string | null;
  location: string;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** The stops the «What the machine saw» section lists: the newest this many of the period (contracts §181.3). */
export const CASE_SAW_MAX = 10;

/** One stop of the period with what the machine's device saw behind it (contracts §181.3). */
export interface CaseSawStop {
  started_at: number;
  /** Null while the machine is still stopped. */
  ended_at: number | null;
  message: string;
  upstream: string | null;
  downstream: string | null;
}

/**
 * The machine's stops of the period (the Case PDF's own rule, §155.2) that have a context, newest
 * first, at most `CASE_SAW_MAX`. The stops come from the actor's `view`; the context from the
 * server-only table, so a stop the actor cannot read is never listed.
 */
export function caseSawOf(
  db: SqliteDriver,
  view: ExportView,
  machineId: string,
  period: ReliabilityPeriod,
  now: number,
): CaseSawStop[] {
  const stops = new Map<string, { started_at: number; ended_at: number | null }>();
  for (const s of view.all("downtime_event")) {
    if (s.cls !== "editable" || s.fields.asset_id !== machineId) continue;
    const stop = stopOf(s);
    if (stop.deleted || !stopCounts(stop, period, now)) continue;
    stops.set(s.entity_id, { started_at: stop.started_at, ended_at: stop.ended_at });
  }
  return stopContextRowsOf(db, [...stops.keys()])
    .flatMap(({ row }) => {
      const stop = stops.get(row.downtime_id);
      return stop
        ? [
            {
              ...stop,
              message: row.message,
              upstream: row.upstream,
              downstream: row.downstream,
              id: row.downtime_id,
            },
          ]
        : [];
    })
    .sort((a, b) => b.started_at - a.started_at || (a.id < b.id ? 1 : -1))
    .slice(0, CASE_SAW_MAX)
    .map(({ id: _id, ...rest }) => rest);
}

/**
 * The sheet's numbers for the machine `machineId` the view holds: `"not_found"` when the view holds
 * no live asset of that id, `"not_a_machine"` for a sub-assembly or a position (§155.1). `seesMoney`:
 * the caller sees costs at the machine's site (§155.4).
 */
export function caseSheetOf(
  view: ExportView,
  machineId: string,
  period: ReliabilityPeriod,
  now: number,
  options: { seesMoney: boolean; downtimeHourCost: number | null },
): CaseData | "not_found" | "not_a_machine" {
  const asset = view.get("asset", machineId);
  if (asset?.cls !== "editable" || asset.fields.deleted_at != null) return "not_found";
  const assets: ReliabilityAsset[] = [];
  for (const s of view.all("asset")) if (s.cls === "editable") assets.push(assetOf(s));
  const tree = new Map(assets.map((a) => [a.id, a]));
  if (machineOf(machineId, tree) !== machineId) return "not_a_machine";
  const plannedDefs = plannedDefsOf(view.all("downtime_reason_def"));
  const stops = [];
  for (const s of view.all("downtime_event")) {
    if (s.cls === "editable") stops.push(stopOf(s, plannedDefs));
  }
  const workOrders = [];
  for (const s of view.all("work_order")) if (s.cls === "editable") workOrders.push(workOrderOf(s));
  const base = { machine_id: machineId, period, now, stops, workOrders, assets };

  let maintenance: MaintenanceTotals | null = null;
  if (options.seesMoney) {
    // The money is summed over the same period the sheet covers: cut at now, as everything else.
    const window = cutPeriod(period, now);
    const sums = maintenanceByAsset(
      view.all("work_order"),
      view.all("labor_entry"),
      view.all("inventory_movement"),
      view.all("additional_cost"),
      { window, groupBy: (assetId) => machineOf(assetId, tree) },
    );
    maintenance = sums.get(machineId) ?? NO_MAINTENANCE;
  }
  const sheet = caseSheet({
    ...base,
    money: maintenance ? { maintenance, downtime_hour_cost: options.downtimeHourCost } : null,
  });
  const site = view.get("site", asset.fields.site_id);
  return {
    sheet,
    code: text(asset.fields.code),
    name: text(asset.fields.name),
    siteName: text(site?.fields.name),
    siteLocale: text(site?.fields.locale) || null,
    zone: text(site?.fields.timezone) || "UTC",
    currency: text(site?.fields.currency) || null,
    location: locationPath(view, asset.fields.location_id),
  };
}

/** A failure code as `BRD Breakdown`. */
function codeLabel(view: ExportView, id: string | null): string {
  if (id === null) return "";
  return [view.field("failure_code", id, "code"), view.field("failure_code", id, "name")]
    .filter((x) => x !== "")
    .join(" · ");
}

export interface CasePdfInput {
  env: PdfEnv;
  data: CaseData;
  /** Contracts §181.1: the machine's device snapshot counted by status; no snapshot, no line. */
  readiness?: LkReadinessCounts | null;
  /** Contracts §181.3: the stops of the period with what the device saw behind them (`caseSawOf`); none, no section. */
  saw?: readonly CaseSawStop[];
}

export async function casePdf(input: CasePdfInput): Promise<Uint8Array> {
  const theme = input.env.theme ?? DOC_THEME_DEFAULT;
  return renderInTheme(theme, (fonts) => renderCase(input, fonts));
}

async function renderCase(
  input: CasePdfInput,
  fonts: UnicodeFonts | undefined,
): Promise<{ bytes: Uint8Array; needsUnicode: boolean }> {
  const { env, data } = input;
  const { view, lang } = env;
  const { sheet: c } = data;
  const w = (name: PdfText, values?: Record<string, string | null>) => pdfWord(lang, name, values);
  const currency = data.currency ?? env.orgCurrency ?? "USD";
  const fmt = new Formats(lang, data.siteLocale, data.zone, currency);
  // Hours to the hundredth, the way the cost of downtime multiplies them (§155.3).
  const hours = (ms: number): string => `${fmt.num(Math.round(ms / (HOUR_MS / 100)) / 100)} h`;
  const percent = new Intl.NumberFormat(fmt.locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  // A stop's length for the «What the machine saw» lines: «12 min», «1 h 5 min».
  const minutes = (ms: number): string => {
    const total = Math.max(1, Math.round(ms / 60_000));
    if (total < 60) return `${total} min`;
    return total % 60 === 0 ? `${total / 60} h` : `${Math.floor(total / 60)} h ${total % 60} min`;
  };
  const title = data.code !== "" ? data.code : data.name;
  const period = `${fmt.date(c.period.from)} – ${fmt.date(Math.max(c.period.from, c.period.to - 1))}`;

  const doc = await PDFDocument.create();
  doc.setTitle(`${w("case_kind")} ${[data.code, data.name].filter((x) => x !== "").join(" ")}`);
  doc.setSubject(w("case_kind"));
  doc.setAuthor(env.orgName);
  doc.setCreator("LineKeeper Up");
  doc.setProducer("LineKeeper Up");
  doc.setLanguage(fmt.locale);
  doc.setCreationDate(new Date(env.now));
  doc.setModificationDate(new Date(env.now));
  const sheet = await Sheet.create(doc, paperFor(data.siteLocale), fonts, false, env.theme);

  // ----- the head -----
  await sheet.header({ logo: env.logo, orgName: env.orgName, kind: w("case_kind") });
  sheet.titleLine(title, w("case_kind"));
  if (data.code !== "" && data.name !== "") {
    sheet.paragraph(data.name, { size: 14, bold: true });
  }
  sheet.space(4);
  const pairs: Array<readonly [string, string]> = [[w("case_period"), period]];
  if (data.siteName !== "") pairs.push([w("label_site"), data.siteName]);
  if (data.location !== "") pairs.push([w("label_location"), data.location]);
  facts(sheet, pairs);
  // ----- what the machine's LineKeeper device has saved (contracts §181.1) -----
  if (input.readiness) {
    const r = input.readiness;
    const parts = [
      w("case_readiness_saved", { n: fmt.num(r.saved), total: fmt.num(r.total) }),
      ...(r.stale > 0 ? [w("case_readiness_stale", { n: fmt.num(r.stale) })] : []),
      ...(r.missing > 0 ? [w("case_readiness_missing", { n: fmt.num(r.missing) })] : []),
      ...(r.unknown > 0 ? [w("case_readiness_unknown", { n: fmt.num(r.unknown) })] : []),
    ];
    sheet.paragraph(w("case_readiness", { date: fmt.date(r.at), counts: parts.join(", ") }), {
      size: 9,
    });
  }
  sheet.space(6);

  // ----- the tiles -----
  const kpis = [
    { label: w("case_stops"), value: String(c.stops.count) },
    { label: w("case_downtime"), value: hours(c.figures.downtime_ms) },
    ...(c.maintenance
      ? [{ label: w("case_maintenance"), value: fmt.money(c.maintenance.total) }]
      : []),
    ...(c.downtime_cost
      ? [{ label: w("case_downtime_cost"), value: fmt.money(c.downtime_cost.amount) }]
      : []),
  ];
  drawKpis(sheet, kpis);

  // ----- stops -----
  sheet.heading(w("case_section_stops"));
  if (c.stops.count === 0) {
    sheet.paragraph(w("case_no_stops"), { size: 10, color: sheet.muted });
  } else {
    const word = (reason: string): string => {
      const known = (DOWNTIME_REASONS as readonly string[]).includes(reason) ? reason : "other";
      return w(`report_downtime_${known}` as PdfText);
    };
    table(
      sheet,
      [
        { title: w("case_col_reason"), width: 0.6 },
        { title: w("case_stops"), width: 0.2, right: true },
        { title: w("case_col_hours"), width: 0.2, right: true },
      ],
      c.stops.reasons.map((r) => [word(r.reason), String(r.stops), hours(r.ms)]),
    );
    sheet.space(2);
    totalLine(sheet, `${w("case_all_stops")} (${c.stops.count})`, hours(c.stops.ms), true);
    sheet.space(6);
    facts(sheet, [
      [w("case_fig_breakdowns"), String(c.figures.failures)],
      [
        w("case_fig_availability"),
        c.figures.availability === null ? "—" : percent.format(c.figures.availability),
      ],
      [w("case_fig_mtbf"), c.figures.mtbf_ms === null ? "—" : hours(c.figures.mtbf_ms)],
      [w("case_fig_mttr"), c.figures.mttr_ms === null ? "—" : hours(c.figures.mttr_ms)],
    ]);
    sheet.paragraph(w("case_counted_note"), { size: 8, color: sheet.muted });
    if (c.unspecified.stops > 0) {
      sheet.paragraph(w("case_unspecified", { n: fmt.num(c.unspecified.stops) }), {
        size: 8,
        color: sheet.muted,
      });
    }
  }

  // ----- what the machine saw behind its stops (contracts §181.3) -----
  if (input.saw && input.saw.length > 0) {
    sheet.heading(w("case_section_saw"));
    for (const stop of input.saw) {
      const end = stop.ended_at ?? Math.max(stop.started_at, c.period.to);
      const duration = minutes(end - stop.started_at);
      const lead = `${fmt.dateTime(stop.started_at)} · ${
        stop.ended_at === null ? `${duration}, ${w("case_saw_open")}` : duration
      } — ${stop.message}`;
      sheet.paragraph(lead, { size: 9 });
      if (stop.upstream && stop.downstream) {
        sheet.paragraph(
          w("case_saw_between", { from: stop.upstream, to: stop.downstream }),
          { size: 8, color: sheet.muted },
          sheet.left + 12,
        );
      }
      sheet.space(3);
    }
  }

  // ----- the cost of maintenance -----
  if (c.maintenance) {
    const m = c.maintenance;
    sheet.heading(w("case_maintenance"));
    sheet.paragraph(w("case_cost_note"), { size: 8, color: sheet.muted });
    sheet.space(2);
    totalLine(sheet, w("total_labour"), fmt.money(m.labor_cost));
    totalLine(sheet, w("total_parts"), fmt.money(m.parts_cost));
    totalLine(sheet, w("total_other"), fmt.money(m.other_cost));
    totalLine(sheet, w("total"), fmt.money(m.total), true);
    if (m.incomplete) sheet.paragraph(w("cost_incomplete"), { size: 8, color: sheet.muted });
  }

  // ----- causes and repeats -----
  sheet.heading(w("case_section_causes"));
  if (c.causes.top.length === 0 && c.causes.no_code === 0) {
    sheet.paragraph(w("case_no_causes"), { size: 10, color: sheet.muted });
  } else {
    if (c.causes.top.length > 0) {
      table(
        sheet,
        [
          { title: w("case_col_cause"), width: 0.8 },
          { title: w("case_col_orders"), width: 0.2, right: true },
        ],
        c.causes.top.map((t) => [codeLabel(view, t.code_id), String(t.count)]),
      );
    }
    if (c.causes.no_code > 0) {
      sheet.paragraph(w("case_no_code", { n: fmt.num(c.causes.no_code) }), {
        size: 8,
        color: sheet.muted,
      });
    }
  }
  sheet.space(4);
  sheet.paragraph(w("case_repeats", { n: fmt.num(c.repeats), days: String(REPEAT_CODE_DAYS) }), {
    size: 10,
  });

  // ----- the cost of the downtime -----
  if (c.downtime_cost) {
    const d = c.downtime_cost;
    sheet.heading(w("case_downtime_cost"));
    sheet.paragraph(
      w("case_downtime_cost_line", { hours: fmt.num(d.hours), rate: fmt.money(d.rate) }),
      { size: 10 },
    );
    sheet.space(2);
    totalLine(sheet, w("case_downtime_cost"), fmt.money(d.amount), true);
  }

  sheet.footerLines(
    w("printed", { date: fmt.dateTime(env.now), name: env.printedBy }),
    (page, pages) => w("table_page", { page: String(page), pages: String(pages) }),
  );
  return { bytes: await doc.save(), needsUnicode: sheet.needsUnicode };
}
