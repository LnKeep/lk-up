// The wall board's pure parts (contracts §160.5): the shape of `GET /api/board/data`, the pairing
// address (the token travels in the URL fragment, which a browser never sends), where the token is
// kept, how a duration is written. The page (`pages/BoardPage.tsx`) is the only caller that touches
// the window.

import type { DowntimeReason, Priority } from "@lkup/schema";

/** A screen asks every 30 seconds (contracts §160.5). */
export const BOARD_POLL_MS = 30_000;
/** No good answer for this long = the data is not current, whatever the last poll said. */
export const BOARD_STALE_MS = 90_000;
/** One request waits this long. */
export const BOARD_TIMEOUT_MS = 10_000;

export const BOARD_STORAGE_KEY = "lkup.board";
export const BOARD_SECRET_RE = /^lkboard_[A-Za-z0-9_-]{43}$/;

export interface BoardMachine {
  code: string | null;
  name: string;
}

export interface BoardList<T> {
  total: number;
  items: T[];
  more: number;
}

export interface BoardDown {
  machine: BoardMachine;
  reason: DowntimeReason;
  reason_label: string | null;
  since: number;
}

export interface BoardOrder {
  number: string | null;
  title: string;
  priority: Priority;
  status: "open" | "in_progress" | "on_hold";
  machine: BoardMachine | null;
}

export interface BoardRequest {
  number: string | null;
  title: string;
  priority: Priority;
  machine: BoardMachine | null;
}

/** `GET /api/board/data` (contracts §160.4). */
export interface BoardData {
  v: 1;
  build: string;
  now: number;
  site: { name: string; timezone: string; locale: "en" | "es" };
  down: BoardList<BoardDown>;
  orders: BoardList<BoardOrder>;
  requests: BoardList<BoardRequest>;
}

/** The token of an address fragment `#t=<token>`; null when the fragment holds none that has the shape of one. */
export function tokenOfFragment(hash: string): string | null {
  const t = new URLSearchParams(hash.replace(/^#/, "")).get("t");
  return t !== null && BOARD_SECRET_RE.test(t) ? t : null;
}

/** Whether an answer looks like this version's board data (a shape check, not a validation of the text). */
export function isBoardData(value: unknown): value is BoardData {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<BoardData>;
  const list = (x: unknown): boolean =>
    typeof x === "object" &&
    x !== null &&
    Array.isArray((x as BoardList<unknown>).items) &&
    typeof (x as BoardList<unknown>).total === "number" &&
    typeof (x as BoardList<unknown>).more === "number";
  return (
    v.v === 1 &&
    typeof v.now === "number" &&
    typeof v.build === "string" &&
    typeof v.site === "object" &&
    v.site !== null &&
    list(v.down) &&
    list(v.orders) &&
    list(v.requests)
  );
}

export interface StoredBoard {
  token: string;
  locale: "en" | "es" | null;
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    // Storage can be blocked (private mode, a kiosk profile).
    return undefined;
  }
}

/** The token and the language the screen last used; null when nothing (valid) is kept. */
export function readStoredBoard(): StoredBoard | null {
  try {
    const raw = storage()?.getItem(BOARD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredBoard>;
    if (typeof parsed.token !== "string" || !BOARD_SECRET_RE.test(parsed.token)) return null;
    return {
      token: parsed.token,
      locale: parsed.locale === "es" ? "es" : parsed.locale === "en" ? "en" : null,
    };
  } catch {
    return null;
  }
}

export function writeStoredBoard(value: StoredBoard): void {
  try {
    storage()?.setItem(BOARD_STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Not kept; the page holds the token in memory until it is closed.
  }
}

export function clearStoredBoard(): void {
  try {
    storage()?.removeItem(BOARD_STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;

/** How long a machine has stood still: `42 min`, `3 h 05 min`, `2 d 3 h`. Never negative. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms));
  if (total >= DAY) {
    return `${Math.floor(total / DAY)} d ${Math.floor((total % DAY) / HOUR)} h`;
  }
  if (total >= HOUR) {
    const minutes = Math.floor((total % HOUR) / MINUTE);
    return `${Math.floor(total / HOUR)} h ${String(minutes).padStart(2, "0")} min`;
  }
  return `${Math.floor(total / MINUTE)} min`;
}

/** `hh:mm` of an instant in the site's zone (the device's own when the zone is unknown to it). */
export function formatClock(ms: number, timeZone: string, locale: string): string {
  const options: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hour12: false };
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(ms);
  } catch {
    return new Intl.DateTimeFormat(locale, options).format(ms);
  }
}

/** A screen that has not asked for this long is not "connected" any more (it asks twice a minute). */
export const BOARD_SILENT_MS = 5 * MINUTE;

export type BoardState = "waiting" | "connected" | "silent" | "revoked";

/** Where a board stands in Settings → Devices: no screen yet, asking lately, quiet for a while, or revoked. */
export function boardState(
  board: { last_seen_at: number | null; revoked_at: number | null },
  now: number,
): BoardState {
  if (board.revoked_at !== null) return "revoked";
  if (board.last_seen_at === null) return "waiting";
  return now - board.last_seen_at > BOARD_SILENT_MS ? "silent" : "connected";
}
