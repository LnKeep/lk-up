// The frame of a bulk Apply (contracts §79.2–79.4): the page's pickers on top, then how many rows
// change and how many are skipped and why (with their names), then **Apply**, which writes the
// changes in `writeMany` chunks of 25 rows (`lib/bulk.ts`) with the progress «Writing 75 of 300…»
// and ends with the toast «Changed N, skipped M». At most 500 rows per Apply: beyond, the button
// says so. A reload midway leaves the written chunks in the outbox, as an import does; a refused op
// lands in Needs attention like a single edit's.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog } from "@lkup/ui";
import { type FormEvent, type ReactNode, useCallback, useId, useRef, useState } from "react";
import { BULK_CHUNK, BULK_MAX, type BulkPlan, chunkChanges, type SkipReason } from "../lib/bulk.ts";
import { showToast } from "../lib/toast.ts";
import { useSync } from "../sync/context.tsx";

/** Why a row is skipped, in words. */
export function useSkipText(): (reason: SkipReason) => string {
  const { t } = useLingui();
  const text: Record<SkipReason, string> = {
    not_allowed: t`not allowed for you at its site`,
    transition: t`this move is not allowed from its status`,
    same: t`already has this value`,
    closed: t`the work order is closed`,
    not_member: t`the person does not work at its site`,
    team_site: t`the team belongs to another site`,
    meter_schedule: t`a meter schedule repeats by its meter`,
    no_meter: t`the asset has no such counter meter`,
    procedure_site: t`the procedure belongs to another site`,
    hold_reason_site: t`the hold reason is not one of its site`,
    name_invalid: t`no name, or a name over 200 characters`,
    code_taken: t`the code is taken at this site`,
    invalid: t`the result would not be valid`,
  };
  return (reason) => text[reason];
}

/** How many names a reason lists before «and N more». */
const NAMES_SHOWN = 5;

export function BulkSummary({
  plan,
  nameOf,
  changeLabel,
}: {
  plan: BulkPlan;
  nameOf: (id: string) => string;
  /** «Will change»: the count's words (a create says «will be created»). */
  changeLabel?: (count: number) => ReactNode;
}) {
  const skipText = useSkipText();
  const groups = new Map<SkipReason, string[]>();
  for (const skip of plan.skips) {
    const list = groups.get(skip.reason) ?? [];
    list.push(nameOf(skip.id));
    groups.set(skip.reason, list);
  }
  const changes = plan.changes.length;
  const skipped = plan.skips.length;
  // Contracts §89: status moves past a label scan nobody made — applied, and marked on the card.
  const withoutScan = plan.changes.filter((c) => c.withoutScan).length;
  return (
    <div data-testid="bulk-summary">
      <ul className="bulk-summary">
        <li data-testid="bulk-changes" data-count={changes}>
          {changeLabel ? (
            changeLabel(changes)
          ) : (
            <Plural value={changes} one="# row will change" other="# rows will change" />
          )}
        </li>
        <li data-testid="bulk-skips" data-count={skipped}>
          <Plural value={skipped} one="# skipped" other="# skipped" />
        </li>
        {withoutScan > 0 ? (
          <li className="wo__warn" data-testid="bulk-without-scan" data-count={withoutScan}>
            <Plural
              value={withoutScan}
              one="# asks for a scan at the machine and will show «without scan»"
              other="# ask for a scan at the machine and will show «without scan»"
            />
          </li>
        ) : null}
      </ul>
      {groups.size > 0 ? (
        <ul className="bulk-skips">
          {[...groups].map(([reason, names]) => {
            const why = skipText(reason);
            const more = names.length - NAMES_SHOWN;
            const shown = names.slice(0, NAMES_SHOWN).join(", ");
            return (
              <li key={reason} data-testid="bulk-skip-reason" data-reason={reason}>
                <strong>{names.length}</strong> — {why}: {shown}
                {more > 0 ? (
                  <>
                    {" "}
                    <Plural value={more} one="and # more" other="and # more" />
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

export type BulkRun =
  | { phase: "idle" }
  | { phase: "writing"; done: number; total: number }
  | { phase: "failed"; done: number; total: number; error: string };

/**
 * Writes the planned changes in chunks of 25 rows, one `writeMany` each (a row's update and its
 * transition never split), and lets a sync round follow each chunk as the import does (§71.3);
 * a failed round (offline) does not stop it: the ops stay queued. Resolves to the rows written.
 */
export function useBulkRunner() {
  const sync = useSync();
  const [run, setRun] = useState<BulkRun>({ phase: "idle" });
  const running = useRef(false);
  const apply = useCallback(
    async (plan: BulkPlan): Promise<number | null> => {
      if (running.current) return null;
      running.current = true;
      const total = plan.changes.length;
      let done = 0;
      try {
        // Contracts §108.10: one reason for the whole run (done or closed work orders in it).
        const chunks = chunkChanges(plan.changes);
        let reason: string | undefined;
        if (sync.changeReasonNeeded(chunks.flat())) {
          const asked = await sync.askChangeReason();
          if (asked === null) return null;
          reason = asked;
        }
        setRun({ phase: "writing", done, total });
        for (const [index, chunk] of chunks.entries()) {
          await sync.writeMany(chunk, reason ? { reason } : undefined);
          done = Math.min(total, (index + 1) * BULK_CHUNK);
          setRun({ phase: "writing", done, total });
          await sync.syncNow().catch(() => undefined);
        }
        setRun({ phase: "idle" });
        return total;
      } catch (e) {
        setRun({
          phase: "failed",
          done,
          total,
          error: e instanceof Error ? e.message : String(e),
        });
        return null;
      } finally {
        running.current = false;
      }
    },
    [sync],
  );
  return { run, apply };
}

export function BulkDialog({
  title,
  plan,
  nameOf,
  problem,
  applyLabel,
  changeLabel,
  onClose,
  onApplied,
  children,
  testId,
}: {
  title: string;
  /** Null while a value is still to be chosen. */
  plan: BulkPlan | null;
  nameOf: (id: string) => string;
  /** What blocks Apply besides the plan (a hold with no reason). */
  problem?: string | null;
  applyLabel?: string;
  changeLabel?: (count: number) => ReactNode;
  onClose: () => void;
  /** After the writes: the rows changed and skipped (the page keeps its selection). */
  onApplied?: (changed: number, skipped: number) => void;
  /** The pickers. */
  children: ReactNode;
  testId?: string;
}) {
  const { t } = useLingui();
  const formId = useId();
  const { run, apply } = useBulkRunner();
  const [tried, setTried] = useState(false);
  const busy = run.phase === "writing";
  const tooMany = plan !== null && plan.changes.length > BULK_MAX;
  const max = BULK_MAX;

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setTried(true);
    if (!plan || problem || tooMany || plan.changes.length === 0 || busy) return;
    const skipped = plan.skips.length;
    const changed = await apply(plan);
    if (changed === null) return;
    showToast(t`Changed ${changed}, skipped ${skipped}`);
    onApplied?.(changed, skipped);
    onClose();
  }

  const shownProblem = tried && problem ? problem : null;
  return (
    <Dialog
      title={title}
      closeLabel={t`Close`}
      onClose={onClose}
      busy={busy}
      data-testid={testId ?? "bulk-dialog"}
      actions={
        <>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            disabled={busy || plan === null || plan.changes.length === 0 || tooMany}
            data-testid="bulk-apply"
          >
            {tooMany ? (
              <Trans>At most {max} rows per Apply</Trans>
            ) : (
              (applyLabel ?? <Trans>Apply</Trans>)
            )}
          </Button>
          <Button onClick={onClose} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <form id={formId} className="bulk-form" onSubmit={(e) => void submit(e)} noValidate>
        {children}
        {shownProblem ? (
          <p className="ui-field__error" role="alert">
            {shownProblem}
          </p>
        ) : null}
        {plan ? <BulkSummary plan={plan} nameOf={nameOf} changeLabel={changeLabel} /> : null}
        {run.phase === "writing" ? (
          <p className="bulk-progress" aria-live="polite" data-testid="bulk-progress">
            <Trans>
              Writing {run.done} of {run.total}…
            </Trans>
          </p>
        ) : null}
        {run.phase === "failed" ? (
          <p className="ui-field__error" role="alert">
            <Trans>
              Stopped after {run.done} of {run.total}: {run.error}. What was written stays queued.
            </Trans>
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
