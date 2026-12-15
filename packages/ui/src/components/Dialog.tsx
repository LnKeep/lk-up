import { type ReactNode, useEffect, useId, useRef } from "react";
import { cx } from "../cx.ts";
import "./Dialog.css";

export interface DialogProps {
  title: ReactNode;
  /** Body text or form; optional for a one-line question. */
  children?: ReactNode;
  /** Buttons; the caller decides order and variants (the confirming one first). */
  actions: ReactNode;
  /** Backdrop click and Escape. Omit to leave only the buttons as a way out. */
  onClose?: () => void;
  /** Accessible name of the backdrop button (translated by the caller). */
  closeLabel: string;
  /** While a request runs: the backdrop and Escape no longer close the dialog. */
  busy?: boolean;
  className?: string;
  "data-testid"?: string;
}

/**
 * A modal question on a dark board over the wall: title, body, actions. Focus moves into the
 * dialog when it opens; Escape and the backdrop call `onClose` unless `busy`.
 */
export function Dialog({
  title,
  children,
  actions,
  onClose,
  closeLabel,
  busy = false,
  className,
  "data-testid": testId,
}: DialogProps) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panel.current?.focus();
  }, []);

  useEffect(() => {
    if (!onClose || busy) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  return (
    <div className="ui-dialog-root">
      <button
        type="button"
        className="ui-dialog__backdrop"
        aria-label={closeLabel}
        tabIndex={-1}
        disabled={busy || !onClose}
        onClick={onClose}
      />
      <div
        ref={panel}
        tabIndex={-1}
        className={cx("ui-dialog", "on-board", className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
      >
        <h2 id={titleId} className="ui-dialog__title">
          {title}
        </h2>
        {children ? <div className="ui-dialog__body">{children}</div> : null}
        <div className="ui-dialog__actions">{actions}</div>
      </div>
    </div>
  );
}
