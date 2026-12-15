import { useLingui } from "@lingui/react/macro";
import { haptic } from "@lkup/mobile";
import { NavIcon } from "@lkup/ui";
import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { useNarrowerThan } from "../lib/narrow.ts";
import { deviceOffline, QuietRetryAborted, useQuietSync } from "../lib/quiet-retry.ts";
import { useSync } from "../sync/context.tsx";
import {
  isRowShown,
  isTouching,
  PULL_IDLE,
  PULL_ROW_PX,
  type PullEvent,
  type PullState,
  pullStep,
  rowOffset,
} from "./pull.ts";
import { isPullRoute } from "./pull-routes.ts";
import "./pull-to-sync.css";

/** The phone layouts end below 900 px (contracts §182.3); the pull is for them only. */
const PHONE_AND_TABLET_MAX_WIDTH = 899;

/** How long the result stays on the row: «Up to date», and why a sync gave up. */
const DONE_SHOWN_MS = 1_000;
const FAILED_SHOWN_MS = 3_000;

/** A touch that starts here is the field's, the signature's or the page's own, never a pull. */
const NO_PULL = "input, textarea, select, [contenteditable], [data-no-pull]";

/** Layers that sit over the page: the More sheet, dialogs, the lists' sheets, menus, Help. */
const LAYERS = '[aria-modal="true"], [role="dialog"], [role="menu"]';

/** True on a touch screen: a phone's or a tablet's browser, the phone apps' WebViews. */
function useCoarsePointer(): boolean {
  const query = "(pointer: coarse)";
  const get = () => typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  const [coarse, setCoarse] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(query);
    const on = () => setCoarse(list.matches);
    on();
    list.addEventListener("change", on);
    return () => list.removeEventListener("change", on);
  }, []);
  return coarse;
}

/** A layer is open when one of them is rendered: a closed sheet is `hidden`, it has no boxes. */
function layerOpen(): boolean {
  return [...document.querySelectorAll(LAYERS)].some((el) => el.getClientRects().length > 0);
}

/**
 * Contracts §187.2: whether a touch that begins on `target` may become a pull. The caller adds the
 * rules about the sync (a round running, a pull's sync still busy).
 */
function mayStartAt(target: EventTarget | null): boolean {
  if (window.scrollY > 0) return false;
  if (document.documentElement.dataset.keyboard === "open") return false;
  if (target instanceof Element && target.closest(NO_PULL) !== null) return false;
  return !layerOpen();
}

/**
 * Contracts §187: pull to sync. On Home and the lists (`pull-routes.ts`), on a touch screen below
 * 900 px, a pull down from the top of the page runs the Sync page's own «Sync now» — the same
 * `useQuietSync` — and a row under the rail says how it goes: «Pull to sync», «Release to sync»,
 * «Syncing…» or «Connecting…», «Up to date», or why it gave up. The row overlays the page; the
 * page never moves, and the touch listeners are passive, so the page and the WebView scroll as
 * they always did. While the pull is enabled `<html data-pull="on">` switches the browser's own
 * overscroll off (`pull-to-sync.css`). Mounted once in the signed-in shell (`FullShell`), so the
 * sync survives the person leaving the page; a station has no pull.
 */
export function PullToSync() {
  const { t } = useLingui();
  const sync = useSync();
  const { pathname } = useLocation();
  const narrow = useNarrowerThan(PHONE_AND_TABLET_MAX_WIDTH);
  const coarse = useCoarsePointer();
  const quiet = useQuietSync(sync.syncNow);
  const enabled = narrow && coarse && sync.signedIn && !sync.locked && isPullRoute(pathname);

  const [state, setState] = useState<PullState>(PULL_IDLE);
  const stateRef = useRef<PullState>(state);
  // A pull's sync that has not ended yet: no second pull starts, even after the row is dropped.
  const busy = useRef(false);
  // What the listeners read without being set up again on every render.
  const latest = useRef({ syncing: sync.state.syncing, run: quiet.run });
  latest.current = { syncing: sync.state.syncing, run: quiet.run };
  // The row keeps its last words while it slides away.
  const lastShown = useRef<PullState>(state);

  const apply = useCallback((event: PullEvent): PullState => {
    const prev = stateRef.current;
    const next = pullStep(prev, event);
    if (next !== prev) {
      stateRef.current = next;
      setState(next);
    }
    return next;
  }, []);

  const step = useCallback(
    (event: PullEvent) => {
      const prev = stateRef.current;
      const next = apply(event);
      // Past the line, once per crossing: the finger feels where a release will sync.
      if (next.phase === "armed" && prev.phase !== "armed") haptic("tap");
      if (prev.phase === "armed" && next.phase === "syncing") {
        busy.current = true;
        latest.current.run().then(
          () => {
            busy.current = false;
            apply({ type: "settled", ok: true });
          },
          (e: unknown) => {
            busy.current = false;
            apply(
              e instanceof QuietRetryAborted
                ? { type: "reset" }
                : { type: "settled", ok: false, offline: deviceOffline() },
            );
          },
        );
      }
    },
    [apply],
  );

  // Contracts §187.5: the browser's own pull-to-refresh and the rubber band are off while we pull.
  useEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    root.dataset.pull = "on";
    return () => {
      delete root.dataset.pull;
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const onStart = (e: TouchEvent) => {
      if (e.touches.length > 1) {
        step({ type: "cancel" });
        return;
      }
      const touch = e.touches[0];
      if (!touch || busy.current || latest.current.syncing || !mayStartAt(e.target)) return;
      step({ type: "start", x: touch.clientX, y: touch.clientY });
    };
    const onMove = (e: TouchEvent) => {
      if (!isTouching(stateRef.current)) return;
      const touch = e.touches[0];
      if (e.touches.length !== 1 || !touch || window.scrollY > 0) {
        step({ type: "cancel" });
        return;
      }
      step({ type: "move", x: touch.clientX, y: touch.clientY });
    };
    const onEnd = () => step({ type: "end" });
    const onCancel = () => step({ type: "cancel" });
    const onScroll = () => {
      if (window.scrollY > 0) step({ type: "cancel" });
    };
    const passive = { passive: true } as const;
    document.addEventListener("touchstart", onStart, passive);
    document.addEventListener("touchmove", onMove, passive);
    document.addEventListener("touchend", onEnd, passive);
    document.addEventListener("touchcancel", onCancel, passive);
    window.addEventListener("scroll", onScroll, passive);
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onCancel);
      window.removeEventListener("scroll", onScroll);
    };
  }, [enabled, step]);

  // Leaving the page (or the pull being switched off) drops the row; a running sync goes on.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new path or a switch-off is the trigger, not an input
  useEffect(() => {
    apply({ type: "reset" });
  }, [pathname, enabled, apply]);

  // The result stays for a moment, then the row slides away.
  useEffect(() => {
    if (state.phase !== "done" && state.phase !== "failed") return;
    const timer = setTimeout(
      () => apply({ type: "reset" }),
      state.phase === "done" ? DONE_SHOWN_MS : FAILED_SHOWN_MS,
    );
    return () => clearTimeout(timer);
  }, [state.phase, apply]);

  if (!enabled) return null;

  const shown = isRowShown(state);
  if (shown) lastShown.current = state;
  const view = shown ? state : lastShown.current;
  const dragging = state.phase === "pulling" || state.phase === "armed";
  const failedHere = view.phase === "failed" && !view.offline;

  let text = "";
  switch (view.phase) {
    case "pulling":
      text = t`Pull to sync`;
      break;
    case "armed":
      text = t`Release to sync`;
      break;
    case "syncing":
      // The Sync page's words (contracts §187.4): «Connecting…» while the quiet retries wait.
      text = quiet.connecting && !sync.state.syncing ? t`Connecting…` : t`Syncing…`;
      break;
    case "done":
      text = t`Up to date`;
      break;
    case "failed":
      text = view.offline ? t`Offline` : t`Could not sync`;
      break;
  }

  const classes = ["pull-to-sync", "on-board"];
  if (shown) classes.push("pull-to-sync--shown");
  if (dragging) classes.push("pull-to-sync--dragging");
  return (
    <div
      className={classes.join(" ")}
      data-testid="pull-to-sync"
      data-phase={state.phase}
      style={
        {
          "--pull-offset": `${rowOffset(state)}px`,
          "--pull-row": `${PULL_ROW_PX}px`,
        } as CSSProperties
      }
    >
      {view.phase === "pulling" || view.phase === "armed" ? (
        <svg
          className="pull-to-sync__arrow"
          data-armed={view.phase === "armed" || undefined}
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <path d="M12 4v15M6 13l6 6 6-6" />
        </svg>
      ) : view.phase === "syncing" ? (
        <NavIcon name="sync" className="pull-to-sync__spin" aria-hidden="true" />
      ) : null}
      <span role="status" className="pull-to-sync__text" data-testid="pull-to-sync-text">
        {text}
      </span>
      {failedHere ? (
        <Link to="/sync" className="pull-to-sync__details" data-testid="pull-to-sync-details">
          {t`Details`}
        </Link>
      ) : null}
    </div>
  );
}
