// Where the administrator finishes the first-run setup (contracts §45 item 4). The macOS app has
// the setup assistant, so on `darwin` the note sends them there; on `win32` the installer puts the
// LineKeeper Up Assistant in the Start menu (contracts §129), so the note names it and keeps the
// links for a PC without it; elsewhere — Linux, Docker — there is no assistant and the setup is
// finished in the web app itself: the plant under Settings → Organization, people, devices, and
// the service and backups as in the installation guide. `GET /api/admin/server` says which
// (`platform`), once per app.

import { Trans } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { useAdminApi } from "../lib/admin.ts";

/** The server's `process.platform`, `null` while unknown; `"unknown"` when the request failed. */
type Platform = string | null;

let cached: Platform = null;

/** Where the installation guide lives: the public repository (this one is private, a 404 for a plant). */
export const INSTALL_GUIDE_URL = "https://github.com/LnKeep/lk-up/blob/main/docs/INSTALL.md";

/** The server's platform from `GET /api/admin/server`, remembered for the app's lifetime. */
export function useServerPlatform(): Platform {
  const api = useAdminApi();
  const [platform, setPlatform] = useState<Platform>(cached);
  useEffect(() => {
    if (cached !== null) return;
    let cancelled = false;
    api
      .serverInfo()
      .then((info) => {
        if (cancelled) return;
        cached = info.platform ?? "unknown";
        setPlatform(cached);
      })
      .catch(() => {
        // Not remembered: the next screen asks again.
        if (!cancelled) setPlatform("unknown");
      });
    return () => {
      cancelled = true;
    };
  }, [api]);
  return platform;
}

/** Tests: forget the remembered platform. */
export function resetServerPlatform(): void {
  cached = null;
}

/**
 * The sentence under the first steps (the dashboard) and under Settings → Organization. Inline
 * content: the callers wrap it in their own paragraph. Nothing while the platform is unknown.
 */
export function SetupContinueNote() {
  const platform = useServerPlatform();
  if (platform === null) return null;
  if (platform === "darwin") {
    return (
      <span data-testid="setup-continue" data-platform="darwin">
        <Trans>Continue the setup in the LineKeeper Up app on the server computer.</Trans>
      </span>
    );
  }
  if (platform === "win32") {
    // Contracts §129: the installer puts the LineKeeper Up Assistant beside the service (W5); the
    // links stay for a PC where it is not there.
    return (
      <span data-testid="setup-continue" data-platform="win32">
        <Trans>
          Open the LineKeeper Up Assistant from the Start menu to continue the setup there, or
          finish it here: name the plant under{" "}
          <Link to="/settings/organization">Settings → Plant</Link>, add people under{" "}
          <Link to="/settings/people">People</Link>, connect phones under{" "}
          <Link to="/settings/devices">Devices</Link>, and set up the service and its backups as in
          the{" "}
          <a href={INSTALL_GUIDE_URL} target="_blank" rel="noreferrer">
            installation guide
          </a>{" "}
          (docs/INSTALL.md).
        </Trans>
      </span>
    );
  }
  return (
    <span data-testid="setup-continue" data-platform={platform}>
      <Trans>
        Finish the setup here: name the plant under{" "}
        <Link to="/settings/organization">Settings → Plant</Link>, add people under{" "}
        <Link to="/settings/people">People</Link>, connect phones under{" "}
        <Link to="/settings/devices">Devices</Link>, and set up the service and its backups as in
        the{" "}
        <a href={INSTALL_GUIDE_URL} target="_blank" rel="noreferrer">
          installation guide
        </a>{" "}
        (docs/INSTALL.md).
      </Trans>
    </span>
  );
}
