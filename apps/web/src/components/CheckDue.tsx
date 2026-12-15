// «Check due: after washdown» and **Washdown done** (contracts §171.4): the line the operator's tile
// **Check the machine** and the machine's facts carry while a moment of the check is unanswered, and the
// button of the scan landing that records a washdown. Nothing waits for the check and nothing here says
// «missed»: it is a reminder, computed on the phone from the replica (`lib/check-due.ts`).

import { useLingui } from "@lingui/react/macro";
import type { CheckDue } from "@lkup/schema";
import { NavIcon } from "@lkup/ui";
import { Link, useLocation } from "react-router";
import { dueKindsText, useMomentWords, type Washdown } from "../lib/check-due.ts";
import { inspectionNewPath, type WashdownSavedState } from "../lib/inspections.ts";
import { formatWhen } from "./DowntimeBlock.tsx";

/**
 * «Check due: after washdown, shift start» — with `withSince`, «… · since 05:30» (the facts line; the
 * tile keeps to the short one). The kinds are the due moments' kinds, oldest first, each once.
 */
export function CheckDueLine({
  due,
  className,
  testId,
  withSince = false,
}: {
  due: CheckDue;
  className?: string;
  testId: string;
  withSince?: boolean;
}) {
  const { t, i18n } = useLingui();
  const words = useMomentWords();
  const moments = dueKindsText(due, words);
  const time = formatWhen(due.since, Date.now(), i18n.locale);
  const head = t`Check due: ${moments}`;
  return (
    <span className={className} data-testid={testId}>
      {withSince ? `${head} · ${t`since ${time}`}` : head}
    </span>
  );
}

/**
 * The **Washdown done** tile among the landing's actions (`landing-washdown`): one press, one comment
 * — or, where the machine has a washdown checklist (contracts §172.3), a link to the list with its
 * title as a muted line; the page below says «Washdown recorded» once it is saved (`WashdownNote`).
 */
export function WashdownTile({
  washdown,
  assetId,
}: {
  washdown: Washdown;
  /** The machine: where the checklist's screen is opened for. */
  assetId: string;
}) {
  const { t } = useLingui();
  if (washdown.list) {
    return (
      <Link
        to={inspectionNewPath(assetId, "washdown")}
        className="home-tile home-tile--paper"
        data-testid="landing-washdown"
      >
        <NavIcon name="sync" />
        <span className="home-tile__label">{t`Washdown done`}</span>
        <span className="home-tile__sub" data-testid="landing-washdown-list">
          {washdown.list.title}
        </span>
      </Link>
    );
  }
  return (
    <button
      type="button"
      className="home-tile home-tile--paper"
      disabled={washdown.busy}
      onClick={() => void washdown.press()}
      data-testid="landing-washdown"
    >
      <NavIcon name="sync" />
      <span className="home-tile__label">{t`Washdown done`}</span>
    </button>
  );
}

/**
 * «Washdown recorded» after a press (or the error), under the landing's actions. After the
 * checklist's screen (contracts §172.3) the count of No rides in the router state: «Washdown
 * recorded · all Yes» / «Washdown recorded · 1 left», shown on this visit.
 */
export function WashdownNote({ washdown }: { washdown: Washdown }) {
  const { t } = useLingui();
  const state = useLocation().state as WashdownSavedState | null;
  const run = state?.washdownSaved;
  const error = washdown.error;
  return (
    <>
      {run ? (
        <p className="remark-sent" role="status" data-testid="washdown-saved">
          {run.no === 0 ? t`Washdown recorded · all Yes` : t`Washdown recorded · ${run.no} left`}
        </p>
      ) : washdown.saved ? (
        <p className="remark-sent" role="status" data-testid="washdown-saved">
          {t`Washdown recorded`}
        </p>
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          {t`The change could not be saved: ${error}`}
        </p>
      ) : null}
    </>
  );
}
