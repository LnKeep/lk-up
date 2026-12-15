// The list state in the URL (contracts §56): parse ∘ serialize is the identity on a normalized
// query (a property), unknown keys and values are dropped, `?asset=` keeps working, `me` stays in
// the URL and resolves to the signed-in person.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  activeFilterCount,
  EMPTY_QUERY,
  isNarrowed,
  type ListQuery,
  nextSort,
  normalizeQuery,
  parseListQuery,
  type QuerySpec,
  resolveMe,
  sameQuery,
  serializeListQuery,
  toggleValue,
  withFilter,
} from "./list-query.ts";
import { ASSET_LIST_SPEC } from "./lists/assets.tsx";
import { PART_LIST_SPEC } from "./lists/parts.tsx";
import { PM_LIST_SPEC } from "./lists/pm.tsx";
import { REQUEST_LIST_SPEC } from "./lists/requests.tsx";
import { WO_LIST_SPEC } from "./lists/work-orders.tsx";

const SPECS: QuerySpec[] = [
  WO_LIST_SPEC,
  REQUEST_LIST_SPEC,
  ASSET_LIST_SPEC,
  PART_LIST_SPEC,
  PM_LIST_SPEC,
];

const arbToken = fc.oneof(
  fc.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
  fc.constantFrom("me", "unassigned", "any", "none", "anonymous", "30d", "2026-09-01..2026-09-30"),
  fc.stringMatching(/^[A-Za-z0-9_.:-]{1,12}$/),
);

/** Any query a spec could hold: known and unknown values, sorts and search text. */
function arbQuery(spec: QuerySpec): fc.Arbitrary<ListQuery> {
  const filter = fc.record(
    Object.fromEntries(
      spec.filters.map((f) => [
        f.key,
        fc.array(f.values ? fc.oneof(fc.constantFrom(...f.values), arbToken) : arbToken, {
          maxLength: 4,
        }),
      ]),
    ),
    { requiredKeys: [] },
  );
  const sort = fc.option(
    fc.record({
      key: fc.oneof(fc.constantFrom(...spec.sorts), fc.string({ maxLength: 6 })),
      dir: fc.constantFrom("asc" as const, "desc" as const),
    }),
    { nil: null },
  );
  return fc.record({
    filters: filter as fc.Arbitrary<Record<string, string[]>>,
    sort,
    // Any UTF-16 code units, lone surrogates included (the URL cannot encode those).
    q: fc.oneof(
      fc.string({ maxLength: 30 }),
      fc.string({
        unit: fc.integer({ min: 0, max: 0xffff }).map((c) => String.fromCharCode(c)),
        maxLength: 12,
      }),
    ),
  });
}

describe("list-query (contracts §56)", () => {
  it("parse ∘ serialize is the identity on a normalized query, for every list", () => {
    for (const spec of SPECS) {
      fc.assert(
        fc.property(arbQuery(spec), (raw) => {
          const q = normalizeQuery(raw, spec);
          const text = serializeListQuery(q, spec);
          expect(parseListQuery(text, spec)).toEqual(q);
          expect(parseListQuery(`?${text}`, spec)).toEqual(q);
          // Normalizing twice changes nothing; serializing is stable.
          expect(normalizeQuery(q, spec)).toEqual(q);
          expect(serializeListQuery(parseListQuery(text, spec), spec)).toBe(text);
        }),
        { numRuns: 300 },
      );
    }
  });

  it("any URL reads as a query whose serialization reads back the same", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (search) => {
        for (const spec of SPECS) {
          const once = parseListQuery(search, spec);
          expect(parseListQuery(serializeListQuery(once, spec), spec)).toEqual(once);
        }
      }),
    );
  });

  it("writes the contract's example, commas between values, the sort sign and the search", () => {
    const q = parseListQuery(
      "?status=open,in_progress&assignee=me&priority=high&sort=-due&q=pump",
      WO_LIST_SPEC,
    );
    expect(q).toEqual({
      filters: { status: ["open", "in_progress"], priority: ["high"], assignee: ["me"] },
      sort: { key: "due", dir: "desc" },
      q: "pump",
    });
    // Keys in the spec's order, values in their canonical order.
    expect(serializeListQuery(q, WO_LIST_SPEC)).toBe(
      "status=open,in_progress&priority=high&assignee=me&sort=-due&q=pump",
    );
    expect(serializeListQuery(EMPTY_QUERY, WO_LIST_SPEC)).toBe("");
    const spaced = serializeListQuery({ ...EMPTY_QUERY, q: "belt & pulley + 50%" }, WO_LIST_SPEC);
    expect(spaced).toBe("q=belt%20%26%20pulley%20%2B%2050%25");
    expect(parseListQuery(spaced, WO_LIST_SPEC).q).toBe("belt & pulley + 50%");
  });

  it("ignores unknown keys, unknown values, unknown sorts and a search the list does not have", () => {
    const q = parseListQuery(
      "?colour=red&status=open,exploded&priority=urgent&sort=-colour&due=today,overdue&x=1",
      WO_LIST_SPEC,
    );
    expect(q).toEqual({ filters: { status: ["open"], due: ["today"] }, sort: null, q: "" });
    // Requests have no search box: `q` is dropped.
    expect(parseListQuery("?q=pump&priority=low", REQUEST_LIST_SPEC)).toEqual({
      filters: { priority: ["low"] },
      sort: null,
      q: "",
    });
    // A value that is not a token (a space, a slash) is dropped from a free filter.
    expect(parseListQuery("?assignee=a%20b,c/d,me", WO_LIST_SPEC).filters).toEqual({
      assignee: ["me"],
    });
    // A search of spaces is no search.
    expect(parseListQuery("?q=%20%20", WO_LIST_SPEC).q).toBe("");
  });

  it("keeps ?asset= working on every list that had it (contracts §39)", () => {
    const id = "01J9ZK3Y6W2X8C4V5B7N9M1Q2R";
    for (const spec of [WO_LIST_SPEC, REQUEST_LIST_SPEC, PM_LIST_SPEC]) {
      expect(parseListQuery(`?asset=${id}`, spec).filters).toEqual({ asset: [id] });
      expect(serializeListQuery(parseListQuery(`?asset=${id}`, spec), spec)).toBe(`asset=${id}`);
    }
  });

  it("`me` stays `me` in the URL and resolves to the signed-in person when filtering", () => {
    const q = parseListQuery("?assignee=me,unassigned", WO_LIST_SPEC);
    expect(serializeListQuery(q, WO_LIST_SPEC)).toBe("assignee=me,unassigned");
    expect(resolveMe(q.filters.assignee ?? [], "P1")).toEqual(["P1", "unassigned"]);
    expect(resolveMe(["me"], null)).toEqual(["me"]);
  });

  it("edits: set, toggle, count, compare, the next sort", () => {
    let q = withFilter(EMPTY_QUERY, "status", ["open"]);
    q = toggleValue(q, "status", "done");
    expect(q.filters.status).toEqual(["open", "done"]);
    q = toggleValue(q, "status", "open");
    expect(q.filters.status).toEqual(["done"]);
    expect(activeFilterCount(withFilter(q, "priority", ["high", "low"]))).toBe(3);
    expect(withFilter(q, "status", []).filters).toEqual({});
    expect(isNarrowed(EMPTY_QUERY)).toBe(false);
    expect(isNarrowed({ ...EMPTY_QUERY, sort: { key: "due", dir: "asc" } })).toBe(true);
    expect(
      sameQuery(
        parseListQuery("priority=low,high&status=open", WO_LIST_SPEC),
        parseListQuery("status=open&priority=high,low", WO_LIST_SPEC),
        WO_LIST_SPEC,
      ),
    ).toBe(true);
    expect(nextSort(null, "due", "asc")).toEqual({ key: "due", dir: "asc" });
    expect(nextSort({ key: "due", dir: "asc" }, "due", "asc")).toEqual({ key: "due", dir: "desc" });
    expect(nextSort({ key: "due", dir: "asc" }, "priority", "desc")).toEqual({
      key: "priority",
      dir: "desc",
    });
  });
});
