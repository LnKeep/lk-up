// `/sign-in/sso` (contracts §120.12, §120.2 step 5): where the server's callback sends the browser,
// always with `303` and a fragment — `#ticket=…` after a good return, `#error=<code>` after a refused
// one. The page drops the fragment from the address at once, takes and deletes `lkup.sso_flow`, and
// finishes the flow with the ticket and the tab's secret; a sign-in is applied exactly as a password
// sign-in (`applyPair` through `useSync().finishSso`). No session is needed (`PUBLIC_PATHS`).
// The ticket lives in this component's ref for the one finish request and nowhere else: not in state,
// not in the DOM, not in storage, not in a log (contracts §120.16 (1)).

import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { type SsoFlowRecord, takeFragment, takeSsoFlow } from "../lib/sso.ts";
import { useSync } from "../sync/context.tsx";
import { isSyncError } from "../sync/transport.ts";

type View = { kind: "finishing" } | { kind: "error"; code: string; name: string; network: boolean };

/**
 * The codes the callback puts in `#error=` that have a text of their own. Anything else in a
 * fragment is somebody's value in an address (a link can be made by anyone): it is never shown,
 * the page says only that the sign-in failed (contracts §120.12).
 */
const FRAGMENT_CODES: ReadonlySet<string> = new Set([
  "cancelled",
  "idp_error",
  "expired",
  "unavailable",
  "rate_limited",
  "sso_off",
  "exchange_failed",
  "token_invalid",
  "domain_not_allowed",
  "not_linked",
  "no_access",
  "identity_in_use",
  "already_linked",
]);

/** The texts of the fragment codes and of the finish's refusals (contracts §120.10, §120.12). */
export function useSsoErrorText(): (code: string, name: string, network: boolean) => string {
  const { t } = useLingui();
  return (code, providerName, network) => {
    const name = providerName === "" ? t`single sign-on` : providerName;
    if (network) return t`Could not reach the server. Check the connection and try again.`;
    switch (code) {
      case "cancelled":
        return t`Sign-in was cancelled.`;
      case "idp_error":
        return t`${name} refused the sign-in. Try again or ask your administrator.`;
      case "expired":
      case "sso_refused":
        return t`This sign-in expired or was started in another tab or browser. Start it again here.`;
      case "unavailable":
      case "busy":
      case "restoring":
        return t`The server is busy. Try again in a minute.`;
      case "rate_limited":
      case "too_many_attempts":
        return t`Too many sign-in attempts from this network. Try again in a few minutes.`;
      case "sso_off":
        return t`Single sign-on is turned off.`;
      case "app_off":
        return t`Your administrator has not allowed the iPhone app to sign in with ${name}. Ask them to turn on “Allow the iPhone app” in Settings → Sign-in.`;
      case "sso_sheet_failed":
        return t`The sign-in sheet could not be opened. Try again.`;
      case "exchange_failed":
        return t`The server could not finish the sign-in with ${name}. Ask your administrator to run Test in Settings → Sign-in.`;
      case "token_invalid":
        return t`The answer from ${name} failed the server's checks. Ask your administrator.`;
      case "domain_not_allowed":
        return t`Accounts of this email domain cannot sign in here.`;
      case "not_linked":
        return t`Your ${name} account is not linked to anybody here. Ask your administrator to check the email on your person card, or sign in another way and link it.`;
      case "no_access":
        return t`Your account has no access here any more. Ask your administrator.`;
      case "identity_in_use":
        return t`This ${name} account is linked to another person.`;
      case "already_linked":
        return t`You already have a linked account. Unlink it first.`;
      case "node_revoked":
        return t`This device's access was revoked. Sign in again; if that is refused too, ask your administrator.`;
      case "node_forgotten":
        return t`This device was removed by an administrator. Reload the page and sign in again.`;
      case "node_proof_invalid":
        return t`This device could not prove its identity to the server. Check that its clock is right and try again; if it keeps failing, ask your administrator.`;
      case "fragment_unknown":
        return t`Sign-in failed. Try again.`;
      default:
        // A code the server answered at the start or the finish (never read from the address).
        return t`Sign-in failed (${code}).`;
    }
  };
}

export function SsoReturnPage() {
  const sync = useSync();
  const navigate = useNavigate();
  const errorText = useSsoErrorText();
  const [view, setView] = useState<View>({ kind: "finishing" });
  /** What the address and the tab handed over; the ticket is dropped from here once it is sent. */
  const held = useRef<{ ticket: string | null; flow: SsoFlowRecord | null } | null>(null);
  const finishing = useRef(false);

  // Once per page load (React's development double run must not take a second time): the fragment
  // and the stored flow are read and deleted here, before anything else runs with them.
  useEffect(() => {
    if (held.current !== null) return;
    const fragment = takeFragment();
    const flow = takeSsoFlow();
    held.current = { ticket: fragment.ticket, flow };
    if (flow === null) {
      // No flow in this tab: it was started in another tab or browser, or long ago.
      held.current.ticket = null;
      setView({ kind: "error", code: "expired", name: "", network: false });
    } else if (fragment.ticket === null) {
      setView({
        kind: "error",
        code:
          fragment.error === null
            ? "expired"
            : FRAGMENT_CODES.has(fragment.error)
              ? fragment.error
              : "fragment_unknown",
        name: flow.name,
        network: false,
      });
    }
  }, []);

  const finishSso = sync.finishSso;
  const fail = useCallback((e: unknown, name: string) => {
    setView({
      kind: "error",
      code: isSyncError(e) ? e.code : "network",
      name,
      network: !isSyncError(e),
    });
  }, []);

  useEffect(() => {
    const h = held.current;
    if (!sync.ready || h === null || h.ticket === null || h.flow === null || finishing.current) {
      return;
    }
    finishing.current = true;
    const { ticket, flow } = { ticket: h.ticket, flow: h.flow };
    h.ticket = null;
    finishSso(ticket, flow).then(
      (outcome) => {
        // `return_to` is one of two literals the code picked (`/` or a person page).
        navigate(
          flow.return_to,
          outcome === "linked" ? { replace: true, state: { sso_linked: true } } : { replace: true },
        );
      },
      (e: unknown) => fail(e, flow.name),
    );
  }, [sync.ready, finishSso, navigate, fail]);

  return (
    <div className="signin">
      <header className="signin__head">
        <h1 className="ui-headline">
          <Trans>Sign in</Trans>
        </h1>
      </header>
      {view.kind === "finishing" ? (
        sync.error ? (
          <p className="signin__note signin__note--stop" role="alert">
            <Trans>The local database could not be opened: {sync.error}</Trans>
          </p>
        ) : (
          <p role="status" aria-live="polite" data-testid="sso-return">
            <Trans>Finishing sign-in…</Trans>
          </p>
        )
      ) : (
        <section className="signin__form">
          <p role="alert" data-testid="sso-return-error">
            {errorText(view.code, view.name, view.network)}
          </p>
          <Link to="/sign-in" className="ui-btn ui-btn--primary" data-testid="sso-return-back">
            <Trans>Back to sign-in</Trans>
          </Link>
        </section>
      )}
    </div>
  );
}

/**
 * «Linked.» after a link flow (contracts §120.12): the return page lands on `return_to` with
 * `{ sso_linked: true }` in the router state; the page that is shown there (the person page,
 * contracts §120.13) mounts this.
 */
export function SsoLinkedNotice() {
  const location = useLocation();
  const linked = (location.state as { sso_linked?: unknown } | null)?.sso_linked === true;
  if (!linked) return null;
  return (
    <p className="signin__notice" role="status" data-testid="sso-linked">
      <Trans>Linked.</Trans>
    </p>
  );
}
