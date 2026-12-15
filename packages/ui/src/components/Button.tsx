import type { ButtonHTMLAttributes } from "react";
import { cx } from "../cx.ts";
import "./Button.css";

export type ButtonVariant = "primary" | "secondary" | "danger";
export type ButtonSize = "md" | "sm";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Full width. */
  block?: boolean;
}

/** A pushbutton: flat face, 2px corner, inset bevel, a real press. */
export function Button({
  variant = "secondary",
  size = "md",
  block = false,
  className,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        "ui-btn",
        `ui-btn--${variant}`,
        size === "sm" && "ui-btn--sm",
        block && "ui-btn--block",
        className,
      )}
      {...rest}
    />
  );
}
