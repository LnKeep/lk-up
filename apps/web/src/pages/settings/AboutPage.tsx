// `/settings/about` (everyone; contracts §73.2, §73.4): the versions of the server and of this
// app, and the way to What's new and the Feature status page.

import { Trans, useLingui } from "@lingui/react/macro";
import { NavIcon, PageHeader } from "@lkup/ui";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { fetchHealth } from "../../lib/health.ts";
import { CLIENT_VERSION } from "../../lib/version.ts";
import { whatsNewPath } from "../../lib/whats-new.ts";

export function AboutPage() {
  const { t } = useLingui();
  const [server, setServer] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal)
      .then((h) => setServer(h.version))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  return (
    <>
      <PageHeader
        title={t`About`}
        description={t`LineKeeper Up: free, runs on your own PC, works offline.`}
      />
      <dl className="about__versions" data-testid="about-versions">
        <dt>
          <Trans>Server version</Trans>
        </dt>
        <dd className="ui-mono" data-testid="about-server-version">
          {server ?? "—"}
        </dd>
        <dt>
          <Trans>App version</Trans>
        </dt>
        <dd className="ui-mono">{CLIENT_VERSION}</dd>
      </dl>
      <nav className="settings-links" aria-label={t`More about LineKeeper Up`}>
        <Link to={whatsNewPath(server)}>
          <NavIcon name="documents" />
          <span>
            <Trans>What's new</Trans>
          </span>
        </Link>
        <Link to="/features">
          <NavIcon name="documents" />
          <span>
            <Trans>Feature status</Trans>
          </span>
        </Link>
      </nav>
    </>
  );
}
