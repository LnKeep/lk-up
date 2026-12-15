// GL codes and budgets (plan 6.1 П4; contracts §122), pure: the GL code of a cost, the fiscal year,
// spend (what the plant has paid), committed (what approved purchase orders still bring) and the
// status of a site's budget for a year. Plain rows in, numbers out; shared by the web's Reports →
// Budget, its notes on the purchase order page and on Add cost, and the server's `costs-by-gl`
// export — so the screen and the file add up to the same figures. Money is rounded to cents once, at
// the end of each sum.

import { isPartsUse, laborCost, roundMoney } from "./labor.ts";
import { lineCost } from "./money.ts";
import { instantOf, pmZone, wallOf } from "./pm.ts";
import { PO_RECEIVABLE_STATUSES, poRemaining, receivedByLine } from "./purchasing.ts";

// ----- 122.3 the fiscal year -----

/** A fiscal year starts in January unless an administrator picked another month (contracts §122.3). */
export const FISCAL_START_MONTH_DEFAULT = 1;

/**
 * The month a fiscal year starts in (contracts §122.3): `settings.fiscal_year_start_month` when it
 * is an integer 1–12, else January. The one reading of the key.
 */
export function fiscalStartMonthOf(settings: unknown): number {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    return FISCAL_START_MONTH_DEFAULT;
  }
  const value = (settings as Record<string, unknown>).fiscal_year_start_month;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 12
    ? value
    : FISCAL_START_MONTH_DEFAULT;
}

/**
 * The fiscal year an instant falls in, on a site's calendar (contracts §122.3). A year is named by
 * the calendar year it **starts** in: with an April start, March 2027 is fiscal year 2026.
 */
export function fiscalYearOf(ms: number, timeZone: string, start: number): number {
  const w = wallOf(ms, pmZone(timeZone));
  return w.mo >= start ? w.y : w.y - 1;
}

/** The instant day 1 of month `mo` of calendar year `y` begins on the zone's wall clock. */
function monthStart(y: number, mo: number, zone: string): number {
  return instantOf({ y, mo, d: 1, h: 0, mi: 0, s: 0, ms: 0 }, zone);
}

/**
 * The half-open range `[from, to)` of a fiscal year (contracts §122.3): day 1 of the start month in
 * `year` to day 1 of the start month in `year + 1`, at 00:00 on the site's wall clock.
 */
export function fiscalYearRange(
  year: number,
  timeZone: string,
  start: number,
): { from: number; to: number } {
  const zone = pmZone(timeZone);
  return { from: monthStart(year, start, zone), to: monthStart(year + 1, start, zone) };
}

/** One month of a fiscal year: `key` `YYYY-MM` is the calendar month, `[from, to)` its instants. */
export interface FiscalMonth {
  key: string;
  from: number;
  to: number;
}

/** The twelve months of a fiscal year in order; consecutive, they tile `fiscalYearRange`. */
export function fiscalMonths(year: number, timeZone: string, start: number): FiscalMonth[] {
  const zone = pmZone(timeZone);
  const months: FiscalMonth[] = [];
  for (let i = 0; i < 12; i++) {
    const index = year * 12 + (start - 1) + i;
    const y = Math.floor(index / 12);
    const mo = index - y * 12 + 1;
    const next = index + 1;
    const ny = Math.floor(next / 12);
    months.push({
      key: `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}`,
      from: monthStart(y, mo, zone),
      to: monthStart(ny, next - ny * 12 + 1, zone),
    });
  }
  return months;
}

// ----- 122.2 the GL code of a cost -----

/** What the GL code of a cost is resolved from: four lookups over the rows of the replica or the view. */
export interface GlLookup {
  /** A category's GL code (a deleted category too); null = none or unknown. */
  categoryGl(categoryId: string): string | null;
  /** A work order's category (a deleted work order too); null = none or unknown. */
  workOrderCategory(woId: string): string | null;
  /** A part's category; null = none or unknown. */
  partCategory(partId: string): string | null;
  /** A purchase order line's own override; an unknown line → null. */
  poLineGl(lineId: string): string | null;
}

/** The cost whose GL code is asked for (contracts §122.2). */
export type GlSource =
  | { kind: "labour"; work_order_id: string }
  | { kind: "other"; work_order_id: string; gl_code_id: string | null }
  | {
      kind: "movement";
      reason: string;
      part_id: string;
      work_order_id: string | null;
      po_line_id: string | null;
    };

/** The GL code of a work order's category; null without a work order, a category or a code. */
export function glOfWorkOrder(woId: string | null, l: GlLookup): string | null {
  if (woId === null) return null;
  const category = l.workOrderCategory(woId);
  return category === null ? null : l.categoryGl(category);
}

/** The GL code of a part's category; null without a category or a code. */
export function glOfPart(partId: string, l: GlLookup): string | null {
  const category = l.partCategory(partId);
  return category === null ? null : l.categoryGl(category);
}

/**
 * The GL code of a cost (contracts §122.2), the first non-null of: **labour** → the work order's;
 * **other** → its own override, the work order's; a **receipt** → its purchase order line's override,
 * the part's; **consumption** and **return** → the work order's (when named), the part's; any other
 * movement → the part's. Resolved when read: re-mapping a category moves the costs already recorded.
 */
export function glCodeOf(source: GlSource, l: GlLookup): string | null {
  switch (source.kind) {
    case "labour":
      return glOfWorkOrder(source.work_order_id, l);
    case "other":
      return source.gl_code_id ?? glOfWorkOrder(source.work_order_id, l);
    case "movement": {
      if (source.reason === "receipt") {
        return (
          (source.po_line_id === null ? null : l.poLineGl(source.po_line_id)) ??
          glOfPart(source.part_id, l)
        );
      }
      if (source.reason === "consumption" || source.reason === "return") {
        return glOfWorkOrder(source.work_order_id, l) ?? glOfPart(source.part_id, l);
      }
      return glOfPart(source.part_id, l);
    }
  }
}

// ----- 122.5 spend -----

/**
 * Contracts §122.5, Decision 4 — the default the owner may change: WHEN a part counts as spend.
 * Today it is when the part is **received**: every live `receipt` movement, with or without a purchase
 * order line, is one spend line, and no other movement is (a use only moves value out of stock that
 * was counted when it arrived, so counting both would count a part twice). `isPartsSpend` is the one
 * function that says which movements count; `spendLines` asks nothing else. A later «count at use» —
 * consumption minus returns, purchase orders outside the budget and no committed (`committedLines`) —
 * or a per-site switch changes this constant, this function and `committedLines`, and nothing else.
 */
export const PARTS_SPEND_AT = "receipt" as const;

/** Whether a movement of this reason is parts spend (contracts §122.5, Decision 4). */
export function isPartsSpend(reason: unknown): boolean {
  return reason === PARTS_SPEND_AT;
}

/**
 * The note of the stock a plant already had when it imported its parts (contracts §35, §122.5). The
 * parts import writes it on a positive `adjustment` — stock on hand is not something bought this
 * year — and builds before 0.18 wrote it on a `receipt`. The one literal, shared by the import and by
 * the rule that skips those old receipts.
 */
export const OPENING_STOCK_NOTE = "Opening stock";

/**
 * Whether a movement is the legacy form of an opening stock (contracts §122.5): a `receipt` that names
 * no purchase order line and whose note is exactly `OPENING_STOCK_NOTE`. Such a row is stock, not
 * spend. A receipt from a purchase order, or one with any other note, is spend.
 */
export function isLegacyOpeningStock(m: {
  reason: unknown;
  po_line_id: string | null;
  note?: string | null;
}): boolean {
  return m.reason === PARTS_SPEND_AT && m.po_line_id === null && m.note === OPENING_STOCK_NOTE;
}

/** A labour entry as spend reads it; `live` = neither retracted nor a retract (`countsAsCost`). */
export interface SpendLabourRow {
  id: string;
  site_id: string;
  work_order_id: string;
  minutes: number;
  rate_at: number | null;
  /** The day worked (the start of that day in the site's zone). */
  worked_on: number;
  live: boolean;
}

/** An additional cost as spend reads it. */
export interface SpendCostRow {
  id: string;
  site_id: string;
  work_order_id: string;
  amount: number;
  at: number;
  /** The row's own override of the GL code. */
  gl_code_id: string | null;
  live: boolean;
}

/** A stock movement as spend and committed read it; `live` = neither retracted nor a retract. */
export interface SpendMovementRow {
  id: string;
  site_id: string;
  part_id: string;
  reason: string;
  delta: number;
  unit_cost_at: number | null;
  at: number;
  work_order_id: string | null;
  po_line_id: string | null;
  /** The movement's note; only the opening-stock literal matters (`isLegacyOpeningStock`). */
  note?: string | null;
  live: boolean;
}

export interface SpendInput {
  labour: Iterable<SpendLabourRow>;
  costs: Iterable<SpendCostRow>;
  movements: Iterable<SpendMovementRow>;
  lookup: GlLookup;
}

/** One line of spend (contracts §122.5): what the plant paid, on a day, booked to a GL code or none. */
export interface SpendLine {
  source: "labor_entry" | "additional_cost" | "inventory_movement";
  id: string;
  site_id: string;
  kind: "labour" | "other" | "parts";
  /** Labour: `worked_on`; else `at`. */
  at: number;
  /** Null: no `rate_at` / no `unit_cost_at` — the line counts, its value is not known. */
  amount: number | null;
  gl_code_id: string | null;
  work_order_id: string | null;
  po_line_id: string | null;
  part_id: string | null;
  /** Labour: minutes; parts: delta. */
  quantity: number | null;
}

/**
 * The spend lines of live rows (contracts §122.5): every live labour entry
 * (`laborCost(minutes, rate_at)`), additional cost (`amount`) and receipt
 * (`lineCost(delta, unit_cost_at)`), whatever the work order's status, even deleted since. Retracted
 * rows and retract rows are not live and give nothing; neither do the movements of every other reason,
 * nor an old opening stock (`isLegacyOpeningStock`: stock on hand, not a purchase).
 */
export function spendLines(input: SpendInput): SpendLine[] {
  const { lookup } = input;
  const out: SpendLine[] = [];
  for (const row of input.labour) {
    if (!row.live || !Number.isFinite(row.minutes)) continue;
    out.push({
      source: "labor_entry",
      id: row.id,
      site_id: row.site_id,
      kind: "labour",
      at: row.worked_on,
      amount: laborCost(row.minutes, row.rate_at),
      gl_code_id: glCodeOf({ kind: "labour", work_order_id: row.work_order_id }, lookup),
      work_order_id: row.work_order_id,
      po_line_id: null,
      part_id: null,
      quantity: row.minutes,
    });
  }
  for (const row of input.costs) {
    if (!row.live || !Number.isFinite(row.amount)) continue;
    out.push({
      source: "additional_cost",
      id: row.id,
      site_id: row.site_id,
      kind: "other",
      at: row.at,
      amount: row.amount,
      gl_code_id: glCodeOf(
        { kind: "other", work_order_id: row.work_order_id, gl_code_id: row.gl_code_id },
        lookup,
      ),
      work_order_id: row.work_order_id,
      po_line_id: null,
      part_id: null,
      quantity: null,
    });
  }
  for (const row of input.movements) {
    if (!row.live || !isPartsSpend(row.reason) || !Number.isFinite(row.delta)) continue;
    if (isLegacyOpeningStock({ ...row, note: row.note ?? null })) continue;
    out.push({
      source: "inventory_movement",
      id: row.id,
      site_id: row.site_id,
      kind: "parts",
      at: row.at,
      amount:
        row.unit_cost_at === null || !Number.isFinite(row.unit_cost_at)
          ? null
          : lineCost(row.delta, row.unit_cost_at),
      gl_code_id: glCodeOf(
        {
          kind: "movement",
          reason: row.reason,
          part_id: row.part_id,
          work_order_id: row.work_order_id,
          po_line_id: row.po_line_id,
        },
        lookup,
      ),
      work_order_id: row.work_order_id,
      po_line_id: row.po_line_id,
      part_id: row.part_id,
      quantity: row.delta,
    });
  }
  return out;
}

// ----- 122.6 parts used (the gap beside the budget, review M3) -----

/**
 * A use of a part as the gap beside the budget reads it: a live consumption (value used) or return
 * (value given back, negative). `amount` is `lineCost(−delta, unit_cost_at)`, the figure the work
 * order's card shows (§40); null without a `unit_cost_at` — the value is not known and is not guessed.
 */
export interface UsedLine {
  id: string;
  site_id: string;
  part_id: string;
  at: number;
  amount: number | null;
}

/** The uses of parts among the movements (contracts §122.6): live consumptions and returns. */
export function usedLines(movements: Iterable<SpendMovementRow>): UsedLine[] {
  const out: UsedLine[] = [];
  for (const m of movements) {
    if (!m.live || !isPartsUse(m.reason) || !Number.isFinite(m.delta)) continue;
    out.push({
      id: m.id,
      site_id: m.site_id,
      part_id: m.part_id,
      at: m.at,
      amount:
        m.unit_cost_at === null || !Number.isFinite(m.unit_cost_at)
          ? null
          : lineCost(-m.delta, m.unit_cost_at),
    });
  }
  return out;
}

// ----- 122.6 committed -----

/** A purchase order as committed reads it; `live` = not deleted. */
export interface CommittedOrderRow {
  id: string;
  status: string;
  live: boolean;
}

/** A purchase order line as committed reads it; `live` = not deleted. */
export interface CommittedLineRow {
  id: string;
  site_id: string;
  purchase_order_id: string;
  part_id: string;
  qty: number;
  unit_price: number | null;
  /** The line's own override of the GL code. */
  gl_code_id: string | null;
  live: boolean;
}

export interface CommittedInput {
  orders: Iterable<CommittedOrderRow>;
  lines: Iterable<CommittedLineRow>;
  /** The stock movements; only the live receipts naming a line count (`receivedByLine`). */
  movements: Iterable<SpendMovementRow>;
  lookup: GlLookup;
}

/** What one purchase order line still brings (contracts §122.6). */
export interface CommittedLine {
  line_id: string;
  purchase_order_id: string;
  site_id: string;
  part_id: string;
  /**
   * The quantity still to come, ≥ 0: 0 only for a line received in full whose receipts, each worth
   * `lineCost(delta, price)` to the cent, add up to a cent less than the line (`amount` > 0).
   */
  open: number;
  /**
   * What the line still brings: `lineCost(qty, unit_price)` minus the value received against it
   * (each live receipt `lineCost(delta, unit_cost_at)`), floored at 0, so spent + committed on the line
   * is the larger of its value and the value received. Each receipt is rounded to the cent on its own,
   * so the received value can differ from the line's by a rounding, at most ⌊(n + 1) / 2⌋ cents for n
   * receipts, either way (review L1). Null without a price.
   */
  amount: number | null;
  gl_code_id: string | null;
}

/**
 * The committed lines (contracts §122.6): per live line of a live purchase order in
 * `PO_RECEIVABLE_STATUSES` (approved, sent, partly received) what is still to come now — the line's
 * value `lineCost(qty, price)` minus the value of the live receipts naming it (each `lineCost(delta,
 * unit_cost_at)`, the line's price when the receipt has none), floored at 0 (review L1: a receipt
 * moves its own value, rounded to the cent, from committed to spent — see `CommittedLine.amount`). The line
 * is listed while quantity is open or a cent of its value is; a line with no price is listed with no
 * known amount while quantity is open. Drafts and submitted orders commit nothing.
 */
export function committedLines(input: CommittedInput): CommittedLine[] {
  const open = new Set<string>();
  for (const order of input.orders) {
    if (order.live && (PO_RECEIVABLE_STATUSES as ReadonlySet<string>).has(order.status)) {
      open.add(order.id);
    }
  }
  const lines = [...input.lines];
  const receipts = [...input.movements].filter((m) => m.live && isPartsSpend(m.reason));
  const received = receivedByLine(
    receipts.map((m) => ({ po_line_id: m.po_line_id, reason: m.reason, delta: m.delta })),
  );
  const priceOf = new Map<string, number>();
  for (const line of lines) {
    if (line.unit_price !== null && Number.isFinite(line.unit_price)) {
      priceOf.set(line.id, line.unit_price);
    }
  }
  // The value received against each line: every receipt to the cent, as spend counts it.
  const receivedValue = new Map<string, number>();
  for (const m of receipts) {
    if (m.po_line_id === null || !Number.isFinite(m.delta)) continue;
    const price =
      m.unit_cost_at !== null && Number.isFinite(m.unit_cost_at)
        ? m.unit_cost_at
        : priceOf.get(m.po_line_id);
    if (price === undefined) continue;
    receivedValue.set(
      m.po_line_id,
      (receivedValue.get(m.po_line_id) ?? 0) + lineCost(m.delta, price),
    );
  }
  const out: CommittedLine[] = [];
  for (const line of lines) {
    if (!line.live || !open.has(line.purchase_order_id) || !Number.isFinite(line.qty)) continue;
    const remaining = poRemaining(line.qty, received.get(line.id) ?? 0);
    const price = priceOf.get(line.id);
    const amount =
      price === undefined
        ? null
        : Math.max(0, roundMoney(lineCost(line.qty, price) - (receivedValue.get(line.id) ?? 0)));
    // listed while quantity is open — or, for a priced line received in full, while a cent of its value is
    if (remaining <= 0 && !(amount !== null && amount > 0)) continue;
    out.push({
      line_id: line.id,
      purchase_order_id: line.purchase_order_id,
      site_id: line.site_id,
      part_id: line.part_id,
      open: remaining,
      amount,
      gl_code_id: line.gl_code_id ?? glOfPart(line.part_id, input.lookup),
    });
  }
  return out;
}

// ----- the rows, read from states (the replica of a device, the server's view) -----

/** A record as the adapters read it: an editable record, or an appended row with `retracted_by`. */
export interface StateLike {
  cls: string;
  entity_id: string;
  fields: Readonly<Record<string, unknown>>;
  retracted_by?: string | null;
}

/**
 * Where the adapters read from: every state of an entity (deleted and retracted ones too) and one by
 * id. The web's replica view and the server's `ExportView` both fit it, so the screen and the file are
 * built by the same code and add up to the same figures.
 */
export interface StateSource {
  all(entity: string): Iterable<StateLike>;
  get(entity: string, id: string): StateLike | undefined;
}

const text = (fields: Readonly<Record<string, unknown>>, key: string): string | null => {
  const v = fields[key];
  return typeof v === "string" && v !== "" ? v : null;
};
const number = (fields: Readonly<Record<string, unknown>>, key: string): number | null => {
  const v = fields[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

/** An appended row that counts: neither retracted nor itself a retract (`countsAsCost`, `isLiveMovement`). */
function liveRow(s: StateLike): boolean {
  return s.cls === "row" && (s.retracted_by ?? null) === null && !s.fields.retracts;
}

/**
 * The four lookups a GL code is resolved from, over a source (contracts §122.2): deleted records
 * answer too; a record the source does not hold answers none.
 */
export function glLookupFrom(source: StateSource): GlLookup {
  const link = (entity: string, id: string, key: string): string | null => {
    const s = source.get(entity, id);
    return s ? text(s.fields, key) : null;
  };
  return {
    categoryGl: (id) => link("category", id, "gl_code_id"),
    workOrderCategory: (id) => link("work_order", id, "category_id"),
    partCategory: (id) => link("part", id, "category_id"),
    poLineGl: (id) => link("purchase_order_line", id, "gl_code_id"),
  };
}

/**
 * The plain rows `spendLines` reads (contracts §122.5): every labour entry, additional cost and stock
 * movement of the source, each with whether it is live. A row missing a field the lines need is left
 * out.
 */
export function spendInputFrom(
  source: StateSource,
  lookup: GlLookup = glLookupFrom(source),
): SpendInput {
  const labour: SpendLabourRow[] = [];
  const costs: SpendCostRow[] = [];
  const movements: SpendMovementRow[] = [];
  for (const s of source.all("labor_entry")) {
    const site = text(s.fields, "site_id");
    const wo = text(s.fields, "work_order_id");
    const minutes = number(s.fields, "minutes");
    const day = number(s.fields, "worked_on") ?? number(s.fields, "at");
    if (s.cls !== "row" || !site || !wo || minutes === null || day === null) continue;
    labour.push({
      id: s.entity_id,
      site_id: site,
      work_order_id: wo,
      minutes,
      rate_at: number(s.fields, "rate_at"),
      worked_on: day,
      live: liveRow(s),
    });
  }
  for (const s of source.all("additional_cost")) {
    const site = text(s.fields, "site_id");
    const wo = text(s.fields, "work_order_id");
    const amount = number(s.fields, "amount");
    const at = number(s.fields, "at");
    if (s.cls !== "row" || !site || !wo || amount === null || at === null) continue;
    costs.push({
      id: s.entity_id,
      site_id: site,
      work_order_id: wo,
      amount,
      at,
      gl_code_id: text(s.fields, "gl_code_id"),
      live: liveRow(s),
    });
  }
  for (const s of source.all("inventory_movement")) {
    const site = text(s.fields, "site_id");
    const part = text(s.fields, "part_id");
    const reason = text(s.fields, "reason");
    const delta = number(s.fields, "delta");
    const at = number(s.fields, "at");
    if (s.cls !== "row" || !site || !part || !reason || delta === null || at === null) continue;
    movements.push({
      id: s.entity_id,
      site_id: site,
      part_id: part,
      reason,
      delta,
      unit_cost_at: number(s.fields, "unit_cost_at"),
      at,
      work_order_id: text(s.fields, "work_order_id"),
      po_line_id: text(s.fields, "po_line_id"),
      note: text(s.fields, "note"),
      live: liveRow(s),
    });
  }
  return { labour, costs, movements, lookup };
}

/** The plain rows `committedLines` reads (contracts §122.6): purchase orders, their lines, the movements. */
export function committedInputFrom(
  source: StateSource,
  lookup: GlLookup = glLookupFrom(source),
): CommittedInput {
  const orders: CommittedOrderRow[] = [];
  for (const s of source.all("purchase_order")) {
    if (s.cls !== "editable") continue;
    orders.push({
      id: s.entity_id,
      status: text(s.fields, "status") ?? "draft",
      live: s.fields.deleted_at == null,
    });
  }
  const lines: CommittedLineRow[] = [];
  for (const s of source.all("purchase_order_line")) {
    const site = text(s.fields, "site_id");
    const po = text(s.fields, "purchase_order_id");
    const part = text(s.fields, "part_id");
    const qty = number(s.fields, "qty");
    if (s.cls !== "editable" || !site || !po || !part || qty === null) continue;
    lines.push({
      id: s.entity_id,
      site_id: site,
      purchase_order_id: po,
      part_id: part,
      qty,
      unit_price: number(s.fields, "unit_price"),
      gl_code_id: text(s.fields, "gl_code_id"),
      live: s.fields.deleted_at == null,
    });
  }
  return { orders, lines, movements: spendInputFrom(source, lookup).movements, lookup };
}

// ----- 122.4, 122.6 the budget and its status -----

/** A live budget row (contracts §122.4); `gl_code_id` null is the site's total. */
export interface BudgetRow {
  id: string;
  site_id: string;
  year: number;
  gl_code_id: string | null;
  amount: number;
}

/** One line of the status: a GL code (null: no GL code), what was budgeted, spent and committed. */
export interface BudgetLine {
  gl_code_id: string | null;
  /** The code's budget row; null without one. */
  budget: number | null;
  spent: number;
  /** What approved orders still bring; null for a year that is not the current one. */
  committed: number | null;
  /** `budget − spent − (committed ?? 0)`; null without a budget. */
  remaining: number | null;
}

export interface BudgetStatus {
  year: number;
  from: number;
  to: number;
  /** The year holding `now` on the site's calendar: only then does committed count. */
  current: boolean;
  /** The site's total: its total row, else the sum of its GL rows, else none. */
  total: BudgetLine & { source: "site" | "sum" | null };
  /** The codes with a row, spend or committed, by code; «No GL code» (null) last when it has any. */
  byGl: BudgetLine[];
  byMonth: Array<{
    month: string;
    labour: number;
    other: number;
    parts: number;
    total: number;
    cumulative: number;
  }>;
  /**
   * Lines counted whose value is not known, and — `used_not_received`, an amount in the site's
   * currency — the value of parts USED at the site in the year that the budget never counted because
   * they were not received here: per part, the value used (consumption minus returns, at `unit_cost_at`)
   * minus the value received in the year (its spend lines), floored at 0, summed (review M3).
   */
  gaps: {
    no_rate: number;
    no_unit_cost: number;
    committed_no_price: number;
    used_not_received: number;
  };
  /** A total row, and GL rows adding up to more than it. */
  over_total: boolean;
}

export interface BudgetStatusInput {
  siteId: string;
  year: number;
  timeZone: string;
  startMonth: number;
  now: number;
  budgets: Iterable<BudgetRow>;
  spend: Iterable<SpendLine>;
  committed: Iterable<CommittedLine>;
  /** The uses of parts (`usedLines`); absent = none, and `gaps.used_not_received` is 0. */
  used?: Iterable<UsedLine>;
  /** A GL code's code text, to order the lines by it. */
  codeOf(glId: string): string;
}

interface LineSums {
  hasSpend: boolean;
  hasCommitted: boolean;
  spent: number;
  committed: number;
}

const codeCollator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/**
 * A site's budget against what was spent for one fiscal year (contracts §122.6). spent = Σ known
 * amounts of the site's lines in `[from, to)`; committed = the current year's Σ of the site's known
 * committed amounts, null for another year; remaining = `budget − spent − (committed ?? 0)`, null
 * without a budget; each sum rounded to the cent once.
 */
export function budgetStatus(input: BudgetStatusInput): BudgetStatus {
  const { siteId, year } = input;
  const { from, to } = fiscalYearRange(year, input.timeZone, input.startMonth);
  const current = input.now >= from && input.now < to;

  // The budget rows of this site and year, one per key (the lowest id if a duplicate slipped in).
  const rows = new Map<string | null, BudgetRow>();
  for (const b of input.budgets) {
    if (b.site_id !== siteId || b.year !== year || !Number.isFinite(b.amount)) continue;
    const key = b.gl_code_id ?? null;
    const had = rows.get(key);
    if (had === undefined || b.id < had.id) rows.set(key, b);
  }

  const sums = new Map<string | null, LineSums>();
  const sumsOf = (key: string | null): LineSums => {
    let s = sums.get(key);
    if (s === undefined) {
      s = { hasSpend: false, hasCommitted: false, spent: 0, committed: 0 };
      sums.set(key, s);
    }
    return s;
  };
  let spent = 0;
  let committed = 0;
  const gaps = { no_rate: 0, no_unit_cost: 0, committed_no_price: 0, used_not_received: 0 };
  // per part, the value received in the year (spend lines of parts, known amounts)
  const receivedValue = new Map<string, number>();
  const months = fiscalMonths(year, input.timeZone, input.startMonth);
  const perMonth = months.map(() => ({ labour: 0, other: 0, parts: 0 }));
  for (const line of input.spend) {
    if (line.site_id !== siteId || line.at < from || line.at >= to) continue;
    const s = sumsOf(line.gl_code_id);
    s.hasSpend = true;
    if (line.amount === null) {
      if (line.kind === "labour") gaps.no_rate += 1;
      else if (line.kind === "parts") gaps.no_unit_cost += 1;
      continue;
    }
    s.spent += line.amount;
    spent += line.amount;
    if (line.kind === "parts" && line.part_id !== null) {
      receivedValue.set(line.part_id, (receivedValue.get(line.part_id) ?? 0) + line.amount);
    }
    const m = months.findIndex((month) => line.at >= month.from && line.at < month.to);
    const bucket = perMonth[m];
    if (bucket) bucket[line.kind] += line.amount;
  }
  if (current) {
    for (const line of input.committed) {
      if (line.site_id !== siteId) continue;
      const s = sumsOf(line.gl_code_id);
      s.hasCommitted = true;
      if (line.amount === null) {
        gaps.committed_no_price += 1;
        continue;
      }
      s.committed += line.amount;
      committed += line.amount;
    }
  }

  // Parts used here in the year that were never received here: per part, used − received, floored at 0.
  const usedValue = new Map<string, number>();
  for (const line of input.used ?? []) {
    if (line.site_id !== siteId || line.at < from || line.at >= to || line.amount === null)
      continue;
    usedValue.set(line.part_id, (usedValue.get(line.part_id) ?? 0) + line.amount);
  }
  let missing = 0;
  for (const [part, used] of usedValue) {
    missing += Math.max(0, roundMoney(roundMoney(used) - roundMoney(receivedValue.get(part) ?? 0)));
  }
  gaps.used_not_received = roundMoney(missing);

  const lineOf = (key: string | null, budget: number | null): BudgetLine => {
    const s = sums.get(key);
    const lineSpent = roundMoney(s?.spent ?? 0);
    const lineCommitted = current ? roundMoney(s?.committed ?? 0) : null;
    return {
      gl_code_id: key,
      budget,
      spent: lineSpent,
      committed: lineCommitted,
      remaining: budget === null ? null : roundMoney(budget - lineSpent - (lineCommitted ?? 0)),
    };
  };

  // The total: its row, else the sum of the code rows, else none.
  const totalRow = rows.get(null);
  let glRowsSum = 0;
  let glRows = 0;
  for (const [key, row] of rows) {
    if (key === null) continue;
    glRowsSum += row.amount;
    glRows += 1;
  }
  glRowsSum = roundMoney(glRowsSum);
  let totalBudget: number | null = null;
  let source: "site" | "sum" | null = null;
  if (totalRow !== undefined) {
    totalBudget = roundMoney(totalRow.amount);
    source = "site";
  } else if (glRows > 0) {
    totalBudget = glRowsSum;
    source = "sum";
  }
  const totalSpent = roundMoney(spent);
  const totalCommitted = current ? roundMoney(committed) : null;
  const total = {
    gl_code_id: null,
    budget: totalBudget,
    spent: totalSpent,
    committed: totalCommitted,
    remaining:
      totalBudget === null ? null : roundMoney(totalBudget - totalSpent - (totalCommitted ?? 0)),
    source,
  };

  // The codes with a row, spend or committed, ordered by their code text; «no GL code» last.
  const keys = new Set<string>();
  for (const key of rows.keys()) if (key !== null) keys.add(key);
  for (const [key, s] of sums) if (key !== null && (s.hasSpend || s.hasCommitted)) keys.add(key);
  const ordered = [...keys].sort(
    (a, b) =>
      codeCollator.compare(input.codeOf(a), input.codeOf(b)) || (a < b ? -1 : a > b ? 1 : 0),
  );
  const byGl = ordered.map((key) =>
    lineOf(key, rows.has(key) ? roundMoney(rows.get(key)?.amount ?? 0) : null),
  );
  const none = sums.get(null);
  if (none !== undefined && (none.hasSpend || none.hasCommitted)) byGl.push(lineOf(null, null));

  let cumulative = 0;
  const byMonth = months.map((month, i) => {
    const m = perMonth[i] ?? { labour: 0, other: 0, parts: 0 };
    const monthTotal = roundMoney(m.labour + m.other + m.parts);
    cumulative = roundMoney(cumulative + monthTotal);
    return {
      month: month.key,
      labour: roundMoney(m.labour),
      other: roundMoney(m.other),
      parts: roundMoney(m.parts),
      total: monthTotal,
      cumulative,
    };
  });

  return {
    year,
    from,
    to,
    current,
    total,
    byGl,
    byMonth,
    gaps,
    over_total: source === "site" && totalBudget !== null && glRowsSum > totalBudget,
  };
}

/** A purchase order or a cost that would use up budget: the line it would add to, and how much. */
export interface BudgetWarning {
  /** Null = the site's total. */
  gl_code_id: string | null;
  /** What was left (may be negative: already over). */
  remaining: number;
  /** How far above what is left the need goes. */
  over: number;
}

/**
 * The soft warnings for a need (contracts §122.6, §122.12), the current year only: the site's total
 * when Σ need is above what is left of it, and each GL code with a row (non-null key) whose own need
 * is above what is left of its row. Never a block. `need` maps a GL code (null = none) to an amount.
 */
export function budgetWarnings(
  status: BudgetStatus,
  need: ReadonlyMap<string | null, number>,
): BudgetWarning[] {
  if (!status.current) return [];
  const out: BudgetWarning[] = [];
  let all = 0;
  for (const amount of need.values()) if (Number.isFinite(amount) && amount > 0) all += amount;
  all = roundMoney(all);
  const left = status.total.remaining;
  if (left !== null && all > 0 && all > left) {
    out.push({ gl_code_id: null, remaining: left, over: roundMoney(all - left) });
  }
  for (const line of status.byGl) {
    if (line.gl_code_id === null || line.budget === null || line.remaining === null) continue;
    const wanted = roundMoney(need.get(line.gl_code_id) ?? 0);
    if (wanted > 0 && wanted > line.remaining) {
      out.push({
        gl_code_id: line.gl_code_id,
        remaining: line.remaining,
        over: roundMoney(wanted - line.remaining),
      });
    }
  }
  return out;
}
