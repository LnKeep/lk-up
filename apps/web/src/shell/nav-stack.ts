// The visit stack (contracts §182.3): the entries of this session's history, in order, with the one
// the person is on. The rail's «‹ Parent» asks it whether the screen before is the parent itself —
// then it goes Back (the list keeps its scroll and its filters), else it goes to the parent.
//
// Pure: `nextStack` takes the stack and the arrival that just happened. The hook keeps it in
// sessionStorage (`lkup.navstack`, so a reload keeps it) and in memory when storage throws.

import { useEffect, useRef } from "react";
import { useLocation, useNavigationType } from "react-router";

export interface Visit {
  /** The history entry's `location.key`. */
  key: string;
  pathname: string;
  search: string;
}

export interface VisitStack {
  entries: readonly Visit[];
  /** The index of the entry the person is on. */
  cursor: number;
}

/** How the router arrived at a location (`useNavigationType()`, whose enum values are these). */
export type ArrivalType = "PUSH" | "POP" | "REPLACE";

/** What `useNavigationType()` and `useLocation()` said when the location last changed. */
export interface Arrival extends Visit {
  type: ArrivalType;
}

/** A long session does not grow the stack, or sessionStorage, without end. */
export const MAX_VISITS = 200;

/**
 * The stack after an arrival. A PUSH cuts everything after the cursor (the forward entries are
 * gone) and appends; a REPLACE replaces the cursor's entry; a POP moves the cursor to the entry
 * with that key, and an unknown key (the first page, a fresh tab, storage lost) is a stack of one.
 */
export function nextStack(stack: VisitStack | null, arrival: Arrival): VisitStack {
  const visit: Visit = { key: arrival.key, pathname: arrival.pathname, search: arrival.search };
  const alone: VisitStack = { entries: [visit], cursor: 0 };
  if (stack === null || stack.entries.length === 0) return alone;
  if (arrival.type === "POP") {
    const at = stack.entries.findIndex((entry) => entry.key === arrival.key);
    return at < 0 ? alone : { entries: stack.entries, cursor: at };
  }
  if (arrival.type === "REPLACE") {
    // The forward entries of the browser's history stay; only the cursor's own entry is new.
    const entries = stack.entries.map((entry, at) => (at === stack.cursor ? visit : entry));
    return { entries, cursor: stack.cursor };
  }
  const entries = [...stack.entries.slice(0, stack.cursor + 1), visit];
  const trimmed =
    entries.length > MAX_VISITS ? entries.slice(entries.length - MAX_VISITS) : entries;
  return { entries: trimmed, cursor: trimmed.length - 1 };
}

/** The entry before the one the person is on, or null at the start. */
export function previousVisit(stack: VisitStack | null): Visit | null {
  if (stack === null || stack.cursor < 1) return null;
  return stack.entries[stack.cursor - 1] ?? null;
}

const STORAGE_KEY = "lkup.navstack";
let memory: VisitStack | null = null;

function parse(raw: string | null): VisitStack | null {
  if (raw === null) return null;
  const value = JSON.parse(raw) as Partial<VisitStack> | null;
  if (!value || !Array.isArray(value.entries) || typeof value.cursor !== "number") return null;
  const entries = value.entries.filter(
    (e): e is Visit =>
      !!e &&
      typeof e.key === "string" &&
      typeof e.pathname === "string" &&
      typeof e.search === "string",
  );
  if (entries.length !== value.entries.length || value.cursor < 0 || value.cursor >= entries.length)
    return null;
  return { entries, cursor: value.cursor };
}

/** The stack of this session: sessionStorage, else the one kept in memory when storage throws. */
export function loadStack(): VisitStack | null {
  let raw: string | null;
  try {
    raw = globalThis.sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return memory;
  }
  try {
    return parse(raw);
  } catch {
    return null;
  }
}

export function saveStack(stack: VisitStack): void {
  memory = stack;
  try {
    globalThis.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(stack));
  } catch {
    // Kept in memory: Back still knows this tab's visits until it is closed.
  }
}

/**
 * The stack up to the location now open, moved on once per history entry as the router arrives at
 * it. Read it during render (`previousVisit`), it is saved after the commit.
 */
export function useVisitStack(): VisitStack {
  const location = useLocation();
  const type = useNavigationType();
  const current = useRef<{ key: string; stack: VisitStack } | null>(null);
  if (current.current === null || current.current.key !== location.key) {
    current.current = {
      key: location.key,
      stack: nextStack(current.current?.stack ?? loadStack(), {
        type: String(type) as ArrivalType,
        key: location.key,
        pathname: location.pathname,
        search: location.search,
      }),
    };
  }
  const stack = current.current.stack;
  useEffect(() => saveStack(stack), [stack]);
  return stack;
}
