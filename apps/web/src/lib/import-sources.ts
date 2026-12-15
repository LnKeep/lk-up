// Importers of other CMMS exports (contracts §82.3): a **Source** on the four import pages —
// LineKeeper (our own columns, matched by the pages' English and Spanish header words), MaintainX,
// UpKeep, Limble and Fiix. Each vendor map says which of its columns fills which of our fields and
// turns its values into ours (statuses, priorities, types, units; US dates into ISO; minutes into
// hours). A column the map does not know fills nothing — the page lists it as «Not imported» and
// the mapping table still lets the person pick a field for it; the preview shows the mapped rows
// before anything is written.
//
// The maps are built from the vendors' public documentation, not from real export files (the
// owner checks them with a real export, PHONE_TEST 160). `docs` of each map names the pages read
// (2026-10-02). What the documentation did not give is not invented: such a column is simply not
// in the map. Where a vendor documents only its import template (the columns its export is said to
// match) or only field names of its screens, the map says so.

import { normalizeWord } from "./asset-import.ts";

export const IMPORT_SOURCES = ["linekeeper", "maintainx", "upkeep", "limble", "fiix"] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];
export type VendorSource = Exclude<ImportSource, "linekeeper">;

/** The four imports. */
export type ImportKind = "asset" | "part" | "work_order" | "pm";

export interface ColumnRule {
  /** The vendor's spellings of the column, best first (compared normalised: any case, no punctuation). */
  headers: readonly string[];
  /** Our field the column fills. */
  field: string;
  /** The vendor's values (normalised) → ours; a value not listed passes as it is. */
  values?: Readonly<Record<string, string>>;
  /** A cell's conversion (US dates, minutes), after `values`. */
  convert?: (cell: string) => string;
}

export interface SourceMap {
  /** The documentation pages the map was built from. */
  docs: readonly string[];
  /** Rules in priority order: a field is filled by the first rule (and header) found in the file. */
  rules: readonly ColumnRule[];
}

// ----- value conversions -----

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** `h:mm[:ss] [AM|PM]` → `HH:MM:SS`; null when it is not a time. */
function time24(text: string): string | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?$/i.exec(text.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const pm = m[4]?.toLowerCase().startsWith("p");
  if (m[4]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (pm ? 12 : 0);
  }
  if (h > 23 || Number(m[2]) > 59) return null;
  return `${pad(h)}:${m[2]}:${m[3] ?? "00"}`;
}

/**
 * A US date `MM/DD/YYYY` or `M/D/YY` (20YY), optionally with a time (`2:30 PM`), → ISO
 * `YYYY-MM-DD[ HH:MM:SS]`; anything else (ISO already, or not a date) passes as it is.
 */
export function usDate(cell: string): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:[ ,T]+(.+))?$/.exec(cell.trim());
  if (!m) return cell;
  const year = m[3]?.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const day = `${year}-${pad(Number(m[1]))}-${pad(Number(m[2]))}`;
  if (!m[4]) return day;
  const t = time24(m[4]);
  return t ? `${day} ${t}` : cell;
}

/** Fiix's `mmm dd, yyyy` (`Oct 05, 2026`) → ISO; a US date as `usDate`; else as it is. */
export function monthNameDate(cell: string): string {
  const m = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(cell.trim());
  const month = m ? MONTHS[(m[1] ?? "").toLowerCase()] : undefined;
  if (!m || !month) return usDate(cell);
  return `${m[3]}-${pad(month)}-${pad(Number(m[2]))}`;
}

/** Minutes (`90`) → hours (`1.5`); anything else as it is. */
export function minutesToHours(cell: string): string {
  const text = cell.trim();
  if (!/^\d+(?:[.,]\d+)?$/.test(text)) return cell;
  const hours = Number(text.replace(",", ".")) / 60;
  return String(Math.round(hours * 10_000) / 10_000);
}

/** Limble's thresholds: `-1` is "no threshold" (an empty cell). */
function noThreshold(cell: string): string {
  return cell.trim() === "-1" ? "" : cell;
}

// ----- the maps -----

const MX_PRIORITY = { none: "low", low: "low", medium: "medium", high: "high" } as const;
const UK_PRIORITY = { none: "low", low: "low", medium: "medium", high: "high" } as const;
const LB_PRIORITY = {
  "1": "high",
  "2": "medium",
  "3": "low",
  "1 high": "high",
  "2 medium": "medium",
  "3 low": "low",
} as const;
const FX_PRIORITY = { low: "low", medium: "medium", high: "high", highest: "critical" } as const;

export const SOURCE_MAPS: Readonly<Record<VendorSource, Partial<Record<ImportKind, SourceMap>>>> = {
  maintainx: {
    // The work order export is documented column by column (the only one of the four); the
    // import template's spellings ("Creation date", "Completion date", "Users", "Type") are
    // accepted too. Dates: the page does not say how they are written — ISO and US dates read.
    work_order: {
      docs: [
        "https://help.getmaintainx.com/export-work-order-data",
        "https://help.getmaintainx.com/import-work-order-data",
      ],
      rules: [
        { headers: ["ID"], field: "external_ref" },
        { headers: ["Title"], field: "title" },
        {
          headers: ["Status"],
          field: "status",
          values: {
            open: "open",
            "in progress": "open",
            "on hold": "open",
            done: "done",
            completed: "done",
          },
        },
        { headers: ["Priority"], field: "priority", values: MX_PRIORITY },
        {
          headers: ["Work Type", "Type"],
          field: "type",
          values: {
            preventive: "preventive",
            pm: "preventive",
            reactive: "corrective",
            other: "other",
          },
        },
        { headers: ["Description"], field: "description" },
        { headers: ["Assigned to", "Users"], field: "assignee" },
        { headers: ["Created on", "Creation date"], field: "reported_at", convert: usDate },
        { headers: ["Due Date"], field: "due_at", convert: usDate },
        { headers: ["Completed on", "Completion date"], field: "closed_at", convert: usDate },
        // "Asset ID" names the asset by the id our asset import keeps as its code; "Asset" (a
        // name) when the file has no id — the import finds a single asset of that name
        { headers: ["Asset ID", "Asset", "Asset Name"], field: "asset_code" },
        { headers: ["Categories"], field: "category" },
        { headers: ["Total Parts Cost"], field: "parts_cost" },
        { headers: ["Additional Costs"], field: "other_cost" },
        // the page does not say how the time is written: hours, h:mm or "1h 30m" read
        { headers: ["Total Reported Time"], field: "labour_hours" },
      ],
    },
    asset: {
      docs: [
        "https://help.getmaintainx.com/export-asset-data",
        "https://help.getmaintainx.com/import-asset-data",
      ],
      rules: [
        { headers: ["Name", "Asset"], field: "name" },
        { headers: ["ID", "Asset ID"], field: "code" },
        {
          headers: ["Status"],
          field: "status",
          values: { online: "operational", offline: "down", "do not track": "" },
        },
        { headers: ["Location"], field: "location" },
        { headers: ["Types", "Asset Type"], field: "category" },
        {
          headers: ["Criticality"],
          field: "criticality",
          values: { critical: "high", important: "medium", normal: "low" },
        },
        { headers: ["Manufacturer"], field: "manufacturer" },
        { headers: ["Model"], field: "model" },
        { headers: ["Serial Number", "Serial Number / VIN Number"], field: "serial" },
        // "Parent" / "Parent Asset" name the parent by its name; ours is by code — not mapped
      ],
    },
    part: {
      docs: [
        "https://help.getmaintainx.com/export-part-data",
        "https://help.getmaintainx.com/import-parts-data",
      ],
      rules: [
        { headers: ["Name", "Part name"], field: "name" },
        { headers: ["ID"], field: "code" },
        { headers: ["Description"], field: "description" },
        { headers: ["Part Numbers", "Part Number"], field: "part_no" },
        { headers: ["Quantity"], field: "stock" },
        { headers: ["Minimum Quantity", "Min. Quantity"], field: "min_qty" },
        { headers: ["Unit Cost"], field: "unit_cost" },
        { headers: ["Area"], field: "bin" },
        { headers: ["Types"], field: "category" },
      ],
    },
    // MaintainX has no PM export: recurring work orders are work orders ("Schedule").
  },
  upkeep: {
    // UpKeep documents import templates (its export is said to re-import as an update); the help
    // pages letter the columns ("A - Work Order ID"), the text after the letter is the header.
    // Dates are mm/dd/yy; the time sits in a column of its own ("(Time)"), not imported.
    work_order: {
      docs: [
        "https://www.onupkeep.com/support/how-to-import-work-order-history",
        "https://help.onupkeep.com/en/articles/9736598-how-to-export-work-orders-new",
      ],
      rules: [
        { headers: ["Work Order ID", "Work Order #"], field: "external_ref" },
        { headers: ["Work Order Title"], field: "title" },
        { headers: ["Work Order Description"], field: "description" },
        { headers: ["Due Date (Date)"], field: "due_at", convert: usDate },
        { headers: ["Completed On (Date)"], field: "closed_at", convert: usDate },
        {
          headers: ["Work Order Status"],
          field: "status",
          values: { open: "open", "on hold": "open", "in progress": "open", complete: "done" },
        },
        { headers: ["Priority"], field: "priority", values: UK_PRIORITY },
        { headers: ["Category"], field: "category" },
        { headers: ["Assigned To Email"], field: "assignee" },
        { headers: ["Asset Name"], field: "asset_code" },
        { headers: ["Additional Cost"], field: "other_cost" },
        { headers: ["Time (Hours)"], field: "labour_hours" },
      ],
    },
    asset: {
      docs: ["https://help.onupkeep.com/en/articles/4723801-how-to-import-or-update-assets"],
      rules: [
        { headers: ["Asset ID"], field: "code" },
        { headers: ["Name"], field: "name" },
        { headers: ["Model"], field: "model" },
        { headers: ["Serial Number"], field: "serial" },
        { headers: ["Location Name"], field: "location" },
        { headers: ["Parent Asset ID"], field: "parent" },
        { headers: ["Category"], field: "category" },
        { headers: ["Manufacturer"], field: "manufacturer" },
      ],
    },
    part: {
      docs: ["https://help.onupkeep.com/en/articles/4727791-how-to-import-or-update-parts"],
      rules: [
        { headers: ["ID"], field: "code" },
        { headers: ["Name"], field: "name" },
        { headers: ["Part Number"], field: "part_no" },
        { headers: ["Description"], field: "description" },
        { headers: ["Quantity"], field: "stock" },
        { headers: ["Cost per Unit"], field: "unit_cost" },
        { headers: ["Area"], field: "bin" },
        { headers: ["Minimum Quantity"], field: "min_qty" },
        { headers: ["Maximum Quantity"], field: "max_qty" },
        { headers: ["Category"], field: "category" },
      ],
    },
    pm: {
      docs: [
        "https://help.onupkeep.com/en/articles/10128490-how-to-import-or-update-preventive-maintenance",
      ],
      rules: [
        { headers: ["PM Name", "Work Order Name"], field: "title" },
        { headers: ["Work Order Description"], field: "description" },
        { headers: ["Work Order Priority"], field: "priority", values: UK_PRIORITY },
        { headers: ["Starts on Date"], field: "first_due", convert: usDate },
        { headers: ["This Reoccurs Every (Number)"], field: "every" },
        {
          headers: ["This Reoccurs Every (Days/Weeks/Months/Years)"],
          field: "unit",
          values: { "day s": "day", "week s": "week", "month s": "month", "year s": "year" },
        },
        {
          headers: ["Is Next Occurrence Based on Completion"],
          field: "mode",
          values: { true: "floating", yes: "floating", false: "fixed", no: "fixed" },
        },
        { headers: ["Asset ID"], field: "asset" },
      ],
    },
  },
  limble: {
    // Limble documents its import templates in prose; only the headers quoted there are mapped
    // (the task's and the PM's name column is described, not quoted: map it by hand). Dates are
    // MM/DD/YYYY. Its templates carry no task id: a done task needs one (an External ref column)
    // to import as history.
    work_order: {
      docs: [
        "https://help.limblecmms.com/en/articles/3085249-how-to-bulk-import-completed-tasks",
        "https://help.limblecmms.com/en/articles/8182732-how-to-bulk-import-open-tasks",
        "https://help.limblecmms.com/en/articles/8672978-task-priority-levels",
      ],
      rules: [
        {
          headers: ["Completed On (date format)", "Completed On"],
          field: "closed_at",
          convert: usDate,
        },
        {
          headers: ["Created On (MM/DD/YYYY)", "Created On"],
          field: "reported_at",
          convert: usDate,
        },
        { headers: ["Due On (MM/DD/YYYY)", "Due On"], field: "due_at", convert: usDate },
        {
          headers: [
            "Assigned To User (user login)",
            "Assigned to User",
            "Completed By (user login)",
          ],
          field: "assignee",
        },
        {
          headers: ["Task Type (unplanned WO, planned WO or PM)", "Task Type"],
          field: "type",
          values: {
            "unplanned wo": "corrective",
            "unplanned wos": "corrective",
            "planned wo": "other",
            "planned wos": "other",
            pm: "preventive",
            pms: "preventive",
            wr: "corrective",
            wrs: "corrective",
          },
        },
        { headers: ["Asset ID"], field: "asset_code" },
        {
          headers: ["Completion Time (in minutes)"],
          field: "labour_hours",
          convert: minutesToHours,
        },
        { headers: ["Completion Notes"], field: "action" },
        { headers: ["Task Description and Custom Tags"], field: "description" },
        { headers: ["Invoice Cost"], field: "other_cost" },
        { headers: ["Priority Level"], field: "priority", values: LB_PRIORITY },
      ],
    },
    asset: {
      docs: [
        "https://help.limblecmms.com/en/articles/2971814-how-to-bulk-import-assets-from-excel",
      ],
      rules: [
        { headers: ["Asset Name"], field: "name" },
        { headers: ["Category"], field: "category" },
        { headers: ["Make"], field: "manufacturer" },
        { headers: ["Model"], field: "model" },
        // "Parent Asset" is Limble's asset id (0 = none), not a code of ours — not mapped
      ],
    },
    part: {
      docs: ["https://help.limblecmms.com/en/articles/5482406-how-to-bulk-import-parts-from-excel"],
      rules: [
        { headers: ["Part Name"], field: "name" },
        { headers: ["Part Number"], field: "part_no" },
        { headers: ["Quantity"], field: "stock" },
        { headers: ["Stock Unit"], field: "unit" },
        { headers: ["Price"], field: "unit_cost" },
        { headers: ["Category"], field: "category" },
        { headers: ["Minimum Part Qty Threshold"], field: "min_qty", convert: noThreshold },
        { headers: ["Max Part Qty Threshold"], field: "max_qty", convert: noThreshold },
      ],
    },
    pm: {
      docs: ["https://help.limblecmms.com/en/articles/3643308-how-to-bulk-import-pms"],
      rules: [
        { headers: ["Scheduling Start On (Date Format)"], field: "first_due", convert: usDate },
        { headers: ["Asset ID"], field: "asset" },
        { headers: ["PM Description and Custom Tags"], field: "description" },
        { headers: ["Assigned to User (User Login)"], field: "assignee" },
        { headers: ["Default Priority Level"], field: "priority", values: LB_PRIORITY },
        // "Repeat X Days / Weeks / Months / Years" give the interval and its unit in one of four
        // columns: map the one the file fills to Every and set the Unit column by hand
      ],
    },
  },
  fiix: {
    // Fiix's full column lists are in its XLSX import templates (not read); its help pages confirm
    // the work order's "Work Order Code", the asset's "Asset Name" / "Asset Code" / "Serial Number",
    // the parts' names and codes and the stock list, and every scheduled maintenance column. The
    // other work order columns are the field names of Fiix's screens (not confirmed as export
    // headers). Statuses and priorities are Fiix's defaults (both can be renamed in Fiix).
    work_order: {
      docs: [
        "https://helpdesk.fiixsoftware.com/hc/en-us/articles/212108226-Data-import-overview",
        "https://helpdesk.fiixsoftware.com/hc/en-us/articles/15338035582740",
        "https://helpdesk.fiixsoftware.com/hc/en-us/articles/19696775711252",
        "https://helpdesk.fiixsoftware.com/hc/en-us/articles/19696826693012",
      ],
      rules: [
        { headers: ["Work Order Code"], field: "external_ref" },
        // the screens' field names (not confirmed as export headers)
        { headers: ["Summary of Issue"], field: "title" },
        {
          headers: ["Work Order Status"],
          field: "status",
          values: {
            open: "open",
            assigned: "open",
            "work in progress": "open",
            "closed complete": "closed",
            "closed completed": "closed",
            complete: "closed",
            completed: "closed",
          },
        },
        { headers: ["Maintenance Type"], field: "type" },
        { headers: ["Priority"], field: "priority", values: FX_PRIORITY },
        { headers: ["Asset"], field: "asset_code" },
        { headers: ["Suggested Completion Date"], field: "due_at", convert: monthNameDate },
        { headers: ["Work Instructions"], field: "description" },
        { headers: ["Assigned To User"], field: "assignee" },
        { headers: ["Completion Notes"], field: "action" },
        { headers: ["Root cause"], field: "cause" },
      ],
    },
    asset: {
      docs: [
        "https://helpdesk.fiixsoftware.com/hc/en-us/articles/212108226-Data-import-overview",
        "https://helpdesk.fiixsoftware.com/hc/en-us/articles/212767823",
      ],
      rules: [
        { headers: ["Asset Name"], field: "name" },
        { headers: ["Asset Code"], field: "code" },
        { headers: ["Serial Number"], field: "serial" },
      ],
    },
    part: {
      docs: [
        "https://helpdesk.fiixsoftware.com/hc/en-us/articles/212108226-Data-import-overview",
        "https://helpdesk.fiixsoftware.com/hc/en-us/articles/211751446",
      ],
      rules: [
        { headers: ["Parts & Supplies Name", "Stock item"], field: "name" },
        { headers: ["Parts & Supplies Code", "Part code"], field: "code" },
        { headers: ["Bin"], field: "bin" },
        { headers: ["Min Qty"], field: "min_qty" },
        { headers: ["On Hand"], field: "stock" },
      ],
    },
    pm: {
      docs: [
        "https://helpdesk.fiixsoftware.com/hc/en-us/articles/52837198415380-Import-scheduled-maintenance",
      ],
      rules: [
        { headers: ["SM Description"], field: "title" },
        { headers: ["Asset Code"], field: "asset" },
        { headers: ["Priority"], field: "priority", values: FX_PRIORITY },
        {
          headers: ["Trigger Schedule Type"],
          field: "unit",
          values: { daily: "day", weekly: "week", monthly: "month", yearly: "year" },
        },
        { headers: ["Trigger Schedule Interval"], field: "every" },
        { headers: ["Trigger Schedule Start Date"], field: "first_due", convert: monthNameDate },
        {
          headers: ["Trigger Fixed or Floating"],
          field: "mode",
          values: { fixed: "fixed", floating: "floating" },
        },
      ],
    },
  },
};

/** The sources an import offers: LineKeeper, and every vendor with a map for it. */
export function sourcesFor(kind: ImportKind): ImportSource[] {
  return IMPORT_SOURCES.filter((s) => s === "linekeeper" || SOURCE_MAPS[s][kind] !== undefined);
}

export function isImportSource(value: unknown): value is ImportSource {
  return typeof value === "string" && (IMPORT_SOURCES as readonly string[]).includes(value);
}

/**
 * The file read through a vendor's map: the mapping (one field or null per column, a field from
 * one column at most — the first rule and spelling the file has) and the rows with the mapped
 * columns' values converted (the header row as it is). Null for LineKeeper or a kind the vendor
 * has no map for: the page matches its own header words.
 */
export function applySource(
  source: ImportSource,
  kind: ImportKind,
  rows: readonly (readonly string[])[],
): { mapping: Array<string | null>; rows: string[][] } | null {
  if (source === "linekeeper") return null;
  const map = SOURCE_MAPS[source][kind];
  if (!map) return null;
  const header = (rows[0] ?? []).map((h) => normalizeWord(h));
  const mapping: Array<string | null> = header.map(() => null);
  const ruleOf: Array<ColumnRule | null> = header.map(() => null);
  const used = new Set<string>();
  for (const rule of map.rules) {
    if (used.has(rule.field)) continue;
    for (const spelling of rule.headers) {
      const w = normalizeWord(spelling);
      const i = header.findIndex((h, index) => h === w && mapping[index] === null);
      if (i < 0) continue;
      mapping[i] = rule.field;
      ruleOf[i] = rule;
      used.add(rule.field);
      break;
    }
  }
  const converted = rows.map((row, r) =>
    r === 0
      ? [...row]
      : row.map((cell, i) => {
          const rule = ruleOf[i];
          if (!rule || cell.trim() === "") return cell;
          const mapped = rule.values?.[normalizeWord(cell)];
          const value = mapped ?? cell;
          return rule.convert ? rule.convert(value) : value;
        }),
  );
  return { mapping, rows: converted };
}

/** The columns of the file that fill nothing: «Not imported: …» (contracts §82.3). */
export function notImported(
  header: readonly string[],
  mapping: ReadonlyArray<string | null>,
): string[] {
  return header.flatMap((h, i) => (mapping[i] == null && h.trim() !== "" ? [h.trim()] : []));
}
