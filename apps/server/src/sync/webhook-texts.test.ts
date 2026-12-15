// Contracts §116.12: the lines of the Slack and Teams webhooks. Every kind, the test line and the
// «Open» label in English and Spanish, each sentence from its anchors alone, no placeholder left
// over, Slack's escaping, the Teams card, the frozen bodies of the three formats.

import { WEBHOOK_EVENT_KINDS } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import { NOTIFY_TEXTS } from "./notify-texts.gen.ts";
import { NOTIFY_LOCALES } from "./notify-texts.ts";
import { WEBHOOK_TEST_KIND, type WebhookEvent } from "./webhook-events.ts";
import {
  renderWebhookBody,
  slackBody,
  slackEscape,
  teamsBody,
  webhookLine,
  webhookOpenLabel,
} from "./webhook-texts.ts";

const ASSET = { id: "A1", code: "A-12", name: "Press 4" };

function event(
  kind: WebhookEvent["kind"],
  record: Record<string, unknown>,
  extra: Partial<WebhookEvent> = {},
): WebhookEvent {
  return {
    v: 1,
    id: "01K0000000000000000000EV01",
    kind,
    at: "2026-10-04T08:15:30.123Z",
    epoch: "01K00000000000000000000E01",
    seq: 12,
    site_id: "S1",
    entity: "work_order",
    actor: { id: "P1", name: "Tom Reyes", kind: "person" },
    record: { id: "R1", ...record },
    changed: null,
    detail: null,
    people: {},
    url: "https://cmms.plant.example/work-orders/R1",
    ...extra,
  };
}

/** One full event per kind: every value a line may use is present. */
const FULL: Record<(typeof WEBHOOK_EVENT_KINDS)[number], WebhookEvent> = {
  "work_order.created": event("work_order.created", { number: "WO-12", title: "Pump leaking" }),
  "work_order.status_changed": event(
    "work_order.status_changed",
    { number: "WO-12", title: "Pump leaking" },
    { changed: { status: ["open", "in_progress"] } },
  ),
  "work_order.done": event(
    "work_order.done",
    { number: "WO-12", title: "Pump leaking" },
    { changed: { status: ["in_progress", "done"] } },
  ),
  "request.created": event("request.created", { number: "REQ-3", title: "Door stuck" }),
  "request.accepted": event("request.accepted", { number: "REQ-3", title: "Door stuck" }),
  "request.rejected": event("request.rejected", { number: "REQ-3", title: "Door stuck" }),
  "purchase_order.submitted": event(
    "purchase_order.submitted",
    { number: "PO-7" },
    { detail: { vendor: { id: "V1", name: "Valley Supply" }, lines: [] } },
  ),
  "purchase_order.approved": event(
    "purchase_order.approved",
    { number: "PO-7" },
    { detail: { vendor: { id: "V1", name: "Valley Supply" }, lines: [] } },
  ),
  "purchase_order.sent": event(
    "purchase_order.sent",
    { number: "PO-7" },
    { detail: { vendor: { id: "V1", name: "Valley Supply" }, lines: [] } },
  ),
  "purchase_order.received": event(
    "purchase_order.received",
    { number: "PO-7" },
    { detail: { vendor: { id: "V1", name: "Valley Supply" }, lines: [] } },
  ),
  "part.below_min": event(
    "part.below_min",
    { code: "P-1", name: "Bearing" },
    { changed: { stock: [3, 2] }, detail: { min_qty: 5, unit: "pcs" } },
  ),
  "downtime.started": event("downtime.started", {}, { detail: { asset: ASSET } }),
  "downtime.ended": event("downtime.ended", {}, { detail: { asset: ASSET } }),
  "asset.created": event("asset.created", { code: "A-12", name: "Press 4" }),
  "meter.reading": event(
    "meter.reading",
    { value: 1204.5 },
    { detail: { meter: { id: "M1", name: "Hours", unit: "h" }, asset: ASSET } },
  ),
};

const EXPECTED_EN: Record<string, string> = {
  "work_order.created": "Tom Reyes created WO-12: Pump leaking",
  "work_order.status_changed": "WO-12 Pump leaking: Open → In progress",
  "work_order.done": "Tom Reyes finished WO-12: Pump leaking",
  "request.created": "New request REQ-3: Door stuck",
  "request.accepted": "Request REQ-3 accepted: Door stuck",
  "request.rejected": "Request REQ-3 rejected: Door stuck",
  "purchase_order.submitted": "PO-7 for Valley Supply was submitted",
  "purchase_order.approved": "PO-7 for Valley Supply was approved",
  "purchase_order.sent": "PO-7 was sent to Valley Supply",
  "purchase_order.received": "PO-7 from Valley Supply was received in full",
  "part.below_min": "P-1 Bearing is below its minimum: 2 pcs left, minimum 5 pcs",
  "downtime.started": "A-12 Press 4 stopped",
  "downtime.ended": "A-12 Press 4 is running again",
  "asset.created": "New asset A-12: Press 4",
  "meter.reading": "Hours on A-12 Press 4: 1204.5 h",
};

describe("the lines (contracts §116.12)", () => {
  it("every kind says its line in English from a full event", () => {
    for (const kind of WEBHOOK_EVENT_KINDS) {
      const line = webhookLine("en", FULL[kind], { siteName: null });
      expect(line, kind).toBe(EXPECTED_EN[kind]);
    }
  });

  it("every kind, the test line and «Open» exist in both languages and leave no placeholder", () => {
    for (const locale of NOTIFY_LOCALES) {
      const names = Object.keys(NOTIFY_TEXTS[locale].webhook).sort();
      expect(names, locale).toEqual([...WEBHOOK_EVENT_KINDS, "test", "open"].sort());
      for (const kind of WEBHOOK_EVENT_KINDS) {
        const line = webhookLine(locale, FULL[kind], { siteName: "Plant 1" });
        expect(line, `${locale} ${kind}`).not.toMatch(/[{}]/);
        expect(line.length, `${locale} ${kind}`).toBeGreaterThan(3);
      }
      const test = event(WEBHOOK_TEST_KIND, {}, { url: null });
      expect(webhookLine(locale, test, { siteName: null, webhookName: "ERP" })).toContain("ERP");
      expect(webhookLine(locale, test, { siteName: null, webhookName: "ERP" })).not.toMatch(/[{}]/);
      expect(webhookOpenLabel(locale).length).toBeGreaterThan(0);
    }
    expect(webhookOpenLabel("en")).toBe("Open");
    expect(webhookOpenLabel("es")).toBe("Abrir");
  });

  it("each kind's line stands on its anchors alone (§116.12): nothing else is needed", () => {
    const anchors: Array<[WebhookEvent, string, string]> = [
      [
        event(
          "work_order.created",
          { number: "WO-1", title: "t" },
          { actor: { id: "x", name: null, kind: "system" } },
        ),
        "New work order WO-1: t",
        "Nueva orden de trabajo WO-1: t",
      ],
      [
        event(
          "work_order.done",
          { number: "WO-1", title: "t" },
          { actor: { id: "x", name: null, kind: "system" } },
        ),
        "WO-1 is done: t",
        "WO-1 está terminada: t",
      ],
      [
        event("request.created", { number: "REQ-1", title: "t" }),
        "New request REQ-1: t",
        "Nueva solicitud REQ-1: t",
      ],
      [event("purchase_order.sent", { number: "PO-1" }), "PO-1 was sent", "PO-1 se envió"],
      [
        event("purchase_order.received", { number: "PO-1" }),
        "PO-1 was received in full",
        "PO-1 se recibió completa",
      ],
      [event("asset.created", { name: "Saw" }), "New asset Saw", "Nuevo activo Saw"],
      [
        event(
          "meter.reading",
          { value: 3 },
          { detail: { meter: { name: "Hours", unit: null }, asset: null } },
        ),
        "Hours: 3",
        "Hours: 3",
      ],
      [
        event(
          "part.below_min",
          { name: "Bearing" },
          { changed: { stock: [1, 0] }, detail: { min_qty: 2, unit: null } },
        ),
        "Bearing is below its minimum: 0 left, minimum 2",
        "Bearing está por debajo de su mínimo: quedan 0, mínimo 2",
      ],
    ];
    for (const [e, en, es] of anchors) {
      expect(webhookLine("en", e, { siteName: null }), e.kind).toBe(en);
      expect(webhookLine("es", e, { siteName: null }), e.kind).toBe(es);
    }
  });

  it("a request names the site when it is known; a contractor reads «(contractor link)»", () => {
    const e = event("request.created", { number: "REQ-3", title: "Door stuck" });
    expect(webhookLine("en", e, { siteName: "Plant 1" })).toBe(
      "New request REQ-3 at Plant 1: Door stuck",
    );
    expect(webhookLine("es", e, { siteName: "Planta 1" })).toBe(
      "Nueva solicitud REQ-3 en Planta 1: Door stuck",
    );
    const byContractor = event(
      "work_order.created",
      { number: "WO-9", title: "Fan" },
      { actor: { id: "C1", name: "Acme Electric", kind: "contractor" } },
    );
    expect(webhookLine("en", byContractor, { siteName: null })).toBe(
      "Acme Electric (contractor link) created WO-9: Fan",
    );
    expect(webhookLine("es", byContractor, { siteName: null })).toBe(
      "Acme Electric (enlace de contratista) creó WO-9: Fan",
    );
  });

  it("statuses are said in the line's language", () => {
    const e = FULL["work_order.status_changed"];
    expect(webhookLine("es", e, { siteName: null })).toBe("WO-12 Pump leaking: Abierta → En curso");
  });

  it("the test line names the webhook", () => {
    const e = event(WEBHOOK_TEST_KIND, {}, { url: null });
    expect(webhookLine("en", e, { siteName: null, webhookName: "ERP" })).toBe(
      "Test from LineKeeper Up: this channel will receive the events of ERP",
    );
    expect(webhookLine("es", e, { siteName: null, webhookName: "ERP" })).toBe(
      "Prueba de LineKeeper Up: este canal recibirá los eventos de ERP",
    );
  });
});

describe("Slack and Teams bodies (contracts §116.12)", () => {
  it("Slack: { text } with the escaped line and an Open link; no link without a URL", () => {
    expect(slackEscape("a & b <c> d")).toBe("a &amp; b &lt;c&gt; d");
    expect(JSON.parse(slackBody("Fan <1> & co", "https://x.example/w?a=1&b=2", "Open"))).toEqual({
      text: "Fan &lt;1&gt; &amp; co <https://x.example/w?a=1&amp;b=2|Open>",
    });
    expect(JSON.parse(slackBody("Fan", null, "Open"))).toEqual({ text: "Fan" });
  });

  it("Teams: an Adaptive Card message, actions only with a URL", () => {
    expect(JSON.parse(teamsBody("Fan stopped", "https://x.example/a", "Abrir"))).toEqual({
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.4",
            body: [
              {
                type: "RichTextBlock",
                inlines: [{ type: "TextRun", text: "Fan stopped" }],
              },
            ],
            actions: [{ type: "Action.OpenUrl", title: "Abrir", url: "https://x.example/a" }],
          },
        },
      ],
    });
    const bare = JSON.parse(teamsBody("Fan stopped", null, "Open"));
    expect(bare.attachments[0].content.actions).toBeUndefined();
  });

  it("Teams: the line is a TextRun in a RichTextBlock, never a TextBlock (which renders Markdown) (review L1)", () => {
    const hostile =
      "Leak [Re-sign in to LineKeeper](https://evil.example/login) **URGENT** <b>x</b> & `y`";
    const card = JSON.parse(teamsBody(hostile, "https://x.example/a", "Open"));
    const body = card.attachments[0].content.body;
    expect(body).toEqual([
      { type: "RichTextBlock", inlines: [{ type: "TextRun", text: hostile }] },
    ]);
    // The text is carried verbatim, as data of a TextRun, and no block of the card is a TextBlock.
    expect(JSON.stringify(card)).not.toContain('"TextBlock"');
    expect(body[0].inlines[0].text).toBe(hostile);
  });

  it("the three formats of one event, exactly", () => {
    const e = FULL["work_order.created"];
    expect(renderWebhookBody("json", "en", e, { siteName: null })).toBe(JSON.stringify(e));
    expect(JSON.parse(renderWebhookBody("slack", "en", e, { siteName: null }))).toEqual({
      text: "Tom Reyes created WO-12: Pump leaking <https://cmms.plant.example/work-orders/R1|Open>",
    });
    expect(JSON.parse(renderWebhookBody("teams", "es", e, { siteName: null }))).toMatchObject({
      type: "message",
      attachments: [
        {
          content: {
            body: [{ inlines: [{ text: "Tom Reyes creó WO-12: Pump leaking" }] }],
            actions: [{ title: "Abrir", url: "https://cmms.plant.example/work-orders/R1" }],
          },
        },
      ],
    });
  });
});
