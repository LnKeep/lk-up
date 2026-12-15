// The checklist editor (contracts §24, §38, §48, §53), shared by the PM schedule form and the
// procedure page: add, reorder, remove items of the six kinds (pass/fail, text, a number with its
// unit and limits, a photo, a section heading, a signature), a Required toggle per item (never on a
// section), on a pass/fail item the switch "Create a work order when this item fails", and on any
// item after a pass/fail one "Show only when <n> is Fail / Pass · <item>", on a signature its
// **Meaning** (contracts §108.4: Performed / Reviewed / Approved / Verified by). A move that leaves a
// condition naming nothing earlier drops it (`fixShowIf`).
// Layout (the phone check of 0.13.0, finding 3): the number in its own column and everything else
// in one body column — the label, the kind and the moves on the first line; the options (Required,
// the work order on Fail) on a full-width line of their own; the limits of a number; the condition
// with its visible label, as wide as its text (the verdict before the name, so a phone that cuts
// the option still shows Fail or Pass).

import { Trans, useLingui } from "@lingui/react/macro";
import {
  CHECKLIST_ITEMS_MAX,
  type ChecklistItem,
  type ChecklistItemKind,
  SIGNATURE_MEANINGS,
  type SignatureMeaning,
  UNIT_MAX,
} from "@lkup/schema";
import { Button, Select } from "@lkup/ui";
import { useId } from "react";
import { useMeaningWords } from "../lib/esign-words.tsx";
import {
  fixShowIf,
  formatLimits,
  moveItem,
  removeItem,
  showIfTargets,
  updateItem,
} from "../lib/pm.ts";
import { usePmLabels } from "../lib/pm-labels.tsx";

export function ChecklistEditor<P extends string>({
  items,
  errors,
  busy,
  onChange: change,
  onAdd,
  onClearError,
  inputs,
  problemText,
  tooMany,
}: {
  items: ChecklistItem[];
  errors: { items: Record<string, P> };
  busy: boolean;
  onChange: (items: ChecklistItem[]) => void;
  onAdd: (kind: ChecklistItemKind) => void;
  onClearError: (itemId: string) => void;
  inputs: Map<string, HTMLInputElement>;
  problemText: (problem: P) => string;
  tooMany: string | undefined;
}) {
  const { t } = useLingui();
  const labels = usePmLabels();
  const meanings = useMeaningWords();
  const idPrefix = useId();
  const count = items.length;
  const full = count >= CHECKLIST_ITEMS_MAX;
  /** Every change goes through here: a condition left naming nothing earlier is dropped. */
  const onChange = (next: ChecklistItem[]) => change(fixShowIf(next));
  const placeholder = (kind: ChecklistItemKind): string => {
    switch (kind) {
      case "text":
        return t`e.g. Oil level reading`;
      case "number":
        return t`e.g. Heater temperature`;
      case "photo":
        return t`e.g. Photo of the sealing plate`;
      case "section":
        return t`e.g. Before you start`;
      case "signature":
        return t`e.g. Technician`;
      default:
        return t`e.g. Belt tension OK`;
    }
  };
  /** "Show only when 2 is Fail · Guard intact?": the value of the condition select. */
  const showIfValue = (item: ChecklistItem): string =>
    item.show_if ? `${item.show_if.answer}:${item.show_if.item}` : "";
  /** A limit input's text → the item's field: empty clears it, an unreadable value is ignored. */
  const limit = (item: ChecklistItem, key: "min" | "max", text: string): void => {
    const trimmed = text.trim();
    if (trimmed === "") {
      onChange(updateItem(items, item.id, { [key]: undefined }));
      return;
    }
    const value = Number(trimmed);
    if (Number.isFinite(value)) onChange(updateItem(items, item.id, { [key]: value }));
    onClearError(item.id);
  };
  return (
    <fieldset className="pm-checklist wo-form__wide" data-testid="pm-checklist-editor">
      <legend className="settings__subtitle pm-checklist__legend">
        <Trans>Checklist</Trans>{" "}
        <span className="ui-muted pm-checklist__count">
          <Trans>
            {count} of {CHECKLIST_ITEMS_MAX}
          </Trans>
        </span>
      </legend>
      {items.length === 0 ? (
        <p className="ui-muted pm-checklist__empty">
          <Trans>
            No items yet. Each item is answered Pass / Fail, with a short text, a number with its
            limits, a photo or a signature; sections are headings.
          </Trans>
        </p>
      ) : (
        <ol className="pm-checklist__items">
          {items.map((item, index) => {
            const n = index + 1;
            const problem = errors.items[item.id];
            const limits = item.kind === "number" ? formatLimits(item) : "";
            const targets = item.kind === "section" ? [] : showIfTargets(items, index);
            const showIfId = `${idPrefix}-show-${item.id}`;
            return (
              <li
                key={item.id}
                className="pm-checklist__item"
                data-testid="pm-item"
                data-kind={item.kind}
              >
                <span className="pm-checklist__index ui-mono" aria-hidden="true">
                  {n}
                </span>
                <div className="pm-checklist__body">
                  <div className="pm-checklist__fields">
                    <input
                      ref={(el) => {
                        if (el) inputs.set(item.id, el);
                        else inputs.delete(item.id);
                      }}
                      className="ui-control ui-input"
                      aria-label={t`Item ${n}`}
                      aria-invalid={problem !== undefined || undefined}
                      value={item.label}
                      maxLength={200}
                      placeholder={placeholder(item.kind)}
                      onChange={(e) => {
                        onChange(updateItem(items, item.id, { label: e.target.value }));
                        onClearError(item.id);
                      }}
                      disabled={busy}
                    />
                    <Select
                      aria-label={t`Answer for item ${n}`}
                      value={item.kind}
                      onChange={(e) => {
                        const kind = e.target.value as ChecklistItemKind;
                        onChange(
                          updateItem(items, item.id, {
                            kind,
                            // A photo or a signature is required unless the manager says
                            // otherwise.
                            ...((kind === "photo" || kind === "signature") &&
                            item.required === undefined
                              ? { required: true }
                              : {}),
                          }),
                        );
                        onClearError(item.id);
                      }}
                      disabled={busy}
                    >
                      <option value="pass_fail">{labels.kind.pass_fail}</option>
                      <option value="text">{labels.kind.text}</option>
                      <option value="number">{labels.kind.number}</option>
                      <option value="photo">{labels.kind.photo}</option>
                      <option value="signature">{labels.kind.signature}</option>
                      <option value="section">{labels.kind.section}</option>
                    </Select>
                    <div className="pm-checklist__moves">
                      <Button
                        size="sm"
                        aria-label={t`Move item ${n} up`}
                        disabled={busy || index === 0}
                        onClick={() => onChange(moveItem(items, index, -1))}
                      >
                        <span aria-hidden="true">↑</span>
                      </Button>
                      <Button
                        size="sm"
                        aria-label={t`Move item ${n} down`}
                        disabled={busy || index === items.length - 1}
                        onClick={() => onChange(moveItem(items, index, 1))}
                      >
                        <span aria-hidden="true">↓</span>
                      </Button>
                      <Button
                        size="sm"
                        aria-label={t`Remove item ${n}`}
                        disabled={busy}
                        onClick={() => {
                          onChange(removeItem(items, item.id));
                          onClearError(item.id);
                        }}
                      >
                        {t`Remove`}
                      </Button>
                    </div>
                  </div>
                  {item.kind === "section" ? null : (
                    <div className="pm-checklist__options" data-testid="pm-item-options">
                      <label className="pm-checklist__check">
                        <input
                          type="checkbox"
                          aria-label={t`Item ${n} is required`}
                          checked={item.required === true}
                          disabled={busy}
                          onChange={(e) =>
                            onChange(
                              updateItem(items, item.id, {
                                required: e.target.checked ? true : undefined,
                              }),
                            )
                          }
                        />
                        <span>
                          <Trans>Required</Trans>
                        </span>
                      </label>
                      {item.kind === "signature" ? (
                        <span className="pm-checklist__check" data-testid="pm-item-meaning">
                          <span>
                            <Trans>Meaning</Trans>
                          </span>
                          <Select
                            aria-label={t`Meaning of item ${n}`}
                            value={item.meaning ?? "performed"}
                            disabled={busy}
                            onChange={(e) =>
                              onChange(
                                updateItem(items, item.id, {
                                  meaning:
                                    e.target.value === "performed"
                                      ? undefined
                                      : (e.target.value as SignatureMeaning),
                                }),
                              )
                            }
                          >
                            {SIGNATURE_MEANINGS.map((m) => (
                              <option key={m} value={m}>
                                {meanings[m]}
                              </option>
                            ))}
                          </Select>
                        </span>
                      ) : null}
                      {item.kind === "pass_fail" ? (
                        <label className="pm-checklist__check" data-testid="pm-item-fail-wo">
                          <input
                            type="checkbox"
                            aria-label={t`Item ${n} creates a work order when it fails`}
                            checked={item.fail_creates_wo === true}
                            disabled={busy}
                            onChange={(e) =>
                              onChange(
                                updateItem(items, item.id, {
                                  fail_creates_wo: e.target.checked ? true : undefined,
                                }),
                              )
                            }
                          />
                          <span>
                            <Trans>Create a work order when this item fails</Trans>
                          </span>
                        </label>
                      ) : null}
                    </div>
                  )}
                  {item.kind === "number" ? (
                    <div className="pm-checklist__limits" data-testid="pm-item-limits">
                      <input
                        className="ui-control ui-input pm-checklist__unit"
                        aria-label={t`Unit for item ${n}`}
                        value={item.unit ?? ""}
                        maxLength={UNIT_MAX}
                        placeholder={t`unit, e.g. °C`}
                        onChange={(e) => {
                          onChange(
                            updateItem(items, item.id, {
                              unit: e.target.value === "" ? undefined : e.target.value,
                            }),
                          );
                          onClearError(item.id);
                        }}
                        disabled={busy}
                      />
                      <input
                        className="ui-control ui-input pm-checklist__bound"
                        type="number"
                        inputMode="decimal"
                        step="any"
                        aria-label={t`Minimum for item ${n}`}
                        value={item.min ?? ""}
                        placeholder={t`min`}
                        onChange={(e) => limit(item, "min", e.target.value)}
                        disabled={busy}
                      />
                      <span className="ui-muted" aria-hidden="true">
                        –
                      </span>
                      <input
                        className="ui-control ui-input pm-checklist__bound"
                        type="number"
                        inputMode="decimal"
                        step="any"
                        aria-label={t`Maximum for item ${n}`}
                        value={item.max ?? ""}
                        placeholder={t`max`}
                        onChange={(e) => limit(item, "max", e.target.value)}
                        disabled={busy}
                      />
                      {limits !== "" ? (
                        <span
                          className="ui-muted pm-checklist__preview"
                          data-testid="pm-item-preview"
                        >
                          <span className="pm-checklist__range">
                            {formatLimits({ min: item.min, max: item.max })}
                          </span>
                          {item.unit ? ` ${item.unit}` : ""}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                  {targets.length > 0 ? (
                    <div className="pm-checklist__show-if" data-testid="pm-item-show-if">
                      {/* Visible, and the select's name: "When item 3 shows". */}
                      <label className="ui-field__label" htmlFor={showIfId}>
                        {t`When item ${n} shows`}
                      </label>
                      <Select
                        id={showIfId}
                        className="pm-checklist__show-if-select"
                        value={showIfValue(item)}
                        disabled={busy}
                        onChange={(e) => {
                          const [answer, target] = e.target.value.split(":");
                          onChange(
                            updateItem(items, item.id, {
                              show_if:
                                target && (answer === "pass" || answer === "fail")
                                  ? { item: target, answer }
                                  : undefined,
                            }),
                          );
                        }}
                      >
                        <option value="">{t`Always shown`}</option>
                        {targets.flatMap((target) => {
                          const m = items.indexOf(target) + 1;
                          const name = target.label.trim() || t`Item ${m}`;
                          return [
                            // The verdict before the name: a phone cuts a long option at
                            // its end, and "is Fail" / "is Pass" must stay in sight.
                            <option key={`fail:${target.id}`} value={`fail:${target.id}`}>
                              {t`Show only when ${m} is Fail · ${name}`}
                            </option>,
                            <option key={`pass:${target.id}`} value={`pass:${target.id}`}>
                              {t`Show only when ${m} is Pass · ${name}`}
                            </option>,
                          ];
                        })}
                      </Select>
                    </div>
                  ) : null}
                  {problem ? (
                    <span className="ui-field__error pm-checklist__error" role="alert">
                      {problemText(problem)}
                    </span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {tooMany ? (
        <p className="ui-field__error" role="alert">
          {tooMany}
        </p>
      ) : null}
      <div className="pm-checklist__add">
        <Button disabled={busy || full} onClick={() => onAdd("pass_fail")}>
          {t`Add pass/fail item`}
        </Button>
        <Button disabled={busy || full} onClick={() => onAdd("text")}>
          {t`Add text item`}
        </Button>
        <Button disabled={busy || full} onClick={() => onAdd("number")}>
          {t`Add number item`}
        </Button>
        <Button disabled={busy || full} onClick={() => onAdd("photo")}>
          {t`Add photo item`}
        </Button>
        <Button disabled={busy || full} onClick={() => onAdd("signature")}>
          {t`Add signature`}
        </Button>
        <Button disabled={busy || full} onClick={() => onAdd("section")}>
          {t`Add section`}
        </Button>
      </div>
    </fieldset>
  );
}
