// `/reports` (plan 4.2; contracts §42), manager and up: counters and small tables from the replica
// — offline too — for a period (this week · this month · this quarter · a custom range) and a
// site: work orders created, done, closed and open now by type and status; requests by status; PM
// on time vs late; downtime by asset; parts consumed; and, once the labour tables exist (track
// LB), labour hours and total cost by asset, and labour by person and day (contracts §64). Under
// every block a completeness note says what the numbers rest on and what they leave out, and
// Export as CSV writes exactly what is shown. No
// charts. Contracts §55: the Reliability block — the site's failures, MTBF, MTTR and availability,
// the ten assets with the most breakdown hours, the top problem codes — from this device, checked
// with the server's figures when online (`ReliabilityBlock.tsx`). Contracts §72.2: Stale stock —
// parts with stock on hand not moved for 90 / 180 / 365 days of their site's calendar at now (not
// the period), by value, with its CSV. Contracts §91: above the blocks, the saved reports and
// dashboards (`ReportLibrary`) with New report and New dashboard; a dashboard tile shows one of
// these blocks through `ReportBlocks` (only that block is computed, for the dashboard's period and
// site, without the page's header and toolbar).

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  type DashboardBlock,
  type DashboardPeriod,
  fiscalYearOf,
  pmZone,
  type RequestStatus,
  STALE_DAYS_CHOICES,
  STALE_DAYS_DEFAULT,
  seesCosts,
  staleCutoff,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Board, Button, Cell, Field, Input, PageHeader, Select } from "@lkup/ui";
import { type ReactNode, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { useMeterReadings } from "../components/PmTriggerFields.tsx";
import {
  ProblemCodeList,
  ReliabilityBoard,
  ReliabilityCheck,
} from "../components/ReliabilityBlock.tsx";
import { ReportLibrary } from "../components/report-builder/ReportLibrary.tsx";
import { assetValueBlock, assetValueTable, maintenanceByAsset } from "../lib/asset-value.ts";
import { toAssetRow } from "../lib/assets.tsx";
import {
  type BudgetSiteLine,
  budgetByGlTable,
  budgetByMonthTable,
  budgetBySiteTable,
  budgetFileName,
  fiscalYearLabel,
  statusOf,
  unbudgetedSpend,
  useBudgetData,
  useFiscalStartMonth,
} from "../lib/budgets.ts";
import { useOrgSettings } from "../lib/custom-fields.tsx";
import { canSaveFiles, saveBlob } from "../lib/download.ts";
import { useDowntimeEvents, useDowntimeReasonWords, useNow } from "../lib/downtime-hooks.ts";
import {
  DOWNTIME_DEF_PREFIX,
  plannedDefIds,
  useDowntimeReasonDefs,
} from "../lib/downtime-reasons.ts";
import { fetchTableFile, reportTableBody, type TableKind } from "../lib/list-export.ts";
import { addDays } from "../lib/lists/dates.ts";
import {
  loadRows,
  plannedPeople,
  reportWeeks,
  technicianLoadBlock,
  technicianLoadTable,
} from "../lib/load.ts";
import { useModuleEnabled } from "../lib/modules.ts";
import { formatCost, useCurrency, usePartData } from "../lib/parts.tsx";
import {
  type PmQuietSources,
  pmCaughtNothingBlock,
  pmCaughtNothingTable,
  pmScheduleTitles,
} from "../lib/pm-caught-nothing.ts";
import { spendOf, spendTable, usePurchasing } from "../lib/purchasing.ts";
import { reliabilityAsset, reliabilityWorkOrder } from "../lib/reliability.ts";
import {
  type Completeness,
  type CostRow,
  costBlock,
  costFromRow,
  costTable,
  customPeriod,
  doneWithoutScan,
  downtimeBlock,
  downtimeReasonBlock,
  hasLaborTables,
  type LaborRow,
  laborBlock,
  laborByPersonBlock,
  laborByPersonTable,
  laborFromRow,
  labourTable,
  type MovementInput,
  movementFromRow,
  type Period,
  type PeriodKind,
  partsBlock,
  partsTable,
  periodOf,
  pmBlock,
  quickFixLine,
  REQUEST_STATUS_ORDER,
  type ReportTable,
  reliabilityBlock,
  reliabilityRows,
  reportCsv,
  reportFileName,
  requestBlock,
  requestFromState,
  staleBlock,
  staleTable,
  transitionsOf,
  type WoRow,
  woFromState,
  workOrderBlock,
} from "../lib/reports.ts";
import {
  shareText,
  surveyStats,
  surveyTable,
  UNASSIGNED,
  useSurveyAnswers,
} from "../lib/request-survey.ts";
import { useRequestStatusLabels } from "../lib/requests.tsx";
import { scanFactsByWorkOrder } from "../lib/scan-confirm.ts";
import { useShifts } from "../lib/shifts.ts";
import { stockValueLines, stockValueTable, stockValueTotals } from "../lib/storerooms.ts";
import { useVendors } from "../lib/vendors.ts";
import { dateInZone } from "../lib/wo-form.ts";
import { useLinkLines } from "../lib/wo-links.ts";
import { usePersonNames, useWoLabels } from "../lib/work-orders.tsx";
import { fieldString, useActor, useLive, useReplica } from "../sync/replica.ts";
import { AdminTable, RoleGate } from "./settings/shared.tsx";

export function ReportsPage() {
  return (
    <RoleGate minimum="manager">
      <ReportsScreen />
    </RoleGate>
  );
}

/**
 * Contracts §91.2: the fixed blocks a dashboard shows — the same blocks of this page, for the
 * dashboard's period and site, only the ones named (the others' inputs stay empty, so a tile costs
 * what its block costs).
 */
export interface EmbeddedBlocks {
  blocks: ReadonlySet<DashboardBlock>;
  site: string | null;
  kind: DashboardPeriod;
}

/** The blocks of `/reports` inside a dashboard tile (contracts §91.2). */
export function ReportBlocks(embed: EmbeddedBlocks) {
  return <ReportsScreen embed={embed} />;
}

/** The rows of one site, or every row when no site is chosen. */
function inSite<T extends { site_id: string }>(rows: readonly T[], site: string): T[] {
  return site ? rows.filter((r) => r.site_id === site) : [...rows];
}

/** The device's own zone: the periods follow its calendar when every site is chosen. */
function deviceZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

type SaveState =
  | { kind: "idle" }
  | { kind: "done"; name: string; how: "downloaded" | "shared" }
  | { kind: "unsupported" }
  | { kind: "error" }
  // Contracts §95.2: the server could not make the PDF or the Excel file (offline, most often).
  | { kind: "server" };

/**
 * `2.5 h`, `41.37 h`: the totals over the downtime and labour tables, whose rows carry two
 * decimals — the total is rounded the same way, so «0.01 h» in a row is not «0 h in total».
 */
function formatHours(hours: number, locale: string): string {
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(hours)} h`;
}

function plain(n: number, digits = 1): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(digits);
}

const NOTHING: never[] = [];

function ReportsScreen({ embed }: { embed?: EmbeddedBlocks } = {}) {
  const { t, i18n } = useLingui();
  // Contracts §91.2: in a dashboard tile only the named blocks are computed and shown.
  const want = (block: DashboardBlock): boolean => !embed || embed.blocks.has(block);
  const wantWo = want("work-orders");
  const wantRequests = want("requests");
  const wantPm = want("pm");
  const wantDowntime = want("downtime");
  const wantReliability = want("reliability");
  const wantParts = want("parts");
  const wantStale = want("stale-stock");
  const wantLabour = want("labour");
  // Contracts §156.3: the blocks that show a person sit behind the People reports module.
  const peopleOn = useModuleEnabled("people_reports");
  const wantByPerson = peopleOn && want("labour-by-person");
  const wantCost = want("cost");
  const wantLoad = peopleOn && want("technician-load");
  const actor = useActor();
  const allSites = useLive("site");
  const sites = useMemo(
    () => allSites.filter((s) => actor?.site_ids.includes(s.entity_id)),
    [allSites, actor],
  );
  const siteId = useId();
  const periodId = useId();
  const fromId = useId();
  const toId = useId();
  const [chosenSite, setSite] = useState("");
  const [chosenKind, setKind] = useState<PeriodKind>("month");
  const site = embed ? (embed.site ?? "") : chosenSite;
  const kind: PeriodKind = embed ? embed.kind : chosenKind;
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [saved, setSaved] = useState<SaveState>({ kind: "idle" });
  const staleId = useId();
  // Contracts §86.2: the downtime block by asset (as before) or by reason; the CSV follows.
  const downGroupId = useId();
  const [downGroup, setDownGroup] = useState<"asset" | "reason">("asset");
  const reasonWords = useDowntimeReasonWords();
  const reasonDefs = useDowntimeReasonDefs();
  const plannedDefs = useMemo(() => plannedDefIds(reasonDefs), [reasonDefs]);
  const [staleDays, setStaleDays] = useState<number>(STALE_DAYS_DEFAULT);
  const now = useNow(60_000);
  const currency = useCurrency();
  const woLabels = useWoLabels();
  const requestLabels = useRequestStatusLabels();
  const savable = useMemo(() => canSaveFiles(), []);

  const zone = site
    ? (fieldString(
        sites.find((s) => s.entity_id === site),
        "timezone",
      ) ?? "UTC")
    : deviceZone();
  const period: Period | null =
    kind === "custom" ? customPeriod(fromDate, toDate, zone) : periodOf(kind, now, zone);
  const badRange = kind === "custom" && fromDate !== "" && toDate !== "" && period === null;

  // ----- the replica -----
  const woStates = useLive("work_order");
  const transitionStates = useReplica("wo_status_transition");
  const requestStates = useLive("request");
  const events = useDowntimeEvents();
  const movementStates = useReplica("inventory_movement");
  const laborOn = hasLaborTables();
  const laborStates = useReplica("labor_entry");
  const costStates = useReplica("additional_cost");
  const assets = useLive("asset");
  // Deleted ones too: a stop on a part deleted since still finds its machine (as on the server).
  const assetTree = useReplica("asset");
  const parts = useLive("part");

  const workOrders = useMemo(() => woStates.map(woFromState), [woStates]);
  const siteWorkOrders = useMemo(() => inSite(workOrders, site), [workOrders, site]);
  const woIds = useMemo(() => new Set(siteWorkOrders.map((w) => w.id)), [siteWorkOrders]);
  const transitions = useMemo(() => transitionsOf(transitionStates), [transitionStates]);
  const requests = useMemo(
    () => inSite(requestStates.map(requestFromState), site),
    [requestStates, site],
  );
  const siteEvents = useMemo(() => inSite(events, site), [events, site]);
  const movements = useMemo(() => {
    const out: MovementInput[] = [];
    for (const s of movementStates) {
      if (s.cls !== "row") continue;
      const m = movementFromRow(s);
      if (m && (!site || m.site_id === site)) out.push(m);
    }
    return out;
  }, [movementStates, site]);
  const labor = useMemo(() => {
    const out: LaborRow[] = [];
    for (const s of laborStates) {
      if (s.cls !== "row") continue;
      const row = laborFromRow(s);
      if (row && woIds.has(row.work_order_id)) out.push(row);
    }
    return out;
  }, [laborStates, woIds]);
  const costs = useMemo(() => {
    const out: CostRow[] = [];
    for (const s of costStates) {
      if (s.cls !== "row") continue;
      const row = costFromRow(s);
      if (row && woIds.has(row.work_order_id)) out.push(row);
    }
    return out;
  }, [costStates, woIds]);
  const assetLabels = useMemo(() => {
    const out = new Map<string, string>();
    for (const a of assets) {
      const code = fieldString(a, "code");
      const name = fieldString(a, "name") ?? "";
      out.set(a.entity_id, code ? `${code} · ${name}` : name);
    }
    return out;
  }, [assets]);
  const partLabels = useMemo(() => {
    const out = new Map<string, { label: string; unit: string }>();
    for (const p of parts) {
      const code = fieldString(p, "code");
      const name = fieldString(p, "name") ?? "";
      out.set(p.entity_id, {
        label: code ? `${code} · ${name}` : name,
        unit: fieldString(p, "unit") ?? "pc",
      });
    }
    return out;
  }, [parts]);
  const assetName = (id: string) => assetLabels.get(id) ?? id;

  // ----- the blocks -----
  const empty: Period = { from: 0, to: 0 };
  const p = period ?? empty;
  const woBlock = useMemo(
    () => workOrderBlock(wantWo ? siteWorkOrders : NOTHING, transitions, p),
    [siteWorkOrders, transitions, p, wantWo],
  );
  // Contracts §169.5: the quick fixes as a line of their own under the types.
  const quickLine = useMemo(
    () => quickFixLine(wantWo ? siteWorkOrders : NOTHING, transitions, p),
    [siteWorkOrders, transitions, p, wantWo],
  );
  const reqBlock = useMemo(
    () => requestBlock(wantRequests ? requests : NOTHING, p),
    [requests, p, wantRequests],
  );
  // Contracts §89: «Done without scan» beside Done, when some work order done in the period asked.
  const scanRows = useReplica("scan_confirmation");
  const withoutScan = useMemo(
    () => doneWithoutScan(siteWorkOrders, transitions, scanFactsByWorkOrder(scanRows), p),
    [siteWorkOrders, transitions, scanRows, p],
  );
  const pm = useMemo(
    () => pmBlock(wantPm ? siteWorkOrders : NOTHING, transitions, p, now),
    [siteWorkOrders, transitions, p, now, wantPm],
  );
  // Contracts §157: PM that caught nothing — on /reports only, never a dashboard tile.
  const wantQuiet = !embed;
  const answerStates = useReplica("checklist_result");
  const linkLines = useLinkLines();
  const reservationStates = useLive("part_reservation");
  const pmSchedules = useLive("pm_schedule");
  const quiet = useMemo(() => {
    const sources: PmQuietSources = wantQuiet
      ? {
          workOrders: woStates,
          transitions,
          answers: answerStates,
          links: linkLines,
          movements,
          reservations: reservationStates,
          assets: assetTree,
          events,
          plannedDefs,
          site,
        }
      : {
          workOrders: NOTHING,
          transitions: NOTHING,
          answers: NOTHING,
          links: NOTHING,
          movements: NOTHING,
          reservations: NOTHING,
          assets: NOTHING,
          events: NOTHING,
          site,
        };
    return pmCaughtNothingBlock(sources, p, now);
  }, [
    wantQuiet,
    woStates,
    transitions,
    answerStates,
    linkLines,
    movements,
    reservationStates,
    assetTree,
    events,
    plannedDefs,
    site,
    p,
    now,
  ]);
  const pmTitles = useMemo(
    () => (wantQuiet ? pmScheduleTitles(woStates, pmSchedules) : new Map<string, string>()),
    [wantQuiet, woStates, pmSchedules],
  );
  const down = useMemo(
    () => downtimeBlock(wantDowntime ? siteEvents : NOTHING, p, now),
    [siteEvents, p, now, wantDowntime],
  );
  // A def's label groups (a site's and an org-wide one of one label are one row).
  const downByReason = useMemo(
    () =>
      downtimeReasonBlock(
        wantDowntime ? siteEvents : NOTHING,
        (e) => {
          const label = reasonWords(e);
          return {
            key:
              e.reason === "other" &&
              e.reason_def_id !== null &&
              reasonDefs.byId.has(e.reason_def_id)
                ? `${DOWNTIME_DEF_PREFIX}${label}`
                : e.reason,
            label,
          };
        },
        p,
        now,
      ),
    [siteEvents, reasonWords, reasonDefs, p, now, wantDowntime],
  );
  // Contracts §55: summed over the site's machines (a part's stop is its machine's — the owner,
  // 2026-09-29), the same scope the server's check reads.
  const reliability = useMemo(() => {
    if (!wantReliability) return reliabilityBlock(NOTHING, NOTHING, NOTHING, p, now);
    const siteAssets = assetTree
      .filter((a): a is EditableState => a.cls === "editable")
      .filter((a) => !site || fieldString(a, "site_id") === site)
      .map(reliabilityAsset);
    const wos = woStates
      .filter((w) => !site || fieldString(w, "site_id") === site)
      .map(reliabilityWorkOrder);
    return reliabilityBlock(siteEvents, wos, siteAssets, p, now, plannedDefs);
  }, [assetTree, woStates, siteEvents, site, p, now, plannedDefs, wantReliability]);
  const reliabilityScope = useMemo(() => ({ siteId: site || null, assetId: null }), [site]);
  const usedParts = useMemo(
    () => partsBlock(wantParts ? movements : NOTHING, p),
    [movements, p, wantParts],
  );
  const labour = useMemo(
    () => laborBlock(wantLabour ? labor : NOTHING, siteWorkOrders, p),
    [labor, siteWorkOrders, p, wantLabour],
  );
  // Contracts §64: labour by person and day, in the report's zone.
  const byPerson = useMemo(
    () => laborByPersonBlock(wantByPerson ? labor : NOTHING, p, zone),
    [labor, p, zone, wantByPerson],
  );
  const personNames = usePersonNames();
  const surveyAnswers = useSurveyAnswers();
  const survey = useMemo(() => {
    const stats = surveyStats(
      embed ? [] : surveyAnswers,
      woStates.map((w) => ({
        id: w.entity_id,
        site_id: fieldString(w, "site_id") ?? "",
        asset_id: fieldString(w, "asset_id"),
        assignee_id: fieldString(w, "assignee_id"),
      })),
      requestStates.map((r) => ({ id: r.entity_id, asset_id: fieldString(r, "asset_id") })),
      p,
      site,
      (kind, key) =>
        kind === "asset" ? (assetLabels.get(key) ?? key) : (personNames.get(key) ?? key),
    );
    // Contracts §156.3: with People reports off the answers are counted by asset only.
    return peopleOn ? stats : { ...stats, by_technician: [] };
  }, [embed, surveyAnswers, woStates, requestStates, p, site, assetLabels, personNames, peopleOn]);
  const cost = useMemo(
    () =>
      wantCost
        ? costBlock(labor, movements, costs, siteWorkOrders, p)
        : costBlock(NOTHING, NOTHING, NOTHING, NOTHING, p),
    [labor, movements, costs, siteWorkOrders, p, wantCost],
  );

  // Contracts §72.2: stale stock at now, each part on its own site's calendar.
  const siteZones = useMemo(
    () => new Map(allSites.map((s) => [s.entity_id, pmZone(s.fields.timezone)])),
    [allSites],
  );
  const stale = useMemo(() => {
    if (!wantStale) return staleBlock(NOTHING, NOTHING, () => 0, now);
    // Contracts §76.1: an org-wide part stands still per site — one line per site where it has
    // movements (the chosen site's only), its stock and last movement that site's.
    const siteNames = new Map(allSites.map((s) => [s.entity_id, fieldString(s, "name") ?? ""]));
    const orgWide = new Set(
      parts.filter((s) => fieldString(s, "site_id") === null).map((s) => s.entity_id),
    );
    const lineOf = (partId: string, siteOf: string) => `${partId}@${siteOf}`;
    const siteMovements = movements.map((m) =>
      orgWide.has(m.part_id) ? { ...m, part_id: lineOf(m.part_id, m.site_id) } : m,
    );
    const siteParts = parts.flatMap((s) => {
      const base = {
        id: s.entity_id,
        site_id: fieldString(s, "site_id") ?? "",
        code: fieldString(s, "code"),
        name: fieldString(s, "name") ?? "",
        unit: fieldString(s, "unit") ?? "pc",
        unit_cost: typeof s.fields.unit_cost === "number" ? s.fields.unit_cost : null,
      };
      if (!orgWide.has(s.entity_id)) return !site || base.site_id === site ? [base] : [];
      const where = new Set(
        movements.filter((m) => m.part_id === s.entity_id).map((m) => m.site_id),
      );
      return [...where].map((siteOf) => ({
        ...base,
        id: lineOf(s.entity_id, siteOf),
        site_id: siteOf,
        name: `${base.name} · ${siteNames.get(siteOf) ?? ""}`,
      }));
    });
    const cutoffs = new Map<string, number>();
    return staleBlock(
      siteParts,
      siteMovements,
      (siteOf) => {
        let cutoff = cutoffs.get(siteOf);
        if (cutoff === undefined) {
          cutoff = staleCutoff(now, staleDays, siteZones.get(siteOf) ?? "UTC");
          cutoffs.set(siteOf, cutoff);
        }
        return cutoff;
      },
      now,
    );
  }, [parts, movements, site, now, staleDays, siteZones, allSites, wantStale]);

  // Contracts §81.4: technician load — the next four weeks × the people of the site(s), from the
  // calendar's own placement and forecasts (`lib/load.ts`), not the period.
  const scheduleStates = useLive("pm_schedule");
  const membershipStates = useLive("membership");
  const personStates = useLive("person");
  const orgSettings = useOrgSettings();
  const { readingsOf } = useMeterReadings();
  const loadWeeks = useMemo(() => reportWeeks(now, zone), [now, zone]);
  // Contracts §88.1: capacity by the roster (`capacityOn`).
  const { roster } = useShifts();
  const technicianLoad = useMemo(() => {
    if (!wantLoad) {
      const none = {
        workOrders: NOTHING,
        occurrences: NOTHING,
        zoneOf: () => zone,
        now,
        settings: null,
      };
      return technicianLoadBlock(NOTHING, loadWeeks, zone, none);
    }
    const scope = site ? [site] : [...(actor?.site_ids ?? [])];
    const rows = loadRows({
      workOrders: woStates,
      laborRows: laborStates,
      assets,
      schedules: scheduleStates,
      readingsOf,
      zoneOf: (id) => siteZones.get(id) ?? "UTC",
      sites: scope,
      from: loadWeeks[0] ?? "",
      to: addDays(loadWeeks[loadWeeks.length - 1] ?? "", 6),
      now,
      settings: orgSettings,
      roster,
    });
    const people = plannedPeople(membershipStates, personStates, scope, rows);
    return technicianLoadBlock(people, loadWeeks, zone, rows);
  }, [
    site,
    actor,
    woStates,
    laborStates,
    assets,
    scheduleStates,
    readingsOf,
    siteZones,
    loadWeeks,
    now,
    orgSettings,
    roster,
    membershipStates,
    personStates,
    zone,
    wantLoad,
  ]);

  const money = (n: number) => formatCost(n, i18n.locale, currency);
  const hours = (n: number) => formatHours(n, i18n.locale);

  // Contracts §102.4: the Assets value block — as of today on each asset's site calendar, for the
  // chosen site (the period does not apply); only on /reports, not in a dashboard tile.
  const wantValue = !embed;
  const valueBlock = useMemo(() => {
    const label = (id: string) => assetLabels.get(id) ?? id;
    if (!wantValue) return assetValueBlock(NOTHING, new Map(), () => "", label);
    const rows = assets.map(toAssetRow).filter((a) => !site || a.site_id === site);
    const spent = maintenanceByAsset(woStates, laborStates, movementStates, costStates);
    const today = (siteOf: string) => dateInZone(now, siteZones.get(siteOf) ?? "UTC");
    return assetValueBlock(rows, spent, today, label);
  }, [
    wantValue,
    assets,
    site,
    woStates,
    laborStates,
    movementStates,
    costStates,
    now,
    siteZones,
    assetLabels,
  ]);

  async function exportCsv(block: string, table: ReportTable): Promise<void> {
    if (!period || !savable) return;
    try {
      const how = await saveBlob(reportCsv(table), reportFileName(block, period, zone));
      if (how === "unsupported") setSaved({ kind: "unsupported" });
      else if (how === "cancelled") setSaved({ kind: "idle" });
      else setSaved({ kind: "done", how, name: reportFileName(block, period, zone) });
    } catch {
      setSaved({ kind: "error" });
    }
  }

  /** A CSV saved under a name of its own (the budget blocks' files are by fiscal year, not period). */
  async function saveCsvAs(table: ReportTable, name: string): Promise<void> {
    if (!savable) return;
    try {
      const how = await saveBlob(reportCsv(table), name);
      if (how === "unsupported") setSaved({ kind: "unsupported" });
      else if (how === "cancelled") setSaved({ kind: "idle" });
      else setSaved({ kind: "done", how, name });
    } catch {
      setSaved({ kind: "error" });
    }
  }

  const typeName = (type: WoRow["type"] | "total"): string =>
    type === "total" ? t({ message: "Total", context: "table total row" }) : woLabels.type[type];

  // The tables as shown: the same rows feed the screen and the CSV.
  const scanColumn = withoutScan.asked > 0;
  const woTable: ReportTable = {
    columns: [
      t`Type`,
      t`Created`,
      t`Done`,
      ...(scanColumn ? [t`Done without scan`] : []),
      t`Closed`,
      t`Open now`,
    ],
    rows: [
      ...woBlock.lines.map((l) => [
        typeName(l.type),
        String(l.created),
        String(l.done),
        ...(scanColumn ? [String(withoutScan.by_type[l.type])] : []),
        String(l.closed),
        String(l.open_now),
      ]),
      // Contracts §169.5: «of which», after Total (a quick fix is counted in Corrective); a quick
      // fix never asks for a scan. Shown once the period or the open work holds one.
      ...(quickLine.created + quickLine.done + quickLine.closed + quickLine.open_now > 0
        ? [
            [
              t`Quick fix (included above)`,
              String(quickLine.created),
              String(quickLine.done),
              ...(scanColumn ? ["0"] : []),
              String(quickLine.closed),
              String(quickLine.open_now),
            ],
          ]
        : []),
    ],
  };
  const requestTable: ReportTable = {
    columns: [t`Status`, t`Requests`],
    rows: [
      ...REQUEST_STATUS_ORDER.map((s: RequestStatus) => [
        requestLabels[s],
        String(reqBlock.by_status[s]),
      ]),
      [t({ message: "Total", context: "table total row" }), String(reqBlock.total)],
    ],
  };
  const pmTable: ReportTable = {
    columns: [t`PM`, t`Work orders`],
    rows: [
      [t`On time`, String(pm.on_time)],
      [t`Late`, String(pm.late)],
      [t`Still open past due`, String(pm.open_past_due)],
    ],
  };
  const quietTable = pmCaughtNothingTable(quiet, assetName, (id) => pmTitles.get(id) ?? id, {
    headers: {
      machine: t`Machine`,
      schedule: t`Schedule`,
      suggestion: t`Suggestion`,
      runs: t`PM runs`,
      breakdowns: t`Breakdowns`,
    },
    lengthen: t`Found nothing in any run. Lengthen the interval, or turn it into a walk-round.`,
    checklist: t`Broke down although its PM ran on time. Check what the checklist looks at.`,
  });
  const downTable: ReportTable =
    downGroup === "reason"
      ? {
          columns: [t`Reason`, t`Downtime (h)`, t`Stops`],
          rows: downByReason.rows.map((r) => [r.label, plain(r.hours, 2), String(r.stops)]),
        }
      : {
          columns: [t`Asset`, t`Downtime (h)`, t`Stops`],
          rows: down.top.map((r) => [assetName(r.asset_id), plain(r.hours, 2), String(r.stops)]),
        };
  const reliabilityTable: ReportTable = {
    columns: [
      t`Asset`,
      t`Failures`,
      t`Downtime (h)`,
      t`MTBF (h)`,
      t`MTTR (h)`,
      t`Availability (%)`,
    ],
    rows: reliabilityRows(
      reliability,
      assetName,
      t({ message: "Total", context: "table total row" }),
    ),
  };
  // Contracts §59.3: the CSV writes the quantity alone and the unit in its own column.
  const partsReport = partsTable(usedParts.top, (id) => partLabels.get(id), {
    part: t`Part`,
    quantity: t`Quantity`,
    unit: t`Unit`,
    cost: t`Cost`,
  });
  // Contracts §67.2: money to the cent in the table and its CSV.
  const labourReport = labourTable(labour, assetName, {
    asset: t`Asset`,
    hours: t`Labour (h)`,
    cost: t`Labour cost`,
    entries: t`Entries`,
  });
  const byPersonTable = laborByPersonTable(
    byPerson,
    (id) => personNames.get(id) ?? t`Unknown person`,
    zone,
    {
      person: t`Person`,
      day: t`Day`,
      hours: t`Labour (h)`,
      cost: t`Labour cost`,
      entries: t`Entries`,
    },
  );
  // Contracts §107.6: the requesters' answers (the replica holds a site's only for its managers).
  const surveyName = (kind: "asset" | "technician", key: string): string =>
    kind === "asset"
      ? assetName(key)
      : key === UNASSIGNED
        ? t`Unassigned`
        : (personNames.get(key) ?? t`Unknown person`);
  const surveyReport = surveyTable(
    survey,
    surveyName,
    {
      name: t`Asset or technician`,
      kind: t`By`,
      answers: t`Answers`,
      yes: t`Yes`,
      share: t`Helped`,
    },
    { asset: t`Asset`, technician: t`Technician` },
  );
  const costReport = costTable(cost, assetName, {
    asset: t`Asset`,
    labor: t`Labour`,
    parts: t`Parts`,
    other: t`Other`,
    total: t({ message: "Total", context: "table total row" }),
  });

  const valueReport = assetValueTable(valueBlock, assetName, {
    asset: t`Asset`,
    purchased: t`Purchased`,
    cost: t`Cost`,
    life: t`Life (months)`,
    value: t`Current value`,
    maintenance: t`Maintenance so far`,
  });
  /** The value is as of today: its file is named by today's date. */
  const valueFile = `lkup-report-asset-value-${dateInZone(now, zone)}.csv`;
  async function exportValue(): Promise<void> {
    if (!savable) return;
    const name = valueFile;
    try {
      const how = await saveBlob(reportCsv(valueReport), name);
      if (how === "unsupported") setSaved({ kind: "unsupported" });
      else if (how === "cancelled") setSaved({ kind: "idle" });
      else setSaved({ kind: "done", how, name });
    } catch {
      setSaved({ kind: "error" });
    }
  }
  const valueTotal = money(valueBlock.total_value);
  const costTotal = money(valueBlock.total_cost);

  const staleReport = staleTable(
    stale,
    (ms, siteOf) => dateInZone(ms, siteZones.get(siteOf) ?? "UTC"),
    {
      part: t`Part`,
      onHand: t`On hand`,
      unit: t`Unit`,
      value: t`Value`,
      last: t`Last movement`,
    },
    t`never`,
  );

  const loadReport = technicianLoadTable(
    technicianLoad,
    (id) => personNames.get(id) ?? t`Unknown person`,
    {
      person: t`Person`,
      week: t`Week of`,
      planned: t`Planned (h)`,
      capacity: t`Capacity (h)`,
      load: t`Load (%)`,
    },
  );

  /** The load looks ahead from this week: its file is named by its weeks, not the period. */
  const loadFirst = loadWeeks[0] ?? "";
  const loadLast = addDays(loadWeeks[loadWeeks.length - 1] ?? loadFirst, 6);
  const loadFile = `lkup-report-technician-load-${loadFirst}-${loadLast}.csv`;
  async function exportLoad(): Promise<void> {
    if (!savable) return;
    const name = loadFile;
    try {
      const how = await saveBlob(reportCsv(loadReport), name);
      if (how === "unsupported") setSaved({ kind: "unsupported" });
      else if (how === "cancelled") setSaved({ kind: "idle" });
      else setSaved({ kind: "done", how, name });
    } catch {
      setSaved({ kind: "error" });
    }
  }

  /** Stale stock is as of today, not of the period: its file is named by today's date. */
  const staleFile = `lkup-report-stale-stock-${staleDays}d-${dateInZone(now, zone)}.csv`;
  async function exportStale(): Promise<void> {
    if (!savable) return;
    const name = staleFile;
    try {
      const how = await saveBlob(reportCsv(staleReport), name);
      if (how === "unsupported") setSaved({ kind: "unsupported" });
      else if (how === "cancelled") setSaved({ kind: "idle" });
      else setSaved({ kind: "done", how, name });
    } catch {
      setSaved({ kind: "error" });
    }
  }

  // Contracts §100.7: Stock value — each storeroom of the chosen site (or of every site of the
  // person's) as of now; on /reports only, not a dashboard tile (a new block old phones can't draw).
  const wantStockValue = !embed;
  const partData = usePartData();
  const valueSites = useMemo(
    () => new Set(site ? [site] : sites.map((s) => s.entity_id)),
    [site, sites],
  );
  const valueLines = useMemo(
    () => (wantStockValue ? stockValueLines(partData, valueSites) : []),
    [wantStockValue, partData, valueSites],
  );
  const valueSiteName = (id: string) =>
    fieldString(
      allSites.find((s) => s.entity_id === id),
      "name",
    ) ?? "";
  // Contracts §113.3: the total line and the note count each part once, though it is on the
  // lines of every storeroom that holds it.
  const valueParts = useMemo(
    () =>
      stockValueTotals(
        partData.parts,
        partData.stock,
        valueLines.map((l) => l.storeroom_id),
      ),
    [partData.parts, partData.stock, valueLines],
  );
  const stockValueReport = stockValueTable(
    valueLines,
    valueSiteName,
    {
      site: t`Site`,
      storeroom: t`Storeroom`,
      parts: t`Parts in stock`,
      withoutCost: t`Without a cost`,
      value: t`Value`,
      total: t({ message: "Total", context: "table total row" }),
      removed: t`removed`,
    },
    valueParts,
  );
  const stockValueTotal = valueLines.reduce((sum, l) => Math.round((sum + l.value) * 100) / 100, 0);
  const stockValueCompleteness = {
    based_on: valueParts.parts_in_stock,
    gaps:
      valueParts.without_cost > 0
        ? [{ kind: "no_unit_cost" as const, count: valueParts.without_cost }]
        : [],
  };
  /** Stock value is as of today: its file is named by today's date. */
  const stockValueFile = `lkup-report-stock-value-${dateInZone(now, zone)}.csv`;
  async function exportStockValue(): Promise<void> {
    if (!savable) return;
    try {
      const how = await saveBlob(reportCsv(stockValueReport), stockValueFile);
      if (how === "unsupported") setSaved({ kind: "unsupported" });
      else if (how === "cancelled") setSaved({ kind: "idle" });
      else setSaved({ kind: "done", how, name: stockValueFile });
    } catch {
      setSaved({ kind: "error" });
    }
  }

  // Contracts §103.10: the value received from purchase orders in the period, by the PO's vendor
  // and by month, at the chosen site (or every site of the person's); /reports only.
  const purchasing = usePurchasing();
  const vendorData = useVendors();
  const spend = useMemo(
    () =>
      wantValue && period
        ? spendOf(
            purchasing,
            period.from,
            period.to,
            valueSites,
            zone,
            (id) => vendorData.byId.get(id)?.name ?? "",
          )
        : null,
    [wantValue, period, purchasing, valueSites, zone, vendorData.byId],
  );
  const spendHeaders = {
    pos: t`Purchase orders`,
    value: t`Received value`,
    total: t({ message: "Total", context: "table total row" }),
  };
  const spendVendorReport = spendTable(spend?.byVendor ?? [], {
    ...spendHeaders,
    first: t`Vendor`,
  });
  const spendMonthReport = spendTable(spend?.byMonth ?? [], { ...spendHeaders, first: t`Month` });
  const spendCompleteness = {
    based_on: spend?.receipts ?? 0,
    gaps:
      spend && spend.withoutPrice > 0
        ? [{ kind: "no_unit_cost" as const, count: spend.withoutPrice }]
        : [],
  };

  const exportDisabled = !period || !savable;
  // Contracts §95.2: which block's PDF or Excel file the server is making.
  const [making, setMaking] = useState<string | null>(null);
  const siteWord = site
    ? (fieldString(
        sites.find((s) => s.entity_id === site),
        "name",
      ) ?? "")
    : t`All my sites`;
  const periodWords = period
    ? `${formatDay(period.from, zone, i18n.locale)} – ${formatDay(period.to - 1, zone, i18n.locale)}`
    : "";

  /**
   * Contracts §95.2: a block as a table PDF or an Excel file through §70's `POST
   * /api/print/table.*` — the same rows as the screen and the CSV, the period and the site as its
   * filters line, the file named like the block's CSV. Online only.
   */
  async function exportFile(
    kind: TableKind,
    block: string,
    title: string,
    table: ReportTable,
    numericFrom: number,
    csvName: string,
    filters = [periodWords, siteWord].filter(Boolean).join(" · "),
  ): Promise<void> {
    if (!savable) return;
    setMaking(`${block}.${kind}`);
    try {
      const body = reportTableBody(
        kind,
        `report_${block.replaceAll("-", "_")}`,
        title,
        filters,
        table,
        numericFrom,
      );
      const file = await fetchTableFile(kind, body, i18n.locale);
      const name = csvName.replace(/\.csv$/, `.${kind}`);
      const how = await saveBlob(file.blob, name);
      if (how === "unsupported") setSaved({ kind: "unsupported" });
      else if (how === "cancelled") setSaved({ kind: "idle" });
      else setSaved({ kind: "done", how, name });
    } catch {
      setSaved({ kind: "server" });
    } finally {
      setMaking(null);
    }
  }
  /** The file being made for a block (the downtime block makes its by-reason file too). */
  const makingOf = (id: string): TableKind | null => {
    if (making === null) return null;
    const [block, kind] = making.split(".");
    const owner = block === "downtime-by-reason" ? "downtime" : block;
    return owner === id ? (kind as TableKind) : null;
  };
  /** The file name of a block of the period (its CSV's, before the extension changes). */
  const periodFile = (block: string): string =>
    period ? reportFileName(block, period, zone) : `lkup-report-${block}.csv`;

  return (
    <>
      {embed ? null : (
        <>
          <PageHeader
            title={t`Reports`}
            description={t`Counts and totals from the data on this device, for a period and a site. Every block says what it is based on.`}
          />
          <ReportLibrary />
          <p className="ui-muted csv-help" data-testid="downtime-import-link">
            <Trans>
              History on paper or in a spreadsheet?{" "}
              <Link to="/downtime/import">Import downtime</Link> — one row per stop, with the
              machine, the times and the reason.
            </Trans>
          </p>
          <div className="settings__toolbar reports__toolbar" data-testid="reports-filters">
            <Field label={t`Period`} htmlFor={periodId}>
              <Select
                id={periodId}
                value={kind}
                onChange={(e) => setKind(e.target.value as PeriodKind)}
              >
                <option value="week">{t`This week`}</option>
                <option value="month">{t`This month`}</option>
                <option value="quarter">{t`This quarter`}</option>
                <option value="custom">{t`Custom range`}</option>
              </Select>
            </Field>
            {kind === "custom" ? (
              <>
                <Field label={t`From`} htmlFor={fromId}>
                  <Input
                    id={fromId}
                    type="date"
                    value={fromDate}
                    max={toDate || undefined}
                    onChange={(e) => setFromDate(e.target.value)}
                  />
                </Field>
                <Field
                  label={t`To`}
                  htmlFor={toId}
                  error={badRange ? t`The end date is before the start date.` : undefined}
                >
                  <Input
                    id={toId}
                    type="date"
                    value={toDate}
                    min={fromDate || undefined}
                    invalid={badRange}
                    onChange={(e) => setToDate(e.target.value)}
                  />
                </Field>
              </>
            ) : null}
            {sites.length > 1 ? (
              <Field label={t`Site`} htmlFor={siteId}>
                <Select id={siteId} value={site} onChange={(e) => setSite(e.target.value)}>
                  <option value="">{t`All my sites`}</option>
                  {sites.map((s) => (
                    <option key={s.entity_id} value={s.entity_id}>
                      {fieldString(s, "name")}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
          </div>
          <p className="ui-muted settings__note" data-testid="reports-period">
            {period ? (
              <Trans>
                {formatDay(period.from, zone, i18n.locale)} –{" "}
                {formatDay(period.to - 1, zone, i18n.locale)}
              </Trans>
            ) : (
              <Trans>Choose the first and the last day of the range.</Trans>
            )}
          </p>
          {savable ? null : (
            <p className="settings__note export__error" role="alert">
              <Trans>This device cannot save files. Export from a desktop browser.</Trans>
            </p>
          )}
        </>
      )}

      {wantWo ? (
        <ReportBlock
          id="work-orders"
          making={makingOf("work-orders")}
          onFile={(k) =>
            void exportFile(
              k,
              "work-orders",
              t`Work orders by type`,
              woTable,
              1,
              periodFile("work-orders"),
            )
          }
          title={<Trans>Work orders</Trans>}
          completeness={woBlock.completeness}
          noun="work_orders"
          onExport={() => void exportCsv("work-orders", woTable)}
          exportDisabled={exportDisabled}
        >
          <Board columns="repeat(3, minmax(0, 1fr))" className="report__counters" tone="wall">
            <Cell
              label={woLabels.status.open}
              value={<span className="ui-mono">{woBlock.open_by_status.open}</span>}
            />
            <Cell
              label={woLabels.status.in_progress}
              value={<span className="ui-mono">{woBlock.open_by_status.in_progress}</span>}
            />
            <Cell
              label={woLabels.status.on_hold}
              value={
                <span
                  className="ui-mono"
                  data-tone={woBlock.open_by_status.on_hold > 0 ? "warn" : undefined}
                >
                  {woBlock.open_by_status.on_hold}
                </span>
              }
            />
          </Board>
          <Table table={woTable} caption={t`Work orders by type`} monoFrom={1} />
        </ReportBlock>
      ) : null}

      {wantRequests ? (
        <ReportBlock
          id="requests"
          making={makingOf("requests")}
          onFile={(k) =>
            void exportFile(
              k,
              "requests",
              t`Requests by status`,
              requestTable,
              1,
              periodFile("requests"),
            )
          }
          title={<Trans>Requests</Trans>}
          completeness={reqBlock.completeness}
          noun="requests"
          onExport={() => void exportCsv("requests", requestTable)}
          exportDisabled={exportDisabled}
        >
          <Table table={requestTable} caption={t`Requests by status`} monoFrom={1} />
        </ReportBlock>
      ) : null}

      {/* Contracts §107.6: the requester's «Did it help?» (the full page only, not a dashboard tile). */}
      {embed ? null : (
        <ReportBlock
          id="survey"
          making={makingOf("survey")}
          onFile={(k) =>
            void exportFile(k, "survey", t`Did it help?`, surveyReport, 2, periodFile("survey"))
          }
          title={<Trans>Did it help?</Trans>}
          completeness={{
            based_on: survey.answers,
            gaps: survey.no_asset > 0 ? [{ kind: "no_asset", count: survey.no_asset }] : [],
          }}
          noun="answers"
          summary={
            survey.answers > 0
              ? t`${survey.yes} of ${survey.answers} said it helped (${shareText(survey)})`
              : undefined
          }
          onExport={() => void exportCsv("survey", surveyReport)}
          exportDisabled={exportDisabled}
        >
          <Table
            table={surveyReport}
            caption={peopleOn ? t`Answers by asset and by technician` : t`Answers by asset`}
            monoFrom={2}
            empty={t`No requester answered in this period.`}
          />
        </ReportBlock>
      )}

      {wantPm ? (
        <ReportBlock
          id="pm"
          making={makingOf("pm")}
          onFile={(k) => void exportFile(k, "pm", t`PM on time`, pmTable, 1, periodFile("pm"))}
          title={<Trans>PM on time</Trans>}
          completeness={pm.completeness}
          noun="pm"
          onExport={() => void exportCsv("pm", pmTable)}
          exportDisabled={exportDisabled}
        >
          <Board columns="repeat(3, minmax(0, 1fr))" className="report__counters" tone="wall">
            <Cell label={t`On time`} value={<span className="ui-mono">{pm.on_time}</span>} />
            <Cell
              label={t`Late`}
              value={
                <span className="ui-mono" data-tone={pm.late > 0 ? "warn" : undefined}>
                  {pm.late}
                </span>
              }
            />
            <Cell
              label={t`Still open past due`}
              value={
                <span className="ui-mono" data-tone={pm.open_past_due > 0 ? "stop" : undefined}>
                  {pm.open_past_due}
                </span>
              }
            />
          </Board>
        </ReportBlock>
      ) : null}

      {wantQuiet ? (
        <ReportBlock
          id="pm-caught-nothing"
          making={makingOf("pm-caught-nothing")}
          onFile={(k) =>
            void exportFile(
              k,
              "pm-caught-nothing",
              t`PM that caught nothing`,
              quietTable,
              3,
              periodFile("pm-caught-nothing"),
            )
          }
          title={<Trans>PM that caught nothing</Trans>}
          completeness={quiet.completeness}
          noun="pm"
          onExport={() => void exportCsv("pm-caught-nothing", quietTable)}
          exportDisabled={exportDisabled}
        >
          <p className="ui-muted report__note" data-testid="pm-caught-nothing-rules">
            <Trans>
              A schedule is listed when it was finished at least 3 times in the period and no run
              found anything: no failed checklist item, no work order made from it, no parts used or
              reserved. A machine is listed when it broke down at least twice in the period although
              its PM was finished on time.
            </Trans>
          </p>
          <Table
            table={quietTable}
            caption={t`PM that caught nothing`}
            monoFrom={3}
            empty={t`No PM found nothing in this period.`}
          />
        </ReportBlock>
      ) : null}

      {wantDowntime ? (
        <ReportBlock
          id="downtime"
          making={makingOf("downtime")}
          onFile={(k) => {
            const block = downGroup === "reason" ? "downtime-by-reason" : "downtime";
            const title =
              downGroup === "reason" ? t`Downtime by reason` : t`Downtime by asset, top ten`;
            void exportFile(k, block, title, downTable, 1, periodFile(block));
          }}
          title={
            downGroup === "reason" ? (
              <Trans>Downtime by reason</Trans>
            ) : (
              <Trans>Downtime by asset</Trans>
            )
          }
          completeness={down.completeness}
          noun="stops"
          summary={t`${hours(down.total_hours)} in total`}
          onExport={() =>
            void exportCsv(downGroup === "reason" ? "downtime-by-reason" : "downtime", downTable)
          }
          exportDisabled={exportDisabled}
        >
          <div className="settings__toolbar reports__toolbar">
            <Field label={t`Group by`} htmlFor={downGroupId}>
              <Select
                id={downGroupId}
                value={downGroup}
                onChange={(e) => setDownGroup(e.target.value === "reason" ? "reason" : "asset")}
                data-testid="report-downtime-group"
              >
                <option value="asset">{t`Asset`}</option>
                <option value="reason">{t`Reason`}</option>
              </Select>
            </Field>
          </div>
          <Table
            table={downTable}
            caption={downGroup === "reason" ? t`Downtime by reason` : t`Downtime by asset, top ten`}
            monoFrom={1}
          />
        </ReportBlock>
      ) : null}

      {wantReliability ? (
        <ReportBlock
          id="reliability"
          making={makingOf("reliability")}
          onFile={(k) =>
            void exportFile(
              k,
              "reliability",
              t`Reliability by asset, the ten with the most breakdown hours`,
              reliabilityTable,
              1,
              periodFile("reliability"),
            )
          }
          title={<Trans>Reliability</Trans>}
          completeness={reliability.completeness}
          noun="failures"
          onExport={() => void exportCsv("reliability", reliabilityTable)}
          exportDisabled={exportDisabled}
        >
          <ReliabilityBoard
            figures={reliability.figures}
            unspecified={reliability.unspecified}
            repeats={reliability.repeats}
          />
          <Table
            table={reliabilityTable}
            caption={t`Reliability by asset, the ten with the most breakdown hours`}
            monoFrom={1}
          />
          <h3 className="report__subtitle">
            <Trans>Top problem codes</Trans>
          </h3>
          {reliability.top_problem_codes.length === 0 ? (
            <p className="ui-muted report__note">
              <Trans>No corrective work order was done in this period.</Trans>
            </p>
          ) : (
            <ProblemCodeList top={reliability.top_problem_codes} limit={10} />
          )}
          {period ? (
            <ReliabilityCheck
              scope={reliabilityScope}
              period={period}
              device={reliability.figures}
              events={siteEvents}
            />
          ) : null}
        </ReportBlock>
      ) : null}

      {wantParts ? (
        <ReportBlock
          id="parts"
          making={makingOf("parts")}
          onFile={(k) =>
            void exportFile(
              k,
              "parts",
              t`Parts consumed, top ten by cost`,
              partsReport,
              1,
              periodFile("parts"),
            )
          }
          title={<Trans>Parts consumed</Trans>}
          completeness={usedParts.completeness}
          noun="movements"
          summary={t`${money(usedParts.total_cost)} in total`}
          onExport={() => void exportCsv("parts", partsReport)}
          exportDisabled={exportDisabled}
        >
          <Table table={partsReport} caption={t`Parts consumed, top ten by cost`} monoFrom={1} />
        </ReportBlock>
      ) : null}

      {wantStale ? (
        <ReportBlock
          id="stale-stock"
          making={makingOf("stale-stock")}
          onFile={(k) =>
            void exportFile(
              k,
              "stale-stock",
              t`Parts with stock on hand that has not moved, by value`,
              staleReport,
              1,
              staleFile,
              [t`${staleDays} days`, siteWord].join(" · "),
            )
          }
          title={<Trans>Stale stock</Trans>}
          completeness={stale.completeness}
          noun="parts"
          summary={t`${money(stale.total_value)} standing still`}
          onExport={() => void exportStale()}
          exportDisabled={!savable}
        >
          <div className="settings__toolbar reports__toolbar">
            <Field label={t`Not moved for`} htmlFor={staleId}>
              <Select
                id={staleId}
                value={String(staleDays)}
                onChange={(e) => setStaleDays(Number(e.target.value))}
                data-testid="stale-days"
              >
                {[...STALE_DAYS_CHOICES]
                  .sort((a, b) => a - b)
                  .map((days) => (
                    <option key={days} value={days}>
                      {t`${days} days`}
                    </option>
                  ))}
              </Select>
            </Field>
          </div>
          <Table
            table={staleReport}
            caption={t`Parts with stock on hand that has not moved, by value`}
            monoFrom={1}
            empty={t`No stock has stood still that long.`}
          />
        </ReportBlock>
      ) : null}

      {wantStockValue ? (
        <ReportBlock
          id="stock-value"
          making={makingOf("stock-value")}
          onFile={(k) =>
            void exportFile(
              k,
              "stock-value",
              t`Stock value by storeroom`,
              stockValueReport,
              2,
              stockValueFile,
              siteWord,
            )
          }
          title={<Trans>Stock value</Trans>}
          completeness={stockValueCompleteness}
          noun="parts"
          summary={t`${money(stockValueTotal)} on hand`}
          onExport={() => void exportStockValue()}
          exportDisabled={!savable}
        >
          <Table
            table={stockValueReport}
            caption={t`Stock value by storeroom`}
            monoFrom={2}
            empty={t`No storeroom on this device yet.`}
          />
        </ReportBlock>
      ) : null}

      {spend ? (
        <>
          <ReportBlock
            id="spend-vendor"
            making={makingOf("spend-vendor")}
            onFile={(k) =>
              void exportFile(
                k,
                "spend-vendor",
                t`Spend by vendor`,
                spendVendorReport,
                1,
                periodFile("spend-vendor"),
              )
            }
            title={<Trans>Spend by vendor</Trans>}
            completeness={spendCompleteness}
            noun="movements"
            summary={t`${money(spend.total)} received from purchase orders`}
            onExport={() => void exportCsv("spend-vendor", spendVendorReport)}
            exportDisabled={exportDisabled}
          >
            <Table
              table={spendVendorReport}
              caption={t`Spend by vendor`}
              monoFrom={1}
              empty={t`Nothing received from purchase orders in this period.`}
            />
          </ReportBlock>
          <ReportBlock
            id="spend-month"
            making={makingOf("spend-month")}
            onFile={(k) =>
              void exportFile(
                k,
                "spend-month",
                t`Spend by month`,
                spendMonthReport,
                1,
                periodFile("spend-month"),
              )
            }
            title={<Trans>Spend by month</Trans>}
            completeness={spendCompleteness}
            noun="movements"
            summary={t`${money(spend.total)} received from purchase orders`}
            onExport={() => void exportCsv("spend-month", spendMonthReport)}
            exportDisabled={exportDisabled}
          >
            <Table
              table={spendMonthReport}
              caption={t`Spend by month`}
              monoFrom={1}
              empty={t`Nothing received from purchase orders in this period.`}
            />
          </ReportBlock>
        </>
      ) : null}

      {embed ? null : (
        <BudgetSection
          site={site}
          sites={sites}
          now={now}
          savable={savable}
          makingOf={makingOf}
          onFile={(kind, block, title, table, numericFrom, csvName, filters) =>
            void exportFile(kind, block, title, table, numericFrom, csvName, filters)
          }
          onCsv={(table, name) => void saveCsvAs(table, name)}
        />
      )}

      {laborOn ? (
        <>
          {wantLabour ? (
            <ReportBlock
              id="labour"
              making={makingOf("labour")}
              onFile={(k) =>
                void exportFile(
                  k,
                  "labour",
                  t`Labour by asset, top ten`,
                  labourReport,
                  1,
                  periodFile("labour"),
                )
              }
              title={<Trans>Labour hours by asset</Trans>}
              completeness={labour.completeness}
              noun="entries"
              summary={t`${hours(labour.total_hours)} · ${money(labour.total_cost)} in total`}
              onExport={() => void exportCsv("labour", labourReport)}
              exportDisabled={exportDisabled}
            >
              <Table table={labourReport} caption={t`Labour by asset, top ten`} monoFrom={1} />
            </ReportBlock>
          ) : null}
          {wantByPerson ? (
            <ReportBlock
              id="labour-by-person"
              making={makingOf("labour-by-person")}
              onFile={(k) =>
                void exportFile(
                  k,
                  "labour-by-person",
                  t`Labour by person and day`,
                  byPersonTable,
                  2,
                  periodFile("labour-by-person"),
                )
              }
              title={<Trans>Labour by person and day</Trans>}
              completeness={byPerson.completeness}
              noun="entries"
              summary={t`${hours(byPerson.total_hours)} · ${money(byPerson.total_cost)} in total`}
              onExport={() => void exportCsv("labour-by-person", byPersonTable)}
              exportDisabled={exportDisabled}
            >
              <Table table={byPersonTable} caption={t`Labour by person and day`} monoFrom={2} />
            </ReportBlock>
          ) : null}
          {wantCost ? (
            <ReportBlock
              id="cost"
              making={makingOf("cost")}
              onFile={(k) =>
                void exportFile(
                  k,
                  "cost",
                  t`Cost by asset, top ten`,
                  costReport,
                  1,
                  periodFile("cost"),
                )
              }
              title={<Trans>Total cost by asset</Trans>}
              completeness={cost.completeness}
              noun="records"
              summary={t`${money(cost.total)} in total`}
              onExport={() => void exportCsv("cost", costReport)}
              exportDisabled={exportDisabled}
            >
              <Table table={costReport} caption={t`Cost by asset, top ten`} monoFrom={1} />
            </ReportBlock>
          ) : null}
        </>
      ) : null}

      {wantValue ? (
        <ReportBlock
          id="asset-value"
          making={makingOf("asset-value")}
          onFile={(k) =>
            void exportFile(
              k,
              "asset-value",
              t`Assets by current value`,
              valueReport,
              2,
              valueFile,
              [dateInZone(now, zone), siteWord].join(" · "),
            )
          }
          title={<Trans>Assets value</Trans>}
          completeness={valueBlock.completeness}
          noun="assets"
          summary={t`Value ${valueTotal} of cost ${costTotal}`}
          onExport={() => void exportValue()}
          exportDisabled={!savable}
        >
          <Table
            table={valueReport}
            caption={t`Assets by current value`}
            monoFrom={1}
            empty={t`No asset has a purchase cost, date and expected life yet.`}
          />
        </ReportBlock>
      ) : null}

      {wantLoad ? (
        <ReportBlock
          id="technician-load"
          making={makingOf("technician-load")}
          onFile={(k) =>
            void exportFile(
              k,
              "technician-load",
              t`Planned hours against capacity, by person and week`,
              loadReport,
              2,
              loadFile,
              siteWord,
            )
          }
          title={<Trans>Technician load</Trans>}
          completeness={technicianLoad.completeness}
          noun="load"
          summary={t`This week and the next three`}
          onExport={() => void exportLoad()}
          exportDisabled={!savable}
        >
          <Table
            table={loadReport}
            caption={t`Planned hours against capacity, by person and week`}
            monoFrom={1}
            empty={t`Nobody to plan for on this site.`}
          />
        </ReportBlock>
      ) : null}

      <p className="export__status" aria-live="polite" data-testid="reports-status">
        {saved.kind === "done" && saved.how === "downloaded" ? (
          <Trans>Downloaded {saved.name}.</Trans>
        ) : null}
        {saved.kind === "done" && saved.how === "shared" ? (
          <Trans>Shared {saved.name}.</Trans>
        ) : null}
        {saved.kind === "unsupported" ? (
          <Trans>This device cannot save files. Export from a desktop browser.</Trans>
        ) : null}
        {saved.kind === "error" ? (
          <span className="export__error" role="alert">
            <Trans>The file could not be saved.</Trans>
          </span>
        ) : null}
        {saved.kind === "server" ? (
          <span className="export__error" role="alert">
            <Trans>
              The file could not be made. Check the connection to the server and try again.
            </Trans>
          </span>
        ) : null}
      </p>
    </>
  );
}

// ----- Reports → Budget (contracts §122.11) -----

/** A budget table as shown: money in the site's currency, «Over by …» in the alarm colour. */
function BudgetTable({
  table,
  caption,
  monoFrom,
  over,
  testId,
}: {
  table: ReportTable;
  caption: string;
  monoFrom: number;
  /** Per row: the remaining is negative. */
  over: readonly boolean[];
  testId: string;
}) {
  const last = table.columns.length - 1;
  return (
    <div data-testid={testId}>
      <AdminTable<string[]>
        caption={caption}
        className="report__table"
        rowKey={(row) => row.join("\u001f")}
        rows={table.rows}
        empty=""
        columns={table.columns.map((header, i) => ({
          key: String(i),
          header,
          render: (row: string[]) => {
            const text = row[i] ?? "";
            const index = table.rows.indexOf(row);
            return i === last && over[index] ? (
              <span className="budget-over" data-testid="budget-over">
                {text}
              </span>
            ) : (
              text
            );
          },
          align: i >= monoFrom ? ("end" as const) : ("start" as const),
          mono: i >= monoFrom,
          phone:
            i === 0 ? ("title" as const) : i === last ? ("end" as const) : ("labeled" as const),
        }))}
      />
    </div>
  );
}

/**
 * The fixed sentence of Reports → Budget (contracts §122.5, Decision 4): what parts spend is — every
 * receipt, with or without a purchase order, and never the opening stock of an import — and that this
 * differs on purpose from «Spend by month», which counts only receipts against purchase orders (§103.10).
 */
function PartsSpendNote() {
  return (
    <Trans>
      Parts count when they are received, with or without a purchase order, not when they are used.
      The opening stock of an import is not counted. This differs on purpose from Spend by month,
      which counts only receipts against purchase orders.
    </Trans>
  );
}

/**
 * The gap beside the budget (contracts §122.6, review M3): the value of parts used at a site in the
 * year that the budget never counted because they were not received here (per part, used minus
 * received in the year, floored at 0). Nothing while there is none.
 */
function UnreceivedNote({ amount, site }: { amount: string; site?: string }) {
  return (
    <p className="ui-muted report__note" data-testid="budget-unreceived">
      {site ? `${site} · ` : null}
      <Trans>Parts used that were never received here: {amount} — not counted in the budget</Trans>
    </p>
  );
}

/**
 * Budget against spend (contracts §122.11), after Spend by month; /reports only. It follows the Site
 * select and ignores the period: its own fiscal year decides. A site: Budget by GL code and Budget
 * by month; all sites: Budget by site, a total per currency. Only for the sites whose costs the person
 * sees. Parts count when they are received (`PartsSpendNote` says exactly what that is).
 */
function BudgetSection({
  site,
  sites,
  now,
  savable,
  makingOf,
  onFile,
  onCsv,
}: {
  site: string;
  sites: readonly EditableState[];
  now: number;
  savable: boolean;
  makingOf: (id: string) => TableKind | null;
  onFile: (
    kind: TableKind,
    block: string,
    title: string,
    table: ReportTable,
    numericFrom: number,
    csvName: string,
    filters: string,
  ) => void;
  onCsv: (table: ReportTable, name: string) => void;
}) {
  const { t, i18n } = useLingui();
  const actor = useActor();
  const start = useFiscalStartMonth();
  const yearId = useId();
  const visible = useMemo(
    () => sites.filter((s) => actor !== null && seesCosts(actor, s.entity_id)),
    [sites, actor],
  );
  // One site chosen — or the only one the person has: its blocks; else the sites side by side.
  const single =
    site !== ""
      ? visible.find((s) => s.entity_id === site)
      : visible.length === 1
        ? visible[0]
        : undefined;
  const scope = single ? [single] : visible;
  const data = useBudgetData(scope.length > 0);
  const zoneOf = (s: EditableState): string => pmZone(fieldString(s, "timezone"));
  const baseZone = single ? zoneOf(single) : deviceZone();
  const current = fiscalYearOf(now, baseZone, start);
  const [chosen, setChosen] = useState<number | null>(null);
  const years = useMemo(() => {
    const set = new Set<number>([current - 2, current - 1, current, current + 1]);
    const ids = new Set(scope.map((s) => s.entity_id));
    for (const b of data?.budgets ?? []) if (ids.has(b.site_id)) set.add(b.year);
    return [...set].sort((a, b) => b - a);
  }, [current, data, scope]);
  const year = chosen !== null && years.includes(chosen) ? chosen : current;
  if (scope.length === 0 || !data) return null;

  const label = fiscalYearLabel(year, start, i18n.locale);
  const codeText = (id: string) => {
    const row = data.codes.byId.get(id);
    return { code: row?.code ?? "", name: row?.name ?? "" };
  };
  const statusFor = (s: EditableState) =>
    statusOf(data, {
      siteId: s.entity_id,
      year,
      timeZone: zoneOf(s),
      startMonth: start,
      now,
    });
  const moneyIn = (currency: string | null) => (v: number) => formatCost(v, i18n.locale, currency);
  const over = (amount: string) => t`Over by ${amount}`;
  const none = "—";
  const total = t({ message: "Total", context: "table total row" });

  const yearField = (
    <Field label={t`Fiscal year`} htmlFor={yearId}>
      <Select
        id={yearId}
        value={String(year)}
        data-testid="budget-year-select"
        onChange={(e) => setChosen(Number(e.target.value))}
      >
        {years.map((y) => (
          <option key={y} value={String(y)}>
            {fiscalYearLabel(y, start, i18n.locale)}
          </option>
        ))}
      </Select>
    </Field>
  );

  if (!single) {
    const lines: BudgetSiteLine[] = scope.map((s) => ({
      site: fieldString(s, "name") ?? "",
      currency: fieldString(s, "currency") ?? "",
      status: statusFor(s),
    }));
    const table = budgetBySiteTable(
      lines,
      {
        site: t`Site`,
        currency: t`Currency`,
        budget: t`Budget`,
        spent: t`Spent`,
        committed: t`Committed`,
        remaining: t`Remaining`,
        total: (currency) => t`Total (${currency})`,
        none,
        over,
      },
      moneyIn,
    );
    const csvName = budgetFileName("by-site", null, year);
    // review L3: the sites without a budget are in no total row; the note names what they spent
    const unbudgeted = unbudgetedSpend(lines);
    const unbudgetedWords = unbudgeted
      .map((u) => `${u.site} ${moneyIn(u.currency || null)(u.spent)}`)
      .join("; ");
    const flags = table.rows.map((_, i) => {
      const row = table.csv?.rows[i];
      return Number(row?.[5] ?? 0) < 0;
    });
    const based = lines.reduce(
      (n, l) => n + l.status.byGl.length + (l.status.total.budget !== null ? 1 : 0),
      0,
    );
    return (
      <div className="report-budget" data-testid="report-budget">
        <h2 className="report__title">
          <Trans>Budget</Trans>
        </h2>
        <div className="settings__toolbar reports__toolbar">{yearField}</div>
        <ReportBlock
          id="budget-by-site"
          making={makingOf("budget-by-site")}
          onFile={(kind) =>
            onFile(kind, "budget-by-site", t`Budget by site`, table, 2, csvName, label)
          }
          title={<Trans>Budget by site</Trans>}
          completeness={{ based_on: based, gaps: [] }}
          noun="records"
          onExport={() => onCsv(table, csvName)}
          exportDisabled={!savable}
        >
          <BudgetTable
            table={table}
            caption={t`Budget by site`}
            monoFrom={2}
            over={flags}
            testId="budget-by-site"
          />
          {unbudgeted.length > 0 ? (
            <p className="ui-muted report__note" data-testid="budget-unbudgeted">
              <Trans>Spent at sites without a budget, not in the totals: {unbudgetedWords}</Trans>
            </p>
          ) : null}
          {lines.map((l) =>
            l.status.gaps.used_not_received > 0 ? (
              <UnreceivedNote
                key={l.site}
                site={l.site}
                amount={moneyIn(l.currency || null)(l.status.gaps.used_not_received)}
              />
            ) : null,
          )}
          <p className="ui-muted report__note" data-testid="budget-notes">
            <PartsSpendNote />
          </p>
        </ReportBlock>
      </div>
    );
  }

  const status = statusFor(single);
  const siteName = fieldString(single, "name") ?? "";
  const currency = fieldString(single, "currency");
  const money = moneyIn(currency);
  const glTable = budgetByGlTable(
    status,
    {
      code: t`GL code`,
      name: t`Name`,
      budget: t`Budget`,
      spent: t`Spent`,
      committed: t`Committed`,
      remaining: t`Remaining`,
      siteTotal: t`Site total`,
      noGl: t`No GL code`,
      over,
      sum: t`sum of GL budgets`,
      none,
    },
    money,
    codeText,
  );
  const monthTable = budgetByMonthTable(
    status,
    {
      month: t`Month`,
      labour: t`Labour`,
      other: t`Other costs`,
      parts: t`Parts received`,
      total,
      cumulative: t`Cumulative`,
      yearTotal: total,
    },
    money,
  );
  const spentWords = money(status.total.spent);
  const budgetWords = money(status.total.budget ?? 0);
  const glFile = budgetFileName("by-gl", siteName, year);
  const monthFile = budgetFileName("by-month", siteName, year);
  const filters = [label, siteName].join(" · ");
  const lineCount =
    data.spend.filter(
      (l) => l.site_id === single.entity_id && l.at >= status.from && l.at < status.to,
    ).length +
    (status.current ? data.committed.filter((l) => l.site_id === single.entity_id).length : 0);
  const completeness = {
    based_on: lineCount,
    gaps: [
      ...(status.gaps.no_rate > 0
        ? [{ kind: "no_rate" as const, count: status.gaps.no_rate }]
        : []),
      ...(status.gaps.no_unit_cost > 0
        ? [{ kind: "no_unit_cost" as const, count: status.gaps.no_unit_cost }]
        : []),
    ],
  };
  const glOver = [...status.byGl, status.total].map((l) => l.remaining !== null && l.remaining < 0);
  const notes = (
    <>
      {status.gaps.committed_no_price > 0 ? (
        <p className="ui-muted report__note" data-testid="budget-no-price">
          <Plural
            value={status.gaps.committed_no_price}
            one="# order line without a price"
            other="# order lines without a price"
          />
        </p>
      ) : null}
      {status.over_total ? (
        <p className="ui-muted report__note" data-testid="budget-over-total">
          <Trans>The GL budgets add up to more than the site's budget.</Trans>
        </p>
      ) : null}
      {status.gaps.used_not_received > 0 ? (
        <UnreceivedNote amount={money(status.gaps.used_not_received)} />
      ) : null}
      <p className="ui-muted report__note" data-testid="budget-notes">
        <PartsSpendNote />
      </p>
    </>
  );
  return (
    <div className="report-budget" data-testid="report-budget">
      <h2 className="report__title">
        <Trans>Budget</Trans>
      </h2>
      <div className="settings__toolbar reports__toolbar">{yearField}</div>
      <ReportBlock
        id="budget-by-gl"
        making={makingOf("budget-by-gl")}
        onFile={(kind) =>
          onFile(kind, "budget-by-gl", t`Budget by GL code`, glTable, 2, glFile, filters)
        }
        title={<Trans>Budget by GL code</Trans>}
        completeness={completeness}
        noun="records"
        summary={
          status.total.budget !== null
            ? t`${spentWords} spent of ${budgetWords}`
            : t`${spentWords} spent`
        }
        onExport={() => onCsv(glTable, glFile)}
        exportDisabled={!savable}
      >
        <BudgetTable
          table={glTable}
          caption={t`Budget by GL code`}
          monoFrom={2}
          over={glOver}
          testId="budget-by-gl"
        />
        {notes}
      </ReportBlock>
      <ReportBlock
        id="budget-by-month"
        making={makingOf("budget-by-month")}
        onFile={(kind) =>
          onFile(kind, "budget-by-month", t`Budget by month`, monthTable, 1, monthFile, filters)
        }
        title={<Trans>Budget by month</Trans>}
        completeness={completeness}
        noun="records"
        onExport={() => onCsv(monthTable, monthFile)}
        exportDisabled={!savable}
      >
        <BudgetTable
          table={monthTable}
          caption={t`Budget by month`}
          monoFrom={1}
          over={[]}
          testId="budget-by-month"
        />
      </ReportBlock>
    </div>
  );
}

function formatDay(ms: number, zone: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: zone }).format(ms);
  } catch {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(ms);
  }
}

type Noun =
  | "work_orders"
  | "requests"
  | "answers"
  | "pm"
  | "stops"
  | "failures"
  | "movements"
  | "entries"
  | "parts"
  | "records"
  | "load"
  // contracts §102.4
  | "assets";

/** The sentence under a block: what it is based on, then each gap (contracts §42). */
export function CompletenessNote({
  completeness,
  noun,
}: {
  completeness: Completeness;
  noun: Noun;
}) {
  const n = completeness.based_on;
  const basedOn = (() => {
    switch (noun) {
      case "work_orders":
        return <Plural value={n} one="Based on # work order" other="Based on # work orders" />;
      case "requests":
        return <Plural value={n} one="Based on # request" other="Based on # requests" />;
      case "answers":
        return (
          <Plural
            value={n}
            one="Based on # requester's answer"
            other="Based on # requesters' answers"
          />
        );
      case "pm":
        return (
          <Plural
            value={n}
            one="Based on # PM work order done in the period"
            other="Based on # PM work orders done in the period"
          />
        );
      case "stops":
        return <Plural value={n} one="Based on # stop" other="Based on # stops" />;
      case "failures":
        return (
          <Plural
            value={n}
            one="Based on # breakdown that started in the period"
            other="Based on # breakdowns that started in the period"
          />
        );
      case "movements":
        return (
          <Plural value={n} one="Based on # stock movement" other="Based on # stock movements" />
        );
      case "entries":
        return <Plural value={n} one="Based on # time entry" other="Based on # time entries" />;
      case "parts":
        return (
          <Plural
            value={n}
            one="Based on # part with stock on hand"
            other="Based on # parts with stock on hand"
          />
        );
      case "assets":
        return (
          <Plural
            value={n}
            one="Based on # asset with a purchase cost, date and expected life"
            other="Based on # assets with a purchase cost, date and expected life"
          />
        );
      case "load":
        return (
          <Plural
            value={n}
            one="Based on # open work order or planned PM"
            other="Based on # open work orders and planned PM"
          />
        );
      default:
        return <Plural value={n} one="Based on # record" other="Based on # records" />;
    }
  })();
  return (
    <p className="ui-muted report__note" data-testid="report-note">
      {basedOn}
      {completeness.gaps.map((g) => (
        <span key={g.kind}>
          {"; "}
          <Gap kind={g.kind} count={g.count} />
        </span>
      ))}
      .
    </p>
  );
}

function Gap({ kind, count }: { kind: Completeness["gaps"][number]["kind"]; count: number }) {
  switch (kind) {
    case "not_judged":
      return (
        <Plural
          value={count}
          one="# schedule found nothing but ran fewer than 3 times in the period and is not judged"
          other="# schedules found nothing but ran fewer than 3 times in the period and are not judged"
        />
      );
    case "no_value_data":
      return (
        <Plural
          value={count}
          one="# asset has no purchase cost, date or expected life and is left out"
          other="# assets have no purchase cost, date or expected life and are left out"
        />
      );
    case "no_asset":
      return (
        <Plural
          value={count}
          one="# has no asset and is left out of the per-asset blocks"
          other="# have no asset and are left out of the per-asset blocks"
        />
      );
    case "no_due_date":
      return (
        <Plural
          value={count}
          one="# has no due date and is not counted as on time or late"
          other="# have no due date and are not counted as on time or late"
        />
      );
    case "ongoing":
      return (
        <Plural
          value={count}
          one="# is still ongoing and counts up to now"
          other="# are still ongoing and count up to now"
        />
      );
    case "unspecified":
      return (
        <Plural
          value={count}
          one="# stop has no reason and is not counted as a failure"
          other="# stops have no reason and are not counted as failures"
        />
      );
    case "no_unit_cost":
      return (
        <Plural
          value={count}
          one="# has no unit cost and counts as 0"
          other="# have no unit cost and count as 0"
        />
      );
    case "no_rate":
      return (
        <Plural
          value={count}
          one="# has no hourly rate and its cost counts as 0"
          other="# have no hourly rate and their cost counts as 0"
        />
      );
    case "no_estimate":
      return (
        <Plural
          value={count}
          one="# has no estimate and no Typical and counts as 0"
          other="# have no estimate and no Typical and count as 0"
        />
      );
    case "imported_history":
      return (
        <Plural
          value={count}
          one="# imported work order is dated by its Done time, as an import brings no status history"
          other="# imported work orders are dated by their Done time, as an import brings no status history"
        />
      );
    default:
      return (
        <Plural
          value={count}
          one="# is dated by its Done time because its status history was pruned"
          other="# are dated by their Done time because their status history was pruned"
        />
      );
  }
}

function ReportBlock({
  id,
  title,
  completeness,
  noun,
  summary,
  onExport,
  onFile,
  making,
  exportDisabled,
  children,
}: {
  id: string;
  title: ReactNode;
  completeness: Completeness;
  noun: Noun;
  summary?: string;
  onExport: () => void;
  /** Contracts §95.2: the block as a table PDF or an Excel file from the server. */
  onFile: (kind: TableKind) => void;
  /** The file being made for this block, if any. */
  making: TableKind | null;
  exportDisabled: boolean;
  children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <section className="report" aria-labelledby={`report-${id}-title`} data-testid={`report-${id}`}>
      <div className="report__head">
        <h2 id={`report-${id}-title`} className="report__title">
          {title}
        </h2>
        {summary ? <span className="report__summary">{summary}</span> : null}
        <Button
          size="sm"
          disabled={exportDisabled}
          onClick={onExport}
          aria-label={t`Export as CSV`}
        >
          <Trans>Export as CSV</Trans>
        </Button>
        <Button
          size="sm"
          disabled={exportDisabled || making !== null}
          onClick={() => onFile("pdf")}
          aria-label={t`Export as PDF`}
          data-testid={`report-${id}-pdf`}
        >
          {making === "pdf" ? <Trans>PDF…</Trans> : <Trans>PDF</Trans>}
        </Button>
        <Button
          size="sm"
          disabled={exportDisabled || making !== null}
          onClick={() => onFile("xlsx")}
          aria-label={t`Export as Excel`}
          data-testid={`report-${id}-xlsx`}
        >
          {making === "xlsx" ? <Trans>Excel…</Trans> : <Trans>Excel</Trans>}
        </Button>
      </div>
      {children}
      <CompletenessNote completeness={completeness} noun={noun} />
    </section>
  );
}

/** A shown table: the first column a name, the rest numbers in mono; empty when nothing fell into the period. */
function Table({
  table,
  caption,
  monoFrom,
  empty,
}: {
  table: ReportTable;
  caption: string;
  monoFrom: number;
  /** The words of an empty table; «Nothing in this period.» by default. */
  empty?: string;
}) {
  const { t } = useLingui();
  return (
    <AdminTable<string[]>
      caption={caption}
      className="report__table"
      rowKey={(row) => row.join("\u001f")}
      rows={table.rows}
      empty={empty ?? t`Nothing in this period.`}
      columns={table.columns.map((header, i) => ({
        key: String(i),
        header,
        render: (row: string[]) => row[i] ?? "",
        align: i >= monoFrom ? ("end" as const) : ("start" as const),
        mono: i >= monoFrom,
        phone:
          i === 0
            ? ("title" as const)
            : i === table.columns.length - 1
              ? ("end" as const)
              : ("labeled" as const),
      }))}
    />
  );
}
