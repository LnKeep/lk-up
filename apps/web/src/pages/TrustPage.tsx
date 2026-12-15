import { Trans, useLingui } from "@lingui/react/macro";
import { Cell, Lamp, PageHeader } from "@lkup/ui";
import { useEffect, useState } from "react";
import { fetchHealth, type Health } from "../lib/health.ts";

type State = { kind: "loading" } | { kind: "ok"; health: Health } | { kind: "down" };

/** The trust downloads the server offers (contracts §51); same origin on the web. */
export const CA_CRT_PATH = "/api/trust/ca.crt";
export const CA_PEM_PATH = "/api/trust/ca.pem";
export const APPLE_PROFILE_PATH = "/api/trust/lkup-ca.mobileconfig";

/**
 * `/trust` (plan 5.3, contracts §51): the server's CA fingerprint, the CA downloads (.crt, .pem,
 * the Apple profile) and per-OS install steps for browsers on plant PCs, phones and tablets. The
 * endpoints are served by apps/server; phones running the LineKeeper Up app never need this page.
 */
export function TrustPage() {
  const { t } = useLingui();
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal)
      .then((health) => setState({ kind: "ok", health }))
      .catch(() => {
        if (!controller.signal.aborted) setState({ kind: "down" });
      });
    return () => controller.abort();
  }, []);

  return (
    <>
      <PageHeader
        title={t`Trust this server`}
        label={t`HTTPS`}
        essential
        description={t`This server signs its own certificate. Install its certificate authority once and the browser warning goes away on this computer, phone or tablet.`}
      />

      <section className="trust__fingerprint" aria-labelledby="trust-fp-title">
        <Cell
          raised
          label={<span id="trust-fp-title">{t`Server fingerprint`}</span>}
          note={t`Compare it with the fingerprint on the plant QR poster, on Settings → Server or in the server console before you install anything. The certificate you install must come from this server.`}
        >
          <div className="trust__fp-value">
            {state.kind === "ok" ? (
              <>
                <Lamp state="run" />
                <code className="ui-mono trust__fp-code" data-testid="fingerprint">
                  {state.health.fingerprint}
                </code>
              </>
            ) : state.kind === "down" ? (
              <>
                <Lamp state="stop" />
                <span className="trust__fp-down">
                  <Trans>Server unreachable</Trans>
                </span>
              </>
            ) : (
              <>
                <Lamp state="run" lit={false} />
                <span className="ui-muted">
                  <Trans>Checking server…</Trans>
                </span>
              </>
            )}
          </div>
        </Cell>
        <div className="trust__download">
          <a className="ui-btn ui-btn--primary" href={CA_CRT_PATH} download="lkup-ca.crt">
            <Trans>Download CA certificate</Trans>
          </a>
          <a
            className="ui-btn ui-btn--secondary"
            href={APPLE_PROFILE_PATH}
            download="lkup-ca.mobileconfig"
          >
            <Trans>Apple profile (iPhone, iPad, Mac)</Trans>
          </a>
          <a className="ui-btn ui-btn--secondary" href={CA_PEM_PATH} download="lkup-ca.pem">
            <Trans>Download as .pem</Trans>
          </a>
          <p className="ui-muted trust__download-note">
            <Trans>
              All three carry the same root certificate and no private key. The .crt suits Windows
              and Android, the profile installs on Apple devices, the .pem is for Firefox and Linux.
            </Trans>
          </p>
        </div>
      </section>

      <section className="trust__steps" aria-labelledby="trust-steps-title">
        <h2 id="trust-steps-title" className="ui-title">
          <Trans>Install it on your device</Trans>
        </h2>

        <details className="fold">
          <summary>Windows</summary>
          <ol className="steps">
            <li>
              <Trans>Download the certificate and double-click the file.</Trans>
            </li>
            <li>
              <Trans>
                Choose <b>Install Certificate…</b>, then <b>Local Machine</b> (or{" "}
                <b>Current User</b> if you are not an administrator).
              </Trans>
            </li>
            <li>
              <Trans>
                Pick <b>Place all certificates in the following store</b> and select{" "}
                <b>Trusted Root Certification Authorities</b>.
              </Trans>
            </li>
            <li>
              <Trans>Finish and restart the browser.</Trans>
            </li>
            <li>
              <Trans>
                On the server PC itself the installer did this already; from a command prompt run as
                administrator, <code>lkup trust install</code> does the same.
              </Trans>
            </li>
          </ol>
        </details>

        <details className="fold">
          <summary>macOS</summary>
          <ol className="steps">
            <li>
              <Trans>Download the certificate and double-click it to open Keychain Access.</Trans>
            </li>
            <li>
              <Trans>
                Add it to the <b>login</b> keychain (this user) or <b>System</b> (all users).
              </Trans>
            </li>
            <li>
              <Trans>
                Open the certificate, expand <b>Trust</b> and set <b>When using this certificate</b>{" "}
                to <b>Always Trust</b>.
              </Trans>
            </li>
            <li>
              <Trans>
                Close the window, enter your password when asked, and restart the browser.
              </Trans>
            </li>
            <li>
              <Trans>
                Alternatively install the Apple profile: double-click it, then{" "}
                <b>System Settings → Privacy &amp; Security → Profiles</b> → Install. If Safari
                still warns, set Always Trust in Keychain Access as above. On the Mac that runs the
                server, the LineKeeper Up app's <b>Trust in this Mac's browsers</b> does all of it.
              </Trans>
            </li>
          </ol>
        </details>

        <details className="fold" data-testid="trust-ios">
          <summary>{t`iPhone and iPad`}</summary>
          <ol className="steps">
            <li>
              <Trans>
                Open this page in <b>Safari</b> (not another browser), tap <b>Apple profile</b> and
                allow the download when asked.
              </Trans>
            </li>
            <li>
              <Trans>
                Open <b>Settings</b>: at the top it says <b>Profile Downloaded</b> (or go to{" "}
                <b>General → VPN &amp; Device Management</b>). Tap the profile and <b>Install</b>{" "}
                it; the profile is named after this plant.
              </Trans>
            </li>
            <li>
              <Trans>
                Then go to <b>Settings → General → About → Certificate Trust Settings</b> and enable
                full trust for the LineKeeper Up certificate authority.
              </Trans>
            </li>
            <li>
              <Trans>
                Safari now opens the server address without a warning. The LineKeeper Up app does
                not need any of this: it pins the fingerprint from the plant QR itself.
              </Trans>
            </li>
          </ol>
        </details>

        <details className="fold">
          <summary>Android</summary>
          <ol className="steps">
            <li>
              <Trans>Download the certificate.</Trans>
            </li>
            <li>
              <Trans>
                Go to{" "}
                <b>
                  Settings → Security → Encryption &amp; credentials → Install a certificate → CA
                  certificate
                </b>{" "}
                and pick the file (on some phones: Settings → Security &amp; privacy → More security
                settings → Install from device storage).
              </Trans>
            </li>
            <li>
              <Trans>
                Restart the browser. The LineKeeper Up app does not need this step: it pins the
                fingerprint itself.
              </Trans>
            </li>
          </ol>
        </details>

        <details className="fold">
          <summary>Linux</summary>
          <ol className="steps">
            <li>
              <Trans>Download the .pem file.</Trans>
            </li>
            <li>
              <Trans>
                Debian / Ubuntu:{" "}
                <code>
                  sudo cp lkup-ca.pem /usr/local/share/ca-certificates/lkup-ca.crt &amp;&amp; sudo
                  update-ca-certificates
                </code>
              </Trans>
            </li>
            <li>
              <Trans>
                Fedora / RHEL:{" "}
                <code>
                  sudo cp lkup-ca.pem /etc/pki/ca-trust/source/anchors/ &amp;&amp; sudo
                  update-ca-trust
                </code>
              </Trans>
            </li>
            <li>
              <Trans>
                Any distribution with p11-kit: <code>sudo trust anchor --store lkup-ca.pem</code>.
                On the server itself, <code>lkup trust install</code> picks the right one.
              </Trans>
            </li>
            <li>
              <Trans>
                Chrome and Firefox keep their own store:{" "}
                <b>Settings → Privacy and security → Certificates → Authorities → Import</b>.
              </Trans>
            </li>
          </ol>
        </details>

        <details className="fold" data-testid="trust-firefox">
          <summary>Firefox</summary>
          <ol className="steps">
            <li>
              <Trans>
                Firefox does not use the operating system's store by default. On Windows and macOS,
                open <code>about:config</code> and set{" "}
                <code>security.enterprise_roots.enabled</code> to <b>true</b>: Firefox then trusts
                what Windows or the Keychain trusts.
              </Trans>
            </li>
            <li>
              <Trans>
                Or import the .pem file directly:{" "}
                <b>
                  Settings → Privacy &amp; Security → Certificates → View Certificates → Authorities
                  → Import
                </b>
                , and tick <b>Trust this CA to identify websites</b>.
              </Trans>
            </li>
          </ol>
        </details>
      </section>
    </>
  );
}
