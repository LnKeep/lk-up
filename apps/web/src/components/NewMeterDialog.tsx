// "New meter…" from the PM schedule's form (phone test 0.13.0, finding 8c): without a counter a
// meter schedule cannot be made, so the form makes one — name, unit, optionally the reading now —
// as a counter on the schedule's asset (or on the asset picked here when the form has none yet).
// Managers and up (`mayWriteMeters`, the matrix). The meter and its first reading go through one
// `writeMany`; the caller then picks the new meter. The dialog sits in a portal: the schedule's
// form around it never sees its submit.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input, Select } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { createPortal } from "react-dom";
import {
  checkNewCounter,
  type NewCounterProblem,
  type NewCounterValues,
  newCounterWrites,
} from "../lib/meters.ts";
import { useSync } from "../sync/context.tsx";
import "./meters.css";

export interface MeterAssetOption {
  id: string;
  label: string;
  site: string | null;
}

function useProblemText(): (p: NewCounterProblem) => string {
  const { t } = useLingui();
  return (p) => {
    switch (p) {
      case "asset_required":
        return t`Choose the asset the meter is on.`;
      case "name_required":
        return t`Give the meter a name.`;
      case "unit_required":
        return t`Say the unit, e.g. h, cycles, °C.`;
      case "unit_too_long":
        return t`A unit is at most 20 characters.`;
      case "reading_invalid":
        return t`Enter the reading as a number, or leave it empty.`;
    }
  };
}

export function NewMeterDialog({
  assets,
  assetId,
  onCreated,
  onClose,
}: {
  /** The assets the person may add a meter to (manager and up on their site). */
  assets: readonly MeterAssetOption[];
  /** The schedule's asset when chosen: the meter goes there. */
  assetId: string;
  onCreated: (meterId: string, assetId: string) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const problemText = useProblemText();
  const ids = { form: useId(), asset: useId(), name: useId(), unit: useId(), reading: useId() };
  const fixed = assets.find((a) => a.id === assetId);
  const [asset, setAsset] = useState(fixed?.id ?? "");
  const [values, setValues] = useState<NewCounterValues>({ name: "", unit: "", reading: "" });
  const [problem, setProblem] = useState<NewCounterProblem | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const site = assets.find((a) => a.id === asset)?.site ?? null;

  function set<K extends keyof NewCounterValues>(key: K, value: NewCounterValues[K]): void {
    setValues((v) => ({ ...v, [key]: value }));
    setProblem(null);
    setFailure(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    // The dialog is a portal inside the schedule's form: its submit stays here.
    event.preventDefault();
    event.stopPropagation();
    if (busy) return;
    const found = checkNewCounter(values, site ? asset : "");
    setProblem(found);
    if (found || !site || !sync.node) return;
    setBusy(true);
    setFailure(null);
    try {
      const meterId = sync.node.node.newId();
      await sync.writeMany(newCounterWrites(values, site, asset, meterId, Date.now()));
      onCreated(meterId, asset);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const err = (...kinds: NewCounterProblem[]) =>
    problem && kinds.includes(problem) ? problemText(problem) : undefined;
  const unit = values.unit.trim();
  return createPortal(
    <Dialog
      title={<Trans>New counter meter</Trans>}
      closeLabel={t`Cancel`}
      busy={busy}
      onClose={onClose}
      className="meter-dialog"
      data-testid="new-meter-dialog"
      actions={
        <>
          <Button type="submit" form={ids.form} variant="primary" disabled={busy}>
            {t`Add meter`}
          </Button>
          <Button disabled={busy} onClick={onClose}>
            {t`Cancel`}
          </Button>
        </>
      }
    >
      <form
        id={ids.form}
        className="meter-dialog__form"
        onSubmit={(e) => void submit(e)}
        noValidate
        aria-label={t`New meter`}
      >
        <p className="meter-dialog__lead">
          {fixed ? (
            <Trans>
              On <strong>{fixed.label}</strong>. A counter adds up — run hours, cycles — and never
              goes down unless it is reset; a PM schedule follows counters.
            </Trans>
          ) : (
            <Trans>
              A counter adds up — run hours, cycles — and never goes down unless it is reset; a PM
              schedule follows counters. Choosing it also sets the schedule's asset.
            </Trans>
          )}
        </p>
        {fixed ? null : (
          <Field label={t`Asset`} htmlFor={ids.asset} error={err("asset_required")}>
            <Select
              id={ids.asset}
              value={asset}
              invalid={problem === "asset_required"}
              onChange={(e) => {
                setAsset(e.target.value);
                setProblem(null);
              }}
              disabled={busy}
            >
              <option value="">{t`Choose an asset`}</option>
              {assets.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label={t`Name`} htmlFor={ids.name} error={err("name_required")}>
          <Input
            id={ids.name}
            value={values.name}
            maxLength={200}
            placeholder={t`e.g. Run hours`}
            invalid={problem === "name_required"}
            onChange={(e) => set("name", e.target.value)}
            disabled={busy}
            autoComplete="off"
          />
        </Field>
        <Field label={t`Unit`} htmlFor={ids.unit} error={err("unit_required", "unit_too_long")}>
          <Input
            id={ids.unit}
            value={values.unit}
            maxLength={20}
            placeholder={t`h, cycles, km`}
            invalid={problem === "unit_required" || problem === "unit_too_long"}
            onChange={(e) => set("unit", e.target.value)}
            disabled={busy}
            autoComplete="off"
          />
        </Field>
        <Field
          label={t`Reading now`}
          htmlFor={ids.reading}
          optional={t`optional`}
          error={err("reading_invalid")}
          hint={t`Empty: take the first reading later, on the meter's page.`}
        >
          <div className="meter-form__value">
            <Input
              id={ids.reading}
              type="number"
              inputMode="decimal"
              step="any"
              min={0}
              value={values.reading}
              invalid={problem === "reading_invalid"}
              onChange={(e) => set("reading", e.target.value)}
              disabled={busy}
            />
            {unit ? <span className="meter__unit">{unit}</span> : null}
          </div>
        </Field>
        {failure ? (
          <p className="ui-field__error" role="alert">
            <Trans>The meter could not be saved: {failure}</Trans>
          </p>
        ) : null}
      </form>
    </Dialog>,
    document.body,
  );
}
