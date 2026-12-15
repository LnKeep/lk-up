import { describe, expect, it } from "vitest";
import { REQUEST_STATUSES } from "../src/tables/requests.ts";
import { WO_STATUSES } from "../src/tables/work.ts";
import type { RequestStatus, WoStatus } from "../src/zod/enums.ts";
import {
  canTransition,
  canTransitionRequest,
  isReopen,
  REQUEST_TRANSITIONS,
  requestTransitionError,
  transitionError,
  WO_TRANSITIONS,
} from "../src/zod/transitions.ts";

// Plan 3.3 item 3: open → in_progress → on_hold(reason) → done → closed; reopen → open.
const ALLOWED: Array<[WoStatus, WoStatus]> = [
  ["open", "in_progress"],
  ["in_progress", "on_hold"],
  ["in_progress", "done"],
  ["on_hold", "in_progress"],
  ["done", "closed"],
  ["in_progress", "open"],
  ["on_hold", "open"],
  ["done", "open"],
  ["closed", "open"],
];

describe("work order transitions", () => {
  it("allows exactly the plan's transitions", () => {
    const allowed = new Set(ALLOWED.map(([f, t]) => `${f}>${t}`));
    for (const from of WO_STATUSES) {
      for (const to of WO_STATUSES) {
        const expected = allowed.has(`${from}>${to}`);
        expect(canTransition(from, to, { hold_reason: "waiting_parts" }), `${from} -> ${to}`).toBe(
          expected,
        );
      }
    }
  });

  it("WO_TRANSITIONS covers every status", () => {
    expect(Object.keys(WO_TRANSITIONS).sort()).toEqual([...WO_STATUSES].sort());
  });

  it("on_hold requires a reason", () => {
    expect(canTransition("in_progress", "on_hold")).toBe(false);
    expect(canTransition("in_progress", "on_hold", { hold_reason: null })).toBe(false);
    expect(canTransition("in_progress", "on_hold", { hold_reason: "waiting_vendor" })).toBe(true);
    expect(transitionError("in_progress", "on_hold")).toMatch(/hold_reason/);
  });

  it("never allows staying in the same status or skipping ahead", () => {
    for (const s of WO_STATUSES) expect(canTransition(s, s)).toBe(false);
    expect(canTransition("open", "done")).toBe(false);
    expect(canTransition("open", "closed")).toBe(false);
    expect(transitionError("open", "closed")).toBe("transition open -> closed is not allowed");
  });

  it("reopen is any later status back to open", () => {
    expect(isReopen("closed", "open")).toBe(true);
    expect(isReopen("done", "open")).toBe(true);
    expect(isReopen("open", "in_progress")).toBe(false);
    expect(isReopen("open", "open")).toBe(false);
  });
});

// Contracts §22: new → accepted | merged | rejected; rejected → new (reopen).
const REQUEST_ALLOWED: Array<[RequestStatus, RequestStatus]> = [
  ["new", "accepted"],
  ["new", "merged"],
  ["new", "rejected"],
  ["rejected", "new"],
];

const DECISION = {
  work_order_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  merged_into_id: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
  reject_reason: "Duplicate",
};

describe("request transitions", () => {
  it("allows exactly the contract's transitions", () => {
    const allowed = new Set(REQUEST_ALLOWED.map(([f, t]) => `${f}>${t}`));
    for (const from of REQUEST_STATUSES) {
      for (const to of REQUEST_STATUSES) {
        expect(canTransitionRequest(from, to, DECISION), `${from} -> ${to}`).toBe(
          allowed.has(`${from}>${to}`),
        );
      }
    }
    expect(Object.keys(REQUEST_TRANSITIONS).sort()).toEqual([...REQUEST_STATUSES].sort());
  });

  it("each decision carries what it decides", () => {
    expect(requestTransitionError("new", "accepted")).toBe(
      "work_order_id is required for accepted",
    );
    expect(requestTransitionError("new", "merged", { merged_into_id: null })).toBe(
      "merged_into_id is required for merged",
    );
    expect(requestTransitionError("new", "rejected", { reject_reason: "" })).toBe(
      "reject_reason is required for rejected",
    );
    expect(requestTransitionError("rejected", "new")).toBeNull();
    expect(requestTransitionError("accepted", "new")).toBe(
      "transition accepted -> new is not allowed",
    );
  });
});
