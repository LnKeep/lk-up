import { describe, expect, it } from "vitest";
import { COLLAPSED_KINDS, collapsedKey, collapseRound, type RoundNote } from "./collapse-notes.ts";

const count = (n: number) => `${n} work orders are overdue`;

function note(id: string, kind: string, body = `${kind} ${id}`): RoundNote {
  return { id, kind, body, href: `/work-orders/${id}` };
}

describe("collapseRound (contracts §194)", () => {
  it("collapses the daily job's kinds and nothing else", () => {
    expect([...COLLAPSED_KINDS].sort()).toEqual(["daily_digest", "wo_overdue"]);
  });

  it("posts every other kind one per row, under its own id, in order", () => {
    const out = collapseRound([note("a", "wo_assigned"), note("b", "wo_comment")], count);
    expect(out).toEqual([
      { key: "a", body: "wo_assigned a", href: "/work-orders/a" },
      { key: "b", body: "wo_comment b", href: "/work-orders/b" },
    ]);
  });

  it("one overdue row keeps its words and link under the kind's key", () => {
    const out = collapseRound(
      [note("o1", "wo_overdue", "WO-4 is overdue: Replace the filter")],
      count,
    );
    expect(out).toEqual([
      {
        key: "kind:wo_overdue",
        body: "WO-4 is overdue: Replace the filter",
        href: "/work-orders/o1",
      },
    ]);
  });

  it("many overdue rows become one note that counts them and opens the list", () => {
    const rows = Array.from({ length: 25 }, (_, i) => note(`o${i}`, "wo_overdue"));
    const out = collapseRound(rows, count);
    expect(out).toEqual([
      { key: "kind:wo_overdue", body: "25 work orders are overdue", href: "/notifications" },
    ]);
  });

  it("an assignment among sixty overdue rows still gets a note of its own", () => {
    const rows = Array.from({ length: 60 }, (_, i) => note(`o${i}`, "wo_overdue"));
    const out = collapseRound(
      [...rows.slice(0, 30), note("x", "wo_assigned"), ...rows.slice(30)],
      count,
    );
    expect(out.map((n) => n.key)).toEqual(["kind:wo_overdue", "x"]);
    expect(out[0]?.body).toBe("60 work orders are overdue");
  });

  it("several digests show the newest one and open the list", () => {
    const out = collapseRound(
      [note("d1", "daily_digest", "Line 1: 3 open"), note("d2", "daily_digest", "Line 2: 5 open")],
      count,
    );
    expect(out).toEqual([
      { key: "kind:daily_digest", body: "Line 2: 5 open", href: "/notifications" },
    ]);
  });

  it("the key is the one the native services hash", () => {
    expect(collapsedKey("wo_overdue")).toBe("kind:wo_overdue");
  });
});
