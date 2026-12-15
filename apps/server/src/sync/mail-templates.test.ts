// Contracts §92: the mail templates as the server renders them. The generated placeholder list
// (`packages/schema/src/mail-placeholders.gen.ts`) matches the catalogs; without a template — or
// with one that renders blank — a message is byte for byte the default (property over every kind,
// both languages, random params); every default round-trips: a kind's own sentence written as a
// template gives exactly the default message; a template replaces the subject (one line) and puts
// the intro above the generated facts, link and sign-off; the preview's sample fills every
// placeholder of every kind.

import { readFileSync } from "node:fs";
import {
  MAIL_PLACEHOLDERS,
  mailPlaceholders,
  NOTIFICATION_KINDS,
  type NotificationKind,
  type NotificationParams,
} from "@lkup/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { generatePlaceholders, PLACEHOLDERS_FILE } from "../../../../tools/notify-texts.ts";
import { previewMail, SAMPLE_ID, sampleNotification } from "./mail-templates.ts";
import { NOTIFY_TEXTS, type Template } from "./notify-texts.gen.ts";
import {
  emailMessage,
  NOTIFY_LOCALES,
  type NotifyLocale,
  notificationLine,
  renderTemplate,
  type TextableNotification,
} from "./notify-texts.ts";

const LINK = "https://192.168.1.10:8420";
const kindArb = fc.constantFrom(...NOTIFICATION_KINDS);
const localeArb = fc.constantFrom(...NOTIFY_LOCALES);
/** Params as the notifier writes them: some of a kind's placeholders, short texts or numbers. */
const paramsArb: fc.Arbitrary<NotificationParams> = fc.dictionary(
  fc.constantFrom(
    "number",
    "title",
    "by",
    "reason",
    "pm_number",
    "stock",
    "minimum",
    "wo_number",
    "item",
    "asset",
    "name",
    "kind",
    "ip",
    "excerpt",
    "team",
    "site",
    "open",
    "overdue",
    "due_today",
    "reorder",
    "decision",
    "until",
  ),
  fc.oneof(fc.string({ maxLength: 20 }), fc.nat(500)),
);
const notificationArb = fc.record({
  kind: kindArb,
  entity: fc.constantFrom("work_order", "request", "part", "asset", "site", "pair_request"),
  entity_id: fc.constant(SAMPLE_ID),
  params: fc.option(paramsArb, { nil: null }),
});

/** A sentence of the generated table written back as a template (`{name}` per placeholder). */
const asTemplate = (t: Template): string =>
  t.map((part) => (typeof part === "string" ? part : `{${part.arg}}`)).join("");

describe("the generated placeholders (contracts §92)", () => {
  it("are up to date with apps/web/src/locales/en/messages.po", () => {
    // Stale? Run: bun run --cwd apps/web i18n:notify-texts
    expect(readFileSync(PLACEHOLDERS_FILE, "utf8")).toBe(generatePlaceholders());
  });

  it("name every placeholder of every sentence of every kind, in both languages", () => {
    for (const kind of NOTIFICATION_KINDS) {
      const allowed = MAIL_PLACEHOLDERS[kind] ?? [];
      for (const locale of NOTIFY_LOCALES) {
        const texts = NOTIFY_TEXTS[locale];
        const sentences = [
          ...(texts.notifications[kind] ?? []),
          ...(texts.variants[kind] ?? []).flatMap((v) => v.templates),
        ];
        for (const s of sentences) {
          for (const part of s) {
            if (typeof part !== "string") expect(allowed, `${locale} ${kind}`).toContain(part.arg);
          }
        }
      }
    }
  });
});

describe("emailMessage with a template (contracts §92)", () => {
  it("property: no template, an empty one or one that renders blank = the default, byte for byte", () => {
    fc.assert(
      fc.property(notificationArb, localeArb, fc.boolean(), (n, locale, link) => {
        const url = link ? LINK : null;
        const base = emailMessage(locale, n, url);
        expect(emailMessage(locale, n, url, null)).toEqual(base);
        expect(emailMessage(locale, n, url, {})).toEqual(base);
        expect(emailMessage(locale, n, url, { subject: "  ", intro: "\n \n" })).toEqual(base);
        // placeholders whose values the notification lacks render blank → the default
        const absent = mailPlaceholders(n.kind).filter(
          (a) => a !== "number" && a !== "device" && n.params?.[a] === undefined,
        );
        if (absent.length > 0) {
          const blank = absent.map((a) => `{${a}}`).join(" ");
          expect(emailMessage(locale, n, url, { subject: blank, intro: blank })).toEqual(base);
        }
      }),
    );
  });

  it("property: every default round-trips — a kind's own sentence as the template gives the default", () => {
    const sentences: Array<[NotificationKind, NotifyLocale, Template]> = [];
    for (const kind of NOTIFICATION_KINDS) {
      for (const locale of NOTIFY_LOCALES) {
        for (const t of NOTIFY_TEXTS[locale].notifications[kind] ?? []) {
          sentences.push([kind, locale, t]);
        }
      }
    }
    expect(sentences.length).toBeGreaterThan(NOTIFICATION_KINDS.length * 2);
    let picked = 0;
    fc.assert(
      fc.property(
        fc.constantFrom(...sentences),
        fc.string({ minLength: 1, maxLength: 12 }).filter((s) => s.trim() === s && s !== ""),
        ([kind, locale, sentence], value) => {
          // exactly the sentence's placeholders carry values (`device` comes from `kind`)
          const params: NotificationParams = {};
          for (const part of sentence) {
            if (typeof part === "string") continue;
            if (part.arg === "device") params.kind = "phone";
            else params[part.arg] = `${part.arg}:${value}`;
          }
          const n: TextableNotification = {
            kind,
            entity: "work_order",
            entity_id: SAMPLE_ID,
            params,
          };
          // a sentence the line picks for these params (another one with the same placeholders
          // may come first): its template must give the very same message
          if (
            notificationLine(locale, kind, params) !==
            renderTemplate(sentence, valuesOf(params, locale))
          ) {
            return;
          }
          picked += 1;
          const base = emailMessage(locale, n, LINK);
          expect(emailMessage(locale, n, LINK, { subject: asTemplate(sentence) })).toEqual(base);
        },
      ),
      { numRuns: 300 },
    );
    expect(picked).toBeGreaterThan(0);
  });

  it("replaces the subject (one line) and puts the intro over the facts, the link and the sign-off", () => {
    const n: TextableNotification = {
      kind: "wo_assigned",
      entity: "work_order",
      entity_id: SAMPLE_ID,
      params: { number: "WO-7", title: "Belt\ttorn" },
    };
    const base = emailMessage("en", n, LINK);
    const m = emailMessage("en", n, LINK, {
      subject: "Job {number}:\n {title} {by}",
      intro: "\r\nHello {by}!\r\nTake {number}.\n\n",
    });
    expect(m.subject).toBe("Job WO-7:  Belt\ttorn");
    expect(m.text).toBe(`Hello !\nTake WO-7.\n\n${base.text}`);
    expect(base.text.startsWith("WO-7 assigned to you: Belt\ttorn\n\n")).toBe(true);
    // an intro alone keeps the default subject; a subject alone keeps the body
    expect(emailMessage("en", n, LINK, { intro: "Hi." })).toEqual({
      subject: base.subject,
      text: `Hi.\n\n${base.text}`,
    });
    expect(emailMessage("en", n, LINK, { subject: "{title}" })).toEqual({
      subject: "Belt\ttorn",
      text: base.text,
    });
    // a broken template (never stored: the schema refuses it) is ignored
    expect(emailMessage("en", n, LINK, { subject: "{oops", intro: "}" })).toEqual(base);
  });

  it("the digest keeps its counts and the dashboard link under the intro", () => {
    const n = sampleNotification("daily_digest");
    const base = emailMessage("es", n, LINK);
    const m = emailMessage("es", n, LINK, { subject: "Resumen: {site}", intro: "Buenos días." });
    expect(m.subject).toBe("Resumen: Main plant");
    expect(m.text).toBe(`Buenos días.\n\n${base.text}`);
    expect(m.text).toContain(`\n${LINK}/\n`);
    // Contracts §172.4: the sample has washdowns, so the preview shows their line
    expect(base.text).toContain("\nLavados desde ayer a las 7:00: 5\n");
  });
});

describe("the preview's sample (contracts §92)", () => {
  it("fills every placeholder of every kind and renders the default in both languages", () => {
    for (const kind of NOTIFICATION_KINDS) {
      const placeholders = mailPlaceholders(kind);
      const all = placeholders.map((a) => `[{${a}}]`).join("");
      for (const locale of NOTIFY_LOCALES) {
        const def = previewMail(kind, locale, null, LINK);
        if (!def.ok) throw new Error(`${kind} ${locale}`);
        expect(def.message.subject, `${kind} ${locale}`).toBe(
          notificationLine(locale, kind, sampleNotification(kind).params),
        );
        expect(def.placeholders).toEqual(placeholders);
        const filled = previewMail(kind, locale, { subject: all }, LINK);
        if (!filled.ok) throw new Error(`${kind} ${locale}`);
        // the placeholders a sample leaves out on purpose (`SAMPLE_WITHOUT`, contracts §40, §110, §114.5)
        const empty =
          kind === "wo_assigned" || kind === "wo_done" || kind === "checklist_out_of_limits"
            ? ["by"]
            : kind === "tool_overdue"
              ? ["name"]
              : [];
        for (const a of placeholders) {
          if (empty.includes(a)) expect(filled.message.subject).toContain("[]");
          else expect(filled.message.subject, `${kind} {${a}}`).not.toContain("[] ");
        }
        expect(filled.message.subject.match(/\[\]/g)?.length ?? 0, kind).toBe(empty.length);
      }
    }
    expect(previewMail("wo_assigned", "en", null, null).ok).toBe(true);
    expect(sampleNotification("wo_assigned").params).toEqual({
      number: "WO-1042",
      title: "Replace the conveyor belt",
    });
  });

  it("refuses the first field with a foreign placeholder, naming the kind's list", () => {
    // `wo_overdue` has no `{by}` (`wo_done` gained one for contractors, contracts §110.5)
    expect(
      previewMail("wo_overdue", "en", { subject: "ok {number}", intro: "{by}" }, LINK),
    ).toEqual({
      ok: false,
      field: "intro",
      check: {
        ok: false,
        error: "unknown_placeholder",
        unknown: ["by"],
        allowed: ["number", "title"],
      },
    });
  });
});

/** The values a sentence renders with, as `notificationLine` computes them. */
function valuesOf(params: NotificationParams, locale: NotifyLocale): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(params)) out[k] = v === null ? null : String(v);
  if (params.kind === "phone") {
    out.device = renderTemplate(NOTIFY_TEXTS[locale].device.phone ?? [], {});
  }
  return out;
}
