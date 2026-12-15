// GL codes and budgets in the app (plan 6.1 П4; contracts §122), over the replica. The pure rules —
// the GL code of a cost, the fiscal year, spend, committed and the status of a budget — are
// `@lkup/schema`'s `budgets.ts`, the same code the server's `costs-by-gl` file is built with; this
// module reads the replica into them (`glLookupOf`, `spendInputOf`, `committedInputOf`), says what
// the forms offer (`glCodesInReach`), words a fiscal year (`fiscalYearLabel`), makes the soft notes
// of the purchase order page and of Add cost, and writes the tables of Reports → Budget.

import {
  type Actor,
  type BudgetLine,
  type BudgetRow,
  type BudgetStatus,
  budgetStatus,
  budgetWarnings,
  type CommittedLine,
  committedInputFrom,
  committedLines,
  fiscalStartMonthOf,
  fiscalYearOf,
  glLookupFrom,
  glOfPart,
  glOfWorkOrder,
  moneyText,
  pmZone,
  roleAt,
  roleAtLeast,
  type SpendLine,
  type StateSource,
  seesCosts,
  spendInputFrom,
  spendLines,
  type UsedLine,
  usedLines,
} from "@lkup/schema";
import type { ReportTable } from "@lkup/schema/report-data";
import type { EntityState, ReadableStore } from "@lkup/sync";
import { useMemo } from "react";
import { fieldString, useActor, useLive, useReplica, useStore } from "../sync/replica.ts";
import { useOrgSettings } from "./custom-fields.tsx";

// ----- the codes -----

/** A GL code as the forms and the lists read it. */
export interface GlCodeRow {
  id: string;
  /** Null = the whole organization. */
  site_id: string | null;
  code: string;
  name: string;
  active: boolean;
  deleted: boolean;
}

export interface GlCodeData {
  /** Every code of the replica, ordered by code. */
  all: GlCodeRow[];
  byId: Map<string, GlCodeRow>;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareGlCodes(a: GlCodeRow, b: GlCodeRow): number {
  return collator.compare(a.code, b.code) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** «6100 · Maintenance and repairs», the code alone while it has no name; empty for none. */
export function glCodeLabel(row: Pick<GlCodeRow, "code" | "name"> | undefined | null): string {
  if (!row) return "";
  return row.name ? `${row.code} · ${row.name}` : row.code;
}

/** The GL codes in the replica's view. */
export function useGlCodes(): GlCodeData {
  const states = useReplica("gl_code");
  return useMemo(() => {
    const all: GlCodeRow[] = [];
    for (const s of states) {
      if (s.cls !== "editable") continue;
      all.push({
        id: s.entity_id,
        site_id: fieldString(s, "site_id"),
        code: fieldString(s, "code") ?? "",
        name: fieldString(s, "name") ?? "",
        active: s.fields.active !== false,
        deleted: s.fields.deleted_at != null,
      });
    }
    all.sort(compareGlCodes);
    return { all, byId: new Map(all.map((c) => [c.id, c])) };
  }, [states]);
}

/**
 * The codes a form offers for a record of scope `siteId` (null = the organization: a category's):
 * active ones that are org-wide or of that site, and the current one even when inactive
 * (contracts §122.10). Never a deleted code (none is, but a replica may hold one).
 */
export function glCodesInReach(
  all: readonly GlCodeRow[],
  siteId: string | null,
  keepId: string | null = null,
): GlCodeRow[] {
  return all.filter((c) => {
    if (c.deleted) return false;
    const inReach = c.site_id === null || (siteId !== null && c.site_id === siteId);
    return inReach && (c.active || c.id === keepId);
  });
}

/** Whether a form has anything to offer: an active code in reach (contracts §122.10). */
export function hasActiveCodeInReach(all: readonly GlCodeRow[], siteId: string | null): boolean {
  return all.some(
    (c) =>
      !c.deleted && c.active && (c.site_id === null || (siteId !== null && c.site_id === siteId)),
  );
}

// ----- reading the replica -----

/** The replica's view as the pure adapters of `@lkup/schema` read it. */
export function storeSource(store: ReadableStore): StateSource {
  return {
    all: (entity) => store.scan(entity),
    get: (entity, id) => store.get(entity, id),
  };
}

/** The four lookups a GL code is resolved from, over the replica's view; null while there is none. */
export function useGlLookup() {
  const store = useStore();
  return useMemo(() => (store ? glLookupFrom(storeSource(store)) : null), [store]);
}

/** The month a fiscal year starts in (contracts §122.3): the organization's setting, else January. */
export function useFiscalStartMonth(): number {
  return fiscalStartMonthOf(useOrgSettings());
}

/** A site's IANA zone from the replica, else the device's. */
export function useSiteZone(siteId: string | null): string {
  const sites = useLive("site");
  const zone = siteId
    ? fieldString(
        sites.find((s) => s.entity_id === siteId),
        "timezone",
      )
    : null;
  return pmZone(zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
}

/**
 * A fiscal year as a person reads it (contracts §122.3): `2026` for a January start; the range with
 * the months for another — «Apr 2026 – Mar 2027».
 */
export function fiscalYearLabel(year: number, start: number, locale: string): string {
  if (start === 1) return String(year);
  const month = (y: number, m: number) =>
    new Intl.DateTimeFormat(locale, { month: "short", year: "numeric", timeZone: "UTC" }).format(
      new Date(Date.UTC(y, m, 1)),
    );
  return `${month(year, start - 1)} – ${month(year + 1, start - 2)}`;
}

/** The fiscal year that holds `now` on a zone's calendar. */
export function currentFiscalYear(now: number, timeZone: string, start: number): number {
  return fiscalYearOf(now, timeZone, start);
}

// ----- spend, committed, the status -----

/** What the reports and the notes read: spend, committed, the budgets and the codes' words. */
export interface BudgetData {
  spend: SpendLine[];
  /** The uses of parts, for the gap beside the budget (review M3). */
  used: UsedLine[];
  committed: CommittedLine[];
  budgets: BudgetRow[];
  codes: GlCodeData;
  codeOf(glId: string): string;
  /** A GL code of a work order's category / a part's category, for the notes. */
  glOfWorkOrder(woId: string | null): string | null;
  glOfPart(partId: string): string | null;
}

/** The live budget rows of a replica, in the shape `budgetStatus` reads. */
export function liveBudgetRows(states: Iterable<EntityState>): BudgetRow[] {
  const out: BudgetRow[] = [];
  for (const s of states) {
    if (s.cls !== "editable" || s.fields.deleted_at != null) continue;
    const site = fieldString(s, "site_id");
    const year = s.fields.year;
    const amount = s.fields.amount;
    if (!site || typeof year !== "number" || typeof amount !== "number") continue;
    out.push({
      id: s.entity_id,
      site_id: site,
      year,
      gl_code_id: fieldString(s, "gl_code_id"),
      amount,
    });
  }
  return out;
}

/**
 * Spend and committed over the replica (contracts §122.5, §122.6), the budgets and the codes. `enabled`
 * false answers null without reading a row: a page that needs the notes only when a budget exists
 * asks cheaply first.
 */
export function useBudgetData(enabled = true): BudgetData | null {
  const store = useStore();
  const codes = useGlCodes();
  const budgetStates = useReplica("budget");
  return useMemo(() => {
    if (!enabled || !store) return null;
    const source = storeSource(store);
    const lookup = glLookupFrom(source);
    const input = spendInputFrom(source, lookup);
    return {
      spend: spendLines(input),
      used: usedLines(input.movements),
      committed: committedLines(committedInputFrom(source, lookup)),
      budgets: liveBudgetRows(budgetStates),
      codes,
      codeOf: (id) => codes.byId.get(id)?.code ?? id,
      glOfWorkOrder: (woId) => glOfWorkOrder(woId, lookup),
      glOfPart: (partId) => glOfPart(partId, lookup),
    };
  }, [enabled, store, codes, budgetStates]);
}

/** The status of a site's budget for a fiscal year, from the data. */
export function statusOf(
  data: BudgetData,
  input: { siteId: string; year: number; timeZone: string; startMonth: number; now: number },
): BudgetStatus {
  return budgetStatus({
    ...input,
    budgets: data.budgets,
    spend: data.spend,
    used: data.used,
    committed: data.committed,
    codeOf: data.codeOf,
  });
}

/** Whether a site has any budget row for the year (the notes show only then). */
export function siteHasBudget(
  budgets: readonly BudgetRow[],
  siteId: string,
  year: number,
): boolean {
  return budgets.some((b) => b.site_id === siteId && b.year === year);
}

/**
 * The current fiscal year's status of one site, for the notes of the purchase order page and of Add
 * cost (contracts §122.12): null while there is no budget row for this year at the site, or the person
 * does not see costs there. Nothing is read from the replica until the cheap question is answered.
 */
export function useSiteBudget(siteId: string | null): {
  status: BudgetStatus;
  data: BudgetData;
  currency: string | null;
} | null {
  const actor = useActor();
  const sites = useLive("site");
  const budgetStates = useReplica("budget");
  const start = useFiscalStartMonth();
  const zone = useSiteZone(siteId);
  const year = fiscalYearOf(Date.now(), zone, start);
  const sees = actor !== null && siteId !== null && seesCosts(actor, siteId);
  const has = useMemo(
    () => siteId !== null && siteHasBudget(liveBudgetRows(budgetStates), siteId, year),
    [budgetStates, siteId, year],
  );
  const data = useBudgetData(sees && has);
  return useMemo(() => {
    if (!data || siteId === null) return null;
    const site = sites.find((s) => s.entity_id === siteId);
    return {
      status: statusOf(data, { siteId, year, timeZone: zone, startMonth: start, now: Date.now() }),
      data,
      currency: fieldString(site, "currency"),
    };
  }, [data, siteId, year, zone, start, sites]);
}

/** Whether the person sees costs at a site (contracts §118.5, §122.7): money only where it holds. */
export function useSeesCosts(siteId: string | null): boolean {
  const actor = useActor();
  return actor !== null && seesCosts(actor, siteId);
}

/** Whether the person may write budgets at a site (a manager there; contracts §122.7). */
export function mayWriteBudget(actor: Actor | null, siteId: string): boolean {
  return actor !== null && roleAtLeast(roleAt(actor, siteId), "manager");
}

/** The sites where the person may write budgets. */
export function budgetSites(actor: Actor | null): string[] {
  return actor ? actor.site_ids.filter((s) => mayWriteBudget(actor, s)) : [];
}

/**
 * Whether the person is an administrator (admin at some site; an admin is admin at every site of
 * theirs; nobody without a site). Contracts §122.7, review M4: they alone write an org-wide GL code
 * and map a category to one — both are resolved when a report is read, so one manager's change would
 * rewrite every site's spend history.
 */
export function mayMapGlCodes(actor: Actor | null): boolean {
  return actor?.site_ids.some((s) => roleAt(actor, s) === "admin") ?? false;
}

/**
 * The scopes in which the person may add a GL code (contracts §122.9): every site they manage, and the
 * whole organization (null) when they are an administrator. A code of a site is a manager's there; an
 * org-wide one only an administrator's.
 */
export function glCodeScopes(actor: Actor | null): Array<string | null> {
  const sites = budgetSites(actor);
  return mayMapGlCodes(actor) ? [null, ...sites] : sites;
}

// ----- the soft notes (contracts §122.12) -----

/** A note about an amount against the budget: what is left, of which line, and whether it is not enough. */
export interface BudgetNote {
  /** The code of the row the amount is judged against, or null for the site's total. */
  gl_code_id: string | null;
  remaining: number;
  over: boolean;
}

/**
 * The note of Add cost (contracts §122.12): against the code's row when it has one, else the site's
 * total; none while neither has a budget. Over when `budgetWarnings` says so (the code's row or the
 * total cannot hold the amount).
 */
export function costNote(
  status: BudgetStatus,
  glId: string | null,
  amount: number,
): BudgetNote | null {
  if (!(amount > 0)) return null;
  const line = glId === null ? undefined : status.byGl.find((l) => l.gl_code_id === glId);
  const own = line && line.budget !== null && line.remaining !== null ? line : null;
  const remaining = own ? own.remaining : status.total.remaining;
  if (remaining === null) return null;
  const over = budgetWarnings(status, new Map([[glId, amount]])).length > 0;
  return { gl_code_id: own ? glId : null, remaining, over };
}

/** What a purchase order would use: the priced lines' cost by the code each is booked to. */
export function poNeed(
  lines: ReadonlyArray<{ part_id: string; gl_code_id: string | null; cost: number | null }>,
  glOfPartId: (partId: string) => string | null,
): Map<string | null, number> {
  const need = new Map<string | null, number>();
  for (const l of lines) {
    if (l.cost === null) continue;
    const key = l.gl_code_id ?? glOfPartId(l.part_id);
    need.set(key, Math.round(((need.get(key) ?? 0) + l.cost) * 100) / 100);
  }
  return need;
}

// ----- the tables of Reports → Budget (contracts §122.11) -----

export interface BudgetByGlHeaders {
  code: string;
  name: string;
  budget: string;
  spent: string;
  committed: string;
  remaining: string;
  siteTotal: string;
  noGl: string;
  /** «Over by {amount}» for a negative remaining. */
  over: (amount: string) => string;
  /** «sum of GL budgets» beside a total made of the code rows. */
  sum: string;
  /** The text of a committed cell of a year that is not the current one. */
  none: string;
}

/** The plain money cell of a figure for a file: two decimals (`moneyText`), empty for none. */
const cell = (v: number | null): string => (v === null ? "" : moneyText(v));

/** How a figure reads on the screen and in the PDF (the site's currency); the files write `moneyText`. */
export type MoneyWords = (value: number) => string;

/**
 * «Budget by GL code» (contracts §122.11): GL code · Name · Budget · Spent · Committed · Remaining, a
 * row per `byGl` line then **Site total**. The screen shows money in the site's currency, «Over by
 * …» for a negative remaining and «—» for a committed that is not counted; the CSV and Excel write
 * plain numbers (§59.3) and nothing else in a number cell. `codeText` words a code id.
 */
export function budgetByGlTable(
  status: BudgetStatus,
  h: BudgetByGlHeaders,
  money: MoneyWords,
  codeText: (glId: string) => { code: string; name: string },
): ReportTable {
  const lines: Array<{ first: string; second: string; line: BudgetLine }> = [];
  for (const l of status.byGl) {
    const words = l.gl_code_id === null ? { code: h.noGl, name: "" } : codeText(l.gl_code_id);
    lines.push({ first: words.code, second: words.name, line: l });
  }
  lines.push({
    first: h.siteTotal,
    second: status.total.source === "sum" ? h.sum : "",
    line: status.total,
  });
  const columns = [h.code, h.name, h.budget, h.spent, h.committed, h.remaining];
  const shown = (v: number | null) => (v === null ? "" : money(v));
  const shownRemaining = (v: number | null): string =>
    v === null ? "" : v < 0 ? h.over(money(-v)) : money(v);
  return {
    columns,
    rows: lines.map(({ first, second, line }) => [
      first,
      second,
      shown(line.budget),
      money(line.spent),
      line.committed === null ? h.none : money(line.committed),
      shownRemaining(line.remaining),
    ]),
    csv: {
      columns,
      rows: lines.map(({ first, second, line }) => [
        first,
        second,
        cell(line.budget),
        moneyText(line.spent),
        cell(line.committed),
        cell(line.remaining),
      ]),
    },
  };
}

export interface BudgetByMonthHeaders {
  month: string;
  labour: string;
  other: string;
  parts: string;
  total: string;
  cumulative: string;
  /** The label of the last row. */
  yearTotal: string;
}

/** «Budget by month»: Month · Labour · Other costs · Parts received · Total · Cumulative, twelve rows and a total. */
export function budgetByMonthTable(
  status: BudgetStatus,
  h: BudgetByMonthHeaders,
  money: MoneyWords,
): ReportTable {
  const row = (
    label: string,
    m: { labour: number; other: number; parts: number; total: number },
    cumulative: number | null,
    fmt: (v: number) => string,
  ) => [
    label,
    fmt(m.labour),
    fmt(m.other),
    fmt(m.parts),
    fmt(m.total),
    cumulative === null ? "" : fmt(cumulative),
  ];
  const sum = (pick: (m: BudgetStatus["byMonth"][number]) => number) =>
    status.byMonth.reduce((n, m) => Math.round((n + pick(m)) * 100) / 100, 0);
  const totals = {
    labour: sum((m) => m.labour),
    other: sum((m) => m.other),
    parts: sum((m) => m.parts),
    total: sum((m) => m.total),
  };
  const columns = [h.month, h.labour, h.other, h.parts, h.total, h.cumulative];
  const body = (fmt: (v: number) => string) => [
    ...status.byMonth.map((m) => row(m.month, m, m.cumulative, fmt)),
    row(h.yearTotal, totals, null, fmt),
  ];
  return { columns, rows: body(money), csv: { columns, rows: body(moneyText) } };
}

/** One site's line of «Budget by site». */
export interface BudgetSiteLine {
  site: string;
  currency: string;
  status: BudgetStatus;
}

export interface BudgetBySiteHeaders {
  site: string;
  currency: string;
  budget: string;
  spent: string;
  committed: string;
  remaining: string;
  /** «Total ({currency})». */
  total: (currency: string) => string;
  none: string;
  over: (amount: string) => string;
}

/**
 * «Budget by site» (contracts §122.11): Site · Currency · Budget · Spent · Committed · Remaining per site
 * where costs are seen, then **Total ({currency})** per currency — never a sum across currencies.
 * `money(currency)` words a figure in that currency. A total row is the sites that HAVE a budget, so it
 * adds up — Remaining = Budget − Spent − Committed; what the sites without one spent is in
 * `unbudgetedSpend` (review L3 of §122).
 */
export function budgetBySiteTable(
  lines: readonly BudgetSiteLine[],
  h: BudgetBySiteHeaders,
  money: (currency: string) => MoneyWords,
): ReportTable {
  const rows: string[][] = [];
  const csvRows: string[][] = [];
  type Sum = {
    budget: number | null;
    spent: number;
    committed: number | null;
    remaining: number | null;
  };
  const line = (label: string, currency: string, t: Sum) => {
    const fmt = money(currency);
    const shown = (v: number | null) => (v === null ? "" : fmt(v));
    rows.push([
      label,
      currency,
      shown(t.budget),
      fmt(t.spent),
      t.committed === null ? h.none : fmt(t.committed),
      t.remaining === null ? "" : t.remaining < 0 ? h.over(fmt(-t.remaining)) : fmt(t.remaining),
    ]);
    csvRows.push([
      label,
      currency,
      cell(t.budget),
      moneyText(t.spent),
      cell(t.committed),
      cell(t.remaining),
    ]);
  };
  const byCurrency = new Map<string, Sum>();
  const add = (a: number | null, b: number | null): number | null =>
    a === null && b === null ? null : Math.round(((a ?? 0) + (b ?? 0)) * 100) / 100;
  for (const { site, currency, status } of lines) {
    const t = status.total;
    line(site, currency, t);
    const sum = byCurrency.get(currency) ?? {
      budget: null,
      spent: 0,
      committed: null,
      remaining: null,
    };
    byCurrency.set(currency, sum);
    // only a site with a budget is in the total: the row then adds up
    if (t.budget === null) continue;
    sum.budget = add(sum.budget, t.budget);
    sum.spent = Math.round((sum.spent + t.spent) * 100) / 100;
    sum.committed = add(sum.committed, t.committed);
  }
  for (const sum of byCurrency.values()) {
    sum.remaining =
      sum.budget === null
        ? null
        : Math.round((sum.budget - sum.spent - (sum.committed ?? 0)) * 100) / 100;
  }
  for (const [currency, sum] of [...byCurrency].sort((a, b) => a[0].localeCompare(b[0]))) {
    line(h.total(currency), currency, sum);
  }
  const columns = [h.site, h.currency, h.budget, h.spent, h.committed, h.remaining];
  return { columns, rows, csv: { columns, rows: csvRows } };
}

/**
 * What the sites without a budget spent in the year, by site, for the note under «Budget by site»
 * (review L3): they are in no total row. Sites with nothing spent are left out.
 */
export function unbudgetedSpend(
  lines: readonly BudgetSiteLine[],
): Array<{ site: string; currency: string; spent: number }> {
  return lines
    .filter((l) => l.status.total.budget === null && l.status.total.spent > 0)
    .map((l) => ({ site: l.site, currency: l.currency, spent: l.status.total.spent }));
}

/** The file name of a budget CSV: `lkup-budget-by-gl-main-site-2026.csv` (a site's name made safe). */
export function budgetFileName(
  block: "by-gl" | "by-month" | "by-site",
  site: string | null,
  year: number,
): string {
  const safe = (site ?? "")
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return `lkup-budget-${block}${block === "by-site" || safe === "" ? "" : `-${safe}`}-${year}.csv`;
}
