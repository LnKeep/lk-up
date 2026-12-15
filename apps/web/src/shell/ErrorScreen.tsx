// The one screen for a render error (contracts §45 item 1): React Router's `errorElement` on the
// root route and on `/report` (`RouteErrorScreen`), and a class boundary around `SyncProvider`
// in `main.tsx` (`AppErrorBoundary`) for what the router never sees. "Something went wrong", the
// route and the message; **Copy the report** puts the error's name, message and stack, the route,
// the app version, the instance id and the node id (when the sync context is alive) and the time
// on the clipboard — nowhere else (decision 1 of Part VIII); **Reload** reloads the page. The
// report is also shown under "Show the report" for a device whose clipboard is not reachable.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { Component, type ErrorInfo, type ReactNode, useMemo, useState } from "react";
import { useLocation, useRouteError } from "react-router";
import { cachedInstanceId } from "../lib/assets.tsx";
import { describeError, errorReport } from "../lib/error-report.ts";
import { useOptionalSync } from "../sync/context.tsx";

export interface ErrorScreenProps {
  error: unknown;
  /** The route the error happened on; the screen shows it and the report carries it. */
  route: string;
}

/** Copies `text` to the clipboard; false when the browser refuses or has no clipboard. */
async function copyText(text: string): Promise<boolean> {
  try {
    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard?.writeText) return false;
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function ErrorScreen({ error, route }: ErrorScreenProps) {
  const { t } = useLingui();
  // Null when the error happened inside the provider itself (the boundary in `main.tsx`).
  const sync = useOptionalSync();
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const { name, message } = describeError(error);
  const nodeId = sync?.node?.node_id ?? null;
  const report = useMemo(
    () => errorReport({ error, route, instanceId: cachedInstanceId(), nodeId, at: Date.now() }),
    [error, route, nodeId],
  );

  async function copy(): Promise<void> {
    setCopied((await copyText(report)) ? "copied" : "failed");
  }

  return (
    <section className="gate error-screen" role="alert" data-testid="error-screen">
      <h1 className="ui-headline">
        <Trans>Something went wrong</Trans>
      </h1>
      <p className="gate__lead">
        <Trans>
          This screen could not be drawn. Nothing is lost: your data stays on this device and on the
          server. Copy the report for whoever looks after LineKeeper Up, then reload.
        </Trans>
      </p>
      <dl className="error-screen__facts">
        <dt>{t`Route`}</dt>
        <dd className="ui-mono" data-testid="error-route">
          {route}
        </dd>
        <dt>{t`Error`}</dt>
        <dd data-testid="error-message">
          <span className="ui-mono">{name}</span>
          {message ? `: ${message}` : ""}
        </dd>
      </dl>
      <div className="gate__actions">
        <Button variant="primary" onClick={() => void copy()}>
          {copied === "copied" ? <Trans>Copied</Trans> : <Trans>Copy the report</Trans>}
        </Button>
        <Button onClick={() => globalThis.location?.reload()}>
          <Trans>Reload</Trans>
        </Button>
      </div>
      {copied === "failed" ? (
        <p className="gate__note gate__note--stop" role="status">
          <Trans>The clipboard is not available here. Select the report below and copy it.</Trans>
        </p>
      ) : null}
      <details className="error-screen__report" open={copied === "failed"}>
        <summary>
          <Trans>Show the report</Trans>
        </summary>
        <pre className="ui-mono error-screen__pre" data-testid="error-report">
          {report}
        </pre>
      </details>
    </section>
  );
}

/** The router's `errorElement`: the thrown error and the route it happened on. */
export function RouteErrorScreen() {
  const error = useRouteError();
  const location = useLocation();
  return <ErrorScreen error={error} route={`${location.pathname}${location.search}`} />;
}

interface BoundaryState {
  error: unknown;
  caught: boolean;
}

/**
 * The class boundary around `SyncProvider` (`main.tsx`): what throws outside the router — the
 * provider, the test hooks — still ends on the same screen. Outside any router, so the route is
 * read from the address bar.
 */
export class AppErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  override state: BoundaryState = { error: null, caught: false };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error, caught: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("LineKeeper Up: render error", error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.caught) return this.props.children;
    const loc = globalThis.location;
    const route = loc ? `${loc.pathname}${loc.search}` : "/";
    return (
      <main className="ui-wrap error-screen__bare">
        <ErrorScreen error={this.state.error} route={route} />
      </main>
    );
  }
}
