// The reserved id (review of contracts §115, 04.10, finding 1): `SYSTEM_ACTOR_ID` is the actor of
// the instance's own ops and has no person row, but `Authority.getActor` answers for it with an
// admin over every site. A person row with that id would let anything that binds "a person" to a
// request (a token, an invite, a session) act as the instance, past the matrix and the e-records
// exemption. So no record may ever be made under that id, by anybody: every entity's policy
// carries `reservedIdInvariant`, and the authority refuses a create / append / retract of it.

import { SYNCED_ENTITIES, SYSTEM_ACTOR_ID, type SyncedEntityName, TABLES } from "@lkup/schema";
import { describe, expect, it } from "vitest";
import { EntityStore } from "../merge.ts";
import type { Op, OpKind } from "../op.ts";
import { createStand, pushAccepted, SITE_1 } from "../testkit.ts";
import { ulid } from "../ulid.ts";
import { RESERVED_ENTITY_ID, reservedIdInvariant, schemaRegistry } from "./index.ts";

const T = Date.UTC(2026, 9, 4, 15, 0, 0);

/** The op kinds that make a record under `op.entity_id`, per class. */
function creating(entity: SyncedEntityName): OpKind[] {
  return TABLES[entity].kind === "append-only" ? ["append", "retract"] : ["create"];
}

function opOf(entity: string, kind: OpKind, entityId: string, payload = {}): Op {
  return {
    op_id: ulid(T),
    hlc: `${String(T).padStart(15, "0")}-0000-node`,
    node_id: ulid(T),
    actor_id: ulid(T),
    entity,
    entity_id: entityId,
    kind,
    payload,
    schema_v: 1,
    sig: "",
  };
}

describe("the reserved id (SYSTEM_ACTOR_ID) is never a record's id", () => {
  it("the invariant refuses every creating kind of the id and lets any other id pass", () => {
    const store = new EntityStore(schemaRegistry());
    const ctx = (op: Op) => ({ op, current: undefined, lookup: store.lookup, scan: store.scan });
    for (const kind of ["create", "append", "retract"] as const) {
      expect(reservedIdInvariant(ctx(opOf("person", kind, SYSTEM_ACTOR_ID)))).toBe(
        RESERVED_ENTITY_ID,
      );
      expect(reservedIdInvariant(ctx(opOf("person", kind, ulid(T))))).toBeNull();
    }
    // an update or a delete names a record that exists; there is none under the id to touch
    for (const kind of ["update", "delete"] as const) {
      expect(reservedIdInvariant(ctx(opOf("person", kind, SYSTEM_ACTOR_ID)))).toBeNull();
    }
  });

  it("is registered for every synced entity: its policy's own chain refuses the id first", () => {
    const registry = schemaRegistry();
    const store = new EntityStore(schemaRegistry());
    expect(SYNCED_ENTITIES.length).toBeGreaterThan(60);
    for (const entity of SYNCED_ENTITIES) {
      const policy = registry.get(entity);
      expect(policy, entity).toBeDefined();
      for (const kind of creating(entity)) {
        const op = opOf(entity, kind, SYSTEM_ACTOR_ID);
        let reason: string | null = null;
        for (const inv of policy?.invariants ?? []) {
          reason = inv({ op, current: undefined, lookup: store.lookup, scan: store.scan });
          if (reason) break;
        }
        expect(reason, `${entity} ${kind}`).toBe(RESERVED_ENTITY_ID);
      }
    }
  });

  it("through Authority.push: even the instance-like admin cannot make a person with the id", async () => {
    const stand = await createStand({ seed: 77, systemWrites: true });
    const { authority, system } = stand;
    const res = await authority.push(
      [
        await system.op("person", SYSTEM_ACTOR_ID, "create", { name: "Shadow" }),
        await system.op("location", SYSTEM_ACTOR_ID, "create", { site_id: SITE_1, name: "Hall" }),
      ],
      { node_id: system.node_id },
    );
    expect(res.accepted).toEqual([]);
    expect(res.rejected.map((r) => r.reason)).toEqual([RESERVED_ENTITY_ID, RESERVED_ENTITY_ID]);
    expect(authority.store.get("person", SYSTEM_ACTOR_ID)).toBeUndefined();
    expect(authority.store.get("location", SYSTEM_ACTOR_ID)).toBeUndefined();
    // the control: the same op under another id is taken
    await pushAccepted(authority, system, [
      await system.op("person", system.newId(), "create", { name: "Real" }),
    ]);
  });
});
