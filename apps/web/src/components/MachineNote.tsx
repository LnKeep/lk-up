// The machine's pinned note (contracts §153): what misbehaves, what to do before start. The asset
// page places it right after the header, before the scan landing, so it is the first thing a person
// reads at the machine — from a scan or not. Everyone who reads the asset reads it (the replica, so
// offline too); a technician and up write it (the matrix, repeated here with `canWrite` — one rule,
// no second list). An empty text clears it (null); an unchanged text writes nothing.

import "./machine-note.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { canWrite, MACHINE_NOTE_MAX } from "@lkup/schema";
import { Button, Field, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import type { AssetRow } from "../lib/asset-tree.ts";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useRecord } from "../sync/replica.ts";

/** The written note, trimmed; null when there is none (the asset page puts an empty one under Details). */
export function useMachineNoteText(assetId: string): string | null {
  const state = useRecord("asset", assetId);
  return fieldString(state, "machine_note")?.trim() || null;
}

export function MachineNote({ asset }: { asset: AssetRow }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const note = useMachineNoteText(asset.id);
  // Before the first bootstrap the role is unknown: nothing is editable.
  const mayEdit =
    actor !== null &&
    canWrite(
      actor,
      "asset",
      "update",
      { id: asset.id, site_id: asset.site_id },
      { machine_note: "x", updated_at: 0 },
    ).ok;
  const ids = { title: useId(), field: useId() };
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!note && !mayEdit) return null;

  function startEdit(): void {
    setText(note ?? "");
    setError(null);
    setEditing(true);
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const next = text.trim();
    if (next === (note ?? "")) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "asset",
        entity_id: asset.id,
        kind: "update",
        payload: { machine_note: next === "" ? null : next },
      });
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="machine-note"
      data-testid="machine-note"
      data-empty={note ? undefined : "true"}
      aria-labelledby={note || editing ? ids.title : undefined}
    >
      {note || editing ? (
        <h2 id={ids.title} className="machine-note__title ui-label">
          {t`Machine note`}
        </h2>
      ) : null}
      {editing ? (
        <form className="machine-note__form" onSubmit={(e) => void save(e)} noValidate>
          <Field label={t`Machine note`} htmlFor={ids.field}>
            <Textarea
              id={ids.field}
              rows={4}
              value={text}
              maxLength={MACHINE_NOTE_MAX}
              disabled={busy}
              placeholder={t`What misbehaves, what to do before start`}
              onChange={(e) => setText(e.target.value)}
              data-testid="machine-note-input"
            />
          </Field>
          <div className="machine-note__buttons">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={busy}
              data-testid="machine-note-save"
            >
              <Trans>Save</Trans>
            </Button>
            <Button size="sm" disabled={busy} onClick={() => setEditing(false)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
          {error ? (
            <p className="wo__error" role="alert">
              <Trans>The change could not be saved: {error}</Trans>
            </p>
          ) : null}
        </form>
      ) : (
        <>
          {note ? (
            <p className="machine-note__text" data-testid="machine-note-text">
              {note}
            </p>
          ) : null}
          {mayEdit ? (
            <Button size="sm" onClick={startEdit} data-testid="machine-note-edit">
              {note ? t`Edit note` : t`Add a machine note`}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
