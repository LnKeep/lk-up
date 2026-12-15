// Tools check-in / check-out (contracts §106), pure: which checkouts of a tool are still open,
// whether the tool is in, out or out twice, overdue, and which open checkouts are "second" — the
// ones a Needs attention card is about (§106.4). Shared by the web (the Tool section, the Tools
// list, the cards on /sync) and the tests. Nothing here refuses a write: two checkouts of one tool
// made offline are both facts, and this only says how they stand.

/** A `tool_checkout` or `tool_checkin` row as the rules read it. */
export interface ToolFactRow {
  /** The row's id (the op's `entity_id`). */
  id: string;
  /** The op clock: the HLC of the op that wrote it, then its id — one order on every replica. */
  hlc: string;
  op_id: string;
  /** False for a retract row and for a retracted one: not counted. */
  live: boolean;
  fields: Readonly<Record<string, unknown>>;
}

/**
 * A replica's append-only row (the sync engine's `AppendRow`, structurally) as a `ToolFactRow`:
 * a retract row and a retracted one are not live. Anything else (an editable state) is null.
 */
export function toolFactRow(state: {
  cls: string;
  entity_id: string;
  fields: Readonly<Record<string, unknown>>;
  hlc?: string;
  op_id?: string;
  retracted_by?: string | null;
}): ToolFactRow | null {
  if (state.cls !== "row" || state.hlc === undefined || state.op_id === undefined) return null;
  return {
    id: state.entity_id,
    hlc: state.hlc,
    op_id: state.op_id,
    live: state.retracted_by == null && state.fields.retracts == null,
    fields: state.fields,
  };
}

/** Every `ToolFactRow` among `states` (editable states and unknown shapes are skipped). */
export function toolFactRows(states: Iterable<Parameters<typeof toolFactRow>[0]>): ToolFactRow[] {
  const out: ToolFactRow[] = [];
  for (const s of states) {
    const row = toolFactRow(s);
    if (row) out.push(row);
  }
  return out;
}

/** One checkout of a tool, as the screens show it. */
export interface ToolCheckout {
  id: string;
  asset_id: string;
  site_id: string;
  /** Who has (or had) the tool. */
  person_id: string;
  /** Who wrote the checkout (a crib keeper lending it, or the holder). */
  by: string;
  at: number;
  work_order_id: string | null;
  due_back_at: number | null;
  note: string | null;
  hlc: string;
  op_id: string;
  /** The live check-ins that close it, oldest first by op clock; empty = open. */
  checkins: ToolCheckin[];
}

export interface ToolCheckin {
  id: string;
  checkout_id: string;
  by: string;
  at: number;
  note: string | null;
  hlc: string;
  op_id: string;
}

/** `in`: no open checkout; `out`: one; `twice`: two or more (an offline race, §106.4). */
export type ToolStateKind = "in" | "out" | "twice";

export interface ToolState {
  asset_id: string;
  kind: ToolStateKind;
  /** The open checkouts, first by op clock first. */
  open: ToolCheckout[];
  /** Some open checkout is due back before now. */
  overdue: boolean;
  /** Every live checkout of the tool, newest first by op clock (the history). */
  history: ToolCheckout[];
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** The op clock order: HLC, then op id (`compareStamp` of the sync engine). */
export function compareToolFacts(
  a: { hlc: string; op_id: string },
  b: { hlc: string; op_id: string },
): number {
  if (a.hlc !== b.hlc) return a.hlc < b.hlc ? -1 : 1;
  if (a.op_id === b.op_id) return 0;
  return a.op_id < b.op_id ? -1 : 1;
}

/**
 * Every tool's checkouts with their check-ins, by asset id. Retracted rows and retract rows are
 * left out; a check-in whose checkout is unknown or of another asset is ignored (the authority
 * refuses it, `tool_checkin_mismatch`).
 */
export function toolCheckoutsByAsset(
  checkouts: Iterable<ToolFactRow>,
  checkins: Iterable<ToolFactRow>,
): Map<string, ToolCheckout[]> {
  const byId = new Map<string, ToolCheckout>();
  for (const r of checkouts) {
    if (!r.live) continue;
    const asset = str(r.fields.asset_id);
    const person = str(r.fields.person_id);
    if (!asset || !person) continue;
    byId.set(r.id, {
      id: r.id,
      asset_id: asset,
      site_id: str(r.fields.site_id) ?? "",
      person_id: person,
      by: str(r.fields.by) ?? "",
      at: num(r.fields.at) ?? 0,
      work_order_id: str(r.fields.work_order_id),
      due_back_at: num(r.fields.due_back_at),
      note: str(r.fields.note),
      hlc: r.hlc,
      op_id: r.op_id,
      checkins: [],
    });
  }
  for (const r of checkins) {
    if (!r.live) continue;
    const checkout = byId.get(str(r.fields.checkout_id) ?? "");
    if (!checkout || checkout.asset_id !== str(r.fields.asset_id)) continue;
    checkout.checkins.push({
      id: r.id,
      checkout_id: checkout.id,
      by: str(r.fields.by) ?? "",
      at: num(r.fields.at) ?? 0,
      note: str(r.fields.note),
      hlc: r.hlc,
      op_id: r.op_id,
    });
  }
  const out = new Map<string, ToolCheckout[]>();
  for (const c of byId.values()) {
    c.checkins.sort(compareToolFacts);
    const list = out.get(c.asset_id) ?? [];
    list.push(c);
    out.set(c.asset_id, list);
  }
  return out;
}

/** Whether a checkout is still open: no live check-in closes it. */
export function isOpenCheckout(c: ToolCheckout): boolean {
  return c.checkins.length === 0;
}

/** Whether an open checkout is due back before `now`. */
export function isOverdue(c: ToolCheckout, now: number): boolean {
  return isOpenCheckout(c) && c.due_back_at !== null && c.due_back_at < now;
}

/** How one tool stands at `now`, from its live checkouts (any order). */
export function toolStateOf(
  assetId: string,
  checkouts: readonly ToolCheckout[],
  now: number,
): ToolState {
  const open = checkouts.filter(isOpenCheckout).sort(compareToolFacts);
  const kind: ToolStateKind = open.length === 0 ? "in" : open.length === 1 ? "out" : "twice";
  return {
    asset_id: assetId,
    kind,
    open,
    overdue: open.some((c) => isOverdue(c, now)),
    history: [...checkouts].sort((a, b) => compareToolFacts(b, a)),
  };
}

/** Every tool's state by asset id (the assets named by some checkout, plus `assetIds`). */
export function toolStates(
  checkouts: Iterable<ToolFactRow>,
  checkins: Iterable<ToolFactRow>,
  now: number,
  assetIds: Iterable<string> = [],
): Map<string, ToolState> {
  const byAsset = toolCheckoutsByAsset(checkouts, checkins);
  const out = new Map<string, ToolState>();
  for (const id of assetIds) out.set(id, toolStateOf(id, byAsset.get(id) ?? [], now));
  for (const [id, list] of byAsset) if (!out.has(id)) out.set(id, toolStateOf(id, list, now));
  return out;
}

/**
 * The open checkouts after the first of a tool out twice (contracts §106.4): the "second" ones a
 * Needs attention card is about. Empty unless the tool is out twice.
 */
export function secondCheckouts(state: ToolState): ToolCheckout[] {
  return state.kind === "twice" ? state.open.slice(1) : [];
}

/**
 * The tools out twice that `personId` has a card for (§106.4): some second checkout is held by
 * them or was written by them. In asset id order.
 */
export function toolConflictsFor(states: Iterable<ToolState>, personId: string): ToolState[] {
  const out: ToolState[] = [];
  for (const s of states) {
    if (secondCheckouts(s).some((c) => c.person_id === personId || c.by === personId)) out.push(s);
  }
  return out.sort((a, b) => (a.asset_id < b.asset_id ? -1 : a.asset_id > b.asset_id ? 1 : 0));
}

/** The default due-back of a checkout made at `now` with a tool's `loan_hours` (null: none). */
export function defaultDueBack(now: number, loanHours: unknown): number | null {
  return typeof loanHours === "number" && Number.isInteger(loanHours) && loanHours > 0
    ? now + loanHours * 3_600_000
    : null;
}
