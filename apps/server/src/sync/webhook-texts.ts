// The bodies of the Slack and Teams webhooks (contracts §116.12): one line of text per event from the
// texts table (`notify-texts.gen.ts`, generated from `apps/web/src/lib/webhook-texts.ts`), put in a
// Slack message (`{ text }` with an «Open» link) or a Microsoft Teams Adaptive Card. The `json`
// format is the envelope itself (`webhook-events.ts`) and needs nothing here. The line takes the
// kind's first sentence whose placeholders all have values, as `notificationLine` does for a bell
// notice.

import type { WebhookFormat } from "@lkup/schema";
import { NOTIFY_TEXTS } from "./notify-texts.gen.ts";
import { type NotifyLocale, pdfWord, renderTemplate } from "./notify-texts.ts";
import { formatStock } from "./stock-alerts.ts";
import { WEBHOOK_TEST_KIND, type WebhookEvent } from "./webhook-events.ts";

/** What a line needs besides the event: the event's site by name (a request «at Plant 1»). */
export interface LineContext {
  siteName: string | null;
  /** The webhook's name, for the test line. */
  webhookName?: string;
}

type Values = Record<string, string | null>;

function text(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function obj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A quantity as the part page shows it, with its unit when there is one. */
function quantity(value: unknown, unit: string | null): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return unit ? `${formatStock(value)} ${unit}` : formatStock(value);
}

/** «<code> <name>» of an `{ id, code, name }` reference, or just the name. */
function assetLabel(asset: unknown): string | null {
  const a = obj(asset);
  if (!a) return null;
  const code = text(a.code);
  const name = text(a.name);
  if (code && name) return `${code} ${name}`;
  return code ?? name;
}

/** The status in words (`pdf:status_*`), or the raw value for one the table has no word for. */
function statusWord(locale: NotifyLocale, status: unknown): string | null {
  const s = text(status);
  if (!s) return null;
  const word = `status_${s}` as const;
  return word in NOTIFY_TEXTS[locale].pdf ? pdfWord(locale, word as "status_open") : s;
}

/** The name of the line in the texts table: an event kind's own, `test` for the test event. */
function lineName(kind: string): string {
  return kind === WEBHOOK_TEST_KIND ? "test" : kind;
}

/** The values of the placeholders of an event's line in `locale`. */
function valuesOf(locale: NotifyLocale, event: WebhookEvent, ctx: LineContext): Values {
  const record = event.record;
  const detail = obj(event.detail);
  const changed = event.changed;
  const status = changed ? changed.status : undefined;
  const contractor = NOTIFY_TEXTS[locale].actor.contractor;
  const actorName = event.actor.name;
  const by =
    actorName === null
      ? null
      : event.actor.kind === "contractor" && contractor
        ? renderTemplate(contractor, { name: actorName })
        : actorName;
  const meter = obj(detail?.meter);
  const unit = text(detail?.unit) ?? text(meter?.unit);
  const stock = changed?.stock;
  return {
    // A part and an asset are numbered by their code.
    number: text(record.number) ?? text(record.code),
    // A part and an asset are named by `name`; every other record by `title`.
    title: text(record.title) ?? text(record.name),
    by,
    from: statusWord(locale, status?.[0]),
    to: statusWord(locale, status?.[1]),
    site: ctx.siteName,
    asset: assetLabel(detail?.asset),
    vendor: text(obj(detail?.vendor)?.name),
    stock: quantity(stock?.[1], unit),
    minimum: quantity(detail?.min_qty, unit),
    meter: text(meter?.name),
    value: quantity(record.value, text(meter?.unit)),
    name: ctx.webhookName ?? null,
  };
}

/** The one line of an event in `locale`, without the link. */
export function webhookLine(locale: NotifyLocale, event: WebhookEvent, ctx: LineContext): string {
  const templates = NOTIFY_TEXTS[locale].webhook[lineName(event.kind)] ?? [];
  const values = valuesOf(locale, event, ctx);
  const fits = templates.find((t) =>
    t.every((part) => typeof part === "string" || values[part.arg] != null),
  );
  return renderTemplate(fits ?? templates[templates.length - 1] ?? [], values);
}

/** The label of the link to the record, «Open». */
export function webhookOpenLabel(locale: NotifyLocale): string {
  return renderTemplate(NOTIFY_TEXTS[locale].webhook.open?.[0] ?? ["Open"], {});
}

/** Slack's mrkdwn escapes: `&`, `<` and `>` only. */
export function slackEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A Slack message: the line, then ` <url|Open>` when the event has a link. */
export function slackBody(line: string, url: string | null, openLabel: string): string {
  const link = url ? ` <${slackEscape(url)}|${slackEscape(openLabel)}>` : "";
  return JSON.stringify({ text: `${slackEscape(line)}${link}` });
}

/**
 * A Microsoft Teams Adaptive Card (a Workflows webhook); no `actions` without a link. The line goes
 * in a `RichTextBlock` as a `TextRun`: a `TextBlock` renders Markdown, and the line carries text
 * anyone can type (an anonymous request's title), which would become a link with a hidden target
 * in the plant's channel (review L1). A `TextRun` shows its text as it is.
 */
export function teamsBody(line: string, url: string | null, openLabel: string): string {
  const content: Record<string, unknown> = {
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    type: "AdaptiveCard",
    version: "1.4",
    body: [{ type: "RichTextBlock", inlines: [{ type: "TextRun", text: line }] }],
  };
  if (url) content.actions = [{ type: "Action.OpenUrl", title: openLabel, url }];
  return JSON.stringify({
    type: "message",
    attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content }],
  });
}

/**
 * The frozen body of one delivery (116.10): the envelope for `json`, the one-line message for
 * `slack` and `teams`, in the language of the webhook or of the event's site.
 */
export function renderWebhookBody(
  format: WebhookFormat,
  locale: NotifyLocale,
  event: WebhookEvent,
  ctx: LineContext,
): string {
  if (format === "json") return JSON.stringify(event);
  const line = webhookLine(locale, event, ctx);
  const open = webhookOpenLabel(locale);
  return format === "slack" ? slackBody(line, event.url, open) : teamsBody(line, event.url, open);
}
