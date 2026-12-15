// The PDF options dialog (contracts §135.6): what a work order sheet includes — cost, history,
// custom fields, comments, the sign-off lines — and how large the photos print. Kept on this
// device (`localStorage`); **PDF** and **PDF (zip)** read it before every file. Nothing of it is
// an organization setting: a technician printing for the floor and a manager printing for a
// customer want different sheets.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  WO_PDF_DEFAULTS,
  WO_PDF_PHOTO_SIZES,
  WO_PDF_SWITCHES,
  type WoPdfOptions,
  type WoPdfPhotoSize,
  type WoPdfSwitch,
  woPdfQuery,
} from "@lkup/schema";
import { Button, Dialog, Field, Select } from "@lkup/ui";
import { useId, useState } from "react";
import { loadWoPdfOptions, saveWoPdfOptions } from "../lib/wo-pdf.ts";

function useSwitchWords(): Record<WoPdfSwitch, string> {
  const { t } = useLingui();
  return {
    cost: t`Time and cost`,
    history: t`Status history`,
    custom: t`Custom fields`,
    comments: t`Comments`,
    signoff: t`Notes area and sign-off lines on an open work order`,
  };
}

function usePhotoWords(): Record<WoPdfPhotoSize, string> {
  const { t } = useLingui();
  return {
    none: t`Not printed («Photo attached» instead)`,
    small: t`Small`,
    regular: t`Regular`,
    large: t`Large`,
  };
}

/**
 * **PDF options…** beside the PDF buttons: opens the dialog; `onChange` tells the button what the
 * next file should carry.
 */
export function WoPdfOptionsButton({
  onChange,
  size = "sm",
}: {
  onChange: (options: WoPdfOptions) => void;
  size?: "sm" | "md";
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size={size} onClick={() => setOpen(true)} data-testid="wo-pdf-options">
        <Trans>PDF options…</Trans>
      </Button>
      {open ? (
        <WoPdfOptionsDialog
          onClose={() => setOpen(false)}
          onSave={(options) => {
            onChange(options);
            setOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

export function WoPdfOptionsDialog({
  onClose,
  onSave,
}: {
  onClose: () => void;
  onSave: (options: WoPdfOptions) => void;
}) {
  const { t } = useLingui();
  const words = useSwitchWords();
  const photoWords = usePhotoWords();
  const [draft, setDraft] = useState<WoPdfOptions>(() => loadWoPdfOptions());
  const photosId = useId();
  const isDefault = woPdfQuery(draft) === "";

  function save(): void {
    saveWoPdfOptions(draft);
    onSave(draft);
  }

  return (
    <Dialog
      title={<Trans>PDF options</Trans>}
      onClose={onClose}
      closeLabel={t`Close`}
      data-testid="wo-pdf-options-dialog"
      actions={
        <>
          <Button variant="primary" onClick={save} data-testid="wo-pdf-options-save">
            <Trans>Save</Trans>
          </Button>
          <Button
            disabled={isDefault}
            onClick={() => setDraft({ ...WO_PDF_DEFAULTS })}
            data-testid="wo-pdf-options-reset"
          >
            <Trans>Back to the default</Trans>
          </Button>
          <Button onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <p className="ui-muted">
        <Trans>What the work order sheets you print from this device include.</Trans>
      </p>
      <div className="wo-pdf-options__switches">
        {WO_PDF_SWITCHES.map((key) => (
          <label key={key} className="settings__check">
            <input
              type="checkbox"
              checked={draft[key]}
              onChange={(e) => setDraft({ ...draft, [key]: e.target.checked })}
              data-testid={`wo-pdf-option-${key}`}
            />
            {words[key]}
          </label>
        ))}
      </div>
      <Field label={t`Photos`} htmlFor={photosId}>
        <Select
          id={photosId}
          value={draft.photos}
          onChange={(e) => setDraft({ ...draft, photos: e.target.value as WoPdfPhotoSize })}
          data-testid="wo-pdf-option-photos"
        >
          {WO_PDF_PHOTO_SIZES.map((size) => (
            <option key={size} value={size}>
              {photoWords[size]}
            </option>
          ))}
        </Select>
      </Field>
    </Dialog>
  );
}
