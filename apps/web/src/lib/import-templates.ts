// The import templates: one source for the CSV template of each import page (`formatCsv(templateRows(key))`)
// and for the Excel workbook (`excel-templates.ts`, contracts §141) — the columns in the order the
// pages offer them, the example rows, and what the workbook adds (cell formats, drop-down lists,
// helper columns, highlights). Pure data: no React, no lingui, so the Bun tool imports it too. The
// column names are the English words the importers match (contracts §21, §68, §71, §82); the
// texts are English, like the rest of the workbook.

export type TemplateKey = "assets" | "parts" | "people" | "pm" | "work_orders" | "downtime";

/** How the workbook formats a column: text keeps leading zeros, dates are dates. */
export type CellFormat = "text" | "date" | "datetime" | "money" | "integer" | "number";

export interface TemplateColumn {
  /** The header the importer matches. */
  header: string;
  /** For the Read-me sheet: what goes in the column. */
  note: string;
  format?: CellFormat;
  /** A drop-down list; with `open`, other values are let through (a suggestion, not a rule). */
  list?: readonly string[];
  open?: boolean;
  /** The column's width in characters. */
  width?: number;
}

/** A column the workbook adds for working in Excel; the import ignores it. */
export interface HelperColumn {
  header: string;
  note: string;
  format?: CellFormat;
  /** An Excel formula; `{header}` is that column's letter, `{r}` the row number. */
  formula?: string;
  width?: number;
}

/** A conditional format on one column. */
export interface Highlight {
  column: string;
  /** True when the cell is coloured; `{header}` and `{r}` as in formulas. */
  when: string;
  tone: "red" | "yellow";
  note: string;
}

export interface SheetTemplate {
  key: TemplateKey;
  /** The sheet's name in the workbook (the import pages' `sheetHint` words match it). */
  sheet: string;
  /** Where the sheet is imported in LineKeeper Up. */
  page: string;
  columns: readonly TemplateColumn[];
  /** Example rows, one value per column, as the CSV template carries them. */
  examples: readonly (readonly string[])[];
  helpers?: readonly HelperColumn[];
  highlights?: readonly Highlight[];
}

const PRIORITIES = ["low", "medium", "high", "critical"] as const;

export const ASSETS_TEMPLATE: SheetTemplate = {
  key: "assets",
  sheet: "Assets",
  page: "Assets → Import",
  columns: [
    { header: "name", note: "The machine or part as people call it.", width: 28 },
    {
      header: "code",
      note: "Your own code, as painted on the machine; kept as text (007 stays 007).",
      format: "text",
      width: 14,
    },
    {
      header: "location",
      note: "A path such as Hall 1 / Line 2; missing locations are created on import.",
      width: 22,
    },
    {
      header: "parent",
      note: "For a sub-assembly or a position: the code of the machine it is part of.",
      format: "text",
      width: 14,
    },
    {
      header: "kind",
      note: "machine, sub_assembly or position.",
      list: ["machine", "sub_assembly", "position"],
      width: 14,
    },
    { header: "manufacturer", note: "Who made it.", width: 18 },
    { header: "model", note: "The model or type designation.", width: 14 },
    { header: "serial", note: "The serial number; kept as text.", format: "text", width: 16 },
    {
      header: "status",
      note: "operational, degraded, down or retired.",
      list: ["operational", "degraded", "down", "retired"],
      width: 14,
    },
    {
      header: "criticality",
      note: "low, medium or high: how much a stop hurts.",
      list: ["low", "medium", "high"],
      width: 12,
    },
  ],
  examples: [
    [
      "Press 200 t",
      "PR-01",
      "Hall 1 / Line 2",
      "",
      "machine",
      "Schuler",
      "S-200",
      "SN-4411",
      "operational",
      "high",
    ],
    [
      "Hydraulic unit",
      "PR-01-HU",
      "",
      "PR-01",
      "sub_assembly",
      "Bosch Rexroth",
      "ABPAC",
      "",
      "",
      "medium",
    ],
  ],
  highlights: [
    { column: "status", when: '{status}{r}="down"', tone: "red", note: "a machine that is down" },
  ],
};

export const PARTS_TEMPLATE: SheetTemplate = {
  key: "parts",
  sheet: "Parts",
  page: "Parts → Import",
  columns: [
    {
      header: "code",
      note: "Your part code; kept as text. Empty: LineKeeper Up numbers it.",
      format: "text",
      width: 12,
    },
    { header: "name", note: "The part as people call it.", width: 28 },
    { header: "manufacturer", note: "Who makes it.", width: 16 },
    {
      header: "part no",
      note: "The manufacturer's part number; kept as text.",
      format: "text",
      width: 16,
    },
    {
      header: "unit",
      note: "pc, m, L, kg…: how the part is counted.",
      list: ["pc", "m", "L", "kg", "set", "box", "roll", "pair"],
      open: true,
      width: 8,
    },
    { header: "unit cost", note: "The price of one unit.", format: "money", width: 10 },
    {
      header: "minimum",
      note: "Reorder when the stock falls below this.",
      format: "integer",
      width: 10,
    },
    { header: "maximum", note: "Order up to this.", format: "integer", width: 10 },
    { header: "bin", note: "Where it is kept: shelf, bin, drawer.", format: "text", width: 10 },
    { header: "category", note: "Bearings, Lubricants, Electrical…", width: 14 },
    {
      header: "compatible",
      note: "The codes of the machines it fits, separated by ;",
      format: "text",
      width: 20,
    },
    { header: "stock", note: "What is on the shelf now.", format: "integer", width: 8 },
  ],
  examples: [
    [
      "P-0001",
      "Bearing 6205-2RS",
      "SKF",
      "6205-2RS1",
      "pc",
      "12.50",
      "4",
      "12",
      "A-01",
      "Bearings",
      "A-0001;A-0002",
      "8",
    ],
    [
      "",
      "Gear oil ISO VG 220",
      "Mobil",
      "SHC 630",
      "L",
      "9.50",
      "20",
      "60",
      "C-08",
      "Lubricants",
      "",
      "40",
    ],
  ],
  helpers: [
    {
      header: "stock value",
      note: "Excel only: stock × unit cost.",
      format: "money",
      formula: 'IF(OR({stock}{r}="",{unit cost}{r}=""),"",{stock}{r}*{unit cost}{r})',
      width: 12,
    },
  ],
  highlights: [
    {
      column: "stock",
      when: 'AND({stock}{r}<>"",{minimum}{r}<>"",{stock}{r}<{minimum}{r})',
      tone: "yellow",
      note: "stock below the minimum",
    },
  ],
};

export const PEOPLE_TEMPLATE: SheetTemplate = {
  key: "people",
  sheet: "People",
  page: "Settings → People → Import",
  columns: [
    { header: "name", note: "The person's name.", width: 24 },
    {
      header: "email",
      note: "Their e-mail; empty for people who sign in by invite only.",
      width: 28,
    },
    {
      header: "role",
      note: "operator, technician, manager or admin.",
      list: ["operator", "technician", "manager", "admin"],
      width: 12,
    },
    { header: "site", note: "The plant or site; empty for the site chosen on import.", width: 16 },
  ],
  examples: [
    ["Ana López", "ana@plant.example", "technician", ""],
    ["Tom Baker", "", "operator", ""],
  ],
};

export const PM_TEMPLATE: SheetTemplate = {
  key: "pm",
  sheet: "PM schedules",
  page: "PM → Import",
  columns: [
    { header: "title", note: "What is done: Compressor service, Belt check…", width: 28 },
    {
      header: "asset",
      note: "The code of the machine (from the Assets sheet).",
      format: "text",
      width: 12,
    },
    {
      header: "every",
      note: "How often, with the unit: every 3 month.",
      format: "integer",
      width: 8,
    },
    {
      header: "unit",
      note: "day, week, month or year.",
      list: ["day", "week", "month", "year"],
      width: 8,
    },
    {
      header: "mode",
      note: "fixed: by the calendar; floating: counted from the last time it was done.",
      list: ["fixed", "floating"],
      width: 10,
    },
    { header: "first due", note: "The first date it is due.", format: "date", width: 12 },
    { header: "priority", note: "low, medium, high or critical.", list: PRIORITIES, width: 10 },
    { header: "assignee", note: "Who usually does it (name or e-mail).", width: 16 },
    {
      header: "lead days",
      note: "How many days before the due date the work order opens.",
      format: "integer",
      width: 10,
    },
    {
      header: "checklist",
      note: "Steps separated by |; #section Name starts a section, Step#unit:min:max asks for a reading.",
      width: 40,
    },
    {
      header: "procedure",
      note: "The title of a procedure in the library, instead of a checklist.",
      width: 20,
    },
    { header: "meter", note: "For schedules by a meter: the meter's name (Run hours).", width: 12 },
    { header: "meter every", note: "Every this many meter units.", format: "number", width: 11 },
    {
      header: "meter first due",
      note: "The first reading it is due at.",
      format: "number",
      width: 14,
    },
    {
      header: "meter lead",
      note: "Open the work order this many units early.",
      format: "number",
      width: 10,
    },
  ],
  examples: [
    [
      "Sealer heaters check",
      "A-0012",
      "1",
      "week",
      "floating",
      "2026-10-05",
      "high",
      "Tom Tech",
      "2",
      "#section Heaters|Heater temperature#°C:150:180|Air pressure#bar:5.5:7|#section Sealing|Sealing faces clean|#if fail: !@Photo of the faces|#if fail: #text What was done|!#sign Technician",
      "",
      "",
      "",
      "",
      "",
    ],
    [
      "Compressor service",
      "A-0031",
      "3",
      "month",
      "fixed",
      "2026-12-01",
      "medium",
      "",
      "7",
      "Air filter replaced|Oil level correct|Running hours#h::",
      "",
      "",
      "",
      "",
      "",
    ],
    [
      "Gearbox oil change",
      "A-0031",
      "",
      "",
      "",
      "",
      "medium",
      "",
      "",
      "Oil drained#L:18:24|Filter replaced",
      "",
      "Run hours",
      "500",
      "12500",
      "40",
    ],
    [
      "Emergency stop test",
      "A-0012",
      "1",
      "month",
      "fixed",
      "2026-10-01",
      "high",
      "",
      "",
      "",
      "Emergency stop and door guard test",
      "",
      "",
      "",
      "",
    ],
  ],
  helpers: [
    {
      header: "last done",
      note: "Excel only: when it was last done. Type the date each time.",
      format: "date",
      width: 12,
    },
    {
      header: "next due",
      note: "Excel only: the next date, from the last time it was done and the interval (the first due date until then).",
      format: "date",
      formula:
        'IF(AND({last done}{r}="",{first due}{r}=""),"",IF({last done}{r}="",{first due}{r},IF({unit}{r}="day",{last done}{r}+{every}{r},IF({unit}{r}="week",{last done}{r}+7*{every}{r},IF({unit}{r}="month",EDATE({last done}{r},{every}{r}),IF({unit}{r}="year",EDATE({last done}{r},12*{every}{r}),""))))))',
      width: 12,
    },
  ],
  highlights: [
    {
      column: "next due",
      when: 'AND({next due}{r}<>"",{next due}{r}<TODAY())',
      tone: "red",
      note: "overdue",
    },
    {
      column: "next due",
      when: 'AND({next due}{r}<>"",{next due}{r}<=TODAY()+IF({lead days}{r}="",7,{lead days}{r}))',
      tone: "yellow",
      note: "due within the lead days (7 when empty)",
    },
  ],
};

export const WORK_ORDERS_TEMPLATE: SheetTemplate = {
  key: "work_orders",
  sheet: "Work orders",
  page: "Work orders → Import",
  columns: [
    {
      header: "external_ref",
      note: "Your own number for the work order; importing the same file again updates it instead of making a copy.",
      format: "text",
      width: 12,
    },
    { header: "title", note: "What was (or is to be) done.", width: 30 },
    {
      header: "asset_code",
      note: "The code of the machine (from the Assets sheet).",
      format: "text",
      width: 12,
    },
    {
      header: "type",
      note: "corrective, preventive, inspection or other.",
      list: ["corrective", "preventive", "inspection", "other"],
      width: 12,
    },
    { header: "priority", note: "low, medium, high or critical.", list: PRIORITIES, width: 10 },
    {
      header: "status",
      note: "open, done or closed; done and closed rows are history and notify nobody.",
      list: ["open", "done", "closed"],
      width: 10,
    },
    {
      header: "reported_at",
      note: "When it was reported (date, or date and time).",
      format: "datetime",
      width: 17,
    },
    { header: "due_at", note: "When it is due.", format: "date", width: 12 },
    { header: "closed_at", note: "When it was finished.", format: "datetime", width: 17 },
    { header: "assignee_email", note: "Who did it, by e-mail (from the People sheet).", width: 22 },
    { header: "category", note: "Mechanical, Electrical…", width: 14 },
    { header: "description", note: "What was wrong.", width: 36 },
    { header: "cause", note: "Why: the cause found.", width: 20 },
    { header: "action", note: "What was done about it.", width: 30 },
    { header: "labour_hours", note: "Hours of work, e.g. 2.5.", format: "number", width: 12 },
    { header: "parts_cost", note: "The cost of parts used.", format: "money", width: 11 },
    {
      header: "other_cost",
      note: "Other costs: a contractor, a rental.",
      format: "money",
      width: 11,
    },
  ],
  examples: [
    [
      "WO-1042",
      "Replace the sealer belt",
      "A-0012",
      "corrective",
      "high",
      "closed",
      "2025-03-04 08:15",
      "2025-03-05",
      "2025-03-04 16:40",
      "tom@plant.example",
      "Mechanical",
      "Belt torn on the infeed side",
      "Worn belt",
      "Replaced the belt and aligned the rollers",
      "2.5",
      "84.20",
      "",
    ],
    [
      "WO-1043",
      "Grease the conveyor bearings",
      "A-0031",
      "preventive",
      "medium",
      "open",
      "2025-03-06",
      "2025-03-20",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
    ],
  ],
  highlights: [
    {
      column: "due_at",
      when: 'AND({due_at}{r}<>"",{due_at}{r}<TODAY(),{status}{r}<>"done",{status}{r}<>"closed")',
      tone: "red",
      note: "an open work order past its due date",
    },
  ],
};

export const DOWNTIME_TEMPLATE: SheetTemplate = {
  key: "downtime",
  sheet: "Downtime",
  page: "Reports → Import downtime",
  columns: [
    {
      header: "asset",
      note: "The code of the machine (from the Assets sheet).",
      format: "text",
      width: 12,
    },
    {
      header: "started",
      note: "When it stopped: a date and time, or a date.",
      format: "datetime",
      width: 17,
    },
    {
      header: "ended",
      note: "When it ran again. Empty while it is still down (one open stop per machine).",
      format: "datetime",
      width: 17,
    },
    {
      header: "reason",
      note: "breakdown, planned, changeover, no operator, no material, operator error, bad material, not specified — or your own reason, created on import. Empty = not specified.",
      list: [
        "breakdown",
        "planned",
        "changeover",
        "no operator",
        "no material",
        "operator error",
        "bad material",
        "not specified",
        "other",
      ],
      open: true,
      width: 14,
    },
    { header: "note", note: "What happened, in a line.", width: 36 },
    {
      header: "work order",
      note: "The work order that fixed it: its number or your own ref (from the Work orders sheet). Optional.",
      format: "text",
      width: 12,
    },
  ],
  examples: [
    ["A-0012", "2025-03-04 08:15", "2025-03-04 16:40", "breakdown", "Sealer belt torn", "WO-1042"],
    ["A-0031", "2025-03-06 06:00", "2025-03-06 07:30", "changeover", "Format change to 500 ml", ""],
    ["A-0012", "2025-03-09 22:10", "2025-03-10 01:05", "no material", "Waiting for film rolls", ""],
  ],
  helpers: [
    {
      header: "length (h)",
      note: "Excel only: ended − started, in hours.",
      format: "number",
      formula: 'IF(OR({started}{r}="",{ended}{r}=""),"",ROUND(({ended}{r}-{started}{r})*24,2))',
      width: 10,
    },
  ],
  highlights: [
    {
      column: "ended",
      when: 'AND({started}{r}<>"",{ended}{r}="")',
      tone: "red",
      note: "a stop without an end: the machine is still down",
    },
  ],
};

/** The sheets in the workbook's order; the pages pick theirs by key. */
export const TEMPLATE_SHEETS: readonly SheetTemplate[] = [
  ASSETS_TEMPLATE,
  PARTS_TEMPLATE,
  PEOPLE_TEMPLATE,
  PM_TEMPLATE,
  WORK_ORDERS_TEMPLATE,
  DOWNTIME_TEMPLATE,
];

export function templateOf(key: TemplateKey): SheetTemplate {
  const found = TEMPLATE_SHEETS.find((t) => t.key === key);
  if (!found) throw new Error(`no template ${key}`);
  return found;
}

/** The CSV template of a page: the header, then the example rows. */
export function templateRows(key: TemplateKey): string[][] {
  const t = templateOf(key);
  return [t.columns.map((c) => c.header), ...t.examples.map((row) => [...row])];
}
