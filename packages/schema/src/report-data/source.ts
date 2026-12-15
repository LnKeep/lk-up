// A report's facts from a replica (contracts §91.1, §91.3): the chosen dataset's rows read the
// way its list reads them (`lists.ts`, the same filter functions), narrowed by the saved query,
// the site and the period, turned into facts (`facts.ts`). `datasetFacts` is the one place this
// happens: the builder's hook (`apps/web/src/lib/report-builder/source.tsx`) hands it what it read
// from the device's replica, memoized per table; `replicaReport` reads the same tables from any
// store (the server's projection, a test's) and runs the engine — so a report mailed on a
// schedule is the report the builder shows.

import {
  pmPlanOf,
  pmZone,
  type ReportFact,
  type ReportRange,
  type ReportResult,
  type ReportSpec,
  type ReportWoDate,
  reportRange,
  runReport,
} from "../index.ts";
import type { AssetRow } from "./asset-tree.ts";
import {
  assetFacts,
  downtimeFacts,
  labourFacts,
  movementFacts,
  pmFacts,
  requestFacts,
  woMoneyById,
  workOrderFacts,
} from "./facts.ts";
import {
  DOWNTIME_REPORT_SPEC,
  type DowntimeReportRow,
  filterDowntimeRows,
  filterLabourRows,
  filterMovementRows,
  LABOUR_REPORT_SPEC,
  type LabourReportRow,
  MOVEMENT_REPORT_SPEC,
  type MovementReportRow,
} from "./filters.ts";
import { type ListQuery, parseListQuery, type QuerySpec } from "./list-query.ts";
import {
  ASSET_LIST_SPEC,
  filterAssets,
  filterRequests,
  filterSchedules,
  filterWorkOrders,
  PM_LIST_SPEC,
  type PmListRow,
  REQUEST_LIST_SPEC,
  requestListRow,
  WO_LIST_SPEC,
  type WoListRow,
  woListRow,
} from "./lists.ts";
import { type PlaceIndex, placeIndex } from "./places.ts";
import {
  type CostRow,
  costFromRow,
  currentDueOf,
  type DowntimeEvent,
  downtimeFromFields,
  type LaborRow,
  laborFromRow,
  lastDueOf,
  type MovementInput,
  movementFromRow,
  reachedAt,
  toAssetRow,
  toLocationRow,
  transitionsByWo,
  transitionsOf,
  woFromState,
} from "./rows.ts";
import {
  type EditableLike,
  fieldString,
  liveEditable,
  type RowLike,
  type StateLike,
  type StateSource,
} from "./state.ts";

/** The list query spec each dataset's saved filters are read against. */
export const DATASET_QUERY_SPECS = {
  work_orders: WO_LIST_SPEC,
  pm: PM_LIST_SPEC,
  downtime: DOWNTIME_REPORT_SPEC,
  movements: MOVEMENT_REPORT_SPEC,
  labour: LABOUR_REPORT_SPEC,
  requests: REQUEST_LIST_SPEC,
  assets: ASSET_LIST_SPEC,
} as const satisfies Record<ReportSpec["dataset"], QuerySpec>;

/** The rows of an append-only table read through `read` (a row it cannot read is left out). */
export function rowsOf<T>(states: readonly StateLike[], read: (r: RowLike) => T | null): T[] {
  const out: T[] = [];
  for (const s of states) {
    if (s.cls !== "row") continue;
    const row = read(s);
    if (row) out.push(row);
  }
  return out;
}

function inScope<T extends { siteId: string }>(rows: readonly T[], site: string | null): T[] {
  return site ? rows.filter((r) => r.siteId === site) : [...rows];
}

/**
 * What a dataset's facts are built from: the replica's tables as the builder reads them (`live`
 * = editable and not soft-deleted; the append-only tables every row), the rows several datasets
 * share, and the context of the lists' filters. A dataset reads only its own tables; the others
 * may be empty.
 */
export interface DatasetInput {
  site: string | null;
  query: ListQuery;
  range: ReportRange | null;
  now: number;
  /** Who reads the report: `me` in a saved filter is this person. */
  personId: string | null;
  date: ReportWoDate;
  /** A site's calendar (the site's zone, UTC when unknown). */
  zoneOf(siteId: string): string;
  places: PlaceIndex;
  /** The live assets and the live assets by id. */
  assets: readonly AssetRow[];
  assetById: ReadonlyMap<string, AssetRow>;
  /** The live teams the reader is a member of (`team=mine`). */
  myTeams: ReadonlySet<string>;
  /** Every live work order as its list row, and by id (work orders, labour, movements). */
  woRows: readonly WoListRow[];
  woById: ReadonlyMap<string, WoListRow>;
  /** Live work orders. */
  woStates: readonly EditableLike[];
  transitionStates: readonly StateLike[];
  labor: readonly LaborRow[];
  movements: readonly MovementInput[];
  costs: readonly CostRow[];
  movementStates: readonly StateLike[];
  /** Live PM schedules, and a lookup of any record (a schedule's last work order). */
  scheduleStates: readonly EditableLike[];
  lookup: ((entity: string, id: string) => StateLike | undefined) | null;
  events: readonly DowntimeEvent[];
  /** Live parts, requests and assets. */
  partStates: readonly EditableLike[];
  requestStates: readonly EditableLike[];
  assetStates: readonly EditableLike[];
}

/** The facts of one dataset (contracts §91.1): its rows, the list's filter, the period. */
export function datasetFacts(dataset: ReportSpec["dataset"], input: DatasetInput): ReportFact[] {
  const { site, query, range, now, personId, places, zoneOf, myTeams } = input;
  const placeCtx = { personId, places };
  switch (dataset) {
    case "work_orders": {
      const shown = filterWorkOrders(inScope(input.woRows, site), query, {
        personId,
        now,
        zoneOf,
        places,
        myTeams,
      });
      const byWo = transitionsByWo(transitionsOf(input.transitionStates));
      const states = new Map(input.woStates.map((s) => [s.entity_id, s]));
      const extra = (id: string) => {
        const state = states.get(id);
        if (!state) return { createdAt: null, doneAt: null, closedAt: null };
        const row = woFromState(state);
        return {
          createdAt: row.created_at,
          doneAt: reachedAt(row, "done", byWo).at,
          closedAt: reachedAt(row, "closed", byWo).at,
        };
      };
      return workOrderFacts(
        shown,
        extra,
        woMoneyById(input.labor, input.movements, input.costs),
        input.date,
        range,
      );
    }
    case "pm": {
      const rows: PmListRow[] = [];
      const extras = new Map<
        string,
        { priority: string | null; teamId: string | null; estimateMin: number | null }
      >();
      for (const s of input.scheduleStates) {
        const plan = pmPlanOf(s.fields);
        const meter = s.fields.mode === "meter";
        if (!plan && !meter) continue;
        const siteId = fieldString(s, "site_id") ?? "";
        const z = zoneOf(siteId);
        const estimate = s.fields.estimate_min;
        extras.set(s.entity_id, {
          priority: fieldString(s, "priority"),
          teamId: fieldString(s, "team_id"),
          estimateMin: typeof estimate === "number" && Number.isFinite(estimate) ? estimate : null,
        });
        rows.push({
          id: s.entity_id,
          title: fieldString(s, "title") ?? "",
          siteId,
          assetId: fieldString(s, "asset_id"),
          asset: null,
          count: plan?.interval_count ?? 1,
          unit: plan?.interval_unit ?? "year",
          mode: meter ? "meter" : (plan?.mode ?? "fixed"),
          meter: meter ? s.fields : null,
          due: meter ? null : currentDueOf(s.fields, lastDueOf(input.lookup, s.fields), z),
          zone: z,
          assigneeId: fieldString(s, "assignee_id"),
          assignee: null,
          active: plan?.active ?? s.fields.active !== false,
        });
      }
      const shown = filterSchedules(inScope(rows, site), query, { personId, now, places });
      return pmFacts(
        shown,
        (id) => extras.get(id) ?? { priority: null, teamId: null, estimateMin: null },
        range,
      );
    }
    case "downtime": {
      const reasonKey = (e: DowntimeEvent) =>
        e.reason === "other" && e.reason_def_id ? e.reason_def_id : e.reason;
      const rows: DowntimeReportRow[] = [];
      for (const e of input.events) {
        if (e.deleted || e.asset_id === "") continue;
        if (site && e.site_id !== site) continue;
        rows.push({
          id: e.id,
          siteId: e.site_id,
          assetId: e.asset_id,
          reasonKey: reasonKey(e),
          ongoing: e.ended_at === null,
          reporterId: e.reported_by,
        });
      }
      const keep = new Set(filterDowntimeRows(rows, query, placeCtx).map((r) => r.id));
      return downtimeFacts(
        input.events,
        keep,
        reasonKey,
        (assetId) => input.assetById.get(assetId)?.category_id ?? null,
        range,
        now,
      );
    }
    case "movements": {
      const partCategory = new Map(
        input.partStates.map((p) => [p.entity_id, fieldString(p, "category_id")]),
      );
      const byOf = new Map<string, string | null>();
      for (const s of input.movementStates) {
        if (s.cls === "row") byOf.set(s.entity_id, fieldString(s, "by"));
      }
      const assetOf = (m: MovementInput) =>
        m.work_order_id ? (input.woById.get(m.work_order_id)?.assetId ?? null) : null;
      const rows: MovementReportRow[] = [];
      for (const m of input.movements) {
        if (!m.live || (site && m.site_id !== site)) continue;
        rows.push({
          id: m.id,
          siteId: m.site_id,
          partId: m.part_id,
          reason: m.reason,
          assetId: assetOf(m),
          by: byOf.get(m.id) ?? null,
        });
      }
      const keep = new Set(filterMovementRows(rows, query, placeCtx).map((r) => r.id));
      return movementFacts(
        input.movements,
        keep,
        (m) => ({
          assetId: assetOf(m),
          categoryId: partCategory.get(m.part_id) ?? null,
          by: byOf.get(m.id) ?? null,
        }),
        range,
      );
    }
    case "labour": {
      const rows: LabourReportRow[] = [];
      for (const e of input.labor) {
        const wo = input.woById.get(e.work_order_id);
        if (!e.live || !wo || (site && wo.siteId !== site)) continue;
        rows.push({
          id: e.id,
          siteId: wo.siteId,
          personId: e.person_id,
          assetId: wo.assetId,
          type: wo.type,
          teamId: wo.teamId,
        });
      }
      const keep = new Set(filterLabourRows(rows, query, placeCtx).map((r) => r.id));
      return labourFacts(input.labor, keep, (id) => input.woById.get(id), range);
    }
    case "requests": {
      const categoryOf = new Map(
        input.requestStates.map((s) => [s.entity_id, fieldString(s, "category_id")]),
      );
      const rows = input.requestStates.map((s) =>
        requestListRow(s, { where: () => "", reporter: () => "" }),
      );
      const shown = filterRequests(inScope(rows, site), query, { personId, now, zoneOf, places });
      return requestFacts(shown, (id) => categoryOf.get(id) ?? null, range);
    }
    default: {
      const created = new Map(
        input.assetStates.map((s) => [
          s.entity_id,
          typeof s.fields.created_at === "number" ? s.fields.created_at : null,
        ]),
      );
      const scoped = site ? input.assets.filter((a) => a.site_id === site) : input.assets;
      const shown = filterAssets(scoped, query, places, now);
      return assetFacts(shown, (id) => created.get(id) ?? null, range);
    }
  }
}

/** A team's members as the teams page keeps them (`member_ids`, contracts §69). */
function teamsOfPerson(teams: readonly EditableLike[], personId: string | null): Set<string> {
  const out = new Set<string>();
  if (!personId) return out;
  for (const t of teams) {
    const members = t.fields.member_ids;
    if (Array.isArray(members) && members.includes(personId)) out.add(t.entity_id);
  }
  return out;
}

export interface ReplicaReport {
  query: ListQuery;
  range: ReportRange | null;
  /** The calendar the period reads: the site's, or `zone` for every site. */
  zone: string;
  zoneOf(siteId: string): string;
  /** The asset and location trees the filters read (an asset's label for the key words). */
  places: PlaceIndex;
  facts: ReportFact[];
  result: ReportResult;
}

/**
 * A saved report run over a store (contracts §91.3): the tables read as the builder's hooks read
 * them, the period on the site's calendar (`allSitesZone` for a report over every site — the
 * device's zone on the device, the schedule's on the server), `me` = `personId`, then
 * `datasetFacts` and the engine. Only the chosen dataset's rows are built.
 */
export function replicaReport(
  store: StateSource,
  spec: ReportSpec,
  site: string | null,
  now: number,
  personId: string | null,
  allSitesZone: string,
): ReplicaReport {
  const all = (entity: string): StateLike[] => [...store.scan(entity)];
  const dataset = spec.dataset;
  const sites = liveEditable(store.scan("site"));
  const zones = new Map(sites.map((s) => [s.entity_id, pmZone(s.fields.timezone)]));
  const zoneOf = (id: string) => zones.get(id) ?? "UTC";
  const zone = site ? zoneOf(site) : allSitesZone;
  const range = reportRange(spec.period, now, zone);
  const query = parseListQuery(spec.query, DATASET_QUERY_SPECS[dataset]);

  const editables = (entity: string) =>
    all(entity).filter((s): s is EditableLike => s.cls === "editable");
  const assets = editables("asset")
    .filter((s) => !s.fields.deleted_at)
    .map(toAssetRow);
  const locations = editables("location")
    .filter((s) => !s.fields.deleted_at)
    .map(toLocationRow);
  const places = placeIndex(assets, locations);
  const assetById = new Map(assets.map((a) => [a.id, a]));

  const needWo = dataset === "work_orders" || dataset === "labour" || dataset === "movements";
  const woStates = needWo ? liveEditable(all("work_order")) : [];
  const woRows = needWo
    ? woStates.map((s) => woListRow(s, { assetLabel: places.assetLabel, personName: (id) => id }))
    : [];
  const movementStates =
    dataset === "work_orders" || dataset === "movements" ? all("inventory_movement") : [];
  const input: DatasetInput = {
    site,
    query,
    range,
    now,
    personId,
    date: spec.date ?? "created",
    zoneOf,
    places,
    assets,
    assetById,
    myTeams:
      dataset === "work_orders"
        ? teamsOfPerson(liveEditable(store.scan("team")), personId)
        : new Set(),
    woRows,
    woById: new Map(woRows.map((r) => [r.id, r])),
    woStates,
    transitionStates: dataset === "work_orders" ? all("wo_status_transition") : [],
    labor:
      dataset === "work_orders" || dataset === "labour"
        ? rowsOf(all("labor_entry"), laborFromRow)
        : [],
    movements: rowsOf(movementStates, movementFromRow),
    costs: dataset === "work_orders" ? rowsOf(all("additional_cost"), costFromRow) : [],
    movementStates,
    scheduleStates: dataset === "pm" ? liveEditable(store.scan("pm_schedule")) : [],
    lookup: (entity, id) => store.get(entity, id),
    events:
      dataset === "downtime"
        ? editables("downtime_event").map((s) => downtimeFromFields(s.entity_id, s.fields))
        : [],
    partStates: dataset === "movements" ? liveEditable(store.scan("part")) : [],
    requestStates: dataset === "requests" ? liveEditable(store.scan("request")) : [],
    assetStates: dataset === "assets" ? liveEditable(store.scan("asset")) : [],
  };
  const facts = datasetFacts(dataset, input);
  return {
    query,
    range,
    zone,
    zoneOf,
    places,
    facts,
    result: runReport(facts, spec.group, spec.metric, zoneOf),
  };
}
