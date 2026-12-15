// The "Assets" field of the work order and PM schedule forms (contracts §62.5): the main asset
// (the form's own Asset pick) first, then the round's other assets in order — "Add asset" picks
// one of the site's assets, Up / Down reorder (no drag), Remove takes one out. At most 50; the
// main asset and an asset already listed are never offered. The form keeps the list; what is
// written is the form's (a work order's `work_order_asset` rows, a schedule's `asset_ids`).

import "./rounds.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Select } from "@lkup/ui";
import { useId } from "react";
import { moveInRound, WORK_ORDER_ASSETS_MAX } from "../lib/rounds.ts";

export interface RoundAssetOption {
  id: string;
  label: string;
}

export function RoundAssetsField({
  mainAssetId,
  options,
  value,
  onChange,
  disabled = false,
}: {
  /** The form's main asset (`""` = none yet). */
  mainAssetId: string;
  /** The assets of the work order's (or schedule's) site, in the order to offer them. */
  options: readonly RoundAssetOption[];
  /** The round's other assets, in order. */
  value: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const addId = useId();
  const labelOf = (id: string) => options.find((o) => o.id === id)?.label ?? t`Unknown asset`;
  const offered = options.filter((o) => o.id !== mainAssetId && !value.includes(o.id));
  const full = value.length >= WORK_ORDER_ASSETS_MAX;
  return (
    <fieldset className="ui-field wo-form__wide round-field" data-testid="round-assets">
      <legend className="ui-field__label">
        {t`Assets`} <span className="ui-field__opt">{t`optional`}</span>
      </legend>
      {mainAssetId === "" ? (
        <p className="ui-field__hint ui-muted">
          <Trans>
            Pick the asset first; a round adds the others here, in the order to visit them.
          </Trans>
        </p>
      ) : (
        <>
          <ol className="round-field__list">
            <li className="round-field__item" data-testid="round-asset" data-main="true">
              <span className="round-field__label">
                <span className="ui-mono ui-muted">1</span> {labelOf(mainAssetId)}{" "}
                <span className="ui-muted">· {t`main asset`}</span>
              </span>
            </li>
            {value.map((id, i) => {
              const label = labelOf(id);
              return (
                <li
                  key={id}
                  className="round-field__item"
                  data-testid="round-asset"
                  data-asset={id}
                >
                  <span className="round-field__label">
                    <span className="ui-mono ui-muted">{i + 2}</span> {label}
                  </span>
                  <span className="round-field__buttons">
                    <Button
                      size="sm"
                      disabled={disabled || i === 0}
                      aria-label={t`Move ${label} up`}
                      onClick={() => onChange(moveInRound(value, i, -1))}
                    >
                      ↑
                    </Button>
                    <Button
                      size="sm"
                      disabled={disabled || i === value.length - 1}
                      aria-label={t`Move ${label} down`}
                      onClick={() => onChange(moveInRound(value, i, 1))}
                    >
                      ↓
                    </Button>
                    <Button
                      size="sm"
                      disabled={disabled}
                      aria-label={t`Remove ${label}`}
                      onClick={() => onChange(value.filter((other) => other !== id))}
                    >
                      <Trans>Remove</Trans>
                    </Button>
                  </span>
                </li>
              );
            })}
          </ol>
          {full ? (
            <p className="ui-field__hint ui-muted">
              <Trans>A work order lists at most {WORK_ORDER_ASSETS_MAX} assets.</Trans>
            </p>
          ) : (
            <>
              <label className="ui-visually-hidden" htmlFor={addId}>
                {t`Add asset`}
              </label>
              <Select
                id={addId}
                value=""
                disabled={disabled || offered.length === 0}
                onChange={(e) => {
                  if (e.target.value !== "") onChange([...value, e.target.value]);
                }}
                data-testid="round-asset-add"
              >
                <option value="">{t`Add asset…`}</option>
                {offered.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </>
          )}
        </>
      )}
    </fieldset>
  );
}
