// The signed-in frame of a station (contracts §90.2): no sidebar and no tab bar — a bar that says
// who is signed in, with Sign out, and three big tiles: My work, Report a problem, Scan. The
// person is signed out by the button or after `idle_min` minutes without a touch; the last
// half-minute is announced so a person still there can stay. Input restarts the server's idle
// clock too (at most once a minute), since the server never sees a tap that writes nothing.
// The signed-in person's notification banners (contracts §175.6) are mounted here, keyed by the
// person, so Sign out and the idle sign-out take them down with the frame.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, Lamp, NavIcon } from "@lkup/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useNavigate } from "react-router";
import { stationTouch } from "../lib/station.ts";
import { useSync } from "../sync/context.tsx";
import { fieldString, useRecord } from "../sync/replica.ts";
import { LanguageSwitch } from "./LanguageSwitch.tsx";
import { NotifyBanners } from "./NotifyBanners.tsx";
import { RequireSession } from "./Shell.tsx";
import { UnsyncedBadge } from "./UnsyncedBadge.tsx";

/** The server hears about input at most this often. */
const TOUCH_EVERY_MS = 60_000;
/** The warning before the idle sign-out. */
const WARN_MS = 30_000;
const TICK_MS = 1000;
const INPUT_EVENTS = ["pointerdown", "keydown", "touchstart", "wheel"] as const;

export function StationFrame() {
  const sync = useSync();
  const { t } = useLingui();
  const navigate = useNavigate();
  const me = useRecord("person", sync.personId ?? undefined);
  const name = fieldString(me, "name") ?? "";
  const idleMs = (sync.station?.idle_min ?? 10) * 60_000;
  const lastInput = useRef(Date.now());
  const lastTouch = useRef(Date.now());
  const [left, setLeft] = useState(idleMs);
  const [leaving, setLeaving] = useState(false);
  const { endStationSession } = sync;

  const signOut = useCallback(
    async (reason: "button" | "idle") => {
      if (leaving) return;
      setLeaving(true);
      try {
        await endStationSession(reason);
      } finally {
        navigate("/station", { replace: true });
      }
    },
    [endStationSession, navigate, leaving],
  );

  useEffect(() => {
    const onInput = () => {
      const now = Date.now();
      lastInput.current = now;
      if (now - lastTouch.current >= TOUCH_EVERY_MS) {
        lastTouch.current = now;
        stationTouch().catch(() => undefined);
      }
    };
    for (const ev of INPUT_EVENTS) window.addEventListener(ev, onInput, { passive: true });
    const timer = setInterval(() => {
      const remaining = idleMs - (Date.now() - lastInput.current);
      setLeft(remaining);
      if (remaining <= 0) void signOut("idle");
    }, TICK_MS);
    return () => {
      for (const ev of INPUT_EVENTS) window.removeEventListener(ev, onInput);
      clearInterval(timer);
    };
  }, [idleMs, signOut]);

  const seconds = Math.max(0, Math.ceil(left / 1000));
  return (
    <div className="station-frame">
      {sync.locked ? null : <NotifyBanners key={sync.personId ?? ""} />}
      <header className="station-frame__top on-board" data-testid="station-bar">
        <div className="station-frame__rail ui-wrap">
          <span className="brand">
            <Lamp state="run" />
            <span className="brand__name">LineKeeper Up</span>
          </span>
          <span className="station-frame__who" data-testid="station-signed-in">
            <Trans>
              Signed in: <strong>{name}</strong>
            </Trans>
            {sync.station?.site_name ? (
              <span className="ui-muted"> · {sync.station.site_name}</span>
            ) : null}
          </span>
          <span className="station-frame__actions">
            <UnsyncedBadge />
            <Button
              variant="primary"
              onClick={() => void signOut("button")}
              disabled={leaving}
              data-testid="station-sign-out"
            >
              <Trans>Sign out</Trans>
            </Button>
            <LanguageSwitch />
          </span>
        </div>
        <nav className="station-frame__tiles ui-wrap" aria-label={t`Station`}>
          <NavLink to="/" end className="station-frame__tile" data-testid="station-tile-work">
            <NavIcon name="work-orders" />
            <span>
              <Trans>My work</Trans>
            </span>
          </NavLink>
          <NavLink
            to="/requests/new"
            className="station-frame__tile"
            data-testid="station-tile-report"
          >
            <NavIcon name="report" />
            <span>
              <Trans>Report a problem</Trans>
            </span>
          </NavLink>
          <NavLink to="/scan" className="station-frame__tile" data-testid="station-tile-scan">
            <NavIcon name="scan" />
            <span>
              <Trans>Scan</Trans>
            </span>
          </NavLink>
        </nav>
        {left <= WARN_MS && !leaving ? (
          <p
            className="station-frame__warn ui-wrap"
            role="alert"
            data-testid="station-idle-warning"
          >
            <Plural
              value={seconds}
              one="Signing out in # second. Touch the screen to stay."
              other="Signing out in # seconds. Touch the screen to stay."
            />
          </p>
        ) : null}
      </header>
      <main id="main" className="station-frame__main ui-wrap">
        <RequireSession>
          <Outlet />
        </RequireSession>
      </main>
    </div>
  );
}
