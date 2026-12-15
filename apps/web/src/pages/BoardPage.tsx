// `/board` (contracts §160.5): the wall board. A screen on the shop floor with no sign-in and nothing to
// touch: the machines in downtime with how long they have stood still, the open work orders by priority
// and the new requests of ONE site, large, on the dark theme, refreshed every 30 seconds. It is opened
// with the token of a board device, which arrives in the address fragment (`/board#t=…`: a browser never
// sends a fragment, so no server logs it); the page keeps it, removes it from the address bar and asks
// `GET /api/board/data` with it. The page is not an app screen: it has no session, no replica and no
// navigation, and it never shows old data as current — a failed poll, or no answer for 90 seconds, turns
// the top of the screen red ("No connection — data from hh:mm") and freezes the durations.

import "./board.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Lamp } from "@lkup/ui";
import { useEffect, useRef, useState } from "react";
import { activateLocale, detectLocale } from "../i18n.ts";
import {
  BOARD_POLL_MS,
  BOARD_STALE_MS,
  BOARD_TIMEOUT_MS,
  type BoardData,
  type BoardMachine,
  clearStoredBoard,
  formatClock,
  formatElapsed,
  isBoardData,
  readStoredBoard,
  tokenOfFragment,
  writeStoredBoard,
} from "../lib/board.ts";
import { DOWNTIME_REASON_LABELS } from "../lib/downtime-labels.ts";
import { applyAppearance, readAppearance } from "../lib/theme.ts";
import { useWoLabels } from "../lib/work-orders.tsx";

export interface BoardPageProps {
  /** Tests: the poll, the staleness limit and the clock tick, in milliseconds. */
  pollMs?: number;
  staleMs?: number;
  tickMs?: number;
  /** Tests: the device's clock, and what «reload the page» does. */
  clock?: () => number;
  reload?: () => void;
}

/** The token in the address (kept, and the fragment removed), else the one kept before. */
function takeToken(): string | null {
  const { hash, pathname, search } = window.location;
  const fromAddress = tokenOfFragment(hash);
  // Whatever the fragment held, it does not stay in the address bar or in the history entry.
  if (hash !== "") window.history.replaceState(window.history.state, "", pathname + search);
  if (fromAddress !== null) {
    writeStoredBoard({ token: fromAddress, locale: readStoredBoard()?.locale ?? null });
    return fromAddress;
  }
  return readStoredBoard()?.token ?? null;
}

interface Feed {
  data: BoardData | null;
  /** The device's clock when the data arrived. */
  receivedAt: number;
  /** The last poll failed. */
  failed: boolean;
}

async function ask(token: string): Promise<{ status: number; data: BoardData | null }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), BOARD_TIMEOUT_MS);
  try {
    const res = await fetch("/api/board/data", {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: abort.signal,
    });
    if (res.status !== 200) return { status: res.status, data: null };
    const body: unknown = await res.json();
    return { status: 200, data: isBoardData(body) ? body : null };
  } finally {
    clearTimeout(timer);
  }
}

/** «+3 more»: what a list leaves out. */
function More({ count }: { count: number }) {
  return (
    <p className="board-panel__more" data-testid="board-more">
      <Trans>+{count} more</Trans>
    </p>
  );
}

export function BoardPage({
  pollMs = BOARD_POLL_MS,
  staleMs = BOARD_STALE_MS,
  tickMs = 1000,
  clock = Date.now,
  reload = () => window.location.reload(),
}: BoardPageProps) {
  const { t, i18n } = useLingui();
  const labels = useWoLabels();
  const [token] = useState<string | null>(takeToken);
  const [denied, setDenied] = useState(false);
  const [feed, setFeed] = useState<Feed>({ data: null, receivedAt: 0, failed: false });
  const [now, setNow] = useState(() => clock());
  const build = useRef<string | null>(null);
  const clockRef = useRef(clock);
  clockRef.current = clock;
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  // The dark theme whatever this device's setting is, and the site's language without keeping it as the device's.
  useEffect(() => {
    document.documentElement.dataset.theme = "dark";
    const before = detectLocale();
    const stored = readStoredBoard()?.locale;
    if (stored) void activateLocale(stored, { persist: false });
    return () => {
      applyAppearance(readAppearance());
      void activateLocale(before, { persist: false });
    };
  }, []);

  // The poll: now, then a pause after each answer. A 401 ends it for good: the token is dead.
  useEffect(() => {
    if (token === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      try {
        const got = await ask(token);
        if (stopped) return;
        if (got.status === 401) {
          clearStoredBoard();
          setDenied(true);
          return;
        }
        if (got.data === null) throw new Error(`board answered ${got.status}`);
        const data = got.data;
        if (build.current === null) build.current = data.build;
        else if (build.current !== data.build) {
          reloadRef.current();
          return;
        }
        setFeed({ data, receivedAt: clockRef.current(), failed: false });
        writeStoredBoard({ token, locale: data.site.locale });
        void activateLocale(data.site.locale, { persist: false });
      } catch {
        if (stopped) return;
        setFeed((f) => ({ ...f, failed: true }));
      }
      timer = setTimeout(() => void tick(), pollMs);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [token, pollMs]);

  // The clock behind the durations and the staleness test.
  useEffect(() => {
    const id = setInterval(() => setNow(clockRef.current()), tickMs);
    return () => clearInterval(id);
  }, [tickMs]);

  // Keep the screen awake where the browser allows it; failing is no matter.
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let live = true;
    const hold = async (): Promise<void> => {
      try {
        if (!live || document.visibilityState === "hidden") return;
        lock = (await navigator.wakeLock?.request("screen")) ?? null;
      } catch {
        // No wake lock here: the screen's own power settings apply.
      }
    };
    void hold();
    const again = () => void hold();
    document.addEventListener("visibilitychange", again);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", again);
      void lock?.release().catch(() => undefined);
    };
  }, []);

  // `denied` is set by the poll, `token` is null when nothing was kept.
  if (token === null || denied) {
    return (
      <div
        className="board-wall board-wall--plain"
        data-testid="board"
        data-state={denied ? "unauthorized" : "unpaired"}
      >
        <main className="board-wall__plain" aria-live="polite">
          <h1 className="board-wall__title">{t`Not authorised`}</h1>
          <p className="board-wall__lead">
            {denied
              ? t`This screen's access has ended. An administrator makes a new board in Settings → Devices and opens its address here.`
              : t`This screen is not set up. An administrator makes a board in Settings → Devices and opens its address here.`}
          </p>
        </main>
      </div>
    );
  }

  const { data } = feed;
  const stale = feed.failed || (data !== null && now - feed.receivedAt > staleMs);
  const locale = data?.site.locale ?? i18n.locale;
  const zone = data?.site.timezone ?? "UTC";
  const time = data === null ? "" : formatClock(data.now, zone, locale);
  // The durations are as of the last answer: they run while the data is current and stand still when it is not.
  const sinceAnswer = data === null || stale ? 0 : Math.max(0, now - feed.receivedAt);
  const machineText = (m: BoardMachine | null): string =>
    m === null ? "" : [m.code, m.name].filter((p) => p !== null && p !== "").join(" ");

  return (
    <div
      className="board-wall"
      data-testid="board"
      data-state={data === null ? "loading" : stale ? "stale" : "live"}
    >
      {stale ? (
        <div className="board-wall__lost" role="alert" data-testid="board-lost">
          {data === null ? t`No connection` : t`No connection — data from ${time}`}
        </div>
      ) : null}
      {data === null ? (
        stale ? null : (
          <p className="board-wall__lead" aria-live="polite">
            {t`Loading…`}
          </p>
        )
      ) : (
        <>
          <header className="board-wall__head">
            <h1 className="board-wall__title">{data.site.name}</h1>
          </header>
          <div
            className={
              stale ? "board-wall__panels board-wall__panels--stale" : "board-wall__panels"
            }
          >
            <section className="board-panel" aria-labelledby="board-down" data-testid="board-down">
              <h2 id="board-down" className="board-panel__head">
                <span>{t`Down now`}</span>
                <span className="board-panel__count">{data.down.total}</span>
              </h2>
              {data.down.items.length === 0 ? (
                <p className="board-panel__empty">{t`Nothing is down.`}</p>
              ) : (
                <ol className="board-list">
                  {data.down.items.map((d) => (
                    <li
                      className="board-row board-row--down"
                      key={`${d.machine.code}|${d.machine.name}|${d.since}`}
                    >
                      <Lamp state="stop" lit={!stale} />
                      <span className="board-row__main">
                        <strong>{machineText(d.machine)}</strong>
                        <span className="board-row__sub">
                          {d.reason_label ?? i18n._(DOWNTIME_REASON_LABELS[d.reason])}
                        </span>
                      </span>
                      <span className="board-row__time">
                        {formatElapsed(data.now - d.since + sinceAnswer)}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              {data.down.more > 0 ? <More count={data.down.more} /> : null}
            </section>
            <section
              className="board-panel"
              aria-labelledby="board-orders"
              data-testid="board-orders"
            >
              <h2 id="board-orders" className="board-panel__head">
                <span>{t`Open work orders`}</span>
                <span className="board-panel__count">{data.orders.total}</span>
              </h2>
              {data.orders.items.length === 0 ? (
                <p className="board-panel__empty">{t`No open work orders.`}</p>
              ) : (
                <ol className="board-list">
                  {data.orders.items.map((o, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced as a whole at every answer
                    <li className="board-row" key={`${o.number ?? ""}|${i}`}>
                      <span className={`board-tag board-tag--${o.priority}`}>
                        {labels.priority[o.priority]}
                      </span>
                      <span className="board-row__main">
                        <strong>{[o.number, o.title].filter(Boolean).join(" ")}</strong>
                        <span className="board-row__sub">
                          {[machineText(o.machine), labels.status[o.status]]
                            .filter((p) => p !== "")
                            .join(" · ")}
                        </span>
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              {data.orders.more > 0 ? <More count={data.orders.more} /> : null}
            </section>
            <section
              className="board-panel"
              aria-labelledby="board-requests"
              data-testid="board-requests"
            >
              <h2 id="board-requests" className="board-panel__head">
                <span>{t`New requests`}</span>
                <span className="board-panel__count">{data.requests.total}</span>
              </h2>
              {data.requests.items.length === 0 ? (
                <p className="board-panel__empty">{t`No new requests.`}</p>
              ) : (
                <ol className="board-list">
                  {data.requests.items.map((r, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced as a whole at every answer
                    <li className="board-row" key={`${r.number ?? ""}|${i}`}>
                      <span className={`board-tag board-tag--${r.priority}`}>
                        {labels.priority[r.priority]}
                      </span>
                      <span className="board-row__main">
                        <strong>{[r.number, r.title].filter(Boolean).join(" ")}</strong>
                        {r.machine ? (
                          <span className="board-row__sub">{machineText(r.machine)}</span>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              {data.requests.more > 0 ? <More count={data.requests.more} /> : null}
            </section>
          </div>
          <footer className="board-wall__foot" data-testid="board-updated">
            {t`Updated ${time}`}
          </footer>
        </>
      )}
    </div>
  );
}
