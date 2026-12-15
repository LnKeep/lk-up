// What the work-order screens share (plan 4.1, 5.8; contracts §19): the wording of statuses,
// priorities and hold reasons, the lamp tone of a status, the list order, and the name lookups
// for people and sites read from the replica.

import { useLingui } from "@lingui/react/macro";
import {
  type Actor,
  canWrite,
  HOLD_REASONS,
  type HoldReason,
  type Priority,
  type Row,
  SYSTEM_ACTOR_ID,
  type WoStatus,
  type WoType,
} from "@lkup/schema";
import { isOpenWork, isPriority, isWoStatus, isWoType } from "@lkup/schema/report-data";
import type { EditableState, EntityState } from "@lkup/sync";
import { StatusBadge, type StatusTone } from "@lkup/ui";
import { useMemo } from "react";
import { fieldString, useLive, useReplica } from "../sync/replica.ts";

export function isHoldReason(value: unknown): value is HoldReason {
  return typeof value === "string" && (HOLD_REASONS as readonly string[]).includes(value);
}

/** The status of a work order state; an unknown value reads as `open`. */
export function statusOf(wo: EditableState): WoStatus {
  const value = wo.fields.status;
  return isWoStatus(value) ? value : "open";
}

/** The priority of a work order state; an unknown value reads as `medium`. */
export function priorityOf(wo: EditableState): Priority {
  const value = wo.fields.priority;
  return isPriority(value) ? value : "medium";
}

/** `done` and `closed` are finished; everything else is open work. */
// The enums' readers live in @lkup/schema (contracts §91.3); kept here by name.
export { isOpenWork, isPriority, isWoStatus, isWoType };

export interface WoLabels {
  status: Record<WoStatus, string>;
  priority: Record<Priority, string>;
  holdReason: Record<HoldReason, string>;
  type: Record<WoType, string>;
}

/** Wording for the enums; a hook because the lingui macro binds `t` to the component. */
export function useWoLabels(): WoLabels {
  const { t } = useLingui();
  return {
    status: {
      open: t`Open`,
      in_progress: t`In progress`,
      on_hold: t`On hold`,
      done: t`Done`,
      closed: t`Closed`,
    },
    priority: {
      low: t`Low`,
      medium: t`Medium`,
      high: t`High`,
      critical: t`Critical`,
    },
    holdReason: {
      waiting_parts: t`Waiting for parts`,
      waiting_vendor: t`Waiting for a vendor`,
      waiting_approval: t`Waiting for approval`,
      waiting_access: t`Waiting for access`,
      other: t`Other`,
    },
    type: {
      corrective: t`Corrective`,
      preventive: t`Preventive`,
      inspection: t`Inspection`,
      other: t`Other`,
    },
  };
}

/**
 * The lamp of a status (docs/DESIGN_NAV.md item 4: andon tones only for the badges): running
 * work and finished work are green, a hold is amber, open and closed are unlit.
 */
export function statusTone(status: WoStatus): StatusTone {
  switch (status) {
    case "in_progress":
    case "done":
      return "run";
    case "on_hold":
      return "warn";
    default:
      return "neutral";
  }
}

export function WoStatusBadge({
  status,
  className,
  testId,
}: {
  status: WoStatus;
  className?: string;
  testId?: string;
}) {
  const labels = useWoLabels();
  return (
    <StatusBadge
      tone={statusTone(status)}
      className={className}
      data-status={status}
      data-testid={testId}
    >
      {labels.status[status]}
    </StatusBadge>
  );
}

const STATUS_GROUP: Record<WoStatus, number> = {
  open: 0,
  in_progress: 0,
  on_hold: 0,
  done: 1,
  closed: 2,
};

const PRIORITY_RANK: Record<Priority, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export function createdAt(wo: EditableState): number {
  const value = Number(wo.fields.created_at);
  return Number.isFinite(value) ? value : 0;
}

/**
 * The list order (contracts §19): open work first, then done, then closed; within a group by
 * priority (critical → low), then the newest first.
 */
export function compareWorkOrders(a: EditableState, b: EditableState): number {
  const group = STATUS_GROUP[statusOf(a)] - STATUS_GROUP[statusOf(b)];
  if (group !== 0) return group;
  const priority = PRIORITY_RANK[priorityOf(a)] - PRIORITY_RANK[priorityOf(b)];
  if (priority !== 0) return priority;
  return createdAt(b) - createdAt(a);
}

/** Id → `name` of the editable states (people, sites); the pure part of the name hooks. */
export function namesOf(states: Iterable<EntityState>): Map<string, string> {
  const names = new Map<string, string>();
  for (const s of states) {
    if (s.cls !== "editable") continue;
    const name = fieldString(s, "name");
    if (name) names.set(s.entity_id, name);
  }
  return names;
}

/**
 * Person id → name, removed people included (an old assignee still has a name). A lookup can miss:
 * an operator's replica holds no person row but their own and their sites' contractors (§68.2).
 * Then print «Someone» or leave the name out — never the id (contracts §124.2).
 */
export function usePersonNames(): Map<string, string> {
  const people = useReplica("person");
  // One map per replica version: the lists (contracts §56) memoize their rows on it.
  return useMemo(() => namesOf(people), [people]);
}

/**
 * Id → name for the author of a row: the people, and the server itself. What the server writes on
 * its own (the return from a hold after an approval, the out-of-limits comment, a photo filed
 * from a report) is by `SYSTEM_ACTOR_ID`, which has no person row; it reads «Server», the word
 * Settings → Devices uses for the server's own node. Not for pickers: it is no one to assign.
 */
export function useAuthorNames(): Map<string, string> {
  const { t } = useLingui();
  const people = usePersonNames();
  const server = t`Server`;
  return useMemo(() => new Map(people).set(SYSTEM_ACTOR_ID, server), [people, server]);
}

/** Site id → name (live sites). */
export function useSiteNames(): Map<string, string> {
  return namesOf(useLive("site"));
}

/** `A-0042 · Filler 3`, or the name alone while the authority has not numbered the asset. */
export function assetLabel(asset: EntityState | undefined): string {
  const code = fieldString(asset, "code");
  const name = fieldString(asset, "name") ?? "";
  return code ? `${code} · ${name}` : name;
}

/**
 * The permission matrix repeated in the UI (plan 4.1, 5.11): may this person create a work
 * order on any of their sites? Operators may not — they report a problem instead (§22).
 */
export function mayCreateWorkOrder(actor: Actor | null): boolean {
  return workOrderSites(actor).length > 0;
}

/** May this person create a work order on that site (contracts §68.2: the role there)? */
export function mayCreateWorkOrderAt(actor: Actor | null, siteId: string | null): boolean {
  return (
    actor !== null &&
    siteId !== null &&
    canWrite(actor, "work_order", "create", { site_id: siteId }).ok
  );
}

/**
 * The sites where this person may create a work order (contracts §68.2): a form lists only these
 * — «manager on A, operator on B» gets A.
 */
export function workOrderSites(actor: Actor | null): string[] {
  if (!actor) return [];
  return actor.site_ids.filter((site_id) => mayCreateWorkOrderAt(actor, site_id));
}

/** May this person change these fields of the work order (`canWrite` update with the patch)? */
export function mayUpdateWorkOrder(actor: Actor | null, row: Row, patch: Row): boolean {
  return actor !== null && canWrite(actor, "work_order", "update", row, patch).ok;
}
