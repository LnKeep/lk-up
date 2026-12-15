// Helpers for the automations' tests that run the real runtime (contracts §119): a plant with an
// administrator, a manager, a technician and an operator on phones that share the server's manual
// clock, a line with a machine under it, a category, a team, a template and a shift, rules written
// straight into `automation_rule` (the routes are pass 2), and `settle()` — the follower pass, the
// clock's tick and the pump, round after round, until nothing is left to do.

import {
  type AutomationAction,
  type AutomationConditions,
  type Role,
  type SqliteDriver,
  ulid,
} from "@lkup/schema";
import { ClientNode, type EntityState, generateKeyPair } from "@lkup/sync";
import type { AutomationRuleRow } from "./automation-match.ts";
import type { AutomationRunRow, AutomationService, AutomationTimerRow } from "./automations.ts";
import { serverPolicies } from "./policies.ts";
import type { SyncRuntime } from "./runtime.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  type TestClient,
  type TestServer,
  type TestServerOptions,
} from "./testkit.ts";

export const MINUTE = 60_000;

/** Inserts a rule row as it is (`ruleRow()` of the testkit builds one): for tests outside the automation world. */
export function insertRuleRow(db: SqliteDriver, row: AutomationRuleRow): void {
  db.run(
    `INSERT INTO automation_rule
       (id, name, site_id, position, active, trigger_kind, "trigger", after_min, repeat_min, repeat_max,
        conditions, actions, owner_id, active_since, paused_reason, paused_at, failures, last_run_at,
        last_status, created_by, created_at, updated_at)
     VALUES ($id, $name, $site_id, $position, $active, $trigger_kind, $trigger, $after_min, $repeat_min,
        $repeat_max, $conditions, $actions, $owner_id, $active_since, $paused_reason, $paused_at,
        $failures, $last_run_at, $last_status, $created_by, $created_at, $updated_at)`,
    { ...row },
  );
}

/** A phone on the server's manual clock, so the server and the phones agree on time. */
export async function phone(s: TestServer, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(),
    keys,
    policies: serverPolicies().policies,
    clock: s.clock,
  });
  const res = await s.app.request("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      node: { node_id: node.node_id, public_key: keys.publicKeyB64, kind: "phone" },
    }),
  });
  if (res.status !== 200) throw new Error(`pair failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as {
    token: string;
    person_id: string;
    role: Role;
    site_ids: string[];
  };
  node.signIn(body.person_id);
  return clientFor(s, node, body);
}

export interface RuleSpec {
  name?: string;
  site_id?: string | null;
  position?: number;
  active?: boolean;
  /** `event: "request.created"` or `wait: "request.new"` with its minutes. */
  event?: string;
  wait?: string;
  after_min?: number;
  repeat_min?: number | null;
  repeat_max?: number;
  conditions?: AutomationConditions;
  actions: AutomationAction[];
  owner_id?: string;
  /** Default: the server's clock now ("from now on"). */
  active_since?: number;
}

export interface AutoWorld {
  s: TestServer;
  site: string;
  admin: TestClient;
  manager: TestClient;
  tech: TestClient;
  operator: TestClient;
  /** Fixtures made by the server itself before any rule exists. */
  ids: {
    line: string;
    child: string;
    category: string;
    team: string;
    template: string;
    shift: string;
  };
  runtime(): SyncRuntime;
  svc(): AutomationService;
  /** Inserts a rule row and returns its id. */
  rule(spec: RuleSpec): string;
  /** An instance-signed write (loud, no `_rule`): the "human" of tests that need exact times. */
  write(
    entity: string,
    kind: "create" | "update" | "append" | "delete",
    payload: Record<string, unknown>,
    id?: string,
  ): Promise<string>;
  /** Rounds of follower pass + tick + pump until nothing is left; returns the number of rounds. */
  settle(maxRounds?: number): Promise<number>;
  runs(ruleId?: string): AutomationRunRow[];
  timers(ruleId?: string): AutomationTimerRow[];
  state(entity: string, id: string): EntityState | undefined;
  /** The notifications of a person (all if none), oldest first. */
  notes(personId?: string, kind?: string): EntityState[];
  /** A restart on the same data dir. */
  reopen(): Promise<void>;
  close(): void;
}

export async function autoWorld(opts: Partial<TestServerOptions> = {}): Promise<AutoWorld> {
  const s0 = await createTestServer({ ...opts });
  const admin = await phone(s0, FIRST_INVITE);
  const site = mainSiteId(s0);
  const join = async (name: string, role: Role) =>
    phone(s0, (await inviteFor(admin, name, role, site)).code);
  const manager = await join("Mia Manager", "manager");
  const tech = await join("Tom Tech", "technician");
  const operator = await join("Olga Operator", "operator");
  for (const c of [admin, manager, tech, operator]) await c.sync();

  const w: AutoWorld = {
    s: s0,
    site,
    admin,
    manager,
    tech,
    operator,
    ids: { line: "", child: "", category: "", team: "", template: "", shift: "" },
    runtime: () => w.s.runtime,
    svc: () => w.s.runtime.automations,
    rule(spec) {
      const id = ulid(w.s.clock.now());
      const now = w.s.clock.now();
      const wait = spec.wait !== undefined;
      w.s.runtime.db.run(
        `INSERT INTO automation_rule
           (id, name, site_id, position, active, trigger_kind, "trigger", after_min, repeat_min, repeat_max,
            conditions, actions, owner_id, active_since, created_by, created_at, updated_at)
         VALUES ($id, $name, $site, $position, $active, $kind, $trigger, $after, $repeat, $repeat_max,
            $conditions, $actions, $owner, $since, $by, $now, $now)`,
        {
          id,
          name: spec.name ?? "Rule",
          site: spec.site_id === undefined ? site : spec.site_id,
          position:
            spec.position ??
            (w.s.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM automation_rule")?.n ??
              0) + 1,
          active: spec.active === false ? 0 : 1,
          kind: wait ? "wait" : "event",
          trigger: (wait ? spec.wait : spec.event) ?? "request.created",
          after: wait ? (spec.after_min ?? 5) : null,
          repeat: wait ? (spec.repeat_min ?? null) : null,
          repeat_max: wait ? (spec.repeat_max ?? 0) : 0,
          conditions: JSON.stringify(spec.conditions ?? {}),
          actions: JSON.stringify(spec.actions),
          owner: spec.owner_id ?? manager.person_id,
          since: spec.active_since ?? now,
          by: manager.person_id,
          now,
        },
      );
      return id;
    },
    async write(entity, kind, payload, id) {
      const entityId = id ?? ulid(w.s.clock.now());
      const now = w.s.clock.now();
      const res = await w.s.runtime.instanceOps([
        {
          entity,
          entity_id: entityId,
          kind,
          payload:
            kind === "delete"
              ? { deleted_at: now }
              : kind === "update"
                ? { updated_at: now, ...payload }
                : { created_at: now, updated_at: now, ...payload },
        },
      ]);
      if (res.rejected.length > 0) {
        throw new Error(
          `${entity} ${kind} refused: ${res.rejected.map((r) => r.reason).join(", ")}`,
        );
      }
      return entityId;
    },
    async settle(maxRounds = 25) {
      let rounds = 0;
      for (; rounds < maxRounds; rounds++) {
        const before = w.s.runtime.authority.seq_high;
        const handed = await w.s.runtime.followers.runNow();
        const made = w.svc().runNow();
        const ran = await w.svc().pumpNow();
        await w.svc().idle();
        await w.s.runtime.notifier.idle();
        if (handed === 0 && made === 0 && ran === 0 && w.s.runtime.authority.seq_high === before) {
          // The pass may have moved a cursor over quiet entries only; one more look settles it.
          if ((await w.s.runtime.followers.runNow()) === 0) break;
        }
      }
      return rounds;
    },
    runs(ruleId) {
      return w.s.runtime.db.all<AutomationRunRow>(
        ruleId
          ? "SELECT * FROM automation_run WHERE rule_id = $r ORDER BY created_at, id"
          : "SELECT * FROM automation_run ORDER BY created_at, id",
        ruleId ? { r: ruleId } : undefined,
      );
    },
    timers(ruleId) {
      return w.s.runtime.db.all<AutomationTimerRow>(
        ruleId
          ? "SELECT * FROM automation_timer WHERE rule_id = $r ORDER BY created_at, id"
          : "SELECT * FROM automation_timer ORDER BY created_at, id",
        ruleId ? { r: ruleId } : undefined,
      );
    },
    state: (entity, id) => w.s.runtime.authority.store.get(entity, id),
    notes(personId, kind) {
      const out: EntityState[] = [];
      for (const st of w.s.runtime.authority.store.scan("notification")) {
        if (st.cls !== "editable") continue;
        if (personId !== undefined && st.fields.person_id !== personId) continue;
        if (kind !== undefined && st.fields.kind !== kind) continue;
        out.push(st);
      }
      return out.sort((a, b) => a.entity_id.localeCompare(b.entity_id));
    },
    async reopen() {
      w.s = await w.s.reopen();
      for (const c of [admin, manager, tech, operator]) c.server = w.s;
    },
    close() {
      w.s.destroy();
    },
  };

  // The fixtures: written by the server before any rule exists, so no run is made for them.
  const line = await w.write("asset", "create", { site_id: site, name: "Line 1", kind: "machine" });
  const child = await w.write("asset", "create", {
    site_id: site,
    name: "Press 1",
    parent_id: line,
  });
  const category = await w.write("category", "create", {
    name: "Electrical",
    applies_to: "work_order",
    responsible_id: tech.person_id,
  });
  const team = await w.write("team", "create", {
    site_id: site,
    name: "Mechanics",
    member_ids: [tech.person_id, manager.person_id],
  });
  const template = await w.write("work_order_template", "create", {
    site_id: site,
    name: "Inspect machine",
    title: "Inspect the machine",
    type: "inspection",
    priority: "high",
  });
  const shift = await w.write("shift", "create", {
    site_id: site,
    name: "Day",
    starts: "07:00",
    ends: "15:30",
    days: [1, 2, 3, 4, 5],
  });
  w.ids = { line, child, category, team, template, shift };
  // Let the follower pass the fixtures (no rules: nothing is made), then the world is quiet.
  await w.s.runtime.followers.runNow();
  return w;
}

/** The text of every tick of a run's result, for a short assertion. */
export function resultOf(run: AutomationRunRow): Array<[string, string, string | null]> {
  const results = JSON.parse(run.results ?? "[]") as Array<{
    type: string;
    status: string;
    reason: string | null;
  }>;
  return results.map((r) => [r.type, r.status, r.reason]);
}
