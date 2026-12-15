// The one-time «Updated to X — What's new» banner (contracts §73.3). The shell hands it the
// server's version from the footer's health readout; `bannerDecision` says whether to show it,
// store the version silently (a first run) or do nothing. Opening What's new or dismissing the
// banner stores the version, so it never shows twice for one update.

import { Trans } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import {
  bannerDecision,
  readSeenVersion,
  storeSeenVersion,
  whatsNewPath,
} from "../lib/whats-new.ts";

export function WhatsNewBanner({ version }: { version: string | null }) {
  const [shown, setShown] = useState<string | null>(null);

  useEffect(() => {
    const decision = bannerDecision(readSeenVersion(), version);
    if (decision.kind === "store") storeSeenVersion(decision.version);
    setShown(decision.kind === "show" ? decision.version : null);
  }, [version]);

  if (shown === null) return null;
  const done = () => {
    storeSeenVersion(shown);
    setShown(null);
  };
  return (
    <div className="whats-new-banner" role="status" data-testid="whats-new-banner">
      <span className="whats-new-banner__text">
        <Trans>Updated to {shown}</Trans>
      </span>
      <Link to={whatsNewPath(shown)} onClick={done} data-testid="whats-new-open">
        <Trans>What's new</Trans>
      </Link>
      <Button onClick={done} data-testid="whats-new-dismiss">
        <Trans>Dismiss</Trans>
      </Button>
    </div>
  );
}
