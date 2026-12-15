// The automation rules' endpoints (contracts §119.18): managers and admins list, make, change,
// delete and reorder the rules, read a rule's run log, and «Try on a record». The rows are
// server-only (`automation_rule`, `automation_run`, `automation_timer`), so these routes are their
// only way in; an operator, a technician or a viewer gets 403 (`ADMIN_ENDPOINTS` of the p8 e2e).
// Same gates as the scheduled reports': `503 restoring`, the client-version gate, a session, the
// role `manager` at least.
//
// **Who writes which rule** (119.1, 119.17 c): an administrator any rule. A manager only a rule of
// a site they lead (`leadsAt`: the role at that site, an actor without sites leads nothing) — never
// an organization-wide rule, never a rule that holds a `post_webhook` action (nor a PATCH of one).
// A rule of a site the caller does not lead does not exist for them (404); a manager sees an
// administrator's organization-wide rule read only, and its runs only for the sites they lead. Every
// reference in a saved rule is checked in the rule's own scope (`automation-rules.ts`), so a
// manager cannot save a rule that assigns or tells people across sites they do not manage. The
// owner of a rule is whoever last saved it: the create, any PATCH, switching it on (119.1) — the
// engine judges every write of the rule as that person when it runs.
//
//   GET    /api/automations                      → { rules, reader }
//   POST   /api/automations                      → 201 { rule } | 400 { error: "invalid", errors } | 409 too_many
//   POST   /api/automations/order                → { rules }   (before /:id)
//   GET    /api/automations/:id                  → { rule }
//   PATCH  /api/automations/:id                  → { rule }
//   DELETE /api/automations/:id                  → 204
//   GET    /api/automations/:id/runs             → { runs, next }
//   POST   /api/automations/:id/try              → { matches, why, actions, wait }

import {
  type Actor,
  AUTOMATION_MAX,
  AUTOMATION_RUN_STATUSES,
  type AutomationAction,
  type AutomationConditions,
  type AutomationEntity,
  type AutomationPauseReason,
  type AutomationRuleInput,
  type AutomationRunResult,
  type AutomationRunStatus,
  type AutomationTrigger,
  automationRuleInput,
  isUlid,
  roleAt,
  type SqliteDriver,
  ulid,
} from "@lkup/schema";
import { type Context, Hono } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import {
  type AutomationRuleRow,
  armsFor,
  type FailedCondition,
  failedCondition,
  fieldOf,
  type Rule,
  type Subject,
  stepTime,
  subjectOf,
  waitInfo,
} from "./automation-match.ts";
import { type ActionPlan, type PlanEnv, type PlanRun, planAction } from "./automation-plan.ts";
import {
  holdsWebhook,
  nameKey,
  type RuleProblem,
  referenceProblems,
  shapeProblems,
  storedAction,
  storedConditions,
} from "./automation-rules.ts";
import type { AutomationRunRow } from "./automations.ts";
import { personName } from "./notify-rules.ts";
import type { PmStateView } from "./pm.ts";
import { leadsAt } from "./report-schedules.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";
import { matrixActor, sessionActor } from "./session-actor.ts";

export interface AutomationRouteOptions {
  minClientVersion?: string;
  clientIp?: ClientIp;
}

/** Most runs one page of the run log answers. */
export const AUTOMATION_RUNS_LIMIT = 50;
export const AUTOMATION_RUNS_LIMIT_MAX = 200;

/** A rule as the pages read it: the row, its lists parsed, and what the caller may do with it. */
export interface RuleView {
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
  /** The owner passes the test of 119.11 now (leads the rule's site; an administrator for an organization-wide rule). */
  owner_ok: boolean;
  /**
   * Where an organization-wide rule works (119.4): the live sites where its owner has a role; null
   * for a rule of one site.
   */
  works_at: Array<{ id: string; name: string }> | null;
  /** The rule works at every live site (always so for a rule of one site): the list says nothing quiet about it. */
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
  /** Timers armed for it: records waiting now. */
  watching: number;
  /** The caller may change, delete and reorder it. */
  editable: boolean;
}

/** One run of the log as the page reads it. */
export interface RunView {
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

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** The rule's trigger as the input carries it. */
function triggerOf(row: AutomationRuleRow): AutomationTrigger {
  if (row.trigger_kind === "wait") {
    return {
      kind: "wait",
      wait: row.trigger as never,
      after_min: row.after_min ?? 0,
      repeat_min: row.repeat_min,
      repeat_max: row.repeat_max,
    };
  }
  return { kind: "event", event: row.trigger as never };
}

/** The columns a trigger is stored in. */
function triggerColumns(trigger: AutomationTrigger): {
  kind: string;
  name: string;
  after: number | null;
  repeat: number | null;
  repeat_max: number;
} {
  return trigger.kind === "event"
    ? { kind: "event", name: trigger.event, after: null, repeat: null, repeat_max: 0 }
    : {
        kind: "wait",
        name: trigger.wait,
        after: trigger.after_min,
        repeat: trigger.repeat_min,
        repeat_max: trigger.repeat_max,
      };
}

const stable = (value: unknown): string => JSON.stringify(value);

/** The fields of an input the column set stores, compared as stored. */
function sameTrigger(a: AutomationTrigger, b: AutomationTrigger): boolean {
  return stable(triggerColumns(a)) === stable(triggerColumns(b));
}

/** The pieces of a mutable overlay on a state: a planned fill seen by the next action of `Try`. */
function overlayState(
  base: PmStateView,
  patches: Map<string, Record<string, unknown>>,
): PmStateView {
  return {
    get(entity, id) {
      const state = base.get(entity, id);
      const patch = patches.get(`${entity}:${id}`);
      if (!patch || state?.cls !== "editable") return state;
      return { ...state, fields: { ...state.fields, ...patch } };
    },
    scan: (entity) => base.scan(entity),
  };
}

const META_KEYS = new Set(["_rule", "_base", "updated_at", "created_at", "checklist_snapshot"]);

export function registerAutomationRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: AutomationRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const base = "/api/automations";
  for (const path of [base, `${base}/*`]) {
    r.use(path, async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    });
    r.use(path, clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION));
    r.use(path, requireSession(runtime));
    // Managers and admins only (their highest role); the rule's own site is checked per call.
    r.use(path, async (c, next) => {
      const role = c.get("session").role;
      if (role !== "admin" && role !== "manager") return c.json({ error: "forbidden" }, 403);
      await next();
    });
  }
  const svc = runtime.automations;
  const store = () => runtime.authority.store;
  const db = (): SqliteDriver => runtime.db;
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const audit = (
    c: Context<SyncEnv>,
    what: Parameters<SyncRuntime["audit"]>[0]["what"],
    detail: Record<string, unknown>,
  ) => {
    const session = c.get("session");
    runtime.audit({ who: session.person_id, what, node: session.node_id, ip: ipOf(c), detail });
  };

  // ----- who may do what (119.1, 119.17 c) -----

  interface Caller {
    person_id: string;
    admin: boolean;
    actor: Actor | null;
  }
  const callerOf = (c: Context<SyncEnv>): Caller => {
    const session = c.get("session");
    return {
      person_id: session.person_id,
      admin: session.role === "admin",
      actor: sessionActor(session),
    };
  };
  /** The caller leads the site: an administrator any, a manager the sites where their role there is manager. */
  const leads = (who: Caller, siteId: string | null): boolean =>
    who.admin || (siteId !== null && leadsAt(who.actor, siteId));
  /** The rule exists for the caller: an administrator sees all, a manager their sites' and the organization-wide ones. */
  const sees = (who: Caller, row: Pick<AutomationRuleRow, "site_id">): boolean =>
    who.admin || row.site_id === null || leads(who, row.site_id);
  /** The caller may change it: a manager only a rule of a site they lead that posts to no webhook. */
  const writes = (
    who: Caller,
    site: string | null,
    actions: readonly AutomationAction[],
  ): boolean => who.admin || (site !== null && leadsAt(who.actor, site) && !holdsWebhook(actions));

  const rowOf = (id: string): AutomationRuleRow | undefined =>
    db().get<AutomationRuleRow>("SELECT * FROM automation_rule WHERE id = $id", { id }) ??
    undefined;
  const allRows = (): AutomationRuleRow[] =>
    db().all<AutomationRuleRow>("SELECT * FROM automation_rule ORDER BY position, id");
  const actionsOf = (row: AutomationRuleRow): AutomationAction[] =>
    parseJson<AutomationAction[]>(row.actions, []);

  const nameOf = (id: string): string => personName(store(), id) ?? "";

  const watchingBy = (): Map<string, number> => {
    const out = new Map<string, number>();
    for (const row of db().all<{ rule_id: string; n: number }>(
      "SELECT rule_id, count(*) AS n FROM automation_timer WHERE next_at IS NOT NULL GROUP BY rule_id",
    )) {
      out.set(row.rule_id, row.n);
    }
    return out;
  };

  /** The live sites, by id (a name, for «Works at»). */
  const liveSites = (): Array<{ id: string; name: string }> => {
    const out: Array<{ id: string; name: string }> = [];
    for (const st of store().scan("site")) {
      if (st.cls !== "editable" || st.fields.deleted_at != null) continue;
      out.push({
        id: st.entity_id,
        name: typeof st.fields.name === "string" ? st.fields.name : "",
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
  };
  /** Where an organization-wide rule works: the live sites where its owner has a role (119.4). */
  const worksAt = (row: AutomationRuleRow): { at: RuleView["works_at"]; all: boolean } => {
    if (row.site_id !== null) return { at: null, all: true };
    const sites = liveSites();
    const owner = runtime.authority.getActor(row.owner_id);
    const actor = owner ? matrixActor(owner) : null;
    const at = actor ? sites.filter((s) => roleAt(actor, s.id) !== null) : [];
    return { at, all: at.length === sites.length };
  };

  const view = (who: Caller, row: AutomationRuleRow, watching?: Map<string, number>): RuleView => {
    const actions = actionsOf(row);
    const rule = svc.rule(row.id);
    const scope = worksAt(row);
    const watched =
      watching?.get(row.id) ??
      db().get<{ n: number }>(
        "SELECT count(*) AS n FROM automation_timer WHERE rule_id = $id AND next_at IS NOT NULL",
        { id: row.id },
      )?.n ??
      0;
    return {
      id: row.id,
      name: row.name,
      site_id: row.site_id,
      position: row.position,
      active: row.active === 1,
      trigger: triggerOf(row),
      conditions: parseJson<AutomationConditions>(row.conditions, {}),
      actions,
      owner_id: row.owner_id,
      owner_name: nameOf(row.owner_id),
      owner_ok: rule ? svc.ownerOk(rule) : false,
      works_at: scope.at,
      works_everywhere: scope.all,
      active_since: row.active_since,
      paused_reason: row.paused_reason as AutomationPauseReason | null,
      paused_at: row.paused_at,
      failures: row.failures,
      last_run_at: row.last_run_at,
      last_status: row.last_status,
      created_by: row.created_by,
      created_by_name: nameOf(row.created_by),
      created_at: row.created_at,
      updated_at: row.updated_at,
      watching: watched,
      editable: writes(who, row.site_id, actions),
    };
  };

  const ruleEnv = () => ({
    state: store() as PmStateView,
    getActor: (id: string) => runtime.authority.getActor(id),
    webhook: (id: string) =>
      db().get<{ site_id: string | null }>("SELECT site_id FROM webhook WHERE id = $id", { id }) ??
      undefined,
  });

  /** The first thing wrong with an input beyond its shape: the references in scope, and the name. */
  const problemsOf = (
    who: Caller,
    input: AutomationRuleInput,
    selfId: string | null,
  ): RuleProblem[] => {
    const out = referenceProblems(ruleEnv(), input, { admin: who.admin });
    const key = nameKey(input.name);
    const taken = allRows().some(
      (r) => r.id !== selfId && r.site_id === input.site_id && nameKey(r.name) === key,
    );
    if (taken) out.push({ path: "name", code: "name_taken" });
    return out;
  };

  const invalid = (c: Context, errors: RuleProblem[]) => c.json({ error: "invalid", errors }, 400);

  /**
   * The cap is per scope (119.1): `AUTOMATION_MAX` rules for each site and as many for the whole
   * organization — one manager cannot use up the others' share. The body of `409 too_many` when
   * the scope has no room (for a rule being moved, `selfId` is not counted there), else null.
   */
  const scopeFull = (
    siteId: string | null,
    selfId: string | null,
  ): { error: "too_many"; max: number; scope: "site" | "org"; site_id: string | null } | null => {
    const n = allRows().filter((row) => row.site_id === siteId && row.id !== selfId).length;
    if (n < AUTOMATION_MAX) return null;
    return {
      error: "too_many",
      max: AUTOMATION_MAX,
      scope: siteId === null ? "org" : "site",
      site_id: siteId,
    };
  };

  // ----- list, create -----

  r.get(base, (c) => {
    const who = callerOf(c);
    const watching = watchingBy();
    const rules = allRows()
      .filter((row) => sees(who, row))
      .map((row) => view(who, row, watching));
    return c.json({ rules, reader: runtime.followers.status("automations") });
  });

  r.post(base, async (c) => {
    const who = callerOf(c);
    const body = await readJson(c);
    if (!body) return invalid(c, [{ path: "", code: "shape" }]);
    const parsed = automationRuleInput.safeParse(body);
    if (!parsed.success) return invalid(c, shapeProblems(parsed.error.issues));
    const input = parsed.data;
    // A manager: never an organization-wide rule, never a webhook; a site they do not lead is not found.
    if (!who.admin) {
      if (input.site_id === null) {
        return c.json({ error: "forbidden", reason: "org_wide_admin_only" }, 403);
      }
      if (!leads(who, input.site_id)) return c.json({ error: "not_found" }, 404);
      if (holdsWebhook(input.actions)) {
        return c.json({ error: "forbidden", reason: "webhook_admin_only" }, 403);
      }
    }
    const full = scopeFull(input.site_id, null);
    if (full) return c.json(full, 409);
    const problems = problemsOf(who, input, null);
    if (problems.length > 0) return invalid(c, problems);

    const now = runtime.now();
    const id = ulid(now);
    const cols = triggerColumns(input.trigger);
    db().transaction(() => {
      const position =
        (db().get<{ top: number | null }>("SELECT max(position) AS top FROM automation_rule")
          ?.top ?? 0) + 1;
      db().run(
        `INSERT INTO automation_rule
           (id, name, site_id, position, active, trigger_kind, "trigger", after_min, repeat_min,
            repeat_max, conditions, actions, owner_id, active_since, created_by, created_at, updated_at)
         VALUES ($id, $name, $site, $position, $active, $kind, $trigger, $after, $repeat, $repeat_max,
            $conditions, $actions, $owner, $since, $by, $now, $now)`,
        {
          id,
          name: input.name,
          site: input.site_id,
          position,
          active: input.active ? 1 : 0,
          kind: cols.kind,
          trigger: cols.name,
          after: cols.after,
          repeat: cols.repeat,
          repeat_max: cols.repeat_max,
          conditions: stable(storedConditions(input.conditions)),
          actions: stable(input.actions.map(storedAction)),
          owner: who.person_id,
          since: now,
          by: who.person_id,
          now,
        },
      );
    });
    // What the rule was made to do, as saved (119.17 e): ids and the rule's own words, nothing else.
    audit(c, "automation_created", {
      rule_id: id,
      name: input.name,
      site_id: input.site_id,
      trigger: input.trigger,
      conditions: storedConditions(input.conditions),
      actions: input.actions.map(storedAction),
    });
    const row = rowOf(id);
    return c.json({ rule: row ? view(who, row) : null }, 201);
  });

  // ----- order (registered before /:id) -----

  r.post(`${base}/order`, async (c) => {
    const who = callerOf(c);
    const body = await readJson(c);
    const ids = body?.ids;
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) {
      return invalid(c, [{ path: "ids", code: "shape" }]);
    }
    const mine = allRows().filter((row) => writes(who, row.site_id, actionsOf(row)));
    const wanted = new Set(ids as string[]);
    if (
      wanted.size !== ids.length ||
      wanted.size !== mine.length ||
      !mine.every((row) => wanted.has(row.id))
    ) {
      return invalid(c, [{ path: "ids", code: "shape" }]);
    }
    // The caller's rules keep the positions they held, handed out in the new order.
    const positions = mine.map((row) => row.position).sort((a, b) => a - b);
    const now = runtime.now();
    db().transaction(() => {
      (ids as string[]).forEach((id, i) => {
        db().run(
          "UPDATE automation_rule SET position = $position, updated_at = $now WHERE id = $id",
          {
            id,
            position: positions[i] ?? 0,
            now,
          },
        );
      });
    });
    audit(c, "automation_reordered", { n: ids.length });
    const watching = watchingBy();
    const rules = allRows()
      .filter((row) => sees(who, row))
      .map((row) => view(who, row, watching));
    return c.json({ rules });
  });

  // ----- one rule -----

  /** The rule of the path for the caller, or the answer to send (404 for one they cannot see). */
  const found = (c: Context<SyncEnv>, who: Caller): AutomationRuleRow | Response => {
    const row = rowOf(c.req.param("id") ?? "");
    if (!row || !sees(who, row)) return c.json({ error: "not_found" }, 404);
    return row;
  };

  r.get(`${base}/:id`, (c) => {
    const who = callerOf(c);
    const row = found(c, who);
    if (row instanceof Response) return row;
    return c.json({ rule: view(who, row) });
  });

  r.patch(`${base}/:id`, async (c) => {
    const who = callerOf(c);
    const row = found(c, who);
    if (row instanceof Response) return row;
    if (!writes(who, row.site_id, actionsOf(row))) return c.json({ error: "forbidden" }, 403);
    const body = await readJson(c);
    if (!body) return invalid(c, [{ path: "", code: "shape" }]);
    const current: AutomationRuleInput = {
      name: row.name,
      site_id: row.site_id,
      active: row.active === 1,
      trigger: triggerOf(row),
      conditions: parseJson<AutomationConditions>(row.conditions, {}),
      actions: actionsOf(row),
    };
    const merged = { ...current, ...body };
    const parsed = automationRuleInput.safeParse(merged);
    if (!parsed.success) return invalid(c, shapeProblems(parsed.error.issues));
    const input = parsed.data;
    if (!who.admin) {
      if (input.site_id === null) {
        return c.json({ error: "forbidden", reason: "org_wide_admin_only" }, 403);
      }
      if (!leads(who, input.site_id)) return c.json({ error: "not_found" }, 404);
      if (holdsWebhook(input.actions)) {
        return c.json({ error: "forbidden", reason: "webhook_admin_only" }, 403);
      }
    }
    // A rule moved to another scope needs room there (119.1).
    const full = input.site_id === row.site_id ? null : scopeFull(input.site_id, row.id);
    if (full) return c.json(full, 409);
    const problems = problemsOf(who, input, row.id);
    if (problems.length > 0) return invalid(c, problems);

    const now = runtime.now();
    const conditions = storedConditions(input.conditions);
    const actions = input.actions.map(storedAction);
    const cols = triggerColumns(input.trigger);
    const before = {
      name: row.name,
      site_id: row.site_id,
      active: row.active === 1,
      trigger: current.trigger,
      conditions: storedConditions(current.conditions),
      actions: current.actions.map(storedAction),
    };
    const changedTrigger = !sameTrigger(before.trigger, input.trigger);
    const changedConditions = stable(before.conditions) !== stable(conditions);
    const changedSite = before.site_id !== input.site_id;
    const switchingOn = !before.active && input.active;
    const switchingOff = before.active && !input.active;
    // Each field that changed, with what it was and what it is (119.17 e).
    const changes: Record<string, [unknown, unknown]> = {};
    if (before.name !== input.name) changes.name = [before.name, input.name];
    if (changedSite) changes.site_id = [before.site_id, input.site_id];
    if (before.active !== input.active) changes.active = [before.active, input.active];
    if (changedTrigger) changes.trigger = [before.trigger, input.trigger];
    if (changedConditions) changes.conditions = [before.conditions, conditions];
    if (stable(before.actions) !== stable(actions)) changes.actions = [before.actions, actions];
    // Switching a rule on clears the pause it switched itself off with.
    if (switchingOn && row.paused_reason !== null)
      changes.paused_reason = [row.paused_reason, null];
    const fields = Object.keys(changes);
    // A rule watches what enters a state after it began (119.9): these edits start it again.
    const restarts = changedTrigger || changedConditions || changedSite || switchingOn;
    db().transaction(() => {
      db().run(
        `UPDATE automation_rule SET name = $name, site_id = $site, active = $active,
           trigger_kind = $kind, "trigger" = $trigger, after_min = $after, repeat_min = $repeat,
           repeat_max = $repeat_max, conditions = $conditions, actions = $actions, owner_id = $owner,
           active_since = $since,
           paused_reason = CASE WHEN $on = 1 THEN NULL ELSE paused_reason END,
           paused_at = CASE WHEN $on = 1 THEN NULL ELSE paused_at END,
           failures = CASE WHEN $on = 1 THEN 0 ELSE failures END,
           updated_at = $now
         WHERE id = $id`,
        {
          id: row.id,
          name: input.name,
          site: input.site_id,
          active: input.active ? 1 : 0,
          kind: cols.kind,
          trigger: cols.name,
          after: cols.after,
          repeat: cols.repeat,
          repeat_max: cols.repeat_max,
          conditions: stable(conditions),
          actions: stable(actions),
          owner: who.person_id,
          since: restarts ? now : row.active_since,
          on: switchingOn ? 1 : 0,
          now,
        },
      );
      if (restarts || switchingOff) svc.dropTimers(row.id, db());
    });
    // Whoever saves a rule becomes its owner (119.1): said when that is someone else.
    audit(c, "automation_updated", {
      rule_id: row.id,
      name: input.name,
      fields,
      changes,
      ...(row.owner_id === who.person_id ? {} : { owner: [row.owner_id, who.person_id] }),
    });
    const updated = rowOf(row.id);
    return c.json({ rule: updated ? view(who, updated) : null });
  });

  r.delete(`${base}/:id`, (c) => {
    const who = callerOf(c);
    const row = found(c, who);
    if (row instanceof Response) return row;
    if (!writes(who, row.site_id, actionsOf(row))) return c.json({ error: "forbidden" }, 403);
    svc.deleteRule(row.id, db());
    audit(c, "automation_deleted", { rule_id: row.id, name: row.name });
    return c.body(null, 204);
  });

  // ----- the run log -----

  /** The sites the caller leads (a manager's window on an organization-wide rule's runs). */
  const ledSites = (who: Caller): string[] =>
    who.actor ? who.actor.site_ids.filter((s) => leadsAt(who.actor, s)) : [];

  r.get(`${base}/:id/runs`, (c) => {
    const who = callerOf(c);
    const row = found(c, who);
    if (row instanceof Response) return row;
    const status = c.req.query("status");
    if (status !== undefined && !(AUTOMATION_RUN_STATUSES as readonly string[]).includes(status)) {
      return invalid(c, [{ path: "status", code: "shape" }]);
    }
    const rawLimit = c.req.query("limit");
    let limit = AUTOMATION_RUNS_LIMIT;
    if (rawLimit !== undefined) {
      if (!/^[1-9]\d{0,3}$/.test(rawLimit) || Number(rawLimit) > AUTOMATION_RUNS_LIMIT_MAX) {
        return invalid(c, [{ path: "limit", code: "shape" }]);
      }
      limit = Number(rawLimit);
    }
    const params: Record<string, string | number> = { rule: row.id, take: limit + 1 };
    const where = ["rule_id = $rule"];
    if (status !== undefined) {
      where.push("status = $status");
      params.status = status;
    }
    const rawBefore = c.req.query("before");
    if (rawBefore !== undefined) {
      const m = /^(\d{1,16})\.([0-9A-Za-z]{1,40})$/.exec(rawBefore);
      if (!m) return invalid(c, [{ path: "before", code: "shape" }]);
      where.push("(created_at < $bat OR (created_at = $bat AND id < $bid))");
      params.bat = Number(m[1]);
      params.bid = m[2] ?? "";
    }
    // A manager reads the runs of the sites they lead only (an organization-wide rule's others are not theirs).
    if (!who.admin) {
      const sites = ledSites(who);
      if (sites.length === 0) return c.json({ runs: [], next: null });
      const names = sites.map((s, i) => {
        params[`site${i}`] = s;
        return `$site${i}`;
      });
      where.push(`site_id IN (${names.join(", ")})`);
    }
    const rows = db().all<AutomationRunRow>(
      `SELECT * FROM automation_run WHERE ${where.join(" AND ")}
       ORDER BY created_at DESC, id DESC LIMIT $take`,
      params,
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const next = rows.length > limit && last ? `${last.created_at}.${last.id}` : null;
    const runs = page.map((run): RunView => {
      const subject = subjectOf(
        store(),
        run.entity as AutomationEntity,
        run.entity_id,
        run.site_id,
      );
      const f = subject?.state.fields ?? {};
      const label =
        typeof f.number === "string" && f.number !== ""
          ? f.number
          : typeof f.code === "string" && f.code !== ""
            ? f.code
            : typeof f.title === "string" && f.title !== ""
              ? f.title
              : typeof f.name === "string" && f.name !== ""
                ? f.name
                : null;
      return {
        id: run.id,
        rule_id: run.rule_id,
        rule_name: run.rule_name,
        trigger: run.trigger,
        entity: run.entity,
        entity_id: run.entity_id,
        record: label,
        site_id: run.site_id,
        step: run.step,
        minutes: run.minutes,
        status: run.status,
        plan: parseJson<AutomationAction[]>(run.plan, []),
        results: parseJson<AutomationRunResult[]>(run.results, []),
        error: run.error,
        attempts: run.attempts,
        created_at: run.created_at,
        finished_at: run.finished_at,
      };
    });
    return c.json({ runs, next });
  });

  // ----- Try on a record (119.18) -----

  r.post(`${base}/:id/try`, async (c) => {
    const who = callerOf(c);
    const row = found(c, who);
    if (row instanceof Response) return row;
    const body = await readJson(c);
    const rule = svc.rule(row.id);
    if (
      !body ||
      typeof body.entity !== "string" ||
      typeof body.id !== "string" ||
      !isUlid(body.id) ||
      !rule ||
      body.entity !== rule.spec.entity
    ) {
      return invalid(c, [{ path: "entity", code: "shape" }]);
    }
    const state = store().get(body.entity, body.id);
    const reader = runtime.authority.getActor(who.person_id);
    if (
      state?.cls !== "editable" ||
      state.fields.deleted_at != null ||
      !reader ||
      !runtime.canReadState(reader, state)
    ) {
      return c.json({ error: "not_found" }, 404);
    }
    const now = runtime.now();
    // A part's site for the rule is the storeroom's: an organization-wide part answers for the rule's own.
    const subject = subjectOf(
      store(),
      rule.spec.entity,
      body.id,
      rule.spec.entity === "part"
        ? typeof state.fields.site_id === "string"
          ? state.fields.site_id
          : rule.site_id
        : undefined,
    );
    if (!subject) return c.json({ error: "not_found" }, 404);
    return c.json(tryRule(rule, subject, now));
  });

  const tryRule = (rule: Rule, subject: Subject, now: number) => {
    const state = store();
    const ownerScope = svc.ownerScope(rule);
    let why: FailedCondition | "not_in_state" | "before_rule" | null = failedCondition(
      state,
      rule,
      subject,
      {
        newStatus:
          rule.trigger === "work_order.status_changed"
            ? String(fieldOf(subject.entity, subject.state.fields, "status") ?? "") || null
            : null,
        // A wait is armed whatever the shift says and judged when it falls due (119.9, 119.10).
        shift: rule.kind === "event" ? { at: now } : null,
        // An organization-wide rule works where its owner has a role (119.4).
        ...(ownerScope ? { ownerScope } : {}),
      },
    );
    let wait: { in_state: boolean; from_now_on: boolean; fires_at: number | null } | null = null;
    if (rule.kind === "wait") {
      const info = waitInfo(rule.trigger as never, subject.state);
      const armed = info !== null && armsFor(rule, info);
      wait = {
        in_state: info !== null,
        from_now_on: armed,
        fires_at: info && armed ? stepTime(rule, Math.max(info.since, now), 0) : null,
      };
      if (why === null && info === null) why = "not_in_state";
      else if (why === null && !armed) why = "before_rule";
    }
    const matches = why === null;
    return { matches, why, actions: matches ? plannedActions(rule, subject, now) : [], wait };
  };

  /** What each action would do, one after the other: a later action sees the earlier fills (nothing is written). */
  const plannedActions = (rule: Rule, subject: Subject, now: number) => {
    const patches = new Map<string, Record<string, unknown>>();
    const view = overlayState(store(), patches);
    const env: PlanEnv = {
      state: view,
      getActor: (id) => runtime.authority.getActor(id),
      canReadState: (actor, s) => runtime.canReadState(actor, s),
      webhook: (id) =>
        db().get<{ site_id: string | null }>("SELECT site_id FROM webhook WHERE id = $id", {
          id,
        }) ?? undefined,
    };
    const assigned = new Set<string>();
    const out: Array<{
      type: string;
      would: "do" | "skip";
      reason: string | null;
      detail: Record<string, unknown> | null;
    }> = [];
    rule.actions.forEach((action, i) => {
      const run: PlanRun = {
        id: "try",
        created_at: now,
        rule: { id: rule.id, name: rule.name },
        line: rule.spec.line,
        entity: subject.entity,
        entity_id: subject.id,
        site_id: subject.site_id,
        minutes: rule.kind === "wait" ? rule.after_min : null,
        assigned,
      };
      const plan: ActionPlan = planAction(env, run, action, i);
      switch (plan.outcome) {
        case "skip":
          out.push({ type: action.type, would: "skip", reason: plan.reason, detail: null });
          break;
        case "write": {
          const detail: Record<string, unknown> = {};
          for (const w of plan.writes) {
            if (w.kind === "update" && w.entity_id === subject.id) {
              const fields = Object.fromEntries(
                Object.entries(w.payload).filter(([k]) => !META_KEYS.has(k)),
              );
              Object.assign(detail, fields);
              patches.set(`${w.entity}:${w.entity_id}`, {
                ...(patches.get(`${w.entity}:${w.entity_id}`) ?? {}),
                ...fields,
              });
            } else if (w.kind === "create") {
              for (const key of ["title", "asset_id", "assignee_id", "priority", "type"]) {
                if (w.payload[key] !== undefined) detail[key] = w.payload[key];
              }
            }
          }
          for (const person of plan.people) assigned.add(person);
          out.push({
            type: action.type,
            would: "do",
            reason: plan.reason,
            detail: { ...detail, ...(plan.created ? { created: plan.created.entity } : {}) },
          });
          break;
        }
        case "notify": {
          const first = plan.drafts[0]?.params as Record<string, unknown> | undefined;
          out.push({
            type: action.type,
            would: "do",
            reason: null,
            detail: {
              people: plan.people.map((id) => ({ id, name: nameOf(id) })),
              cut: plan.cut,
              note: typeof first?.note === "string" ? first.note : null,
            },
          });
          break;
        }
        case "webhook":
          out.push({
            type: action.type,
            would: "do",
            reason: null,
            detail: { webhook_id: plan.webhook_id },
          });
          break;
      }
    });
    return out;
  };

  app.route("/", r);
}
