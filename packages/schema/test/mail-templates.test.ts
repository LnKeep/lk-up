// Contracts §92: the mail templates in `org.settings.mail_templates` — the parser (braces only
// around a placeholder), the per-kind placeholder check with the list in the refusal, the strict
// schema, the tolerant reader and the writer that prunes. Properties: a template without braces
// renders verbatim; a template built from a kind's own placeholders always passes, with any
// foreign name it is refused naming exactly that name.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkMailTemplate,
  MAIL_PLACEHOLDERS,
  MAIL_SUBJECT_MAX,
  mailPlaceholders,
  mailTemplateKinds,
  mailTemplateOf,
  mailTemplateProblem,
  parseMailTemplate,
  renderMailTemplate,
  withMailTemplate,
} from "../src/mail-templates.ts";
import { NOTIFICATION_KINDS } from "../src/tables/notifications.ts";
import { OrgSettingsSchema } from "../src/zod/core.ts";

const noBraces = fc.string({ maxLength: 80 }).filter((s) => !/[{}]/.test(s));

describe("parseMailTemplate / renderMailTemplate (contracts §92)", () => {
  it("splits literal text and placeholders", () => {
    expect(parseMailTemplate("Job {number}: {title}!")).toEqual([
      "Job ",
      { arg: "number" },
      ": ",
      { arg: "title" },
      "!",
    ]);
    expect(parseMailTemplate("")).toEqual([]);
    expect(parseMailTemplate("{by}")).toEqual([{ arg: "by" }]);
  });

  it("refuses a brace that is not around a placeholder's name", () => {
    for (const bad of ["{", "}", "a } b", "{ number }", "{1}", "{number", "{{number}}", "{}"]) {
      expect(parseMailTemplate(bad), bad).toBeNull();
    }
  });

  it("fills placeholders; a missing value renders as nothing", () => {
    const parts = parseMailTemplate("{number} for {by}.") ?? [];
    expect(renderMailTemplate(parts, { number: "WO-7", by: "Ann" })).toBe("WO-7 for Ann.");
    expect(renderMailTemplate(parts, { number: "WO-7", by: null })).toBe("WO-7 for .");
  });

  it("property: a template without placeholders renders verbatim", () => {
    fc.assert(
      fc.property(noBraces, fc.dictionary(fc.string(), fc.string()), (text, values) => {
        const parts = parseMailTemplate(text);
        expect(parts).not.toBeNull();
        expect(renderMailTemplate(parts ?? [], values)).toBe(text);
      }),
    );
  });
});

describe("checkMailTemplate: each kind's own placeholders (contracts §92)", () => {
  it("every notification kind has its placeholders generated from its sentences", () => {
    for (const kind of NOTIFICATION_KINDS) {
      expect(MAIL_PLACEHOLDERS[kind], kind).toBeDefined();
      expect(mailPlaceholders(kind).length, kind).toBeGreaterThan(0);
    }
    expect(mailPlaceholders("wo_assigned")).toEqual(["number", "title", "by"]);
    expect(mailPlaceholders("daily_digest")).toEqual(["site", "open", "overdue", "due_today"]);
    // a kind the generated list does not know yet: the two every work order kind has
    expect(mailPlaceholders("not_yet_generated")).toEqual(["number", "title"]);
  });

  it("refuses an unknown placeholder with the kind's list", () => {
    const check = checkMailTemplate("wo_assigned", "Hi {who}, {number} {who} {site}");
    expect(check).toEqual({
      ok: false,
      error: "unknown_placeholder",
      unknown: ["who", "site"],
      allowed: ["number", "title", "by"],
    });
    expect(mailTemplateProblem(check)).toBe(
      "unknown placeholder {who}, {site}; use {number}, {title}, {by}",
    );
    // `wo_overdue`: a kind with only {number} and {title} (`wo_done` gained {by}, contracts §110.5)
    const brace = checkMailTemplate("wo_overdue", "50% {off");
    expect(brace).toMatchObject({ ok: false, error: "brace" });
    expect(mailTemplateProblem(brace)).toBe(
      "braces go only around a placeholder; use {number}, {title}",
    );
    expect(checkMailTemplate("wo_done", "Done: {number}")).toMatchObject({ ok: true });
  });

  it("property: own placeholders pass; a foreign one is refused by name", () => {
    const kinds = Object.keys(MAIL_PLACEHOLDERS);
    fc.assert(
      fc.property(
        fc.constantFrom(...kinds),
        fc.array(fc.oneof(noBraces, fc.nat(20)), { maxLength: 8 }),
        fc.stringMatching(/^[a-z_][a-z0-9_]{0,12}$/),
        (kind, pieces, foreign) => {
          const own = mailPlaceholders(kind);
          const text = pieces
            .map((p) => (typeof p === "number" ? `{${own[p % own.length]}}` : p))
            .join("");
          expect(checkMailTemplate(kind, text).ok).toBe(true);
          const check = checkMailTemplate(kind, `${text}{${foreign}}`);
          if (own.includes(foreign)) expect(check.ok).toBe(true);
          else expect(check).toMatchObject({ ok: false, unknown: [foreign], allowed: own });
        },
      ),
    );
  });
});

describe("OrgSettingsSchema.mail_templates (contracts §92)", () => {
  const parse = (mail_templates: unknown) => OrgSettingsSchema.safeParse({ mail_templates });

  it("takes a subject and an intro per kind and language", () => {
    const ok = parse({
      wo_assigned: { en: { subject: "Job {number}", intro: "Hello.\n\n{by} needs {title}." } },
      daily_digest: { es: { subject: "Resumen de {site}" } },
    });
    expect(ok.success).toBe(true);
  });

  it("refuses unknown kinds, languages, fields, placeholders and blank or long texts", () => {
    const issue = (value: unknown) => {
      const r = parse(value);
      expect(r.success).toBe(false);
      return r.error?.issues[0];
    };
    expect(issue({ nope: { en: { subject: "x" } } })?.message).toBe("unknown notification kind");
    issue({ wo_done: { fr: { subject: "x" } } });
    issue({ wo_done: { en: { body: "x" } } });
    const unknown = issue({ wo_overdue: { en: { intro: "{by} finished {number}" } } });
    expect(unknown?.path).toEqual(["mail_templates", "wo_overdue", "en", "intro"]);
    expect(unknown?.message).toBe("unknown placeholder {by}; use {number}, {title}");
    issue({ wo_done: { en: { subject: "   " } } });
    issue({ wo_done: { en: { subject: "two\nlines" } } });
    issue({ wo_done: { en: { subject: "x".repeat(MAIL_SUBJECT_MAX + 1) } } });
  });
});

describe("mailTemplateOf / withMailTemplate / mailTemplateKinds (contracts §92)", () => {
  it("reads a template; nothing, blanks and refused texts read as none", () => {
    const settings = {
      max_file_mb: 10,
      mail_templates: {
        wo_assigned: { en: { subject: "Job {number}" }, es: { intro: "  " } },
        wo_overdue: { en: { subject: "{by} did it", intro: "Thanks." } },
      },
    };
    expect(mailTemplateOf(settings, "wo_assigned", "en")).toEqual({ subject: "Job {number}" });
    expect(mailTemplateOf(settings, "wo_assigned", "es")).toBeNull();
    // `{by}` is not a wo_overdue placeholder: the subject is dropped, the intro stays
    expect(mailTemplateOf(settings, "wo_overdue", "en")).toEqual({ intro: "Thanks." });
    expect(mailTemplateOf(settings, "wo_comment", "en")).toBeNull();
    expect(mailTemplateOf(null, "wo_done", "en")).toBeNull();
    expect(mailTemplateOf({ mail_templates: [] }, "wo_done", "en")).toBeNull();
    expect(mailTemplateKinds(settings)).toEqual(["wo_assigned", "wo_overdue"]);
  });

  it("sets, trims and prunes; the other keys ride along; a full reset removes the key", () => {
    let s = withMailTemplate({ max_file_mb: 10 }, "wo_assigned", "en", {
      subject: "  Job {number}  ",
      intro: "Hi\r\nthere\n",
    });
    expect(s).toEqual({
      max_file_mb: 10,
      mail_templates: { wo_assigned: { en: { subject: "Job {number}", intro: "Hi\nthere" } } },
    });
    s = withMailTemplate(s, "wo_assigned", "es", { subject: "Trabajo {number}" });
    expect(OrgSettingsSchema.safeParse(s).success).toBe(true);
    s = withMailTemplate(s, "wo_assigned", "en", { subject: " ", intro: "" });
    expect(s).toEqual({
      max_file_mb: 10,
      mail_templates: { wo_assigned: { es: { subject: "Trabajo {number}" } } },
    });
    s = withMailTemplate(s, "wo_assigned", "es", null);
    expect(s).toEqual({ max_file_mb: 10 });
    expect(withMailTemplate({}, "wo_done", "en", null)).toBeNull();
    expect(withMailTemplate(null, "wo_done", "en", { subject: "x" })).toEqual({
      mail_templates: { wo_done: { en: { subject: "x" } } },
    });
  });
});
