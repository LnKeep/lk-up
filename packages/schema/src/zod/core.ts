import { z } from "zod";
import { isWorkDays, WEEKLY_CAPACITY_HOURS_MAX } from "../capacity.ts";
import { DOWNTIME_HOUR_COST_MAX, isDowntimeHourCost } from "../case-sheet.ts";
import { isCloseFieldName } from "../custom-fields.ts";
import { DOC_THEME_FONTS, DOC_THEME_PRESETS, isHexColor } from "../doc-theme.ts";
import {
  checkMailTemplate,
  isMailTemplateKind,
  MAIL_INTRO_MAX,
  MAIL_SUBJECT_MAX,
  mailTemplateProblem,
} from "../mail-templates.ts";
import { NUMBER_FORMAT_MAX, numberFormatValid } from "../numbering.ts";
import {
  type asset,
  EXPECTED_LIFE_MONTHS_MAX,
  EXPECTED_LIFE_MONTHS_MIN,
  isLinkUrl,
  type location,
  MACHINE_NOTE_MAX,
  MAX_FILE_MB_CAP,
  MAX_FILE_MB_MIN,
  ORG_MODULES,
  type OrgModule,
  type org,
  PURCHASE_COST_MAX,
  SERVICE_CONTRACT_MAX,
  SITE_WIFI_SSID_MAX,
  SITE_WIFI_SSIDS_MAX,
  STATION_IDLE_MIN_MAX,
  STATION_IDLE_MIN_MIN,
  STATION_MODES,
  type site,
} from "../tables/core.ts";
import type { Assert, Extends, SameKeys } from "./assert.ts";
import {
  Code,
  editableCreateBase,
  JsonObjectSchema,
  Sha256HexSchema,
  ShortText,
  UlidSchema,
  UnixMsSchema,
  updateOf,
} from "./common.ts";
import { AssetKindSchema, AssetStatusSchema, CriticalitySchema } from "./enums.ts";
import { CalendarDateSchema } from "./skills.ts";

type SyncColumns = "_clocks" | "deleted_at" | "deleted_by";

// org ---------------------------------------------------------------------------------------

/**
 * A number format (contracts §44): 1–32 characters with exactly one `{n}` or `{n:<1–9>}`. The
 * authority would otherwise fall back to the default, but a setting nobody can use is refused.
 */
const NumberFormat = z
  .string()
  .min(1)
  .max(NUMBER_FORMAT_MAX)
  .refine(numberFormatValid, { message: "format_invalid" });

/** Contracts §92: one kind's template in one language; each field a non-blank text. */
const MailTemplateTextSchema = z
  .object({
    subject: z
      .string()
      .max(MAIL_SUBJECT_MAX)
      .refine((s) => s.trim() !== "" && !/[\r\n]/.test(s), {
        message: "expected one line of text",
      })
      .optional(),
    intro: z
      .string()
      .max(MAIL_INTRO_MAX)
      .refine((s) => s.trim() !== "", { message: "expected text" })
      .optional(),
  })
  .strict();

/**
 * Contracts §92: kind → language → template. A kind outside `NOTIFICATION_KINDS` and a
 * placeholder the kind does not have are refused, the issue naming the kind's placeholders.
 */
const MailTemplatesSchema = z
  .record(
    z.string(),
    z
      .object({ en: MailTemplateTextSchema.optional(), es: MailTemplateTextSchema.optional() })
      .strict(),
  )
  .superRefine((templates, ctx) => {
    for (const [kind, byLocale] of Object.entries(templates)) {
      if (!isMailTemplateKind(kind)) {
        ctx.addIssue({ code: "custom", path: [kind], message: "unknown notification kind" });
        continue;
      }
      for (const [locale, text] of Object.entries(byLocale)) {
        for (const field of ["subject", "intro"] as const) {
          const value = text?.[field];
          if (value === undefined) continue;
          const problem = mailTemplateProblem(checkMailTemplate(kind, value));
          if (problem)
            ctx.addIssue({ code: "custom", path: [kind, locale, field], message: problem });
        }
      }
    }
  });

/** Contracts §135.4: `org.settings.document_theme` — the preset, and what differs from it. */
export const DocThemeSettingSchema = z
  .object({
    preset: z.enum(DOC_THEME_PRESETS),
    primary: z.string().refine(isHexColor, { message: "expected #rrggbb" }).optional(),
    secondary: z.string().refine(isHexColor, { message: "expected #rrggbb" }).optional(),
    font: z.enum(DOC_THEME_FONTS).optional(),
  })
  .strict();

export const OrgSettingsSchema = z
  .object({
    /** The work order number format, `WO-{n}` by default. */
    wo_number_format: NumberFormat.optional(),
    /** The request number format (contracts §22), `REQ-{n}` by default. */
    request_number_format: NumberFormat.optional(),
    /** The asset code format, `A-{n:4}` by default. */
    asset_code_format: NumberFormat.optional(),
    /** The part code format (contracts §35), `P-{n:4}` by default. */
    part_code_format: NumberFormat.optional(),
    /** The purchase order number format (contracts §103.2), `PO-{n}` by default. */
    po_number_format: NumberFormat.optional(),
    /** `false` turns off reports without sign-in (`/report`, contracts §22); absent = on. */
    anonymous_reports: z.boolean().optional(),
    /** `false` turns off the requester's «Did it help?» (contracts §107.3); absent = on. */
    request_survey: z.boolean().optional(),
    /** `https://host[:port]` for links in messages (contracts §32); absent = automatic. */
    link_url: z
      .string()
      .refine(isLinkUrl, { message: "expected https://host[:port] without a path" })
      .optional(),
    /** Set by the demo seeder (contracts §33); absent on a real plant. */
    demo: z.boolean().optional(),
    /**
     * The fields Done waits for (contracts §41): built-in names and `cf:<def id>`; each once.
     * A 0.9.0 phone refuses org settings once this key exists (known, STATUS → Gotchas).
     */
    required_close_fields: z
      .array(z.string().refine(isCloseFieldName, { message: "expected a close field name" }))
      .max(200)
      .refine((names) => new Set(names).size === names.length, {
        message: "required_close_fields must be distinct",
      })
      .optional(),
    // ----- contracts §45 (track UX): the module switches; absent = on -----
    /** Which optional modules are on (contracts §45); a switch absent = on. */
    // Contracts §95.1: every module of `ORG_MODULES`. A phone on build ≤ 21 knows `parts` only
    // and cannot save organization settings once another key exists (the strict schema; known
    // cost, like §74.1) — a new organization writes them all at its first run. §156 adds
    // `people_reports` to the list; a phone built before it cannot save these settings either.
    modules: z
      .object(
        Object.fromEntries(ORG_MODULES.map((key) => [key, z.boolean().optional()])) as {
          [K in OrgModule]: z.ZodOptional<z.ZodBoolean>;
        },
      )
      .strict()
      .optional(),
    // ----- end contracts §45 -----
    /**
     * Contracts §66.1: the organization's logo, a PNG or JPEG blob of at most 1 MB set by an
     * administrator; it prints on the work order PDF and the `/report` poster. Absent = no logo.
     * A phone on build ≤ 19 cannot save organization settings once this key exists (known cost).
     */
    logo_sha: Sha256HexSchema.optional(),
    /**
     * Contracts §74.1: the largest file in MB, 1–200 (absent = 25). A phone on build ≤ 20 cannot
     * save organization settings once this key exists (the strict schema; known cost, like §66.1).
     */
    max_file_mb: z.number().int().min(MAX_FILE_MB_MIN).max(MAX_FILE_MB_CAP).optional(),
    /**
     * Contracts §81.1: the hours per week of a person without their own (absent = 40), and the
     * working days that share them (ISO weekdays, absent = Monday–Friday). A phone on build ≤ 21
     * cannot save organization settings once either key exists (the strict schema; known cost).
     */
    weekly_capacity_hours: z.number().min(0).max(WEEKLY_CAPACITY_HOURS_MAX).optional(),
    work_days: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine(isWorkDays, { message: "work_days must be distinct ISO weekdays" })
      .optional(),
    /**
     * Contracts §78.1: the approval threshold in the organization's currency (≥ 0, to the cent);
     * absent = approvals off. A phone on build ≤ 21 cannot save organization settings once this
     * key exists (the strict schema; known cost, like §74.1).
     */
    approval_over: z
      .number()
      .finite()
      .nonnegative()
      .max(1_000_000_000)
      .refine((v) => Math.round(v * 100) / 100 === v, { message: "at most two decimals" })
      .optional(),
    /**
     * Contracts §90: the station idle sign-out in minutes (1–240, absent = 10) and what a station
     * shows before sign-in. A phone on build ≤ 21 cannot save organization settings once either
     * key exists (the strict schema; known cost, like §81.1).
     */
    station_idle_min: z
      .number()
      .int()
      .min(STATION_IDLE_MIN_MIN)
      .max(STATION_IDLE_MIN_MAX)
      .optional(),
    station_mode: z.enum(STATION_MODES).optional(),
    /**
     * Contracts §92: the mail templates (kind → language → subject and intro). A phone on build
     * ≤ 21 cannot save organization settings once this key exists (the strict schema; known cost,
     * like §74.1).
     */
    mail_templates: MailTemplatesSchema.optional(),
    /**
     * Contracts §108.1: electronic records mode. A phone on build ≤ 22 cannot save organization
     * settings once this key exists (the strict schema; known cost, like §74.1) — admins switch it
     * on the web.
     */
    electronic_records: z.boolean().optional(),
    /**
     * Contracts §103.4, §103.8: per site, the purchase order approval threshold (≥ 0, to the cent)
     * and the auto-PO switch. A phone on build ≤ 22 cannot save organization settings once this
     * key exists (the strict schema; known cost, like §74.1).
     */
    purchasing: z
      .record(
        UlidSchema,
        z
          .object({
            approval_over: z
              .number()
              .finite()
              .nonnegative()
              .max(1_000_000_000)
              .refine((v) => Math.round(v * 100) / 100 === v, { message: "at most two decimals" })
              .optional(),
            auto_po: z.boolean().optional(),
          })
          .strict(),
      )
      .optional(),
    /**
     * Contracts §122.3: the month a fiscal year starts in (1–12), absent = January. A phone on
     * build ≤ 24 cannot save organization settings once this key exists (the strict schema;
     * known cost, like §74.1) — admins set it on the web.
     */
    fiscal_year_start_month: z.number().int().min(1).max(12).optional(),
    /**
     * Contracts §135.4: the look of every PDF — a preset, and the colours and the font that differ
     * from it. A phone on build ≤ 26 cannot save organization settings once this key exists (the
     * strict schema; known cost, like §74.1) — admins set it on the web.
     */
    document_theme: DocThemeSettingSchema.optional(),
    /**
     * Contracts §155.3: the cost of a downtime hour in the plant's currency (above 0, to the cent);
     * absent = the Case PDF prints no such line. A phone on a build older than §155 cannot save
     * organization settings once this key exists (the strict schema; known cost, like §135.4) —
     * admins set it on the web.
     */
    downtime_hour_cost: z
      .number()
      .finite()
      .positive()
      .max(DOWNTIME_HOUR_COST_MAX)
      .refine(isDowntimeHourCost, { message: "at most two decimals" })
      .optional(),
  })
  .strict();

export const OrgInsertSchema = z
  .object({
    ...editableCreateBase,
    name: ShortText,
    currency: z.string().length(3).nullable().optional(),
    settings: OrgSettingsSchema.nullable().optional(),
    /** Set by the setup wizard's last step (plan 5.5); null = the wizard has not been completed. */
    setup_completed_at: UnixMsSchema.nullable().optional(),
  })
  .strict();
export const OrgUpdateSchema = updateOf(OrgInsertSchema).strict();
export type OrgInsert = z.infer<typeof OrgInsertSchema>;
export type OrgUpdate = z.infer<typeof OrgUpdateSchema>;
type OrgRow = typeof org.$inferInsert;
type _OrgOk = Assert<Extends<OrgInsert, OrgRow>>;
type _OrgKeys = Assert<SameKeys<OrgInsert, Omit<OrgRow, SyncColumns>>>;

// site --------------------------------------------------------------------------------------

/** The bytes of a string in UTF-8 (an SSID is at most 32 of them). */
const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

/**
 * The Wi-Fi networks of a site (contracts §177.1): at most 10, each trimmed, 1–32 characters and at
 * most 32 UTF-8 bytes, no name twice (compared after the trim, case and inner spaces count).
 */
export const SiteWifiSsidsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(SITE_WIFI_SSID_MAX)
      .refine((name) => utf8Bytes(name) <= SITE_WIFI_SSID_MAX, {
        message: "a network name is at most 32 bytes",
      }),
  )
  .max(SITE_WIFI_SSIDS_MAX)
  .refine((names) => new Set(names).size === names.length, {
    message: "network names must be distinct",
  });

export const SiteInsertSchema = z
  .object({
    ...editableCreateBase,
    org_id: UlidSchema,
    name: ShortText,
    code: Code.nullable().optional(),
    /** IANA zone, e.g. `America/Los_Angeles`. */
    timezone: z.string().min(1).max(64),
    /** BCP 47, e.g. `en-US`, `es-MX`. */
    locale: z.string().min(2).max(16),
    /** ISO 4217. */
    currency: z.string().length(3),
    /** Contracts §177.1: the plant's Wi-Fi names, null = none. */
    wifi_ssids: SiteWifiSsidsSchema.nullable().optional(),
  })
  .strict();
export const SiteUpdateSchema = updateOf(SiteInsertSchema).strict();
export type SiteInsert = z.infer<typeof SiteInsertSchema>;
export type SiteUpdate = z.infer<typeof SiteUpdateSchema>;
type SiteRow = typeof site.$inferInsert;
type _SiteOk = Assert<Extends<SiteInsert, SiteRow>>;
type _SiteKeys = Assert<SameKeys<SiteInsert, Omit<SiteRow, SyncColumns>>>;

// location ----------------------------------------------------------------------------------

export const LocationInsertSchema = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    parent_id: UlidSchema.nullable().optional(),
    name: ShortText,
    code: Code.nullable().optional(),
    /** The floor plan image (contracts §102.6): a blob attached to the location. */
    plan_blob_sha: Sha256HexSchema.nullable().optional(),
  })
  .strict();
export const LocationUpdateSchema = updateOf(LocationInsertSchema).strict();
export type LocationInsert = z.infer<typeof LocationInsertSchema>;
export type LocationUpdate = z.infer<typeof LocationUpdateSchema>;
type LocationRow = typeof location.$inferInsert;
type _LocationOk = Assert<Extends<LocationInsert, LocationRow>>;
type _LocationKeys = Assert<SameKeys<LocationInsert, Omit<LocationRow, SyncColumns>>>;

// asset -------------------------------------------------------------------------------------

/** Contracts §102.1: a purchase cost — a finite amount 0…`PURCHASE_COST_MAX`. */
export const PurchaseCostSchema = z.number().finite().min(0).max(PURCHASE_COST_MAX);
/** Contracts §102.1: an expected life in whole months, 1–1200. */
export const ExpectedLifeSchema = z
  .number()
  .int()
  .min(EXPECTED_LIFE_MONTHS_MIN)
  .max(EXPECTED_LIFE_MONTHS_MAX);

export const AssetInsertSchema = z
  .object({
    ...editableCreateBase,
    site_id: UlidSchema,
    location_id: UlidSchema.nullable().optional(),
    parent_id: UlidSchema.nullable().optional(),
    name: ShortText,
    /** `A-0042`. Null lets the authority number it; imports may set it directly. */
    code: Code.nullable().optional(),
    kind: AssetKindSchema.default("machine"),
    manufacturer: ShortText.nullable().optional(),
    model: ShortText.nullable().optional(),
    serial: ShortText.nullable().optional(),
    status: AssetStatusSchema.default("operational"),
    criticality: CriticalitySchema.nullable().optional(),
    photo_blob_sha: Sha256HexSchema.nullable().optional(),
    completeness: z.number().min(0).max(1).nullable().optional(),
    /** An asset category (contracts §28). */
    category_id: UlidSchema.nullable().optional(),
    /** The vendor (contracts §84.2): live and in scope (`vendor_out_of_scope`). */
    vendor_id: UlidSchema.nullable().optional(),
    /** The warranty's last moment (contracts §84.2): the end of a day in the site's zone. */
    warranty_until: UnixMsSchema.nullable().optional(),
    /** A service contract in free text (contracts §84.2). */
    service_contract: z.string().trim().min(1).max(SERVICE_CONTRACT_MAX).nullable().optional(),
    /** Contracts §102.1: the day it was bought, `YYYY-MM-DD`. */
    purchase_date: CalendarDateSchema.nullable().optional(),
    /** Contracts §102.1: money in the site's currency (two decimals is the form's rule, §67). */
    purchase_cost: PurchaseCostSchema.nullable().optional(),
    /** Contracts §102.1: whole months, 1–1200. */
    expected_life_months: ExpectedLifeSchema.nullable().optional(),
    /** Contracts §153.1: the pinned note of the machine; an empty text is written as null. */
    machine_note: z.string().trim().min(1).max(MACHINE_NOTE_MAX).nullable().optional(),
    /** Contracts §170.2: the machine's operator check — a live flagged procedure in scope (`check_procedure_out_of_scope`). */
    check_procedure_id: UlidSchema.nullable().optional(),
    /** Contracts §172.2: the machine's washdown checklist — a live washdown list in scope (`washdown_procedure_out_of_scope`). */
    washdown_procedure_id: UlidSchema.nullable().optional(),
  })
  .strict();
export const AssetUpdateSchema = updateOf(AssetInsertSchema).strict();
export type AssetInsert = z.infer<typeof AssetInsertSchema>;
export type AssetUpdate = z.infer<typeof AssetUpdateSchema>;
type AssetRow = typeof asset.$inferInsert;
type _AssetOk = Assert<Extends<AssetInsert, AssetRow>>;
type _AssetKeys = Assert<SameKeys<AssetInsert, Omit<AssetRow, SyncColumns>>>;

export { JsonObjectSchema };
