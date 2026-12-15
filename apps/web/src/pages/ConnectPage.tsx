import { Trans, useLingui } from "@lingui/react/macro";
import {
  type CertificateChanged,
  type ConnectQr,
  canScan,
  clearPinned,
  compareFingerprint,
  type FingerprintMatch,
  getPendingPrompt,
  getPinned,
  hasNativeTrust,
  normalizeInviteCode,
  onCertificateChanged,
  onTrustPrompt,
  parseConnectQr,
  pinnableFingerprint,
  ScannerError,
  scanQrText,
  setPinned,
  type TrustPrompt,
} from "@lkup/mobile";
import { Button, Cell, Field, Input, Lamp, type LampState, PageHeader } from "@lkup/ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { fetchHealth, type Health } from "../lib/health.ts";
import { getServerBase, normalizeServerBase, setServerBase } from "../lib/server.ts";
import { clearSessionToken } from "../lib/session.ts";
import { useOptionalSync } from "../sync/context.tsx";

type Phase =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "prompt"; prompt: TrustPrompt }
  | { kind: "changed"; event: CertificateChanged }
  | { kind: "ok"; health: Health }
  | { kind: "error"; message: string };

const HEALTH_TIMEOUT_MS = 10_000;

/**
 * `/connect` (plan 5.3, 5.8; contracts §4, §19): where the LineKeeper Up server is. Inside the
 * phone app: the address (typed or from the plant QR), the first `GET /api/health`, and the TOFU
 * confirmation the native hook asks for through the `LkUpTrust` plugin. The invite QR the macOS
 * app shows next to a code also carries the invite: once the server answered and its certificate
 * is trusted, the phone goes on to `/sign-in?code=` and pairs by itself. On the web the server is
 * the site itself, so the page says so and, for someone signed out (a browser that followed the
 * plant QR's link, plan 4.3 item 2b), leads on to sign-in — with the link's invite, if it has one.
 */
export function ConnectPage() {
  return hasNativeTrust() ? <NativeConnect /> : <WebConnect />;
}

function WebConnect() {
  const { t } = useLingui();
  const sync = useOptionalSync();
  const location = useLocation();
  const origin = globalThis.location?.origin ?? "";
  const invite = normalizeInviteCode(new URLSearchParams(location.search).get("invite"));
  return (
    <>
      <PageHeader
        essential
        title={t`Connect`}
        description={t`Where is the LineKeeper Up server?`}
      />
      <Cell
        raised
        label={t`This site is the server`}
        value={<code className="ui-mono connect__origin">{origin}</code>}
        note={t`In a browser the app talks to the server that served this page. The server address screen is for the phone app.`}
      />
      <div className="connect__links">
        {sync?.signedIn ? null : (
          <Link
            className="ui-btn ui-btn--primary"
            to={invite ? `/sign-in?code=${encodeURIComponent(invite)}` : "/sign-in"}
          >
            {invite ? <Trans>Sign in with the invite from the QR</Trans> : <Trans>Sign in</Trans>}
          </Link>
        )}
        <Link className="ui-btn ui-btn--secondary" to="/probe">
          <Trans>Run the connection check</Trans>
        </Link>
      </div>
    </>
  );
}

function NativeConnect() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const sync = useOptionalSync();
  const urlId = useId();
  const fpId = useId();
  const [url, setUrl] = useState(() => getServerBase());
  const [expected, setExpected] = useState("");
  const [instanceId, setInstanceId] = useState<string | null>(null);
  /** The invite code the scanned QR carried (contracts §19); null for a plain plant QR. */
  const [invite, setInvite] = useState<string | null>(null);
  /** The address the last scanned QR named: its instance and invite hold for that address only. */
  const qrUrl = useRef<string | null>(null);
  const [pinned, setPinnedState] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [formError, setFormError] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [forgetArmed, setForgetArmed] = useState(false);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  /** Where the invite goes once the server is trusted: `/sign-in?code=`, used once per scan. */
  const signInWithInvite = invite ? `/sign-in?code=${encodeURIComponent(invite)}` : "/sign-in";
  const autoSignIn = useRef<string | null>(null);

  const refreshPin = useCallback(async () => {
    setPinnedState(await getPinned());
  }, []);

  // The native hook may have posted a prompt before this screen mounted (the first fetch usually
  // beats the effect); `getPending` catches it, the listeners catch everything after.
  useEffect(() => {
    let cancelled = false;
    void refreshPin();
    void getPendingPrompt().then((prompt) => {
      if (!cancelled && prompt) setPhase({ kind: "prompt", prompt });
    });
    const offPrompt = onTrustPrompt((prompt) => {
      setForgetArmed(false);
      setPhase({ kind: "prompt", prompt });
    });
    const offChanged = onCertificateChanged((event) => {
      setForgetArmed(false);
      setPhase({ kind: "changed", event });
    });
    return () => {
      cancelled = true;
      offPrompt();
      offChanged();
    };
  }, [refreshPin]);

  const connect = useCallback(
    async (base: string) => {
      setServerBase(base);
      setPhase({ kind: "checking" });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
      try {
        const health = await fetchHealth(controller.signal);
        setPhase({ kind: "ok", health });
        await refreshPin();
      } catch (error) {
        // A refused TLS challenge rejects the fetch and posts a prompt; the prompt wins.
        const current = phaseRef.current.kind;
        if (current === "prompt" || current === "changed") return;
        const message = controller.signal.aborted
          ? t`No answer within 10 seconds.`
          : error instanceof Error
            ? error.message
            : String(error);
        setPhase({ kind: "error", message });
      } finally {
        clearTimeout(timer);
      }
    },
    [refreshPin, t],
  );

  const submit = useCallback(() => {
    setFormError(null);
    let base: string;
    try {
      base = normalizeServerBase(url);
    } catch {
      setFormError(t`Enter an address such as https://192.168.1.20:8420.`);
      return;
    }
    if (base === "") {
      setFormError(t`Enter the server address or scan the plant QR.`);
      return;
    }
    setUrl(base);
    if (base !== qrUrl.current) {
      // A typed address is not the scanned one: what the QR expected was for its own address.
      qrUrl.current = null;
      setInstanceId(null);
      setInvite(null);
    }
    void connect(base);
  }, [connect, t, url]);

  /** A plant or invite QR, from the in-app scanner or from a `lkup://connect` link. */
  const applyQr = useCallback(
    (qr: ConnectQr) => {
      qrUrl.current = qr.url;
      setUrl(qr.url);
      setExpected(qr.fingerprint ?? "");
      setInstanceId(qr.instanceId ?? null);
      setInvite(qr.invite ?? null);
      autoSignIn.current = null;
      setFormError(null);
      setScanError(null);
      void connect(qr.url);
    },
    [connect],
  );

  // The phone's camera opened a `lkup://connect` link: `ConnectLinkListener` brought it here.
  const location = useLocation();
  const linkQr = (location.state as { connectQr?: ConnectQr } | null)?.connectQr;
  const usedLink = useRef<string | null>(null);
  useEffect(() => {
    if (!linkQr || usedLink.current === location.key) return;
    usedLink.current = location.key;
    applyQr(linkQr);
  }, [linkQr, location.key, applyQr]);

  const scan = useCallback(async () => {
    setScanError(null);
    try {
      const text = await scanQrText();
      if (text === null) return;
      const qr = parseConnectQr(text);
      if (!qr) {
        setScanError(t`That code is not a LineKeeper Up plant QR.`);
        return;
      }
      applyQr(qr);
    } catch (error) {
      if (error instanceof ScannerError) {
        switch (error.reason) {
          case "permission":
            setScanError(t`Allow the camera in the phone settings to scan the QR.`);
            return;
          case "module_installing":
            setScanError(t`The scanner module is being installed. Try again in a moment.`);
            return;
          default:
            setScanError(t`Scanning is not available on this device.`);
            return;
        }
      }
      setScanError(error instanceof Error ? error.message : String(error));
    }
  }, [t, applyQr]);

  const trust = useCallback(async () => {
    if (phase.kind !== "prompt") return;
    const fingerprint = pinnableFingerprint(phase.prompt.fingerprints);
    if (!fingerprint) return;
    await setPinned(fingerprint);
    await refreshPin();
    void connect(getServerBase() || normalizeServerBase(url));
  }, [connect, phase, refreshPin, url]);

  /**
   * The session token belongs to the server being forgotten. It goes before the pin does, so no
   * request made after the next "Trust this server" can carry it to another server.
   */
  const leaveServer = useCallback(() => {
    if (sync) sync.forgetServer();
    else clearSessionToken();
  }, [sync]);

  const forget = useCallback(async () => {
    if (!forgetArmed) {
      setForgetArmed(true);
      return;
    }
    setForgetArmed(false);
    leaveServer();
    await clearPinned();
    await refreshPin();
    if (phase.kind === "changed") {
      void connect(getServerBase() || normalizeServerBase(url));
    } else {
      setServerBase(null);
      setUrl("");
      setPhase({ kind: "idle" });
    }
  }, [connect, forgetArmed, leaveServer, phase.kind, refreshPin, url]);

  const busy = phase.kind === "checking";
  const pinMismatch = phase.kind === "ok" && pinned !== null && pinned !== phase.health.fingerprint;
  const serverInstance = phase.kind === "ok" ? phase.health.instance_id : null;
  /** The QR named one server and the address answered as another (an old poster, or a stranger). */
  const instanceMismatch =
    instanceId !== null && serverInstance !== null && instanceId !== serverInstance;

  // The invite QR: the server answered over a trusted certificate, so the phone signs in by
  // itself (contracts §19). A pinned fingerprint that differs from what the server reports, or a
  // server that is not the one the QR names, stops here; the person reads the warning first.
  useEffect(() => {
    if (phase.kind !== "ok" || invite === null || pinMismatch || instanceMismatch) return;
    if (autoSignIn.current === invite) return;
    autoSignIn.current = invite;
    navigate(signInWithInvite);
  }, [phase.kind, invite, pinMismatch, instanceMismatch, navigate, signInWithInvite]);

  return (
    <>
      <PageHeader
        essential
        title={t`Connect`}
        description={t`Where is the LineKeeper Up server?`}
      />

      <form
        className="connect__form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Field
          label={t`Server address`}
          htmlFor={urlId}
          hint={t`The address the plant poster shows, for example https://192.168.1.20:8420.`}
          error={formError}
        >
          <Input
            id={urlId}
            type="url"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="https://192.168.1.20:8420"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            invalid={formError !== null}
            disabled={busy}
          />
        </Field>
        <Field
          label={t`Expected fingerprint`}
          htmlFor={fpId}
          optional={t`optional`}
          hint={t`From the plant QR or the server console. Leave it empty to compare by eye.`}
        >
          <Input
            id={fpId}
            type="text"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="sha256:…"
            value={expected}
            onChange={(event) => setExpected(event.target.value)}
            disabled={busy}
          />
        </Field>
        {instanceId ? (
          <p className="ui-muted connect__instance">
            <Trans>
              Instance <code className="ui-mono">{instanceId}</code> from the QR.
            </Trans>
          </p>
        ) : null}
        <div className="connect__actions">
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? <Trans>Checking…</Trans> : <Trans>Connect</Trans>}
          </Button>
          {canScan() ? (
            <Button type="button" onClick={() => void scan()} disabled={busy}>
              <Trans>Scan plant QR</Trans>
            </Button>
          ) : null}
        </div>
        {scanError ? (
          <p className="connect__error" role="alert">
            {scanError}
          </p>
        ) : null}
      </form>

      {phase.kind === "prompt" ? (
        <TrustPromptCard
          prompt={phase.prompt}
          expected={expected}
          onTrust={() => void trust()}
          onCancel={() => setPhase({ kind: "idle" })}
        />
      ) : null}

      {phase.kind === "changed" ? (
        <CertificateChangedCard
          event={phase.event}
          armed={forgetArmed}
          onForget={() => void forget()}
          onDisarm={() => setForgetArmed(false)}
        />
      ) : null}

      {phase.kind === "error" ? (
        <Cell raised label={t`Server unreachable`} className="connect__card">
          <div className="connect__status">
            <Lamp state="stop" />
            <span>{phase.message}</span>
          </div>
          <p className="ui-muted">
            <Trans>
              Check that the phone is on the plant network and that the address and port are right.
            </Trans>
          </p>
        </Cell>
      ) : null}

      {phase.kind === "ok" ? (
        <Cell raised label={t`Connected`} className="connect__card">
          <div className="connect__status">
            <Lamp state="run" />
            <span>
              <span className="ui-mono">v{phase.health.version}</span> · {phase.health.mode} ·{" "}
              <span className="ui-mono">{phase.health.instance_id}</span>
            </span>
          </div>
          <FingerprintLine
            label={t`Server fingerprint`}
            value={phase.health.fingerprint}
            lamp={pinned === phase.health.fingerprint ? "run" : "warn"}
          />
          {pinMismatch ? (
            <p className="connect__error">
              <Trans>
                The pinned fingerprint differs from what the server reports. Do not sign in before
                someone explains why.
              </Trans>
            </p>
          ) : null}
          {instanceMismatch ? (
            <p className="connect__error" data-testid="instance-mismatch">
              <Trans>
                This is not the server the QR was made for: the QR names instance{" "}
                <code className="ui-mono">{instanceId}</code>, the server answers as{" "}
                <code className="ui-mono">{serverInstance}</code>. Do not sign in before someone
                explains why.
              </Trans>
            </p>
          ) : null}
          <div className="connect__actions">
            <Link className="ui-btn ui-btn--primary" to={signInWithInvite}>
              {invite ? <Trans>Sign in with the invite from the QR</Trans> : <Trans>Sign in</Trans>}
            </Link>
            <Link className="ui-btn ui-btn--secondary" to="/probe">
              <Trans>Run the connection check</Trans>
            </Link>
            <Button
              type="button"
              variant={forgetArmed ? "danger" : "secondary"}
              onClick={() => void forget()}
            >
              {forgetArmed ? (
                <Trans>Yes, forget this server</Trans>
              ) : (
                <Trans>Forget this server</Trans>
              )}
            </Button>
          </div>
        </Cell>
      ) : null}

      {phase.kind === "idle" && pinned ? (
        <p className="ui-muted connect__pinned">
          <Trans>
            Pinned fingerprint: <code className="ui-mono">{pinned}</code>
          </Trans>
        </p>
      ) : null}
    </>
  );
}

function lampFor(match: FingerprintMatch): LampState {
  switch (match) {
    case "match":
      return "run";
    case "mismatch":
      return "stop";
    default:
      return "warn";
  }
}

function TrustPromptCard({
  prompt,
  expected,
  onTrust,
  onCancel,
}: {
  prompt: TrustPrompt;
  expected: string;
  onTrust: () => void;
  onCancel: () => void;
}) {
  const { t } = useLingui();
  const match = compareFingerprint(prompt.fingerprints, expected);
  const pinnable = pinnableFingerprint(prompt.fingerprints);
  const leaf = prompt.fingerprints.length > 1 ? prompt.fingerprints[0] : null;
  return (
    <Cell raised label={t`Trust this server?`} className="connect__card" data-testid="trust-prompt">
      <p>
        <Trans>
          <code className="ui-mono">
            {prompt.host}:{prompt.port}
          </code>{" "}
          signs its own certificate. Compare its fingerprint with the plant QR poster or the server
          console before you trust it.
        </Trans>
      </p>
      {pinnable ? (
        <FingerprintLine
          label={t`Server fingerprint (CA)`}
          value={pinnable}
          lamp={lampFor(match)}
        />
      ) : (
        <div className="connect__status">
          <Lamp state="stop" />
          <span>
            <Trans>No fingerprint could be read from the certificate chain.</Trans>
          </span>
        </div>
      )}
      {leaf ? <FingerprintLine label={t`Certificate fingerprint (leaf)`} value={leaf} /> : null}
      <p className={match === "mismatch" ? "connect__error" : "ui-muted"}>
        {match === "match" ? (
          <Trans>Matches the expected fingerprint.</Trans>
        ) : match === "mismatch" ? (
          <Trans>
            Does not match the expected fingerprint. Do not trust it; tell the administrator.
          </Trans>
        ) : (
          <Trans>No expected fingerprint was given; check it by eye.</Trans>
        )}
      </p>
      <div className="connect__actions">
        <Button
          type="button"
          variant={match === "mismatch" ? "danger" : "primary"}
          onClick={onTrust}
          disabled={!pinnable}
        >
          <Trans>Trust this server</Trans>
        </Button>
        <Button type="button" onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </Cell>
  );
}

function CertificateChangedCard({
  event,
  armed,
  onForget,
  onDisarm,
}: {
  event: CertificateChanged;
  armed: boolean;
  onForget: () => void;
  onDisarm: () => void;
}) {
  const { t } = useLingui();
  const presented = pinnableFingerprint(event.fingerprints);
  return (
    <Cell
      raised
      label={t`Certificate changed`}
      className="connect__card"
      data-testid="certificate-changed"
    >
      <div className="connect__status">
        <Lamp state="stop" blink />
        <span>
          <Trans>
            <code className="ui-mono">
              {event.host}:{event.port}
            </code>{" "}
            presented a certificate that does not match the fingerprint pinned on this phone.
          </Trans>
        </span>
      </div>
      <FingerprintLine label={t`Pinned`} value={event.pinned} lamp="run" />
      {presented ? (
        <FingerprintLine label={t`Presented now`} value={presented} lamp="stop" />
      ) : null}
      <p className="ui-muted">
        <Trans>
          This happens when the server was reinstalled without its keys, or when something on the
          network is pretending to be it. Ask the administrator before you continue. Forgetting the
          old certificate asks you to trust the new one from scratch.
        </Trans>
      </p>
      <div className="connect__actions">
        <Button type="button" variant="danger" onClick={onForget}>
          {armed ? (
            <Trans>Yes, forget the old certificate</Trans>
          ) : (
            <Trans>Forget the old certificate</Trans>
          )}
        </Button>
        {armed ? (
          <Button type="button" onClick={onDisarm}>
            <Trans>Keep it</Trans>
          </Button>
        ) : null}
      </div>
    </Cell>
  );
}

function FingerprintLine({
  label,
  value,
  lamp,
}: {
  label: string;
  value: string;
  lamp?: LampState;
}) {
  return (
    <div className="connect__fp">
      <span className="ui-label">{label}</span>
      <div className="connect__status">
        {lamp ? <Lamp state={lamp} /> : null}
        <code className="ui-mono connect__fp-code">{value}</code>
      </div>
    </div>
  );
}
