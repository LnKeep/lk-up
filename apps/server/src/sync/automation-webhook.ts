// The event of a `post_webhook` action (contracts §119.23): §116.6's envelope with the kind
// `automation.fired`. The action is the administrators' — a rule chose the webhook, so the webhook's
// `kinds` do not filter it (its `site_id` does) — and it adds no second way out of the server: the
// delivery is a row of `webhook_delivery`, posted by §116's pump with its signature, retries, pause
// and log (`WebhookService.enqueue`). This file only builds the envelope, from the run and the record
// as the server holds it when the action runs; the ids derive from the run, so a run executed again
// after a crash makes the same event and the same delivery.

import { AUTOMATION_TRIGGERS, SYSTEM_ACTOR_ID, WEBHOOK_BODY_MAX } from "@lkup/schema";
import type { EntityState } from "@lkup/sync";
import type { AutomationRunRow } from "./automations.ts";
import { recordPath } from "./notify-texts.ts";
import { derivedUlid, type PmStateView } from "./pm.ts";
import {
  bodyBytes,
  cleanRecord,
  peopleOf,
  type WebhookActor,
  type WebhookEvent,
} from "./webhook-events.ts";

/** The kind of a delivery a rule made: not a kind a webhook can ask for, so no `kinds` list holds it. */
export const AUTOMATION_FIRED_KIND = "automation.fired" as const;

/** The envelope of 116.6 for an automation: the triggering op's epoch and seq (null for a wait), no `changed`. */
export interface AutomationFiredEvent
  extends Omit<WebhookEvent, "kind" | "epoch" | "seq" | "changed"> {
  kind: typeof AUTOMATION_FIRED_KIND;
  epoch: string | null;
  seq: number | null;
  changed: null;
  detail: {
    rule: { id: string; name: string };
    /** The trigger's name: an event kind or a wait. */
    trigger: string;
    /** How long the record had waited (a wait), else null. */
    minutes: number | null;
    /** The id of the event that triggered the run (§116.6), null for a wait. */
    event_id: string | null;
  };
}

const SYSTEM: WebhookActor = { id: SYSTEM_ACTOR_ID, name: null, kind: "system" };

/** The id of the event action `index` of a run makes: derived from the run, so a re-run makes the same. */
export function automationEventId(run: Pick<AutomationRunRow, "id" | "created_at">, index: number) {
  return derivedUlid(run.created_at, `auto-event|${run.id}|${index}`);
}

/**
 * The page the event's link opens: the record's own, and a stop's asset (a stop has no page of its
 * own); null for a stop without an asset.
 */
function linkOf(entity: string, id: string, fields: Readonly<Record<string, unknown>>) {
  if (entity !== "downtime_event") return [entity, id] as const;
  return typeof fields.asset_id === "string" && fields.asset_id !== ""
    ? (["asset", fields.asset_id] as const)
    : null;
}

export interface AutomationEventInput {
  run: Pick<
    AutomationRunRow,
    | "id"
    | "created_at"
    | "rule_id"
    | "rule_name"
    | "trigger"
    | "source"
    | "epoch"
    | "seq"
    | "minutes"
    | "entity"
    | "site_id"
  >;
  /** The action's index in the run. */
  index: number;
  /** The record as the server holds it now. */
  record: Pick<Extract<EntityState, { cls: "editable" }>, "entity_id" | "fields">;
  store: PmStateView;
  /** `runtime.linkUrl()`, or null (then `url` is null). */
  linkUrl: string | null;
}

/** Whether the run came from a wait's timer (its `source` is the timer's id) and not from an event. */
const isWait = (trigger: string): boolean =>
  AUTOMATION_TRIGGERS.find((s) => s.name === trigger)?.kind === "wait";

export function automationFiredEvent(input: AutomationEventInput): AutomationFiredEvent {
  const { run, record, store } = input;
  const record_ = cleanRecord(run.entity, record.entity_id, record.fields);
  const link = linkOf(run.entity, record.entity_id, record.fields);
  const url =
    link && input.linkUrl
      ? `${input.linkUrl.replace(/\/+$/, "")}${recordPath(link[0], link[1])}`
      : null;
  const event: AutomationFiredEvent = {
    v: 1,
    id: automationEventId(run, input.index),
    kind: AUTOMATION_FIRED_KIND,
    at: new Date(run.created_at).toISOString(),
    epoch: run.epoch,
    seq: run.seq,
    site_id: run.site_id,
    entity: run.entity,
    actor: SYSTEM,
    record: record_,
    changed: null,
    detail: {
      rule: { id: run.rule_id, name: run.rule_name },
      trigger: run.trigger,
      minutes: run.minutes,
      event_id: isWait(run.trigger) ? null : run.source,
    },
    people: peopleOf(store, SYSTEM, record_),
    url,
  };
  if (bodyBytes(JSON.stringify(event)) <= WEBHOOK_BODY_MAX) return event;
  // As 116.6: over the limit the record shrinks to its id and number.
  const small = {
    id: record.entity_id,
    number: typeof record.fields.number === "string" ? record.fields.number : null,
  };
  return { ...event, record: small, people: peopleOf(store, SYSTEM, small), truncated: true };
}
