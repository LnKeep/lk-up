// The texts of notifications the server sends outside the app (contracts §25, §32, §42): one line
// in the person's language with the number, the title and a link to the record. Telegram sends
// the line with the link; email uses it as the subject and writes the link into a plain-text
// body. The app renders the same sentences through lingui (`apps/web/src/lib/notifications.tsx`);
// the server has no lingui runtime, so it renders them from `notify-texts.gen.ts`, which
// `tools/notify-texts.ts` generates from the web's catalogs (`bun run --cwd apps/web
// i18n:notify-texts`). `notify-texts.test.ts` fails when the generated file is stale and keeps
// both languages complete. `telegram-texts.ts` re-exports everything under its old names.

import {
  type MailTemplateText,
  type NotificationKind,
  type NotificationParams,
  parseMailTemplate,
  renderMailTemplate,
} from "@lkup/schema";
import {
  type BotLine,
  type DigestLine,
  NOTIFY_TEXTS,
  type PdfText,
  type Template,
  type Variant,
} from "./notify-texts.gen.ts";

export const NOTIFY_LOCALES = ["en", "es"] as const;
export type NotifyLocale = (typeof NOTIFY_LOCALES)[number];

/** `es`, `es-MX`, `ES` → `es`; anything else (or nothing) → `en`. */
export function notifyLocale(tag: string | null | undefined): NotifyLocale {
  return typeof tag === "string" && /^es\b/i.test(tag.trim()) ? "es" : "en";
}

interface Parts {
  /** Null only where a kind's sentence must not show a placeholder (a warranty without a code). */
  number: string | null;
  title: string;
  by: string | null;
  reason: string | null;
  /** The PM work order an out-of-limits corrective came from (contracts §38). */
  pm_number: string | null;
  /** The stock alerts (contracts §36): the stock after, the part's minimum, the work order. */
  stock: string | null;
  minimum: string | null;
  wo_number: string | null;
  /** A failed checklist item (contracts §48): the item's label and the asset's name. */
  item: string | null;
  asset: string | null;
  /** A pending device (contracts §47): what the person typed, the device kind in words, its address. */
  name: string | null;
  device: string | null;
  ip: string | null;
  /** A mention (contracts §47): the comment's first characters. */
  excerpt: string | null;
  /** A quick fix on a remark (contracts §166.3): what the mechanic wrote or said, cut at 200. */
  text: string | null;
  /** A team assignment (contracts §69.3): the team's name. */
  team: string | null;
  /** The daily digest (contracts §73.1): the site's name and its first three counts. */
  site: string | null;
  open: string | null;
  overdue: string | null;
  due_today: string | null;
  /** Contracts §72.1: how many to order to reach the part's maximum (a `stock_low`). */
  reorder: string | null;
  /** Contracts §78.4: what a manager decided (`approved` / `rejected`): the variant's key. */
  decision: string | null;
  /** Contracts §87.2: a certification reminder's skill. */
  skill: string | null;
  /** Contracts §84.3, §87.2: the last day of an asset's warranty or of a certification (`YYYY-MM-DD`). */
  until: string | null;
  /** Contracts §101.7: a vendor document reminder's vendor and document title. */
  vendor: string | null;
  document: string | null;
  /** Contracts §119.22: the name of the rule a notice comes from, and which of its lines (a variant key). */
  rule: string | null;
  line: string | null;
  /** How long the record has waited, in minutes (a wait rule's notice). */
  minutes: string | null;
  /** The work order's status at execution in words (`pdf:status_*`); the raw value when no word exists. */
  to: string | null;
  /** The rule's own note, filled on the server (contracts §119.6). */
  note: string | null;
}

type Line = (p: Parts) => string;

/** The template with its placeholders filled; a missing value renders as nothing. */
export function renderTemplate(template: Template, values: Record<string, string | null>): string {
  return template
    .map((part) => (typeof part === "string" ? part : (values[part.arg] ?? "")))
    .join("");
}

/**
 * One kind's line: the first of its sentences whose placeholders all have values (`{by}`,
 * `{reason}`, `{pm_number}`, `{stock}`, `{minimum}`, `{wo_number}`, `{item}`, `{asset}`,
 * `{device}`, `{ip}`, `{excerpt}`, `{text}`, `{team}`, `{reorder}` and `{until}` are optional; the generator guarantees a sentence with only
 * `{number}` and `{title}` — or, for a pending device, only `{name}`). A variant (contracts §48:
 * `[reason=failed]`) goes first when the params carry exactly its value and one of its
 * sentences fits.
 */
function line(templates: readonly Template[], variants: readonly Variant[] = []): Line {
  const fitting = (list: readonly Template[], values: Record<string, string | null>) =>
    list.find((t) => t.every((part) => typeof part === "string" || values[part.arg] != null));
  return (p) => {
    const values: Record<string, string | null> = { ...p };
    for (const v of variants) {
      if (values[v.param] !== v.value) continue;
      const fits = fitting(v.templates, values);
      if (fits) return renderTemplate(fits, values);
    }
    const fits = fitting(templates, values);
    return renderTemplate(fits ?? templates[templates.length - 1] ?? [], values);
  };
}

function linesOf(locale: NotifyLocale): Record<NotificationKind, Line> {
  const out = {} as Record<NotificationKind, Line>;
  const texts = NOTIFY_TEXTS[locale];
  for (const [kind, templates] of Object.entries(texts.notifications)) {
    out[kind as NotificationKind] = line(templates, texts.variants[kind] ?? []);
  }
  return out;
}

const LINES: Record<NotifyLocale, Record<NotificationKind, Line>> = {
  en: linesOf("en"),
  es: linesOf("es"),
};

function text(params: NotificationParams | null | undefined, key: string): string | null {
  const v = params?.[key];
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  if (typeof v === "number") return String(v);
  return null;
}

/** The device kind of a pending device in words (`phone`, `browser`, `station`); null for another. */
export function deviceWord(locale: NotifyLocale, kind: string | null): string | null {
  const template = kind === null ? undefined : NOTIFY_TEXTS[locale].device[kind];
  return template ? renderTemplate(template, {}) : null;
}

/**
 * Contracts §110.5: the name of the person an op is about; a contractor's (`by_kind:
 * "contractor"`) reads «Acme Electric (contractor link)» in `locale`, as on the timeline.
 */
function byOf(locale: NotifyLocale, params: NotificationParams | null | undefined): string | null {
  const name = text(params, "by");
  if (name === null || params?.by_kind !== "contractor") return name;
  const template = NOTIFY_TEXTS[locale].actor.contractor;
  return template ? renderTemplate(template, { name }) : name;
}

/** A work order's status in words (`pdf:status_*`, as the PDF and the webhooks say it); the raw value for another. */
function statusWordOf(locale: NotifyLocale, status: string | null): string | null {
  if (status === null) return null;
  const word = `status_${status}`;
  return word in NOTIFY_TEXTS[locale].pdf ? pdfWord(locale, word as PdfText) : status;
}

/**
 * The values of a notification's placeholders in `locale` (the device kind in words; `number` is
 * «—» when missing), the same the line renders from — and a mail template (contracts §92).
 */
function partsOf(
  locale: NotifyLocale,
  kind: NotificationKind,
  params: NotificationParams | null | undefined,
): Parts {
  const parts: Parts = {
    number: text(params, "number") ?? "—",
    title: text(params, "title") ?? "",
    by: byOf(locale, params),
    reason: text(params, "reason"),
    pm_number: text(params, "pm_number"),
    stock: text(params, "stock"),
    minimum: text(params, "minimum"),
    wo_number: text(params, "wo_number"),
    item: text(params, "item"),
    asset: text(params, "asset"),
    name: text(params, "name"),
    device: deviceWord(locale, text(params, "kind")),
    ip: text(params, "ip"),
    excerpt: text(params, "excerpt"),
    text: text(params, "text"),
    team: text(params, "team"),
    site: text(params, "site"),
    open: text(params, "open"),
    overdue: text(params, "overdue"),
    due_today: text(params, "due_today"),
    reorder: text(params, "reorder"),
    decision: text(params, "decision"),
    skill: text(params, "skill"),
    until: text(params, "until"),
    vendor: text(params, "vendor"),
    document: text(params, "document"),
    // Contracts §119.22: the rule a notice comes from, which of its lines, the minutes waited, the
    // status now in words, and the rule's note.
    rule: text(params, "rule"),
    line: text(params, "line"),
    minutes: text(params, "minutes"),
    to: statusWordOf(locale, text(params, "to")),
    note: text(params, "note"),
  };
  // Contracts §84.3: an asset without a code is named by its name alone, never «—».
  if (kind === "warranty_ending" && text(params, "number") === null) parts.number = null;
  // Contracts §110.4: a tool without a code is named by its name alone, never «—».
  if (kind === "tool_overdue" && text(params, "number") === null) parts.number = null;
  return parts;
}

/** The one-line text of a notification in `locale`, without the link. */
export function notificationLine(
  locale: NotifyLocale,
  kind: NotificationKind,
  params: NotificationParams | null | undefined,
): string {
  const parts = partsOf(locale, kind, params);
  // A kind the generated table lacks (a catalog without it) still says something useful.
  return LINES[locale][kind]?.(parts) ?? `${parts.number ?? "—"}: ${parts.title}`;
}

/**
 * The path of the record in the web app: a request, a part (contracts §36's stock alerts), an
 * asset or a location (a mention, contracts §47), Settings → Devices for a pending device, the
 * dashboard for a site's daily digest (contracts §73.1), a person's certificates for a
 * certification reminder (contracts §87.2), the vendor of a vendor document reminder (§101.7), a
 * purchase order (§110), a paused webhook's or rule's page in Settings (§116.11, §119.14), else a work order.
 */
export function recordPath(entity: string, entityId: string): string {
  switch (entity) {
    case "request":
      return `/requests/${entityId}`;
    case "part":
      return `/parts/${entityId}`;
    case "asset":
      return `/assets/${entityId}`;
    case "location":
      return `/locations/${entityId}`;
    case "pair_request":
      return "/settings/devices";
    case "site":
      return "/";
    case "person":
      return `/certificates/${entityId}`;
    // Contracts §101.7 (fixed by §110.9): a vendor document reminder opens the vendor.
    case "vendor":
      return `/settings/vendors/${entityId}`;
    // Contracts §110.2–110.3: a PO waiting for approval or drafted by the server.
    case "purchase_order":
      return `/purchase-orders/${entityId}`;
    // Contracts §116.11: a webhook that paused itself opens its page in Settings → Webhooks.
    case "webhook":
      return `/settings/webhooks/${entityId}`;
    // Contracts §119.14: a rule that switched itself off opens its page in Settings → Automations.
    case "automation":
      return `/settings/automations/${entityId}`;
    default:
      return `/work-orders/${entityId}`;
  }
}

/** A notification as the texts need it. */
export interface TextableNotification {
  kind: NotificationKind;
  entity: string;
  entity_id: string;
  params: NotificationParams | null;
}

/** `https://host:port/work-orders/<id>`, or null without an address for links (contracts §32). */
export function recordUrl(n: TextableNotification, linkUrl: string | null): string | null {
  if (!linkUrl) return null;
  return `${linkUrl.replace(/\/+$/, "")}${recordPath(n.entity, n.entity_id)}`;
}

/**
 * The Telegram message: the line, then the record's address on the server (`linkUrl`, contracts
 * §32) when one is known.
 */
export function telegramMessage(
  locale: NotifyLocale,
  n: TextableNotification,
  linkUrl: string | null,
): string {
  const url = recordUrl(n, linkUrl);
  const text = notificationLine(locale, n.kind, n.params);
  return url ? `${text} ${url}` : text;
}

export interface EmailMessage {
  subject: string;
  /** Plain text: the line, the link on its own line, the sign-off. */
  text: string;
}

/** The counts of a daily digest in the order its email lists them (contracts §73.1). */
export const DIGEST_EMAIL_COUNTS = [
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
] as const satisfies readonly DigestLine[];

/**
 * A mail template's text (contracts §92) with the notification's values, or null when the
 * template renders blank (every placeholder in it empty) — then the default stays.
 */
function templated(
  template: string | undefined,
  locale: NotifyLocale,
  n: TextableNotification,
): string | null {
  if (template === undefined) return null;
  const parts = parseMailTemplate(template);
  if (!parts) return null;
  const values: Record<string, string | null> = { ...partsOf(locale, n.kind, n.params) };
  const out = renderMailTemplate(parts, values);
  return out.trim() === "" ? null : out;
}

/**
 * The email of a notification (contracts §42): the subject is the same line Telegram sends, the
 * body repeats it with the record's address on a line of its own and a one-line sign-off. A daily
 * digest (contracts §73.1) lists its counts under the line, one per line, then «Open the
 * dashboard:» and the dashboard's address. Contracts §92: the administrator's template for the
 * kind and language may replace the subject (one line: a line break becomes a space) and put an intro
 * paragraph above the body; the body's facts and the link stay as generated. Without a template
 * (or one that renders blank) the message is exactly the default, byte for byte.
 */
export function emailMessage(
  locale: NotifyLocale,
  n: TextableNotification,
  linkUrl: string | null,
  template: MailTemplateText | null = null,
): EmailMessage {
  const line = notificationLine(locale, n.kind, n.params);
  const customSubject = templated(template?.subject, locale, n)
    ?.replace(/[\r\n]+/g, " ")
    .trim();
  const subject = customSubject || line;
  const intro = templated(template?.intro, locale, n)?.replace(/\r\n?/g, "\n").trim();
  const url = recordUrl(n, linkUrl);
  const lines = intro ? [intro, "", line] : [line];
  if (n.kind === "daily_digest") {
    const digest = NOTIFY_TEXTS[locale].digest;
    lines.push("");
    for (const count of DIGEST_EMAIL_COUNTS) {
      if (count === "checks_asked") {
        // Contracts §171.5: one line with two counts, said only when a check was asked.
        const asked = text(n.params, "checks_asked") ?? "0";
        if (asked !== "0") {
          const missed = text(n.params, "checks_missed") ?? "0";
          lines.push(renderTemplate(digest.checks_asked, { asked, missed }));
        }
        continue;
      }
      // Contracts §172.4: the washdowns line is said only when there was a washdown.
      if (count === "washdowns" && (text(n.params, "washdowns") ?? "0") === "0") continue;
      lines.push(renderTemplate(digest[count], { n: text(n.params, count) ?? "0" }));
    }
    if (url) lines.push("", renderTemplate(digest.dashboard, {}), url);
  } else if (url) lines.push("", url);
  lines.push("", renderTemplate(NOTIFY_TEXTS[locale].email_signoff, {}));
  return { subject, text: `${lines.join("\n")}\n` };
}

/** The subject and body of the administrator's test message (contracts §42). */
export function emailTestMessage(locale: NotifyLocale, linkUrl: string | null): EmailMessage {
  const texts = NOTIFY_TEXTS[locale];
  const subject = renderTemplate(texts.email_test_subject, {});
  const lines = [renderTemplate(texts.email_test_body, {})];
  if (linkUrl) lines.push("", linkUrl.replace(/\/+$/, ""));
  lines.push("", renderTemplate(texts.email_signoff, {}));
  return { subject, text: `${lines.join("\n")}\n` };
}

/**
 * The password reset message (contracts §65.1): the subject, a line naming the person, the link on
 * its own line, then what to do when it was not them. No notification sign-off: this is not one.
 */
export function passwordResetMessage(
  locale: NotifyLocale,
  name: string,
  url: string,
): EmailMessage {
  const texts = NOTIFY_TEXTS[locale];
  const subject = renderTemplate(texts.email_reset_subject, {});
  const lines = [
    renderTemplate(texts.email_reset_body, { name }),
    "",
    url,
    "",
    renderTemplate(texts.email_reset_ignore, {}),
  ];
  return { subject, text: `${lines.join("\n")}\n` };
}

/** Contracts §121.11: the events the second factor mails to the person. */
export type SecondFactorEvent =
  | {
      event: "factor_on";
      when: number;
      ip: string | null;
      /** The lost-phone path: the person's other sessions were ended (contracts §121.5). */
      signedOut?: boolean;
    }
  | { event: "factor_off"; when: number; by: "self" }
  | { event: "factor_off"; when: number; by: "admin"; admin: string }
  | { event: "factor_locked"; when: number; ip: string | null }
  | { event: "factor_failed"; when: number; ip: string | null }
  | { event: "recovery_codes_made"; when: number }
  | { event: "recovery_used"; when: number; ip: string | null; left: number }
  | { event: "new_sign_in"; when: number; ip: string | null; device: string }
  /** A passkey was added (contracts §121.11): the name the person gave it, never a key. */
  | { event: "passkey_added"; when: number; ip: string | null; passkey: string };

/** «2026-10-04 14:30 UTC» — the same in every language, no time zone guessing. */
export function mailTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * The security message of the second factor (contracts §121.11), beside `passwordResetMessage`:
 * a subject and a short plain text in the person's language, never a code, a secret or a link that
 * signs in. `factor_on` and `new_sign_in` end with the line «if this was not you…».
 */
export function secondFactorMessage(
  locale: NotifyLocale,
  name: string,
  e: SecondFactorEvent,
): EmailMessage {
  const f = NOTIFY_TEXTS[locale].factor;
  const when = mailTime(e.when);
  const ip = "ip" in e ? (e.ip ?? "—") : "—";
  const values = { name, when, ip };
  let subject: string;
  let body: string;
  let notYou = false;
  switch (e.event) {
    case "factor_on":
      subject = renderTemplate(f.on_subject, {});
      body = renderTemplate(f.on_body, values);
      notYou = true;
      break;
    case "factor_off":
      subject = renderTemplate(f.off_subject, {});
      body =
        e.by === "self"
          ? renderTemplate(f.off_self_body, values)
          : renderTemplate(f.off_admin_body, { ...values, admin: e.admin });
      break;
    case "factor_locked":
      subject = renderTemplate(f.locked_subject, {});
      body = renderTemplate(f.locked_body, values);
      break;
    case "factor_failed":
      subject = renderTemplate(f.failed_subject, {});
      body = renderTemplate(f.failed_body, values);
      break;
    case "recovery_codes_made":
      subject = renderTemplate(f.codes_subject, {});
      body = renderTemplate(f.codes_body, values);
      notYou = true;
      break;
    case "recovery_used":
      subject = renderTemplate(f.recovery_subject, {});
      body = renderTemplate(f.recovery_body, { ...values, left: String(e.left) });
      notYou = true;
      break;
    case "new_sign_in":
      subject = renderTemplate(f.sign_in_subject, {});
      body = renderTemplate(f.sign_in_body, { ...values, device: e.device });
      notYou = true;
      break;
    case "passkey_added":
      subject = renderTemplate(f.passkey_subject, {});
      body = renderTemplate(f.passkey_body, { ...values, passkey: e.passkey });
      break;
  }
  const lines = [body];
  if (e.event === "factor_on" && e.signedOut) lines.push("", renderTemplate(f.signed_out, {}));
  if (notYou) lines.push("", renderTemplate(f.not_you, {}));
  if (e.event === "passkey_added") lines.push("", renderTemplate(f.passkey_not_you, {}));
  return { subject, text: `${lines.join("\n")}\n` };
}

/**
 * Contracts §107.3: the requester's «did it help?» message. An anonymous requester has no language
 * on record, so it is written in every language of the texts (English first), each paragraph
 * whole, and the link once at the end.
 */
export function surveyMessage(
  values: { request: string; title: string; wo: string },
  url: string,
): EmailMessage {
  const locales = NOTIFY_LOCALES;
  const subject = locales
    .map((l) => renderTemplate(NOTIFY_TEXTS[l].email_survey_subject, {}))
    .join(" / ");
  const lines: string[] = [];
  for (const l of locales) {
    lines.push(renderTemplate(NOTIFY_TEXTS[l].email_survey_body, values), "");
  }
  lines.push(url, "");
  for (const l of locales) lines.push(renderTemplate(NOTIFY_TEXTS[l].email_survey_note, {}));
  return { subject, text: `${lines.join("\n")}\n` };
}

export function linkedText(locale: NotifyLocale, name: string): string {
  return renderTemplate(NOTIFY_TEXTS[locale].linked, { name });
}

export function unknownCodeText(locale: NotifyLocale): string {
  return renderTemplate(NOTIFY_TEXTS[locale].unknown_code, {});
}

/** One of the bot's answers to a chat that writes to it (contracts §159.8), placeholders filled. */
export function botText(
  locale: NotifyLocale,
  name: BotLine,
  values: Record<string, string | null> = {},
): string {
  return renderTemplate(NOTIFY_TEXTS[locale].bot[name], values);
}

/** For the test that keeps both languages complete. */
export const NOTIFY_LINES = LINES;

/**
 * One word or line of the work order PDF and the `/report` poster (contracts §66) in `locale`,
 * its placeholders filled from `values` (a missing one renders as nothing).
 */
export function pdfWord(
  locale: NotifyLocale,
  name: PdfText,
  values: Record<string, string | null> = {},
): string {
  return renderTemplate(NOTIFY_TEXTS[locale].pdf[name] ?? [], values);
}
