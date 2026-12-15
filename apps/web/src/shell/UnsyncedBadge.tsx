import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import { NavIcon } from "@lkup/ui";
import { Link } from "react-router";
import { useSync } from "../sync/context.tsx";

/**
 * "N unsynced" in the top rail (plan 5.10): the person's queued ops plus their photos waiting for
 * the upload (contracts §32), "3 changes, 2 photos" in its title. A link to the Sync page, a
 * control of its own — it used to sit inside Sign out, so a tap on it opened the sign-out dialog
 * (phone test 0.13.0, finding 7). The sync mark and the number; the word joins them from 1280 px.
 * Present while anything waits, gone at zero: e2e specs wait on `data-testid="unsynced-badge"`
 * for "everything is synced".
 */
export function UnsyncedBadge() {
  const { t } = useLingui();
  const sync = useSync();
  if (!sync.signedIn) return null;
  const pending = sync.state.pending;
  const photos = sync.state.blobs;
  const unsynced = pending + photos;
  if (unsynced === 0) return null;
  const title =
    pending > 0 && photos > 0
      ? t`${plural(pending, { one: "# change", other: "# changes" })}, ${plural(photos, { one: "# photo", other: "# photos" })}`
      : pending > 0
        ? t`${plural(pending, { one: "# change", other: "# changes" })}`
        : t`${plural(photos, { one: "# photo", other: "# photos" })}`;
  return (
    <Link
      to="/sync"
      className="unsynced"
      data-testid="unsynced-badge"
      title={title}
      aria-label={t`${title} waiting to sync`}
    >
      <NavIcon name="sync" className="unsynced__icon" />
      <span className="unsynced__count">{unsynced > 999 ? "999+" : unsynced}</span>
      {/* The leading space keeps the text "N unsynced" whole where the word is hidden (tests, copy). */}
      <span className="unsynced__word">
        {" "}
        <Plural value={unsynced} one="unsynced" other="unsynced" />
      </span>
    </Link>
  );
}
