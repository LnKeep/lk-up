// Wording for the history of a record (contracts §117.15): every column of the records a history
// shows has a label (a column without one would print its name in a line), every row that hangs
// under a record has a kind word, a request's and a purchase order's statuses have enum words —
// in English and in Spanish.

import { columnsOf, isSyncedEntity, PO_STATUSES, REQUEST_STATUSES } from "@lkup/schema";
import { cleanup, render } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { activateLocale } from "../i18n.ts";
import { useEntityKindLabel } from "../lib/attention-words.tsx";
import { useEnumLabels, useFieldLabels } from "../lib/field-labels.tsx";
import { createRig } from "./sync-rig.tsx";

/** The records of a history page and every row contracts §117.4 gathers under them. */
const HISTORY_ENTITIES = [
  "work_order",
  "request",
  "asset",
  "part",
  "pm_schedule",
  "procedure",
  "vendor",
  "purchase_order",
  "component_instance",
  "wo_status_transition",
  "checklist_result",
  "signature_proof",
  "labor_entry",
  "additional_cost",
  "approval",
  "scan_confirmation",
  "work_order_asset",
  "work_timer",
  "part_reservation",
  "inventory_movement",
  "comment",
  "attachment_link",
  "custom_field_value",
  "document_link",
  "wo_link",
  "purchase_order_line",
  "po_approval",
  "vendor_part",
  "vendor_document",
  "part_compatibility",
  "part_site_limits",
  "part_storeroom_limits",
  "request_feedback",
] as const;

/** Columns the history never prints: the stamps, the retract pointer, the sync bookkeeping. */
const NOT_PRINTED = new Set([
  "id",
  "created_at",
  "updated_at",
  "by",
  "at",
  "retracts",
  "deleted_at",
  "deleted_by",
  "_clocks",
  "_extra",
]);

interface Words {
  field: (name: string) => string;
  kind: (entity: string) => string;
  enumWord: (entity: string, field: string, value: string) => string;
}

async function wordsIn(locale: "en" | "es"): Promise<Words> {
  await activateLocale(locale);
  const rig = await createRig(locale === "en" ? 1 : 2);
  const out: Partial<Words> = {};
  function Probe() {
    out.field = useFieldLabels();
    out.kind = useEntityKindLabel();
    out.enumWord = useEnumLabels();
    return null;
  }
  render(
    <rig.App>
      <Probe />
    </rig.App>,
  );
  // Unmounted, so a later locale change cannot re-render the probe into these words.
  cleanup();
  return out as Words;
}

beforeEach(async () => {
  await activateLocale("en");
});

describe("labels for the history of a record (contracts §117.15)", () => {
  it("every column a history can show has a field label", async () => {
    const { field } = await wordsIn("en");
    const bare: string[] = [];
    for (const entity of HISTORY_ENTITIES) {
      expect(isSyncedEntity(entity), entity).toBe(true);
      for (const column of columnsOf(entity)) {
        if (NOT_PRINTED.has(column.name)) continue;
        if (field(column.name) === column.name) bare.push(`${entity}.${column.name}`);
      }
    }
    expect(bare).toEqual([]);
  });

  it("every row that hangs under a record has a kind word of its own", async () => {
    const { kind } = await wordsIn("en");
    const expected: Record<string, string> = {
      labor_entry: "Time entry",
      additional_cost: "Cost",
      approval: "Approval",
      po_approval: "Approval",
      scan_confirmation: "Scan",
      work_order_asset: "Round asset",
      work_timer: "Timer",
      part_reservation: "Reservation",
      signature_proof: "Password confirmation",
      wo_link: "Link",
      purchase_order_line: "Order line",
      request_feedback: "Feedback",
      part_compatibility: "Fits",
      part_site_limits: "Stock limits",
      part_storeroom_limits: "Stock limits",
      document_link: "Linked document",
      wo_status_transition: "Status history",
      checklist_result: "Checklist answer",
      comment: "Comment",
      attachment_link: "Attachment",
      custom_field_value: "Custom field value",
      inventory_movement: "Stock movement",
      vendor_part: "Vendor price",
      vendor_document: "Vendor document",
      purchase_order: "Purchase order",
      vendor: "Vendor",
    };
    for (const [entity, word] of Object.entries(expected)) expect(kind(entity), entity).toBe(word);
    // None of them falls back to its table name.
    for (const entity of HISTORY_ENTITIES) {
      expect(kind(entity).includes("_"), entity).toBe(false);
    }
  });

  it("a request's and a purchase order's statuses and a request's priority have words", async () => {
    const { enumWord } = await wordsIn("en");
    for (const status of REQUEST_STATUSES) {
      expect(enumWord("request", "status", status), status).not.toBe(status);
    }
    for (const status of PO_STATUSES) {
      expect(enumWord("purchase_order", "status", status), status).not.toBe(status);
    }
    for (const priority of ["low", "medium", "high", "critical"]) {
      expect(enumWord("request", "priority", priority), priority).not.toBe(priority);
    }
    expect(enumWord("request", "status", "new")).toBe("New");
    expect(enumWord("request", "priority", "high")).toBe("High");
    expect(enumWord("purchase_order", "status", "partly_received")).toBe("Partly received");
    // A value nobody labelled reads as itself.
    expect(enumWord("request", "status", "unheard-of")).toBe("unheard-of");
  });

  it("the new words are translated into Spanish", async () => {
    const en = await wordsIn("en");
    const es = await wordsIn("es");
    const newFields = [
      "auto",
      "contact",
      "count_id",
      "created_by",
      "custom_role_id",
      "decision",
      "estimate_min",
      "expected_on",
      "external_ref",
      "from_id",
      // contracts §122.10: the GL code of a category, an order line or a cost
      "gl_code_id",
      "helped",
      "import_file",
      "invoice_amount",
      "invoice_date",
      "invoice_no",
      "manual",
      "manufacturer_part_no",
      "meaning",
      "merged_into_id",
      "meter_due",
      "meter_interval",
      "meter_lead",
      "min_order_qty",
      "moment",
      "over_receipt",
      "po_line_id",
      "preferred",
      "proof_id",
      "purchase_order_id",
      "qty",
      "reject_reason",
      "reported_at",
      "reporter_contact",
      "reporter_id",
      "reporter_name",
      "require_scan",
      "sent_at",
      "service_contract",
      "skipped_reason",
      "source_sha",
      "team_id",
      "template_id",
      "to_id",
      "transfer_id",
      "triaged_at",
      "triaged_by",
      "unit_price",
      "vendor_id",
      "vendor_part_no",
      "via",
      "warranty_until",
      "website",
    ];
    const same: string[] = [];
    for (const name of newFields) if (es.field(name) === en.field(name)) same.push(name);
    expect(same).toEqual([]);
    const newKinds = [
      "labor_entry",
      "additional_cost",
      "scan_confirmation",
      "work_order_asset",
      "work_timer",
      "part_reservation",
      "signature_proof",
      "wo_link",
      "purchase_order_line",
      "request_feedback",
      "part_compatibility",
      "part_site_limits",
      "document_link",
      "purchase_order",
      "custom_role",
      // contracts §122: GL codes and a site's yearly budget
      "gl_code",
      "budget",
    ];
    const sameKinds = newKinds.filter((entity) => es.kind(entity) === en.kind(entity));
    expect(sameKinds).toEqual([]);
    expect(es.kind("labor_entry")).toBe("Registro de tiempo");
    expect(es.kind("part_reservation")).toBe("Reserva");
    expect(es.enumWord("request", "status", "new")).not.toBe("New");
    expect(es.enumWord("purchase_order", "status", "partly_received")).not.toBe("Partly received");
  });
});
