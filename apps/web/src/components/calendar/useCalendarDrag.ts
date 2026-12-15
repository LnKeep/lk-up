// Drag-and-drop on the calendar (contracts §63.3), own code on pointer events — no library. A
// mouse or pen drag starts after a few pixels; a finger (tablets) after a long press, so a swipe
// still scrolls. A ghost follows the pointer, the cell under it lights when it accepts the item,
// Escape cancels, and the click that ends a drag never opens the item. Drop targets are elements
// with `data-cal-drop`, `data-day` and, on a Team week row, `data-person` (`""` = Unassigned).

import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { DropTarget } from "../../lib/calendar.ts";

/** What is being dragged. */
export interface DragSource {
  kind: "wo" | "pm";
  /** The work order id, or the occurrence key. */
  id: string;
  /** The ghost's words (number and title). */
  label: string;
}

export interface DragState {
  source: DragSource;
  /** Where the pointer is now, when it is over a drop target. */
  over: DropTarget | null;
  /** Whether `over` accepts the source. */
  valid: boolean;
  /** Where the drag started (the ghost's first place). */
  x: number;
  y: number;
}

export interface CalendarDrag {
  drag: DragState | null;
  ghostRef: React.RefObject<HTMLDivElement | null>;
  /** The handlers of a draggable item; nothing for an item that does not move. */
  sourceProps(source: DragSource, movable: boolean): Record<string, unknown>;
}

/** The key of a target, to tell which cell is under the pointer. */
export function targetKey(t: DropTarget | null): string {
  if (!t) return "";
  return `${t.day}|${t.person === undefined ? "*" : (t.person ?? "-")}`;
}

/** The drop target an element stands in, read from its `data-*`. */
export function targetOf(el: Element | null): DropTarget | null {
  const cell = el?.closest?.("[data-cal-drop]");
  if (!cell) return null;
  const day = cell.getAttribute("data-day");
  if (!day) return null;
  const person = cell.getAttribute("data-person");
  return person === null ? { day } : { day, person: person === "" ? null : person };
}

const MOUSE_SLOP = 4;
const TOUCH_SLOP = 8;
const LONG_PRESS_MS = 350;

interface Pending {
  source: DragSource;
  pointerId: number;
  touch: boolean;
  x: number;
  y: number;
  active: boolean;
  target: DropTarget | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export function useCalendarDrag(opts: {
  canDrop(source: DragSource, target: DropTarget): boolean;
  onDrop(source: DragSource, target: DropTarget): void;
}): CalendarDrag {
  const [drag, setDrag] = useState<DragState | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const pending = useRef<Pending | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const cleanupRef = useRef<() => void>(() => {});

  // Leaving the page mid-drag drops nothing.
  useEffect(() => () => cleanupRef.current(), []);

  const begin = useCallback((event: ReactPointerEvent, source: DragSource) => {
    if (pending.current) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const touch = event.pointerType === "touch";
    const p: Pending = {
      source,
      pointerId: event.pointerId,
      touch,
      x: event.clientX ?? 0,
      y: event.clientY ?? 0,
      active: false,
      target: null,
      timer: null,
    };
    pending.current = p;

    const place = (x: number, y: number) => {
      const ghost = ghostRef.current;
      if (ghost) ghost.style.transform = `translate(${x + 12}px, ${y + 12}px)`;
    };
    const noScroll = (e: TouchEvent) => e.preventDefault();
    const activate = () => {
      p.active = true;
      if (p.touch) window.addEventListener("touchmove", noScroll, { passive: false });
      setDrag({ source, over: null, valid: false, x: p.x, y: p.y });
    };
    const finish = () => {
      if (p.timer) clearTimeout(p.timer);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key);
      window.removeEventListener("touchmove", noScroll);
      pending.current = null;
      cleanupRef.current = () => {};
      setDrag(null);
    };
    const update = (e: PointerEvent) => {
      const x = e.clientX ?? 0;
      const y = e.clientY ?? 0;
      place(x, y);
      const under =
        typeof document.elementFromPoint === "function" && Number.isFinite(x) && Number.isFinite(y)
          ? document.elementFromPoint(x, y)
          : null;
      const target = targetOf(under ?? (e.target instanceof Element ? e.target : null));
      if (targetKey(target) === targetKey(p.target)) return;
      p.target = target;
      const valid = target !== null && optsRef.current.canDrop(source, target);
      setDrag({ source, over: target, valid, x: p.x, y: p.y });
    };
    function move(e: PointerEvent) {
      if (e.pointerId !== p.pointerId) return;
      if (!p.active) {
        const dist = Math.hypot((e.clientX ?? 0) - p.x, (e.clientY ?? 0) - p.y);
        if (p.touch) {
          // A finger that moves before the long press scrolls the page: no drag.
          if (dist > TOUCH_SLOP) finish();
          return;
        }
        if (dist <= MOUSE_SLOP) return;
        activate();
      }
      e.preventDefault();
      update(e);
    }
    function up(e: PointerEvent) {
      if (e.pointerId !== p.pointerId) return;
      if (p.active) {
        // The click that ends a drag must not open the item under it.
        const swallow = (c: Event) => {
          c.preventDefault();
          c.stopPropagation();
        };
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
        const target = p.target;
        if (target && optsRef.current.canDrop(source, target))
          optsRef.current.onDrop(source, target);
      }
      finish();
    }
    function cancel(e: PointerEvent) {
      if (e.pointerId === p.pointerId) finish();
    }
    function key(e: KeyboardEvent) {
      if (e.key === "Escape") finish();
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key);
    if (touch) p.timer = setTimeout(activate, LONG_PRESS_MS);
    cleanupRef.current = finish;
  }, []);

  const sourceProps = useCallback(
    (source: DragSource, movable: boolean): Record<string, unknown> =>
      movable
        ? {
            onPointerDown: (e: ReactPointerEvent) => begin(e, source),
            onDragStart: (e: Event) => e.preventDefault(),
            "data-movable": "true",
          }
        : {},
    [begin],
  );

  return { drag, ghostRef, sourceProps };
}
