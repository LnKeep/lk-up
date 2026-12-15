// Move… (contracts §63.3): the same changes as a drag, without dragging — the only way on the
// phone and the keyboard way on the desktop. A work order takes a date and, when this person may
// reassign it, an assignee among the people of its site; the next PM takes a date and says that
// later dates follow the schedule. A dropped PM date asks the same question in `PmMoveConfirm`.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, Select } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { isDate } from "../../lib/calendar.ts";
import type { CalEntry } from "./CalendarViews.tsx";

export interface PersonOption {
  id: string;
  name: string;
}

export function MoveDialog({
  entry,
  today,
  people,
  mayAssign,
  busy,
  onSave,
  onClose,
}: {
  entry: CalEntry;
  /** The day the date field opens on when the item has none. */
  today: string;
  /** The people of the work order's site (a work order only). */
  people: readonly PersonOption[];
  /** Whether the assignee may change here. */
  mayAssign: boolean;
  busy: boolean;
  onSave: (day: string, person: string | null | undefined) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const formId = useId();
  const dayId = useId();
  const personId = useId();
  const wo = entry.kind === "wo" ? entry : null;
  const [day, setDay] = useState(entry.day ?? today);
  const [person, setPerson] = useState(wo?.row.assigneeId ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const title = wo ? wo.row.title : entry.kind === "pm" ? entry.occ.title : "";

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!isDate(day)) {
      setProblem(t`Choose a date.`);
      return;
    }
    const assignee = wo && mayAssign ? (person === "" ? null : person) : undefined;
    onSave(day, assignee);
  }

  return (
    <Dialog
      title={wo ? t`Move ${title}` : t`Move the next PM: ${title}`}
      closeLabel={t`Close`}
      onClose={onClose}
      busy={busy}
      data-testid="cal-move-dialog"
      actions={
        <>
          <Button variant="primary" type="submit" form={formId} disabled={busy}>
            <Trans>Move</Trans>
          </Button>
          <Button onClick={onClose} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} aria-label={t`Move`} className="cal-move">
        <Field
          label={wo ? t`Due date` : t`Next due date`}
          htmlFor={dayId}
          error={problem ?? undefined}
        >
          <Input
            id={dayId}
            type="date"
            value={day}
            required
            onChange={(e) => {
              setDay(e.target.value);
              setProblem(null);
            }}
          />
        </Field>
        {wo && mayAssign ? (
          <Field label={t`Assignee`} htmlFor={personId}>
            <Select id={personId} value={person} onChange={(e) => setPerson(e.target.value)}>
              <option value="">{t`Unassigned`}</option>
              {person !== "" && !people.some((p) => p.id === person) ? (
                <option value={person}>{wo.assigneeName || t`Someone not on this site`}</option>
              ) : null}
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {wo ? null : (
          <p className="ui-muted">
            <Trans>Later dates follow the schedule.</Trans>
          </p>
        )}
      </form>
    </Dialog>
  );
}

/** The question a dropped PM date asks before it writes the schedule's next due date. */
export function PmMoveConfirm({
  dayText,
  busy,
  onConfirm,
  onClose,
}: {
  dayText: string;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  return (
    <Dialog
      title={t`Move the next PM to ${dayText}?`}
      closeLabel={t`Close`}
      onClose={onClose}
      busy={busy}
      data-testid="cal-pm-confirm"
      actions={
        <>
          <Button variant="primary" onClick={onConfirm} disabled={busy}>
            <Trans>Move</Trans>
          </Button>
          <Button onClick={onClose} disabled={busy}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p>
        <Trans>Later dates follow the schedule.</Trans>
      </p>
    </Dialog>
  );
}
