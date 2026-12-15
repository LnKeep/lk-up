// Contracts §187.3: how far the row comes down, and the steps a touch goes through, without a DOM.

import { describe, expect, it } from "vitest";
import {
  isRowShown,
  isTouching,
  PULL_LOCK_PX,
  PULL_MAX_PX,
  PULL_ROW_PX,
  PULL_TRIGGER_PX,
  type PullEvent,
  type PullState,
  pullOffset,
  pullStep,
  rowOffset,
} from "./pull.ts";

const IDLE: PullState = { phase: "idle" };

/** Runs the events one after another from `from`. */
function run(from: PullState, ...events: PullEvent[]): PullState {
  return events.reduce(pullStep, from);
}

const start = (x = 100, y = 100): PullEvent => ({ type: "start", x, y });
const move = (x: number, y: number): PullEvent => ({ type: "move", x, y });
/** A finger that went `dy` down from where `start()` put it. */
const down = (dy: number): PullEvent => move(100, 100 + dy);

describe("pullOffset (contracts §187.3)", () => {
  it("is 0 at the start and while the finger is above it", () => {
    expect(pullOffset(0)).toBe(0);
    expect(pullOffset(-30)).toBe(0);
    expect(pullOffset(Number.NaN)).toBe(0);
  });

  it("follows the finger in step with the row up to the trigger", () => {
    expect(pullOffset(36)).toBe(22);
    expect(pullOffset(PULL_TRIGGER_PX)).toBe(PULL_ROW_PX);
  });

  it("resists past the trigger: a quarter of the way, at most 64 px", () => {
    expect(pullOffset(PULL_TRIGGER_PX + 8)).toBe(PULL_ROW_PX + 2);
    expect(pullOffset(200)).toBe(PULL_MAX_PX);
    expect(pullOffset(2000)).toBe(PULL_MAX_PX);
  });

  it("never goes back as the finger goes down", () => {
    let last = 0;
    for (let dy = 0; dy <= 300; dy += 3) {
      const at = pullOffset(dy);
      expect(at).toBeGreaterThanOrEqual(last);
      last = at;
    }
  });
});

describe("pullStep (contracts §187.3)", () => {
  it("a touch is watched until its first 10 px decide", () => {
    const watching = run(IDLE, start());
    expect(watching).toEqual({ phase: "watching", x0: 100, y0: 100 });
    expect(run(watching, down(PULL_LOCK_PX - 3))).toBe(watching);
    expect(isRowShown(watching)).toBe(false);
  });

  it("down and more vertical than sideways is a pull", () => {
    expect(run(IDLE, start(), down(20))).toEqual({ phase: "pulling", y0: 100, dy: 20 });
    expect(run(IDLE, start(), move(110, 130))).toMatchObject({ phase: "pulling", dy: 30 });
  });

  it("sideways, up or a diagonal that is not steep lets the touch go", () => {
    expect(run(IDLE, start(), move(140, 105)).phase).toBe("idle");
    expect(run(IDLE, start(), down(-30)).phase).toBe("idle");
    expect(run(IDLE, start(), move(130, 130)).phase).toBe("idle");
    // once let go, later moves down do not bring it back
    expect(run(IDLE, start(), move(140, 105), down(100)).phase).toBe("idle");
  });

  it("arms at the trigger and goes back below it when the finger comes back up", () => {
    const pulling = run(IDLE, start(), down(40));
    expect(pulling.phase).toBe("pulling");
    expect(run(pulling, down(PULL_TRIGGER_PX - 1)).phase).toBe("pulling");
    const armed = run(pulling, down(PULL_TRIGGER_PX));
    expect(armed).toMatchObject({ phase: "armed", dy: PULL_TRIGGER_PX });
    expect(run(armed, down(PULL_TRIGGER_PX - 10)).phase).toBe("pulling");
    expect(run(armed, down(PULL_TRIGGER_PX + 40)).phase).toBe("armed");
  });

  it("a first move that is already past the line arms at once", () => {
    expect(run(IDLE, start(), down(100)).phase).toBe("armed");
  });

  it("a release past the line syncs; above it, or before the lock, it does not", () => {
    expect(run(IDLE, start(), down(100), { type: "end" })).toEqual({ phase: "syncing" });
    expect(run(IDLE, start(), down(50), { type: "end" }).phase).toBe("idle");
    expect(run(IDLE, start(), { type: "end" }).phase).toBe("idle");
    // up and back: the pull is judged where the finger lifts
    expect(run(IDLE, start(), down(100), down(30), { type: "end" }).phase).toBe("idle");
  });

  it("a second finger, touchcancel or a scroll end the pull without a sync", () => {
    for (const before of [start(), down(30), down(100)]) {
      expect(run(IDLE, start(), before, { type: "cancel" }).phase).toBe("idle");
    }
  });

  it("a cancel does not touch a sync that is running or a result on show", () => {
    const syncing = run(IDLE, start(), down(100), { type: "end" });
    expect(run(syncing, { type: "cancel" })).toBe(syncing);
    const done = run(syncing, { type: "settled", ok: true });
    expect(run(done, { type: "cancel" })).toBe(done);
  });

  it("a sync that goes through shows done; one that gives up shows failed, and says if offline", () => {
    const syncing = run(IDLE, start(), down(100), { type: "end" });
    expect(run(syncing, { type: "settled", ok: true })).toEqual({ phase: "done" });
    expect(run(syncing, { type: "settled", ok: false, offline: true })).toEqual({
      phase: "failed",
      offline: true,
    });
    expect(run(syncing, { type: "settled", ok: false, offline: false })).toEqual({
      phase: "failed",
      offline: false,
    });
  });

  it("a result that comes when no pull is syncing changes nothing", () => {
    expect(run(IDLE, { type: "settled", ok: true })).toBe(IDLE);
    const pulling = run(IDLE, start(), down(30));
    expect(run(pulling, { type: "settled", ok: true })).toBe(pulling);
  });

  it("reset drops the row from any state; the sync is not its business", () => {
    const syncing = run(IDLE, start(), down(100), { type: "end" });
    for (const state of [
      syncing,
      run(syncing, { type: "settled", ok: true }),
      run(syncing, { type: "settled", ok: false, offline: false }),
      run(IDLE, start(), down(30)),
    ]) {
      expect(run(state, { type: "reset" }).phase).toBe("idle");
    }
  });

  it("a new touch takes over a result on show, but not a sync that is running", () => {
    const syncing = run(IDLE, start(), down(100), { type: "end" });
    expect(run(syncing, start())).toBe(syncing);
    const done = run(syncing, { type: "settled", ok: true });
    expect(run(done, start()).phase).toBe("watching");
    const failed = run(syncing, { type: "settled", ok: false, offline: true });
    expect(run(failed, start()).phase).toBe("watching");
  });

  it("moves outside a touch change nothing", () => {
    expect(run(IDLE, down(100))).toBe(IDLE);
    const syncing = run(IDLE, start(), down(100), { type: "end" });
    expect(run(syncing, down(10))).toBe(syncing);
  });

  it("the full round: pull, arm, release, sync, done, away", () => {
    let state: PullState = IDLE;
    const seen: string[] = [];
    for (const event of [
      start(),
      down(15),
      down(50),
      down(80),
      { type: "end" },
      { type: "settled", ok: true },
      { type: "reset" },
    ] as PullEvent[]) {
      state = pullStep(state, event);
      seen.push(state.phase);
    }
    expect(seen).toEqual(["watching", "pulling", "pulling", "armed", "syncing", "done", "idle"]);
  });
});

describe("what the state shows", () => {
  it("the row is on show from the first pull to its result", () => {
    expect(isRowShown(IDLE)).toBe(false);
    expect(isRowShown({ phase: "pulling", y0: 0, dy: 5 })).toBe(true);
    expect(isRowShown({ phase: "syncing" })).toBe(true);
    expect(isRowShown({ phase: "done" })).toBe(true);
    expect(isRowShown({ phase: "failed", offline: false })).toBe(true);
  });

  it("a finger is down in watching, pulling and armed only", () => {
    expect(isTouching({ phase: "watching", x0: 0, y0: 0 })).toBe(true);
    expect(isTouching({ phase: "armed", y0: 0, dy: 90 })).toBe(true);
    expect(isTouching({ phase: "syncing" })).toBe(false);
    expect(isTouching(IDLE)).toBe(false);
  });

  it("the row follows the finger while pulling and stands a whole row after", () => {
    expect(rowOffset(IDLE)).toBe(0);
    expect(rowOffset({ phase: "watching", x0: 0, y0: 0 })).toBe(0);
    expect(rowOffset({ phase: "pulling", y0: 0, dy: 36 })).toBe(22);
    expect(rowOffset({ phase: "armed", y0: 0, dy: 200 })).toBe(PULL_MAX_PX);
    expect(rowOffset({ phase: "syncing" })).toBe(PULL_ROW_PX);
    expect(rowOffset({ phase: "done" })).toBe(PULL_ROW_PX);
    expect(rowOffset({ phase: "failed", offline: true })).toBe(PULL_ROW_PX);
  });
});
