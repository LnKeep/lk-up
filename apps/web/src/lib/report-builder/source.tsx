// A report on this device's replica (contracts §91.1): the dataset's rows read the way its list
// reads them (`lib/lists/*`, the same filter functions and filter bar fields), narrowed by the
// saved query, the site and the period, turned into facts (`facts.ts`) and run through the engine
// of @lkup/schema. Offline like the Reports blocks. The hooks read every table a report may need
// (hooks cannot be conditional), but only the chosen dataset's rows are built.

import { useLingui } from "@lingui/react/macro";
import {
  DOWNTIME_REASONS,
  isTimeGroup,
  MOVEMENT_REASONS,
  pmZone,
  previousReportPeriod,
  type ReportFact,
  type ReportGroup,
  type ReportRange,
  type ReportResult,
  type ReportSpec,
  reportRange,
  runReport,
  WO_TYPES,
} from "@lkup/schema";
import { DATASET_QUERY_SPECS, datasetFacts, rowsOf } from "@lkup/schema/report-data";
import { useMemo } from "react";
import type { FilterField } from "../../components/list/types.ts";
import { useSync } from "../../sync/context.tsx";
import { fieldString, useLive, useReplica, useStore } from "../../sync/replica.ts";
import { useAssetLabels } from "../assets.tsx";
import { useCategories } from "../categories.tsx";
import { useDowntimeEvents, useDowntimeReasonLabels } from "../downtime-hooks.ts";
import { useDowntimeReasonDefs } from "../downtime-reasons.ts";
import { type ListQuery, parseListQuery, type QuerySpec } from "../list-query.ts";
import { useAssetListDef } from "../lists/assets.tsx";
import { useListContext } from "../lists/context.ts";
import { usePmListDef } from "../lists/pm.tsx";
import { useRequestListDef } from "../lists/requests.tsx";
import {
  peopleOptions,
  treeLabel,
  useWorkOrderListDef,
  type WoListRow,
  woListRow,
} from "../lists/work-orders.tsx";
import { useMovementReasonLabels } from "../parts.tsx";
import {
  type CostRow,
  costFromRow,
  type LaborRow,
  laborFromRow,
  type MovementInput,
  movementFromRow,
} from "../reports.ts";
import { useRequestStatusLabels } from "../requests.tsx";
import { teamsOf, useTeams } from "../teams.ts";
import { useTemplates } from "../wo-templates.ts";
import { usePersonNames, useWoLabels } from "../work-orders.tsx";

export { DATASET_QUERY_SPECS };

/** The device's own zone: a report over every site reads its period on this calendar. */
export function deviceZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export interface ReportSource {
  querySpec: QuerySpec;
  /** The dataset's filter fields (its list's filter bar). */
  fields: readonly FilterField[];
  query: ListQuery;
  range: ReportRange | null;
  /** The calendar the period reads: the site's, or this device's for all sites. */
  zone: string;
  zoneOf(siteId: string): string;
  facts: ReportFact[];
  result: ReportResult;
  /** The same report over the period before (contracts §135.8); null for all time. */
  previous: ReportResult | null;
  /** A group's key in words (a month as «Sep 2026»); `none` words for a missing key. */
  keyText(group: ReportGroup, key: string | null): string;
  /** A group's key for a CSV cell: a time key stays `2026-09`, any other is its words. */
  keyCell(group: ReportGroup, key: string | null): string;
  /** A key for a chart's axis: a week or a day as «Sep 21», a month as «Sep 2026», else `keyText`. */
  keyShort(group: ReportGroup, key: string | null): string;
}

const NONE: never[] = [];

/** The filter fields of the three datasets without a list (`filters.ts`). */
function useOwnFields(
  personId: string | null,
  people: ReadonlyMap<string, string>,
  ctx: ReturnType<typeof useListContext>,
): Record<"downtime" | "movements" | "labour", FilterField[]> {
  const { t } = useLingui();
  const reasonLabels = useDowntimeReasonLabels();
  const defs = useDowntimeReasonDefs();
  const movementLabels = useMovementReasonLabels();
  const woLabels = useWoLabels();
  const teams = useTeams();
  const parts = useLive("part");
  return useMemo(() => {
    const asset: FilterField = {
      key: "asset",
      label: t`Asset`,
      kind: "select",
      anyLabel: t`Any asset`,
      options: ctx.assetOptions.map(treeLabel),
      chip: (v) => {
        const label = ctx.assetOptions.find((a) => a.value === v)?.label ?? t`Unknown asset`;
        return t`${label} and its parts`;
      },
    };
    const location: FilterField = {
      key: "location",
      label: t`Location`,
      kind: "select",
      anyLabel: t`Any location`,
      options: ctx.locationOptions.map(treeLabel),
      chip: (v) => {
        const label = ctx.locationOptions.find((l) => l.value === v)?.label ?? t`Unknown location`;
        return t`${label} and below`;
      },
    };
    const person = (key: string, label: string): FilterField => ({
      key,
      label,
      kind: "select",
      anyLabel: t`Anyone`,
      options: peopleOptions(people, personId, t`Me`, null),
    });
    return {
      downtime: [
        asset,
        location,
        {
          key: "reason",
          label: t`Reason`,
          kind: "multi",
          options: [
            ...DOWNTIME_REASONS.map((r) => ({ value: r, label: reasonLabels[r] })),
            ...defs.live.map((d) => ({ value: d.id, label: d.label })),
          ],
        },
        {
          key: "state",
          label: t`State`,
          kind: "select",
          anyLabel: t`Ongoing or ended`,
          options: [
            { value: "ongoing", label: t`Still stopped` },
            { value: "ended", label: t`Running again` },
          ],
        },
        person("reporter", t`Reported by`),
      ],
      movements: [
        {
          key: "part",
          label: t`Part`,
          kind: "select",
          anyLabel: t`Any part`,
          options: parts
            .map((p) => {
              const code = fieldString(p, "code");
              const name = fieldString(p, "name") ?? "";
              return { value: p.entity_id, label: code ? `${code} · ${name}` : name };
            })
            .sort((a, b) => a.label.localeCompare(b.label)),
        },
        {
          key: "reason",
          label: t`Reason`,
          kind: "multi",
          options: MOVEMENT_REASONS.map((r) => ({ value: r, label: movementLabels[r] })),
        },
        { ...asset, label: t`Work order's asset` },
        person("person", t`Recorded by`),
      ],
      labour: [
        person("person", t`Person`),
        { ...asset, label: t`Work order's asset` },
        {
          key: "type",
          label: t`Type`,
          kind: "multi",
          options: WO_TYPES.map((v) => ({ value: v, label: woLabels.type[v] })),
        },
        {
          key: "team",
          label: t`Team`,
          kind: "select",
          anyLabel: t`Any team`,
          options: [
            { value: "none", label: t`No team` },
            ...teams.live.map((team) => ({ value: team.id, label: team.name })),
          ],
        },
      ],
    };
  }, [t, ctx, people, personId, reasonLabels, defs, movementLabels, woLabels, teams, parts]);
}

/** A report's facts and result on this device, with the words of its keys. */
export function useReportSource(spec: ReportSpec, site: string | null, now: number): ReportSource {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const personId = sync.personId;
  const ctx = useListContext();
  const names = usePersonNames();
  const woLabels = useWoLabels();
  const requestLabels = useRequestStatusLabels();
  const assetLabels = useAssetLabels();
  const movementLabels = useMovementReasonLabels();
  const reasonLabels = useDowntimeReasonLabels();
  const reasonDefs = useDowntimeReasonDefs();
  const categories = useCategories();
  const teamData = useTeams();
  const templateData = useTemplates();
  const store = useStore();
  const dataset = spec.dataset;

  // ----- the replica (every table a report may read) -----
  const sites = useLive("site");
  const woStates = useLive("work_order");
  const transitionStates = useReplica("wo_status_transition");
  const laborStates = useReplica("labor_entry");
  const movementStates = useReplica("inventory_movement");
  const costStates = useReplica("additional_cost");
  const scheduleStates = useLive("pm_schedule");
  const requestStates = useLive("request");
  const assetStates = useLive("asset");
  const partStates = useLive("part");
  const events = useDowntimeEvents();

  const zones = useMemo(
    () => new Map(sites.map((s) => [s.entity_id, pmZone(s.fields.timezone)])),
    [sites],
  );
  const zoneOf = useMemo(() => (id: string) => zones.get(id) ?? "UTC", [zones]);
  const zone = site ? zoneOf(site) : deviceZone();
  const range = useMemo(() => reportRange(spec.period, now, zone), [spec.period, now, zone]);

  // ----- the filter fields (the lists' own) -----
  const manager = true;
  const schedules = useMemo(
    () =>
      scheduleStates
        .map((s) => ({ id: s.entity_id, title: fieldString(s, "title") ?? "" }))
        .sort((a, b) => a.title.localeCompare(b.title)),
    [scheduleStates],
  );
  const woDef = useWorkOrderListDef({
    personId,
    people: names,
    assets: ctx.assetOptions,
    locations: ctx.locationOptions,
    categories: categories.live("work_order"),
    teams: teamData.live,
    templates: templateData.all,
    schedules,
    manager,
    zoneOf: ctx.zoneOf,
  });
  const pmDef = usePmListDef({ personId, people: names, assets: ctx.assetOptions });
  const requestDef = useRequestListDef({
    personId,
    people: names,
    assets: ctx.assetOptions,
    locations: ctx.locationOptions,
    triage: false,
    operator: false,
    zoneOf: ctx.zoneOf,
  });
  const assetDef = useAssetListDef({
    locations: ctx.locationOptions,
    categories: categories.live("asset"),
    locationById: ctx.data.locationById,
  });
  const own = useOwnFields(personId, names, ctx);
  const fields: readonly FilterField[] =
    dataset === "work_orders"
      ? woDef.fields
      : dataset === "pm"
        ? pmDef.fields
        : dataset === "requests"
          ? requestDef.fields
          : dataset === "assets"
            ? assetDef.fields
            : own[dataset];
  const querySpec = DATASET_QUERY_SPECS[dataset];
  const query = useMemo(() => parseListQuery(spec.query, querySpec), [spec.query, querySpec]);

  // ----- rows shared by several datasets -----
  const needWo = dataset === "work_orders" || dataset === "labour" || dataset === "movements";
  const myTeams = useMemo(
    () => new Set(teamsOf(teamData.live, personId).map((team) => team.id)),
    [teamData, personId],
  );
  const woRows = useMemo<WoListRow[]>(
    () =>
      needWo
        ? woStates.map((s) =>
            woListRow(s, {
              assetLabel: ctx.places.assetLabel,
              personName: (id) => names.get(id) ?? id,
              teamName: (id) => teamData.byId.get(id)?.name ?? "",
            }),
          )
        : NONE,
    [needWo, woStates, ctx.places, names, teamData],
  );
  const woById = useMemo(() => new Map(woRows.map((r) => [r.id, r])), [woRows]);
  const labor = useMemo<LaborRow[]>(
    () =>
      dataset === "work_orders" || dataset === "labour" ? rowsOf(laborStates, laborFromRow) : NONE,
    [dataset, laborStates],
  );
  const movements = useMemo<MovementInput[]>(
    () =>
      dataset === "work_orders" || dataset === "movements"
        ? rowsOf(movementStates, movementFromRow)
        : NONE,
    [dataset, movementStates],
  );
  const costs = useMemo<CostRow[]>(
    () => (dataset === "work_orders" ? rowsOf(costStates, costFromRow) : NONE),
    [dataset, costStates],
  );

  // ----- the facts of the chosen dataset (the pure side, @lkup/schema, contracts §91.3) -----
  const factInput = useMemo(
    () => ({
      site,
      query,
      range,
      now,
      personId,
      date: spec.date ?? "created",
      zoneOf: ctx.zoneOf,
      places: ctx.places,
      assets: ctx.data.assets,
      assetById: ctx.data.assetById,
      myTeams,
      woRows,
      woById,
      woStates,
      transitionStates,
      labor,
      movements,
      costs,
      movementStates,
      scheduleStates,
      lookup: store?.lookup ?? null,
      events,
      partStates,
      requestStates,
      assetStates,
    }),
    [
      site,
      query,
      range,
      now,
      personId,
      ctx,
      myTeams,
      woRows,
      woById,
      woStates,
      transitionStates,
      labor,
      movements,
      costs,
      movementStates,
      scheduleStates,
      store,
      events,
      partStates,
      requestStates,
      assetStates,
      spec.date,
    ],
  );
  const facts = useMemo<ReportFact[]>(() => datasetFacts(dataset, factInput), [dataset, factInput]);

  const result = useMemo(
    () => runReport(facts, spec.group, spec.metric, zoneOf),
    [facts, spec.group, spec.metric, zoneOf],
  );

  // Contracts §135.8: the same report over the period before, for the KPI strip.
  const previousRange = useMemo(() => {
    const before = previousReportPeriod(spec.period, now, zone);
    return before ? reportRange(before, now, zone) : null;
  }, [spec.period, now, zone]);
  const previous = useMemo(
    () =>
      previousRange
        ? runReport(
            datasetFacts(dataset, { ...factInput, range: previousRange }),
            spec.group,
            spec.metric,
            zoneOf,
          )
        : null,
    [previousRange, dataset, factInput, spec.group, spec.metric, zoneOf],
  );

  // ----- the words of the keys -----
  const siteNames = useMemo(
    () => new Map(sites.map((s) => [s.entity_id, fieldString(s, "name") ?? ""])),
    [sites],
  );
  const words = useMemo(() => {
    const month = new Intl.DateTimeFormat(i18n.locale, {
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    const day = new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeZone: "UTC" });
    const dateOf = (key: string) => {
      const [y, m, d] = key.split("-").map(Number) as [number, number, number?];
      return Date.UTC(y, m - 1, d ?? 1, 12);
    };
    const noneText = (group: ReportGroup): string => {
      switch (group) {
        case "asset":
          return t`No asset`;
        case "category":
          return t`No category`;
        case "person":
          return dataset === "work_orders" || dataset === "pm"
            ? t`Unassigned`
            : dataset === "requests"
              ? t`Anonymous`
              : t`Unknown person`;
        case "team":
          return t`No team`;
        case "month":
        case "week":
        case "day":
          return t`No date`;
        default:
          return t`None`;
      }
    };
    const keyText = (group: ReportGroup, key: string | null): string => {
      if (key === null) return noneText(group);
      switch (group) {
        case "site":
          return siteNames.get(key) || t`Unknown site`;
        case "asset":
          return ctx.places.assetLabel(key) || t`Unknown asset`;
        case "category": {
          const c = categories.byId.get(key);
          if (!c) return t`Unknown category`;
          const name = c.name;
          return c.deleted ? t`${name} (removed)` : name;
        }
        case "type":
          if (dataset === "assets")
            return assetLabels.kind[key as keyof typeof assetLabels.kind] ?? key;
          return woLabels.type[key as keyof typeof woLabels.type] ?? key;
        case "priority":
          return woLabels.priority[key as keyof typeof woLabels.priority] ?? key;
        case "status":
          if (dataset === "requests")
            return requestLabels[key as keyof typeof requestLabels] ?? key;
          if (dataset === "assets")
            return assetLabels.status[key as keyof typeof assetLabels.status] ?? key;
          return woLabels.status[key as keyof typeof woLabels.status] ?? key;
        case "reason": {
          if (dataset === "movements")
            return movementLabels[key as keyof typeof movementLabels] ?? key;
          const builtIn = reasonLabels[key as keyof typeof reasonLabels];
          if (builtIn) return builtIn;
          const def = reasonDefs.byId.get(key);
          if (!def) return t`Unknown reason`;
          const label = def.label;
          return def.deleted ? t`${label} (removed)` : label;
        }
        case "person":
          return names.get(key) ?? t`Unknown person`;
        case "team":
          return teamData.byId.get(key)?.name ?? t`Unknown team`;
        case "month":
          return month.format(dateOf(key));
        case "week": {
          const monday = day.format(dateOf(key));
          return t`Week of ${monday}`;
        }
        default:
          return day.format(dateOf(key));
      }
    };
    const keyCell = (group: ReportGroup, key: string | null): string =>
      isTimeGroup(group) ? (key ?? "") : keyText(group, key);
    const short = new Intl.DateTimeFormat(i18n.locale, {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    const keyShort = (group: ReportGroup, key: string | null): string =>
      key !== null && (group === "week" || group === "day")
        ? short.format(dateOf(key))
        : keyText(group, key);
    return { keyText, keyCell, keyShort };
  }, [
    i18n.locale,
    t,
    dataset,
    siteNames,
    ctx.places,
    categories,
    assetLabels,
    woLabels,
    requestLabels,
    movementLabels,
    reasonLabels,
    reasonDefs,
    names,
    teamData,
  ]);

  return {
    querySpec,
    fields,
    query,
    range,
    zone,
    zoneOf,
    facts,
    result,
    previous,
    keyText: words.keyText,
    keyCell: words.keyCell,
    keyShort: words.keyShort,
  };
}
