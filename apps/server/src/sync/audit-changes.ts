// The «Changes» column of the audit trail PDF in words (contracts §135.3): one line per field,
// `Label: before → after` for an update the change log remembers (§117: `{ field: [before,
// after] }`), `Label: value` for a create, an append, a refused op or an audit event. Labels come
// from the PDF words where they exist (Status, Priority, Assigned to…), else from the field's
// name; ids become the record's number or name through the store; times are written in the
// site's zone; statuses and priorities in words. The CSV keeps the raw JSON (the machine's copy).

import { formatDuration, isUlid } from "@lkup/schema";
import type { ReadableStore } from "@lkup/sync";
import type { PdfText } from "./notify-texts.gen.ts";
import { type NotifyLocale, pdfWord } from "./notify-texts.ts";
import type { Formats } from "./wo-pdf.ts";

/** What the change log remembers of an accepted op: the fields that changed. */
export type ChangeDiff = Record<string, [unknown, unknown]>;

export interface ChangeWordsContext {
  lang: NotifyLocale;
  formats: Formats;
  store: ReadableStore;
}

/** Fields whose label is a PDF word of the work order sheet. */
const LABEL_WORDS: Readonly<Record<string, PdfText>> = {
  status: "label_status",
  from_status: "label_status",
  to_status: "label_status",
  priority: "label_priority",
  type: "label_type",
  site_id: "label_site",
  category_id: "label_category",
  location_id: "label_location",
  asset_id: "label_asset",
  asset_ids: "label_assets",
  due_at: "label_due",
  assignee_id: "label_assignee",
  helper_ids: "label_helpers",
  procedure_id: "label_procedure",
  estimate_min: "label_estimate",
  vendor_id: "label_vendor",
  expected_on: "label_expected",
  cause: "label_cause_note",
  action: "label_action_note",
};

/** Which record an id field names, when the name says it. */
const ENTITY_OF_FIELD: Readonly<Record<string, string>> = {
  assignee_id: "person",
  person_id: "person",
  by: "person",
  reporter_id: "person",
  responsible_id: "person",
  owner_id: "person",
  created_by: "person",
  deleted_by: "person",
  requested_by: "person",
  approved_by: "person",
  signer_id: "person",
  asset_id: "asset",
  work_order_id: "work_order",
  category_id: "category",
  site_id: "site",
  team_id: "team",
  part_id: "part",
  location_id: "location",
  procedure_id: "procedure",
  vendor_id: "vendor",
  storeroom_id: "storeroom",
  request_id: "request",
  purchase_order_id: "purchase_order",
  def_id: "custom_field_def",
  template_id: "work_order_template",
  rule_id: "automation_rule",
};

/** Where an id of no particular field is looked for, in this order. */
const CANDIDATES = [
  "work_order",
  "person",
  "asset",
  "request",
  "part",
  "category",
  "site",
  "team",
  "location",
  "procedure",
  "vendor",
  "purchase_order",
  "storeroom",
  "custom_field_def",
] as const;

/** Fields that are the line's own bookkeeping or concurrent-edit notes, never a change. */
const HIDDEN: ReadonlySet<string> = new Set(["_base", "_reason", "_rule", "_extra", "id"]);

const VALUE_MAX = 160;

/** The label of a field: a PDF word, else the name in words («checklist_snapshot» → «Checklist snapshot»). */
export function fieldLabel(lang: NotifyLocale, field: string): string {
  const word = LABEL_WORDS[field];
  if (word) return pdfWord(lang, word);
  const plain = field
    .replace(/_ids?$/, "")
    .replace(/_/g, " ")
    .trim();
  return plain === "" ? field : plain.charAt(0).toUpperCase() + plain.slice(1);
}

/** A record's number or name, or null when the store has no such record. */
function recordName(store: ReadableStore, entity: string, id: string): string | null {
  const state = store.get(entity, id);
  if (state?.cls !== "editable") return null;
  const f = state.fields;
  const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
  const number = text(f.number);
  if (number) return number;
  const code = text(f.code);
  const name = text(f.name) ?? text(f.title) ?? text(f.label);
  if (code && name) return `${code} ${name}`;
  return code ?? name;
}

/** What an id stands for: the record's number or name, else the id itself. */
export function idText(ctx: ChangeWordsContext, field: string, id: string): string {
  const hinted = ENTITY_OF_FIELD[field];
  if (hinted) return recordName(ctx.store, hinted, id) ?? id;
  for (const entity of CANDIDATES) {
    const name = recordName(ctx.store, entity, id);
    if (name !== null) return name;
  }
  return id;
}

/** A status, priority or type as the sheet words it, else as written. */
function enumText(lang: NotifyLocale, field: string, value: string): string {
  const prefixes =
    field === "priority"
      ? ["priority_"]
      : field === "type"
        ? ["type_"]
        : field === "status" || field === "from_status" || field === "to_status"
          ? ["status_", "po_status_"]
          : [];
  for (const prefix of prefixes) {
    const word = pdfWord(lang, `${prefix}${value}` as PdfText);
    if (word !== "") return word;
  }
  return value;
}

function clipValue(text: string): string {
  const flat = text.replace(/\s*\n\s*/g, " ").trim();
  return flat.length > VALUE_MAX ? `${flat.slice(0, VALUE_MAX - 1)}…` : flat;
}

/** One value in words. */
export function valueText(ctx: ChangeWordsContext, field: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return pdfWord(ctx.lang, value ? "yes" : "no");
  if (typeof value === "number") {
    if (field === "due_at") return ctx.formats.date(value);
    if (field.endsWith("_at") || field.endsWith("_until")) return ctx.formats.dateTime(value);
    if (field.endsWith("_min") || field === "minutes") return formatDuration(value);
    return ctx.formats.num(value);
  }
  if (typeof value === "string") {
    if (isUlid(value)) return idText(ctx, field, value);
    return clipValue(enumText(ctx.lang, field, value));
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "—";
    if (value.every((v) => typeof v === "string" && isUlid(v)))
      return clipValue(value.map((v) => idText(ctx, field, v as string)).join(", "));
    if (value.every((v) => typeof v === "string" || typeof v === "number"))
      return clipValue(value.map(String).join(", "));
    return clipValue(JSON.stringify(value));
  }
  if (typeof value === "object") {
    const items = (value as { items?: unknown }).items;
    if (Array.isArray(items)) return `${items.length} items`;
    return clipValue(JSON.stringify(value));
  }
  return clipValue(String(value));
}

/**
 * The lines of the Changes cell: from the change log's diff when the op left one (before → after
 * for an update, the value for a create or an append), else from the fields the op wrote or the
 * event's detail. An empty object gives "".
 */
export function changesText(
  ctx: ChangeWordsContext,
  diff: ChangeDiff | null,
  written: Record<string, unknown> | null,
): string {
  const lines: string[] = [];
  if (diff) {
    for (const [field, pair] of Object.entries(diff)) {
      if (HIDDEN.has(field)) continue;
      const [before, after] = pair;
      const label = fieldLabel(ctx.lang, field);
      const now = valueText(ctx, field, after);
      if (before === null || before === undefined) lines.push(`${label}: ${now}`);
      else lines.push(`${label}: ${valueText(ctx, field, before)} → ${now}`);
    }
  } else if (written) {
    for (const [field, value] of Object.entries(written)) {
      if (HIDDEN.has(field)) continue;
      lines.push(`${fieldLabel(ctx.lang, field)}: ${valueText(ctx, field, value)}`);
    }
  }
  return lines.join("\n");
}

/** The change log's `fields` column parsed, or null. */
export function parseDiff(fields: string | null): ChangeDiff | null {
  if (!fields) return null;
  try {
    const parsed: unknown = JSON.parse(fields);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const out: ChangeDiff = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (Array.isArray(v) && v.length === 2) out[k] = [v[0], v[1]];
    }
    return out;
  } catch {
    return null;
  }
}
