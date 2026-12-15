import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { isNativeShell } from "../lib/server.ts";
import { CLIENT_VERSION } from "../lib/version.ts";

/**
 * "Update required" (tails §7): the server's `min_client_version` is newer than this bundle. On
 * the web the bundle comes from the server, so a reload is the update; the phone apps update from
 * the stores. Shown by the shell instead of any app content.
 */
export function UpdateRequired({ minClientVersion }: { minClientVersion: string }) {
  const { t } = useLingui();
  const min = minClientVersion || t`a newer version`;
  return (
    <section className="gate" role="alert" data-testid="update-required">
      <h1 className="ui-headline">
        <Trans>Update required</Trans>
      </h1>
      <p className="gate__lead">
        <Trans>
          This server needs LineKeeper Up {min} or newer. This app is version {CLIENT_VERSION}.
        </Trans>
      </p>
      {isNativeShell() ? (
        <p>
          <Trans>Update LineKeeper Up from the App Store or Google Play, then open it again.</Trans>
        </p>
      ) : (
        <>
          <p>
            <Trans>
              The app is served by the server, so reloading the page loads the new version.
            </Trans>
          </p>
          <div className="gate__actions">
            <Button variant="primary" onClick={() => globalThis.location.reload()}>
              <Trans>Reload the page</Trans>
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
