// The tool list's rows, filters, sorts and columns (contracts §106.5, the bar of §56/§70): every
// tool of the person's sites with its state (in the crib / out / overdue / out twice), who has it,
// since when, due back, the work order, the crib and the next PM due. Search over the code, the
// name, the serial and the holders' names; filters State, Holder and Site; sorts by name, due back
// and since; built-in views «Out now» and «Overdue». The default order: overdue first, then out by
// due back, then out twice, then the tools in the crib by name.

import { useLingui } from "@lingui/react/macro";
import type { ToolState, ToolStateKind } from "@lkup/schema";
import type {
  BuiltInView,
  FilterField,
  ListColumn,
  ListDef,
  SortChoice,
} from "../../components/list/types.ts";
import type { ListQuery, ListSort, QuerySpec } from "../list-query.ts";
import { resolveMe } from "../list-query.ts";

/** The State filter's values, in their order. */
export const TOOL_STATE_FILTERS = ["in", "out", "overdue", "twice"] as const;
export type ToolStateFilter = (typeof TOOL_STATE_FILTERS)[number];

export const TOOL_LIST_SPEC: QuerySpec = {
  filters: [
    { key: "state", values: TOOL_STATE_FILTERS },
    { key: "holder", single: true },
    { key: "site", single: true },
  ],
  sorts: ["name", "due", "since"],
  search: true,
};

export interface ToolListRow {
  /** The asset's id (the tool's page is the asset's). */
  id: string;
  site_id: string;
  code: string | null;
  name: string;
  serial: string | null;
  /** The crib: the asset's location path. */
  crib: string;
  kind: ToolStateKind;
  overdue: boolean;
  /** Who has it (the open checkouts' holders, first by op clock first). */
  holders: string[];
  holderNames: string;
  /** When the first open checkout was made; null in the crib. */
  since: number | null;
  /** The earliest due-back among the open checkouts; null when none has one. */
  due: number | null;
  /** The work orders of the open checkouts (numbers). */
  workOrders: string;
  /** The next PM due on the tool's asset (calibration, §106.6). */
  nextPm: number | null;
}

export interface ToolRowInputs {
  asset: {
    id: string;
    site_id: string;
    code: string | null;
    name: string;
    serial: string | null;
  };
  crib: string;
  state: ToolState | undefined;
  nameOf: (personId: string) => string;
  woNumberOf: (workOrderId: string) => string | undefined;
  nextPm: number | null;
}

/** One tool's line of the list. */
export function toolListRow(input: ToolRowInputs): ToolListRow {
  const open = input.state?.open ?? [];
  const holders = [...new Set(open.map((c) => c.person_id))];
  const dues = open.map((c) => c.due_back_at).filter((d): d is number => d !== null);
  const wos = open
    .map((c) => (c.work_order_id ? input.woNumberOf(c.work_order_id) : undefined))
    .filter((w): w is string => w !== undefined && w !== "");
  return {
    id: input.asset.id,
    site_id: input.asset.site_id,
    code: input.asset.code,
    name: input.asset.name,
    serial: input.asset.serial,
    crib: input.crib,
    kind: input.state?.kind ?? "in",
    overdue: input.state?.overdue ?? false,
    holders,
    holderNames: holders.map(input.nameOf).join(", "),
    since: open[0]?.at ?? null,
    due: dues.length > 0 ? Math.min(...dues) : null,
    workOrders: [...new Set(wos)].join(", "),
    nextPm: input.nextPm,
  };
}

function matchesState(row: ToolListRow, state: string): boolean {
  switch (state) {
    case "in":
      return row.kind === "in";
    case "out":
      return row.kind !== "in";
    case "overdue":
      return row.overdue;
    case "twice":
      return row.kind === "twice";
    default:
      return false;
  }
}

export function filterTools(
  rows: readonly ToolListRow[],
  query: ListQuery,
  personId: string | null,
): ToolListRow[] {
  const states = query.filters.state ?? [];
  const holder = resolveMe(query.filters.holder ?? [], personId)[0] ?? null;
  const site = query.filters.site?.[0] ?? null;
  const needle = query.q.trim().toLowerCase();
  return rows.filter((r) => {
    if (states.length > 0 && !states.some((s) => matchesState(r, s))) return false;
    if (holder !== null && !r.holders.includes(holder)) return false;
    if (site !== null && r.site_id !== site) return false;
    if (needle !== "") {
      const hay = [r.code, r.name, r.serial, r.holderNames].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function byName(a: ToolListRow, b: ToolListRow): number {
  return (
    collator.compare(a.code ?? a.name, b.code ?? b.name) ||
    collator.compare(a.name, b.name) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Missing values last whatever the direction. */
function byNumber(a: number | null, b: number | null, dir: number): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return (a - b) * dir;
}

const GROUP = (r: ToolListRow) =>
  r.overdue ? 0 : r.kind === "out" ? 1 : r.kind === "twice" ? 2 : 3;

/** The list's own order unless a sort is chosen (see the file comment). */
export function sortTools(rows: readonly ToolListRow[], sort: ListSort | null): ToolListRow[] {
  const out = [...rows];
  if (!sort) {
    return out.sort((a, b) => GROUP(a) - GROUP(b) || byNumber(a.due, b.due, 1) || byName(a, b));
  }
  const dir = sort.dir === "desc" ? -1 : 1;
  if (sort.key === "due") return out.sort((a, b) => byNumber(a.due, b.due, dir) || byName(a, b));
  if (sort.key === "since")
    return out.sort((a, b) => byNumber(a.since, b.since, dir) || byName(a, b));
  return out.sort((a, b) => byName(a, b) * dir);
}

export interface ToolListInputs {
  sites: ReadonlyArray<readonly [string, string]>;
  /** The people who hold some tool now, by name. */
  holders: ReadonlyArray<readonly [string, string]>;
  /** Formats a moment for the CSV and the print view. */
  when: (ms: number) => string;
}

export function useToolStateWords(): Record<ToolStateKind | "overdue", string> {
  const { t } = useLingui();
  return {
    in: t`In the crib`,
    out: t`Out`,
    twice: t`Out twice`,
    overdue: t({ message: "Overdue", context: "tool" }),
  };
}

export function useToolListDef(inputs: ToolListInputs): ListDef<ToolListRow> {
  const { t } = useLingui();
  const words = useToolStateWords();
  const siteName = new Map(inputs.sites);
  const stateWord = (r: ToolListRow) =>
    r.overdue
      ? words.overdue
      : r.kind === "in"
        ? words.in
        : r.kind === "twice"
          ? words.twice
          : words.out;
  const fields: FilterField[] = [
    {
      key: "state",
      label: t`State`,
      kind: "multi",
      options: [
        { value: "in", label: words.in },
        { value: "out", label: t`Out now` },
        { value: "overdue", label: words.overdue },
        { value: "twice", label: words.twice },
      ],
    },
    {
      key: "holder",
      label: t`Holder`,
      kind: "select",
      anyLabel: t`Anyone`,
      options: [
        { value: "me", label: t`Me` },
        ...inputs.holders.map(([value, label]) => ({ value, label })),
      ],
    },
  ];
  if (inputs.sites.length > 1) {
    fields.push({
      key: "site",
      label: t`Site`,
      kind: "select",
      anyLabel: t`Every site`,
      options: inputs.sites.map(([value, label]) => ({ value, label })),
    });
  }
  const sorts: SortChoice[] = [
    { key: "name", label: t`Name`, defaultDir: "asc" },
    { key: "due", label: t`Due back`, defaultDir: "asc" },
    { key: "since", label: t`Out since`, defaultDir: "asc" },
  ];
  const when = (ms: number | null) => (ms === null ? "" : inputs.when(ms));
  const columns: ListColumn<ToolListRow>[] = [
    { key: "code", header: t`Code`, text: (r) => r.code ?? "" },
    { key: "name", header: t`Name`, text: (r) => r.name },
    { key: "state", header: t`State`, text: stateWord },
    { key: "holder", header: t`Holder`, text: (r) => r.holderNames },
    { key: "since", header: t`Out since`, text: (r) => when(r.since) },
    { key: "due", header: t`Due back`, text: (r) => when(r.due) },
    { key: "work_order", header: t`Work order`, text: (r) => r.workOrders },
    { key: "crib", header: t`Crib`, text: (r) => r.crib },
    { key: "next_pm", header: t`Next PM due`, text: (r) => when(r.nextPm) },
    { key: "site", header: t`Site`, text: (r) => siteName.get(r.site_id) ?? "" },
    { key: "serial", header: t`Serial number`, text: (r) => r.serial ?? "" },
  ];
  const builtIns: BuiltInView[] = [
    { id: "out-now", name: t`Out now`, query: "state=out&sort=due" },
    {
      id: "overdue",
      name: t({ message: "Overdue", context: "tools list" }),
      query: "state=overdue&sort=due",
    },
  ];
  return {
    list: "tools",
    spec: TOOL_LIST_SPEC,
    fields,
    sorts,
    defaultSort: t`Overdue first, then due back`,
    columns,
    builtIns,
  };
}
