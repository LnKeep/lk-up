import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { MailTemplates } from "../mail-templates.ts";
import { category } from "./categories.ts";
import { editableColumns, id } from "./common.ts";

/**
 * Numbering formats and other org-wide settings. The four formats (contracts §44) are read by
 * the authority's numbering rules through `numberFormatOf()`: a valid one (`numberFormatValid`)
 * replaces the default for creates accepted after the setting; a number once given never changes.
 */
export interface OrgSettings {
  /** `WO-{n}` unless set. */
  wo_number_format?: string;
  /** `REQ-{n}` unless set (contracts §22, §44). */
  request_number_format?: string;
  /** `A-{n:4}` unless set; used when an asset is created without a code. */
  asset_code_format?: string;
  /** `P-{n:4}` unless set (contracts §35); used when a part is created without a code. */
  part_code_format?: string;
  /** `PO-{n}` unless set (contracts §103.2): a purchase order's number. */
  po_number_format?: string;
  /**
   * Problem reports without sign-in through `/report` (contracts §22). On unless explicitly
   * `false`; `reportsEnabled()` is the one reading of it.
   */
  anonymous_reports?: boolean;
  /**
   * Contracts §107.3: ask requesters «Did it help?» when their work order is done (the bell, the
   * emailed link). On unless explicitly `false`; `surveyEnabled()` is the one reading of it.
   */
  request_survey?: boolean;
  /**
   * The address links in messages point at (Telegram, contracts §32): `https://host[:port]`, no
   * path. Absent = the server picks one of its own addresses; `linkUrlSetting()` reads it.
   */
  link_url?: string;
  /**
   * The plant was filled by the demo seeder (contracts §33): `lkup demo` and `LKUP_DEMO=1` do
   * nothing once it is `true`. Absent on every real plant.
   */
  demo?: boolean;
  /**
   * The fields a work order needs before it is finished (contracts §41): the built-in `cause`,
   * `action`, `category_id`, `asset_id`, `assignee_id` and `cf:<def id>` for work-order custom
   * fields; `requiredCloseFieldsOf()` reads it. Absent = nothing is required.
   */
  required_close_fields?: string[];
  /**
   * Which optional modules the organization uses (contracts §45, §95): a module `false` hides
   * its screens, menu entries, sections, settings cards and help; absent = on, and the data is
   * never touched. `moduleEnabled()` is the one reading of it (`partsEnabled()` for Parts); a new
   * organization starts with `newOrgModules()` (contracts §95.1). The one exception is
   * `people_reports`, whose missing switch is derived (`peopleReportsOn()`, contracts §156.2).
   */
  modules?: OrgModules;
  /**
   * The organization's logo (contracts §66.1): the sha256 of a PNG or JPEG blob (≤ 1 MB) an
   * administrator uploaded; the work order PDF and the `/report` poster print it. Absent = no logo;
   * `logoShaOf()` reads it.
   */
  logo_sha?: string;
  /**
   * The largest file anyone may upload, in MB (contracts §74.1): an integer
   * `MAX_FILE_MB_MIN`…`MAX_FILE_MB_CAP`, absent = `MAX_FILE_MB_DEFAULT`. Lowering it never touches
   * stored files; `maxFileBytes()` is the one reading of it.
   */
  max_file_mb?: number;
  /**
   * Contracts §81.1: the hours per week of a person without their own `weekly_capacity_min`
   * (0–168, absent = 40); `weeklyCapacityHoursOf()` reads it.
   */
  weekly_capacity_hours?: number;
  /**
   * Contracts §81.1: the working days that share a week's capacity, ISO weekdays (1 = Monday),
   * absent = Monday–Friday; `workDaysOf()` reads it.
   */
  work_days?: number[];
  /**
   * Contracts §78.1: work orders whose expected cost (`expectedCost`) is above this amount, in the
   * organization's currency, wait for a manager's approval before they start. ≥ 0; absent =
   * approvals off. `approvalOverOf()` is the one reading of it.
   */
  approval_over?: number;
  /**
   * Contracts §90.1: minutes without a touch after which a station signs its person out (1–240,
   * absent = `STATION_IDLE_MIN_DEFAULT`); `stationIdleMin()` reads it.
   */
  station_idle_min?: number;
  /**
   * Contracts §90.2: what a station shows before sign-in — big tiles with the site's people, then
   * their PIN (`tiles`, absent), or only a PIN pad (`pad`); `stationModeOf()` reads it.
   */
  station_mode?: StationMode;
  /**
   * Contracts §92: the administrator's mail templates, kind → language → `{ subject?, intro? }`
   * with the kind's placeholders; absent = the generated mails. `mailTemplateOf()` reads it.
   */
  mail_templates?: MailTemplates;
  /**
   * Contracts §108.1: «Electronic records mode» (21 CFR Part 11 ready) — a change of a done,
   * closed or signed work order needs a reason, a signature needs the signer's password.
   * Only `true` is on; `electronicRecordsOn()` is the one reading of it.
   */
  electronic_records?: boolean;
  /**
   * Contracts §103.4, §103.8: purchasing per site — site id → the approval threshold of its
   * purchase orders (money ≥ 0; absent = approvals off there) and whether the server drafts
   * purchase orders for parts below their minimum (absent = off). `poApprovalOverOf()` and
   * `autoPoOn()` read it.
   */
  purchasing?: Record<string, PurchasingSiteSettings>;
  /**
   * Contracts §122.3: the month (1–12) a fiscal year starts in, set by an administrator; absent =
   * January (the web removes the key for January). `fiscalStartMonthOf()` is the one reading of it.
   */
  fiscal_year_start_month?: number;
  /**
   * Contracts §155.3: the cost of a downtime hour in the plant's currency (above 0, to the cent) the
   * machine Case PDF multiplies the breakdown hours by; absent = no such line. `downtimeHourCostOf()`
   * is the one reading of it.
   */
  downtime_hour_cost?: number;
}

/** Whether electronic records mode is on (contracts §108.1): exactly `true`. */
export function electronicRecordsOn(settings: unknown): boolean {
  if (typeof settings !== "object" || settings === null) return false;
  return (settings as OrgSettings).electronic_records === true;
}

/** One site's purchasing settings (contracts §103.4, §103.8). */
export interface PurchasingSiteSettings {
  approval_over?: number;
  auto_po?: boolean;
}

function purchasingOf(settings: unknown, siteId: string): PurchasingSiteSettings | null {
  if (typeof settings !== "object" || settings === null) return null;
  const all = (settings as OrgSettings).purchasing;
  if (typeof all !== "object" || all === null || Array.isArray(all)) return null;
  if (!Object.hasOwn(all, siteId)) return null;
  const one = all[siteId];
  return typeof one === "object" && one !== null ? one : null;
}

/**
 * The approval threshold of a site's purchase orders (contracts §103.4): a finite number ≥ 0, else
 * null (approvals off at that site).
 */
export function poApprovalOverOf(settings: unknown, siteId: string): number | null {
  const v = purchasingOf(settings, siteId)?.approval_over;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** Whether the server drafts purchase orders below minimum at a site (contracts §103.8). */
export function autoPoOn(settings: unknown, siteId: string): boolean {
  return purchasingOf(settings, siteId)?.auto_po === true;
}

/**
 * The approval threshold (contracts §78.1): `settings.approval_over` when it is a finite number
 * ≥ 0, else null (approvals off).
 */
export function approvalOverOf(settings: unknown): number | null {
  if (typeof settings !== "object" || settings === null) return null;
  const v = (settings as OrgSettings).approval_over;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

export const STATION_MODES = ["tiles", "pad"] as const;
export type StationMode = (typeof STATION_MODES)[number];
/** Contracts §90.1: a station's idle sign-out when the organization has not set one. */
export const STATION_IDLE_MIN_DEFAULT = 10;
export const STATION_IDLE_MIN_MIN = 1;
export const STATION_IDLE_MIN_MAX = 240;

/** The station idle sign-out in minutes (contracts §90.1), clamped; absent = 10. */
export function stationIdleMin(settings: unknown): number {
  if (typeof settings !== "object" || settings === null) return STATION_IDLE_MIN_DEFAULT;
  const min = (settings as OrgSettings).station_idle_min;
  if (typeof min !== "number" || !Number.isInteger(min)) return STATION_IDLE_MIN_DEFAULT;
  return Math.min(STATION_IDLE_MIN_MAX, Math.max(STATION_IDLE_MIN_MIN, min));
}

/** What a station shows before sign-in (contracts §90.2); absent or unknown = `tiles`. */
export function stationModeOf(settings: unknown): StationMode {
  if (typeof settings !== "object" || settings === null) return "tiles";
  return (settings as OrgSettings).station_mode === "pad" ? "pad" : "tiles";
}

/** Contracts §74.1: the file limit when the organization has not set one (plan 5.2). */
export const MAX_FILE_MB_DEFAULT = 25;
/** The smallest file limit an administrator may set, in MB. */
export const MAX_FILE_MB_MIN = 1;
/** The server's absolute cap, in MB: no setting goes above it. */
export const MAX_FILE_MB_CAP = 200;
/** One MB as the limit counts it (the 25 MB of plan 5.2 was always 25 × 1024 × 1024 bytes). */
export const FILE_MB_BYTES = 1024 * 1024;
/** The absolute cap in bytes: the largest file of any revision, blob or upload. */
export const MAX_FILE_BYTES_CAP = MAX_FILE_MB_CAP * FILE_MB_BYTES;

/**
 * The organization's file limit in MB (contracts §74.1): `settings.max_file_mb` when it is an
 * integer, clamped to `MAX_FILE_MB_MIN`…`MAX_FILE_MB_CAP`; else `MAX_FILE_MB_DEFAULT`.
 */
export function maxFileMb(settings: unknown): number {
  if (typeof settings !== "object" || settings === null) return MAX_FILE_MB_DEFAULT;
  const mb = (settings as OrgSettings).max_file_mb;
  if (typeof mb !== "number" || !Number.isInteger(mb)) return MAX_FILE_MB_DEFAULT;
  return Math.min(MAX_FILE_MB_CAP, Math.max(MAX_FILE_MB_MIN, mb));
}

/** The organization's file limit in bytes (contracts §74.1): what the server and the web check. */
export function maxFileBytes(settings: unknown): number {
  return maxFileMb(settings) * FILE_MB_BYTES;
}

/** The logo's blob hash (contracts §66.1), or null without one. */
export function logoShaOf(settings: unknown): string | null {
  if (typeof settings !== "object" || settings === null) return null;
  const sha = (settings as OrgSettings).logo_sha;
  return typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha) ? sha : null;
}

/**
 * The optional modules (contracts §45 item 6, §95.1), in the order Settings → Modules lists them.
 * The core — work orders, assets, requests — is not a module: it is always on.
 */
export const ORG_MODULES = [
  "pm",
  "procedures",
  "meters",
  "documents",
  "parts",
  "teams",
  "approvals",
  "vendors",
  "certifications",
  "shifts",
  "stations",
  "asset_templates",
  // Contracts §106.5: tools check-in / check-out.
  "tools",
  // Contracts §156: the per-person blocks of Reports. Its effective reading is
  // `peopleReportsOn()`, not `moduleEnabled()`: a missing switch is derived, not on.
  "people_reports",
] as const;
export type OrgModule = (typeof ORG_MODULES)[number];

/** The switches under `org.settings.modules` (contracts §45, §95); every one absent = on. */
export type OrgModules = { [K in OrgModule]?: boolean };

/**
 * Contracts §95.1: what a new organization starts with — the core only (work orders, assets and
 * requests, which are no modules), every optional module written off. The server's first-run
 * seed writes it; an organization that already exists has no `modules` key or only `parts`, and
 * keeps every module it does not name on (absent = on).
 */
export function newOrgModules(): Required<OrgModules> {
  const modules = {} as Required<OrgModules>;
  for (const key of ORG_MODULES) modules[key] = false;
  return modules;
}

/**
 * Whether a module is on for the organization (contracts §45, §95): on unless `settings.modules`
 * holds exactly `false` for it — a missing `modules`, a missing key or any other value is on.
 */
export function moduleEnabled(settings: unknown, key: OrgModule): boolean {
  if (typeof settings !== "object" || settings === null) return true;
  const modules = (settings as OrgSettings).modules;
  if (typeof modules !== "object" || modules === null) return true;
  return modules[key] !== false;
}

/**
 * Whether the People reports module is on (contracts §156.2): the stored switch when it is a
 * boolean; with no `modules` object at all (an organization of before §95, or a server seeded
 * `all`) on; otherwise on when the plant has at least one live labour entry (`hasLabour`, called
 * only then) and off when it has none. `moduleEnabled(settings, "people_reports")` is only the
 * stored reading.
 */
export function peopleReportsOn(settings: unknown, hasLabour: () => boolean): boolean {
  if (typeof settings !== "object" || settings === null) return true;
  const modules = (settings as OrgSettings).modules;
  if (typeof modules !== "object" || modules === null) return true;
  const stored = modules.people_reports;
  if (typeof stored === "boolean") return stored;
  return hasLabour();
}

/** Whether the Parts module is on for the organization (contracts §45): on unless `false`. */
export function partsEnabled(settings: unknown): boolean {
  return moduleEnabled(settings, "parts");
}

/** Whether `/report` and `POST /api/report` accept anonymous reports (on by default). */
export function reportsEnabled(settings: unknown): boolean {
  if (typeof settings !== "object" || settings === null) return true;
  return (settings as OrgSettings).anonymous_reports !== false;
}

/** Whether requesters are asked «Did it help?» (contracts §107.3; on by default). */
export function surveyEnabled(settings: unknown): boolean {
  if (typeof settings !== "object" || settings === null) return true;
  return (settings as OrgSettings).request_survey !== false;
}

/** Longest `link_url` accepted. */
export const LINK_URL_MAX = 300;

// A DNS name or an IPv4 address (labels of letters, digits and inner hyphens), or [IPv6].
const LINK_URL_RE =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i;

/**
 * Whether `value` is an address for links (contracts §32): `https://host[:port]` with nothing
 * after it — no path (not even `/`), query, fragment or credentials — and a port of 1–65535.
 */
export function isLinkUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > LINK_URL_MAX) return false;
  const m = LINK_URL_RE.exec(value);
  if (!m) return false;
  const port = m[1];
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65_535);
}

/** The address for links the admin chose (`settings.link_url`), or null for automatic. */
export function linkUrlSetting(settings: unknown): string | null {
  if (typeof settings !== "object" || settings === null) return null;
  const value = (settings as OrgSettings).link_url;
  return isLinkUrl(value) ? value : null;
}

export const org = sqliteTable("org", {
  id: id(),
  name: text("name").notNull(),
  currency: text("currency"),
  settings: text("settings", { mode: "json" }).$type<OrgSettings>(),
  /** When the administrator finished the first-run setup wizard (plan 5.5); null until then. */
  setup_completed_at: integer("setup_completed_at"),
  ...editableColumns(),
});

/** Most Wi-Fi networks a site names (contracts §177.1). */
export const SITE_WIFI_SSIDS_MAX = 10;
/** Longest network name: 32 characters and 32 UTF-8 bytes, the 802.11 limit (contracts §177.1). */
export const SITE_WIFI_SSID_MAX = 32;

export const site = sqliteTable(
  "site",
  {
    id: id(),
    org_id: text("org_id")
      .notNull()
      .references(() => org.id),
    name: text("name").notNull(),
    code: text("code"),
    timezone: text("timezone").notNull(),
    locale: text("locale").notNull(),
    currency: text("currency").notNull(),
    /**
     * The Wi-Fi networks the plant's phones use (contracts §177, migration `0081_site_wifi`): a JSON
     * array of 0–10 distinct names (SSIDs), each 1–32 characters; null = none named. Synced so the
     * phone's replica holds it (the iOS extension and the Android service read it, J.4 / J.5); the
     * server never reads it. No backfill. An older build ignores the column and its site edits clear
     * nothing.
     */
    wifi_ssids: text("wifi_ssids", { mode: "json" }).$type<string[]>(),
    ...editableColumns(),
  },
  (t) => [index("site_org_idx").on(t.org_id)],
);

export const location = sqliteTable(
  "location",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    parent_id: text("parent_id").references((): AnySQLiteColumn => location.id),
    name: text("name").notNull(),
    code: text("code"),
    /**
     * The floor plan (contracts §102.6): the sha256 of a PNG, JPEG or WebP image attached to the
     * location (`attachment_link` kind `other`) and named here in the same write; null = no plan.
     * Pins on it are `floor_plan_pin` rows. Migration `asset_value_floor_plans`.
     */
    plan_blob_sha: text("plan_blob_sha"),
    ...editableColumns(),
  },
  (t) => [
    index("location_site_idx").on(t.site_id),
    index("location_parent_idx").on(t.parent_id),
    uniqueIndex("location_site_code_uq").on(t.site_id, t.code),
  ],
);

/** Longest vendor name (contracts §84.1). */
export const VENDOR_NAME_MAX = 120;
/** Longest vendor contact person, phone, email and website. */
export const VENDOR_CONTACT_MAX = 120;
export const VENDOR_PHONE_MAX = 40;
export const VENDOR_EMAIL_MAX = 200;
export const VENDOR_WEBSITE_MAX = 300;
/** Longest vendor note. */
export const VENDOR_NOTE_MAX = 2_000;
/** Longest `asset.service_contract` (contracts §84.2). */
export const SERVICE_CONTRACT_MAX = 500;
/** Longest `asset.machine_note` (contracts §153.1). */
export const MACHINE_NOTE_MAX = 2_000;

/**
 * A vendor (plan 6.1 П2; contracts §84, migration `0033_vendors`): who sold or services an asset
 * and supplies a part. Reference data under §68.3: `site_id` null = the whole organization. Read
 * like a procedure (§53) — a viewer or technician and up at the vendor's site, an org-wide one
 * everywhere; operators never. Written by a manager at the site, an org-wide one by a manager of
 * any site. `name` is unique among the live vendors of one scope, any case (`vendor_name_taken`).
 * Editable with soft delete — a deleted vendor stays readable for the names on old assets and
 * parts. An asset or a part names a live vendor of its own site or an org-wide one
 * (`vendor_out_of_scope`; an org-wide part only an org-wide vendor).
 */
export const vendor = sqliteTable(
  "vendor",
  {
    id: id(),
    site_id: text("site_id").references(() => site.id),
    name: text("name").notNull(),
    contact: text("contact"),
    phone: text("phone"),
    email: text("email"),
    website: text("website"),
    note: text("note"),
    ...editableColumns(),
  },
  (t) => [index("vendor_site_idx").on(t.site_id)],
);

/**
 * Contracts §102.1: the largest purchase cost an asset may record — below 2^53 cents divided by the
 * longest life, so the straight-line value stays exact in integer cents (`assetValue`).
 */
export const PURCHASE_COST_MAX = 10_000_000_000;
/** Contracts §102.1: the shortest and the longest expected life of an asset, in months. */
export const EXPECTED_LIFE_MONTHS_MIN = 1;
export const EXPECTED_LIFE_MONTHS_MAX = 1200;

export const ASSET_KINDS = ["machine", "sub_assembly", "position"] as const;
export const ASSET_STATUSES = ["operational", "degraded", "down", "retired"] as const;
export const CRITICALITIES = ["low", "medium", "high"] as const;

export const asset = sqliteTable(
  "asset",
  {
    id: id(),
    site_id: text("site_id")
      .notNull()
      .references(() => site.id),
    location_id: text("location_id").references(() => location.id),
    parent_id: text("parent_id").references((): AnySQLiteColumn => asset.id),
    name: text("name").notNull(),
    /** `A-0042`; null until the authority numbers it, or imported as-is (plan 5.2). */
    code: text("code"),
    kind: text("kind", { enum: ASSET_KINDS }).notNull().default("machine"),
    manufacturer: text("manufacturer"),
    model: text("model"),
    serial: text("serial"),
    status: text("status", { enum: ASSET_STATUSES }).notNull().default("operational"),
    criticality: text("criticality", { enum: CRITICALITIES }),
    photo_blob_sha: text("photo_blob_sha"),
    /** Data completeness score 0..1 (plan 3.3 item 16). */
    completeness: real("completeness"),
    /** An asset category (contracts §28), org-wide. */
    category_id: text("category_id").references(() => category.id),
    /** The vendor (contracts §84.2): a live vendor of the asset's site or an org-wide one. */
    vendor_id: text("vendor_id").references(() => vendor.id),
    /**
     * The last moment of the warranty (contracts §84.2): the end of the chosen day in the site's
     * zone, unix ms; null = no warranty recorded. The server reminds 30 days before.
     */
    warranty_until: integer("warranty_until"),
    /** A service contract in free text (contracts §84.2), ≤ 500. */
    service_contract: text("service_contract"),
    /**
     * Contracts §102.1 (migration `asset_value_floor_plans`): the day the asset was bought, a
     * calendar date `YYYY-MM-DD` (a day, no zone); what it cost, money in the site's currency (≥ 0,
     * ≤ `PURCHASE_COST_MAX`, to the cent); and how long it is expected to last, whole months
     * (1–1200). The asset page's Current value is `assetValue` over the three.
     */
    purchase_date: text("purchase_date"),
    purchase_cost: real("purchase_cost"),
    expected_life_months: integer("expected_life_months"),
    /**
     * Contracts §153.1 (migration `0071_asset_machine_note`): the pinned note of the machine — what
     * misbehaves, what to do before start — free text ≤ `MACHINE_NOTE_MAX`, null = none. Shown first
     * on the asset page; written by technicians and up (the matrix, §153.2).
     */
    machine_note: text("machine_note"),
    /**
     * Contracts §170.2 (migration `0076_operator_check`): the machine's operator check — a procedure
     * with `operator_check` that the site's operators answer from the scan; one per machine. No
     * foreign key (`procedures.ts` imports this file): the authority's `check_procedure_out_of_scope`
     * keeps it to a live flagged procedure of the asset's site or an org-wide one.
     */
    check_procedure_id: text("check_procedure_id"),
    /**
     * Contracts §172.2 (migration `0078_washdown_list`): the machine's washdown checklist — a
     * procedure with `operator_check` and `check_kind = 'washdown'` the crew answers on Washdown
     * done; one per machine, beside its check. No foreign key (as `check_procedure_id`): the
     * authority's `washdown_procedure_out_of_scope` keeps it to a live list of the machine's site or
     * an org-wide one.
     */
    washdown_procedure_id: text("washdown_procedure_id"),
    ...editableColumns(),
  },
  (t) => [
    index("asset_site_idx").on(t.site_id),
    index("asset_vendor_idx").on(t.vendor_id),
    index("asset_location_idx").on(t.location_id),
    index("asset_parent_idx").on(t.parent_id),
    index("asset_category_idx").on(t.category_id),
    uniqueIndex("asset_site_code_uq").on(t.site_id, t.code),
  ],
);
