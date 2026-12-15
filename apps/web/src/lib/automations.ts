// Automations in the app (contracts §119; plan 6.1 П4): the typed client of the rules' routes
// (server-only, online-only), the shapes they answer with, and the pure helpers the Settings pages
// share — a rule as the editor's form state and back, the presets of 119.20, the record «Try on a
// record» names. The words (lingui) are in `pages/settings/automation-parts.tsx`.

import {
  AUTOMATION_TRIGGERS,
  type AutomationAction,
  type AutomationConditions,
  type AutomationEntity,
  type AutomationPauseReason,
  type AutomationRuleInput,
  type AutomationRunResult,
  type AutomationRunStatus,
  type AutomationTrigger,
  type AutomationTriggerSpec,
  automationTriggerSpec,
  triggerName,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { createContext, useContext } from "react";
import { SyncError } from "../sync/transport.ts";
import type { WebhookReader } from "./admin.ts";
import { apiUrl } from "./server.ts";
import { authHeaders } from "./session.ts";

export type { AutomationRuleInput };

// ----- what the routes answer -----

/** A rule as `GET /api/automations` lists it (contracts §119.18 `RuleView`). */
export interface AutomationRule {
  id: string;
  name: string;
  site_id: string | null;
  position: number;
  active: boolean;
  trigger: AutomationTrigger;
  conditions: AutomationConditions;
  actions: AutomationAction[];
  owner_id: string;
  owner_name: string;
  /** The owner still passes the test of 119.11 (leads the rule's site; administers the organization for an org-wide rule). */
  owner_ok: boolean;
  /** Where an organization-wide rule works (119.4): the sites where its owner has a role; null for a rule of one site. */
  works_at: Array<{ id: string; name: string }> | null;
  /** The owner has a role at every live site (always so for a rule of one site). */
  works_everywhere: boolean;
  active_since: number;
  paused_reason: AutomationPauseReason | null;
  paused_at: number | null;
  failures: number;
  last_run_at: number | null;
  last_status: string | null;
  created_by: string;
  created_by_name: string;
  created_at: number;
  updated_at: number;
  /** Records waiting under it now (timers armed). */
  watching: number;
  /** The caller may change, delete and reorder it. */
  editable: boolean;
}

export interface AutomationRun {
  id: string;
  rule_id: string;
  rule_name: string;
  trigger: string;
  entity: string;
  entity_id: string;
  /** The record's number (a part's code), else its title; null when it is gone. */
  record: string | null;
  site_id: string | null;
  step: number;
  minutes: number | null;
  status: AutomationRunStatus;
  plan: AutomationAction[];
  results: AutomationRunResult[];
  error: string | null;
  attempts: number;
  created_at: number;
  finished_at: number | null;
}

/** What `Try on a record` answers: whether the rule matches and what each action would do. */
export interface AutomationTry {
  matches: boolean;
  /** The first thing that failed: `site`, `owner_scope`, a condition key, `not_in_state` or `before_rule`; null when it matches. */
  why: string | null;
  actions: Array<{
    type: string;
    would: "do" | "skip";
    reason: string | null;
    detail: Record<string, unknown> | null;
  }>;
  /** A wait rule: where the record stands. */
  wait: { in_state: boolean; from_now_on: boolean; fires_at: number | null } | null;
}

export interface RuleProblem {
  path: string;
  code: string;
}

/**
 * The word a refusal adds to its code: the `reason` of a 403, or the `scope` a `409 too_many` names
 * (`site` or `org`, 119.1), else undefined.
 */
export function refusalReason(e: SyncError): string | undefined {
  if (typeof e.body?.reason === "string") return e.body.reason;
  return typeof e.body?.scope === "string" ? e.body.scope : undefined;
}

/** The problems a `400 invalid` carries, or an empty list for another failure. */
export function problemsOf(e: unknown): RuleProblem[] {
  if (!(e instanceof SyncError) || e.code !== "invalid") return [];
  const errors = e.body?.errors;
  if (!Array.isArray(errors)) return [];
  return errors.filter(
    (p): p is RuleProblem =>
      typeof p === "object" &&
      p !== null &&
      typeof (p as RuleProblem).path === "string" &&
      typeof (p as RuleProblem).code === "string",
  );
}

// ----- the client -----

type FetchLike = typeof fetch;

/** Failures are `SyncError { status, code, body }`; a lost network rejects. */
export class AutomationApi {
  private readonly fetchFn: FetchLike;

  constructor(opts: { fetch?: FetchLike } = {}) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  private async call<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", ...authHeaders() };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchFn(apiUrl(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
    if (!res.ok) {
      let code = `http_${res.status}`;
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = (await res.json()) as Record<string, unknown>;
        if (typeof parsed.error === "string") code = parsed.error;
      } catch {
        // no JSON body
      }
      throw new SyncError(res.status, code, undefined, parsed);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  /** The rules the caller sees, by position, and the state of the event reader. */
  list(): Promise<{ rules: AutomationRule[]; reader: WebhookReader }> {
    return this.call("GET", "/api/automations");
  }

  async get(id: string): Promise<AutomationRule> {
    return (
      await this.call<{ rule: AutomationRule }>("GET", `/api/automations/${encodeURIComponent(id)}`)
    ).rule;
  }

  /** `400 invalid` with `body.errors`, `403`, `404`, `409 too_many`. */
  async create(input: AutomationRuleInput): Promise<AutomationRule> {
    return (await this.call<{ rule: AutomationRule }>("POST", "/api/automations", input)).rule;
  }

  async update(id: string, patch: Partial<AutomationRuleInput>): Promise<AutomationRule> {
    return (
      await this.call<{ rule: AutomationRule }>(
        "PATCH",
        `/api/automations/${encodeURIComponent(id)}`,
        patch,
      )
    ).rule;
  }

  remove(id: string): Promise<void> {
    return this.call("DELETE", `/api/automations/${encodeURIComponent(id)}`);
  }

  /** The caller's editable rules in a new order. */
  async order(ids: string[]): Promise<AutomationRule[]> {
    return (await this.call<{ rules: AutomationRule[] }>("POST", "/api/automations/order", { ids }))
      .rules;
  }

  runs(
    id: string,
    q: { status?: AutomationRunStatus; before?: string | null; limit?: number } = {},
  ): Promise<{ runs: AutomationRun[]; next: string | null }> {
    const query = new URLSearchParams();
    if (q.status) query.set("status", q.status);
    if (q.before) query.set("before", q.before);
    if (q.limit) query.set("limit", String(q.limit));
    const suffix = query.size > 0 ? `?${query}` : "";
    return this.call("GET", `/api/automations/${encodeURIComponent(id)}/runs${suffix}`);
  }

  tryOn(id: string, record: { entity: string; id: string }): Promise<AutomationTry> {
    return this.call("POST", `/api/automations/${encodeURIComponent(id)}/try`, record);
  }
}

/** The pages take the client from context so tests can hand in one over a fake `fetch`. */
export const AutomationApiContext = createContext<AutomationApi>(new AutomationApi());

export function useAutomationApi(): AutomationApi {
  return useContext(AutomationApiContext);
}

// ----- the form state -----

/** The trigger as a select value: `event:request.created`, `wait:request.new`. */
export type TriggerValue = `${"event" | "wait"}:${string}`;

export function triggerValueOf(trigger: AutomationTrigger): TriggerValue {
  return `${trigger.kind}:${triggerName(trigger)}`;
}

export function specOfValue(value: string): AutomationTriggerSpec | undefined {
  const [kind, name] = value.split(":");
  return automationTriggerSpec(kind, name);
}

/** The catalog's triggers of one kind, in the editor's order. */
export function triggersOfKind(kind: "event" | "wait"): readonly AutomationTriggerSpec[] {
  return AUTOMATION_TRIGGERS.filter((s) => s.kind === kind);
}

/** A trigger of the select value with the minutes a wait needs. */
export function triggerFrom(
  value: string,
  waits: { after: number; repeat: number | null; times: number },
): AutomationTrigger | null {
  const spec = specOfValue(value);
  if (!spec) return null;
  if (spec.kind === "event") {
    return { kind: "event", event: spec.name as never };
  }
  return {
    kind: "wait",
    wait: spec.name as never,
    after_min: waits.after,
    repeat_min: waits.repeat,
    repeat_max: waits.repeat === null ? 0 : waits.times,
  };
}

/** A rule's body with the defaults the editor starts from. */
export function blankInput(siteId: string | null): AutomationRuleInput {
  return {
    name: "",
    site_id: siteId,
    active: true,
    trigger: { kind: "event", event: "request.created" },
    conditions: {},
    actions: [],
  };
}

/** A saved rule as a body the editor (or a copy of it) can start from. */
export function inputOf(rule: AutomationRule): AutomationRuleInput {
  return {
    name: rule.name,
    site_id: rule.site_id,
    active: rule.active,
    trigger: rule.trigger,
    conditions: rule.conditions,
    actions: rule.actions,
  };
}

// ----- presets (119.20): they fill the form, nothing is saved -----

export const PRESET_IDS = ["route", "line_down", "request_waits", "high_unassigned"] as const;
export type PresetId = (typeof PRESET_IDS)[number];

/**
 * The preset's body. The pieces only the person can choose — the asset, the category, the template —
 * are left empty (the editor shows their rows with nothing chosen), so saving needs them.
 */
export function presetInput(
  id: PresetId,
  name: string,
  siteId: string | null,
): AutomationRuleInput {
  switch (id) {
    case "route":
      return {
        name,
        site_id: siteId,
        active: true,
        trigger: { kind: "event", event: "request.created" },
        conditions: { asset_ids: [] },
        actions: [
          { type: "set_category", category_id: "" },
          { type: "notify", to: [{ category_responsible: true }], note: null },
        ],
      };
    case "line_down":
      return {
        name,
        site_id: siteId,
        active: true,
        trigger: { kind: "event", event: "downtime.started" },
        conditions: { asset_ids: [] },
        actions: [
          { type: "create_work_order", template_id: "", assign_to: null },
          { type: "notify", to: [{ role: "site_managers" }], note: null },
        ],
      };
    case "request_waits":
      return {
        name,
        site_id: siteId,
        active: true,
        trigger: {
          kind: "wait",
          wait: "request.new",
          after_min: 30,
          repeat_min: 30,
          repeat_max: 2,
        },
        conditions: {},
        actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
      };
    case "high_unassigned":
      return {
        name,
        site_id: siteId,
        active: true,
        trigger: {
          kind: "wait",
          wait: "work_order.unassigned",
          after_min: 15,
          repeat_min: 30,
          repeat_max: 3,
        },
        conditions: { priorities: ["high", "critical"] },
        actions: [{ type: "notify", to: [{ role: "site_managers" }], note: null }],
      };
  }
}

// ----- «Try on a record» -----

/** The ids of the records «Try on a record» can name, by what the person typed (a number, a code, a name). */
export function resolveRecord(
  entity: AutomationEntity,
  text: string,
  states: {
    records: readonly EditableState[];
    assets: readonly EditableState[];
  },
): string | null {
  const wanted = text.trim().toLowerCase();
  if (wanted === "") return null;
  const same = (value: unknown): boolean =>
    typeof value === "string" && value.trim().toLowerCase() === wanted;
  const live = (s: EditableState): boolean => s.fields.deleted_at == null;
  switch (entity) {
    case "request":
    case "work_order":
    case "purchase_order":
      return states.records.find((s) => live(s) && same(s.fields.number))?.entity_id ?? null;
    case "part":
      return (
        states.records.find((s) => live(s) && (same(s.fields.code) || same(s.fields.name)))
          ?.entity_id ?? null
      );
    case "downtime_event": {
      // A stop has no number: name its machine, and the latest stop of it is the record.
      const asset = states.assets.find(
        (s) => live(s) && (same(s.fields.code) || same(s.fields.name)),
      );
      if (!asset) return null;
      const stops = states.records
        .filter((s) => live(s) && s.fields.asset_id === asset.entity_id)
        .sort((a, b) => Number(b.fields.started_at ?? 0) - Number(a.fields.started_at ?? 0));
      return stops[0]?.entity_id ?? null;
    }
  }
}
