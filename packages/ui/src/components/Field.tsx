import type {
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from "react";
import { cx } from "../cx.ts";
import "./Field.css";

export interface FieldProps {
  /** Visible label text (translated by the caller). */
  label: ReactNode;
  /** The id of the control inside, so the label focuses it. */
  htmlFor?: string;
  /** Short marker after the label, e.g. "optional" (translated by the caller). */
  optional?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string;
  children: ReactNode;
}

/** A labeled form row: label above, control, then hint or error below. */
export function Field({ label, htmlFor, optional, hint, error, className, children }: FieldProps) {
  return (
    <div className={cx("ui-field", error ? "ui-field--error" : false, className)}>
      <label className="ui-field__label" htmlFor={htmlFor}>
        {label}
        {optional ? <span className="ui-field__opt">{optional}</span> : null}
      </label>
      {children}
      {hint ? <div className="ui-field__hint">{hint}</div> : null}
      {error ? (
        <div className="ui-field__error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}

interface ControlExtras {
  /** Marks the control invalid (aria-invalid + stop hairline). */
  invalid?: boolean;
}

export type InputProps = InputHTMLAttributes<HTMLInputElement> & ControlExtras;

export function Input({ invalid, className, ...rest }: InputProps) {
  return (
    <input
      className={cx("ui-control", "ui-input", className)}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}

export type SelectProps = SelectHTMLAttributes<HTMLSelectElement> & ControlExtras;

export function Select({ invalid, className, ...rest }: SelectProps) {
  return (
    <select
      className={cx("ui-control", "ui-select", className)}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}

export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & ControlExtras;

export function Textarea({ invalid, className, ...rest }: TextareaProps) {
  return (
    <textarea
      className={cx("ui-control", "ui-textarea", className)}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}
