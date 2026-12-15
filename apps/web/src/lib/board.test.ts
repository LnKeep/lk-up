// Contracts §160.5: the wall board's pure parts — the token of an address fragment, the shape check of
// an answer, how long a stop is written, the clock in the site's zone, a board's state in the list.

import { afterEach, describe, expect, it } from "vitest";
import {
  BOARD_SILENT_MS,
  BOARD_STORAGE_KEY,
  boardState,
  clearStoredBoard,
  formatClock,
  formatElapsed,
  isBoardData,
  readStoredBoard,
  tokenOfFragment,
  writeStoredBoard,
} from "./board.ts";

const TOKEN = `lkboard_${"Ab3_-".repeat(8)}xyz`;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

afterEach(() => localStorage.clear());

describe("the token of the address fragment", () => {
  it("reads #t=<token> and nothing that lacks the shape of one", () => {
    expect(tokenOfFragment(`#t=${TOKEN}`)).toBe(TOKEN);
    expect(tokenOfFragment(`t=${TOKEN}`)).toBe(TOKEN);
    expect(tokenOfFragment(`#x=1&t=${TOKEN}`)).toBe(TOKEN);
    for (const hash of [
      "",
      "#",
      "#t=",
      "#t=lkboard_short",
      `#t=${TOKEN}x`,
      `#t=${TOKEN.replace("lkboard_", "lkdev_")}`,
      `#token=${TOKEN}`,
    ]) {
      expect(tokenOfFragment(hash), hash).toBeNull();
    }
  });
});

describe("what is kept on the screen", () => {
  it("keeps the token and the language; anything else in the key reads as nothing", () => {
    expect(readStoredBoard()).toBeNull();
    writeStoredBoard({ token: TOKEN, locale: "es" });
    expect(readStoredBoard()).toEqual({ token: TOKEN, locale: "es" });
    writeStoredBoard({ token: TOKEN, locale: null });
    expect(readStoredBoard()).toEqual({ token: TOKEN, locale: null });
    clearStoredBoard();
    expect(readStoredBoard()).toBeNull();
    for (const raw of ["not json", "{}", JSON.stringify({ token: "lkboard_x" }), "null"]) {
      localStorage.setItem(BOARD_STORAGE_KEY, raw);
      expect(readStoredBoard(), raw).toBeNull();
    }
  });
});

describe("isBoardData", () => {
  const list = { total: 0, items: [], more: 0 };
  const ok = {
    v: 1,
    build: "1.2.3",
    now: 1,
    site: { name: "A", timezone: "UTC", locale: "en" },
    down: list,
    orders: list,
    requests: list,
  };
  it("accepts this version's answer and refuses another shape", () => {
    expect(isBoardData(ok)).toBe(true);
    expect(isBoardData({ ...ok, v: 2 })).toBe(false);
    expect(isBoardData({ ...ok, down: { total: 1 } })).toBe(false);
    expect(isBoardData({ ...ok, site: null })).toBe(false);
    expect(isBoardData(null)).toBe(false);
    expect(isBoardData("x")).toBe(false);
  });
});

describe("formatElapsed", () => {
  it("writes minutes under an hour, hours and minutes under a day, days and hours after, never negative", () => {
    expect(formatElapsed(0)).toBe("0 min");
    expect(formatElapsed(59 * MIN + 59_000)).toBe("59 min");
    expect(formatElapsed(HOUR)).toBe("1 h 00 min");
    expect(formatElapsed(3 * HOUR + 5 * MIN)).toBe("3 h 05 min");
    expect(formatElapsed(DAY - 1)).toBe("23 h 59 min");
    expect(formatElapsed(DAY)).toBe("1 d 0 h");
    expect(formatElapsed(2 * DAY + 3 * HOUR + 59 * MIN)).toBe("2 d 3 h");
    expect(formatElapsed(-5 * MIN)).toBe("0 min");
  });
});

describe("formatClock", () => {
  it("is hh:mm in the site's zone, and the device's own for a zone it does not know", () => {
    const at = Date.UTC(2026, 9, 21, 15, 7);
    expect(formatClock(at, "UTC", "en")).toBe("15:07");
    expect(formatClock(at, "America/Los_Angeles", "en")).toBe("08:07");
    expect(formatClock(at, "Asia/Tokyo", "es")).toBe("00:07");
    expect(formatClock(at, "Atlantis/Nowhere", "en")).toMatch(/^\d{2}:\d{2}$/);
  });
});

describe("boardState", () => {
  it("is waiting before a screen, connected while it asks, silent after five minutes, revoked at the end", () => {
    const now = Date.UTC(2026, 9, 21, 15);
    expect(boardState({ last_seen_at: null, revoked_at: null }, now)).toBe("waiting");
    expect(boardState({ last_seen_at: now - 30_000, revoked_at: null }, now)).toBe("connected");
    expect(boardState({ last_seen_at: now - BOARD_SILENT_MS, revoked_at: null }, now)).toBe(
      "connected",
    );
    expect(boardState({ last_seen_at: now - BOARD_SILENT_MS - 1, revoked_at: null }, now)).toBe(
      "silent",
    );
    expect(boardState({ last_seen_at: now, revoked_at: now }, now)).toBe("revoked");
  });
});
