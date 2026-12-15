// Contracts §25, §32, §42: the texts of Telegram messages and emails come from the web's catalogs.
// The generated table must match the catalogs on disk (regenerated here in memory), both
// languages must say every kind, the email carries the same line as its subject with the link in
// the body, and the generator reads real-world .po files and lingui's ICU the way the app does.

import { readFileSync } from "node:fs";
import { AUTOMATION_LINES, NOTIFICATION_KINDS } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import {
  buildTable,
  GEN_FILE,
  generate,
  type PoEntry,
  parseMessage,
  parsePo,
  renderTable,
} from "../../../../tools/notify-texts.ts";
import { NOTIFY_TEXTS } from "./notify-texts.gen.ts";
import {
  botText,
  emailMessage,
  emailTestMessage,
  linkedText,
  NOTIFY_LINES,
  NOTIFY_LOCALES,
  notificationLine,
  notifyLocale,
  pdfWord,
  recordPath,
  secondFactorMessage,
  telegramMessage,
  unknownCodeText,
} from "./notify-texts.ts";
import { TELEGRAM_LOCALES, TELEGRAM_TEXTS, telegramLocale } from "./telegram-texts.ts";

describe("the generated table (contracts §32)", () => {
  it("is up to date with apps/web/src/locales/{en,es}/messages.po", () => {
    // Stale? Run: bun run --cwd apps/web i18n:notify-texts
    expect(readFileSync(GEN_FILE, "utf8")).toBe(generate());
  });

  it("the PDF's words (contracts §66): every name in both languages, placeholders filled", () => {
    const names = Object.keys(NOTIFY_TEXTS.en.pdf).sort();
    expect(names.length).toBeGreaterThan(50);
    expect(Object.keys(NOTIFY_TEXTS.es.pdf).sort()).toEqual(names);
    for (const locale of NOTIFY_LOCALES) {
      for (const name of names) {
        const template = NOTIFY_TEXTS[locale].pdf[name as keyof typeof NOTIFY_TEXTS.en.pdf];
        expect(template.length, `${locale} pdf:${name}`).toBeGreaterThan(0);
      }
    }
    expect(pdfWord("en", "page_footer", { number: "WO-12", page: "2", pages: "3" })).toBe(
      "WO-12 · page 2 of 3",
    );
    expect(pdfWord("es", "page_footer", { number: "WO-12", page: "2", pages: "3" })).toBe(
      "WO-12 · página 2 de 3",
    );
    expect(pdfWord("es", "answer_fail")).toBe("No pasa");
    // a `pdf:` text in the generated table, with a context; one never takes an unknown placeholder
    const pdf = '#. pdf:hello\nmsgctxt "pdf"\nmsgid "Page {page}"\nmsgstr "Page {page}"\n';
    expect(buildTable(catalogs({ extra: pdf })).en.pdf).toEqual({
      hello: ["Page ", { arg: "page" }],
    });
    expect(buildTable(catalogs()).en.pdf).toEqual({});
    const unknown = '#. pdf:hello\nmsgid "Hi {who}"\nmsgstr "Hi {who}"\n';
    expect(() => buildTable(catalogs({ extra: unknown }))).toThrow(/unknown placeholder \{who\}/);
  });

  it("the webhook lines (contracts §116.12): every name, the sentence with the most placeholders first, refused without an anchor-only one", () => {
    const table = buildTable(catalogs());
    expect(Object.keys(table.en.webhook).sort()).toEqual(Object.keys(WEBHOOK_SAMPLE).sort());
    expect(table.es.webhook["work_order.done"]).toEqual([
      ["ES Done ", { arg: "number" }, ": ", { arg: "title" }],
    ]);
    // two sentences: the one with the most placeholders is tried first
    const two = [
      '#. webhook:asset.created\nmsgid "New asset {number}: {title}"\nmsgstr "New asset {number}: {title}"\n',
    ].join("\n");
    expect(buildTable(catalogs({ extra: two })).en.webhook["asset.created"]).toEqual([
      ["New asset ", { arg: "number" }, ": ", { arg: "title" }],
      ["New asset ", { arg: "title" }],
    ]);
    // a name nobody declared, a placeholder the group does not know, a missing name
    const unknown = '#. webhook:work_order.exploded\nmsgid "Boom"\nmsgstr "Boom"\n';
    expect(() => buildTable(catalogs({ extra: unknown }))).toThrow(/unknown webhook line/);
    const foreign = '#. webhook:asset.created\nmsgid "Asset {who}"\nmsgstr "Asset {who}"\n';
    expect(() => buildTable(catalogs({ extra: foreign }))).toThrow(/unknown placeholder \{who\}/);
  });

  it("every kind has a line in both languages with the number and the title", () => {
    for (const locale of NOTIFY_LOCALES) {
      expect(Object.keys(NOTIFY_TEXTS[locale].notifications).sort()).toEqual(
        [...NOTIFICATION_KINDS].sort(),
      );
      for (const key of [
        "email_signoff",
        "email_test_subject",
        "email_test_body",
        "email_reset_subject",
        "email_reset_body",
        "email_reset_ignore",
        "email_survey_subject",
        "email_survey_body",
        "email_survey_note",
      ] as const) {
        expect(NOTIFY_TEXTS[locale][key].length, `${locale} ${key}`).toBeGreaterThan(0);
      }
      for (const kind of NOTIFICATION_KINDS) {
        const line = NOTIFY_LINES[locale][kind];
        for (const extra of [
          {},
          {
            by: "Mia",
            reason: "dup",
            pm_number: "WO-3",
            stock: "-1",
            minimum: "2",
            wo_number: "WO-5",
            device: "phone",
            ip: "10.0.0.7",
            excerpt: "@Tom the belt slips",
            team: "Mechanics",
            site: "Plant 1",
            reorder: "9",
          },
        ]) {
          const text = line({
            number: "WO-12",
            title: "Pump",
            by: null,
            reason: null,
            pm_number: null,
            stock: null,
            minimum: null,
            wo_number: null,
            item: null,
            asset: null,
            name: "Pixel of Tom",
            device: null,
            ip: null,
            excerpt: null,
            text: null,
            team: null,
            site: null,
            open: "4",
            overdue: "2",
            due_today: "1",
            reorder: null,
            decision: null,
            skill: "Forklift",
            until: "2026-11-01",
            // Contracts §101.7: a vendor document reminder's vendor and title.
            vendor: "Acme Electric",
            document: "Certificate of insurance",
            // Contracts §119.22: the rule a notice comes from, its line, minutes, status and note.
            rule: "Route requests",
            line: null,
            minutes: null,
            to: null,
            note: null,
            ...extra,
          });
          // Contracts §47: a pending device names the device, not a record.
          if (
            kind === "device_pending" ||
            kind === "webhook_paused" ||
            kind === "automation_paused"
          ) {
            // Contracts §116.11, §119.14: a paused webhook or rule is named by its name, like a device.
            expect(text, `${locale} ${kind}`).toContain("Pixel of Tom");
          } else if (kind === "warranty_ending") {
            // Contracts §84.3: the asset (its code as `number`) and the warranty's last day.
            // what Telegram and the email say (`notificationLine`): with the code, and without «—»
            const sent = notificationLine(locale, kind, {
              number: "A-7",
              asset: "Press",
              until: "2027-03-12",
            });
            for (const word of ["A-7", "Press", "2027-03-12"]) {
              expect(sent, `${locale} ${kind}`).toContain(word);
            }
            const bare = notificationLine(locale, kind, { asset: "Press", until: "2027-03-12" });
            expect(bare, `${locale} ${kind}`).toContain("Press");
            expect(bare, `${locale} ${kind}`).not.toContain("—");
          } else if (
            kind === "po_approval_requested" ||
            kind === "po_drafted" ||
            kind === "po_approved" ||
            kind === "po_rejected"
          ) {
            // Contracts §110.2–110.3, §114.1: a purchase order is its number and its vendor, no title.
            expect(text, `${locale} ${kind}`).toContain("WO-12");
            expect(text, `${locale} ${kind}`).toContain("Acme Electric");
          } else if (kind === "remark_new" || kind === "remark_seen" || kind === "remark_fixed") {
            // Contracts §165.5: «Remark from Mia on Press 4: Pump» — the words, and who wrote them;
            // §166.2: «Mia saw your remark: Pump» — the words, and who saw it; §166.3: «Mia fixed
            // “Pump”» — the words, and who fixed it.
            expect(text, `${locale} ${kind}`).toContain("Pump");
            if ("by" in extra) expect(text, `${locale} ${kind}`).toContain("Mia");
          } else if (kind === "vendor_document_expiring") {
            // Contracts §101.7: the document, its vendor and its last day, not a record.
            for (const word of ["Certificate of insurance", "Acme Electric", "2026-11-01"]) {
              expect(text, `${locale} ${kind}`).toContain(word);
            }
          } else if (kind === "certification_expiring") {
            // Contracts §87.2: a certificate names its skill and last day, not a record.
            expect(text, `${locale} ${kind}`).toContain("Forklift");
            expect(text, `${locale} ${kind}`).toContain("2026-11-01");
          } else if (kind === "daily_digest") {
            // Contracts §73.1: the digest names its counts (and the site when it has one).
            for (const count of ["4", "2", "1"]) expect(text, `${locale} ${kind}`).toContain(count);
            if ("site" in extra) expect(text, `${locale} ${kind}`).toContain("Plant 1");
          } else {
            expect(text, `${locale} ${kind}`).toContain("WO-12");
            // a mention with an excerpt says the excerpt instead of the title
            if (!(kind === "mention" && "excerpt" in extra)) {
              expect(text, `${locale} ${kind}`).toContain("Pump");
            }
          }
          expect(text, `${locale} ${kind}`).not.toMatch(/[{}]/);
        }
      }
      for (const kind of ["phone", "browser", "station"]) {
        expect(NOTIFY_TEXTS[locale].device[kind]?.length, `${locale} device:${kind}`).toBe(1);
      }
    }
    expect(notifyLocale("es-MX")).toBe("es");
    expect(notifyLocale("en-US")).toBe("en");
    expect(notifyLocale(null)).toBe("en");
    // the old names still work (contracts §42: a compatibility export)
    expect(telegramLocale("es")).toBe("es");
    expect(TELEGRAM_LOCALES).toEqual(NOTIFY_LOCALES);
    expect(TELEGRAM_TEXTS).toBe(NOTIFY_TEXTS);
  });

  it("says an operator's remark in both languages, with and without a machine (contracts §165.5)", () => {
    const params = { number: "REQ-9", title: "Belt squeaks", by: "Olga", asset: "Press 4" };
    expect(notificationLine("en", "remark_new", params)).toBe(
      "Remark from Olga on Press 4: Belt squeaks",
    );
    expect(notificationLine("es", "remark_new", params)).toBe(
      "Observación de Olga en Press 4: Belt squeaks",
    );
    expect(notificationLine("en", "remark_new", { ...params, asset: null })).toBe(
      "Remark from Olga: Belt squeaks",
    );
    expect(notificationLine("es", "remark_new", { ...params, asset: null })).toBe(
      "Observación de Olga: Belt squeaks",
    );
  });

  it("says a mechanic's «Seen» in both languages (contracts §166.2)", () => {
    const params = { number: "REQ-9", title: "Belt squeaks", by: "Tom" };
    expect(notificationLine("en", "remark_seen", params)).toBe("Tom saw your remark: Belt squeaks");
    expect(notificationLine("es", "remark_seen", params)).toBe(
      "Tom vio su observación: Belt squeaks",
    );
  });

  it("says a mechanic's «Fixed» in both languages, with and without what they wrote (contracts §166.3)", () => {
    const params = { number: "REQ-9", title: "Belt squeaks", by: "Tom", text: "belt tightened" };
    expect(notificationLine("en", "remark_fixed", params)).toBe(
      "Tom fixed “Belt squeaks”: belt tightened",
    );
    expect(notificationLine("es", "remark_fixed", params)).toBe(
      "Tom arregló «Belt squeaks»: belt tightened",
    );
    expect(notificationLine("en", "remark_fixed", { ...params, text: null })).toBe(
      "Tom fixed “Belt squeaks”",
    );
    expect(notificationLine("es", "remark_fixed", { ...params, text: null })).toBe(
      "Tom arregló «Belt squeaks»",
    );
  });

  it("says a pending device and a mention in both languages (contracts §47)", () => {
    const pending = { name: "Pixel of Tom", kind: "phone", ip: "10.0.0.7" };
    expect(notificationLine("en", "device_pending", pending)).toBe(
      "New device asks for access: Pixel of Tom (phone)",
    );
    expect(notificationLine("es", "device_pending", pending)).toBe(
      "Un nuevo dispositivo pide acceso: Pixel of Tom (teléfono)",
    );
    expect(notificationLine("es", "device_pending", { ...pending, kind: "browser" })).toContain(
      "(navegador)",
    );
    // an unknown device kind: the sentence without the word
    expect(notificationLine("en", "device_pending", { ...pending, kind: "toaster" })).toBe(
      "New device asks for access: Pixel of Tom",
    );
    // Contracts §69.3: the team's name and who assigned it; without them the plain sentence.
    const teamed = { number: "WO-12", title: "Pump", team: "Mechanics", by: "Mia" };
    expect(notificationLine("en", "wo_team_assigned", teamed)).toBe(
      "Mia assigned WO-12 to your team Mechanics: Pump",
    );
    expect(notificationLine("es", "wo_team_assigned", { ...teamed, by: null })).toBe(
      "Se asignó WO-12 a su equipo Mechanics: Pump",
    );
    expect(notificationLine("en", "wo_team_assigned", { number: "WO-12", title: "Pump" })).toBe(
      "WO-12 assigned to your team: Pump",
    );
    const mention = { number: "WO-12", title: "Pump", by: "Mia", excerpt: "@Tom the belt slips" };
    expect(notificationLine("en", "mention", mention)).toBe(
      "Mia mentioned you in WO-12: @Tom the belt slips",
    );
    expect(notificationLine("es", "mention", mention)).toBe(
      "Mia le mencionó en WO-12: @Tom the belt slips",
    );
    expect(notificationLine("en", "mention", { ...mention, excerpt: null })).toBe(
      "Mia mentioned you in WO-12: Pump",
    );
    expect(notificationLine("en", "mention", { number: "A-0042", title: "Filler" })).toBe(
      "You were mentioned in A-0042: Filler",
    );
    expect(recordPath("asset", "A1")).toBe("/assets/A1");
    expect(recordPath("location", "L1")).toBe("/locations/L1");
    expect(recordPath("pair_request", "R1")).toBe("/settings/devices");
  });

  it("writes an email from the same line: the subject, the link on its own line, the sign-off (contracts §42)", () => {
    const n = {
      kind: "wo_assigned" as const,
      entity: "work_order",
      entity_id: "W1",
      params: { number: "WO-7", title: "Belt torn" },
    };
    expect(emailMessage("en", n, "https://192.168.1.44:8434/")).toEqual({
      subject: "WO-7 assigned to you: Belt torn",
      text: [
        "WO-7 assigned to you: Belt torn",
        "",
        "https://192.168.1.44:8434/work-orders/W1",
        "",
        "Sent by LineKeeper Up. Choose what reaches you under Settings → My notifications.",
        "",
      ].join("\n"),
    });
    // without an address for links the body has no link line
    expect(emailMessage("es", n, null).text).toBe(
      "Se le asignó WO-7: Belt torn\n\nEnviado por LineKeeper Up. Elija qué le llega en Configuración → Mis notificaciones.\n",
    );
    expect(emailMessage("es", n, null).subject).toBe("Se le asignó WO-7: Belt torn");
    const test = emailTestMessage("en", "https://plant.local:8434");
    expect(test.subject).toBe("LineKeeper Up test message");
    expect(test.text).toContain("Email from your LineKeeper Up server works.");
    expect(test.text).toContain("\nhttps://plant.local:8434\n");
    expect(emailTestMessage("es", null).subject).toBe("Mensaje de prueba de LineKeeper Up");
    // where a notification opens: requests, parts (contracts §36), else work orders
    expect(recordPath("request", "R1")).toBe("/requests/R1");
    expect(recordPath("part", "P1")).toBe("/parts/P1");
    expect(recordPath("work_order", "W1")).toBe("/work-orders/W1");
  });

  it("the second factor's security messages (contracts §121.11): the events in both languages, no link, no code", () => {
    const when = Date.UTC(2026, 9, 4, 14, 30);
    const events = [
      { event: "factor_on", when, ip: "10.0.0.7" },
      { event: "factor_off", when, by: "self" },
      { event: "factor_off", when, by: "admin", admin: "Ana Admin" },
      { event: "factor_locked", when, ip: null },
      { event: "recovery_used", when, ip: "10.0.0.7", left: 7 },
      { event: "new_sign_in", when, ip: "10.0.0.7", device: "Chrome on a Mac" },
      { event: "factor_failed", when, ip: "10.0.0.9" },
      { event: "recovery_codes_made", when },
      { event: "passkey_added", when, ip: "10.0.0.7", passkey: "Work laptop" },
    ] as const;
    for (const locale of NOTIFY_LOCALES) {
      const subjects = new Set<string>();
      for (const e of events) {
        const m = secondFactorMessage(locale, "Mona", e);
        expect(m.subject.length).toBeGreaterThan(0);
        expect(m.text).toContain("Mona");
        expect(m.text).toContain("2026-10-04 14:30 UTC");
        expect(m.text).not.toContain("http");
        expect(m.text).not.toMatch(/\{|\}/);
        subjects.add(`${e.event}/${m.subject}`);
      }
      // the two «off» messages share a subject
      expect(subjects.size).toBe(8);
      expect(secondFactorMessage(locale, "Mona", events[2]).text).toContain("Ana Admin");
      expect(secondFactorMessage(locale, "Mona", events[4]).text).toContain("7");
      expect(secondFactorMessage(locale, "Mona", events[5]).text).toContain("Chrome on a Mac");
      // an unknown address is a dash, not the word «null»
      expect(secondFactorMessage(locale, "Mona", events[3]).text).not.toContain("null");
      expect(secondFactorMessage(locale, "Mona", events[6]).text).toContain("10.0.0.9");
      // the passkey mail names the passkey, the address and what to do
      const added = secondFactorMessage(locale, "Mona", events[8]);
      expect(added.text).toContain("Work laptop");
      expect(added.text).toContain("10.0.0.7");
      // the lost-phone path says the other devices were signed out, and only it
      expect(secondFactorMessage(locale, "Mona", events[0]).text).not.toMatch(/signed out|cerr/i);
      const lost = secondFactorMessage(locale, "Mona", { ...events[0], signedOut: true });
      expect(lost.text.length).toBeGreaterThan(
        secondFactorMessage(locale, "Mona", events[0]).text.length,
      );
    }
    expect(secondFactorMessage("en", "Mona", events[0]).subject).toBe(
      "Two-step sign-in is on for your LineKeeper Up account",
    );
    expect(secondFactorMessage("es", "Mona", events[0]).subject).toBe(
      "El inicio de sesión en dos pasos está activado en su cuenta de LineKeeper Up",
    );
  });

  it("the daily digest (contracts §73.1): the counts one per line, the dashboard's link, Telegram's line", () => {
    const n = {
      kind: "daily_digest" as const,
      entity: "site",
      entity_id: "S1",
      params: {
        site: "Plant 1",
        date: "2026-10-02",
        open: 12,
        overdue: 3,
        due_today: 2,
        done_yesterday: 5,
        new_requests: 4,
        parts_low: 1,
        pm_generated: 0,
      },
    };
    expect(recordPath("site", "S1")).toBe("/");
    expect(emailMessage("en", n, "https://plant.local:8434/")).toEqual({
      subject: "Daily digest for Plant 1: 3 overdue, 2 due today, 12 open",
      text: [
        "Daily digest for Plant 1: 3 overdue, 2 due today, 12 open",
        "",
        "Open work orders: 12",
        "Overdue: 3",
        "Due today: 2",
        "Done yesterday: 5",
        "New requests since yesterday 7:00: 4",
        "Parts below minimum: 1",
        "PM work orders generated yesterday: 0",
        // Contracts §84.3: a digest without the count (an old notification) says 0.
        "Warranties ending within 30 days: 0",
        // Contracts §110.6: the same for vendor documents and tools.
        "Vendor documents expiring within 30 days: 0",
        "Tools overdue: 0",
        // Contracts §169.3: the floor, zero for an old notification.
        "Remarks sent since yesterday 7:00: 0",
        "Remarks seen: 0",
        "Remarks fixed: 0",
        "Quick fixes: 0",
        "Quick fix time: 0 min",
        "Floor-only remarks since yesterday 7:00: 0 (text not shown)",
        // Contracts §170.5: the operators' checks, zero for an old notification.
        "Checks since yesterday 7:00: 0",
        "No answers in the checks: 0",
        "",
        "Open the dashboard:",
        "https://plant.local:8434/",
        "",
        "Sent by LineKeeper Up. Choose what reaches you under Settings → My notifications.",
        "",
      ].join("\n"),
    });
    const es = emailMessage("es", n, null);
    expect(es.subject).toBe("Resumen diario de Plant 1: 3 vencidas, 2 vencen hoy, 12 abiertas");
    expect(es.text).toContain("\nÓrdenes de trabajo abiertas: 12\n");
    expect(es.text).toContain("\nÓrdenes preventivas generadas ayer: 0\n");
    expect(es.text).not.toContain("Abrir el panel");
    expect(telegramMessage("en", n, "https://plant.local:8434")).toBe(
      "Daily digest for Plant 1: 3 overdue, 2 due today, 12 open https://plant.local:8434/",
    );
    // without the site's name the line still says the counts
    const { site: _, ...noSite } = n.params;
    expect(notificationLine("en", "daily_digest", noSite)).toBe(
      "Daily digest: 3 overdue, 2 due today, 12 open",
    );
  });

  it("the daily digest says the checks asked by moment on one line with two counts, and only when one was asked (contracts §171.5)", () => {
    const n = {
      kind: "daily_digest" as const,
      entity: "site",
      entity_id: "S1",
      params: {
        site: "Plant 1",
        date: "2026-10-02",
        open: 1,
        checks_asked: 6,
        checks_missed: 2,
      } as Record<string, string | number>,
    };
    const lines = (locale: "en" | "es", params = n.params) =>
      emailMessage(locale, { ...n, params }, null).text.split("\n");
    expect(lines("en")).toContain("Checks asked since yesterday 7:00: 6 · not done in time: 2");
    expect(lines("es")).toContain(
      "Revisiones pedidas desde ayer a las 7:00: 6 · sin hacer a tiempo: 2",
    );
    // nothing asked: no line (a count of missed alone is no asked check)
    const none: Array<Record<string, string | number>> = [
      { ...n.params, checks_asked: 0 },
      { site: "Plant 1", date: "2026-10-02" },
    ];
    for (const params of none) {
      expect(lines("en", params).join("\n")).not.toContain("Checks asked");
    }
    // the numbers come from the params, strings or not
    expect(lines("en", { ...n.params, checks_asked: "3", checks_missed: "0" })).toContain(
      "Checks asked since yesterday 7:00: 3 · not done in time: 0",
    );
  });

  it("the daily digest says the washdowns on one line, and only when there was one (contracts §172.4)", () => {
    const n = {
      kind: "daily_digest" as const,
      entity: "site",
      entity_id: "S1",
      params: { site: "Plant 1", date: "2026-10-02", open: 1, washdowns: 5 } as Record<
        string,
        string | number
      >,
    };
    const lines = (locale: "en" | "es", params = n.params) =>
      emailMessage(locale, { ...n, params }, null).text.split("\n");
    expect(lines("en")).toContain("Washdowns since yesterday 7:00: 5");
    expect(lines("es")).toContain("Lavados desde ayer a las 7:00: 5");
    // it comes after the checks lines, before the dashboard link
    const en = lines("en", { ...n.params, checks_asked: 1, checks_missed: 0 });
    expect(en.indexOf("Washdowns since yesterday 7:00: 5")).toBeGreaterThan(
      en.indexOf("Checks asked since yesterday 7:00: 1 · not done in time: 0"),
    );
    // none: no line, whether the count is 0, "0" or missing (an old notification)
    const none: Array<Record<string, string | number>> = [
      { ...n.params, washdowns: 0 },
      { ...n.params, washdowns: "0" },
      { site: "Plant 1", date: "2026-10-02" },
    ];
    for (const params of none) {
      expect(lines("en", params).join("\n")).not.toContain("Washdowns");
      expect(lines("es", params).join("\n")).not.toContain("Lavados");
    }
    // the number comes from the params, a string or not
    expect(lines("en", { ...n.params, washdowns: "12" })).toContain(
      "Washdowns since yesterday 7:00: 12",
    );
  });

  it("says what the app says: the sentence with the optional part when it has a value", () => {
    const params = { number: "WO-7", title: "Belt torn" };
    expect(notificationLine("en", "wo_comment", { ...params, by: "Mia" })).toBe(
      "Mia commented on WO-7: Belt torn",
    );
    expect(notificationLine("en", "wo_comment", params)).toBe("New comment on WO-7: Belt torn");
    expect(notificationLine("es", "wo_comment", { ...params, by: " " })).toBe(
      "Nuevo comentario en WO-7: Belt torn",
    );
    expect(notificationLine("es", "request_rejected", { ...params, reason: "duplicada" })).toBe(
      "Su solicitud WO-7 fue rechazada: Belt torn (duplicada)",
    );
    expect(notificationLine("en", "request_rejected", params)).toBe(
      "Your request WO-7 was rejected: Belt torn",
    );
    expect(notificationLine("en", "wo_assigned", null)).toBe("— assigned to you: ");
    const limits = {
      number: "WO-13",
      title: "Heater temperature: 190 °C (limits 150–180 °C)",
      pm_number: "WO-12",
    };
    expect(notificationLine("en", "checklist_out_of_limits", limits)).toBe(
      "Out of limits on WO-12: Heater temperature: 190 °C (limits 150–180 °C) → WO-13",
    );
    expect(notificationLine("es", "checklist_out_of_limits", { ...limits, pm_number: null })).toBe(
      "Fuera de límites: Heater temperature: 190 °C (limits 150–180 °C) → WO-13",
    );
    // Contracts §48: a failed item's notice (`reason: "failed"`) says so and names the item and
    // the asset; without the asset's name the shorter sentence, without the PM number the
    // corrective's; another reason, or no item, falls back to the kind's own sentences.
    const failed = {
      number: "WO-13",
      title: "Failed: Guards closed — Sealer 1",
      item: "Guards closed",
      asset: "Sealer 1",
      pm_number: "WO-12",
      reason: "failed",
    };
    expect(notificationLine("en", "checklist_out_of_limits", failed)).toBe(
      "Checklist item failed: Guards closed on Sealer 1 (WO-12)",
    );
    expect(notificationLine("es", "checklist_out_of_limits", failed)).toBe(
      "Punto de la lista fallido: Guards closed en Sealer 1 (WO-12)",
    );
    expect(notificationLine("en", "checklist_out_of_limits", { ...failed, asset: null })).toBe(
      "Checklist item failed: Guards closed (WO-12)",
    );
    expect(
      notificationLine("es", "checklist_out_of_limits", {
        ...failed,
        asset: null,
        pm_number: null,
      }),
    ).toBe("Punto de la lista fallido: Guards closed → WO-13");
    expect(notificationLine("en", "checklist_out_of_limits", { ...failed, item: null })).toBe(
      "Out of limits on WO-12: Failed: Guards closed — Sealer 1 → WO-13",
    );
    expect(notificationLine("en", "checklist_out_of_limits", { ...failed, reason: "other" })).toBe(
      "Out of limits on WO-12: Failed: Guards closed — Sealer 1 → WO-13",
    );
    expect(
      telegramMessage(
        "en",
        { kind: "checklist_out_of_limits", entity: "work_order", entity_id: "W2", params: failed },
        "https://192.168.1.44:8434",
      ),
    ).toBe(
      "Checklist item failed: Guards closed on Sealer 1 (WO-12) https://192.168.1.44:8434/work-orders/W2",
    );
    expect(
      telegramMessage(
        "es",
        { kind: "wo_assigned", entity: "work_order", entity_id: "W1", params },
        "https://192.168.1.44:8434/",
      ),
    ).toBe("Se le asignó WO-7: Belt torn https://192.168.1.44:8434/work-orders/W1");
    // Contracts §36: the stock alerts name the part (number = code, title = name) and the stock
    const low = { number: "P-0007", title: "Bearing 6205", stock: "1", minimum: "4", unit: "pc" };
    expect(notificationLine("en", "stock_low", low)).toBe(
      "P-0007 Bearing 6205 is below its minimum: 1 of 4 in stock",
    );
    expect(notificationLine("es", "stock_low", { ...low, minimum: null })).toBe(
      "P-0007 Bearing 6205 está por debajo de su mínimo: quedan 1",
    );
    // Contracts §72.1: with a maximum, how many to order to reach it
    expect(notificationLine("en", "stock_low", { ...low, maximum: "10", reorder: "9" })).toBe(
      "P-0007 Bearing 6205 is below its minimum: 1 of 4 in stock. Order 9 to reach the maximum.",
    );
    expect(notificationLine("es", "stock_low", { ...low, maximum: "10", reorder: "9" })).toBe(
      "P-0007 Bearing 6205 está por debajo de su mínimo: 1 de 4 en existencia. Pida 9 para llegar al máximo.",
    );
    const negative = { number: "P-0007", title: "Bearing 6205", stock: "-1", wo_number: "WO-9" };
    expect(notificationLine("en", "stock_negative", negative)).toBe(
      "Stock of P-0007 Bearing 6205 is -1 after WO-9",
    );
    expect(notificationLine("en", "stock_negative", { ...negative, wo_number: null })).toBe(
      "Stock of P-0007 Bearing 6205 is -1",
    );
    expect(
      telegramMessage(
        "en",
        { kind: "stock_negative", entity: "part", entity_id: "P1", params: negative },
        "https://192.168.1.44:8434",
      ),
    ).toBe("Stock of P-0007 Bearing 6205 is -1 after WO-9 https://192.168.1.44:8434/parts/P1");
    expect(linkedText("en", "Tom Tech")).toBe("Linked to LineKeeper Up as Tom Tech.");
    expect(linkedText("es", "Tom Tech")).toBe("Vinculado a LineKeeper Up como Tom Tech.");
    expect(unknownCodeText("es")).toContain("Mis notificaciones → Conectar Telegram");
  });

  it("the bot's answers to a writing chat (contracts §159.8) exist in both languages with the same placeholders", () => {
    const names = Object.keys(NOTIFY_TEXTS.en.bot);
    expect(names.length).toBeGreaterThan(20);
    const args = (t: readonly (string | { readonly arg: string })[]) =>
      t.flatMap((p) => (typeof p === "string" ? [] : [p.arg])).sort();
    for (const name of names) {
      const en = NOTIFY_TEXTS.en.bot[name as keyof typeof NOTIFY_TEXTS.en.bot];
      const es = NOTIFY_TEXTS.es.bot[name as keyof typeof NOTIFY_TEXTS.es.bot];
      expect(en.length, name).toBeGreaterThan(0);
      expect(args(es), name).toEqual(args(en));
    }
    expect(botText("en", "request_created", { number: "REQ-5", asset: "A-0042 Press 3" })).toBe(
      "Request REQ-5 created for A-0042 Press 3.",
    );
    expect(botText("es", "request_created", { number: "REQ-5", asset: "A-0042 Press 3" })).toBe(
      "Solicitud REQ-5 creada para A-0042 Press 3.",
    );
    expect(botText("es", "help")).toContain("Escríbame en este chat");
  });
});

/** Contracts §159.8: the bot's answers to a writing chat, one sample sentence per name. */
const BOT_SAMPLE: Record<string, string> = {
  // Contracts §162.1: `/start <code>` written in a group.
  private_only: "Open a private chat.",
  help: "Write to me.",
  not_linked: "Not linked.",
  shared_chat: "Shared chat.",
  no_access: "No access.",
  slow_down: "Slow down.",
  unsupported: "Text and photos only.",
  which_machine: "Which machine? Tap one.",
  which_machine_none: "Which machine? Send a code.",
  no_such_machine: "No machine {code}.",
  need_details: "What is wrong with {asset}?",
  default_title: "From Telegram",
  request_created: "Request {number} for {asset}.",
  photo_not_attached: "Photo not attached.",
  comment_added: "Comment on {number}.",
  photo_added: "Photo on {number}.",
  work_order_done: "{number} done.",
  not_assigned: "{number} is not yours.",
  already_done: "{number} was done.",
  done_hint: "Reply done.",
  not_allowed: "Not allowed.",
  not_accepted: "Not accepted.",
  photo_too_big: "Over {max} MB.",
  photo_wrong_type: "Photos only.",
  photo_failed: "No photo.",
  record_gone: "Record gone.",
  choice_expired: "Choice expired.",
};

/** Contracts §116.12: one sentence per webhook line name, using the name's anchors only. */
const WEBHOOK_SAMPLE: Record<string, string> = {
  "work_order.created": "New work order {number}: {title}",
  "work_order.status_changed": "{number} {title}: {from} → {to}",
  "work_order.done": "Done {number}: {title}",
  "request.created": "New request {number}: {title}",
  "request.accepted": "Accepted {number}: {title}",
  "request.rejected": "Rejected {number}: {title}",
  "purchase_order.submitted": "{number} submitted",
  "purchase_order.approved": "{number} approved",
  "purchase_order.sent": "{number} sent",
  "purchase_order.received": "{number} received",
  "part.below_min": "{title} low: {stock} of {minimum}",
  "downtime.started": "{asset} stopped",
  "downtime.ended": "{asset} runs",
  "asset.created": "New asset {title}",
  "meter.reading": "{meter}: {value}",
  test: "Test of {name}",
  open: "Open",
};

/** Contracts §121.11: the second factor's security messages, one sample sentence per name. */
const FACTOR_SAMPLE: Record<string, string> = {
  on_subject: "Two-step is on",
  on_body: "{name}, set up on {when} from {ip}.",
  off_subject: "Two-step is off",
  off_self_body: "{name}, turned off on {when}.",
  off_admin_body: "{name}, {admin} reset it on {when}.",
  locked_subject: "Two-step codes are blocked",
  locked_body: "{name}, blocked on {when} from {ip}.",
  failed_subject: "A wrong code",
  failed_body: "{name}, a wrong code on {when} from {ip}.",
  codes_subject: "New recovery codes",
  codes_body: "{name}, new codes on {when}.",
  signed_out: "Other devices were signed out.",
  recovery_subject: "A recovery code was used",
  recovery_body: "{name}, used on {when} from {ip}; {left} left.",
  sign_in_subject: "New sign-in",
  sign_in_body: "{name}, {device} on {when} from {ip}.",
  not_you: "Not you? Tell an administrator.",
  passkey_subject: "A passkey was added",
  passkey_body: "{name}, passkey {passkey} added on {when} from {ip}.",
  passkey_not_you: "Not you? Remove it.",
};

/** A small catalog pair in the shape lingui writes, with the tagged entries the table needs. */
function catalogs(over: { es?: Partial<Record<string, string>>; extra?: string } = {}) {
  const entry = (comment: string, msgid: string, msgstr: string) =>
    `#. ${comment}\n#: src/lib/notifications.tsx\nmsgid ${JSON.stringify(msgid)}\nmsgstr ${JSON.stringify(msgstr)}\n`;
  const en: Record<string, string> = {
    "notification:wo_done": "{number} is done: {title}",
    "notification:wo_comment": "{by} commented on {number}: {title}",
    "telegram:linked": "Linked as {name}.",
    "telegram:unknown_code": "Expired.",
    "email:signoff": "Sent by LK Up.",
    "email:test_subject": "Test",
    "email:test_body": "It works.",
    "email:reset_subject": "Reset",
    "email:reset_body": "{name}, open the link:",
    "email:reset_ignore": "Not you? Ignore it.",
    // Contracts §107.3: the requester's survey message.
    "email:survey_subject": "Did it help?",
    "email:survey_body": "{request} {title} ({wo}): did it help?",
    "email:survey_note": "Once, for 14 days.",
    "device:phone": "phone",
    "device:browser": "browser",
    "device:station": "station",
    // Contracts §73.1: the digest email's lines.
    "email:digest_open": "Open: {n}",
    "email:digest_overdue": "Late: {n}",
    "email:digest_due_today": "Today: {n}",
    "email:digest_done_yesterday": "Done: {n}",
    "email:digest_new_requests": "Requests: {n}",
    "email:digest_parts_low": "Parts: {n}",
    "email:digest_pm_generated": "PM: {n}",
    "email:digest_warranties_ending": "Warranties: {n}",
    // Contracts §110.6: vendor documents expiring and tools overdue.
    "email:digest_vendor_docs_expiring": "Documents: {n}",
    "email:digest_tools_overdue": "Tools: {n}",
    // Contracts §169.3: the floor.
    "email:digest_remarks_new": "Remarks: {n}",
    "email:digest_remarks_seen": "Seen: {n}",
    "email:digest_remarks_fixed": "Fixed: {n}",
    "email:digest_quick_fixes": "Quick: {n}",
    "email:digest_quick_fix_minutes": "Quick minutes: {n}",
    "email:digest_floor_remarks": "Floor: {n}",
    // Contracts §170.5: the operators' checks.
    "email:digest_checks": "Checks done: {n}",
    "email:digest_checks_no": "No answers: {n}",
    // Contracts §171.5: the checks asked by moment, one line with two counts.
    "email:digest_checks_asked": "Asked: {asked} · missed: {missed}",
    // Contracts §172.4: the washdowns.
    "email:digest_washdowns": "Washed: {n}",
    "email:digest_dashboard": "Dashboard:",
    ...Object.fromEntries(
      Object.entries(FACTOR_SAMPLE).map(([name, text]) => [`email:factor_${name}`, text]),
    ),
    ...Object.fromEntries(
      Object.entries(BOT_SAMPLE).map(([name, text]) => [`telegram:${name}`, text]),
    ),
    // Contracts §110.5: a contractor of a link by name.
    "actor:contractor": "{name} (contractor link)",
    // Contracts §116.12: the webhook lines, one sentence per name on its anchors.
    ...Object.fromEntries(
      Object.entries(WEBHOOK_SAMPLE).map(([name, text]) => [`webhook:${name}`, text]),
    ),
  };
  const es: Record<string, string> = {
    "{number} is done: {title}": "{number} está terminada: {title}",
    "{by} commented on {number}: {title}": "{by} comentó en {number}: {title}",
    "New comment on {number}: {title}": "Nuevo comentario en {number}: {title}",
    "Linked as {name}.": "Vinculado como {name}.",
    "Expired.": "Vencido.",
    "Sent by LK Up.": "Enviado por LK Up.",
    Test: "Prueba",
    "It works.": "Funciona.",
    Reset: "Restablecer",
    "{name}, open the link:": "{name}, abra el enlace:",
    "Not you? Ignore it.": "¿No fue usted? Ignórelo.",
    "Did it help?": "¿Sirvió?",
    "{request} {title} ({wo}): did it help?": "{request} {title} ({wo}): ¿sirvió?",
    "Once, for 14 days.": "Una vez, 14 días.",
    phone: "teléfono",
    browser: "navegador",
    station: "estación",
    "Open: {n}": "Abiertas: {n}",
    "Late: {n}": "Vencidas: {n}",
    "Today: {n}": "Hoy: {n}",
    "Done: {n}": "Hechas: {n}",
    "Requests: {n}": "Solicitudes: {n}",
    "Parts: {n}": "Repuestos: {n}",
    "PM: {n}": "PM: {n}",
    "Warranties: {n}": "Garantías: {n}",
    "Documents: {n}": "Documentos: {n}",
    "Tools: {n}": "Herramientas: {n}",
    "Remarks: {n}": "Observaciones: {n}",
    "Seen: {n}": "Vistas: {n}",
    "Fixed: {n}": "Arregladas: {n}",
    "Quick: {n}": "Rápidos: {n}",
    "Quick minutes: {n}": "Minutos rápidos: {n}",
    "Floor: {n}": "Planta: {n}",
    "Checks done: {n}": "Revisiones hechas: {n}",
    "No answers: {n}": "Respuestas No: {n}",
    "Asked: {asked} · missed: {missed}": "Pedidas: {asked} · sin hacer: {missed}",
    "Washed: {n}": "Lavados: {n}",
    "{name} (contractor link)": "{name} (enlace de contratista)",
    "Dashboard:": "Panel:",
    ...Object.fromEntries(Object.values(WEBHOOK_SAMPLE).map((text) => [text, `ES ${text}`])),
    ...Object.fromEntries(Object.values(FACTOR_SAMPLE).map((text) => [text, `ES ${text}`])),
    ...Object.fromEntries(Object.values(BOT_SAMPLE).map((text) => [text, `ES ${text}`])),
    ...over.es,
  };
  const head = 'msgid ""\nmsgstr ""\n"Language: xx\\n"\n';
  const build = (locale: "en" | "es") =>
    [
      head,
      ...Object.entries(en).map(([c, m]) => entry(c, m, locale === "en" ? m : (es[m] ?? ""))),
      entry(
        "notification:wo_comment",
        "New comment on {number}: {title}",
        locale === "en"
          ? "New comment on {number}: {title}"
          : (es["New comment on {number}: {title}"] ?? ""),
      ),
      over.extra ?? "",
    ].join("\n");
  return { en: parsePo(build("en")), es: parsePo(build("es")) };
}

describe("tools/telegram-texts.ts", () => {
  it("reads .po files: multi-line strings, escapes, contexts, comments; obsolete entries left out", () => {
    const po = [
      'msgid ""',
      'msgstr ""',
      '"Language: es\\n"',
      "",
      "#. notification:wo_done",
      "#. placeholder {0}: n.title",
      "#: src/a.tsx",
      'msgctxt "counter"',
      'msgid ""',
      '"A long "',
      '"message with \\"quotes\\", a back\\\\slash"',
      '"\\tand a tab"',
      'msgstr "Un mensaje"',
      "",
      "#: src/b.tsx",
      '#~ msgid "Gone"',
      '#~ msgstr "Ido"',
      "",
      'msgid "Empty"',
      'msgstr ""',
      "",
    ].join("\r\n");
    const entries = parsePo(po);
    expect(entries).toEqual<PoEntry[]>([
      { msgctxt: null, msgid: "", msgstr: "Language: es\n", comments: [] },
      {
        msgctxt: "counter",
        msgid: 'A long message with "quotes", a back\\slash\tand a tab',
        msgstr: "Un mensaje",
        comments: ["notification:wo_done", "placeholder {0}: n.title"],
      },
      { msgctxt: null, msgid: "Empty", msgstr: "", comments: [] },
    ]);
    expect(() => parsePo('msgid "x"\nnonsense')).toThrow(/cannot read line/);
  });

  it("turns lingui ICU into parts: placeholders, '' and quoted braces; plural and select are refused", () => {
    expect(parseMessage("{number} is done: {title}", "t")).toEqual([
      { arg: "number" },
      " is done: ",
      { arg: "title" },
    ]);
    expect(parseMessage("Default WO-'{n}', it''s {  x }", "t")).toEqual([
      "Default WO-{n}, it's ",
      { arg: "x" },
    ]);
    expect(parseMessage("l'usine '{a}'' b}'", "t")).toEqual(["l'usine {a}' b}"]);
    expect(() => parseMessage("{n, plural, one {# day} other {# days}}", "t")).toThrow(
      /only plain \{name\} placeholders/,
    );
    expect(() => parseMessage("{kind, select, a {A} other {B}}", "t")).toThrow();
    expect(() => parseMessage("oops}", "t")).toThrow(/unbalanced/);
    expect(() => parseMessage("{open", "t")).toThrow();
  });

  it("builds the table: sentences with more placeholders first, Spanish aligned with English", () => {
    const table = buildTable(catalogs());
    expect(table.en.notifications.wo_comment).toEqual([
      [{ arg: "by" }, " commented on ", { arg: "number" }, ": ", { arg: "title" }],
      ["New comment on ", { arg: "number" }, ": ", { arg: "title" }],
    ]);
    expect(table.es.notifications.wo_comment?.[1]).toEqual([
      "Nuevo comentario en ",
      { arg: "number" },
      ": ",
      { arg: "title" },
    ]);
    expect(table.es.linked).toEqual(["Vinculado como ", { arg: "name" }, "."]);
    expect(table.es.email_signoff).toEqual(["Enviado por LK Up."]);
    expect(table.en.email_test_subject).toEqual(["Test"]);
    expect(Object.keys(table.en.notifications)).toEqual(["wo_comment", "wo_done"]);
    // contracts §47: the device words
    expect(table.es.device).toEqual({
      phone: ["teléfono"],
      browser: ["navegador"],
      station: ["estación"],
    });
    // the rendering is deterministic: the same catalogs give the same file
    expect(renderTable(buildTable(catalogs()))).toBe(renderTable(table));
  });

  it("a variant [param=value] (contracts §48) is its own group, tried before the kind's own sentences", () => {
    const variant =
      '#. notification:wo_done[reason=failed]\nmsgid "{title} failed on {number}"\nmsgstr "{title} failed on {number}"\n';
    const table = buildTable(catalogs({ extra: variant }));
    expect(table.en.variants).toEqual({
      wo_done: [
        {
          param: "reason",
          value: "failed",
          templates: [[{ arg: "title" }, " failed on ", { arg: "number" }]],
        },
      ],
    });
    // the test catalog's Spanish of the extra entry is the English line itself
    expect(table.es.variants.wo_done?.[0]?.templates).toEqual([
      [{ arg: "title" }, " failed on ", { arg: "number" }],
    ]);
    // the kind's own sentences are untouched; a catalog without variants renders an empty map
    expect(table.en.notifications.wo_done).toEqual([
      [{ arg: "number" }, " is done: ", { arg: "title" }],
    ]);
    expect(buildTable(catalogs()).en.variants).toEqual({});
    expect(renderTable(table)).toContain('param: "reason"');
    expect(renderTable(table)).toBe(renderTable(buildTable(catalogs({ extra: variant }))));
    // a variant is not the kind's own sentence: the kind still needs one with only number and title
    const onlyVariant =
      '#. notification:wo_overdue[reason=failed]\nmsgid "{number} {title}"\nmsgstr "{number} {title}"\n';
    expect(() => buildTable(catalogs({ extra: onlyVariant }))).toThrow(
      /wo_overdue has no sentence with only \{number\} and \{title\}/,
    );
    // only a notification kind has variants
    expect(() =>
      buildTable(
        catalogs({
          extra: '#. telegram:linked[reason=failed]\nmsgid "Hi {name}"\nmsgstr "Hi {name}"\n',
        }),
      ),
    ).toThrow(/only a notification kind has variants/);
  });

  it("refuses what the server could not say right", () => {
    // a Spanish sentence not translated yet
    expect(() => buildTable(catalogs({ es: { "Expired.": "" } }))).toThrow(
      /es telegram:unknown_code: no translation/,
    );
    // other placeholders in the translation
    expect(() =>
      buildTable(catalogs({ es: { "{number} is done: {title}": "{number} está terminada" } })),
    ).toThrow(/other placeholders/);
    // a placeholder the server does not fill
    const unknownArg =
      '#. notification:wo_done\nmsgid "{number} for {who}"\nmsgstr "{number} for {who}"\n';
    expect(() => buildTable(catalogs({ extra: unknownArg }))).toThrow(
      /unknown placeholder \{who\}/,
    );
    // a kind whose every sentence needs an optional value
    const onlyBy =
      '#. notification:wo_overdue\nmsgid "{by}: {number} {title}"\nmsgstr "{by}: {number} {title}"\n';
    expect(() => buildTable(catalogs({ extra: onlyBy }))).toThrow(
      /wo_overdue has no sentence with only \{number\} and \{title\}/,
    );
    // a bot text nobody knows
    expect(() =>
      buildTable(catalogs({ extra: '#. telegram:hello\nmsgid "Hi"\nmsgstr "Hi"\n' })),
    ).toThrow(/unknown bot text telegram:hello/);
    expect(() =>
      buildTable(catalogs({ extra: '#. email:footer\nmsgid "Bye"\nmsgstr "Bye"\n' })),
    ).toThrow(/unknown email text email:footer/);
    // an email text missing in Spanish
    expect(() => buildTable(catalogs({ es: { "It works.": "" } }))).toThrow(
      /es email:test_body: no translation/,
    );
    // contracts §47: a device kind nobody knows; a pending device must always have `{name}`
    expect(() =>
      buildTable(catalogs({ extra: '#. device:toaster\nmsgid "toaster"\nmsgstr "toaster"\n' })),
    ).toThrow(/unknown device kind device:toaster/);
    const onlyIp =
      '#. notification:device_pending\nmsgid "{name} from {ip}"\nmsgstr "{name} from {ip}"\n';
    expect(() => buildTable(catalogs({ extra: onlyIp }))).toThrow(
      /device_pending has no sentence with only \{name\}/,
    );
    const withName =
      '#. notification:device_pending\nmsgid "New: {name}"\nmsgstr "Nuevo: {name}"\n';
    expect(buildTable(catalogs({ extra: withName })).es.notifications.device_pending).toEqual([
      ["Nuevo: ", { arg: "name" }],
    ]);
  });
});

describe("the notification tails (contracts §110)", () => {
  it("a PO waiting for approval and a server draft, in both languages, opening the PO", () => {
    const asked = { number: "PO-7", vendor: "Valley Supply", by: "Tom" };
    expect(notificationLine("en", "po_approval_requested", asked)).toBe(
      "Tom asks to approve PO-7 for Valley Supply",
    );
    expect(notificationLine("es", "po_approval_requested", asked)).toBe(
      "Tom pide aprobar PO-7 de Valley Supply",
    );
    expect(notificationLine("en", "po_approval_requested", { ...asked, by: null })).toBe(
      "PO-7 for Valley Supply is waiting for approval",
    );
    expect(notificationLine("en", "po_approval_requested", { number: "PO-7" })).toBe(
      "PO-7 is waiting for approval",
    );
    expect(notificationLine("en", "po_drafted", { number: "PO-8", vendor: "World" })).toBe(
      "The server drafted PO-8 for World",
    );
    expect(notificationLine("es", "po_drafted", { number: "PO-8" })).toBe(
      "El servidor preparó el borrador PO-8",
    );
    expect(recordPath("purchase_order", "P1")).toBe("/purchase-orders/P1");
    // §114.1: the decision, for the person who asked, in both languages
    const approved = { number: "PO-7", vendor: "Valley Supply", by: "Mia" };
    expect(notificationLine("en", "po_approved", approved)).toBe(
      "Mia approved PO-7 for Valley Supply",
    );
    expect(notificationLine("es", "po_approved", approved)).toBe(
      "Mia aprobó PO-7 de Valley Supply",
    );
    expect(notificationLine("en", "po_approved", { ...approved, by: null })).toBe(
      "PO-7 for Valley Supply was approved",
    );
    expect(notificationLine("en", "po_approved", { number: "PO-7" })).toBe("PO-7 was approved");
    const rejected = { ...approved, reason: "Ask for a better price" };
    expect(notificationLine("en", "po_rejected", rejected)).toBe(
      "Mia rejected PO-7 for Valley Supply: Ask for a better price",
    );
    expect(notificationLine("es", "po_rejected", rejected)).toBe(
      "Mia rechazó PO-7 de Valley Supply: Ask for a better price",
    );
    expect(notificationLine("en", "po_rejected", { ...rejected, reason: null })).toBe(
      "Mia rejected PO-7 for Valley Supply",
    );
    expect(notificationLine("es", "po_rejected", { number: "PO-7", vendor: "Valley Supply" })).toBe(
      "PO-7 de Valley Supply fue rechazada",
    );
    expect(notificationLine("en", "po_rejected", { number: "PO-7" })).toBe("PO-7 was rejected");
    // §110.9: a vendor document reminder's link opens the vendor (it opened a work order before)
    expect(recordPath("vendor", "V1")).toBe("/settings/vendors/V1");
    const n = {
      kind: "po_drafted" as const,
      entity: "purchase_order",
      entity_id: "P1",
      params: { number: "PO-8", vendor: "World" },
    };
    expect(telegramMessage("en", n, "https://plant.local:8434")).toBe(
      "The server drafted PO-8 for World https://plant.local:8434/purchase-orders/P1",
    );
  });

  it("a paused webhook says its name in both languages and opens its page in Settings (contracts §116.11)", () => {
    expect(notificationLine("en", "webhook_paused", { name: "ERP" })).toBe(
      "Webhook ERP was paused: its deliveries keep failing",
    );
    expect(notificationLine("es", "webhook_paused", { name: "ERP" })).toBe(
      "El webhook ERP se pausó: sus envíos siguen fallando",
    );
    expect(recordPath("webhook", "W1")).toBe("/settings/webhooks/W1");
    const n = {
      kind: "webhook_paused" as const,
      entity: "webhook",
      entity_id: "W1",
      params: { name: "ERP" },
    };
    expect(telegramMessage("en", n, "https://plant.local:8434")).toBe(
      "Webhook ERP was paused: its deliveries keep failing https://plant.local:8434/settings/webhooks/W1",
    );
  });

  it("a rule's notice: a sentence per line in both languages, with the note after « — » and without it; the pause per reason (contracts §119.22)", () => {
    const base = {
      rule: "Route requests",
      number: "REQ-7",
      title: "Sparks from the panel",
      asset: "A-1 Press 1",
      minutes: 30,
      to: "in_progress",
    };
    // line → [EN, ES]: the table of §119.22 with the values above
    const expected: Record<(typeof AUTOMATION_LINES)[number], [string, string]> = {
      request_created: [
        "Route requests: new request REQ-7: Sparks from the panel",
        "Route requests: nueva solicitud REQ-7: Sparks from the panel",
      ],
      work_order_created: [
        "Route requests: new work order REQ-7: Sparks from the panel",
        "Route requests: nueva orden de trabajo REQ-7: Sparks from the panel",
      ],
      work_order_status_changed: [
        "Route requests: REQ-7 Sparks from the panel is now In progress",
        "Route requests: REQ-7 Sparks from the panel ahora está En curso",
      ],
      work_order_done: [
        "Route requests: REQ-7 is done: Sparks from the panel",
        "Route requests: REQ-7 está terminada: Sparks from the panel",
      ],
      downtime_started: [
        "Route requests: A-1 Press 1 stopped",
        "Route requests: A-1 Press 1 se detuvo",
      ],
      downtime_ended: [
        "Route requests: A-1 Press 1 is running again",
        "Route requests: A-1 Press 1 vuelve a funcionar",
      ],
      part_below_min: [
        "Route requests: Sparks from the panel is below its minimum",
        "Route requests: Sparks from the panel está por debajo de su mínimo",
      ],
      request_new: [
        "Route requests: request REQ-7 has waited 30 min: Sparks from the panel",
        "Route requests: la solicitud REQ-7 lleva 30 min esperando: Sparks from the panel",
      ],
      work_order_unassigned: [
        "Route requests: REQ-7 has had no assignee for 30 min: Sparks from the panel",
        "Route requests: REQ-7 lleva 30 min sin responsable: Sparks from the panel",
      ],
      work_order_not_started: [
        "Route requests: REQ-7 has not been started for 30 min: Sparks from the panel",
        "Route requests: REQ-7 lleva 30 min sin empezar: Sparks from the panel",
      ],
      work_order_on_hold: [
        "Route requests: REQ-7 has been on hold for 30 min: Sparks from the panel",
        "Route requests: REQ-7 lleva 30 min en espera: Sparks from the panel",
      ],
      work_order_overdue: [
        "Route requests: REQ-7 is 30 min past due: Sparks from the panel",
        "Route requests: REQ-7 lleva 30 min vencida: Sparks from the panel",
      ],
      downtime_running: [
        "Route requests: A-1 Press 1 has been down for 30 min",
        "Route requests: A-1 Press 1 lleva 30 min detenido",
      ],
      purchase_order_submitted: [
        "Route requests: REQ-7 has waited 30 min for approval",
        "Route requests: REQ-7 lleva 30 min esperando aprobación",
      ],
    };
    expect(Object.keys(expected).sort()).toEqual([...AUTOMATION_LINES].sort());
    for (const line of AUTOMATION_LINES) {
      const [en, es] = expected[line];
      for (const [locale, sentence] of [
        ["en", en],
        ["es", es],
      ] as const) {
        // without a note the sentence alone; with one, « — <note>» (the note is already filled)
        expect(notificationLine(locale, "automation_notice", { ...base, line, note: null })).toBe(
          sentence,
        );
        expect(
          notificationLine(locale, "automation_notice", { ...base, line, note: "Look at it" }),
        ).toBe(`${sentence} — Look at it`);
      }
    }
    // a line this table does not know, or a value a sentence needs but the notice lacks: the base lines
    expect(notificationLine("en", "automation_notice", { ...base, line: "from_the_future" })).toBe(
      "Route requests: REQ-7 Sparks from the panel",
    );
    expect(
      notificationLine("en", "automation_notice", {
        rule: "Route requests",
        title: "Sparks from the panel",
      }),
    ).toBe("Route requests: — Sparks from the panel");
    expect(
      notificationLine("es", "automation_notice", {
        ...base,
        line: "work_order_status_changed",
        to: null,
      }),
    ).toBe("Route requests: REQ-7 Sparks from the panel");
    expect(
      notificationLine("en", "automation_notice", {
        ...base,
        line: "downtime_started",
        asset: null,
      }),
    ).toBe("Route requests: REQ-7 Sparks from the panel");
    // a status without a word is said as it is
    expect(
      notificationLine("en", "automation_notice", {
        ...base,
        line: "work_order_status_changed",
        to: "archived",
      }),
    ).toBe("Route requests: REQ-7 Sparks from the panel is now archived");
    // the pause, per reason, and without one
    for (const [reason, en, es] of [
      [
        "failing",
        "Rule Escalate was switched off: its actions kept failing",
        "La regla Escalate se desactivó: sus acciones fallaban una y otra vez",
      ],
      [
        "flood",
        "Rule Escalate was switched off: it fired too often",
        "La regla Escalate se desactivó: se disparó demasiadas veces",
      ],
      [
        "owner",
        "Rule Escalate was switched off: the person who saved it can no longer make these changes",
        "La regla Escalate se desactivó: quien la guardó ya no puede hacer estos cambios",
      ],
    ] as const) {
      expect(notificationLine("en", "automation_paused", { name: "Escalate", reason })).toBe(en);
      expect(notificationLine("es", "automation_paused", { name: "Escalate", reason })).toBe(es);
    }
    expect(notificationLine("en", "automation_paused", { name: "Escalate" })).toBe(
      "Rule Escalate was switched off",
    );
    // the links: the rule's page for a pause, the record for a notice (a stop opens its asset)
    expect(recordPath("automation", "R1")).toBe("/settings/automations/R1");
    expect(
      telegramMessage(
        "en",
        {
          kind: "automation_paused",
          entity: "automation",
          entity_id: "R1",
          params: { name: "Escalate", reason: "flood" },
        },
        "https://plant.local:8434",
      ),
    ).toBe(
      "Rule Escalate was switched off: it fired too often https://plant.local:8434/settings/automations/R1",
    );
  });

  it("a tool overdue: the holder's line, the leads' line with the holder, never «—» without a code", () => {
    const tool = { number: "T-7", title: "Torque wrench", due_at: 1 };
    expect(notificationLine("en", "tool_overdue", tool)).toBe(
      "Tool T-7 Torque wrench is overdue: please check it in",
    );
    expect(notificationLine("en", "tool_overdue", { ...tool, name: "Ann" })).toBe(
      "Tool T-7 Torque wrench is overdue: Ann has it",
    );
    expect(notificationLine("es", "tool_overdue", { ...tool, name: "Ann" })).toBe(
      "La herramienta T-7 Torque wrench está atrasada: la tiene Ann",
    );
    expect(notificationLine("en", "tool_overdue", { title: "Torque wrench" })).toBe(
      "Tool Torque wrench is overdue: please check it in",
    );
    expect(notificationLine("es", "tool_overdue", { title: "Torque wrench", name: "Ann" })).toBe(
      "La herramienta Torque wrench está atrasada: la tiene Ann",
    );
  });

  it("a contractor is named «(contractor link)» in both languages; staff by name only", () => {
    const comment = { number: "WO-12", title: "Pump", by: "Acme Electric", by_kind: "contractor" };
    expect(notificationLine("en", "wo_comment", comment)).toBe(
      "Acme Electric (contractor link) commented on WO-12: Pump",
    );
    expect(notificationLine("es", "wo_comment", comment)).toBe(
      "Acme Electric (enlace de contratista) comentó en WO-12: Pump",
    );
    expect(notificationLine("en", "wo_comment", { ...comment, by_kind: null })).toBe(
      "Acme Electric commented on WO-12: Pump",
    );
    expect(notificationLine("en", "wo_done", comment)).toBe(
      "Acme Electric (contractor link) marked WO-12 done: Pump",
    );
    expect(notificationLine("en", "wo_done", { number: "WO-12", title: "Pump" })).toBe(
      "WO-12 is done: Pump",
    );
    // the mail templates (contracts §92) read the same decorated name
    expect(
      emailMessage(
        "en",
        { kind: "wo_comment", entity: "work_order", entity_id: "W", params: comment },
        null,
      ).subject,
    ).toBe("Acme Electric (contractor link) commented on WO-12: Pump");
  });

  it("a contractor's out-of-limits and failed-item answers name the contractor; a staff member's answer does not (contracts §114.5)", () => {
    const reading = {
      number: "WO-30",
      title: "Heater temperature: 190 °C (limits 150–180 °C)",
      pm_number: "WO-12",
    };
    const outside = { by: "Acme Electric", by_kind: "contractor" };
    expect(notificationLine("en", "checklist_out_of_limits", reading)).toBe(
      "Out of limits on WO-12: Heater temperature: 190 °C (limits 150–180 °C) → WO-30",
    );
    expect(notificationLine("en", "checklist_out_of_limits", { ...reading, ...outside })).toBe(
      "Acme Electric (contractor link) reported out of limits on WO-12: Heater temperature: 190 °C (limits 150–180 °C) → WO-30",
    );
    expect(notificationLine("es", "checklist_out_of_limits", { ...reading, ...outside })).toBe(
      "Acme Electric (enlace de contratista) informó fuera de límites en WO-12: Heater temperature: 190 °C (limits 150–180 °C) → WO-30",
    );
    expect(
      notificationLine("en", "checklist_out_of_limits", {
        ...outside,
        title: "Heater",
        number: "WO-30",
      }),
    ).toBe("Acme Electric (contractor link) reported out of limits: Heater → WO-30");
    const failed = {
      number: "WO-31",
      title: "Failed: Guards closed — Sealer 1",
      item: "Guards closed",
      asset: "Sealer 1",
      pm_number: "WO-12",
      reason: "failed",
    };
    expect(notificationLine("en", "checklist_out_of_limits", failed)).toBe(
      "Checklist item failed: Guards closed on Sealer 1 (WO-12)",
    );
    expect(notificationLine("en", "checklist_out_of_limits", { ...failed, ...outside })).toBe(
      "Acme Electric (contractor link) reported a failed checklist item: Guards closed on Sealer 1 (WO-12)",
    );
    expect(notificationLine("es", "checklist_out_of_limits", { ...failed, ...outside })).toBe(
      "Acme Electric (enlace de contratista) informó un punto de la lista fallido: Guards closed en Sealer 1 (WO-12)",
    );
    expect(
      notificationLine("en", "checklist_out_of_limits", {
        ...failed,
        ...outside,
        asset: null,
        pm_number: null,
      }),
    ).toBe(
      "Acme Electric (contractor link) reported a failed checklist item: Guards closed → WO-31",
    );
  });
});
