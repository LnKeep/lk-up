// The on-screen keyboard (phone test 0.13.0, finding 6): iOS lays the keyboard and its accessory
// bar (∧ ∨ ✓) over the page without resizing it, so a form's Save could sit under the bar. The
// shell follows `window.visualViewport` (there is no keyboard plugin in the app) and publishes on
// the root element, for every form and sheet:
//
//   --keyboard-inset   how far the keyboard reaches into the layout viewport from its bottom now:
//                      fixed layers (sheets, dialogs) end above it;
//   --keyboard-room    the keyboard's height plus room for the accessory bar: the page's bottom
//                      padding, so the last form on a page can scroll its actions above it;
//   data-keyboard="open" while it is up (the tab bar steps aside).
//
// When a field takes the focus with the keyboard up, the page scrolls just enough to bring the
// form's actions (the row of its submit button) above the keyboard and its bar, never so far that
// the field itself goes under the header. Desktop browsers never set any of it: their visual
// viewport does not shrink.
//
// The Android WebView is resized by the system under its keyboard instead (contracts §136.1): the
// layout viewport shrinks with the visual one and their difference stays 0. There the keyboard is
// the layout's shrink against its height at rest (the last height seen while no field was being
// edited; re-based when the width changes, a rotation). Fixed layers and the page already end
// above that keyboard, so `--keyboard-inset` and `--keyboard-room` stay 0 and the reveal keeps no
// room for an accessory bar; `data-keyboard` and the reveal work as on iOS.

import { useEffect } from "react";
import { nativePlatform } from "../lib/server.ts";

/** A visual viewport smaller than the layout by less than this is a toolbar, not a keyboard. */
export const KEYBOARD_MIN_PX = 120;
/** Room above the keyboard for its accessory bar (∧ ∨ ✓, about 44 px on iOS) and a margin. */
export const ACCESSORY_PX = 56;
/** Space kept between the header (or the top of the visible area) and the field. */
const TOP_MARGIN_PX = 8;

export interface ViewportLike {
  height: number;
  offsetTop: number;
  scale?: number;
}

export interface KeyboardMetrics {
  /** The keyboard's height (layout height minus the visual viewport); 0 when it is down. */
  height: number;
  /** How far it reaches into the layout viewport from the bottom now (`height` − `offsetTop`). */
  inset: number;
}

const DOWN: KeyboardMetrics = { height: 0, inset: 0 };

/**
 * The keyboard, from the layout viewport's height and the visual viewport: up only while a field
 * is being edited, the page is not pinch-zoomed and the visual viewport is at least
 * `KEYBOARD_MIN_PX` shorter.
 */
export function keyboardMetrics(
  layoutHeight: number,
  vv: ViewportLike | null | undefined,
  editing: boolean,
): KeyboardMetrics {
  if (!vv || !editing || (vv.scale ?? 1) > 1.01) return DOWN;
  const height = Math.round(layoutHeight - vv.height);
  if (height < KEYBOARD_MIN_PX) return DOWN;
  return { height, inset: Math.max(0, Math.round(layoutHeight - vv.height - vv.offsetTop)) };
}

/**
 * The keyboard where the system resizes the page under it (the Android WebView, contracts §136.1):
 * the layout viewport's shrink against its height at rest, while a field is being edited.
 */
export function resizedKeyboardMetrics(
  restHeight: number,
  layoutHeight: number,
  editing: boolean,
): KeyboardMetrics {
  if (!editing) return DOWN;
  const height = Math.round(restHeight - layoutHeight);
  if (height < KEYBOARD_MIN_PX) return DOWN;
  return { height, inset: 0 };
}

const NOT_TYPED = new Set([
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "file",
  "range",
  "color",
  "image",
  "hidden",
]);

/** A control that brings up the keyboard (or a picker in its place): text, number, date, select. */
export function isEditable(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
  if (el instanceof HTMLSelectElement) return !el.disabled;
  if (el instanceof HTMLInputElement)
    return !el.readOnly && !el.disabled && !NOT_TYPED.has(el.type);
  return false;
}

/**
 * The actions of the form (or dialog) a field is in: a `[data-form-actions]` element when the form
 * marks one, else the row holding its submit button (or the button itself).
 */
export function actionsFor(field: Element): HTMLElement | null {
  const scope = field.closest<HTMLElement>("form, [role='dialog']");
  if (!scope) return null;
  const marked = scope.querySelector<HTMLElement>("[data-form-actions]");
  if (marked) return marked;
  const submit = scope.querySelector<HTMLElement>("button[type='submit'], input[type='submit']");
  if (!submit) return null;
  const row = submit.parentElement;
  return row && row !== scope && scope.contains(row) ? row : submit;
}

/**
 * How far to scroll down (negative: up) so the field is visible and, as far as the field allows,
 * the actions end above `bottom`. `top` and `bottom` bound what the person sees.
 */
export function revealDelta(
  field: { top: number; bottom: number },
  actions: { bottom: number } | null,
  top: number,
  bottom: number,
): number {
  let delta = 0;
  if (field.bottom > bottom) delta = field.bottom - bottom;
  else if (field.top < top) delta = field.top - top;
  if (actions) {
    const need = actions.bottom - bottom;
    const room = field.top - top;
    if (need > delta) delta = Math.max(delta, Math.min(need, room));
  }
  return Math.round(delta);
}

function layoutHeight(): number {
  return Math.max(document.documentElement.clientHeight, window.innerHeight);
}

/** The nearest ancestor that scrolls on its own (a sheet, a dialog), or null for the page. */
function scroller(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (p === document.documentElement) return null;
    const overflow = getComputedStyle(p).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/**
 * Scrolls the page (or the sheet the field is in) so the field and its form's actions show;
 * `accessoryPx` is the room kept above the keyboard for its bar (none where the page is resized).
 */
export function reveal(field: HTMLElement, vv: ViewportLike, accessoryPx = ACCESSORY_PX): void {
  const header = document.querySelector(".ui-shell__top");
  const headerBottom = header ? header.getBoundingClientRect().bottom : 0;
  let top = Math.max(vv.offsetTop, headerBottom) + TOP_MARGIN_PX;
  let bottom = vv.offsetTop + vv.height - accessoryPx;
  const box = scroller(field);
  if (box) {
    const r = box.getBoundingClientRect();
    top = Math.max(top, r.top);
    bottom = Math.min(bottom, r.bottom);
  }
  const actions = actionsFor(field);
  const delta = revealDelta(
    field.getBoundingClientRect(),
    actions ? actions.getBoundingClientRect() : null,
    top,
    bottom,
  );
  if (delta === 0) return;
  if (box) box.scrollBy({ top: delta });
  else window.scrollBy({ top: delta });
}

/** After the focus or the keyboard moves: iOS scrolls the field in first, then this runs. */
const SETTLE_MS = 120;

/**
 * Keeps `--keyboard-inset`, `--keyboard-room` and `data-keyboard` on the root element up to date,
 * and reveals the focused field's form actions once per focus when the keyboard is up.
 */
export function useKeyboardInset(): void {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    // The Android shell: the page is resized under the keyboard (contracts §136.1).
    const resizes = nativePlatform() === "android";
    let rest = layoutHeight();
    let restWidth = window.innerWidth;
    let revealed: Element | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const apply = (): KeyboardMetrics => {
      const editing = isEditable(document.activeElement);
      let m: KeyboardMetrics;
      if (resizes) {
        const height = layoutHeight();
        // At rest, or after a rotation, the page's full height is the one it shows now.
        if (!editing || window.innerWidth !== restWidth) {
          rest = height;
          restWidth = window.innerWidth;
        }
        m = resizedKeyboardMetrics(rest, height, editing);
        root.style.setProperty("--keyboard-inset", "0px");
        root.style.setProperty("--keyboard-room", "0px");
      } else {
        m = keyboardMetrics(layoutHeight(), vv, editing);
        root.style.setProperty("--keyboard-inset", `${m.inset}px`);
        root.style.setProperty(
          "--keyboard-room",
          m.height > 0 ? `${m.height + ACCESSORY_PX}px` : "0px",
        );
      }
      if (m.height > 0) root.dataset.keyboard = "open";
      else delete root.dataset.keyboard;
      return m;
    };

    const settle = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const m = apply();
        const field = document.activeElement;
        if (m.height === 0 || !isEditable(field) || field === revealed) return;
        revealed = field;
        reveal(field, vv, resizes ? 0 : ACCESSORY_PX);
      }, SETTLE_MS);
    };

    const onFocusOut = () => {
      revealed = null;
      settle();
    };

    apply();
    vv.addEventListener("resize", settle);
    vv.addEventListener("scroll", apply);
    // The resized page reports its new height on the window as well as on the visual viewport.
    if (resizes) window.addEventListener("resize", settle);
    document.addEventListener("focusin", settle);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      if (timer !== null) clearTimeout(timer);
      vv.removeEventListener("resize", settle);
      if (resizes) window.removeEventListener("resize", settle);
      vv.removeEventListener("scroll", apply);
      document.removeEventListener("focusin", settle);
      document.removeEventListener("focusout", onFocusOut);
      root.style.removeProperty("--keyboard-inset");
      root.style.removeProperty("--keyboard-room");
      delete root.dataset.keyboard;
    };
  }, []);
}
