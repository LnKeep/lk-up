// Saved reports mailed on a schedule (contracts §91.3; plan 6.1 П2, parity A9 "scheduled reports").
// A manager or an admin schedules a saved report weekly or monthly at a local time; the server-only
// `report_schedule` row keeps the rule and the recipients (managers and admins). On the digest's
// clock (`notify.ts`, every few minutes) the sweep finds each schedule's latest run at or before
// now (`dueRun` of @lkup/schema: within a day, never before the schedule was made or changed),
// claims it with a `report_sending` row whose id derives from the schedule and the run — a second
// sweep, a restart or a second runner inserts nothing and mails nothing again — and mails every
// recipient the report as a table PDF (§70's typesetter) and the builder's CSV, in their own
// language. The report runs over the server's own projection with the builder's code
// (`replicaReport` of `@lkup/schema/report-data`): the same rows, the lists' own filters, the same
// engine; `me` in a saved filter is the recipient; a report over every site covers the sites where
// the recipient is a manager or an admin, read on the schedule's zone. Nothing is sent while email
// is off (the run is not claimed then, so it still goes when email comes on within the day); a
// recipient without an address, no longer a manager or an admin there, or deleted gets nothing.
// Recovery and replays never run the sweep; a restore pauses it.

import { createHash } from "node:crypto";
import {
  type Actor,
  canRead,
  type DocTheme,
  dueRun,
  isTimeGroup,
  nextRun,
  normalizeReportSpec,
  previousReportPeriod,
  previousRun,
  type ReportDataset,
  type ReportField,
  type ReportGroup,
  type ReportMetric,
  type ReportPeriodKind,
  type ReportResult,
  type ReportScheduleFrequency,
  type ReportScheduleRule,
  type ReportSpec,
  roleAt,
  roleAtLeast,
  runReport,
  type SqliteDriver,
} from "@lkup/schema";
import {
  builderFileName,
  changeText,
  chartModel,
  dayOf,
  displayText,
  type EditableLike,
  OTHER_SERIES,
  type PlaceIndex,
  type PrintKpi,
  printChart,
  replicaReport,
  reportCsvText,
  reportKpis,
  reportTable,
  type StateLike,
  type StateSource,
  valueText,
} from "@lkup/schema/report-data";
import { derivedUlidOf } from "@lkup/sync";
import type { EmailAttachment, OutgoingEmail } from "./email.ts";
import { actorOf, isLivePerson, type RuleContext } from "./notify-rules.ts";
import type { PdfText } from "./notify-texts.gen.ts";
import { type NotifyLocale, notifyLocale, pdfWord } from "./notify-texts.ts";
import { paperFor } from "./pdf-layout.ts";
import {
  TABLE_CELL_MAX,
  TABLE_FILTERS_MAX,
  TABLE_MAX_ROWS,
  TABLE_TITLE_MAX,
  type TableRequest,
  tablePdf,
} from "./table-pdf.ts";
import { Formats, type PdfImageBytes } from "./wo-pdf.ts";

/** What a report reads: the authority's store (states, structurally the report's `StateLike`). */
export type ReportStore = StateSource & Pick<RuleContext, "get" | "scan">;

// ----- the rows -----

export interface ReportScheduleRow {
  id: string;
  report_id: string;
  frequency: ReportScheduleFrequency;
  weekday: number | null;
  month_day: number | null;
  minute: number;
  timezone: string;
  recipients: string[];
  created_by: string;
  created_at: number;
  updated_at: number;
}

interface RawRow {
  id: string;
  report_id: string;
  frequency: string;
  weekday: number | null;
  month_day: number | null;
  minute: number;
  timezone: string;
  recipients: string;
  created_by: string;
  created_at: number;
  updated_at: number;
}

function rowOf(raw: RawRow): ReportScheduleRow {
  let recipients: string[] = [];
  try {
    const parsed: unknown = JSON.parse(raw.recipients);
    if (Array.isArray(parsed)) recipients = parsed.filter((v) => typeof v === "string");
  } catch {
    recipients = [];
  }
  return {
    ...raw,
    frequency: raw.frequency === "monthly" ? "monthly" : "weekly",
    recipients,
  };
}

/** Every schedule, oldest first. */
export function scheduleRows(db: SqliteDriver): ReportScheduleRow[] {
  return db
    .all<RawRow>("SELECT * FROM report_schedule ORDER BY created_at, id")
    .map((raw) => rowOf(raw));
}

export function scheduleRow(db: SqliteDriver, id: string): ReportScheduleRow | null {
  const raw = db.get<RawRow>("SELECT * FROM report_schedule WHERE id = $id", { id });
  return raw ? rowOf(raw) : null;
}

/** The latest sending of a schedule (its run and when it went), or null. */
export function lastSending(
  db: SqliteDriver,
  scheduleId: string,
): { due_at: number; sent_at: number; recipients: number } | null {
  return (
    db.get<{ due_at: number; sent_at: number; recipients: number }>(
      "SELECT due_at, sent_at, recipients FROM report_sending WHERE schedule_id = $id ORDER BY due_at DESC LIMIT 1",
      { id: scheduleId },
    ) ?? null
  );
}

export function ruleOf(row: ReportScheduleRow): ReportScheduleRule {
  return {
    frequency: row.frequency,
    weekday: row.weekday,
    month_day: row.month_day,
    minute: row.minute,
    timezone: row.timezone,
  };
}

/** The id of a schedule's sending for the run due at `dueAt`: the same inputs, the same id. */
export function reportSendingId(scheduleId: string, dueAt: number): string {
  return derivedUlidOf(
    dueAt,
    createHash("sha256").update(`report-sending|${scheduleId}|${dueAt}`).digest(),
  );
}

// ----- who may receive -----

function str(fields: Record<string, unknown> | undefined, key: string): string | null {
  const v = fields?.[key];
  return typeof v === "string" && v !== "" ? v : null;
}

function live(state: StateLike | undefined): state is EditableLike {
  return state?.cls === "editable" && !state.fields.deleted_at;
}

/** A manager or an admin at the site, or (for a report over every site) somewhere. */
export function leadsAt(actor: Actor | null, siteId: string | null): boolean {
  if (!actor) return false;
  if (siteId) return roleAtLeast(roleAt(actor, siteId), "manager");
  return actor.site_ids.some((s) => roleAtLeast(roleAt(actor, s), "manager"));
}

/** The sites a report over every site covers for this person: where they lead. */
function ledSites(actor: Actor): Set<string> {
  return new Set(actor.site_ids.filter((s) => roleAtLeast(roleAt(actor, s), "manager")));
}

/** Whether `personId` may read the saved report (the matrix of contracts §91.2). */
export function mayReadReport(store: ReportStore, personId: string, report: EditableLike): boolean {
  const actor = actorOf(store, personId);
  return actor !== null && canRead(actor, "saved_report", report.fields);
}

// ----- the words of a mailed report (the builder's words, from the web's catalogs) -----

const PERIOD_TEXT: Record<ReportPeriodKind, PdfText> = {
  week: "report_period_week",
  month: "report_period_month",
  quarter: "report_period_quarter",
  year: "report_period_year",
  last7: "report_period_last_seven",
  last30: "report_period_last_thirty",
  last90: "report_period_last_ninety",
  last365: "report_period_last_year",
  all: "report_period_all",
  custom: "report_period_custom",
};

const DATASET_TEXT: Record<ReportDataset, PdfText> = {
  work_orders: "report_dataset_work_orders",
  pm: "report_dataset_pm",
  downtime: "report_dataset_downtime",
  movements: "report_dataset_movements",
  labour: "report_dataset_labour",
  requests: "report_dataset_requests",
  assets: "report_dataset_assets",
};

const COUNTED_TEXT: Record<ReportDataset, PdfText> = {
  ...DATASET_TEXT,
  downtime: "report_counted_downtime",
  movements: "report_counted_movements",
  labour: "report_counted_labour",
};

/** The words the builder's `useReportWords` and `useReportSource` give, in `lang`. */
export interface ReportWordsServer {
  dataset(ds: ReportDataset): string;
  period(kind: ReportPeriodKind): string;
  group(ds: ReportDataset, g: ReportGroup): string;
  metric(ds: ReportDataset, m: ReportMetric): string;
  keyText(group: ReportGroup, key: string | null): string;
  keyCell(group: ReportGroup, key: string | null): string;
}

/**
 * The KPI strip of a mailed report (contracts §135.8): this period and the one before as the
 * table words them, the change with its percentage, the records and the period before's.
 */
export function kpiTiles(
  lang: NotifyLocale,
  metric: ReportMetric,
  result: ReportResult,
  previous: ReportResult,
  formats: Formats,
): PrintKpi[] {
  const k = reportKpis(result, previous);
  const money = (n: number) => formats.money(n);
  const count = new Intl.NumberFormat(formats.locale);
  return [
    {
      label: pdfWord(lang, "kpi_this_period"),
      value: valueText(metric, result.total.value, lang, money),
    },
    {
      label: pdfWord(lang, "kpi_previous"),
      value: valueText(metric, previous.total.value, lang, money),
    },
    {
      label: pdfWord(lang, "kpi_change"),
      value: changeText(k, (n) => displayText(metric, n, lang, money)) ?? "—",
    },
    {
      label: pdfWord(lang, "kpi_records"),
      value: count.format(k.records),
      note: pdfWord(lang, "kpi_records_before", { n: count.format(k.previousRecords ?? 0) }),
    },
  ];
}

export function reportWords(
  lang: NotifyLocale,
  store: ReportStore,
  places: PlaceIndex,
  dataset: ReportDataset,
): ReportWordsServer {
  const w = (name: PdfText, values: Record<string, string | null> = {}) =>
    pdfWord(lang, name, values);
  const group = (ds: ReportDataset, g: ReportGroup): string => {
    switch (g) {
      case "site":
        return w("label_site");
      case "asset":
        return ds === "movements" || ds === "labour"
          ? w("report_group_wo_asset")
          : w("label_asset");
      case "category":
        return ds === "downtime"
          ? w("report_group_asset_category")
          : ds === "movements"
            ? w("report_group_part_category")
            : w("label_category");
      case "type":
        return ds === "assets" ? w("report_group_kind") : w("label_type");
      case "priority":
        return w("label_priority");
      case "status":
        return w("label_status");
      case "reason":
        return w("report_group_reason");
      case "person":
        return ds === "work_orders" || ds === "pm"
          ? w("report_group_assignee")
          : ds === "requests"
            ? w("report_group_reporter")
            : ds === "downtime"
              ? w("report_group_reported_by")
              : ds === "movements"
                ? w("report_group_recorded_by")
                : w("col_person");
      case "team":
        return w("report_group_team");
      case "month":
        return w("report_group_month");
      case "week":
        return w("report_group_week");
      default:
        return w("col_day");
    }
  };
  const field = (ds: ReportDataset, f: ReportField): string => {
    switch (f) {
      case "minutes":
        return ds === "pm" ? w("report_field_estimate") : w("report_field_labour");
      case "cost":
        return ds === "labour"
          ? w("report_field_labour_cost")
          : ds === "movements"
            ? w("col_cost")
            : w("report_field_total_cost");
      case "downtime_hours":
        return w("report_field_downtime");
      default:
        return w("col_quantity");
    }
  };
  const metric = (ds: ReportDataset, m: ReportMetric): string => {
    if (m.op === "count") return w(COUNTED_TEXT[ds]);
    const label = field(ds, m.field);
    return m.op === "sum" ? label : w("report_average", { label });
  };

  const month = new Intl.DateTimeFormat(lang, { month: "short", year: "numeric", timeZone: "UTC" });
  const day = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeZone: "UTC" });
  const dateOf = (key: string) => {
    const [y = 1970, m = 1, d] = key.split("-").map(Number);
    return Date.UTC(y, m - 1, d ?? 1, 12);
  };
  const name = (entity: string, id: string, field = "name"): string | null => {
    const s = store.get(entity, id);
    return s?.cls === "editable" ? (str(s.fields, field) ?? "") : null;
  };
  const removed = (entity: string, id: string, field: string, unknown: PdfText): string => {
    const s = store.get(entity, id);
    if (s?.cls !== "editable") return w(unknown);
    const text = str(s.fields, field) ?? "";
    return s.fields.deleted_at != null ? w("report_removed", { name: text }) : text;
  };
  const noneText = (g: ReportGroup): string => {
    switch (g) {
      case "asset":
        return w("report_none_asset");
      case "category":
        return w("report_none_category");
      case "person":
        return dataset === "work_orders" || dataset === "pm"
          ? w("report_none_assignee")
          : dataset === "requests"
            ? w("report_none_reporter")
            : w("report_unknown_person");
      case "team":
        return w("report_none_team");
      case "month":
      case "week":
      case "day":
        return w("report_none_date");
      default:
        return w("report_none");
    }
  };
  const enumWord = (prefix: string, key: string): string => {
    const text = pdfWord(lang, `${prefix}${key}` as PdfText);
    return text === "" ? key : text;
  };
  const keyText = (g: ReportGroup, key: string | null): string => {
    if (key === null) return noneText(g);
    switch (g) {
      case "site":
        return name("site", key) || w("report_unknown_site");
      case "asset":
        return places.assetLabel(key) || w("report_unknown_asset");
      case "category":
        return removed("category", key, "name", "report_unknown_category");
      case "type":
        return dataset === "assets" ? enumWord("report_kind_", key) : enumWord("type_", key);
      case "priority":
        return enumWord("priority_", key);
      case "status":
        if (dataset === "requests") return enumWord("report_request_", key);
        if (dataset === "assets") return enumWord("report_asset_", key);
        return enumWord("status_", key);
      case "reason": {
        if (dataset === "movements") return enumWord("report_movement_", key);
        const builtIn = pdfWord(lang, `report_downtime_${key}` as PdfText);
        if (builtIn !== "") return builtIn;
        return removed("downtime_reason_def", key, "label", "report_unknown_reason");
      }
      case "person":
        return name("person", key) ?? w("report_unknown_person");
      case "team":
        return name("team", key) ?? w("report_unknown_team");
      case "month":
        return month.format(dateOf(key));
      case "week":
        return w("report_week_of", { date: day.format(dateOf(key)) });
      default:
        return day.format(dateOf(key));
    }
  };
  return {
    dataset: (ds) => w(DATASET_TEXT[ds]),
    period: (kind) => w(PERIOD_TEXT[kind]),
    group,
    metric,
    keyText,
    keyCell: (g, key) => (isTimeGroup(g) ? (key ?? "") : keyText(g, key)),
  };
}

// ----- one mail -----

export interface OrgForMail {
  name: string;
  currency: string | null;
  logo: PdfImageBytes | null;
  /** The organization's document theme (contracts §135.4); the default when absent. */
  theme?: DocTheme;
}

export interface ReportMailInput {
  store: ReportStore;
  report: EditableLike;
  /** Who gets it: `me` in a saved filter, the language, the sites of a report over every site. */
  personId: string;
  /** The run (or now, for a copy): the period and «now» of the report. */
  now: number;
  /** The calendar of a report over every site (the schedule's zone). */
  allSitesZone: string;
  org: OrgForMail;
  /** Who set the schedule (or asked for the copy): the PDF's «Printed … by». */
  byName: string;
  /** The app's address for the link to the report; null = no link. */
  linkUrl: string | null;
  /** A copy asked for now (no «why you get this» line, a line saying it is a copy). */
  copy: boolean;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The message of one recipient: the subject, the text and the PDF and CSV files; null when they
 * get nothing (no address, deleted, not a manager or an admin where the report reads, a report
 * they cannot see the sites of).
 */
export async function reportMail(input: ReportMailInput): Promise<OutgoingEmail | null> {
  const { store, report, personId, now } = input;
  const person = store.get("person", personId);
  if (!isLivePerson(store, personId) || !live(person)) return null;
  const address = str(person.fields, "email");
  if (!address) return null;
  const actor = actorOf(store, personId);
  if (!actor) return null;
  const site = str(report.fields, "site_id");
  if (!leadsAt(actor, site)) return null;
  const spec: ReportSpec = normalizeReportSpec(report.fields.spec);
  const lang = notifyLocale(str(person.fields, "locale"));
  const ran = replicaReport(store, spec, site, now, personId, input.allSitesZone);
  let result = ran.result;
  if (!site) {
    const sites = ledSites(actor);
    result = runReport(
      ran.facts.filter((f) => sites.has(f.site_id)),
      spec.group,
      spec.metric,
      ran.zoneOf,
    );
  }

  // The site whose paper, language of dates and currency the PDF takes.
  const paperSite = site ?? [...ledSites(actor)].sort()[0] ?? null;
  const siteState = paperSite ? store.get("site", paperSite) : undefined;
  const siteLocale = str(siteState?.fields, "locale");
  const currency = str(siteState?.fields, "currency") ?? input.org.currency ?? "USD";
  const formats = new Formats(lang, siteLocale, ran.zone, currency);

  const words = reportWords(lang, store, ran.places, spec.dataset);
  const metricLabel = words.metric(spec.dataset, spec.metric);
  const table = reportTable(result, {
    groupLabel: (g) => words.group(spec.dataset, g),
    metricLabel,
    total: pdfWord(lang, "total"),
    keyText: words.keyText,
    keyCell: words.keyCell,
    valueText: (v) => valueText(spec.metric, v, lang, (n) => formats.money(n)),
  });
  const name = str(report.fields, "name") ?? "";
  const siteName = site ? (str(store.get("site", site)?.fields, "name") ?? "") : null;
  const filterCount = Object.values(ran.query.filters).reduce((n, v) => n + v.length, 0);
  const periodWord = words.period(spec.period.kind);
  const filters = [
    words.dataset(spec.dataset),
    periodWord,
    siteName ?? pdfWord(lang, "report_all_sites"),
    ...(filterCount > 0 ? [pdfWord(lang, "report_filters", { n: String(filterCount) })] : []),
  ].join(" · ");
  // Contracts §135.8: the KPI strip — the same report over the period before.
  const before = previousReportPeriod(spec.period, now, ran.zone);
  let previous: typeof result | null = null;
  if (before) {
    const prev = replicaReport(
      store,
      { ...spec, period: before },
      site,
      now,
      personId,
      input.allSitesZone,
    );
    previous = prev.result;
    if (!site) {
      const sites = ledSites(actor);
      previous = runReport(
        prev.facts.filter((f) => sites.has(f.site_id)),
        spec.group,
        spec.metric,
        prev.zoneOf,
      );
    }
  }
  const kpis = previous ? kpiTiles(lang, spec.metric, result, previous, formats) : null;

  // Contracts §135.7: the chart the builder shows, drawn above the table.
  const model = spec.chart === "table" ? null : chartModel(result);
  const chart = model
    ? printChart(model, spec.chart === "line" ? "line" : "bar", {
        category: (key) => words.keyText(model.axis, key),
        series: (key) =>
          key === OTHER_SERIES
            ? pdfWord(lang, "chart_other")
            : model.seriesGroup
              ? words.keyText(model.seriesGroup, key)
              : metricLabel,
        valueLabel: metricLabel,
      })
    : null;
  const last = table.columns.length - 1;
  const money = spec.metric.op !== "count" && spec.metric.field === "cost";
  const request: TableRequest = {
    ...(chart ? { chart } : {}),
    ...(kpis ? { kpis } : {}),
    list: "report",
    title: clip(name, TABLE_TITLE_MAX),
    filters: clip(filters, TABLE_FILTERS_MAX),
    columns: table.columns.map((label, i) =>
      i === last
        ? {
            label: clip(label, TABLE_CELL_MAX),
            align: "end" as const,
            numeric: true,
            ...(money ? { format: "money" as const } : {}),
          }
        : { label: clip(label, TABLE_CELL_MAX) },
    ),
    // The PDF holds what one file may (contracts §70.2); the CSV holds every row.
    rows: table.rows
      .slice(0, TABLE_MAX_ROWS)
      .map((row) => row.map((cell) => clip(cell, TABLE_CELL_MAX))),
  };
  const pdf = await tablePdf({
    table: request,
    lang,
    orgName: input.org.name,
    logo: input.org.logo,
    paper: paperFor(siteLocale),
    printedAt: formats.dateTime(now),
    printedBy: input.byName,
    now,
    theme: input.org.theme,
  });
  const csv = new TextEncoder().encode(reportCsvText(table));
  const attachments: EmailAttachment[] = [
    {
      filename: builderFileName(name, ran.range, ran.zone, now, "pdf"),
      contentType: "application/pdf",
      content: pdf,
    },
    {
      filename: builderFileName(name, ran.range, ran.zone, now, "csv"),
      contentType: "text/csv; charset=utf-8",
      content: csv,
    },
  ];

  const period = ran.range
    ? `${periodWord}: ${dayOf(ran.range.from, ran.zone)} – ${dayOf(ran.range.to - 1, ran.zone)}`
    : periodWord;
  const lines = [pdfWord(lang, "report_mail_body", { name, period })];
  if (input.copy) lines.push(pdfWord(lang, "report_mail_copy"));
  if (input.linkUrl) {
    lines.push("", `${input.linkUrl.replace(/\/+$/, "")}/reports/saved/${report.entity_id}`);
  }
  if (!input.copy) lines.push("", pdfWord(lang, "report_mail_why", { name: input.byName }));
  return {
    to: address,
    subject: pdfWord(lang, "report_mail_subject", { name }).replace(/[\r\n]+/g, " "),
    text: `${lines.join("\n")}\n`,
    attachments,
  };
}

// ----- the sweep -----

export interface ReportSchedulerOptions {
  db: () => SqliteDriver;
  store: () => ReportStore;
  clock: { now(): number };
  /** The email channel: whether it is on, and the queue. */
  email: () => { isOn(): boolean; queueMessage(message: OutgoingEmail): boolean };
  org: () => OrgForMail;
  linkUrl: () => string | null;
  log?: (message: string) => void;
}

export class ReportScheduler {
  private readonly opts: ReportSchedulerOptions;
  private readonly log: (message: string) => void;
  private running: Promise<number> | null = null;

  constructor(opts: ReportSchedulerOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
  }

  /** One sweep (one at a time): how many messages it queued. */
  run(): Promise<number> {
    if (this.running) return this.running;
    const run = this.sweep().finally(() => {
      this.running = null;
    });
    this.running = run;
    return run;
  }

  private personName(id: string): string {
    const s = this.opts.store().get("person", id);
    return s?.cls === "editable" ? (str(s.fields, "name") ?? "") : "";
  }

  private async sweep(): Promise<number> {
    const email = this.opts.email();
    // Contracts §91.3: nothing is sent without SMTP — and the run is not claimed, so it still
    // goes when the channel comes on within the catch-up window.
    if (!email.isOn()) return 0;
    const db = this.opts.db();
    const store = this.opts.store();
    const now = this.opts.clock.now();
    let queued = 0;
    for (const schedule of scheduleRows(db)) {
      const due = dueRun(ruleOf(schedule), schedule.updated_at, now);
      if (due === null) continue;
      const report = store.get("saved_report", schedule.report_id);
      if (!live(report)) continue;
      const id = reportSendingId(schedule.id, due);
      const claimed = db.run(
        "INSERT OR IGNORE INTO report_sending (id, schedule_id, due_at, sent_at, recipients) VALUES ($id, $schedule, $due, $now, 0)",
        { id, schedule: schedule.id, due, now },
      ).changes;
      if (claimed === 0) continue;
      let n = 0;
      for (const personId of schedule.recipients) {
        try {
          const message = await reportMail({
            store,
            report,
            personId,
            now: due,
            allSitesZone: schedule.timezone,
            org: this.opts.org(),
            byName: this.personName(schedule.created_by),
            linkUrl: this.opts.linkUrl(),
            copy: false,
          });
          if (message && email.queueMessage(message)) n += 1;
        } catch (err) {
          this.log(`report schedules: ${schedule.id} for ${personId} failed: ${String(err)}`);
        }
      }
      db.run("UPDATE report_sending SET recipients = $n WHERE id = $id", { n, id });
      queued += n;
    }
    return queued;
  }

  /**
   * A copy of the schedule's report for `personId` now (the form's «Send me a copy now»): not a
   * run, nothing claimed. `email_off` while the channel is off; `no_address` / `not_allowed` when
   * that person would get nothing.
   */
  async sendCopy(
    schedule: ReportScheduleRow,
    personId: string,
  ): Promise<{ ok: true; to: string } | { ok: false; error: "email_off" | "nothing_to_send" }> {
    const email = this.opts.email();
    if (!email.isOn()) return { ok: false, error: "email_off" };
    const store = this.opts.store();
    const report = store.get("saved_report", schedule.report_id);
    if (!live(report)) return { ok: false, error: "nothing_to_send" };
    const message = await reportMail({
      store,
      report,
      personId,
      now: this.opts.clock.now(),
      allSitesZone: schedule.timezone,
      org: this.opts.org(),
      byName: this.personName(personId),
      linkUrl: this.opts.linkUrl(),
      copy: true,
    });
    if (!message || !email.queueMessage(message)) return { ok: false, error: "nothing_to_send" };
    return { ok: true, to: message.to };
  }

  /** The schedule's next run after now and its latest run at or before now (the list). */
  runsOf(schedule: ReportScheduleRow): { next: number | null; previous: number | null } {
    const now = this.opts.clock.now();
    const rule = ruleOf(schedule);
    return { next: nextRun(rule, now), previous: previousRun(rule, now) };
  }
}
