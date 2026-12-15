// **Send for repair…** and **Back in stock** on a component's page (contracts §164): for technicians
// and up, the two things a unit that is not installed can do. Each opens a small sheet and writes one
// `component_instance` update through the sync queue, offline too — the status and a new first line
// of the note (where it went, the vendor's RMA number, when it is expected; or what was done). An
// installed unit offers neither: it leaves its position through the position's own Remove first.

import "../pages/components.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { useSiteZone } from "../lib/budgets.ts";
import {
  backInStockLine,
  backInStockPlan,
  type ComponentRow,
  componentLabel,
  mayWriteComponents,
  REPAIR_DONE_MAX,
  REPAIR_RMA_MAX,
  REPAIR_WHERE_MAX,
  type RepairWords,
  repairActionsFor,
  sendForRepairPlan,
  sentForRepairLine,
} from "../lib/components.ts";
import { useWriteAll } from "../lib/components.tsx";
import { dayInZone } from "../lib/labor.ts";
import { useActor } from "../sync/replica.ts";

type Sheet = "send" | "back";

/** The words of a note line, in the language of whoever writes it. */
function useRepairWords(): RepairWords {
  const { t } = useLingui();
  return {
    sent: t`Sent for repair`,
    rma: t`RMA`,
    back: t`back by`,
    inStock: t`Back in stock`,
  };
}

export function ComponentRepair({ component }: { component: ComponentRow }) {
  const actor = useActor();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  if (!mayWriteComponents(actor, component.site_id)) return null;
  const actions = repairActionsFor(component.status);
  if (component.status === "installed") {
    return (
      <p className="ui-muted wo__desc" data-testid="cmp-repair-hint">
        <Trans>Remove it from its position first to send it for repair.</Trans>
      </p>
    );
  }
  if (actions.length === 0) return null;
  const close = () => setSheet(null);
  if (sheet === "send") return <SendSheet component={component} onDone={close} />;
  if (sheet === "back") return <BackSheet component={component} onDone={close} />;
  return (
    <div className="cmp-buttons" data-testid="cmp-repair-actions">
      {actions.includes("send_for_repair") ? (
        <Button onClick={() => setSheet("send")} data-testid="cmp-send-repair">
          <Trans>Send for repair…</Trans>
        </Button>
      ) : null}
      {actions.includes("back_in_stock") ? (
        <Button variant="primary" onClick={() => setSheet("back")} data-testid="cmp-back-in-stock">
          <Trans>Back in stock</Trans>
        </Button>
      ) : null}
    </div>
  );
}

function SendSheet({ component, onDone }: { component: ComponentRow; onDone: () => void }) {
  const { t } = useLingui();
  const writeAll = useWriteAll();
  const words = useRepairWords();
  const zone = useSiteZone(component.site_id);
  const ids = { where: useId(), rma: useId(), expected: useId() };
  const [where, setWhere] = useState("");
  const [rma, setRma] = useState("");
  const [expectedBack, setExpectedBack] = useState("");
  const [whereError, setWhereError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (where.trim() === "") {
      setWhereError(t`Enter where it was sent.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const line = sentForRepairLine(
        dayInZone(Date.now(), zone),
        { where, rma, expectedBack },
        words,
      );
      await writeAll(sendForRepairPlan(component, line));
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const title = t`Send for repair`;
  return (
    <form
      className="cmp-sheet"
      onSubmit={(e) => void onSubmit(e)}
      noValidate
      aria-label={title}
      data-testid="cmp-repair-sheet"
    >
      <p className="wo__sheet-title">{title}</p>
      <p className="cmp-sheet__current">{componentLabel(component)}</p>
      <div className="cmp-sheet__fields">
        <Field label={t`Sent to`} htmlFor={ids.where} error={whereError}>
          <Input
            id={ids.where}
            value={where}
            maxLength={REPAIR_WHERE_MAX}
            placeholder={t`Vendor or repair shop`}
            invalid={Boolean(whereError)}
            disabled={busy}
            autoFocus
            onChange={(e) => {
              setWhere(e.target.value);
              setWhereError(null);
            }}
          />
        </Field>
        <Field label={t`RMA number`} htmlFor={ids.rma} optional={t`optional`}>
          <Input
            id={ids.rma}
            value={rma}
            maxLength={REPAIR_RMA_MAX}
            className="ui-mono"
            autoCorrect="off"
            spellCheck={false}
            disabled={busy}
            onChange={(e) => setRma(e.target.value)}
          />
        </Field>
        <Field label={t`Expected back`} htmlFor={ids.expected} optional={t`optional`}>
          <Input
            id={ids.expected}
            type="date"
            value={expectedBack}
            disabled={busy}
            onChange={(e) => setExpectedBack(e.target.value)}
          />
        </Field>
      </div>
      <p className="ui-muted wo__desc">
        <Trans>
          This goes at the top of the note. The unit is not offered by Install and Replace until it
          is back in stock.
        </Trans>
      </p>
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button variant="primary" type="submit" disabled={busy} data-testid="cmp-repair-submit">
          {t`Send`}
        </Button>
        <Button type="button" onClick={onDone} disabled={busy}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}

function BackSheet({ component, onDone }: { component: ComponentRow; onDone: () => void }) {
  const { t } = useLingui();
  const writeAll = useWriteAll();
  const words = useRepairWords();
  const zone = useSiteZone(component.site_id);
  const doneId = useId();
  const [done, setDone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const line = backInStockLine(dayInZone(Date.now(), zone), done, words);
      await writeAll(backInStockPlan(component, line));
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const title = t`Back in stock`;
  return (
    <form
      className="cmp-sheet"
      onSubmit={(e) => void onSubmit(e)}
      noValidate
      aria-label={title}
      data-testid="cmp-back-sheet"
    >
      <p className="wo__sheet-title">{title}</p>
      <p className="cmp-sheet__current">{componentLabel(component)}</p>
      <div className="cmp-sheet__fields">
        <Field label={t`What was done`} htmlFor={doneId} optional={t`optional`}>
          <Input
            id={doneId}
            value={done}
            maxLength={REPAIR_DONE_MAX}
            placeholder={t`Rebuilt, new bearings`}
            disabled={busy}
            autoFocus
            onChange={(e) => setDone(e.target.value)}
          />
        </Field>
      </div>
      <p className="ui-muted wo__desc">
        <Trans>
          It becomes a spare with its own serial number, and Install and Replace offer it again.
        </Trans>
      </p>
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button variant="primary" type="submit" disabled={busy} data-testid="cmp-back-submit">
          {t`Confirm`}
        </Button>
        <Button type="button" onClick={onDone} disabled={busy}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}
