// Root cause analysis on a corrective work order (contracts §55; parity A4 "failure codes + RCA"):
// "Why?" up to five times and the root cause they end at, in `work_order.rca`. Technicians and up
// read and write it (operators neither: the five whys are not in `OPERATOR_WO_FIELDS`); collapsed
// while empty; one update per save, the whole record at once (an emptied one is null).

import "./failure-codes.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { RCA_TEXT_MAX, RCA_WHYS_MAX, type Rca, readsLikeTechnician } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Textarea } from "@lkup/ui";
import { useId, useState } from "react";
import { mayUpdateWorkOrder } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useRoleAt } from "../sync/replica.ts";

/** The record's five whys, or null when it has none (or something unreadable). */
export function rcaOf(value: unknown): Rca | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as { whys?: unknown; root_cause?: unknown };
  const whys = Array.isArray(raw.whys)
    ? raw.whys.filter((w): w is string => typeof w === "string")
    : [];
  const root =
    typeof raw.root_cause === "string" && raw.root_cause.trim() !== "" ? raw.root_cause : undefined;
  if (whys.length === 0 && root === undefined) return null;
  return root === undefined ? { whys } : { whys, root_cause: root };
}

/** What the form writes: trimmed, empty answers left out, null when nothing is left. */
export function rcaFromDrafts(whys: readonly string[], root: string): Rca | null {
  const kept = whys
    .map((w) => w.trim())
    .filter((w) => w !== "")
    .slice(0, RCA_WHYS_MAX);
  const rootCause = root.trim();
  if (kept.length === 0 && rootCause === "") return null;
  return rootCause === "" ? { whys: kept } : { whys: kept, root_cause: rootCause };
}

export function RcaSection({ wo }: { wo: EditableState }) {
  // Contracts §68: read by technicians and up and viewers of the work order's site; the editor
  // asks `canWrite` (a viewer reads it only).
  const role = useRoleAt(fieldString(wo, "site_id"));
  if (fieldString(wo, "type") !== "corrective" || !readsLikeTechnician(role)) return null;
  return <RcaEditor wo={wo} />;
}

function RcaEditor({ wo }: { wo: EditableState }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const idPrefix = useId();
  const rca = rcaOf(wo.fields.rca);
  const mayEdit = mayUpdateWorkOrder(actor, wo.fields, { rca: null });
  const [editing, setEditing] = useState(false);
  const [whys, setWhys] = useState<string[]>([""]);
  const [root, setRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function open(): void {
    setWhys(rca && rca.whys.length > 0 ? [...rca.whys] : [""]);
    setRoot(rca?.root_cause ?? "");
    setError(null);
    setEditing(true);
  }

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "work_order",
        entity_id: wo.entity_id,
        kind: "update",
        payload: { rca: rcaFromDrafts(whys, root) },
      });
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="wo__section rca" aria-labelledby={`${idPrefix}-title`} data-testid="wo-rca">
      <h2 id={`${idPrefix}-title`} className="wo__section-title">
        <Trans>Root cause analysis</Trans>
      </h2>
      {editing ? (
        <div className="rca__form">
          {whys.map((why, i) => (
            <Field
              // biome-ignore lint/suspicious/noArrayIndexKey: the answers are positions, 1 to 5.
              key={i}
              label={t`Why? ${i + 1}`}
              htmlFor={`${idPrefix}-why-${i}`}
            >
              <Textarea
                id={`${idPrefix}-why-${i}`}
                rows={2}
                maxLength={RCA_TEXT_MAX}
                value={why}
                disabled={busy}
                onChange={(e) => setWhys((w) => w.map((x, j) => (j === i ? e.target.value : x)))}
              />
            </Field>
          ))}
          {whys.length < RCA_WHYS_MAX ? (
            <Button size="sm" disabled={busy} onClick={() => setWhys((w) => [...w, ""])}>
              <Trans>Ask why again</Trans>
            </Button>
          ) : null}
          <Field label={t`Root cause`} htmlFor={`${idPrefix}-root`}>
            <Input
              id={`${idPrefix}-root`}
              maxLength={RCA_TEXT_MAX}
              value={root}
              disabled={busy}
              onChange={(e) => setRoot(e.target.value)}
            />
          </Field>
          <div className="wo__buttons">
            <Button variant="primary" disabled={busy} onClick={() => void save()}>
              <Trans>Save</Trans>
            </Button>
            <Button disabled={busy} onClick={() => setEditing(false)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
        </div>
      ) : rca ? (
        <>
          <ol className="rca__whys" data-testid="rca-whys">
            {rca.whys.map((why, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the answers are positions, 1 to 5.
              <li key={i}>
                <span className="rca__why-label">{t`Why? ${i + 1}`}</span> {why}
              </li>
            ))}
          </ol>
          {rca.root_cause ? (
            <p className="rca__root" data-testid="rca-root">
              <strong>
                <Trans>Root cause</Trans>:
              </strong>{" "}
              {rca.root_cause}
            </p>
          ) : null}
          {mayEdit ? (
            <Button size="sm" onClick={open}>
              <Trans>Edit the analysis</Trans>
            </Button>
          ) : null}
        </>
      ) : mayEdit ? (
        <Button size="sm" onClick={open} data-testid="rca-start">
          <Trans>Ask why</Trans>
        </Button>
      ) : (
        <p className="ui-muted wo__desc">
          <Trans>No analysis yet.</Trans>
        </p>
      )}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}
