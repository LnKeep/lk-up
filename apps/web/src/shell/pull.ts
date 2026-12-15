// The pull-to-sync gesture without a DOM (contracts §187.3): how far the row comes down under the
// finger, and the steps a touch goes through — idle → watching → pulling → armed → syncing →
// done | failed → idle. `PullToSync.tsx` feeds it the touches and reads what to show.

/** How far the finger must travel down for a release to sync, in px. */
export const PULL_TRIGGER_PX = 72;
/** The height of the row; the row is fully down at the trigger. */
export const PULL_ROW_PX = 44;
/** The row never comes down further than this (the resistance past the trigger), in px. */
export const PULL_MAX_PX = 64;
/** The first movement of this length decides whether a touch is a pull or lets go (px). */
export const PULL_LOCK_PX = 10;

/**
 * Where the row stands for a finger that has moved `dy` px down: 0 while `dy ≤ 0`, then in step
 * with the finger until the trigger (`dy × 44 / 72`), past it a quarter of the finger's way, so at
 * most 64 px.
 */
export function pullOffset(dy: number): number {
  if (!(dy > 0)) return 0;
  if (dy <= PULL_TRIGGER_PX) return (dy * PULL_ROW_PX) / PULL_TRIGGER_PX;
  return PULL_ROW_PX + Math.min(PULL_MAX_PX - PULL_ROW_PX, (dy - PULL_TRIGGER_PX) * 0.25);
}

export type PullState =
  | { phase: "idle" }
  /** One finger is down at the top; the first 10 px have not decided the direction yet. */
  | { phase: "watching"; x0: number; y0: number }
  /** A pull below the line (`dy` px down from where the finger touched). */
  | { phase: "pulling"; y0: number; dy: number }
  /** A pull past the line: a release now syncs. */
  | { phase: "armed"; y0: number; dy: number }
  /** Released past the line; the sync is running. */
  | { phase: "syncing" }
  /** The sync went through. */
  | { phase: "done" }
  /** The sync gave up; `offline` when the device says it has no network. */
  | { phase: "failed"; offline: boolean };

export type PullEvent =
  /** A touch that may become a pull (the caller has checked the rules of §187.2). */
  | { type: "start"; x: number; y: number }
  | { type: "move"; x: number; y: number }
  /** The finger lifted. */
  | { type: "end" }
  /** The touch is over without a release: a second finger, `touchcancel`, a scroll. */
  | { type: "cancel" }
  /** The sync the release started has ended. */
  | { type: "settled"; ok: true }
  | { type: "settled"; ok: false; offline: boolean }
  /** Drop the row whatever it shows: the timer ran out, or the person left the page. */
  | { type: "reset" };

/** The state of a page nobody is pulling. */
export const PULL_IDLE: PullState = { phase: "idle" };

/** True while a finger is down and the touch may still be a pull. */
export function isTouching(state: PullState): boolean {
  return state.phase === "watching" || state.phase === "pulling" || state.phase === "armed";
}

/** True while the row is on the screen. */
export function isRowShown(state: PullState): boolean {
  return state.phase !== "idle" && state.phase !== "watching";
}

/** How far down the row stands: under the finger while pulling, a whole row after. */
export function rowOffset(state: PullState): number {
  switch (state.phase) {
    case "pulling":
    case "armed":
      return pullOffset(state.dy);
    case "syncing":
    case "done":
    case "failed":
      return PULL_ROW_PX;
    default:
      return 0;
  }
}

/** The next state; a step that does not apply to the state leaves it as it is. */
export function pullStep(state: PullState, event: PullEvent): PullState {
  switch (event.type) {
    case "start":
      // A busy sync keeps its row; a finished one gives way to the next pull.
      return state.phase === "syncing" ? state : { phase: "watching", x0: event.x, y0: event.y };
    case "move": {
      if (state.phase === "watching") {
        const dx = event.x - state.x0;
        const dy = event.y - state.y0;
        if (Math.hypot(dx, dy) < PULL_LOCK_PX) return state;
        // Down and more vertical than sideways is a pull; anything else lets the touch go.
        if (!(dy > 0 && dy > Math.abs(dx))) return PULL_IDLE;
        return dy >= PULL_TRIGGER_PX
          ? { phase: "armed", y0: state.y0, dy }
          : { phase: "pulling", y0: state.y0, dy };
      }
      if (state.phase === "pulling" || state.phase === "armed") {
        const dy = event.y - state.y0;
        return dy >= PULL_TRIGGER_PX
          ? { phase: "armed", y0: state.y0, dy }
          : { phase: "pulling", y0: state.y0, dy };
      }
      return state;
    }
    case "end":
      if (state.phase === "armed") return { phase: "syncing" };
      return isTouching(state) ? PULL_IDLE : state;
    case "cancel":
      return isTouching(state) ? PULL_IDLE : state;
    case "settled":
      if (state.phase !== "syncing") return state;
      return event.ok ? { phase: "done" } : { phase: "failed", offline: event.offline };
    case "reset":
      return state.phase === "idle" ? state : PULL_IDLE;
  }
}
