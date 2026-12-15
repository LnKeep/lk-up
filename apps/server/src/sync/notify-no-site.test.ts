// A person without a site is told nothing (contracts §127.1, review M1). §127.1 gives such a person
// their own `person` row and nothing else — not even their own notification rows — so no notice is
// drafted for them (`forOthers`, `Notifier.notify`: one choke point for every rule, sweep and rule
// of the channels), and the e-mail and Telegram hand-offs re-check at send time. A removed person
// was never told (`isLivePerson`). The property ties the recipients of the rules to the read matrix:
// every draft is readable by the person it is for.

import { canRead, ROLES, type Role } from "@lkup/schema";
import { ClientNode, type EntityState, generateKeyPair, testkit, ulid } from "@lkup/sync";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { digestDrafts } from "./digest.ts";
import type { Mailer, SmtpSettings } from "./email.ts";
import {
  actorOf,
  type NotificationDraft,
  overdueDrafts,
  type RuleContext,
  rulesFor,
  siteClock,
  told,
} from "./notify-rules.ts";
import { serverPolicies } from "./policies.ts";
import {
  clientFor,
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const servers: TestServer[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.destroy();
});

/** A phone whose node stamps ops with the server's manual clock. */
async function phone(s: TestServer, code: string): Promise<TestClient> {
  const keys = await generateKeyPair();
  const node = new ClientNode({
    node_id: ulid(s.clock.now(), Math.random),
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
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    token: string;
    person_id: string;
    role: Role;
    site_ids: string[];
  };
  node.signIn(body.person_id);
  return clientFor(s, node, body);
}

interface Handed {
  person_id: string;
  kind: string;
  params: unknown;
}

describe("a person without a site and the notices (contracts §127.1)", () => {
  it("is neither written a notice nor mailed one: wo_done and the daily wo_overdue go to the people who can read them", async () => {
    // 05:00 UTC; the seeded site is in UTC so 07:00 is easy to reach
    const clock = new testkit.ManualClock(Date.UTC(2026, 9, 5, 5, 0));
    const s = await createTestServer({ clock, timezone: "UTC" });
    servers.push(s);
    const mailed: Handed[] = [];
    const telegrammed: Handed[] = [];
    const spy = (list: Handed[], service: { deliver: (n: never) => boolean }) => {
      const real = service.deliver.bind(service);
      service.deliver = (n: { person_id: string; kind: string; params: unknown }) => {
        list.push({ person_id: n.person_id, kind: n.kind, params: n.params });
        return real(n as never);
      };
    };
    spy(mailed, s.runtime.email as never);
    spy(telegrammed, s.runtime.telegram as never);
    const admin = await phone(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const mia = await phone(s, (await inviteFor(admin, "Mia", "manager", site)).code);
    const tom = await phone(s, (await inviteFor(admin, "Tom", "technician", site)).code);
    const bea = await phone(s, (await inviteFor(admin, "Bea", "technician", site)).code);
    for (const c of [admin, mia, tom, bea]) await c.sync();

    // Tom created a work order, and is the assignee of an overdue one; Bea is, too
    clock.advance(1000);
    const own = await tom.node.localWrite({
      entity: "work_order",
      kind: "create",
      payload: { site_id: site, title: "Valve on line 3 leaks", status: "open" },
    });
    await tom.sync();
    clock.advance(1000);
    for (const [who, title] of [
      [tom, "Grease the press"],
      [bea, "Check the guard"],
    ] as const) {
      await mia.node.localWrite({
        entity: "work_order",
        kind: "create",
        payload: {
          site_id: site,
          title,
          status: "open",
          assignee_id: who.person_id,
          // due at 06:00: not late yet, late at the 07:00 sweep
          due_at: Date.UTC(2026, 9, 5, 6, 0),
        },
      });
    }
    await mia.sync();
    await s.runtime.notifier.idle();

    // The admin takes Tom off his only site (he stays a live person, §127.4 decision 4)
    const tomRow = [...s.runtime.authority.store.scan("membership")].find(
      (m) => m.cls === "editable" && m.fields.person_id === tom.person_id && !m.fields.deleted_at,
    )?.entity_id as string;
    clock.advance(1000);
    await admin.node.localWrite({
      entity: "membership",
      entity_id: tomRow,
      kind: "delete",
      payload: {},
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    await tom.sync();
    expect(tom.node.replica.states().map((st) => st.entity)).toEqual(["person"]);
    mailed.length = 0;
    telegrammed.length = 0;
    const rowsOf = (person: string, kind: string) =>
      [...s.runtime.authority.store.scan("notification")].filter(
        (n) => n.cls === "editable" && n.fields.person_id === person && n.fields.kind === kind,
      );

    // Mia closes the work order Tom created: the creator is told — unless he has no site
    for (const status of ["in_progress", "done"]) {
      clock.advance(1000);
      await mia.node.localWrite({
        entity: "work_order",
        entity_id: own.entity_id,
        kind: "update",
        payload: { status },
      });
      expect((await mia.sync()).push?.rejected).toEqual([]);
    }
    await s.runtime.notifier.idle();
    // 07:00 UTC: the overdue sweep tells the assignees
    clock.set(Date.UTC(2026, 9, 5, 7, 1));
    await s.runtime.notifier.runOverdue();
    await s.runtime.notifier.idle();

    // nothing was written for Tom, nothing was handed to a channel for him …
    expect(rowsOf(tom.person_id, "wo_done")).toEqual([]);
    expect(rowsOf(tom.person_id, "wo_overdue")).toEqual([]);
    expect(mailed.filter((d) => d.person_id === tom.person_id)).toEqual([]);
    expect(telegrammed.filter((d) => d.person_id === tom.person_id)).toEqual([]);
    // … while Bea, who has a site, gets hers (the control: the rule still runs)
    expect(rowsOf(bea.person_id, "wo_overdue")).toHaveLength(1);
    expect(mailed.filter((d) => d.person_id === bea.person_id).map((d) => d.kind)).toEqual([
      "wo_overdue",
    ]);
  });

  it("email.deliver re-checks at send time: nothing is queued for a person with no live membership", async () => {
    const queued: unknown[] = [];
    const mailer = (): Mailer => ({
      async send(message) {
        queued.push(message);
      },
      close() {},
    });
    const clock = new testkit.ManualClock(Date.UTC(2026, 9, 5, 5, 0));
    const s = await createTestServer({ clock, emailMailer: mailer });
    servers.push(s);
    const admin = await phone(s, FIRST_INVITE);
    const site = mainSiteId(s);
    const tom = await phone(s, (await inviteFor(admin, "Tom", "technician", site)).code);
    await admin.sync();
    const email = s.runtime.email;
    const smtp: SmtpSettings = {
      host: "smtp.plant.example",
      port: 587,
      security: "starttls",
      user: null,
      password: null,
      from_address: "cmms@plant.example",
      from_name: null,
    };
    email.saveSettings(smtp);
    const done = await s.runtime.instanceOps([
      {
        entity: "person",
        entity_id: tom.person_id,
        kind: "update",
        payload: { email: "tom@plant.example", updated_at: clock.now() },
      },
    ]);
    expect(done.rejected).toEqual([]);
    email.setPrefs(tom.person_id, { wo_done: true });
    const notice = {
      id: ulid(clock.now(), Math.random),
      person_id: tom.person_id,
      kind: "wo_done" as const,
      entity: "work_order",
      entity_id: ulid(clock.now(), Math.random),
      params: { number: "WO-1", title: "Valve on line 3 leaks" },
    };
    // the control: with a membership the message is queued
    expect(email.deliver(notice)).toBe(true);
    await email.idle();
    expect(queued).toHaveLength(1);

    const row = [...s.runtime.authority.store.scan("membership")].find(
      (m) => m.cls === "editable" && m.fields.person_id === tom.person_id && !m.fields.deleted_at,
    )?.entity_id as string;
    clock.advance(1000);
    await admin.node.localWrite({
      entity: "membership",
      entity_id: row,
      kind: "delete",
      payload: {},
    });
    expect((await admin.sync()).push?.rejected).toEqual([]);
    expect(email.deliver(notice)).toBe(false);
    await email.idle();
    expect(queued).toHaveLength(1);
  });
});

// ----- the recipients of the rules are readers (review S9) -----

class Store {
  private readonly rows = new Map<string, Map<string, EntityState>>();
  private n = 0;
  readonly creators = new Map<string, string>();

  private table(entity: string): Map<string, EntityState> {
    let t = this.rows.get(entity);
    if (!t) {
      t = new Map();
      this.rows.set(entity, t);
    }
    return t;
  }

  editable(entity: string, fields: Record<string, unknown>, id = `${entity}-${++this.n}`): string {
    this.table(entity).set(id, { cls: "editable", entity, entity_id: id, fields, _clocks: {} });
    return id;
  }

  ctx(): RuleContext {
    return {
      get: (entity, id) => this.rows.get(entity)?.get(id),
      scan: (entity) => this.rows.get(entity)?.values() ?? [],
      creatorOf: (_entity, id) => this.creators.get(id) ?? null,
      systemActorId: "SYSTEM",
    };
  }
}

const NOW = Date.UTC(2026, 9, 5, 15, 0);
const ZONE = "UTC";

/** The notification row a draft becomes (what `Notifier.write` commits), as the matrix reads it. */
function rowOf(d: NotificationDraft): Record<string, unknown> {
  return {
    id: d.id ?? "N1",
    person_id: d.person_id,
    kind: d.kind,
    entity: d.entity,
    entity_id: d.entity_id,
    params: d.params,
    read_at: null,
    created_at: NOW,
  };
}

describe("every notice drafted by the rules is readable by its recipient (contracts §127.1, review S9)", () => {
  it("property: rulesFor, overdueDrafts and digestDrafts only draft for people the matrix lets read their notice", () => {
    // Per person: no site, a role at the site, or a removed person; the places in the records follow
    const person = fc.constantFrom<"none" | Role | "removed">("none", ...ROLES, "removed");
    fc.assert(
      fc.property(
        fc.array(person, { minLength: 4, maxLength: 4 }),
        fc.record({
          assignee: fc.integer({ min: 0, max: 3 }),
          helper: fc.integer({ min: 0, max: 3 }),
          creator: fc.integer({ min: 0, max: 3 }),
          reporter: fc.integer({ min: 0, max: 3 }),
          actor: fc.integer({ min: 0, max: 3 }),
        }),
        (kinds, at) => {
          const store = new Store();
          const site = store.editable("site", { name: "Plant", timezone: ZONE });
          const ids = kinds.map((kind, i) => {
            const id = store.editable("person", { name: `P${i}` });
            if (kind !== "none" && kind !== "removed") {
              store.editable("membership", { person_id: id, site_id: site, role: kind });
            }
            if (kind === "none") {
              // an ex-member: the membership row is there, deleted
              store.editable("membership", {
                person_id: id,
                site_id: site,
                role: "technician",
                deleted_at: 1,
              });
            }
            if (kind === "removed") {
              const p = store.ctx().get("person", id);
              if (p?.cls === "editable") p.fields.deleted_at = 1;
            }
            return id;
          });
          const pick = (i: number) => ids[i] as string;
          const ctx = store.ctx();
          // a done work order with an assignee, a helper, a creator and a request with a reporter
          const request = store.editable("request", {
            site_id: site,
            number: "R-1",
            title: "Leak",
            reporter_id: pick(at.reporter),
            status: "accepted",
          });
          const wo = store.editable("work_order", {
            site_id: site,
            number: "WO-1",
            title: "Valve",
            status: "done",
            assignee_id: pick(at.assignee),
            helper_ids: [pick(at.helper)],
            source_request_id: request,
            due_at: NOW - 3_600_000,
          });
          store.creators.set(wo, pick(at.creator));
          const op = {
            op_id: "O1",
            entity: "work_order",
            entity_id: wo,
            kind: "create",
            actor_id: pick(at.actor),
            payload: { source_pm_id: null },
            result: { status: "accepted" },
          } as never;
          const drafts: NotificationDraft[] = [
            ...rulesFor(op, undefined, ctx),
            ...rulesFor({ ...(op as object), kind: "update" } as never, { status: "open" }, ctx),
            // a request created (the site's leads), and accepted (its reporter)
            ...rulesFor(
              { ...(op as object), entity: "request", entity_id: request } as never,
              undefined,
              ctx,
            ),
            ...rulesFor(
              { ...(op as object), entity: "request", entity_id: request, kind: "update" } as never,
              { status: "new" },
              ctx,
            ),
            ...told(ctx, overdueDrafts(site, NOW, siteClock(NOW, ZONE).date, ctx)),
            ...told(ctx, digestDrafts(site, NOW, siteClock(NOW, ZONE).date, ctx)),
          ];
          for (const d of drafts) {
            const actor = actorOf(ctx, d.person_id);
            expect(actor, `${d.kind} for ${d.person_id}`).not.toBeNull();
            if (actor) expect(canRead(actor, "notification", rowOf(d))).toBe(true);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
