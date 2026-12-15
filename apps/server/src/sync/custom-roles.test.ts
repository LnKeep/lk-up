// Custom roles on the server (contracts §118): the registry's actors re-derived after a `custom_role`
// op and at a restart, the session and the matrix actor carrying the switches, the station — the
// actor and the session it answers with — carrying the person's switches at the station's site (a
// station push of a switched-off write is refused), the leads that a notice goes to (`siteLeads`
// with `needs`: an approval, a PO approval, a new request), and the three audit kinds (written for
// live ops only — never on a restart or while the demo plant is imported, with `who` = the op's
// actor). The money rendering of «See costs» (exports, the sheet, the PO file, scheduled reports)
// is a later pass and has its tests with it.

import { canWrite, roleSwitchOffReason, ulid } from "@lkup/schema";
import type { AcceptedOp, EditableState, EntityState, Op } from "@lkup/sync";
import { fillOpPayload, signOp } from "@lkup/sync";
import { afterEach, describe, expect, it } from "vitest";
import { approvalDrafts } from "./approvals.ts";
import { RoleAudit } from "./custom-roles.ts";
import { forOthers, type RuleContext, rulesFor, siteLeads } from "./notify-rules.ts";
import { poApprovalDrafts } from "./purchasing-notices.ts";
import { matrixActor, sessionActor } from "./session-actor.ts";
import {
  pinSignIn,
  push,
  reportAs,
  type StationWorld,
  stationServers,
  stationWorld,
} from "./station-testkit.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
  for (const s of stationServers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

async function server(): Promise<TestServer> {
  const s = await createTestServer();
  servers.push(s);
  return s;
}

const store = (s: TestServer) => s.runtime.authority.store;
const membershipOf = (s: TestServer, person: string, site: string): string => {
  const m = [...store(s).scan("membership")].find(
    (x) =>
      x.cls === "editable" &&
      x.fields.person_id === person &&
      x.fields.site_id === site &&
      !x.fields.deleted_at,
  );
  if (!m) throw new Error("no membership");
  return m.entity_id;
};

/** A custom role made by the admin through sync, then given to the person's membership at the site. */
async function giveRole(
  s: TestServer,
  admin: TestClient,
  person: string,
  site: string,
  base: string,
  name: string,
  switches: string[],
): Promise<string> {
  s.clock.advance(1000);
  const role = await admin.node.localWrite({
    entity: "custom_role",
    kind: "create",
    payload: { name, base_role: base, switches },
  });
  await admin.node.localWrite({
    entity: "membership",
    entity_id: membershipOf(s, person, site),
    kind: "update",
    payload: { role: base, custom_role_id: role.entity_id },
  });
  const out = await admin.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
  return role.entity_id;
}

/**
 * The same through the server's own signature (`instanceOps`): the station world runs on a manual
 * clock two days before the real one, which a client node's clock would be refused for (`hlc_drift`).
 */
async function giveRoleByServer(
  s: TestServer,
  person: string,
  site: string,
  base: string,
  name: string,
  switches: string[],
): Promise<string> {
  const now = s.clock.now();
  const role = ulid(now);
  const res = await s.runtime.instanceOps([
    {
      entity: "custom_role",
      entity_id: role,
      kind: "create",
      payload: { name, base_role: base, switches, created_at: now, updated_at: now },
    },
    {
      entity: "membership",
      entity_id: membershipOf(s, person, site),
      kind: "update",
      payload: { role: base, custom_role_id: role, updated_at: now },
    },
  ]);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
  return role;
}

async function writeRoleByServer(
  s: TestServer,
  roleId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  s.clock.advance(1000);
  // An update names the value it saw (`_base`, as a client's `localWrite` adds): the current one.
  const held = s.runtime.authority.store.get("custom_role", roleId);
  const clocks = held?.cls === "editable" ? held._clocks : {};
  const res = await s.runtime.instanceOps([
    {
      entity: "custom_role",
      entity_id: roleId,
      kind: "update",
      payload: {
        ...payload,
        updated_at: s.clock.now(),
        _base: Object.fromEntries(
          Object.keys(payload).map((field) => [field, clocks[field]?.op_id ?? null]),
        ),
      },
    },
  ]);
  expect(res.rejected).toEqual([]);
}

async function writeRole(
  s: TestServer,
  admin: TestClient,
  roleId: string,
  kind: "update" | "delete",
  payload: Record<string, unknown>,
): Promise<void> {
  s.clock.advance(1000);
  await admin.node.localWrite({ entity: "custom_role", entity_id: roleId, kind, payload });
  const out = await admin.sync();
  expect(out.push?.rejected ?? []).toEqual([]);
}

function audits(s: TestServer, what: string) {
  return s.runtime.listAudit(1000).filter((e) => e.what === what);
}

describe("the registry's actors follow the custom roles (contracts §118.11)", () => {
  it("a membership op and a custom_role op re-derive the person; a restart derives them again", async () => {
    let s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const ann = await inviteFor(admin, "Ann", "technician", site);
    const bob = await inviteFor(admin, "Bob", "technician", site);
    const swOf = (srv: TestServer, p: string) => srv.runtime.authority.getActor(p)?.site_switches;
    expect(swOf(s, ann.person_id)).toBeUndefined();

    const role = await giveRole(
      s,
      admin,
      ann.person_id,
      site,
      "technician",
      "Technician without parts",
      ["use_parts"],
    );
    expect(swOf(s, ann.person_id)).toEqual({ [site]: ["use_parts"] });
    expect(swOf(s, bob.person_id)).toBeUndefined();

    // the role's switches change: everyone who holds it follows, nobody else is touched
    await giveRole(s, admin, bob.person_id, site, "technician", "Plain", []);
    await writeRole(s, admin, role, "update", {
      switches: ["edit_finished_work_orders", "use_parts"],
      updated_at: s.clock.now(),
    });
    expect(swOf(s, ann.person_id)).toEqual({ [site]: ["edit_finished_work_orders", "use_parts"] });
    expect(swOf(s, bob.person_id)).toBeUndefined();

    // a restart re-derives from state (`syncAllActors`), the switches included
    s = await s.reopen();
    servers.push(s);
    expect(swOf(s, ann.person_id)).toEqual({ [site]: ["edit_finished_work_orders", "use_parts"] });

    // all back on: the key goes (the admin's client talks to the reopened server)
    admin.server = s;
    await writeRole(s, admin, role, "update", { switches: [], updated_at: s.clock.now() });
    expect(swOf(s, ann.person_id)).toBeUndefined();
  });

  it("the session carries the switches; sessionActor and matrixActor hand them to the matrix", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const mia = await inviteFor(admin, "Mia", "manager", site);
    await giveRole(s, admin, mia.person_id, site, "manager", "Manager without vendors", [
      "edit_vendors",
    ]);
    const client = await pairClient(s, mia.code, "phone", "mia phone");

    const ctx = await s.runtime.authenticate(client.token);
    if ("error" in ctx) throw new Error(ctx.error);
    expect(ctx.site_switches).toEqual({ [site]: ["edit_vendors"] });
    const actor = sessionActor(ctx);
    expect(actor?.site_switches).toEqual({ [site]: ["edit_vendors"] });
    expect(
      canWrite(
        actor as never,
        "vendor",
        "create",
        { id: ulid(), site_id: site, name: "V" },
        undefined,
        {},
      ),
    ).toEqual({
      ok: false,
      reason: roleSwitchOffReason("edit_vendors"),
    });
    // an admin's session has none; a registry actor reaches the matrix the same way
    const adminCtx = await s.runtime.authenticate(admin.token);
    if ("error" in adminCtx) throw new Error(adminCtx.error);
    expect("site_switches" in adminCtx).toBe(false);
    const registry = s.runtime.authority.getActor(mia.person_id);
    if (!registry) throw new Error("no actor");
    expect(matrixActor(registry).site_switches).toEqual({ [site]: ["edit_vendors"] });
    // unknown keys are dropped on the way
    expect(
      matrixActor({ ...registry, site_switches: { [site]: ["fly", "edit_vendors"] } })
        .site_switches,
    ).toEqual({ [site]: ["edit_vendors"] });
    expect(
      "site_switches" in matrixActor({ actor_id: "p", role: "manager", site_ids: [site] }),
    ).toBe(false);
  });
});

describe("stations carry the switches (contracts §118.8)", () => {
  /** A site-1 part with stock; the consumption a station signs for `person`. */
  async function stocked(w: StationWorld) {
    const part = ulid(w.s.clock.now());
    const room = [...store(w.s).scan("storeroom")].find(
      (r) => r.cls === "editable" && r.fields.site_id === w.site,
    )?.entity_id;
    expect(room, "the site has its storeroom").toBeDefined();
    const now = w.s.clock.now();
    const res = await w.s.runtime.instanceOps([
      {
        entity: "part",
        entity_id: part,
        kind: "create",
        payload: { site_id: w.site, name: "Seal", code: "S-1", created_at: now, updated_at: now },
      },
      {
        entity: "inventory_movement",
        entity_id: ulid(now + 1),
        kind: "append",
        payload: {
          site_id: w.site,
          part_id: part,
          storeroom_id: room,
          delta: 20,
          reason: "receipt",
          by: "00000000000000000000000000",
          at: now,
        },
      },
    ]);
    expect(res.rejected).toEqual([]);
    const consume = async (personId: string, reason = "consumption"): Promise<Op> =>
      signOp(
        {
          op_id: ulid(w.s.clock.now()),
          hlc: w.hlc.send(),
          node_id: w.tab.node.node_id,
          actor_id: personId,
          entity: "inventory_movement",
          entity_id: ulid(w.s.clock.now()),
          kind: "append",
          payload: fillOpPayload(
            "append",
            {
              site_id: w.site,
              part_id: part,
              storeroom_id: room,
              delta: reason === "return" ? 1 : -1,
              reason,
            },
            personId,
            w.s.clock.now(),
          ),
          schema_v: 1,
        },
        w.tab.node.keys.privateKey,
      );
    return { consume };
  }

  it("the station actor and the station session hold the switches of the station's site only; a push is refused", async () => {
    const w = await stationWorld();
    const { consume } = await stocked(w);
    const token = (await pinSignIn(w, w.ann, "1234")).body.token as string;

    // control: before the role, Ann's consumption goes through the tablet
    const before = await consume(w.ann);
    expect((await push(w, token, [before])).body.accepted).toEqual([before.op_id]);

    // Ann also works at the other plant, with another custom role there
    const now = w.s.clock.now();
    const elsewhere = ulid(now + 5);
    const otherRole = ulid(now + 6);
    expect(
      (
        await w.s.runtime.instanceOps([
          {
            entity: "custom_role",
            entity_id: otherRole,
            kind: "create",
            payload: {
              name: "Plant B technician",
              base_role: "technician",
              switches: ["create_work_orders"],
              created_at: now,
              updated_at: now,
            },
          },
          {
            entity: "membership",
            entity_id: elsewhere,
            kind: "create",
            payload: {
              person_id: w.ann,
              site_id: w.other,
              role: "technician",
              custom_role_id: otherRole,
              created_at: now,
              updated_at: now,
            },
          },
        ])
      ).rejected,
    ).toEqual([]);
    await giveRoleByServer(w.s, w.ann, w.site, "technician", "Technician without parts", [
      "use_parts",
    ]);
    expect(w.s.runtime.authority.getActor(w.ann)?.site_switches).toEqual({
      [w.site]: ["use_parts"],
      [w.other]: ["create_work_orders"],
    });

    // the station's actor: this site's switches, not the other plant's
    const actor = w.s.runtime.stations.actorFor(w.tab.node.node_id, w.ann);
    expect(actor).toMatchObject({
      actor_id: w.ann,
      role: "technician",
      site_ids: [w.site],
      site_switches: { [w.site]: ["use_parts"] },
    });
    // …and the session it answers with
    const ctx = await w.s.runtime.authenticate(token);
    if ("error" in ctx) throw new Error(ctx.error);
    expect(ctx).toMatchObject({
      role: "technician",
      site_ids: [w.site],
      station: { site_id: w.site },
    });
    expect(ctx.site_switches).toEqual({ [w.site]: ["use_parts"] });

    // the switched-off write is refused at the station; the neighbouring one is not
    const refused = await consume(w.ann);
    const res = await push(w, token, [refused]);
    expect(res.body.accepted).toEqual([]);
    expect(res.body.rejected).toEqual([
      { op_id: refused.op_id, reason: roleSwitchOffReason("use_parts") },
    ]);
    const back = await consume(w.ann, "return");
    expect((await push(w, token, [back])).body.rejected[0]?.reason).toBe(
      roleSwitchOffReason("use_parts"),
    );
    const report = await reportAs(w, w.ann);
    expect((await push(w, token, [report])).body.accepted).toEqual([report.op_id]);

    // someone without a custom role at the station: no key, nothing taken
    const bobToken = (await pinSignIn(w, w.bob, "5678")).body.token as string;
    const bobCtx = await w.s.runtime.authenticate(bobToken);
    if ("error" in bobCtx) throw new Error(bobCtx.error);
    expect("site_switches" in bobCtx).toBe(false);
    expect(
      "site_switches" in (w.s.runtime.stations.actorFor(w.tab.node.node_id, w.bob) as object),
    ).toBe(false);
  });

  it("the admin turns the switch back on: the same op from a fresh id is accepted at the station", async () => {
    const w = await stationWorld();
    const { consume } = await stocked(w);
    const role = await giveRoleByServer(
      w.s,
      w.ann,
      w.site,
      "technician",
      "Technician without parts",
      ["use_parts"],
    );
    const token = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    const refused = await consume(w.ann);
    expect((await push(w, token, [refused])).body.rejected[0]?.reason).toBe(
      roleSwitchOffReason("use_parts"),
    );

    await writeRoleByServer(w.s, role, { switches: [] });
    const again = await consume(w.ann);
    expect((await push(w, token, [again])).body.accepted).toEqual([again.op_id]);
    const ctx = await w.s.runtime.authenticate(token);
    if ("error" in ctx) throw new Error(ctx.error);
    expect("site_switches" in ctx).toBe(false);
    expect(w.s.runtime.stations.actorFor(w.tab.node.node_id, w.ann)).not.toHaveProperty(
      "site_switches",
    );
  });

  it("the station's session of a person is not widened by a switch at another plant", async () => {
    const w = await stationWorld();
    const role = ulid(w.s.clock.now());
    const now = w.s.clock.now();
    await w.s.runtime.instanceOps([
      {
        entity: "custom_role",
        entity_id: role,
        kind: "create",
        payload: {
          name: "Plant B technician",
          base_role: "technician",
          switches: ["use_parts"],
          created_at: now,
          updated_at: now,
        },
      },
      {
        entity: "membership",
        entity_id: ulid(now + 1),
        kind: "create",
        payload: {
          person_id: w.ann,
          site_id: w.other,
          role: "technician",
          custom_role_id: role,
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    const token = (await pinSignIn(w, w.ann, "1234")).body.token as string;
    const ctx = await w.s.runtime.authenticate(token);
    if ("error" in ctx) throw new Error(ctx.error);
    expect("site_switches" in ctx).toBe(false);
  });
});

// Leads ---------------------------------------------------------------------------------------------

const SYSTEM = "00000000000000000000000000";
const A = "01K00000000000000000000SA1";
const B = "01K00000000000000000000SB1";
const ADA = "01K00000000000000000000P03";
const MIA = "01K00000000000000000000P02";
const MAX = "01K00000000000000000000P05";
const TOM = "01K00000000000000000000P01";
const NOCOSTS = "01K00000000000000000000R01";
const NOTRIAGE = "01K00000000000000000000R02";
const PO = "01K0000000000000000000PO01";

function editable(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

function world(states: EditableState[]): RuleContext {
  return {
    get: (entity, id) => states.find((s) => s.entity === entity && s.entity_id === id),
    scan: (entity) => states.filter((s) => s.entity === entity) as EntityState[],
    creatorOf: () => null,
    systemActorId: SYSTEM,
  };
}

function op(
  entity: string,
  kind: AcceptedOp["kind"],
  actor: string,
  payload: Record<string, unknown>,
  entityId: string,
): AcceptedOp {
  return {
    op_id: "01K00000000000000000000OP1",
    hlc: "x",
    node_id: "01K00000000000000000000N01",
    actor_id: actor,
    entity,
    entity_id: entityId,
    kind,
    payload,
    schema_v: 1,
    sig: "",
    epoch_id: "01K00000000000000000000E01",
    server_seq: 1,
    content_hash: "h",
    result: { status: "accepted" },
  };
}

/**
 * Site A: Ada admin, Mia manager without costs (so, without approvals), Max manager without
 * triage; Tom technician. Mia also manages B.
 */
function plant(): RuleContext {
  const person = (id: string, name: string) => editable("person", id, { name });
  let m = 0;
  const membership = (
    person_id: string,
    site_id: string,
    role: string,
    custom_role_id: string | null = null,
  ) => editable("membership", `M${++m}`, { person_id, site_id, role, custom_role_id });
  return world([
    editable("site", A, { name: "Plant 1" }),
    editable("site", B, { name: "Plant 2" }),
    person(ADA, "Ada"),
    person(MIA, "Mia"),
    person(MAX, "Max"),
    person(TOM, "Tom"),
    membership(ADA, A, "admin"),
    membership(MIA, A, "manager", NOCOSTS),
    membership(MIA, B, "manager"),
    membership(MAX, A, "manager", NOTRIAGE),
    membership(TOM, A, "technician"),
    editable("custom_role", NOCOSTS, {
      name: "Manager without costs",
      base_role: "manager",
      switches: ["approve_work_orders", "approve_purchase_orders", "see_costs"],
    }),
    editable("custom_role", NOTRIAGE, {
      name: "Manager who cannot triage",
      base_role: "manager",
      switches: ["triage_requests"],
    }),
    editable("vendor", "01K0000000000000000000V001", { site_id: A, name: "Valley Supply" }),
    editable("purchase_order", PO, {
      site_id: A,
      vendor_id: "01K0000000000000000000V001",
      number: "PO-7",
      status: "submitted",
      created_at: 1000,
    }),
    editable("request", "01K00000000000000000000RQ1", {
      site_id: A,
      number: "REQ-1",
      title: "Noise",
      priority: "high",
      reporter_id: TOM,
    }),
  ]);
}

describe("siteLeads with `needs` (contracts §118.11)", () => {
  it("without `needs` the leads are the managers and admins of the site, custom roles included", () => {
    expect(siteLeads(plant(), A)).toEqual([ADA, MAX, MIA].sort());
    expect(siteLeads(plant(), B)).toEqual([MIA]);
  });

  it("with `needs` the leads whose switch is off at that site are left out; at another site they stay", () => {
    const ctx = plant();
    expect(siteLeads(ctx, A, "approve_work_orders")).toEqual([ADA, MAX].sort());
    expect(siteLeads(ctx, A, "approve_purchase_orders")).toEqual([ADA, MAX].sort());
    expect(siteLeads(ctx, A, "triage_requests")).toEqual([ADA, MIA].sort());
    // Mia's switches are those of A; at B she is a plain manager
    expect(siteLeads(ctx, B, "approve_work_orders")).toEqual([MIA]);
    // a key that none of them has off changes nothing
    expect(siteLeads(ctx, A, "use_parts")).toEqual(siteLeads(ctx, A));
  });

  it("the PO approval notice skips a lead who cannot approve; the request notice skips one who cannot triage", () => {
    const ctx = plant();
    const asked = op(
      "po_approval",
      "append",
      TOM,
      { purchase_order_id: PO, site_id: A, decision: "requested", by: TOM, at: 5000 },
      "01K0000000000000000000AP01",
    );
    expect(
      forOthers(asked, poApprovalDrafts(asked, ctx), ctx)
        .map((d) => d.person_id)
        .sort(),
    ).toEqual([ADA, MAX].sort());

    const created = op("request", "create", TOM, {}, "01K00000000000000000000RQ1");
    const drafts = rulesFor(created, undefined, ctx).filter((d) => d.kind === "request_new");
    expect(drafts.map((d) => d.person_id).sort()).toEqual([ADA, MIA].sort());
  });

  describe("a notice never reaches nobody (review L4)", () => {
    const NOTHING = "01K00000000000000000000R03";
    /** Site A has two managers and no admin, and the role of both has taken away what the notice asks. */
    function bare(): RuleContext {
      const person = (id: string, name: string) => editable("person", id, { name });
      const wo = "01K00000000000000000000WO1";
      return world([
        editable("site", A, { name: "Plant 1" }),
        person(MIA, "Mia"),
        person(MAX, "Max"),
        person(TOM, "Tom"),
        editable("membership", "M1", {
          person_id: MIA,
          site_id: A,
          role: "manager",
          custom_role_id: NOCOSTS,
        }),
        editable("membership", "M2", {
          person_id: MAX,
          site_id: A,
          role: "manager",
          custom_role_id: NOTHING,
        }),
        editable("membership", "M3", { person_id: TOM, site_id: A, role: "technician" }),
        editable("custom_role", NOCOSTS, {
          name: "Manager without approvals",
          base_role: "manager",
          switches: ["approve_work_orders", "approve_purchase_orders"],
        }),
        editable("custom_role", NOTHING, {
          name: "Manager who decides nothing",
          base_role: "manager",
          switches: ["approve_work_orders", "approve_purchase_orders", "triage_requests"],
        }),
        editable("work_order", wo, { site_id: A, number: "WO-7", title: "Gearbox" }),
        editable("vendor", "01K0000000000000000000V001", { site_id: A, name: "Valley Supply" }),
        editable("purchase_order", PO, {
          site_id: A,
          vendor_id: "01K0000000000000000000V001",
          number: "PO-7",
          status: "submitted",
          created_at: 1000,
        }),
        editable("request", "01K00000000000000000000RQ1", {
          site_id: A,
          number: "REQ-1",
          title: "Noise",
          priority: "high",
          reporter_id: TOM,
        }),
      ]);
    }

    it("siteLeads with `needs`: when the filter leaves nobody, the unfiltered leads", () => {
      const ctx = bare();
      expect(siteLeads(ctx, A)).toEqual([MAX, MIA].sort());
      for (const needs of ["approve_work_orders", "approve_purchase_orders"] as const) {
        expect(siteLeads(ctx, A, needs), needs).toEqual([MAX, MIA].sort());
      }
      // Mia may triage, Max may not: someone can act, so the filter stands
      expect(siteLeads(ctx, A, "triage_requests")).toEqual([MIA]);
    });

    it("the three kinds still tell someone: a work order approval, a PO approval, a new request", () => {
      const ctx = bare();
      // a work order approval asked for
      const row = {
        cls: "row" as const,
        entity: "approval",
        entity_id: "01K0000000000000000000AP02",
        op_id: "01K0000000000000000000AP02",
        hlc: "h1",
        actor_id: TOM,
        fields: {
          work_order_id: "01K00000000000000000000WO1",
          decision: "requested",
          by: TOM,
          at: 5000,
        },
        retracted_by: null,
      };
      expect(
        approvalDrafts(ctx, row)
          .map((d) => d.person_id)
          .sort(),
      ).toEqual([MAX, MIA].sort());
      // a purchase order approval asked for
      const asked = op(
        "po_approval",
        "append",
        TOM,
        { purchase_order_id: PO, site_id: A, decision: "requested", by: TOM, at: 5000 },
        "01K0000000000000000000AP01",
      );
      expect(
        forOthers(asked, poApprovalDrafts(asked, ctx), ctx)
          .map((d) => d.person_id)
          .sort(),
      ).toEqual([MAX, MIA].sort());
      // a new request: Mia may triage, Max may not — Mia is told, and the filter stands
      const created = op("request", "create", TOM, {}, "01K00000000000000000000RQ1");
      expect(
        rulesFor(created, undefined, ctx)
          .filter((d) => d.kind === "request_new")
          .map((d) => d.person_id),
      ).toEqual([MIA]);
    });

    it("a new request when nobody at the site may triage: the leads are told all the same", () => {
      const states: EditableState[] = [
        editable("site", A, { name: "Plant 1" }),
        editable("person", MIA, { name: "Mia" }),
        editable("person", MAX, { name: "Max" }),
        editable("person", TOM, { name: "Tom" }),
        editable("membership", "M1", {
          person_id: MIA,
          site_id: A,
          role: "manager",
          custom_role_id: NOTRIAGE,
        }),
        editable("membership", "M2", {
          person_id: MAX,
          site_id: A,
          role: "manager",
          custom_role_id: NOTRIAGE,
        }),
        editable("membership", "M3", { person_id: TOM, site_id: A, role: "technician" }),
        editable("custom_role", NOTRIAGE, {
          name: "Manager who cannot triage",
          base_role: "manager",
          switches: ["triage_requests"],
        }),
        editable("request", "01K00000000000000000000RQ1", {
          site_id: A,
          number: "REQ-1",
          title: "Noise",
          priority: "high",
          reporter_id: TOM,
        }),
      ];
      const ctx = world(states);
      expect(siteLeads(ctx, A, "triage_requests")).toEqual([MAX, MIA].sort());
      const created = op("request", "create", TOM, {}, "01K00000000000000000000RQ1");
      expect(
        rulesFor(created, undefined, ctx)
          .filter((d) => d.kind === "request_new")
          .map((d) => d.person_id)
          .sort(),
      ).toEqual([MAX, MIA].sort());
    });
  });

  it("the category's responsible person is told as before, whatever their switches", () => {
    const CAT = "01K00000000000000000000CA1";
    const ctx = world([
      editable("site", A, { name: "Plant 1" }),
      editable("person", ADA, { name: "Ada" }),
      editable("person", TOM, { name: "Tom" }),
      editable("person", MAX, { name: "Max" }),
      editable("membership", "M1", {
        person_id: ADA,
        site_id: A,
        role: "admin",
        custom_role_id: null,
      }),
      editable("membership", "M2", {
        person_id: TOM,
        site_id: A,
        role: "technician",
        custom_role_id: null,
      }),
      editable("membership", "M3", {
        person_id: MAX,
        site_id: A,
        role: "technician",
        custom_role_id: NOTRIAGE,
      }),
      editable("custom_role", NOTRIAGE, {
        name: "Technician w/o parts",
        base_role: "technician",
        switches: ["use_parts"],
      }),
      editable("category", CAT, { name: "Electrical", responsible_id: MAX }),
      editable("request", "01K00000000000000000000RQ1", {
        site_id: A,
        number: "REQ-1",
        title: "Noise",
        priority: "high",
        reporter_id: TOM,
        category_id: CAT,
      }),
    ]);
    const created = op("request", "create", TOM, {}, "01K00000000000000000000RQ1");
    const got = rulesFor(created, undefined, ctx)
      .filter((d) => d.kind === "request_new")
      .map((d) => d.person_id);
    expect(got.sort()).toEqual([ADA, MAX].sort());
  });
});

// Audit ---------------------------------------------------------------------------------------------

describe("the audit of custom roles (contracts §118.11)", () => {
  it("custom_role_saved, role_assigned and custom_role_removed — who is the op's actor, the node its node", async () => {
    const s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const ann = await inviteFor(admin, "Ann", "technician", site);
    const membership = membershipOf(s, ann.person_id, site);
    const savedOf = (role: string) =>
      audits(s, "custom_role_saved").filter(
        (e) => (e.detail as { custom_role_id?: string }).custom_role_id === role,
      );
    const assignedOf = () =>
      audits(s, "role_assigned").filter(
        (e) => (e.detail as { membership_id?: string }).membership_id === membership,
      );
    // the server's own membership create (Add person) is audited by its route, not here
    expect(assignedOf()).toEqual([]);

    const role = await giveRole(
      s,
      admin,
      ann.person_id,
      site,
      "technician",
      "Technician without parts",
      ["use_parts"],
    );
    expect(savedOf(role)).toHaveLength(1);
    expect(savedOf(role)[0]).toMatchObject({
      who: admin.person_id,
      node: admin.node.node_id,
      detail: {
        custom_role_id: role,
        name: "Technician without parts",
        base_role: "technician",
        switches: ["use_parts"],
      },
    });
    expect(assignedOf()).toHaveLength(1);
    expect(assignedOf()[0]).toMatchObject({
      who: admin.person_id,
      node: admin.node.node_id,
      detail: {
        membership_id: membership,
        person_id: ann.person_id,
        site_id: site,
        role: "technician",
        custom_role_id: role,
      },
    });

    // an update that names only the switches still says which role it is
    await writeRole(s, admin, role, "update", { switches: [], updated_at: s.clock.now() });
    expect(savedOf(role)).toHaveLength(2);
    expect(savedOf(role)[0]?.detail).toMatchObject({
      custom_role_id: role,
      name: "Technician without parts",
      base_role: "technician",
      switches: [],
    });

    // back to the built-in role, then the role is removed
    s.clock.advance(1000);
    await admin.node.localWrite({
      entity: "membership",
      entity_id: membership,
      kind: "update",
      payload: { role: "technician", custom_role_id: null },
    });
    expect((await admin.sync()).push?.rejected ?? []).toEqual([]);
    expect(assignedOf()).toHaveLength(2);
    expect(assignedOf()[0]).toMatchObject({
      who: admin.person_id,
      detail: { custom_role_id: null, role: "technician" },
    });
    await writeRole(s, admin, role, "delete", { deleted_at: s.clock.now() });
    const removed = audits(s, "custom_role_removed");
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({
      who: admin.person_id,
      node: admin.node.node_id,
      detail: { custom_role_id: role, name: "Technician without parts" },
    });

    // an update to a membership that names neither field writes nothing
    const total = s.runtime.listAudit(1000).length;
    s.clock.advance(1000);
    await admin.node.localWrite({
      entity: "membership",
      entity_id: membership,
      kind: "update",
      payload: { updated_at: s.clock.now() },
    });
    await admin.sync();
    expect(s.runtime.listAudit(1000)).toHaveLength(total);
  });

  it("a restart replays the log and audits nothing; the demo import (holdSideEffects) neither", async () => {
    let s = await server();
    const admin = await pairClient(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const ann = await inviteFor(admin, "Ann", "technician", site);
    await giveRole(s, admin, ann.person_id, site, "technician", "Technician without parts", [
      "use_parts",
    ]);
    const count = s.runtime.listAudit(1000).length;
    s = await s.reopen();
    servers.push(s);
    expect(s.runtime.listAudit(1000)).toHaveLength(count);

    // held: a client's ops go through, the audit stays quiet
    admin.server = s;
    await s.runtime.holdSideEffects(async () => {
      await giveRole(s, admin, ann.person_id, site, "technician", "Held", ["use_parts"]);
    });
    expect(s.runtime.listAudit(1000)).toHaveLength(count);
    // released: audited again
    await giveRole(s, admin, ann.person_id, site, "technician", "Live", []);
    expect(s.runtime.listAudit(1000).length).toBeGreaterThan(count);
    // the instance's own ops are not audited here, held or not
    const now = s.clock.now();
    const total = s.runtime.listAudit(1000).length;
    await s.runtime.instanceOps([
      {
        entity: "custom_role",
        entity_id: ulid(now + 1),
        kind: "create",
        payload: {
          name: "By server",
          base_role: "viewer",
          switches: [],
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    expect(s.runtime.listAudit(1000)).toHaveLength(total);
  });

  it("RoleAudit alone: muted, a record not in state, and kinds it does not know write nothing", () => {
    const written: string[] = [];
    const state = new Map<string, EntityState>();
    const audit = new RoleAudit({
      state: () => ({ get: (e, id) => state.get(`${e}/${id}`) }),
      audit: (i) => void written.push(i.what),
    });
    const o = (entity: string, kind: AcceptedOp["kind"], payload: Record<string, unknown>) =>
      op(entity, kind, TOM, payload, "X1");
    audit.onAccepted(o("custom_role", "create", { name: "x" }));
    expect(written).toEqual([]); // not in state
    state.set(
      "custom_role/X1",
      editable("custom_role", "X1", { name: "x", base_role: "viewer", switches: [] }),
    );
    audit.mute(true);
    audit.onAccepted(o("custom_role", "create", { name: "x" }));
    expect(written).toEqual([]);
    audit.mute(false);
    audit.onAccepted(o("custom_role", "create", { name: "x" }));
    audit.onAccepted(o("work_order", "create", {}));
    expect(written).toEqual(["custom_role_saved"]);
  });
});
