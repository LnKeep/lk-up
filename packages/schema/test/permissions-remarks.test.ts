// Contracts §165: an operator's remark ("Tell the mechanic") in the matrix. A remark is a `request`
// row of `kind` "remark"; every role of its site reads it — the operators too, whoever wrote it —
// except a floor-only one, which operators, technicians and administrators read and managers and
// viewers never do. Nobody writes a remark they cannot read; `kind` and `floor_only` are set once.
// Property tests (CLAUDE.md: the matrix has fast-check tests) judge against an oracle built on
// `roleAt` with per-site roles (never `actor.role`), and the SQL of `readFilter` selects exactly
// what `canRead` allows.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createBetterSqlite3Driver } from "../src/drivers/better-sqlite3.ts";
import {
  type Actor,
  canRead,
  canWrite,
  isFloorOnlyRemark,
  isRemark,
  type Row,
  readFilter,
  type WriteAction,
} from "../src/permissions.ts";
import { ROLES } from "../src/tables/people.ts";
import type { Role } from "../src/zod/enums.ts";
import {
  REMARK_ANSWER_FIELDS,
  REPORTER_REMARK_FIELDS,
  RequestInsertSchema,
  RequestUpdateSchema,
} from "../src/zod/requests.ts";
import {
  CommentAppendSchema,
  WorkOrderInsertSchema,
  WorkOrderUpdateSchema,
} from "../src/zod/work.ts";
import { actor, CTX, IDS, ROWS, siteActor, T0 } from "./helpers.ts";

const SITE_C = "01SITECNOTAFIXTURESITE0000";
const SITES = [IDS.siteA, IDS.siteB, SITE_C];
const PEOPLE = [IDS.operator, IDS.technician, IDS.manager, IDS.admin, IDS.viewer, IDS.otherPerson];
const FLOOR_READERS: readonly Role[] = ["operator", "technician", "admin"];

const arbPerson = fc.constantFrom(...PEOPLE);
const arbSiteRole = fc.option(fc.constantFrom(...ROLES), { nil: undefined });

/** Per-site roles (some sites none), or the single-role actor of before §68. */
const arbActor: fc.Arbitrary<Actor> = fc.oneof(
  fc
    .record({ person: arbPerson, a: arbSiteRole, b: arbSiteRole, c: arbSiteRole })
    .map(({ person, a, b, c }) => {
      const roles: Record<string, Role> = {};
      if (a) roles[IDS.siteA] = a;
      if (b) roles[IDS.siteB] = b;
      if (c) roles[SITE_C] = c;
      return siteActor(person, roles);
    }),
  fc.record({
    person_id: arbPerson,
    role: fc.constantFrom(...ROLES),
    site_ids: fc.subarray(SITES),
  }),
);

/** A request or a remark, floor-only or not, of any of the three sites, by anyone. */
const arbRow: fc.Arbitrary<Row> = fc
  .record({
    site_id: fc.constantFrom(...SITES),
    reporter_id: fc.option(arbPerson, { nil: null }),
    kind: fc.constantFrom("request", "remark", undefined),
    floor_only: fc.constantFrom(true, false, 1, 0, undefined),
    status: fc.constantFrom("new", "accepted"),
  })
  .map((r): Row => {
    const { kind: _kind, floor_only: _floor, ...base } = ROWS.remarkTheirs as Row;
    return {
      ...base,
      site_id: r.site_id,
      reporter_id: r.reporter_id,
      status: r.status,
      ...(r.kind === undefined ? {} : { kind: r.kind }),
      ...(r.floor_only === undefined ? {} : { floor_only: r.floor_only }),
    };
  });

const rank = (r: Role) => ROLES.indexOf(r);

/** The actor's role at a site as §68.2 words it, read from `site_roles` directly. */
function oracleRoleAt(a: Actor, site: unknown): Role | null {
  if (typeof site !== "string" || !a.site_ids.includes(site)) return null;
  if (a.role === "admin") return "admin";
  const own = a.site_roles?.[site] ?? a.role;
  return rank(own) > rank(a.role) ? a.role : own;
}

/** Contracts §165.2, read side, in the words of the table. */
function oracleRead(a: Actor, row: Row): boolean {
  const role = oracleRoleAt(a, row.site_id);
  if (role === null) return false;
  if (row.kind !== "remark") return role !== "operator" || row.reporter_id === a.person_id;
  const floor = row.floor_only === true || row.floor_only === 1;
  return !floor || FLOOR_READERS.includes(role);
}

describe("who reads a remark (contracts §165.2)", () => {
  const request = ROWS.reqTheirs;
  const remark = ROWS.remarkTheirs;
  const floor = ROWS.remarkFloor;

  it("fixtures: the table, role by role", () => {
    // [role, reads a colleague's request, reads a remark, reads a floor-only remark]
    const table: Array<[Role, boolean, boolean, boolean]> = [
      ["operator", false, true, true],
      ["technician", true, true, true],
      ["manager", true, true, false],
      ["viewer", true, true, false],
      ["admin", true, true, true],
    ];
    for (const [role, reqs, remarks, floors] of table) {
      const a = actor(role);
      expect(canRead(a, "request", request, CTX), `${role}: request`).toBe(reqs);
      expect(canRead(a, "request", remark, CTX), `${role}: remark`).toBe(remarks);
      expect(canRead(a, "request", floor, CTX), `${role}: floor-only remark`).toBe(floors);
    }
  });

  it("fixtures: a remark of another site is read by nobody here, whatever the role", () => {
    for (const role of ROLES) {
      expect(canRead(actor(role), "request", ROWS.remarkSiteB, CTX), role).toBe(false);
    }
    expect(canRead(actor("technician", [IDS.siteA, IDS.siteB]), "request", ROWS.remarkSiteB)).toBe(
      true,
    );
  });

  it("two roles on two sites: the role at the remark's site decides", () => {
    const floorB = { ...floor, site_id: IDS.siteB };
    // manager on A, technician on B: A's floor-only remark hidden, B's shown
    const mt = siteActor(IDS.manager, { [IDS.siteA]: "manager", [IDS.siteB]: "technician" });
    expect(canRead(mt, "request", floor, CTX)).toBe(false);
    expect(canRead(mt, "request", floorB, CTX)).toBe(true);
    // operator on A, viewer on B: the other way round
    const ov = siteActor(IDS.operator, { [IDS.siteA]: "operator", [IDS.siteB]: "viewer" });
    expect(canRead(ov, "request", floor, CTX)).toBe(true);
    expect(canRead(ov, "request", floorB, CTX)).toBe(false);
    // an administrator anywhere is administrator everywhere
    const ad = siteActor(IDS.admin, { [IDS.siteA]: "admin", [IDS.siteB]: "viewer" });
    expect(canRead(ad, "request", floorB, CTX)).toBe(true);
  });

  it("an absent kind (a row of before the column) reads as a request; floor_only without a remark hides nothing", () => {
    const { kind: _kind, floor_only: _floor, ...old } = remark as Row;
    const op = actor("operator");
    // a plain request of a colleague: an operator does not read it, a manager does
    expect(canRead(op, "request", { ...old, reporter_id: IDS.technician }, CTX)).toBe(false);
    expect(canRead(actor("manager"), "request", old, CTX)).toBe(true);
    expect(isRemark(old)).toBe(false);
    // the mark belongs to a remark: on a request it is no mark
    const odd = { ...old, floor_only: true };
    expect(isFloorOnlyRemark(odd)).toBe(false);
    expect(canRead(actor("manager"), "request", odd, CTX)).toBe(true);
    expect(isFloorOnlyRemark({ ...old, kind: "remark", floor_only: 1 })).toBe(true);
    expect(isFloorOnlyRemark({ ...old, kind: "remark", floor_only: 0 })).toBe(false);
  });

  it("property: canRead follows the table for per-site roles (viewers, mixed sites, single-role actors)", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbRow,
        (a, row) => canRead(a, "request", row, CTX) === oracleRead(a, row),
      ),
      { numRuns: 1500 },
    );
  });

  it("the SQL filter selects exactly what canRead allows (every role, remarks and requests)", () => {
    expect(readFilter(actor("operator"), "request", "t")).toEqual({
      kind: "where",
      sql: "t.site_id IN (?) AND (t.reporter_id = ? OR t.kind = 'remark')",
      params: [IDS.siteA, IDS.operator],
    });
    expect(readFilter(actor("manager"), "request", "t")).toEqual({
      kind: "where",
      sql: "t.site_id IN (?) AND NOT (t.kind = 'remark' AND t.floor_only = 1)",
      params: [IDS.siteA],
    });
    expect(readFilter(actor("viewer"), "request")).toEqual({
      kind: "where",
      sql: "site_id IN (?) AND NOT (kind = 'remark' AND floor_only = 1)",
      params: [IDS.siteA],
    });
    for (const role of ["technician", "admin"] as const) {
      expect(readFilter(actor(role), "request")).toEqual({
        kind: "where",
        sql: "site_id IN (?)",
        params: [IDS.siteA],
      });
    }
    const db = createBetterSqlite3Driver(":memory:");
    db.exec(
      "CREATE TABLE request (id TEXT PRIMARY KEY, site_id TEXT, reporter_id TEXT, kind TEXT NOT NULL DEFAULT 'request', floor_only INTEGER NOT NULL DEFAULT 0)",
    );
    try {
      fc.assert(
        fc.property(arbActor, fc.array(arbRow, { maxLength: 10 }), (a, list) => {
          db.exec("DELETE FROM request");
          const rows: Row[] = list.map((r, i) => ({
            ...r,
            id: `r${i}`,
            kind: r.kind ?? "request",
            floor_only: r.floor_only === true || r.floor_only === 1 ? 1 : 0,
          }));
          for (const r of rows)
            db.run("INSERT INTO request VALUES (?, ?, ?, ?, ?)", [
              r.id as string,
              r.site_id as string,
              (r.reporter_id as string | null) ?? null,
              r.kind as string,
              r.floor_only as number,
            ]);
          const expected = rows
            .filter((r) => canRead(a, "request", r, CTX))
            .map((r) => r.id as string)
            .sort();
          const f = readFilter(a, "request", "t");
          if (f.kind === "none") return expected.length === 0;
          if (f.kind === "all") return expected.length === rows.length;
          if (f.kind !== "where") return false;
          const got = db
            .all<{ id: string }>(
              `SELECT t.id FROM request t WHERE ${f.sql} ORDER BY t.id`,
              f.params,
            )
            .map((r) => r.id);
          return JSON.stringify(got) === JSON.stringify(expected);
        }),
        { numRuns: 500 },
      );
    } finally {
      db.close();
    }
  });

  it("comments, attachments and the voice link follow the remark: a manager reads none of a floor-only one", () => {
    const parent = (_entity: string, id: string) => (id === floor.id ? floor : remark);
    const ctx = { ...CTX, parent };
    const comment = (entity_id: string) => ({
      ...ROWS.commentOnReqMine,
      entity_id,
      by: IDS.technician,
    });
    const audio = (entity_id: string) => ({
      ...ROWS.attachmentOnReqMine,
      entity_id,
      kind: "audio",
      by: IDS.technician,
    });
    for (const role of ROLES) {
      const a = actor(role);
      const floorReader = FLOOR_READERS.includes(role);
      expect(canRead(a, "comment", comment(floor.id), ctx), `${role}: comment`).toBe(floorReader);
      expect(canRead(a, "attachment_link", audio(floor.id), ctx), `${role}: audio`).toBe(
        floorReader,
      );
      expect(canRead(a, "comment", comment(remark.id), ctx), `${role}: open comment`).toBe(true);
      expect(canRead(a, "attachment_link", audio(remark.id), ctx), `${role}: open audio`).toBe(
        true,
      );
    }
  });

  it("a role change takes the floor-only remarks off a device: the same person, a new role, a new answer", () => {
    const as = (role: Role) => siteActor(IDS.technician, { [IDS.siteA]: role });
    expect(canRead(as("technician"), "request", floor, CTX)).toBe(true);
    expect(canRead(as("manager"), "request", floor, CTX)).toBe(false);
    expect(canRead(as("technician"), "request", floor, CTX)).toBe(true);
  });
});

describe("who writes a remark (contracts §165.3)", () => {
  const remark = ROWS.remarkTheirs;
  const floor = ROWS.remarkFloor;
  /** A remark of the actor's own, fresh. */
  const own = (who: Role, extra: Row = {}): Row => ({
    ...remark,
    reporter_id: IDS[who],
    status: "new",
    ...extra,
  });

  it("a create is as oneself for every role that may report, with no triage field", () => {
    for (const role of ["operator", "technician", "manager", "admin"] as const) {
      const a = actor(role);
      expect(canWrite(a, "request", "create", own(role), undefined, CTX).ok, role).toBe(true);
      const other = canWrite(a, "request", "create", {
        ...own(role),
        reporter_id: IDS.otherPerson,
      });
      expect(other.ok, `${role} as someone else`).toBe(false);
      expect(
        canWrite(a, "request", "create", { ...own(role), reporter_id: null }).ok,
        `${role} anonymous`,
      ).toBe(false);
      expect(
        canWrite(a, "request", "create", { ...own(role), category_id: IDS.categoryWo }).ok,
        `${role} with a category`,
      ).toBe(true);
      expect(
        canWrite(a, "request", "create", { ...own(role), triaged_by: IDS.manager }).ok,
        `${role} with a triage field`,
      ).toBe(false);
    }
    expect(canWrite(actor("viewer"), "request", "create", own("viewer")).ok).toBe(false);
  });

  it("floor-only is made by operators, technicians and administrators; a manager's create is refused", () => {
    for (const role of ["operator", "technician", "admin"] as const) {
      expect(
        canWrite(actor(role), "request", "create", own(role, { floor_only: true })).ok,
        role,
      ).toBe(true);
    }
    const refused = canWrite(
      actor("manager"),
      "request",
      "create",
      own("manager", { floor_only: true }),
    );
    expect(refused).toEqual({
      ok: false,
      reason: "manager may not create a remark they cannot read",
    });
    // …but a manager's plain remark is fine
    expect(canWrite(actor("manager"), "request", "create", own("manager")).ok).toBe(true);
  });

  it("kind and floor_only are set once: no role names either in an update, an administrator included", () => {
    for (const role of ROLES) {
      for (const patch of [
        { kind: "request", updated_at: T0 + 1 },
        { floor_only: true, updated_at: T0 + 1 },
        { floor_only: false, updated_at: T0 + 1 },
        { title: "x", kind: "remark", updated_at: T0 + 1 },
      ]) {
        expect(canWrite(actor(role), "request", "update", floor, patch, CTX).ok, role).toBe(false);
        expect(
          canWrite(actor(role), "request", "update", ROWS.reqTheirs, patch, CTX).ok,
          role,
        ).toBe(false);
      }
    }
    // and the payload schema says the same for every writer, instance-signed ops included
    const update = RequestUpdateSchema.safeParse({ floor_only: true, updated_at: T0 });
    expect(update.success).toBe(false);
    expect(RequestUpdateSchema.safeParse({ kind: "remark", updated_at: T0 }).success).toBe(false);
    expect(RequestUpdateSchema.safeParse({ title: "Squeak", updated_at: T0 }).success).toBe(true);
  });

  it("the reporter fixes what and where while it is new, nothing else", () => {
    for (const role of ["operator", "technician"] as const) {
      const a = actor(role);
      const mine = own(role);
      for (const key of REPORTER_REMARK_FIELDS) {
        expect(
          canWrite(a, "request", "update", mine, { [key]: "x", updated_at: T0 + 1 }, CTX).ok,
          `${role} ${key}`,
        ).toBe(true);
      }
      for (const key of ["priority", "category_id", "status", "reporter_id"]) {
        const ok = role === "technician" && key === "status";
        expect(
          canWrite(a, "request", "update", mine, { [key]: "x", updated_at: T0 + 1 }, CTX).ok,
          `${role} ${key}`,
        ).toBe(ok);
      }
      expect(
        canWrite(a, "request", "update", { ...mine, status: "accepted" }, { title: "x" }, CTX).ok,
        `${role} after the answer`,
      ).toBe(false);
    }
  });

  it("another operator reads, comments and attaches, never edits or answers", () => {
    const other = actor("operator");
    const theirs = { ...remark, reporter_id: IDS.technician };
    const ctx = { ...CTX, parent: () => theirs };
    expect(canRead(other, "request", theirs, ctx)).toBe(true);
    expect(
      canWrite(
        other,
        "comment",
        "append",
        { entity: "request", entity_id: theirs.id, body: "me too" },
        undefined,
        ctx,
      ).ok,
    ).toBe(true);
    expect(
      canWrite(
        other,
        "attachment_link",
        "append",
        { ...ROWS.attachmentOnReqMine, entity_id: theirs.id, by: IDS.operator },
        undefined,
        ctx,
      ).ok,
    ).toBe(true);
    expect(canWrite(other, "request", "update", theirs, { title: "mine now" }, CTX).ok).toBe(false);
    expect(
      canWrite(other, "request", "update", theirs, { status: "rejected", reject_reason: "no" }, CTX)
        .ok,
    ).toBe(false);
    expect(canWrite(other, "request", "delete", theirs, undefined, CTX).ok).toBe(false);
  });

  it("a technician of the site answers any remark, a floor-only one too, within the answer fields", () => {
    const t = actor("technician");
    // written by someone else: the technician is no reporter here
    for (const row of [
      { ...remark, reporter_id: IDS.otherPerson },
      { ...floor, reporter_id: IDS.otherPerson },
    ]) {
      expect(
        canWrite(
          t,
          "request",
          "update",
          row,
          {
            status: "rejected",
            reject_reason: "ok",
            triaged_by: IDS.technician,
            triaged_at: T0,
            updated_at: T0 + 1,
          },
          CTX,
        ).ok,
        row.id as string,
      ).toBe(true);
      expect(
        canWrite(
          t,
          "request",
          "update",
          row,
          {
            status: "accepted",
            work_order_id: IDS.woMine,
            triaged_by: IDS.technician,
            triaged_at: T0,
          },
          CTX,
        ).ok,
      ).toBe(true);
      for (const key of REMARK_ANSWER_FIELDS) {
        expect(canWrite(t, "request", "update", row, { [key]: null }, CTX).ok, key).toBe(true);
      }
      for (const key of [
        "title",
        "description",
        "priority",
        "category_id",
        "asset_id",
        "reporter_id",
        "site_id",
      ]) {
        expect(canWrite(t, "request", "update", row, { [key]: null }, CTX).ok, key).toBe(false);
      }
    }
    // a request is still the manager's to triage
    expect(
      canWrite(
        t,
        "request",
        "update",
        ROWS.reqTheirs,
        { status: "rejected", reject_reason: "x" },
        CTX,
      ).ok,
    ).toBe(false);
    // …and a technician of another site answers nothing here
    expect(
      canWrite(
        actor("technician", [IDS.siteB]),
        "request",
        "update",
        remark,
        { status: "rejected", reject_reason: "x" },
        CTX,
      ).ok,
    ).toBe(false);
  });

  it("a manager answers and deletes a remark they read, never a floor-only one; an administrator does", () => {
    const m = actor("manager");
    const patch = {
      status: "rejected",
      reject_reason: "dup",
      triaged_by: IDS.manager,
      triaged_at: T0,
    };
    expect(canWrite(m, "request", "update", remark, patch, CTX).ok).toBe(true);
    expect(canWrite(m, "request", "delete", remark, undefined, CTX).ok).toBe(true);
    expect(canWrite(m, "request", "update", floor, patch, CTX).ok).toBe(false);
    expect(canWrite(m, "request", "delete", floor, undefined, CTX).ok).toBe(false);
    const ad = actor("admin");
    expect(canWrite(ad, "request", "update", floor, patch, CTX).ok).toBe(true);
    expect(canWrite(ad, "request", "delete", floor, undefined, CTX).ok).toBe(true);
    // a technician never deletes
    expect(canWrite(actor("technician"), "request", "delete", remark, undefined, CTX).ok).toBe(
      false,
    );
  });

  it("a manager comments on and attaches to no floor-only remark; an administrator does", () => {
    const ctx = { ...CTX, parent: (_e: string, id: string) => (id === floor.id ? floor : remark) };
    const comment = { entity: "request", entity_id: floor.id, body: "hi" };
    const link = { ...ROWS.attachmentOnReqMine, entity_id: floor.id };
    for (const [role, ok] of [
      ["manager", false],
      ["viewer", false],
      ["admin", true],
      ["technician", true],
      ["operator", true],
    ] as const) {
      const a = actor(role);
      const commentOk = canWrite(a, "comment", "append", comment, undefined, ctx).ok;
      const linkOk = canWrite(a, "attachment_link", "append", link, undefined, ctx).ok;
      // a viewer writes nothing at all; the others follow the read of the parent
      expect(commentOk, `${role}: comment`).toBe(role === "viewer" ? false : ok);
      expect(linkOk, `${role}: attach`).toBe(role === "viewer" ? false : ok);
    }
  });

  it("property: nobody writes a remark they cannot read, whatever the action, role or site", () => {
    fc.assert(
      fc.property(
        arbActor,
        arbRow,
        fc.constantFrom<WriteAction>("create", "update", "delete"),
        (a, row, action) => {
          if (row.kind !== "remark") return true;
          const patch =
            action === "update"
              ? { title: "x", status: "rejected", reject_reason: "r", updated_at: T0 + 1 }
              : undefined;
          const d = canWrite(a, "request", action, row, patch, CTX);
          return canRead(a, "request", row, CTX) || (!d.ok && d.reason.length > 0);
        },
      ),
      { numRuns: 1500 },
    );
  });
});

describe("who marks a remark Seen (contracts §166.2)", () => {
  const remark = ROWS.remarkTheirs;
  const floor = ROWS.remarkFloor;
  const ctxOf = (...rows: Row[]) => ({
    ...CTX,
    parent: (_e: string, id: string) => rows.find((r) => r.id === id),
  });
  /** A «Seen» by `who` on `row`, as the app writes it. */
  const seen = (who: Role, row: Row, extra: Row = {}): Row => ({
    entity: "request",
    entity_id: row.id,
    body: "Seen",
    kind: "seen",
    by_name: "Tess",
    by: IDS[who],
    ...extra,
  });
  const mark = (a: Actor, row: Row, who?: Role) =>
    canWrite(a, "comment", "append", seen(who ?? (a.role as Role), row), undefined, ctxOf(row));

  it("a technician, a manager and an administrator may; an operator and a viewer may not", () => {
    for (const [role, ok] of [
      ["operator", false],
      ["technician", true],
      ["manager", true],
      ["admin", true],
      ["viewer", false],
    ] as const) {
      const d = mark(actor(role), { ...remark, reporter_id: IDS.otherPerson });
      expect(d.ok, role).toBe(ok);
      if (!d.ok) expect(d.reason.length).toBeGreaterThan(0);
    }
  });

  it("the writer never marks their own remark, whatever their role", () => {
    for (const role of ["technician", "manager", "admin"] as const) {
      const own = { ...remark, reporter_id: IDS[role] };
      const d = mark(actor(role), own);
      expect(d.ok, role).toBe(false);
      // the same person on a colleague's remark may
      expect(
        mark(actor(role), { ...own, reporter_id: IDS.otherPerson }).ok,
        `${role} elsewhere`,
      ).toBe(true);
    }
    // an operator who wrote it is not asked either: they answer nothing
    expect(mark(actor("operator"), { ...remark, reporter_id: IDS.operator }).ok).toBe(false);
  });

  it("a floor-only remark is marked by technicians and administrators, never by a manager", () => {
    const theirs = { ...floor, reporter_id: IDS.otherPerson };
    expect(mark(actor("technician"), theirs).ok).toBe(true);
    expect(mark(actor("admin"), theirs).ok).toBe(true);
    const m = mark(actor("manager"), theirs);
    expect(m.ok).toBe(false);
    expect(mark(actor("operator"), theirs).ok).toBe(false);
    expect(mark(actor("viewer"), theirs).ok).toBe(false);
  });

  it("a comment with a kind sits only on a remark: never a plain request, a work order or an asset", () => {
    const targets: Array<[string, Row]> = [
      ["request", ROWS.reqTheirs],
      ["work_order", ROWS.woTheirs],
      ["asset", ROWS.assetA],
    ];
    for (const [entity, parent] of targets) {
      for (const role of ["technician", "manager", "admin"] as const) {
        const d = canWrite(
          actor(role),
          "comment",
          "append",
          seen(role, parent, { entity }),
          undefined,
          ctxOf(parent),
        );
        expect(d.ok, `${role} on ${entity}`).toBe(false);
      }
    }
    // a plain comment on the same request is still the usual comment
    expect(
      canWrite(
        actor("technician"),
        "comment",
        "append",
        { entity: "request", entity_id: ROWS.reqTheirs.id, body: "checking", by: IDS.technician },
        undefined,
        ctxOf(ROWS.reqTheirs),
      ).ok,
    ).toBe(true);
  });

  it("it is the person's own mark: another author's name on the row is refused", () => {
    const row = { ...remark, reporter_id: IDS.otherPerson };
    const d = canWrite(
      actor("technician"),
      "comment",
      "append",
      seen("manager", row),
      undefined,
      ctxOf(row),
    );
    expect(d.ok).toBe(false);
  });

  it("a remark of another site is marked by nobody here; the role at its own site decides", () => {
    const here = siteActor(IDS.technician, { [IDS.siteA]: "operator", [IDS.siteB]: "technician" });
    const siteB = { ...ROWS.remarkSiteB, reporter_id: IDS.otherPerson };
    expect(mark(here, siteB, "technician").ok).toBe(true);
    const there = { ...remark, reporter_id: IDS.otherPerson };
    expect(mark(here, there, "technician").ok).toBe(false);
    expect(mark(actor("technician", [IDS.siteB]), there).ok).toBe(false);
  });

  it("a custom role that took triage away cannot mark Seen either: it may not change the status", () => {
    const off: Actor = {
      ...actor("technician"),
      site_switches: { [IDS.siteA]: ["triage_requests"] },
    };
    const row = { ...remark, reporter_id: IDS.otherPerson };
    expect(mark(off, row).ok).toBe(false);
    expect(mark(actor("technician"), row).ok).toBe(true);
  });

  it("whoever marked retracts their own mark; another technician does not, a manager does", () => {
    const row = { ...remark, reporter_id: IDS.otherPerson };
    const mine = { ...ROWS.seenOnRemark, by: IDS.technician };
    const ctx = ctxOf(row);
    const correcting = { ...seen("technician", row), retracts: mine.id };
    expect(canWrite(actor("technician"), "comment", "retract", mine, correcting, ctx).ok).toBe(
      true,
    );
    expect(
      canWrite(
        { ...actor("technician"), person_id: IDS.otherPerson },
        "comment",
        "retract",
        mine,
        correcting,
        ctx,
      ).ok,
    ).toBe(false);
    expect(canWrite(actor("manager"), "comment", "retract", mine, correcting, ctx).ok).toBe(true);
  });

  it("property: nobody marks a remark they cannot read, may not answer, or wrote; nobody marks a plain request", () => {
    fc.assert(
      fc.property(arbActor, arbRow, (a, row) => {
        const parent: Row = { ...row, id: IDS.remarkTheirs };
        const d = canWrite(
          a,
          "comment",
          "append",
          {
            entity: "request",
            entity_id: parent.id,
            body: "Seen",
            kind: "seen",
            by: a.person_id,
          },
          undefined,
          ctxOf(parent),
        );
        if (!d.ok) return d.reason.length > 0;
        // accepted: a remark, read by the actor, not their own, and the status is theirs to change
        const answer = canWrite(a, "request", "update", parent, { status: "accepted" }, CTX);
        return (
          isRemark(parent) &&
          canRead(a, "request", parent, CTX) &&
          parent.reporter_id !== a.person_id &&
          answer.ok
        );
      }),
      { numRuns: 1500 },
    );
  });

  it("the payload: kind is `seen`, `fixed` or absent, by_name is a name", () => {
    const base = {
      id: IDS.remarkTheirs,
      entity: "request",
      entity_id: IDS.remarkTheirs,
      body: "Seen",
      by: IDS.technician,
      at: T0,
    };
    expect(CommentAppendSchema.parse(base).kind).toBeUndefined();
    const parsed = CommentAppendSchema.parse({ ...base, kind: "seen", by_name: "Tess" });
    expect(parsed.kind).toBe("seen");
    expect(parsed.by_name).toBe("Tess");
    expect(CommentAppendSchema.parse({ ...base, kind: "fixed", by_name: "Tess" }).kind).toBe(
      "fixed",
    );
    expect(CommentAppendSchema.safeParse({ ...base, kind: "bogus" }).success).toBe(false);
    expect(CommentAppendSchema.safeParse({ ...base, kind: "seen", by_name: "" }).success).toBe(
      false,
    );
  });
});

describe("the quick fix in the matrix (contracts §166.1, §166.4)", () => {
  const remark = { ...ROWS.remarkTheirs, reporter_id: IDS.otherPerson };
  const floor = { ...ROWS.remarkFloor, reporter_id: IDS.otherPerson };
  const ctxOf = (...rows: Row[]) => ({
    ...CTX,
    parent: (_e: string, id: string) => rows.find((r) => r.id === id),
  });
  /** A «Fixed» by `who` on `row`, as the app writes it. */
  const fixedBy = (who: Role, row: Row, extra: Row = {}): Row => ({
    entity: "request",
    entity_id: row.id,
    body: "Belt tightened",
    kind: "fixed",
    by_name: "Tess",
    by: IDS[who],
    ...extra,
  });
  const fix = (a: Actor, row: Row, who?: Role) =>
    canWrite(a, "comment", "append", fixedBy(who ?? (a.role as Role), row), undefined, ctxOf(row));
  /** The quick fix's work order create, as `quickFixWrites` writes it. */
  const create = (assignee: unknown, extra: Row = {}): Row => ({
    site_id: IDS.siteA,
    asset_id: IDS.assetA,
    type: "corrective",
    title: "Quick fix: Belt squeaks",
    status: "done",
    quick_fix: true,
    assignee_id: assignee,
    closed_by: assignee,
    closed_at: T0,
    source_request_id: IDS.remarkTheirs,
    ...extra,
  });

  it("the fixed comment: a technician, a manager and an administrator may; an operator and a viewer may not", () => {
    for (const [role, ok] of [
      ["operator", false],
      ["technician", true],
      ["manager", true],
      ["admin", true],
      ["viewer", false],
    ] as const) {
      expect(fix(actor(role), remark).ok, role).toBe(ok);
    }
  });

  it("the writer never answers their own remark; a floor-only one is answered by technicians and administrators, never by a manager", () => {
    for (const role of ["technician", "manager", "admin"] as const) {
      expect(fix(actor(role), { ...remark, reporter_id: IDS[role] }).ok, role).toBe(false);
    }
    expect(fix(actor("technician"), floor).ok).toBe(true);
    expect(fix(actor("admin"), floor).ok).toBe(true);
    expect(fix(actor("manager"), floor).ok).toBe(false);
    expect(fix(actor("operator"), floor).ok).toBe(false);
  });

  it("a fixed comment sits only on a remark and is the author's own", () => {
    for (const [entity, parent] of [
      ["request", ROWS.reqTheirs],
      ["work_order", ROWS.woTheirs],
      ["asset", ROWS.assetA],
    ] as Array<[string, Row]>) {
      const d = canWrite(
        actor("technician"),
        "comment",
        "append",
        fixedBy("technician", parent, { entity }),
        undefined,
        ctxOf(parent),
      );
      expect(d.ok, entity).toBe(false);
    }
    const other = canWrite(
      actor("technician"),
      "comment",
      "append",
      fixedBy("technician", remark, { by: IDS.manager }),
      undefined,
      ctxOf(remark),
    );
    expect(other.ok).toBe(false);
  });

  it("a custom role without triage cannot answer with Fixed either", () => {
    const off: Actor = {
      ...actor("technician"),
      site_switches: { [IDS.siteA]: ["triage_requests"] },
    };
    expect(fix(off, remark).ok).toBe(false);
  });

  it("the work order of a quick fix is created only as one's own: the assignee is the actor", () => {
    for (const role of ["technician", "manager", "admin"] as const) {
      const a = actor(role);
      expect(canWrite(a, "work_order", "create", create(IDS[role])).ok, role).toBe(true);
      const elsewhere = canWrite(a, "work_order", "create", create(IDS.otherPerson));
      expect(elsewhere.ok, `${role} for someone else`).toBe(false);
      expect(canWrite(a, "work_order", "create", create(null)).ok, `${role} unassigned`).toBe(
        false,
      );
    }
    // no one below a technician makes a work order at all
    for (const role of ["operator", "viewer"] as const) {
      expect(canWrite(actor(role), "work_order", "create", create(IDS[role])).ok, role).toBe(false);
    }
    // a plain work order of someone else's is unchanged: the rule is the quick fix's alone
    expect(
      canWrite(
        actor("technician"),
        "work_order",
        "create",
        create(IDS.otherPerson, { quick_fix: false }),
      ).ok,
    ).toBe(true);
  });

  it("a custom role without «Create work orders» makes no quick fix", () => {
    const off: Actor = {
      ...actor("technician"),
      site_switches: { [IDS.siteA]: ["create_work_orders"] },
    };
    expect(canWrite(off, "work_order", "create", create(IDS.technician)).ok).toBe(false);
  });

  it("the payload: quick_fix defaults to false, is true only on a work order born done, and no update names it", () => {
    const base = {
      id: IDS.woQuickFix,
      site_id: IDS.siteA,
      title: "Quick fix: Belt squeaks",
      created_at: T0,
      updated_at: T0,
    };
    expect(WorkOrderInsertSchema.parse(base).quick_fix).toBe(false);
    expect(
      WorkOrderInsertSchema.parse({ ...base, status: "done", quick_fix: true }).quick_fix,
    ).toBe(true);
    for (const status of ["open", "in_progress", "on_hold", "closed"] as const) {
      const extra = status === "on_hold" ? { hold_reason: "waiting_parts" } : {};
      expect(
        WorkOrderInsertSchema.safeParse({ ...base, ...extra, status, quick_fix: true }).success,
        status,
      ).toBe(false);
    }
    expect(WorkOrderInsertSchema.safeParse({ ...base, quick_fix: true }).success).toBe(false);
    // set once: an update that names it, true or false, is an invalid payload
    expect(WorkOrderUpdateSchema.safeParse({ updated_at: T0, title: "x" }).success).toBe(true);
    for (const quick_fix of [true, false]) {
      expect(WorkOrderUpdateSchema.safeParse({ updated_at: T0, quick_fix }).success).toBe(false);
    }
  });

  it("property: a quick fix is created only by a role that may create work orders there, as its own assignee", () => {
    fc.assert(
      fc.property(arbActor, fc.constantFrom(...SITES), arbPerson, (a, site, assignee) => {
        const row = create(assignee, { site_id: site });
        const d = canWrite(a, "work_order", "create", row);
        const plain = canWrite(a, "work_order", "create", { ...row, quick_fix: false });
        // never wider than a plain work order, and only for one's own assignment
        if (d.ok) return plain.ok && assignee === a.person_id;
        return assignee !== a.person_id || !plain.ok || d.reason.length > 0;
      }),
      { numRuns: 1000 },
    );
  });
});

describe("the payload of a remark (contracts §165.1)", () => {
  const base = {
    id: IDS.remarkTheirs,
    created_at: T0,
    updated_at: T0,
    site_id: IDS.siteA,
    title: "Belt squeaks",
    reporter_id: IDS.operator,
  };

  it("kind defaults to request and floor_only to false; floor_only needs a remark", () => {
    const plain = RequestInsertSchema.parse(base);
    expect(plain.kind).toBe("request");
    expect(plain.floor_only).toBe(false);
    const remark = RequestInsertSchema.parse({ ...base, kind: "remark" });
    expect(remark.floor_only).toBe(false);
    expect(
      RequestInsertSchema.parse({ ...base, kind: "remark", floor_only: true }).floor_only,
    ).toBe(true);
    expect(RequestInsertSchema.safeParse({ ...base, floor_only: true }).success).toBe(false);
    expect(
      RequestInsertSchema.safeParse({ ...base, kind: "request", floor_only: true }).success,
    ).toBe(false);
    expect(RequestInsertSchema.safeParse({ ...base, kind: "note" }).success).toBe(false);
  });
});
