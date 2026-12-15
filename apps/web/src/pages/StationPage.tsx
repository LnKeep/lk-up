// `/station` (contracts §90.2): the shared tablet before anybody is signed in. Big tiles with the
// people of the station's site (or only a PIN pad — an organization setting), then the PIN. The
// requests are signed by this device's node key; the PIN is checked by the server only, so a
// station signs people in only while the server answers. A device that is not a station (any
// more) says so and leads back to the ordinary sign-in.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router";
import { OpeningDatabase } from "../components/OpeningDatabase.tsx";
import {
  type StationHello,
  type StationPerson,
  type StationSigner,
  stationHello,
  stationSignIn,
} from "../lib/station.ts";
import { useSync } from "../sync/context.tsx";
import { isSyncError } from "../sync/transport.ts";

type Problem = "offline" | "not_station" | "clock" | "other";

const PIN_MAX = 6;
const PIN_MIN = 4;

export function StationPage() {
  const sync = useSync();
  const { t } = useLingui();
  const navigate = useNavigate();
  const [hello, setHello] = useState<StationHello | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [picked, setPicked] = useState<StationPerson | null>(null);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const node = sync.node;
  const offset = sync.clockOffsetMs;
  const { leaveStationMode } = sync;

  const signer = useCallback((): StationSigner | null => {
    if (!node) return null;
    return { node_id: node.node_id, keys: node.keys, now: () => Date.now() + offset };
  }, [node, offset]);

  const isStation = sync.stationDevice;
  const load = useCallback(async () => {
    // A device that was never made a station asks the server nothing: the page says so at once
    // (an administrator's «Make this a station» sets the flag before it opens this page).
    if (!isStation) {
      setHello(null);
      setProblem("not_station");
      return;
    }
    const s = signer();
    if (!s) return;
    setProblem(null);
    try {
      setHello(await stationHello(s));
    } catch (e) {
      setHello(null);
      if (isSyncError(e, "not_a_station")) {
        leaveStationMode();
        setProblem("not_station");
      } else if (isSyncError(e, "clock_skew")) setProblem("clock");
      else if (e instanceof TypeError) setProblem("offline");
      else setProblem("other");
    }
  }, [isStation, signer, leaveStationMode]);

  useEffect(() => {
    void load();
  }, [load]);

  if (sync.signedIn && sync.station) return <Navigate to="/" replace />;
  if (!sync.ready) {
    return <OpeningDatabase className="ui-muted" />;
  }

  const padOnly = hello?.mode === "pad";
  const asking = padOnly || picked !== null;

  async function submit(e?: FormEvent): Promise<void> {
    e?.preventDefault();
    const s = signer();
    if (!s || pin.length < PIN_MIN || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await stationSignIn(s, padOnly ? null : (picked?.person_id ?? null), pin);
      await sync.adoptStationSession(res);
      navigate("/", { replace: true });
    } catch (err) {
      setPin("");
      if (isSyncError(err, "bad_pin")) setMessage(t`That PIN is not right.`);
      else if (isSyncError(err, "too_many_attempts")) {
        const s = Number(err.body?.retry_after_s ?? 60);
        const minutes = Math.max(1, Math.ceil(s / 60));
        setMessage(t`Too many wrong PINs. Try again in ${minutes} min.`);
      } else if (err instanceof TypeError) {
        setMessage(t`The server is not reachable. Signing in on a station needs the server.`);
      } else if (isSyncError(err, "not_a_station")) {
        leaveStationMode();
        setProblem("not_station");
      } else setMessage(t`Could not sign in. Try again.`);
    } finally {
      setBusy(false);
    }
  }

  function press(digit: string): void {
    setMessage(null);
    setPin((p) => (p.length >= PIN_MAX ? p : p + digit));
  }

  return (
    <section className="station" data-testid="station-page">
      <header className="station__head">
        <h1 className="station__title">
          <Trans>Station</Trans>
          {hello?.site_name ? (
            <span className="station__site" data-testid="station-site">
              {" "}
              · {hello.site_name}
            </span>
          ) : null}
        </h1>
      </header>
      {problem ? (
        <div className="station__problem" role="alert" data-testid="station-problem">
          {problem === "not_station" ? (
            <>
              <p>
                <Trans>
                  This device is not a station. An administrator makes it one in Settings → Devices.
                </Trans>
              </p>
              <Link to="/sign-in">
                <Trans>Go to sign-in</Trans>
              </Link>
            </>
          ) : (
            <>
              <p>
                {problem === "offline" ? (
                  <Trans>
                    The server is not reachable. Signing in on a station needs the server.
                  </Trans>
                ) : problem === "clock" ? (
                  <Trans>This device's clock is off. Set the date and time, then try again.</Trans>
                ) : (
                  <Trans>The station could not reach the server.</Trans>
                )}
              </p>
              <Button onClick={() => void load()}>
                <Trans>Try again</Trans>
              </Button>
            </>
          )}
        </div>
      ) : null}
      {hello && !asking ? (
        hello.people.length === 0 ? (
          <p className="ui-muted" data-testid="station-empty">
            <Trans>
              Nobody of this site has a PIN yet. An administrator sets PINs in Settings → People.
            </Trans>
          </p>
        ) : (
          <ul className="station__tiles" aria-label={t`Who is signing in?`}>
            {hello.people.map((p) => (
              <li key={p.person_id}>
                <button
                  type="button"
                  className="station__tile"
                  data-testid="station-tile"
                  onClick={() => {
                    setPicked(p);
                    setPin("");
                    setMessage(null);
                  }}
                >
                  <span className="station__initial" aria-hidden="true">
                    {(p.name.trim()[0] ?? "?").toUpperCase()}
                  </span>
                  <span className="station__name">{p.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : null}
      {hello && asking ? (
        <form className="station__pad" onSubmit={(e) => void submit(e)} data-testid="station-pad">
          <p className="station__who">
            {picked ? (
              <Trans>
                PIN for <strong>{picked.name}</strong>
              </Trans>
            ) : (
              <Trans>Enter your PIN</Trans>
            )}
          </p>
          <input
            className="station__pin"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            pattern="[0-9]*"
            maxLength={PIN_MAX}
            aria-label={t`PIN`}
            value={pin}
            onChange={(e) => {
              setMessage(null);
              setPin(e.target.value.replace(/\D/g, "").slice(0, PIN_MAX));
            }}
            data-testid="station-pin"
            // biome-ignore lint/a11y/noAutofocus: the PIN pad has one field and nothing else to do
            autoFocus
          />
          {message ? (
            <p className="station__message" role="alert" data-testid="station-message">
              {message}
            </p>
          ) : null}
          <div className="station__keys">
            {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
              <button key={d} type="button" className="station__key" onClick={() => press(d)}>
                {d}
              </button>
            ))}
            <button
              type="button"
              className="station__key"
              aria-label={t`Delete the last digit`}
              onClick={() => setPin((p) => p.slice(0, -1))}
            >
              ⌫
            </button>
            <button type="button" className="station__key" onClick={() => press("0")}>
              0
            </button>
            <button
              type="submit"
              className="station__key station__key--ok"
              disabled={busy || pin.length < PIN_MIN}
              data-testid="station-pin-ok"
            >
              <Trans>OK</Trans>
            </button>
          </div>
          {picked && !padOnly ? (
            <Button
              onClick={() => {
                setPicked(null);
                setPin("");
                setMessage(null);
              }}
            >
              <Trans>Someone else</Trans>
            </Button>
          ) : null}
        </form>
      ) : null}
    </section>
  );
}
