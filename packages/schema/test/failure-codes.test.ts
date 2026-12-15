// Failure codes (contracts §55): the payload schemas (code length, the `rca` caps), the starter
// set (thirty codes, unique per kind, derived-id keys), the close-field built-ins and the matrix —
// read by everyone, written by managers and up, a work order's codes under the work order's rules
// (an operator on a work order assigned to them) — with property tests.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  isCloseFieldName,
  missingCloseFields,
  REQUIRED_CLOSE_BUILTINS,
  requiredCloseFieldsOf,
} from "../src/custom-fields.ts";
import {
  codeKindOfField,
  STARTER_CODE_TIME,
  STARTER_FAILURE_CODES,
  starterCodeKey,
  starterCodeOf,
  WO_CODE_FIELDS,
} from "../src/failure-codes.ts";
import { ulid } from "../src/ids.ts";
import { canRead, canWrite, readFilter } from "../src/permissions.ts";
import {
  FAILURE_CODE_KINDS,
  FAILURE_CODE_MAX,
  FAILURE_CODE_NAME_MAX,
} from "../src/tables/failure-codes.ts";
import { ROLES } from "../src/tables/people.ts";
import { parsePayload } from "../src/zod/index.ts";
import { OPERATOR_WO_FIELDS, RCA_TEXT_MAX, RCA_WHYS_MAX, RcaSchema } from "../src/zod/work.ts";
import { actor, CTX, IDS, ROWS, T0 } from "./helpers.ts";

const CODE_ID = ulid(T0 + 900);
const code = (fields: Record<string, unknown> = {}) => ({
  id: CODE_ID,
  kind: "problem",
  code: "BRD",
  name: "Breakdown",
  created_at: T0,
  updated_at: T0,
  ...fields,
});

describe("failure_code payloads (contracts §55)", () => {
  it("takes a code of 1–20 characters without spaces, a name up to 120, a kind of three", () => {
    expect(parsePayload("failure_code", "create", code()).ok).toBe(true);
    expect(
      parsePayload("failure_code", "create", code({ code: "X".repeat(FAILURE_CODE_MAX) })).ok,
    ).toBe(true);
    expect(
      parsePayload("failure_code", "create", code({ code: "X".repeat(FAILURE_CODE_MAX + 1) })).ok,
    ).toBe(false);
    expect(parsePayload("failure_code", "create", code({ code: "" })).ok).toBe(false);
    expect(parsePayload("failure_code", "create", code({ code: "EL F" })).ok).toBe(false);
    expect(
      parsePayload("failure_code", "create", code({ name: "n".repeat(FAILURE_CODE_NAME_MAX + 1) }))
        .ok,
    ).toBe(false);
    expect(parsePayload("failure_code", "create", code({ kind: "symptom" })).ok).toBe(false);
    expect(parsePayload("failure_code", "update", { active: false, updated_at: T0 }).ok).toBe(true);
  });

  it("caps rca at five whys of 500 characters and a root cause of 500", () => {
    const why = "w".repeat(RCA_TEXT_MAX);
    expect(
      RcaSchema.safeParse({ whys: Array(RCA_WHYS_MAX).fill(why), root_cause: why }).success,
    ).toBe(true);
    expect(RcaSchema.safeParse({ whys: [] }).success).toBe(true);
    expect(RcaSchema.safeParse({ whys: Array(RCA_WHYS_MAX + 1).fill("why") }).success).toBe(false);
    expect(RcaSchema.safeParse({ whys: [`${why}w`] }).success).toBe(false);
    expect(RcaSchema.safeParse({ whys: ["ok"], root_cause: `${why}w` }).success).toBe(false);
    expect(RcaSchema.safeParse({ whys: ["ok"], extra: 1 }).success).toBe(false);
    const update = (rca: unknown) =>
      parsePayload("work_order", "update", { rca, updated_at: T0 }).ok;
    expect(update({ whys: ["Belt slipped", "Tension low"], root_cause: "No PM" })).toBe(true);
    expect(update(null)).toBe(true);
    expect(update({ whys: "one" })).toBe(false);
  });

  it("lets a work order carry the three codes", () => {
    const patch = {
      problem_code_id: CODE_ID,
      cause_code_id: CODE_ID,
      action_code_id: null,
      updated_at: T0,
    };
    expect(parsePayload("work_order", "update", patch).ok).toBe(true);
    expect(
      parsePayload("work_order", "update", { problem_code_id: "BRD", updated_at: T0 }).ok,
    ).toBe(false);
  });
});

describe("the starter set (contracts §55, decision 7)", () => {
  it("has thirty-one codes — eleven problems, ten causes, ten actions — unique per kind (§144)", () => {
    expect(STARTER_FAILURE_CODES).toHaveLength(31);
    for (const kind of FAILURE_CODE_KINDS) {
      const codes = STARTER_FAILURE_CODES.filter((c) => c.kind === kind).map((c) => c.code);
      const expected = kind === "problem" ? 11 : 10;
      expect(codes).toHaveLength(expected);
      expect(new Set(codes).size).toBe(expected);
    }
    expect(starterCodeOf("problem", "NFF")?.name).toBe("No fault found");
    for (const c of STARTER_FAILURE_CODES) {
      expect(parsePayload("failure_code", "create", code({ ...c })).ok, c.code).toBe(true);
      expect(starterCodeOf(c.kind, c.code)).toBe(c);
    }
    expect(starterCodeOf("problem", "WEA")).toBeUndefined();
  });

  it("derives its ids from a fixed time and a key per kind and code", () => {
    const keys = STARTER_FAILURE_CODES.map((c) => starterCodeKey(c.kind, c.code));
    expect(new Set(keys).size).toBe(31);
    expect(starterCodeKey("problem", "BRD")).toBe("failure_code|starter|problem|BRD");
    expect(STARTER_CODE_TIME).toBe(Date.UTC(2026, 8, 29));
  });

  it("maps each kind to its work-order column and back", () => {
    for (const kind of FAILURE_CODE_KINDS) expect(codeKindOfField(WO_CODE_FIELDS[kind])).toBe(kind);
    expect(codeKindOfField("cause")).toBeNull();
  });
});

describe("the close fields gain the codes (contracts §55, decision 7)", () => {
  it("names the three codes as built-ins, none required by default", () => {
    for (const field of Object.values(WO_CODE_FIELDS)) {
      expect(REQUIRED_CLOSE_BUILTINS).toContain(field);
      expect(isCloseFieldName(field)).toBe(true);
    }
    expect(requiredCloseFieldsOf({})).toEqual([]);
    const required = requiredCloseFieldsOf({ required_close_fields: ["problem_code_id"] });
    expect(
      missingCloseFields(
        required,
        {},
        () => undefined,
        () => undefined,
      ),
    ).toEqual(["problem_code_id"]);
    expect(
      missingCloseFields(
        required,
        { problem_code_id: CODE_ID },
        () => undefined,
        () => undefined,
      ),
    ).toEqual([]);
  });
});

describe("the matrix of failure codes (contracts §55)", () => {
  const row = code({ deleted_at: null, deleted_by: null, _clocks: {}, _extra: null, active: true });

  it("everyone with a site reads them, whatever the sites; the filter is `all` (and `none` without a site, contracts §127.1)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ROLES),
        fc.subarray([IDS.siteA, IDS.siteB]),
        fc.constantFrom(...FAILURE_CODE_KINDS),
        fc.boolean(),
        (role, sites, kind, deleted) => {
          const a = actor(role, sites);
          const r = { ...row, kind, deleted_at: deleted ? T0 : null };
          // Contracts §127.1: a person with a site reads them all; one without reads none.
          return sites.length > 0
            ? canRead(a, "failure_code", r) && readFilter(a, "failure_code").kind === "all"
            : !canRead(a, "failure_code", r) && readFilter(a, "failure_code").kind === "none";
        },
      ),
    );
  });

  it("managers and admins write them; operators and technicians never", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ROLES),
        fc.subarray([IDS.siteA, IDS.siteB]),
        fc.constantFrom("create", "update", "delete" as const),
        fc.constantFrom(...FAILURE_CODE_KINDS),
        (role, sites, action, kind) => {
          const d = canWrite(
            actor(role, sites),
            "failure_code",
            action,
            { ...row, kind },
            { name: "x" },
          );
          // Contracts §118.3: …and with a site: an actor with none writes nothing.
          return d.ok === ((role === "manager" || role === "admin") && sites.length > 0);
        },
      ),
    );
    expect(canWrite(actor("manager"), "failure_code", "append", row).ok).toBe(false);
  });

  it("an operator sets the three codes on a work order assigned to them, never on another", () => {
    for (const field of Object.values(WO_CODE_FIELDS)) {
      expect(OPERATOR_WO_FIELDS).toContain(field);
    }
    fc.assert(
      fc.property(
        fc.subarray(Object.values(WO_CODE_FIELDS), { minLength: 1 }),
        fc.boolean(),
        (fields, rcaToo) => {
          const patch: Record<string, unknown> = { updated_at: T0 };
          for (const f of fields) patch[f] = CODE_ID;
          if (rcaToo) patch.rca = { whys: ["why"] };
          const mine = canWrite(actor("operator"), "work_order", "update", ROWS.woMine, patch, CTX);
          const theirs = canWrite(
            actor("operator"),
            "work_order",
            "update",
            ROWS.woTheirs,
            patch,
            CTX,
          );
          const tech = canWrite(
            actor("technician"),
            "work_order",
            "update",
            ROWS.woTheirs,
            patch,
            CTX,
          );
          // The five whys are the technician's and up; an operator's patch with them is refused.
          return mine.ok === !rcaToo && !theirs.ok && tech.ok;
        },
      ),
    );
  });
});
