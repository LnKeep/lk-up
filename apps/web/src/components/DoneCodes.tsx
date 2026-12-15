// Failure codes on a work order (contracts §55): the Problem / Cause / Action picks of the Done
// sheet — above the free-text cause and action, written in the same update as `status: done`, a
// code the organization requires marked and checked like every required close field — and the
// work order page's **Failure codes**: the codes it carries, edited later under the work order's
// rules (an operator on a work order assigned to them, technicians and up on any) as one update.

import "./failure-codes.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { FAILURE_CODE_KINDS, WO_CODE_FIELDS, type WoCodeField } from "@lkup/schema";
import type { EditableState, Payload } from "@lkup/sync";
import { Button, Field } from "@lkup/ui";
import { Fragment, useId, useState } from "react";
import {
  FailureCodeSelect,
  useCodeKindLabels,
  useCodeLabel,
  useFailureCodes,
} from "../lib/failure-codes.tsx";
import { mayUpdateWorkOrder } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor } from "../sync/replica.ts";

const FIELDS: readonly WoCodeField[] = FAILURE_CODE_KINDS.map((k) => WO_CODE_FIELDS[k]);

export type CodeDrafts = Record<WoCodeField, string>;

function draftsOf(wo: EditableState): CodeDrafts {
  const out = {} as CodeDrafts;
  for (const f of FIELDS) out[f] = fieldString(wo, f) ?? "";
  return out;
}

/** The fields whose pick differs from the record: what the update carries (null clears). */
export function codePatch(wo: EditableState, drafts: CodeDrafts): Payload {
  const out: Payload = {};
  for (const f of FIELDS) {
    if ((fieldString(wo, f) ?? "") !== drafts[f]) out[f] = drafts[f] || null;
  }
  return out;
}

export interface DoneCodesState {
  drafts: CodeDrafts;
  set(field: WoCodeField, value: string): void;
  /** Starts from the record (the sheet opens). */
  start(): void;
  /** What the Done update carries. */
  patch(): Payload;
}

/** The Done sheet's picks, starting from the work order's codes. */
export function useDoneCodes(wo: EditableState): DoneCodesState {
  const [drafts, setDrafts] = useState<CodeDrafts>(() => draftsOf(wo));
  return {
    drafts,
    set: (field, value) => setDrafts((d) => ({ ...d, [field]: value })),
    start: () => setDrafts(draftsOf(wo)),
    patch: () => codePatch(wo, drafts),
  };
}

/** The three picks in the Done sheet; `required` holds the org's required close fields. */
export function DoneCodes({
  state,
  required,
  disabled,
}: {
  state: DoneCodesState;
  required: readonly string[];
  disabled: boolean;
}) {
  const { t } = useLingui();
  const labels = useCodeKindLabels();
  const idPrefix = useId();
  const codes = useFailureCodes();
  // An organization without codes (and none required) is not asked for them.
  const asked = codes.all.length > 0 || FIELDS.some((f) => required.includes(f));
  if (!asked) return null;
  return (
    <div className="wo__done-codes" data-testid="done-codes">
      {FAILURE_CODE_KINDS.map((kind) => {
        const field = WO_CODE_FIELDS[kind];
        const needed = required.includes(field);
        return (
          <Field
            key={field}
            label={labels[kind]}
            optional={needed ? undefined : t`optional`}
            htmlFor={`${idPrefix}-${field}`}
          >
            <FailureCodeSelect
              id={`${idPrefix}-${field}`}
              kind={kind}
              value={state.drafts[field]}
              disabled={disabled}
              required={needed}
              onChange={(v) => state.set(field, v)}
            />
          </Field>
        );
      })}
    </div>
  );
}

/**
 * The work order page's Failure codes: shown once a code is set, or to whoever may set them on a
 * finished work order; Edit writes the three picks as one update.
 */
export function WoCodesSection({ wo }: { wo: EditableState }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const labels = useCodeKindLabels();
  const codeLabel = useCodeLabel();
  const idPrefix = useId();
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<CodeDrafts>(() => draftsOf(wo));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const any = FIELDS.some((f) => fieldString(wo, f));
  const status = fieldString(wo, "status");
  const finished = status === "done" || status === "closed";
  const probe: Payload = {};
  for (const f of FIELDS) probe[f] = null;
  const mayEdit = mayUpdateWorkOrder(actor, wo.fields, probe);
  if (!any && !(mayEdit && finished)) return null;

  async function save(): Promise<void> {
    const patch = codePatch(wo, drafts);
    if (Object.keys(patch).length === 0) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "work_order",
        entity_id: wo.entity_id,
        kind: "update",
        payload: patch,
      });
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="wo__section" aria-labelledby={`${idPrefix}-title`} data-testid="wo-codes">
      <h2 id={`${idPrefix}-title`} className="wo__section-title">
        <Trans>Failure codes</Trans>
      </h2>
      {editing ? (
        <>
          <div className="wo__done-codes">
            {FAILURE_CODE_KINDS.map((kind) => {
              const field = WO_CODE_FIELDS[kind];
              return (
                <Field key={field} label={labels[kind]} htmlFor={`${idPrefix}-${field}`}>
                  <FailureCodeSelect
                    id={`${idPrefix}-${field}`}
                    kind={kind}
                    value={drafts[field]}
                    disabled={busy}
                    onChange={(v) => setDrafts((d) => ({ ...d, [field]: v }))}
                  />
                </Field>
              );
            })}
          </div>
          <div className="wo__buttons">
            <Button variant="primary" disabled={busy} onClick={() => void save()}>
              <Trans>Save</Trans>
            </Button>
            <Button disabled={busy} onClick={() => setEditing(false)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
        </>
      ) : (
        <>
          <dl className="wo__facts">
            {FAILURE_CODE_KINDS.map((kind) => {
              const field = WO_CODE_FIELDS[kind];
              return (
                <Fragment key={field}>
                  <dt>{labels[kind]}</dt>
                  <dd data-testid={`wo-${field}`}>
                    {codeLabel(fieldString(wo, field)) ?? (
                      <span className="ui-muted">{t`No code`}</span>
                    )}
                  </dd>
                </Fragment>
              );
            })}
          </dl>
          {mayEdit ? (
            <Button
              size="sm"
              onClick={() => {
                setDrafts(draftsOf(wo));
                setEditing(true);
              }}
            >
              <Trans>Edit codes</Trans>
            </Button>
          ) : null}
        </>
      )}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}
