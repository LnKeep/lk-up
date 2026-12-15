// Custom roles (contracts §118; plan 6.1 П4; parity A7): a custom role is a base role minus
// switches. This module is the catalog of the sixteen switches, how a person's switches are
// derived from their memberships (one function for the server and the device), and the money
// columns «See costs, prices and pay rates» hides. The matrix itself (`permissions.ts`) applies the
// switches — after the base rule said yes, in one place, and only to take away.

import type { EntityName } from "./registry.ts";
import type { OrgModule } from "./tables/core.ts";
import { type CUSTOM_ROLE_BASES, ROLES } from "./tables/people.ts";
import type { Role } from "./zod/enums.ts";

export type CustomRoleBase = (typeof CUSTOM_ROLE_BASES)[number];

/**
 * The capabilities a custom role may take away (contracts §118.2), in the order the matrix tries
 * them (the first that matches names the refusal) and Settings → Roles lists them.
 */
export const ROLE_SWITCHES = [
  "create_work_orders",
  "close_work_orders",
  "reopen_work_orders",
  "edit_finished_work_orders",
  "approve_work_orders",
  "delete_records",
  "triage_requests",
  "use_parts",
  "adjust_stock",
  "edit_parts",
  "write_purchase_orders",
  "approve_purchase_orders",
  "edit_pm",
  "edit_assets",
  "edit_vendors",
  "see_costs",
] as const;
export type RoleSwitch = (typeof ROLE_SWITCHES)[number];

export function isRoleSwitch(value: unknown): value is RoleSwitch {
  return typeof value === "string" && (ROLE_SWITCHES as readonly string[]).includes(value);
}

/** The bases whose matrix allows the action today: a switch applies to these and no others. */
export const SWITCH_BASES: Readonly<Record<RoleSwitch, readonly CustomRoleBase[]>> = {
  create_work_orders: ["technician", "manager"],
  close_work_orders: ["operator", "technician", "manager"],
  reopen_work_orders: ["operator", "technician", "manager"],
  edit_finished_work_orders: ["operator", "technician", "manager"],
  approve_work_orders: ["manager"],
  delete_records: ["manager"],
  triage_requests: ["manager"],
  use_parts: ["technician", "manager"],
  adjust_stock: ["manager"],
  edit_parts: ["manager"],
  write_purchase_orders: ["technician", "manager"],
  approve_purchase_orders: ["manager"],
  edit_pm: ["manager"],
  edit_assets: ["manager"],
  edit_vendors: ["manager"],
  see_costs: ["viewer", "technician", "manager"],
};

/** Where Settings → Roles lists a switch, in the order of the groups. */
export const SWITCH_GROUPS = [
  "work_orders",
  "requests",
  "parts",
  "purchasing",
  "planning",
  "money",
] as const;
export type SwitchGroup = (typeof SWITCH_GROUPS)[number];

export const SWITCH_GROUP: Readonly<Record<RoleSwitch, SwitchGroup>> = {
  create_work_orders: "work_orders",
  close_work_orders: "work_orders",
  reopen_work_orders: "work_orders",
  edit_finished_work_orders: "work_orders",
  approve_work_orders: "work_orders",
  delete_records: "work_orders",
  triage_requests: "requests",
  use_parts: "parts",
  adjust_stock: "parts",
  edit_parts: "parts",
  write_purchase_orders: "purchasing",
  approve_purchase_orders: "purchasing",
  edit_pm: "planning",
  edit_assets: "planning",
  edit_vendors: "planning",
  see_costs: "money",
};

/**
 * Whether Settings → Roles offers a switch (contracts §118.2, §118.5). `see_costs` is not offered in
 * this wave: its rendering (step 7 of §118) is a later track that waits for the owner. The key stays in
 * the catalog so a value stored with it stays valid, but nothing shows it, nothing reads it as off
 * (`switchedOff` answers false for it) and it implies nothing.
 */
export const SWITCH_OFFERED: Readonly<Record<RoleSwitch, boolean>> = {
  create_work_orders: true,
  close_work_orders: true,
  reopen_work_orders: true,
  edit_finished_work_orders: true,
  approve_work_orders: true,
  delete_records: true,
  triage_requests: true,
  use_parts: true,
  adjust_stock: true,
  edit_parts: true,
  write_purchase_orders: true,
  approve_purchase_orders: true,
  edit_pm: true,
  edit_assets: true,
  edit_vendors: true,
  see_costs: false,
};

/** The switches Settings → Roles lists, in catalog order. */
export const OFFERED_SWITCHES: readonly RoleSwitch[] = ROLE_SWITCHES.filter(
  (key) => SWITCH_OFFERED[key],
);

/** The optional module a switch belongs to: while it is off the switch has nothing to take away. */
export const SWITCH_MODULE: Readonly<Partial<Record<RoleSwitch, OrgModule>>> = {
  approve_work_orders: "approvals",
  use_parts: "parts",
  adjust_stock: "parts",
  edit_parts: "parts",
  write_purchase_orders: "parts",
  approve_purchase_orders: "parts",
  edit_pm: "pm",
  edit_vendors: "vendors",
};

/**
 * Switches that are taken away together (contracts §118.2): the key off ⇒ every key it lists off,
 * each only where it applies to the base. No purchase order writing ⇒ no purchase order approval
 * (Approve is one `writeMany` of the approval and the order's `status`). «See costs» is not offered
 * in this wave and implies nothing: the two approval switches stand alone.
 */
export const SWITCH_IMPLIES: Readonly<Partial<Record<RoleSwitch, readonly RoleSwitch[]>>> = {
  write_purchase_orders: ["approve_purchase_orders"],
};

/**
 * What a refusal says a role may not do (English; the reason is `role_switch_off: <key>: this role
 * may not <phrase>`). None starts with «change»: an old phone's `parseReason` would read field
 * names after «may not change». `see_costs` takes nothing away, so its phrase is never a reason.
 */
export const SWITCH_PHRASES: Readonly<Record<RoleSwitch, string>> = {
  create_work_orders: "create work orders",
  close_work_orders: "close work orders",
  reopen_work_orders: "reopen done or closed work orders",
  edit_finished_work_orders: "edit done or closed work orders",
  approve_work_orders: "approve or reject work orders",
  delete_records: "delete this record",
  triage_requests: "accept, decline or merge requests",
  use_parts: "use, return or reserve parts",
  adjust_stock: "receive, adjust, transfer or count stock",
  edit_parts: "edit parts, limits or storerooms",
  write_purchase_orders: "create or edit purchase orders",
  approve_purchase_orders: "approve or reject purchase orders",
  edit_pm: "plan PM schedules, procedures or templates",
  edit_assets: "edit assets, locations, meters or asset templates",
  edit_vendors: "edit vendors, their prices or documents",
  see_costs: "see costs, prices or pay rates",
};

/** Whether a switch applies to a base role (a key that does not apply is never stored). */
export function switchApplies(key: RoleSwitch, base: Role): boolean {
  return (SWITCH_BASES[key] as readonly Role[]).includes(base);
}

/**
 * The keys of `off` that contracts §118.2 allows for the base, in catalog order: unknown and
 * not-applicable keys dropped, the implications added (each only where it applies to the base).
 */
export function closedSwitches(base: Role, off: Iterable<unknown>): RoleSwitch[] {
  const set = new Set<RoleSwitch>();
  for (const key of off) if (isRoleSwitch(key) && switchApplies(key, base)) set.add(key);
  // The implication graph is two edges deep at most; iterate until nothing is added.
  for (let grew = true; grew; ) {
    grew = false;
    for (const key of [...set]) {
      for (const implied of SWITCH_IMPLIES[key] ?? []) {
        if (switchApplies(implied, base) && !set.has(implied)) {
          set.add(implied);
          grew = true;
        }
      }
    }
  }
  return ROLE_SWITCHES.filter((key) => set.has(key));
}

type Row = Readonly<Record<string, unknown>>;

/** The known switch keys of a `custom_role.switches` value (an array, or its JSON text), catalog order. */
export function knownSwitches(value: unknown): RoleSwitch[] {
  let list: unknown = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const set = new Set<unknown>(list);
  return ROLE_SWITCHES.filter((key) => set.has(key));
}

/**
 * Contracts §118.3: the switches a person has turned off, by site — one function for the server
 * (`actorFromMemberships`) and the device (`actorFromReplica`). For each live membership of the person
 * with a string `site_id`, a known role other than `admin` and a `custom_role_id` whose row exists
 * (deleted or not: the invariants keep a live membership off a deleted role, and if one slipped
 * through, taking away stays safe) the row's known keys in catalog order. Two memberships on one
 * site: the higher role's keys; equal roles: the union. A site with no key is left out, so the
 * result of a person without custom roles is `{}`.
 */
export function siteSwitchesOf(
  personId: string,
  memberships: Iterable<Row>,
  customRole: (id: string) => Row | undefined,
): Record<string, RoleSwitch[]> {
  const best = new Map<string, { rank: number; keys: Set<RoleSwitch> }>();
  for (const m of memberships) {
    if (m.person_id !== personId || m.deleted_at != null) continue;
    const site = m.site_id;
    if (typeof site !== "string") continue;
    const rank = ROLES.indexOf(m.role as Role);
    if (rank < 0) continue;
    const roleId = m.custom_role_id;
    const row =
      rank < ROLES.indexOf("admin") && typeof roleId === "string" ? customRole(roleId) : undefined;
    const keys = row ? knownSwitches(row.switches) : [];
    const known = best.get(site);
    if (!known || rank > known.rank) {
      best.set(site, { rank, keys: new Set(keys) });
    } else if (rank === known.rank) {
      for (const key of keys) known.keys.add(key);
    }
  }
  const result: Record<string, RoleSwitch[]> = {};
  for (const [site, { keys }] of best) {
    const list = ROLE_SWITCHES.filter((key) => keys.has(key));
    if (list.length > 0) result[site] = list;
  }
  return result;
}

/**
 * A person's switches by site as the matrix takes them (contracts §118.3): known keys only, sites
 * with none dropped, undefined when no site has a key — so an actor without custom roles is the
 * actor of before. Every copier of an `ActorCtx` (`toActor`, `matrixActor`, a session) goes through it.
 */
export function knownSiteSwitches(
  lists: Readonly<Record<string, readonly unknown[]>> | undefined,
): Record<string, RoleSwitch[]> | undefined {
  if (!lists) return undefined;
  const out: Record<string, RoleSwitch[]> = {};
  for (const site of Object.keys(lists)) {
    const keys = knownSwitches(lists[site]);
    if (keys.length > 0) out[site] = keys;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The entities `delete_records` takes the delete of (contracts §118.2): every entity the matrix lets a
 * manager delete beyond their own rows — the seven records the pages offer Delete… for (§46, §53,
 * §58.3), the other records and reference data a manager removes, and the lines and links under them.
 * A test derives this list from the registry and the matrix and fails when it differs (review L2), so
 * a new deletable entity has to be added here, or the test says which.
 */
export const DELETE_SWITCH_ENTITIES: ReadonlySet<EntityName> = new Set<EntityName>([
  // the records Delete… is offered for
  "work_order",
  "request",
  "asset",
  "location",
  "pm_schedule",
  "procedure",
  "meter",
  "document",
  "component_instance",
  "downtime_event",
  "part",
  "vendor",
  "purchase_order",
  // reference data and plant planning
  "team",
  "work_order_template",
  "asset_template",
  "hold_reason_def",
  "downtime_reason_def",
  "failure_code",
  "category",
  "skill",
  "shift",
  "shift_assignment",
  "tool",
  "person_certification",
  "storeroom",
  // the lines, links and shared items under a record
  "purchase_order_line",
  "vendor_part",
  "vendor_document",
  // Contracts §122.7: a site's budget (a GL code is never deleted, so it is not here).
  "budget",
  "part_compatibility",
  "part_site_limits",
  "part_storeroom_limits",
  "part_reservation",
  "floor_plan_pin",
  "work_order_asset",
  "custom_field_value",
  "document_link",
  "saved_report",
  "dashboard",
]);

/**
 * What may change on a done or closed work order without being «editing» it (contracts §118.2,
 * `edit_finished_work_orders`): its status moves and their stamps — the stamps only together with
 * a status move (a patch without one may carry `updated_at` alone).
 */
export const FINISHED_WO_MOVE_FIELDS = [
  "status",
  "hold_reason",
  "hold_reason_def_id",
  "closed_at",
  "closed_by",
  "updated_at",
] as const;

/**
 * Contracts §118.5: the columns that carry money, per entity — the eleven the survey found, and
 * the twelfth with the budget of §122.4. What
 * «See costs, prices and pay rates» hides on screens and in server outputs; not a confidentiality
 * boundary (the rows keep the numbers on the person's device).
 */
export const MONEY_FIELDS: Partial<Record<EntityName, readonly string[]>> = {
  asset: ["purchase_cost"],
  part: ["unit_cost"],
  inventory_movement: ["unit_cost_at"],
  labor_entry: ["rate_at"],
  additional_cost: ["amount"],
  approval: ["amount"],
  purchase_order: ["invoice_amount"],
  purchase_order_line: ["unit_price"],
  po_approval: ["amount"],
  vendor_part: ["unit_price"],
  person: ["hourly_rate"],
  // Contracts §122.7: a site's budget, in the site's currency.
  budget: ["amount"],
};

/** The row without its money columns (the same object when the entity has none). */
export function withoutMoney<T extends Row>(entity: EntityName, row: T): T {
  const fields = MONEY_FIELDS[entity];
  if (!fields) return row;
  if (!fields.some((f) => Object.hasOwn(row, f))) return row;
  const copy: Record<string, unknown> = { ...row };
  for (const f of fields) delete copy[f];
  return copy as T;
}
