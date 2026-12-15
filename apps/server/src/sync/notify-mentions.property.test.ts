// Contracts §47, the property of the mention rule (fast-check): over random rosters (roles,
// sites, memberships), random records (a work order with its assignee and helpers, a request
// with its reporter, an asset, a location) and random comments (author, record, mentions with
// repeats and the author among them), every mentioned person who may read the record — the read
// matrix with their own role and sites, the p8 rule — gets exactly one `mention`, a non-reader
// never, the author never; nobody else is mentioned; and the assignee's `wo_comment` gives way
// to their `mention`.

import { canRead, mentionMarkup, ROLES, roleAt, ulid } from "@lkup/schema";
import type { AcceptedOp, EditableState, EntityState } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { actorOf, type RuleContext, rulesFor } from "./notify-rules.ts";

const SYSTEM = "00000000000000000000000000";
const SITES = ["01K00000000000000000000S01", "01K00000000000000000000S02"] as const;
const PEOPLE = Array.from({ length: 6 }, (_, i) => ulid(1_700_000_000_000 + i));
const RECORDS = {
  work_order: "01K00000000000000000000W01",
  request: "01K00000000000000000000R01",
  asset: "01K00000000000000000000A01",
  location: "01K00000000000000000000L01",
} as const;
type Commentable = keyof typeof RECORDS;

function editable(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return { cls: "editable", entity, entity_id: id, fields, _clocks: {} };
}

interface Roster {
  /** Person index → memberships (site, role); an empty list = no membership at all. */
  memberships: Array<Array<{ site: string; role: (typeof ROLES)[number] }>>;
  gone: boolean[];
}

const membership = fc.record({
  site: fc.constantFrom(...SITES),
  role: fc.constantFrom(...ROLES),
});
const roster: fc.Arbitrary<Roster> = fc.record({
  memberships: fc.array(fc.array(membership, { maxLength: 2 }), {
    minLength: PEOPLE.length,
    maxLength: PEOPLE.length,
  }),
  gone: fc.array(fc.boolean(), { minLength: PEOPLE.length, maxLength: PEOPLE.length }),
});
const personIndex = fc.integer({ min: 0, max: PEOPLE.length - 1 });
const maybePerson = fc.option(personIndex, { nil: null });

interface Records {
  woSite: string;
  assignee: number | null;
  helpers: number[];
  reqSite: string;
  reporter: number | null;
  assetSite: string;
  locSite: string;
}
const records: fc.Arbitrary<Records> = fc.record({
  woSite: fc.constantFrom(...SITES),
  assignee: maybePerson,
  helpers: fc.uniqueArray(personIndex, { maxLength: 3 }),
  reqSite: fc.constantFrom(...SITES),
  reporter: maybePerson,
  assetSite: fc.constantFrom(...SITES),
  locSite: fc.constantFrom(...SITES),
});

const comment = fc.record({
  author: personIndex,
  entity: fc.constantFrom<Commentable>("work_order", "request", "asset", "location"),
  mentioned: fc.array(personIndex, { maxLength: 6 }),
  filler: fc.constantFrom("", " look", "\nagain "),
});

function build(r: Roster, rec: Records): RuleContext & { states: EntityState[] } {
  const states: EntityState[] = [
    editable("site", SITES[0], { name: "A", timezone: "UTC" }),
    editable("site", SITES[1], { name: "B", timezone: "UTC" }),
  ];
  PEOPLE.forEach((id, i) => {
    states.push(editable("person", id, { name: `P${i}`, ...(r.gone[i] ? { deleted_at: 1 } : {}) }));
    r.memberships[i]?.forEach((m, j) => {
      states.push(
        editable("membership", `${id.slice(0, 20)}M${j}${i}`.padEnd(26, "0"), {
          person_id: id,
          site_id: m.site,
          role: m.role,
        }),
      );
    });
  });
  const person = (i: number | null) => (i === null ? null : PEOPLE[i]);
  states.push(
    editable("work_order", RECORDS.work_order, {
      site_id: rec.woSite,
      number: "WO-7",
      title: "Grease",
      assignee_id: person(rec.assignee),
      helper_ids: rec.helpers.filter((h) => h !== rec.assignee).map((h) => PEOPLE[h]),
      status: "open",
    }),
    editable("request", RECORDS.request, {
      site_id: rec.reqSite,
      number: "REQ-3",
      title: "Leak",
      reporter_id: person(rec.reporter),
      status: "new",
    }),
    editable("asset", RECORDS.asset, { site_id: rec.assetSite, code: "A-1", name: "Filler" }),
    editable("location", RECORDS.location, { site_id: rec.locSite, name: "Line 3" }),
  );
  return {
    states,
    get: (entity, id) => states.find((s) => s.entity === entity && s.entity_id === id),
    scan: (entity) => states.filter((s) => s.entity === entity),
    creatorOf: () => null,
    systemActorId: SYSTEM,
  };
}

function commentOp(author: string, entity: Commentable, body: string): AcceptedOp {
  return {
    op_id: "01K00000000000000000000OP1",
    hlc: "x",
    node_id: "01K00000000000000000000N01",
    actor_id: author,
    entity: "comment",
    entity_id: "01K00000000000000000000C01",
    kind: "append",
    payload: { entity, entity_id: RECORDS[entity], body, by: author, at: 1_700_000_000_000 },
    schema_v: 1,
    sig: "",
    epoch_id: "01K00000000000000000000E01",
    server_seq: 1,
    content_hash: "h",
    result: { status: "accepted" },
  };
}

describe("mentions property (contracts §47)", () => {
  it("every mentioned reader gets exactly one mention, a non-reader never, the author never", () => {
    fc.assert(
      fc.property(roster, records, comment, (r, rec, c) => {
        const ctx = build(r, rec);
        const author = PEOPLE[c.author] as string;
        const body = `${c.mentioned.map((i) => mentionMarkup({ name: `P${i}`, person_id: PEOPLE[i] as string })).join(" ")}${c.filler}`;
        const drafts = rulesFor(commentOp(author, c.entity, body), undefined, ctx);
        const mentions = drafts.filter((d) => d.kind === "mention");
        const record = ctx.get(c.entity, RECORDS[c.entity]);
        expect(record?.cls).toBe("editable");
        const row = record?.cls === "editable" ? record.fields : {};

        // the reference: each distinct mentioned person, not the author, alive, who can read
        const expected = new Set<string>();
        for (const i of c.mentioned) {
          const id = PEOPLE[i] as string;
          if (id === author || r.gone[i]) continue;
          const actor = actorOf(ctx, id);
          if (actor && canRead(actor, c.entity, row)) expected.add(id);
        }
        expect(new Set(mentions.map((d) => d.person_id))).toEqual(expected);
        expect(mentions.length).toBe(expected.size); // exactly one each
        for (const d of mentions) {
          expect(d.person_id).not.toBe(author);
          expect(d.entity).toBe(c.entity);
          expect(d.entity_id).toBe(RECORDS[c.entity]);
          // the operator isolation of p8: an operator is told only about their own request or
          // a work order they work on, never about another person's — by the role at the
          // record's site (contracts §68.2: operator on one site, viewer on another)
          const actor = actorOf(ctx, d.person_id);
          if (actor && roleAt(actor, row.site_id) === "operator") {
            if (c.entity === "request") expect(row.reporter_id).toBe(d.person_id);
            if (c.entity === "work_order") {
              const works =
                row.assignee_id === d.person_id ||
                (row.helper_ids as string[]).includes(d.person_id);
              expect(works).toBe(true);
            }
          }
        }
        // the assignee's wo_comment stands only when they were not mentioned, and (contracts §127.1)
        // only when they have a site: a person without one is told nothing
        const woComments = drafts.filter((d) => d.kind === "wo_comment");
        const assignee = typeof row.assignee_id === "string" ? row.assignee_id : null;
        if (
          c.entity === "work_order" &&
          assignee &&
          assignee !== author &&
          !r.gone[PEOPLE.indexOf(assignee)] &&
          actorOf(ctx, assignee) !== null &&
          !expected.has(assignee)
        ) {
          expect(woComments.map((d) => d.person_id)).toEqual([assignee]);
        } else {
          expect(woComments).toEqual([]);
        }
      }),
      { numRuns: 400 },
    );
  });
});
