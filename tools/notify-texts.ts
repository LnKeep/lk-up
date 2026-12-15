/**
 * One source for the texts the server sends outside the app (contracts §32, §42): the Telegram bot
 * and the email channel say what the app says. The notification sentences of
 * `apps/web/src/lib/notifications.tsx` carry a lingui comment `notification:<kind>`, the bot's
 * own texts and the email's fixed lines (`apps/web/src/lib/notify-server-texts.ts`)
 * `telegram:<name>` and `email:<name>`; this script finds them in
 * `apps/web/src/locales/{en,es}/messages.po` and writes `apps/server/src/sync/notify-texts.gen.ts`,
 * the table `notify-texts.ts` renders from (the server has no lingui runtime).
 *
 *   bun run --cwd apps/web i18n:notify-texts      # after i18n:extract and the translations
 *   bun tools/notify-texts.ts --check             # exit 1 if the committed file is stale
 *
 * Messages become lists of parts: literal text and `{ arg }` for an ICU placeholder (`{number}`);
 * ICU quoting (`''`, `'{…}'`) is resolved here. Plural and select are not supported yet: the
 * script refuses such a message rather than send a broken line. A kind may have several sentences
 * (with and without `{by}`, `{reason}`, `{pm_number}`, `{stock}`, `{minimum}`, `{wo_number}`,
 * `{device}`, `{ip}` or `{excerpt}`); they are ordered by how many placeholders they use, most
 * first, and one of them must need only `{number}` and `{title}` (`KIND_ANCHORS` names the
 * exceptions: a pending device always has `{name}`, the daily digest its counts). The words
 * for a device kind carry `device:<kind>` (contracts §47). Every Spanish sentence must be translated and use the same
 * placeholders as the English one. The words of the work order PDF and the `/report` poster
 * (contracts §66) carry `pdf:<name>` (and the lingui context `pdf`): one text per name, the names
 * become the type `PdfText` of the generated file, placeholders from `PDF_ARGS`. The daily
 * digest's email lines (contracts §73.1) are `email:digest_<count>` with `{n}`, plus
 * `email:digest_dashboard`; they become the record `digest` of each language. The bot's answers to a
 * chat that writes to it (contracts §159.8) are `telegram:<name>` (every `BOT_TEXTS` name but `linked` and
 * `unknown_code`) and become the record `bot`. A person of a kind
 * by name carries `actor:<kind>` with `{name}` (contracts §110.5: `actor:contractor`, «Acme
 * Electric (contractor link)», the timeline's own message); the record `actor` of each language.
 * The lines of the Slack and Teams webhooks (contracts §116.12, `apps/web/src/lib/webhook-texts.ts`)
 * carry `webhook:<event kind>` (`webhook:work_order.created`), plus `webhook:test` and
 * `webhook:open`; the record `webhook` of each language maps each name to its sentences, the one with
 * the most placeholders first, and one of them must need only that name's anchors (`WEBHOOK_ANCHORS`).
 *
 * A variant (contracts §48): `notification:<kind>[<param>=<value>]` tags sentences the server
 * tries first when the notification's `params[param]` is exactly `value` (the failed checklist
 * item: `checklist_out_of_limits[reason=failed]`); ordered like the kind's own sentences, and the
 * kind's own are the fallback when none of the variant's fits.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WEBHOOK_EVENT_KINDS } from "../packages/schema/src/webhooks.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const LOCALES = ["en", "es"] as const;
export type Locale = (typeof LOCALES)[number];
export const CATALOG = (locale: Locale): string =>
  join(ROOT, "apps", "web", "src", "locales", locale, "messages.po");
export const GEN_FILE = join(ROOT, "apps", "server", "src", "sync", "notify-texts.gen.ts");
/** Contracts §92: each kind's placeholders for the mail templates, read by `packages/schema`. */
export const PLACEHOLDERS_FILE = join(
  ROOT,
  "packages",
  "schema",
  "src",
  "mail-placeholders.gen.ts",
);

/** Placeholders each group of texts may use. */
const NOTIFICATION_ARGS = [
  "number",
  "title",
  "by",
  "reason",
  "pm_number",
  // Contracts §36: the stock alerts.
  "stock",
  "minimum",
  "wo_number",
  // Contracts §48: a failed checklist item's notice names the item and the asset.
  "item",
  "asset",
  // Contracts §47: a pending device and a mention.
  "name",
  "device",
  "ip",
  "excerpt",
  // Contracts §166.3: what the mechanic wrote or said in a quick fix on a remark.
  "text",
  // Contracts §69.3: the team a work order was assigned to.
  "team",
  // Contracts §73.1: the daily digest's site name and its first three counts.
  "site",
  "open",
  "overdue",
  "due_today",
  // Contracts §72.1: how many to order to reach the part's maximum.
  "reorder",
  // Contracts §87.2: a certification reminder's skill and its last valid day.
  "skill",
  // Contracts §84.3: the last day of an asset's warranty (`YYYY-MM-DD` in the site's zone).
  "until",
  // Contracts §101.7: a vendor document reminder's vendor and document title.
  "vendor",
  "document",
  // Contracts §119.22: the name of the rule a notice comes from, the minutes a record has waited,
  // the work order's status now (`to`, in words) and the rule's own note (filled on the server).
  "rule",
  "minutes",
  "to",
  "note",
];
/**
 * Contracts §116.12: the placeholders of a webhook line. `by` is the actor's name, `from` / `to` the
 * status words, `stock` / `minimum` / `value` numbers with their unit, `asset` «code name».
 */
const WEBHOOK_ARGS = [
  "number",
  "title",
  "by",
  "from",
  "to",
  "site",
  "asset",
  "vendor",
  "stock",
  "minimum",
  "meter",
  "value",
  "name",
];
/** The names a `webhook:<name>` comment may carry: every event kind, the test line and the link label. */
const WEBHOOK_NAMES: readonly string[] = [...WEBHOOK_EVENT_KINDS, "test", "open"];
/** What each webhook line may always count on: one sentence per name needs nothing else. */
const WEBHOOK_ANCHORS: Record<string, readonly string[]> = {
  "work_order.created": ["number", "title"],
  "work_order.status_changed": ["number", "title", "from", "to"],
  "work_order.done": ["number", "title"],
  "request.created": ["number", "title"],
  "request.accepted": ["number", "title"],
  "request.rejected": ["number", "title"],
  "purchase_order.submitted": ["number"],
  "purchase_order.approved": ["number"],
  "purchase_order.sent": ["number"],
  "purchase_order.received": ["number"],
  "part.below_min": ["title", "stock", "minimum"],
  "downtime.started": ["asset"],
  "downtime.ended": ["asset"],
  "asset.created": ["title"],
  "meter.reading": ["meter", "value"],
  test: ["name"],
  open: [],
};
const ALWAYS_THERE = ["number", "title"];
/** Kinds whose params never carry `number` and `title`: the placeholders always there instead. */
const KIND_ANCHORS: Record<string, readonly string[]> = {
  device_pending: ["name"],
  daily_digest: ["open", "overdue", "due_today"],
  // Contracts §84.3: a warranty reminder always names the asset and the date.
  warranty_ending: ["asset", "until"],
  // Contracts §87.2: the person's own reminder names no one («Your Forklift certificate…»).
  certification_expiring: ["skill", "until"],
  // Contracts §101.7: a vendor document reminder always names the vendor, the document, the date.
  vendor_document_expiring: ["vendor", "document", "until"],
  // Contracts §110.2–110.3: a purchase order is always named by its number.
  po_approval_requested: ["number"],
  po_drafted: ["number"],
  po_approved: ["number"],
  po_rejected: ["number"],
  // Contracts §110.4: a tool without a code is named by its name alone.
  tool_overdue: ["title"],
  // Contracts §116.11: a paused webhook is always named.
  webhook_paused: ["name"],
  // Contracts §119.22: a rule's notice and its pause both name the rule. The notice's base lines
  // also lean on `{title}` (always a param, maybe empty): 119.22 names `rule` alone, but the
  // generator wants one base sentence that needs nothing more than the anchors.
  automation_notice: ["rule", "title"],
  automation_paused: ["name"],
  // Contracts §165.5: a remark is always signed — «Remark from {by}: {title}» is its base sentence
  // (the machine joins it when there is one); it has no use for the number in the line.
  remark_new: ["by", "title"],
  // Contracts §166.2: «{by} saw your remark: {title}» — signed, no number in the line.
  remark_seen: ["by", "title"],
  // Contracts §166.3: «{by} fixed “{title}”: {text}», or without the words when there are none.
  remark_fixed: ["by", "title"],
};
/** The device kinds of a pending device (contracts §26), each a word `device:<kind>`. */
const DEVICE_KINDS = ["phone", "browser", "station"] as const;
/**
 * Contracts §110.5: how a notice names a person of a kind (`actor:<kind>`, placeholder `{name}`):
 * a contractor of a link reads «Acme Electric (contractor link)», as on the timeline.
 */
const ACTOR_KINDS = ["contractor"] as const;
const BOT_TEXTS: Record<string, string[]> = {
  linked: ["name"],
  unknown_code: [],
  // Contracts §162.1: `/start <code>` written in a group, supergroup or channel.
  private_only: [],
  // Contracts §159.8: what the bot says to a chat that writes to it, each `telegram:<name>`.
  help: [],
  not_linked: [],
  shared_chat: [],
  no_access: [],
  slow_down: [],
  unsupported: [],
  which_machine: [],
  which_machine_none: [],
  no_such_machine: ["code"],
  need_details: ["asset"],
  default_title: [],
  request_created: ["number", "asset"],
  photo_not_attached: [],
  comment_added: ["number"],
  photo_added: ["number"],
  work_order_done: ["number"],
  not_assigned: ["number"],
  already_done: ["number"],
  done_hint: [],
  not_allowed: [],
  not_accepted: [],
  photo_too_big: ["max"],
  photo_wrong_type: [],
  photo_failed: [],
  record_gone: [],
  choice_expired: [],
};
/** The bot's answers to a chat that writes to it (contracts §159.8, §162.1): every `BOT_TEXTS` name but the two of §25. */
const BOT_LINES = Object.keys(BOT_TEXTS).filter((n) => n !== "linked" && n !== "unknown_code");
/** The email channel's fixed lines (contracts §42): the sign-off and the test message. */
const EMAIL_TEXTS: Record<string, string[]> = {
  signoff: [],
  test_subject: [],
  test_body: [],
  // Contracts §65.1: the password reset message.
  reset_subject: [],
  reset_body: ["name"],
  reset_ignore: [],
  // Contracts §107.3: the requester's «did it help?» message.
  survey_subject: [],
  survey_body: ["request", "title", "wo"],
  survey_note: [],
  // Contracts §121.11: the security messages of the second factor (`email:factor_<name>`).
  factor_on_subject: [],
  factor_on_body: ["name", "when", "ip"],
  factor_off_subject: [],
  factor_off_self_body: ["name", "when"],
  factor_off_admin_body: ["name", "when", "admin"],
  factor_locked_subject: [],
  factor_locked_body: ["name", "when", "ip"],
  factor_failed_subject: [],
  factor_failed_body: ["name", "when", "ip"],
  factor_codes_subject: [],
  factor_codes_body: ["name", "when"],
  factor_signed_out: [],
  factor_recovery_subject: [],
  factor_recovery_body: ["name", "when", "ip", "left"],
  factor_sign_in_subject: [],
  factor_sign_in_body: ["name", "when", "ip", "device"],
  factor_not_you: [],
  // Contracts §121.11 (SN1): a passkey was added; `{passkey}` is the name the person gave it.
  factor_passkey_subject: [],
  factor_passkey_body: ["name", "passkey", "when", "ip"],
  factor_passkey_not_you: [],
  // Contracts §73.1: the digest email's lines, one per count (`email:digest_<count>`).
  digest_open: ["n"],
  digest_overdue: ["n"],
  digest_due_today: ["n"],
  digest_done_yesterday: ["n"],
  digest_new_requests: ["n"],
  digest_parts_low: ["n"],
  digest_pm_generated: ["n"],
  digest_warranties_ending: ["n"],
  // Contracts §110.6: vendor documents expiring and tools overdue.
  digest_vendor_docs_expiring: ["n"],
  digest_tools_overdue: ["n"],
  // Contracts §169.3: the floor — remarks, quick fixes, the floor-only number.
  digest_remarks_new: ["n"],
  digest_remarks_seen: ["n"],
  digest_remarks_fixed: ["n"],
  digest_quick_fixes: ["n"],
  digest_quick_fix_minutes: ["n"],
  digest_floor_remarks: ["n"],
  // Contracts §170.5: the operators' checks since yesterday 7:00 and their No answers.
  digest_checks: ["n"],
  digest_checks_no: ["n"],
  // Contracts §171.5: the checks asked by moment and the ones not done in time, one line, two counts.
  digest_checks_asked: ["asked", "missed"],
  // Contracts §172.4: the washdowns recorded since yesterday 7:00.
  digest_washdowns: ["n"],
  digest_dashboard: [],
};
/** The second factor's security messages (contracts §121.11), each `email:factor_<name>`. */
const FACTOR_LINES = [
  "on_subject",
  "on_body",
  "off_subject",
  "off_self_body",
  "off_admin_body",
  "locked_subject",
  "locked_body",
  "failed_subject",
  "failed_body",
  "codes_subject",
  "codes_body",
  "signed_out",
  "recovery_subject",
  "recovery_body",
  "sign_in_subject",
  "sign_in_body",
  "not_you",
  "passkey_subject",
  "passkey_body",
  "passkey_not_you",
] as const;
/** The digest email's lines (contracts §73.1), each `email:digest_<name>`, in the email's order. */
const DIGEST_LINES = [
  "open",
  "overdue",
  "due_today",
  "done_yesterday",
  "new_requests",
  "parts_low",
  "pm_generated",
  "warranties_ending",
  "vendor_docs_expiring",
  "tools_overdue",
  "remarks_new",
  "remarks_seen",
  "remarks_fixed",
  "quick_fixes",
  "quick_fix_minutes",
  "floor_remarks",
  "checks",
  "checks_no",
  "checks_asked",
  "washdowns",
  "dashboard",
] as const;

/** Placeholders the PDF's texts may use (contracts §66). */
const PDF_ARGS = [
  "reason",
  "name",
  "time",
  "date",
  "min",
  "max",
  "item",
  "verdict",
  "n",
  "from",
  "to",
  "number",
  "page",
  "pages",
  "url",
  // Contracts §91.3: a scheduled report's measure («Average {label}») and its message.
  "label",
  "period",
  // Contracts §155: the Case PDF's hours, the plant's cost per hour and the repeat window in days.
  "hours",
  "rate",
  "days",
  // Contracts §181.1: the Case PDF's readiness line («4 of 6 saved, 1 unknown») and its parts.
  "counts",
  "total",
];

// ----- the .po file -----

export interface PoEntry {
  msgctxt: string | null;
  msgid: string;
  msgstr: string;
  /** Extracted comments (`#. …`), one per line. */
  comments: string[];
}

/** The content of one quoted PO string: `\"`, `\\`, `\n`, `\t`, `\r` unescaped. */
function unquote(line: string, where: string): string {
  const m = /^"(.*)"$/.exec(line.trim());
  if (!m) throw new Error(`${where}: expected a quoted string, got ${line}`);
  return (m[1] ?? "").replace(/\\(.)/g, (_, c: string) =>
    c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c,
  );
}

/**
 * The live entries of a .po file (obsolete `#~` ones are left out). A keyword's string may go on
 * over the next lines (`msgid ""` then `"…"` lines), as PO writers wrap long messages.
 */
export function parsePo(text: string, name = "messages.po"): PoEntry[] {
  const entries: PoEntry[] = [];
  const blocks = text.replace(/\r\n/g, "\n").split(/\n\s*\n/);
  for (const [index, block] of blocks.entries()) {
    const where = `${name}, entry ${index + 1}`;
    const comments: string[] = [];
    const fields: Record<string, string> = {};
    let current: string | null = null;
    for (const raw of block.split("\n")) {
      const line = raw.trim();
      if (line === "") continue;
      if (line.startsWith("#~")) {
        current = null;
        continue;
      }
      if (line.startsWith("#.")) {
        comments.push(line.slice(2).trim());
        continue;
      }
      if (line.startsWith("#")) continue;
      const keyword = /^(msgctxt|msgid_plural|msgid|msgstr(?:\[\d+\])?)\s+(".*")$/.exec(line);
      if (keyword) {
        current = keyword[1] ?? null;
        if (current !== null) fields[current] = unquote(keyword[2] ?? "", where);
        continue;
      }
      if (line.startsWith('"') && current !== null) {
        fields[current] = (fields[current] ?? "") + unquote(line, where);
        continue;
      }
      throw new Error(`${where}: cannot read line ${raw}`);
    }
    if (fields.msgid === undefined) continue;
    entries.push({
      msgctxt: fields.msgctxt ?? null,
      msgid: fields.msgid,
      msgstr: fields.msgstr ?? "",
      comments,
    });
  }
  return entries;
}

// ----- ICU messages -----

export type TemplatePart = string | { arg: string };
export type Template = TemplatePart[];

/** A lingui message with plain `{name}` placeholders as parts; anything richer is refused. */
export function parseMessage(message: string, where: string): Template {
  const parts: Template = [];
  let text = "";
  const flush = (): void => {
    if (text !== "") parts.push(text);
    text = "";
  };
  for (let i = 0; i < message.length; i++) {
    const c = message[i];
    if (c === "'") {
      const next = message[i + 1];
      if (next === "'") {
        text += "'";
        i++;
      } else if (next === "{" || next === "}") {
        // A quoted literal runs to the next lone apostrophe; `''` inside it is one apostrophe.
        let j = i + 1;
        while (j < message.length) {
          if (message[j] === "'") {
            if (message[j + 1] === "'") {
              text += "'";
              j += 2;
              continue;
            }
            break;
          }
          text += message[j];
          j++;
        }
        i = j;
      } else {
        text += "'";
      }
      continue;
    }
    if (c === "{") {
      const end = message.indexOf("}", i);
      const inner = end < 0 ? "" : message.slice(i + 1, end);
      const arg = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(inner)?.[1];
      if (end < 0 || inner.includes("{") || !arg) {
        throw new Error(`${where}: only plain {name} placeholders are supported in "${message}"`);
      }
      flush();
      parts.push({ arg });
      i = end;
      continue;
    }
    if (c === "}") throw new Error(`${where}: unbalanced "}" in "${message}"`);
    text += c;
  }
  flush();
  return parts;
}

export function argsOf(template: Template): string[] {
  const out: string[] = [];
  for (const part of template) {
    if (typeof part !== "string" && !out.includes(part.arg)) out.push(part.arg);
  }
  return out;
}

// ----- the table -----

/** Contracts §48: a kind's sentences for one value of one param, tried before its own. */
export interface Variant {
  param: string;
  value: string;
  templates: Template[];
}

export interface LocaleTexts {
  notifications: Record<string, Template[]>;
  /** Per kind with any, its variants (contracts §48). */
  variants: Record<string, Variant[]>;
  /** The device kinds in words (`phone`, `browser`, `station`; contracts §47). */
  device: Record<string, Template>;
  /** Contracts §110.5: a person of a kind by name (`contractor`). */
  actor: Record<string, Template>;
  /** Contracts §116.12: the webhook lines by name (an event kind, `test`, `open`), best first. */
  webhook: Record<string, Template[]>;
  linked: Template;
  unknown_code: Template;
  email_signoff: Template;
  email_test_subject: Template;
  email_test_body: Template;
  email_reset_subject: Template;
  email_reset_body: Template;
  email_reset_ignore: Template;
  email_survey_subject: Template;
  email_survey_body: Template;
  email_survey_note: Template;
  /** Contracts §73.1: the digest email's lines by count (and `dashboard`). */
  digest: Record<string, Template>;
  /** Contracts §121.11: the second factor's security messages by name. */
  factor: Record<string, Template>;
  /** Contracts §159.8: the bot's answers to a chat that writes to it, by name. */
  bot: Record<string, Template>;
  /** Contracts §66: the PDF's words by name. */
  pdf: Record<string, Template>;
}
export type NotifyTable = Record<Locale, LocaleTexts>;

interface Tagged {
  msgid: string;
  msgctxt: string | null;
  group: "notification" | "telegram" | "email" | "device" | "actor" | "pdf" | "webhook";
  name: string;
  /** Contracts §48: `[<param>=<value>]` after a kind marks a variant (null: the kind's own). */
  when: { param: string; value: string } | null;
}

/**
 * The English entries that carry a `notification:<kind>`, `notification:<kind>[<param>=<value>]`,
 * `telegram:<name>`, `email:<name>`, `device:<kind>`, `actor:<kind>`, `pdf:<name>` or
 * `webhook:<name>` comment.
 */
function tagged(entries: readonly PoEntry[]): Tagged[] {
  const out: Tagged[] = [];
  for (const e of entries) {
    for (const comment of e.comments) {
      const m =
        /^(notification|telegram|email|device|actor|pdf|webhook):([a-z_]+(?:\.[a-z_]+)?)(?:\[([a-z_]+)=([a-z_]+)\])?$/.exec(
          comment,
        );
      if (m) {
        const group = m[1] as Tagged["group"];
        const when = m[3] && m[4] ? { param: m[3], value: m[4] } : null;
        if (when && group !== "notification") {
          throw new Error(`${comment}: only a notification kind has variants`);
        }
        out.push({ msgid: e.msgid, msgctxt: e.msgctxt, group, name: m[2] ?? "", when });
      }
    }
  }
  return out;
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x) => b.includes(x));

/** Builds the table from the parsed catalogs, checking everything the server relies on. */
export function buildTable(catalogs: Record<Locale, readonly PoEntry[]>): NotifyTable {
  const tags = tagged(catalogs.en);
  const kinds = [...new Set(tags.filter((t) => t.group === "notification").map((t) => t.name))];
  if (kinds.length === 0) throw new Error("no notification:<kind> comments in the en catalog");
  for (const t of tags) {
    if (t.group === "telegram" && !(t.name in BOT_TEXTS)) {
      throw new Error(`unknown bot text telegram:${t.name}`);
    }
    if (t.group === "email" && !(t.name in EMAIL_TEXTS)) {
      throw new Error(`unknown email text email:${t.name}`);
    }
    if (t.group === "device" && !(DEVICE_KINDS as readonly string[]).includes(t.name)) {
      throw new Error(`unknown device kind device:${t.name}`);
    }
    if (t.group === "actor" && !(ACTOR_KINDS as readonly string[]).includes(t.name)) {
      throw new Error(`unknown actor kind actor:${t.name}`);
    }
  }
  const text = (locale: Locale, t: Tagged): Template => {
    const entry = catalogs[locale].find((e) => e.msgid === t.msgid && e.msgctxt === t.msgctxt);
    // The source catalog may leave msgstr empty: the English message is the msgid itself.
    const message = locale === "en" ? entry?.msgstr || t.msgid : entry?.msgstr;
    const where = `${locale} ${t.group}:${t.name}`;
    if (!message) throw new Error(`${where}: no translation for "${t.msgid}"`);
    return parseMessage(message, where);
  };
  /** The placeholders of the source message (the msgid), which every language must use. */
  const sourceArgs = (t: Tagged): string[] =>
    argsOf(parseMessage(t.msgid, `${t.group}:${t.name} (msgid)`));
  const check = (t: Tagged, allowed: readonly string[]): void => {
    const source = sourceArgs(t);
    const where = `${t.group}:${t.name} "${t.msgid}"`;
    const extra = source.filter((a) => !allowed.includes(a));
    if (extra.length > 0) throw new Error(`${where}: unknown placeholder {${extra.join("}, {")}}`);
    for (const locale of LOCALES) {
      if (!sameSet(argsOf(text(locale, t)), source)) {
        throw new Error(`${where}: the ${locale} text uses other placeholders than the source`);
      }
    }
  };

  const byKind = new Map<string, Tagged[]>();
  const variantsByKind = new Map<string, Array<{ param: string; value: string; list: Tagged[] }>>();
  const mostPlaceholdersFirst = (list: Tagged[]): Tagged[] =>
    list.sort(
      (a, b) =>
        sourceArgs(b).length - sourceArgs(a).length ||
        (a.msgid < b.msgid ? -1 : a.msgid > b.msgid ? 1 : 0),
    );
  for (const kind of kinds.sort()) {
    const all = tags.filter((t) => t.group === "notification" && t.name === kind);
    for (const t of all) check(t, NOTIFICATION_ARGS);
    const list = mostPlaceholdersFirst(all.filter((t) => t.when === null));
    const anchors = KIND_ANCHORS[kind] ?? ALWAYS_THERE;
    if (!list.some((t) => sourceArgs(t).every((a) => anchors.includes(a)))) {
      throw new Error(
        `notification:${kind} has no sentence with only {${anchors.join("} and {")}}`,
      );
    }
    byKind.set(kind, list);
    // Contracts §48: the variants, one group per `param=value`, each ordered like the kind's own.
    const groups = new Map<string, { param: string; value: string; list: Tagged[] }>();
    for (const t of all) {
      if (!t.when) continue;
      const key = `${t.when.param}=${t.when.value}`;
      const group = groups.get(key) ?? { param: t.when.param, value: t.when.value, list: [] };
      group.list.push(t);
      groups.set(key, group);
    }
    const variants = [...groups.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, group]) => ({ ...group, list: mostPlaceholdersFirst(group.list) }));
    if (variants.length > 0) variantsByKind.set(kind, variants);
  }
  const fixed = (group: "telegram" | "email" | "device" | "actor", name: string): Tagged => {
    const found = tags.filter((t) => t.group === group && t.name === name);
    if (found.length !== 1) {
      throw new Error(`expected one ${group}:${name}, found ${found.length}`);
    }
    const [t] = found as [Tagged];
    check(
      t,
      group === "device"
        ? []
        : group === "actor"
          ? ["name"]
          : ((group === "telegram" ? BOT_TEXTS : EMAIL_TEXTS)[name] ?? []),
    );
    return t;
  };
  const linked = fixed("telegram", "linked");
  const unknownCode = fixed("telegram", "unknown_code");
  const emailSignoff = fixed("email", "signoff");
  const emailTestSubject = fixed("email", "test_subject");
  const emailTestBody = fixed("email", "test_body");
  const emailResetSubject = fixed("email", "reset_subject");
  const emailResetBody = fixed("email", "reset_body");
  const emailResetIgnore = fixed("email", "reset_ignore");
  const emailSurveySubject = fixed("email", "survey_subject");
  const emailSurveyBody = fixed("email", "survey_body");
  const emailSurveyNote = fixed("email", "survey_note");
  const deviceWords = DEVICE_KINDS.map((kind) => [kind, fixed("device", kind)] as const);
  const actorNames = ACTOR_KINDS.map((kind) => [kind, fixed("actor", kind)] as const);
  const digestLines = DIGEST_LINES.map((name) => [name, fixed("email", `digest_${name}`)] as const);
  const factorLines = FACTOR_LINES.map((name) => [name, fixed("email", `factor_${name}`)] as const);
  const botLines = BOT_LINES.map((name) => [name, fixed("telegram", name)] as const);
  // Contracts §66: every `pdf:<name>` once, in name order.
  const pdfTags = tags.filter((t) => t.group === "pdf");
  const pdfNames = [...new Set(pdfTags.map((t) => t.name))].sort();
  const pdfWords = pdfNames.map((name) => {
    const found = pdfTags.filter((t) => t.name === name);
    if (found.length !== 1) throw new Error(`expected one pdf:${name}, found ${found.length}`);
    const [t] = found as [Tagged];
    check(t, PDF_ARGS);
    return [name, t] as const;
  });

  // Contracts §116.12: the webhook lines by name — every event kind, `test` and `open` — each with at
  // least one sentence that counts on its anchors only.
  const webhookTags = tags.filter((t) => t.group === "webhook");
  for (const t of webhookTags) {
    if (!WEBHOOK_NAMES.includes(t.name)) throw new Error(`unknown webhook line webhook:${t.name}`);
  }
  const webhookLines = WEBHOOK_NAMES.map((name) => {
    const list = mostPlaceholdersFirst(webhookTags.filter((t) => t.name === name));
    if (list.length === 0) throw new Error(`no webhook:${name} sentence in the en catalog`);
    for (const t of list) check(t, WEBHOOK_ARGS);
    const anchors = WEBHOOK_ANCHORS[name] ?? [];
    if (!list.some((t) => sourceArgs(t).every((a) => anchors.includes(a)))) {
      throw new Error(
        `webhook:${name} has no sentence with only ${anchors.length ? `{${anchors.join("} and {")}}` : "no placeholders"}`,
      );
    }
    return [name, list] as const;
  });

  const table = {} as NotifyTable;
  for (const locale of LOCALES) {
    const notifications: Record<string, Template[]> = {};
    for (const [kind, list] of byKind) notifications[kind] = list.map((t) => text(locale, t));
    const variants: Record<string, Variant[]> = {};
    for (const [kind, groups] of variantsByKind) {
      variants[kind] = groups.map((g) => ({
        param: g.param,
        value: g.value,
        templates: g.list.map((t) => text(locale, t)),
      }));
    }
    const device: Record<string, Template> = {};
    for (const [kind, t] of deviceWords) device[kind] = text(locale, t);
    const actor: Record<string, Template> = {};
    for (const [kind, t] of actorNames) actor[kind] = text(locale, t);
    const webhook: Record<string, Template[]> = {};
    for (const [name, list] of webhookLines) webhook[name] = list.map((t) => text(locale, t));
    const pdf: Record<string, Template> = {};
    for (const [name, t] of pdfWords) pdf[name] = text(locale, t);
    const digest: Record<string, Template> = {};
    for (const [name, t] of digestLines) digest[name] = text(locale, t);
    const factor: Record<string, Template> = {};
    for (const [name, t] of factorLines) factor[name] = text(locale, t);
    const bot: Record<string, Template> = {};
    for (const [name, t] of botLines) bot[name] = text(locale, t);
    table[locale] = {
      notifications,
      variants,
      device,
      actor,
      webhook,
      linked: text(locale, linked),
      unknown_code: text(locale, unknownCode),
      email_signoff: text(locale, emailSignoff),
      email_test_subject: text(locale, emailTestSubject),
      email_test_body: text(locale, emailTestBody),
      email_reset_subject: text(locale, emailResetSubject),
      email_reset_body: text(locale, emailResetBody),
      email_reset_ignore: text(locale, emailResetIgnore),
      email_survey_subject: text(locale, emailSurveySubject),
      email_survey_body: text(locale, emailSurveyBody),
      email_survey_note: text(locale, emailSurveyNote),
      digest,
      factor,
      bot,
      pdf,
    };
  }
  return table;
}

// ----- the generated file -----

const part = (p: TemplatePart): string =>
  typeof p === "string" ? JSON.stringify(p) : `{ arg: ${JSON.stringify(p.arg)} }`;
const template = (t: Template): string => `[${t.map(part).join(", ")}]`;

export function renderTable(table: NotifyTable): string {
  const pdfNames = Object.keys(table.en.pdf);
  const pdfType =
    pdfNames.length === 0 ? "never" : pdfNames.map((n) => JSON.stringify(n)).join(" | ");
  const locales = LOCALES.map((locale) => {
    const texts = table[locale];
    const kinds = Object.entries(texts.notifications).map(
      ([kind, list]) =>
        `      ${kind}: [\n${list.map((t) => `        ${template(t)},`).join("\n")}\n      ],`,
    );
    const variants = Object.entries(texts.variants).map(([kind, list]) => {
      const groups = list.map((v) =>
        [
          "        {",
          `          param: ${JSON.stringify(v.param)},`,
          `          value: ${JSON.stringify(v.value)},`,
          "          templates: [",
          ...v.templates.map((t) => `            ${template(t)},`),
          "          ],",
          "        },",
        ].join("\n"),
      );
      return `      ${kind}: [\n${groups.join("\n")}\n      ],`;
    });
    const device = Object.entries(texts.device).map(
      ([kind, t]) => `      ${kind}: ${template(t)},`,
    );
    const actor = Object.entries(texts.actor).map(([kind, t]) => `      ${kind}: ${template(t)},`);
    const webhook = Object.entries(texts.webhook).map(
      ([name, list]) =>
        `      ${JSON.stringify(name)}: [\n${list.map((t) => `        ${template(t)},`).join("\n")}\n      ],`,
    );
    const pdf = Object.entries(texts.pdf).map(([name, t]) => `      ${name}: ${template(t)},`);
    const digest = Object.entries(texts.digest).map(
      ([name, t]) => `      ${name}: ${template(t)},`,
    );
    const factor = Object.entries(texts.factor).map(
      ([name, t]) => `      ${name}: ${template(t)},`,
    );
    const bot = Object.entries(texts.bot).map(([name, t]) => `      ${name}: ${template(t)},`);
    return [
      `  ${locale}: {`,
      "    notifications: {",
      ...kinds,
      "    },",
      "    variants: {",
      ...variants,
      "    },",
      "    device: {",
      ...device,
      "    },",
      "    actor: {",
      ...actor,
      "    },",
      "    webhook: {",
      ...webhook,
      "    },",
      `    linked: ${template(texts.linked)},`,
      `    unknown_code: ${template(texts.unknown_code)},`,
      `    email_signoff: ${template(texts.email_signoff)},`,
      `    email_test_subject: ${template(texts.email_test_subject)},`,
      `    email_test_body: ${template(texts.email_test_body)},`,
      `    email_reset_subject: ${template(texts.email_reset_subject)},`,
      `    email_reset_body: ${template(texts.email_reset_body)},`,
      `    email_reset_ignore: ${template(texts.email_reset_ignore)},`,
      `    email_survey_subject: ${template(texts.email_survey_subject)},`,
      `    email_survey_body: ${template(texts.email_survey_body)},`,
      `    email_survey_note: ${template(texts.email_survey_note)},`,
      "    digest: {",
      ...digest,
      "    },",
      "    factor: {",
      ...factor,
      "    },",
      "    bot: {",
      ...bot,
      "    },",
      "    pdf: {",
      ...pdf,
      "    },",
      "  },",
    ].join("\n");
  });
  return `// Generated by tools/notify-texts.ts from apps/web/src/locales/{en,es}/messages.po (the
// entries commented notification:<kind>, telegram:<name>, email:<name>, device:<kind>,
// actor:<kind>, webhook:<name> and pdf:<name>). Do not edit by hand; after \`i18n:extract\` and the translations run:
// bun run --cwd apps/web i18n:notify-texts

/** Literal text, or a placeholder filled from the notification's params. */
export type TemplatePart = string | { readonly arg: string };
export type Template = readonly TemplatePart[];

/** Contracts §48: a kind's sentences for one value of one param, tried before its own. */
export interface Variant {
  readonly param: string;
  readonly value: string;
  readonly templates: readonly Template[];
}

export interface NotifyTexts {
  /** Per kind, the sentences with the most placeholders first. */
  readonly notifications: Readonly<Record<string, readonly Template[]>>;
  /** Per kind with any, its variants (contracts §48). */
  readonly variants: Readonly<Record<string, readonly Variant[]>>;
  /** The device kinds of a pending device in words (contracts §47). */
  readonly device: Readonly<Record<string, Template>>;
  /** A person of a kind by name: a contractor of a link (contracts §110.5). */
  readonly actor: Readonly<Record<string, Template>>;
  /** The webhook lines by name — an event kind, \`test\`, \`open\` — the best sentence first (contracts §116.12). */
  readonly webhook: Readonly<Record<string, readonly Template[]>>;
  /** The Telegram bot's own answers (contracts §25). */
  readonly linked: Template;
  readonly unknown_code: Template;
  /** The email channel's fixed lines (contracts §42). */
  readonly email_signoff: Template;
  readonly email_test_subject: Template;
  readonly email_test_body: Template;
  /** The password reset message (contracts §65.1). */
  readonly email_reset_subject: Template;
  readonly email_reset_body: Template;
  readonly email_reset_ignore: Template;
  /** The requester's «did it help?» message (contracts §107.3). */
  readonly email_survey_subject: Template;
  readonly email_survey_body: Template;
  readonly email_survey_note: Template;
  /** The digest email's lines by count, and the dashboard line (contracts §73.1). */
  readonly digest: Readonly<Record<DigestLine, Template>>;
  /** The second factor's security messages by name (contracts §121.11). */
  readonly factor: Readonly<Record<FactorLine, Template>>;
  /** The bot's answers to a chat that writes to it, by name (contracts §159.8). */
  readonly bot: Readonly<Record<BotLine, Template>>;
  /** The words of the work order PDF and the poster (contracts §66). */
  readonly pdf: Readonly<Record<PdfText, Template>>;
}

/** The names of the PDF's words (contracts §66). */
export type PdfText = ${pdfType};

/** The digest email's lines (contracts §73.1). */
export type DigestLine = ${DIGEST_LINES.map((n) => JSON.stringify(n)).join(" | ")};

/** The names of the bot's answers to a chat that writes to it (contracts §159.8). */
export type BotLine = ${BOT_LINES.map((n) => JSON.stringify(n)).join(" | ")};

/** The names of the second factor's security messages (contracts §121.11). */
export type FactorLine = ${FACTOR_LINES.map((n) => JSON.stringify(n)).join(" | ")};

export const NOTIFY_TEXTS: Readonly<Record<${LOCALES.map((l) => JSON.stringify(l)).join(" | ")}, NotifyTexts>> = {
${locales.join("\n")}
};
`;
}

/**
 * Contracts §92: the placeholders a mail template of each kind may use — every placeholder of the
 * kind's sentences and variants (they include its anchors), in `NOTIFICATION_ARGS` order. The
 * kinds are the ones the catalogs carry sentences for, so a new kind brings its own list.
 */
export function placeholdersOf(table: NotifyTable): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const texts = table.en;
  for (const kind of Object.keys(texts.notifications).sort()) {
    const used = new Set<string>();
    for (const t of texts.notifications[kind] ?? []) for (const a of argsOf(t)) used.add(a);
    for (const v of texts.variants[kind] ?? []) {
      for (const t of v.templates) for (const a of argsOf(t)) used.add(a);
    }
    out[kind] = NOTIFICATION_ARGS.filter((a) => used.has(a));
  }
  return out;
}

export function renderPlaceholders(table: NotifyTable): string {
  const rows = Object.entries(placeholdersOf(table)).map(
    ([kind, args]) => `  ${kind}: [${args.map((a) => JSON.stringify(a)).join(", ")}],`,
  );
  return `// Generated by tools/notify-texts.ts from apps/web/src/locales/en/messages.po (the placeholders
// of each notification:<kind> sentence). Do not edit by hand; after \`i18n:extract\` and the
// translations run: bun run --cwd apps/web i18n:notify-texts

/** Contracts §92: per notification kind, the placeholders its mail template may use. */
export const MAIL_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
${rows.join("\n")}
};
`;
}

function tableFromDisk(): NotifyTable {
  const catalogs = {} as Record<Locale, PoEntry[]>;
  for (const locale of LOCALES) {
    catalogs[locale] = parsePo(readFileSync(CATALOG(locale), "utf8"), `${locale}/messages.po`);
  }
  return buildTable(catalogs);
}

/** The generated file's content from the catalogs on disk. */
export function generate(): string {
  return renderTable(tableFromDisk());
}

/** Contracts §92: the placeholders file's content from the catalogs on disk. */
export function generatePlaceholders(): string {
  return renderPlaceholders(tableFromDisk());
}

if (import.meta.main) {
  const outputs: Array<[string, string]> = [
    [GEN_FILE, generate()],
    [PLACEHOLDERS_FILE, generatePlaceholders()],
  ];
  const check = process.argv.includes("--check");
  let stale = false;
  for (const [file, output] of outputs) {
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (current === output) continue;
    if (check) {
      console.error(`${file} is stale; run: bun run --cwd apps/web i18n:notify-texts`);
      stale = true;
    } else {
      writeFileSync(file, output);
      console.log(`wrote ${file}`);
    }
  }
  if (stale) process.exit(1);
  console.log(check ? "notify texts are up to date" : "notify texts done");
}
