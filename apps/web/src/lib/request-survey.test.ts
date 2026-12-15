// Contracts §107: the pure part of the survey on the device — when the reporter is asked (the work
// order done in the replica, or a done notice for a reporter who does not read it), the answer's
// write, and the Reports block: the share of Yes in the period and site, by asset (the request's,
// else the work order's) and by technician (the assignee, «Unassigned» without), every answer
// counted once per grouping, rows by the number of answers then the name — never by the share.

import type { EditableState, SurveyAnswer } from "@lkup/sync";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  answerWrite,
  hasDoneNotice,
  shareText,
  surveyAsk,
  surveyStats,
  surveyTable,
  UNASSIGNED,
} from "./request-survey.ts";

function state(entity: string, id: string, fields: Record<string, unknown>): EditableState {
  return {
    cls: "editable",
    entity,
    entity_id: id,
    fields,
    _clocks: {},
  } as unknown as EditableState;
}

const REQ = state("request", "R1", {
  site_id: "S1",
  status: "accepted",
  work_order_id: "W1",
  reporter_id: "P1",
});

describe("who is asked (contracts §107.3)", () => {
  const done = state("work_order", "W1", { site_id: "S1", status: "done" });
  const open = state("work_order", "W1", { site_id: "S1", status: "in_progress" });
  const pair = { request_id: "R1", work_order_id: "W1", site_id: "S1" };

  it("the reporter of an accepted request whose work order is done or closed, not answered, survey on", () => {
    expect(surveyAsk(REQ, () => done, [], "P1", true)).toEqual(pair);
    expect(
      surveyAsk(REQ, () => state("work_order", "W1", { status: "closed" }), [], "P1", true),
    ).toEqual(pair);
    expect(surveyAsk(REQ, () => open, [], "P1", true)).toBeNull();
    expect(surveyAsk(REQ, () => done, [], "P2", true)).toBeNull();
    expect(surveyAsk(REQ, () => done, [], "P1", false)).toBeNull();
    const answered: SurveyAnswer = {
      id: "A1",
      request_id: "R1",
      work_order_id: "W1",
      site_id: "S1",
      helped: true,
      note: null,
      via: "app",
      by: "P1",
      at: 1,
    };
    expect(surveyAsk(REQ, () => done, [answered], "P1", true)).toBeNull();
    // a request no longer accepted (reopened as new) is not asked
    expect(
      surveyAsk({ ...REQ, fields: { ...REQ.fields, status: "new" } }, () => done, [], "P1", true),
    ).toBeNull();
  });

  it("a remark is never asked about, whatever became of its work order (contracts §166.7)", () => {
    const remark = state("request", "R2", {
      site_id: "S1",
      kind: "remark",
      status: "accepted",
      work_order_id: "W1",
      reporter_id: "P1",
    });
    // the pair is open (accepted into a done work order) and the reporter is the person: a plain
    // request would be asked …
    expect(
      surveyAsk({ ...REQ, entity_id: "R2" } as EditableState, () => done, [], "P1", true),
    ).toEqual({
      ...pair,
      request_id: "R2",
    });
    // … a remark is not, nor on a done notice for a reporter who does not read the work order
    expect(surveyAsk(remark, () => done, [], "P1", true)).toBeNull();
    expect(
      surveyAsk(
        remark,
        () => undefined,
        [],
        "P1",
        true,
        () => true,
      ),
    ).toBeNull();
    // a floor-only one neither
    const floor = state("request", "R3", { ...remark.fields, floor_only: true });
    expect(surveyAsk(floor, () => done, [], "P1", true)).toBeNull();
  });

  it("a reporter who does not read the work order is asked on its done notice", () => {
    const notices = [
      state("notification", "N1", { kind: "wo_done", entity: "request", entity_id: "R1" }),
    ];
    const known = (r: string, w: string) => hasDoneNotice(notices, r, w);
    expect(surveyAsk(REQ, () => undefined, [], "P1", true, known)).toEqual(pair);
    expect(surveyAsk(REQ, () => undefined, [], "P1", true)).toBeNull();
    expect(
      hasDoneNotice(
        [state("notification", "N2", { kind: "wo_done", entity: "work_order", entity_id: "W1" })],
        "R1",
        "W1",
      ),
    ).toBe(true);
    expect(
      hasDoneNotice(
        [state("notification", "N3", { kind: "wo_assigned", entity: "request", entity_id: "R1" })],
        "R1",
        "W1",
      ),
    ).toBe(false);
  });

  it("the answer is one append by the app, the note trimmed, empty → null", () => {
    expect(answerWrite(pair, false, "  still loud ")).toEqual({
      entity: "request_feedback",
      kind: "append",
      payload: { ...pair, helped: false, note: "still loud", via: "app" },
    });
    expect(answerWrite(pair, true, "   ").payload.note).toBeNull();
  });
});

describe("the Reports block (contracts §107.6)", () => {
  const period = { from: 100, to: 200 };
  const wos = [
    { id: "W1", site_id: "S1", asset_id: "A-wo", assignee_id: "T1" },
    { id: "W2", site_id: "S1", asset_id: null, assignee_id: null },
    { id: "W3", site_id: "S2", asset_id: "A3", assignee_id: "T2" },
  ];
  const reqs = [
    { id: "R1", asset_id: "A-req" },
    { id: "R2", asset_id: null },
    { id: "R3", asset_id: null },
  ];
  const ans = (
    id: string,
    req: string,
    wo: string,
    site: string,
    helped: boolean,
    at: number,
  ): SurveyAnswer => ({
    id,
    request_id: req,
    work_order_id: wo,
    site_id: site,
    helped,
    note: null,
    via: "app",
    by: "P",
    at,
  });

  it("counts the period and the site; the request's asset first; Unassigned; not ranked by share", () => {
    const list = [
      ans("1", "R1", "W1", "S1", true, 150),
      ans("2", "R1", "W1", "S1", false, 160),
      ans("3", "R2", "W2", "S1", false, 170),
      ans("4", "R3", "W3", "S2", true, 180),
      ans("5", "R3", "W3", "S2", true, 999), // after the period
    ];
    const all = surveyStats(list, wos, reqs, period, "");
    expect([all.answers, all.yes]).toEqual([4, 2]);
    expect(all.by_asset).toEqual([
      { key: "A-req", answers: 2, yes: 1 },
      { key: "A3", answers: 1, yes: 1 },
    ]);
    expect(all.no_asset).toBe(1);
    expect(all.by_technician).toEqual([
      { key: "T1", answers: 2, yes: 1 },
      { key: UNASSIGNED, answers: 1, yes: 0 },
      { key: "T2", answers: 1, yes: 1 },
    ]);
    expect(all.unassigned).toBe(1);
    const s1 = surveyStats(list, wos, reqs, period, "S1");
    expect([s1.answers, s1.yes]).toEqual([3, 1]);
    expect(shareText(s1)).toBe("33%");
    expect(shareText({ answers: 0, yes: 0 })).toBe("—");
    const names = (kind: "asset" | "technician", key: string) =>
      kind === "asset" ? `asset ${key}` : key === UNASSIGNED ? "Unassigned" : `tech ${key}`;
    const table = surveyTable(
      s1,
      names,
      { name: "Name", kind: "By", answers: "Answers", yes: "Yes", share: "Helped" },
      { asset: "Asset", technician: "Technician" },
    );
    expect(table.columns).toEqual(["Name", "By", "Answers", "Yes", "Helped"]);
    expect(table.rows).toEqual([
      ["asset A-req", "Asset", "2", "1", "50%"],
      ["tech T1", "Technician", "2", "1", "50%"],
      ["Unassigned", "Technician", "1", "0", "0%"],
    ]);
  });

  it("property: every answer in scope counts once per grouping, rows never ordered by share", () => {
    const arbAnswer = fc.record({
      req: fc.constantFrom("R1", "R2", "R3", "R9"),
      wo: fc.constantFrom("W1", "W2", "W3", "W9"),
      site: fc.constantFrom("S1", "S2"),
      helped: fc.boolean(),
      at: fc.integer({ min: 0, max: 300 }),
    });
    fc.assert(
      fc.property(
        fc.array(arbAnswer, { maxLength: 30 }),
        fc.constantFrom("", "S1", "S2"),
        (raw, site) => {
          const list = raw.map((a, i) => ans(String(i), a.req, a.wo, a.site, a.helped, a.at));
          const st = surveyStats(list, wos, reqs, period, site);
          const inScope = list.filter(
            (a) => a.at >= period.from && a.at < period.to && (site === "" || a.site_id === site),
          );
          const sum = (lines: { answers: number; yes: number }[]) =>
            lines.reduce((n, l) => ({ answers: n.answers + l.answers, yes: n.yes + l.yes }), {
              answers: 0,
              yes: 0,
            });
          const tech = sum(st.by_technician);
          const assets = sum(st.by_asset);
          const sortedByCount = st.by_technician.every(
            (l, i, all) => i === 0 || (all[i - 1]?.answers ?? 0) >= l.answers,
          );
          return (
            st.answers === inScope.length &&
            st.yes === inScope.filter((a) => a.helped).length &&
            tech.answers === st.answers &&
            tech.yes === st.yes &&
            assets.answers + st.no_asset === st.answers &&
            sortedByCount
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});
