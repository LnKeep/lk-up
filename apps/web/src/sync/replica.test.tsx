import {
  type Actor,
  CUSTOM_ROLE_BASES,
  canWrite,
  ROLE_SWITCHES,
  ROLES,
  type Row,
  type WriteAction,
} from "@lkup/schema";
import {
  actorFromMemberships,
  type EditableState,
  type EntityState,
  schemaPolicies,
} from "@lkup/sync";
import { renderHook, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAdminRig, SITE_1, SITE_2 } from "../__tests__/admin-rig.tsx";
import { activateLocale } from "../i18n.ts";
import { clearSessionToken } from "../lib/session.ts";
import { useSync } from "./context.tsx";
import {
  actorFromReplica,
  fieldString,
  higherRole,
  liveEditable,
  useLive,
  usePendingKeys,
  useReplica,
  useRole,
} from "./replica.ts";

describe("replica hooks", () => {
  beforeEach(async () => {
    await activateLocale("en");
  });
  afterEach(() => {
    clearSessionToken();
  });

  it("useRole is the highest role of the signed-in person's memberships", async () => {
    const rig = await createAdminRig(30, { role: "admin", sites: [SITE_1, SITE_2] });
    const { result } = renderHook(() => ({ role: useRole(), sync: useSync() }), {
      wrapper: ({ children }) => <rig.App>{children}</rig.App>,
    });
    await waitFor(() => expect(result.current.sync.ready).toBe(true));
    await waitFor(() => expect(result.current.role).toBe("admin"));

    const manager = await createAdminRig(31, { role: "manager", sites: [SITE_1] });
    const m = renderHook(() => useRole(), {
      wrapper: ({ children }) => <manager.App>{children}</manager.App>,
    });
    await waitFor(() => expect(m.result.current).toBe("manager"));
  });

  it("higherRole follows ROLES order", () => {
    expect(higherRole(null, "operator")).toBe("operator");
    expect(higherRole("operator", "manager")).toBe("manager");
    expect(higherRole("admin", "technician")).toBe("admin");
  });

  it("useReplica / useLive read the view; liveEditable drops soft-deleted rows", async () => {
    const rig = await createAdminRig(32);
    const { result } = renderHook(() => ({ all: useReplica("site"), live: useLive("site") }), {
      wrapper: ({ children }) => <rig.App>{children}</rig.App>,
    });
    await waitFor(() => expect(result.current.live).toHaveLength(2));
    expect(result.current.all.map((s) => fieldString(s, "name")).sort()).toEqual([
      "Site 1",
      "Site 2",
    ]);
    const deleted = liveEditable([
      { cls: "editable", entity: "site", entity_id: "x", fields: { deleted_at: 1 }, _clocks: {} },
      { cls: "editable", entity: "site", entity_id: "y", fields: {}, _clocks: {} },
    ]);
    expect(deleted.map((s) => s.entity_id)).toEqual(["y"]);
  });

  it("usePendingKeys names the records with ops in the outbox until the server confirms them", async () => {
    const rig = await createAdminRig(33);
    rig.flags.offline = true;
    const { result } = renderHook(
      () => ({ sync: useSync(), pending: usePendingKeys(), people: useLive("person") }),
      { wrapper: ({ children }) => <rig.App>{children}</rig.App> },
    );
    await waitFor(() => expect(result.current.sync.ready).toBe(true));
    const before = result.current.people.length;
    const op = await result.current.sync.write({
      entity: "person",
      kind: "create",
      payload: { name: "Offline Olga" },
    });
    await waitFor(() => expect(result.current.pending.has(`person/${op.entity_id}`)).toBe(true));
    // the view shows the new person before the server has it
    expect(result.current.people).toHaveLength(before + 1);
    expect(rig.authority.store.get("person", op.entity_id)).toBeUndefined();
    rig.flags.offline = false;
    await result.current.sync.syncNow();
    await waitFor(() => expect(result.current.pending.size).toBe(0));
    expect(rig.authority.store.get("person", op.entity_id)?.fields.name).toBe("Offline Olga");
  });
});

// P3 (contracts §118.3, §118.6): the device and the server derive the same actor — the web's
// `actorFromReplica` over the view's memberships and custom roles, `toActor(actorFromMemberships(…))`
// over the authority's state — so `canWrite` agrees on every write, switches included.
describe("actorFromReplica ≡ the server's actor (P3)", () => {
  const P = "01J9Z3M4Q8R2T6V0W5X7Y9ZPA1";
  const OTHER = "01J9Z3M4Q8R2T6V0W5X7Y9ZPA2";
  const SITES = [
    "01J9Z3M4Q8R2T6V0W5X7Y9ZSA1",
    "01J9Z3M4Q8R2T6V0W5X7Y9ZSB1",
    "01J9Z3M4Q8R2T6V0W5X7Y9ZSC1",
  ] as const;
  const [A, B, C] = SITES;

  const editable = (
    entity: string,
    id: string,
    fields: Record<string, unknown>,
  ): EditableState => ({ cls: "editable", entity, entity_id: id, fields, _clocks: {} });

  const arbRoleRow = fc.record({
    base: fc.constantFrom(...CUSTOM_ROLE_BASES),
    switches: fc.subarray([...ROLE_SWITCHES]),
    deleted: fc.boolean(),
  });
  const arbWorld = fc.record({
    roles: fc.array(arbRoleRow, { minLength: 1, maxLength: 3 }),
    memberships: fc.array(
      fc.record({
        person: fc.constantFrom(P, P, OTHER),
        site: fc.constantFrom(...SITES),
        role: fc.constantFrom(...ROLES),
        // an index into the roles, or none / an id nobody holds
        custom: fc.option(fc.nat(4), { nil: undefined }),
        deleted: fc.boolean(),
      }),
      { maxLength: 6 },
    ),
  });

  /** The writes the matrix is asked about: every switch's entity, at each site, org-wide too. */
  function probes(): Array<[string, WriteAction, Row, Row | undefined]> {
    const out: Array<[string, WriteAction, Row, Row | undefined]> = [];
    for (const site_id of [...SITES, null]) {
      out.push(
        ["work_order", "create", { site_id }, undefined],
        ["work_order", "update", { site_id, status: "in_progress" }, { status: "closed" }],
        ["work_order", "update", { site_id, status: "done" }, { status: "open" }],
        ["work_order", "update", { site_id, status: "closed" }, { title: "x" }],
        ["work_order", "delete", { site_id, status: "open" }, undefined],
        ["inventory_movement", "append", { site_id, reason: "consumption" }, undefined],
        ["inventory_movement", "append", { site_id, reason: "receipt" }, undefined],
        ["part_reservation", "create", { site_id }, undefined],
        ["part", "update", { site_id }, { name: "x" }],
        ["purchase_order", "create", { site_id, status: "draft" }, undefined],
        ["pm_schedule", "update", { site_id }, { title: "x" }],
        ["asset", "update", { site_id }, { name: "x" }],
        ["asset", "update", { site_id }, { site_id: A }],
        ["vendor", "update", { site_id }, { name: "x" }],
        ["request", "update", { site_id, status: "new" }, { status: "accepted" }],
        ["stock_count", "create", { site_id }, undefined],
      );
    }
    return out;
  }

  it("the same actor (site order aside) and the same canWrite on every probe, for random memberships and roles", () => {
    fc.assert(
      fc.property(arbWorld, ({ roles, memberships }) => {
        const roleIds = roles.map((_, i) => `01J9Z3M4Q8R2T6V0W5X7Y9ZRL${i}`);
        const states: EntityState[] = [
          ...roles.map((r, i) =>
            editable("custom_role", roleIds[i] as string, {
              name: `Role ${i}`,
              base_role: r.base,
              switches: r.switches,
              deleted_at: r.deleted ? 1 : null,
            }),
          ),
          ...memberships.map((m, i) =>
            editable("membership", `01J9Z3M4Q8R2T6V0W5X7Y9ZMB${i}`, {
              person_id: m.person,
              site_id: m.site,
              role: m.role,
              custom_role_id: m.custom === undefined ? null : (roleIds[m.custom] ?? "01J9ZMISSING"),
              deleted_at: m.deleted ? 1 : null,
            }),
          ),
        ];
        const scan = (entity: string) => states.filter((s) => s.entity === entity);
        const server = actorFromMemberships(P, scan);
        const live = states.filter((s) => s.entity === "membership" && !s.fields.deleted_at);
        const byId = new Map(states.map((s) => [s.entity_id, s.fields]));
        const device = actorFromReplica(P, live as EditableState[], (id) => byId.get(id));
        if (server === null) {
          expect(device).toBeNull();
          return;
        }
        const serverActor = schemaPolicies.toActor(server);
        expect(device).not.toBeNull();
        const sorted = (a: Actor): Actor => ({ ...a, site_ids: [...a.site_ids].sort() });
        expect(sorted(device as Actor)).toEqual(sorted(serverActor));
        for (const [entity, action, row, patch] of probes()) {
          const ctx = { parent: () => undefined };
          expect(
            canWrite(device as Actor, entity as never, action, row, patch, ctx),
            `${entity} ${action} ${JSON.stringify(row)} ${JSON.stringify(patch)}`,
          ).toEqual(canWrite(serverActor, entity as never, action, row, patch, ctx));
        }
      }),
      { numRuns: 300 },
    );
  });

  it("no custom role anywhere: the actor of before, with no site_switches key", () => {
    const live = [
      editable("membership", "M1", { person_id: P, site_id: A, role: "technician" }),
      editable("membership", "M2", {
        person_id: P,
        site_id: B,
        role: "manager",
        custom_role_id: null,
      }),
    ];
    const actor = actorFromReplica(P, live, () => undefined);
    expect(actor).toEqual({
      person_id: P,
      role: "manager",
      site_ids: [A, B],
      site_roles: { [A]: "technician", [B]: "manager" },
    });
    expect(actor && "site_switches" in actor).toBe(false);
    expect(actorFromReplica(P, [], () => undefined)).toBeNull();
    expect(actorFromReplica(OTHER, live, () => undefined)).toBeNull();
    expect(C).toBeDefined();
  });

  it("a deleted role still takes away; a missing one takes nothing", () => {
    const live = [
      editable("membership", "M1", {
        person_id: P,
        site_id: A,
        role: "technician",
        custom_role_id: "R1",
      }),
      editable("membership", "M2", {
        person_id: P,
        site_id: B,
        role: "technician",
        custom_role_id: "R2",
      }),
    ];
    const roles: Record<string, Record<string, unknown>> = {
      R1: { name: "Gone", base_role: "technician", switches: ["use_parts"], deleted_at: 5 },
    };
    expect(actorFromReplica(P, live, (id) => roles[id])?.site_switches).toEqual({
      [A]: ["use_parts"],
    });
  });
});
